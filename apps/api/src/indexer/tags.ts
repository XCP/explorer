/** Computed-tag reconciliation. Current matches are upserted before stale matches are removed. */
import type { Env } from "#api/env";
import { getCoreStateInt, setCoreState, setCoreStateStatement } from "#api/indexer/core-state";

const ENTITY_ADDR_CURSOR = "entity_dictionary_addr_cursor";
const ENTITY_ASSET_CURSOR = "entity_dictionary_asset_cursor";
const TAG_RULE_CURSOR = "tag_rule_cursor";

type Scope = "asset" | "address";
interface Rule {
  tag: string;
  scope: Scope;
  select: string;
}

const addressSelect = (condition: string) => `SELECT entity.entity_id
  FROM address_signals signal
  JOIN address_dictionary dictionary ON dictionary.address_id=signal.address_id
  JOIN entity_dictionary entity ON entity.entity_type='address' AND entity.entity_key=dictionary.address
  WHERE ${condition}`;
const assetSelect = (condition: string) => `SELECT entity.entity_id
  FROM asset_signals signal
  JOIN asset_dictionary dictionary ON dictionary.asset_id=signal.asset_id
  JOIN entity_dictionary entity ON entity.entity_type='asset' AND entity.entity_key=dictionary.asset
  WHERE ${condition}`;
const assetRecordSelect = (condition: string) => `SELECT entity.entity_id
  FROM assets asset JOIN asset_dictionary dictionary ON dictionary.asset_id=asset.asset_id
  JOIN entity_dictionary entity ON entity.entity_type='asset' AND entity.entity_key=dictionary.asset
  WHERE ${condition}`;

const RULES: Rule[] = [
  { tag: "exchange", scope: "address", select: addressSelect("signal.is_exchange=1") },
  { tag: "deposit", scope: "address", select: addressSelect("signal.is_deposit=1") },
  { tag: "burn", scope: "address", select: addressSelect("signal.is_burn=1") },
  { tag: "vault", scope: "address", select: addressSelect("signal.is_emblem_vault=1") },
  {
    tag: "vault_funder",
    scope: "address",
    // Drive from emblem_vaults (61k rows) into idx_sends_destination_address rather than scanning all sends.
    select: `SELECT DISTINCT entity.entity_id
      FROM emblem_vaults vault
      CROSS JOIN sends send INDEXED BY idx_sends_destination_address
        ON send.destination_address_id=vault.btc_address_id
      JOIN address_dictionary dictionary ON dictionary.address_id=send.source_address_id
      JOIN entity_dictionary entity ON entity.entity_type='address' AND entity.entity_key=dictionary.address
      WHERE send.source_address_id IS NOT NULL`,
  },
  {
    tag: "vault_cracker",
    scope: "address",
    // Drive from emblem_vaults into idx_sends_source_address rather than scanning all sends.
    select: `SELECT DISTINCT entity.entity_id
      FROM emblem_vaults vault
      CROSS JOIN sends send INDEXED BY idx_sends_source_address
        ON send.source_address_id=vault.btc_address_id
      JOIN address_dictionary dictionary ON dictionary.address_id=send.destination_address_id
      JOIN entity_dictionary entity ON entity.entity_type='address' AND entity.entity_key=dictionary.address
      WHERE send.destination_address_id IS NOT NULL`,
  },
  // The leading predicate on threshold rules below is NOT redundant — do not simplify it away.
  //
  // SQLite only uses a partial index when it can syntactically prove the query's WHERE implies the
  // index's WHERE predicate (it does not deduce `>= 100` from `>= 10`, or `< 367561` from `< 470436`).
  // Restating the partial-index predicate verbatim lets SQLite pick the narrow partial index and apply
  // the tighter threshold over the small matching set.
  { tag: "dex_trader", scope: "address", select: addressSelect("signal.dex_trades>=10") },
  {
    tag: "frequent_dex_trader",
    scope: "address",
    select: addressSelect("signal.dex_trades>=10 AND signal.dex_trades>=100"),
  },
  { tag: "collector", scope: "address", select: addressSelect("signal.assets_held>0 AND signal.assets_held>=100") },
  {
    tag: "prolific_collector",
    scope: "address",
    select: addressSelect("signal.assets_held>0 AND signal.assets_held>=500"),
  },
  { tag: "merchant", scope: "address", select: addressSelect("signal.dispenses>=5") },
  { tag: "creator", scope: "address", select: addressSelect("signal.survived_assets>0 AND signal.survived_assets>=1") },
  {
    tag: "prolific_creator",
    scope: "address",
    select: addressSelect("signal.survived_assets>0 AND signal.survived_assets>=20"),
  },
  { tag: "burner", scope: "address", select: addressSelect("signal.assets_burned>=3") },
  { tag: "dividend_payer", scope: "address", select: addressSelect("signal.dividends>=1") },
  {
    tag: "stamp_creator",
    scope: "address",
    select: addressSelect("signal.stamps_created>0 AND signal.stamps_created>=5"),
  },
  {
    tag: "stamp_collector",
    scope: "address",
    select: addressSelect("signal.stamps_collected>0 AND signal.stamps_collected>=20"),
  },
  {
    tag: "src20_deployer",
    scope: "address",
    select: addressSelect("signal.src20_deploys>0 AND signal.src20_deploys>=1"),
  },
  { tag: "btns_user", scope: "address", select: addressSelect("signal.is_btns_user=1") },
  { tag: "low_quality", scope: "asset", select: assetSelect("signal.low_quality=1") },
  { tag: "durable", scope: "asset", select: assetSelect("signal.last_trade_blk-signal.first_trade_blk>=43800") },
  { tag: "broad", scope: "asset", select: assetSelect("signal.holders>=50") },
  {
    tag: "vaulted",
    scope: "asset",
    // Drive from emblem_vaults into idx_balances_address_asset rather than probing balances per asset_signals row.
    select: `SELECT DISTINCT entity.entity_id
      FROM emblem_vaults vault
      CROSS JOIN balances balance INDEXED BY idx_balances_address_asset
        ON balance.address_id=vault.btc_address_id AND CAST(balance.quantity AS INTEGER)>0
      JOIN asset_signals signal ON signal.asset_id=balance.asset_id
      JOIN asset_dictionary dictionary ON dictionary.asset_id=signal.asset_id
      JOIN entity_dictionary entity ON entity.entity_type='asset' AND entity.entity_key=dictionary.asset`,
  },
  {
    tag: "pre-ethereum",
    scope: "asset",
    select: assetRecordSelect("asset.first_issuance_block_index<470436 AND asset.first_issuance_block_index<367561"),
  },
  {
    tag: "pre-cryptopunks",
    scope: "asset",
    select: assetRecordSelect("asset.first_issuance_block_index<470436"),
  },
];

const chunks = <T>(items: T[], size = 800): T[][] => {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
};

/** Incrementally sync newly created dictionary rows into entity_dictionary using ID watermarks. */
async function ensureEntities(db: D1Database): Promise<void> {
  const [addrCursor, assetCursor, maxAddrRow, maxAssetRow] = await Promise.all([
    getCoreStateInt(db, ENTITY_ADDR_CURSOR, 0),
    getCoreStateInt(db, ENTITY_ASSET_CURSOR, 0),
    db.prepare(`SELECT COALESCE(MAX(address_id), 0) AS max_id FROM address_dictionary`).first<{ max_id: number }>(),
    db.prepare(`SELECT COALESCE(MAX(asset_id), 0) AS max_id FROM asset_dictionary`).first<{ max_id: number }>(),
  ]);
  const maxAddr = Number(maxAddrRow?.max_id ?? 0);
  const maxAsset = Number(maxAssetRow?.max_id ?? 0);
  const statements: D1PreparedStatement[] = [];
  if (maxAsset > assetCursor) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO entity_dictionary(entity_type,entity_key)
           SELECT 'asset',asset FROM asset_dictionary WHERE asset_id>?`,
        )
        .bind(assetCursor),
      setCoreStateStatement(db, ENTITY_ASSET_CURSOR, maxAsset),
    );
  }
  if (maxAddr > addrCursor) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO entity_dictionary(entity_type,entity_key)
           SELECT 'address',address FROM address_dictionary WHERE address_id>?`,
        )
        .bind(addrCursor),
      setCoreStateStatement(db, ENTITY_ADDR_CURSOR, maxAddr),
    );
  }
  if (statements.length > 0) await db.batch(statements);
}

async function reconcileRule(db: D1Database, rule: Rule, keys?: string[]): Promise<number> {
  const placeholders = keys?.map(() => "?").join(",");
  const selected = keys
    ? `SELECT entity_id FROM entity_dictionary WHERE entity_type=? AND entity_key IN (${placeholders})`
    : null;
  const current = selected ? `${rule.select} INTERSECT ${selected}` : rule.select;
  // Filter out already-present tags before INSERT so unchanged rules (e.g. 67k pre-cryptopunks)
  // avoid tens of thousands of no-op conflict writes on every rebuild.
  const write = await db
    .prepare(
      `INSERT INTO tags(entity_id,tag,source)
      SELECT candidate.entity_id,?,'computed' FROM (${current}) candidate
      WHERE NOT EXISTS (
        SELECT 1 FROM tags existing
        WHERE existing.entity_id=candidate.entity_id AND existing.tag=?
      )
      ON CONFLICT(entity_id,tag) DO NOTHING`,
    )
    .bind(rule.tag, ...(keys ? [rule.scope, ...keys] : []), rule.tag)
    .run();
  await db
    .prepare(
      `DELETE FROM tags WHERE source='computed' AND tag=?
      ${selected ? `AND entity_id IN (${selected})` : ""}
      AND entity_id NOT IN (${current})`,
    )
    .bind(rule.tag, ...(keys ? [rule.scope, ...keys, rule.scope, ...keys] : []))
    .run();
  return write.meta.rows_written ?? 0;
}

export interface BuildTagsStepResult {
  complete: boolean;
  cursor: number;
  rules: number;
  total_rules: number;
  written: number;
  total_tags?: number;
}

/**
 * Checkpointed computed-tag rebuild. Processes at most `maxRules` rules per call using `tag_rule_cursor`
 * in core_state so scheduled maintenance ticks stay well within Worker wall-time budgets and never
 * lose progress across invocations.
 */
export async function buildTagsStep(env: Env, maxRules = 6): Promise<BuildTagsStepResult> {
  const db = env.CORE_DB;
  const rawCursor = await getCoreStateInt(db, TAG_RULE_CURSOR, 0);
  const cursor = rawCursor >= 0 && rawCursor < RULES.length ? rawCursor : 0;
  if (cursor === 0) {
    await ensureEntities(db);
    // Retire the former inbound-peer heuristic; it never represented a coherent identity.
    await db.prepare(`DELETE FROM tags WHERE source='computed' AND tag='service'`).run();
  }
  const slice = RULES.slice(cursor, cursor + Math.max(1, maxRules));
  let written = 0;
  for (const rule of slice) written += await reconcileRule(db, rule);
  const nextCursor = cursor + slice.length;
  if (nextCursor < RULES.length) {
    await setCoreState(db, TAG_RULE_CURSOR, nextCursor);
    return { complete: false, cursor: nextCursor, rules: slice.length, total_rules: RULES.length, written };
  }
  await db
    .prepare(
      `INSERT INTO tags(entity_id,tag,source)
    SELECT entity.entity_id,'grail','curated' FROM curated item
    JOIN entity_dictionary entity ON entity.entity_type='asset' AND entity.entity_key=item.key
    WHERE item.kind='grail'
    ON CONFLICT(entity_id,tag) DO UPDATE SET source=excluded.source WHERE tags.source<>'curated'`,
    )
    .run();
  await db
    .prepare(
      `DELETE FROM tags WHERE source='curated' AND tag='grail' AND entity_id NOT IN (
    SELECT entity.entity_id FROM curated item JOIN entity_dictionary entity
      ON entity.entity_type='asset' AND entity.entity_key=item.key WHERE item.kind='grail')`,
    )
    .run();
  await setCoreState(db, TAG_RULE_CURSOR, 0);
  const total = await db.prepare(`SELECT count(*) count FROM tags`).first<{ count: number }>();
  return {
    complete: true,
    cursor: 0,
    rules: RULES.length,
    total_rules: RULES.length,
    written,
    total_tags: total?.count ?? 0,
  };
}

export async function buildTags(env: Env): Promise<Record<string, unknown>> {
  await setCoreState(env.CORE_DB, TAG_RULE_CURSOR, 0);
  const result = await buildTagsStep(env, RULES.length);
  return { rules: result.rules, written: result.written, total_tags: result.total_tags ?? 0 };
}

export async function buildTagsScoped(
  env: Env,
  dirty: { assets: string[]; addrs: string[] },
): Promise<Record<string, unknown>> {
  const db = env.CORE_DB;
  await ensureEntities(db);
  let written = 0;
  for (const scope of ["address", "asset"] as const) {
    const keys = scope === "asset" ? dirty.assets : dirty.addrs;
    for (const part of chunks(keys)) {
      if (part.length === 0) continue;
      for (const rule of RULES.filter((candidate) => candidate.scope === scope))
        written += await reconcileRule(db, rule, part);
    }
  }
  return { dirty_addrs: dirty.addrs.length, dirty_assets: dirty.assets.length, written };
}
