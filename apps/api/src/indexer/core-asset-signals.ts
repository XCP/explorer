import { getCoreStateInt, setCoreState } from "#api/indexer/core-state";

// Dirty queues cover normal event, trade, and address-signal changes. Keep a slower full cycle as
// corruption/schema-drift insurance without continuously rescanning the complete asset population.
const FULL_REPAIR_INTERVAL = 4_032;

const HOLDER_PROJECTION = `SELECT count(CASE WHEN coalesce(signal.is_burn,0)=0 THEN 1 END) holders,
  coalesce(max(CASE WHEN coalesce(signal.is_burn,0)=0 THEN CAST(balance.quantity AS REAL) END)
    *100.0/nullif(sum(CASE WHEN coalesce(signal.is_burn,0)=0 THEN CAST(balance.quantity AS REAL) END),0),0) top1_pct,
  coalesce(sum(CASE WHEN signal.is_burn=1 THEN CAST(balance.quantity AS REAL) ELSE 0 END)
    *100.0/nullif(sum(CAST(balance.quantity AS REAL)),0),0) burned_pct,
  CASE WHEN count(*)>=3 THEN avg(coalesce(signal.assets_held,0)) ELSE 0 END holder_breadth,
  CASE WHEN count(*)>=3 THEN avg(CASE WHEN signal.survived_assets>0 THEN 1.0 ELSE 0 END)*100 ELSE 0 END pct_creator_holders,
  CASE WHEN count(*)>=3 THEN avg(coalesce(signal.dex_trades,0)) ELSE 0 END avg_holder_dex
FROM balances balance LEFT JOIN address_signals signal ON signal.address_id=balance.address_id
WHERE balance.asset_id=(SELECT asset_id FROM identity) AND balance.address_id IS NOT NULL
  AND CAST(balance.quantity AS INTEGER)>0`;

// The DO UPDATE carries a WHERE guard so the full-population repair sweep skips rows whose signals are
// unchanged (the common case — the sweep recycles ~267k assets continuously). age_blocks/recency_blocks
// are tip-relative and would defeat the guard by drifting every block; they are written once at insert and
// never refreshed — the read layer (queries/core-assets.ts) derives both live from the tip.
const UPSERT = `INSERT INTO asset_signals(
  asset_id,issuer_id,divisible,locked,holders,top1_pct,burned_pct,holder_breadth,
  pct_creator_holders,avg_holder_dex,trades,self_trade_pct,low_quality,
  first_trade_blk,last_trade_blk,dispenses,dispense_btc,distinct_traders,distinct_dispensers,
  age_blocks,recent_events,recency_blocks,max_dispense_btc,max_trade_xcp,supply,
  max_realized_usd,distinct_dispense_buyers,max_dispense_btc_clean,emblem_trades,
  active_trade_months,last_trade_time,clean_realized_usd,distinct_paid_buyers,
  clean_active_trade_months,market_venue_count
)
WITH identity AS (SELECT asset_id FROM asset_dictionary WHERE asset=?1),
  tip AS (SELECT block_index FROM blocks ORDER BY block_index DESC LIMIT 1),
  holding AS (${HOLDER_PROJECTION}),
  matches AS MATERIALIZED (
    SELECT tx0_address_id a0,tx1_address_id a1,block_index,
      CASE WHEN backward_asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset='XCP')
           THEN CAST(backward_quantity AS REAL) END xcp
    FROM order_matches WHERE forward_asset_id=(SELECT asset_id FROM identity)
    UNION ALL
    SELECT tx0_address_id,tx1_address_id,block_index,
      CASE WHEN forward_asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset='XCP')
           THEN CAST(forward_quantity AS REAL) END
    FROM order_matches WHERE backward_asset_id=(SELECT asset_id FROM identity)
  ),
  market AS (
    SELECT count(*) trades,
      coalesce(sum(CASE WHEN a0=a1 THEN 1.0 ELSE 0 END)*100.0/nullif(count(*),0),0) self_trade_pct,
      coalesce(min(block_index),0) first_trade_blk,coalesce(max(block_index),0) last_trade_blk,
      (SELECT count(DISTINCT address_id) FROM (
        SELECT a0 address_id FROM matches UNION ALL SELECT a1 FROM matches
      )) distinct_traders,
      coalesce(max(xcp)/1e8,0) max_trade_xcp,
      coalesce(sum(CASE WHEN block_index>=(SELECT block_index-52560 FROM tip) THEN 1 ELSE 0 END),0) recent_matches
    FROM matches
  ),
  dispense AS (
    SELECT count(*) dispenses,coalesce(sum(CAST(item.quote_sats AS REAL))/1e8,0) dispense_btc,
      coalesce(max(CAST(item.quote_sats AS REAL))/1e8,0) max_dispense_btc,
      count(DISTINCT CASE WHEN item.destination_id<>item.source_id
        AND item.destination_id<>coalesce(dispenser.origin_id,item.source_id) THEN item.destination_id END)
        distinct_dispense_buyers,
      coalesce(max(CASE WHEN item.destination_id<>item.source_id
        AND item.destination_id<>coalesce(dispenser.origin_id,item.source_id)
        THEN CAST(item.quote_sats AS REAL) END)/1e8,0) max_dispense_btc_clean,
      coalesce(sum(CASE WHEN item.block_index>=(SELECT block_index-52560 FROM tip) THEN 1 ELSE 0 END),0) recent_dispenses
    FROM dispenses item LEFT JOIN dispensers dispenser ON dispenser.tx_index=item.dispenser_tx_index
    WHERE item.asset_id=(SELECT asset_id FROM identity)
  ),
  sales AS (
    SELECT coalesce(max(CASE WHEN buyer_id IS NULL OR seller_id IS NULL OR buyer_id<>seller_id
        THEN usd_value END),0) max_realized_usd,
      coalesce(sum(CASE WHEN venue='emblem' THEN 1 ELSE 0 END),0) emblem_trades,
      count(DISTINCT strftime('%Y-%m',block_time,'unixepoch')) active_trade_months,
      max(block_time) last_trade_time,
      coalesce(sum(CASE WHEN block_time>0 AND total>0
        AND buyer_id IS NOT NULL AND seller_id IS NOT NULL AND buyer_id<>seller_id
        AND (venue='dex' OR (venue='dispense' AND sale_class='single')
          OR (venue='tokenly_swapbot' AND sale_class='single')
          OR (venue='otc' AND sale_class IN ('likely','corroborated'))
          OR (venue='emblem' AND sale_class='real'))
        AND usd_value>0 THEN usd_value ELSE 0 END),0) clean_realized_usd,
      count(DISTINCT CASE WHEN block_time>0 AND total>0
        AND buyer_id IS NOT NULL AND seller_id IS NOT NULL AND buyer_id<>seller_id
        AND (venue='dex' OR (venue='dispense' AND sale_class='single')
          OR (venue='tokenly_swapbot' AND sale_class='single')
          OR (venue='otc' AND sale_class IN ('likely','corroborated'))
          OR (venue='emblem' AND sale_class='real'))
        THEN buyer_id END) distinct_paid_buyers,
      count(DISTINCT CASE WHEN block_time>0 AND total>0
        AND buyer_id IS NOT NULL AND seller_id IS NOT NULL AND buyer_id<>seller_id
        AND (venue='dex' OR (venue='dispense' AND sale_class='single')
          OR (venue='tokenly_swapbot' AND sale_class='single')
          OR (venue='otc' AND sale_class IN ('likely','corroborated'))
          OR (venue='emblem' AND sale_class='real'))
        THEN strftime('%Y-%m',block_time,'unixepoch') END) clean_active_trade_months,
      count(DISTINCT CASE WHEN block_time>0 AND total>0
        AND buyer_id IS NOT NULL AND seller_id IS NOT NULL AND buyer_id<>seller_id
        AND (venue='dex' OR (venue='dispense' AND sale_class='single')
          OR (venue='tokenly_swapbot' AND sale_class='single')
          OR (venue='otc' AND sale_class IN ('likely','corroborated'))
          OR (venue='emblem' AND sale_class='real'))
        THEN venue END) market_venue_count
    FROM trades WHERE asset_id=(SELECT asset_id FROM identity)
  )
SELECT identity.asset_id,asset.issuer_id,asset.divisible,asset.locked,
  holding.holders,holding.top1_pct,holding.burned_pct,holding.holder_breadth,
  holding.pct_creator_holders,holding.avg_holder_dex,
  market.trades,market.self_trade_pct,
  CASE WHEN (market.self_trade_pct>=50 AND market.trades>=30) OR EXISTS(
    SELECT 1 FROM curated item WHERE item.kind='lowq'
      AND item.key=(SELECT asset FROM asset_dictionary WHERE asset_id=identity.asset_id)
  ) THEN 1 ELSE 0 END,
  market.first_trade_blk,market.last_trade_blk,
  dispense.dispenses,dispense.dispense_btc,market.distinct_traders,
  (SELECT count(DISTINCT coalesce(origin_id,source_id)) FROM dispensers
    WHERE asset_id=identity.asset_id),
  coalesce((SELECT block_index FROM tip)-asset.first_issuance_block_index,0),
  market.recent_matches+dispense.recent_dispenses,
  coalesce((SELECT block_index FROM tip)-market.last_trade_blk,0),dispense.max_dispense_btc,
  market.max_trade_xcp,coalesce(CAST(asset.supply_normalized AS REAL),0),sales.max_realized_usd,
  dispense.distinct_dispense_buyers,dispense.max_dispense_btc_clean,sales.emblem_trades,
  sales.active_trade_months,sales.last_trade_time,sales.clean_realized_usd,
  sales.distinct_paid_buyers,sales.clean_active_trade_months,sales.market_venue_count
FROM identity LEFT JOIN assets asset ON asset.asset_id=identity.asset_id
CROSS JOIN holding CROSS JOIN market CROSS JOIN dispense CROSS JOIN sales
WHERE 1
ON CONFLICT(asset_id) DO UPDATE SET
  issuer_id=excluded.issuer_id,divisible=excluded.divisible,locked=excluded.locked,
  holders=excluded.holders,top1_pct=excluded.top1_pct,burned_pct=excluded.burned_pct,
  holder_breadth=excluded.holder_breadth,pct_creator_holders=excluded.pct_creator_holders,
  avg_holder_dex=excluded.avg_holder_dex,low_quality=excluded.low_quality,
  trades=excluded.trades,self_trade_pct=excluded.self_trade_pct,
  first_trade_blk=excluded.first_trade_blk,last_trade_blk=excluded.last_trade_blk,
  dispenses=excluded.dispenses,dispense_btc=excluded.dispense_btc,
  distinct_traders=excluded.distinct_traders,distinct_dispensers=excluded.distinct_dispensers,
  recent_events=excluded.recent_events,max_dispense_btc=excluded.max_dispense_btc,
  max_trade_xcp=excluded.max_trade_xcp,supply=excluded.supply,
  max_realized_usd=excluded.max_realized_usd,
  distinct_dispense_buyers=excluded.distinct_dispense_buyers,
  max_dispense_btc_clean=excluded.max_dispense_btc_clean,emblem_trades=excluded.emblem_trades,
  active_trade_months=excluded.active_trade_months,last_trade_time=excluded.last_trade_time,
  clean_realized_usd=excluded.clean_realized_usd,distinct_paid_buyers=excluded.distinct_paid_buyers,
  clean_active_trade_months=excluded.clean_active_trade_months,market_venue_count=excluded.market_venue_count
WHERE asset_signals.issuer_id IS NOT excluded.issuer_id OR asset_signals.divisible IS NOT excluded.divisible
  OR asset_signals.locked IS NOT excluded.locked OR asset_signals.holders IS NOT excluded.holders
  OR asset_signals.top1_pct IS NOT excluded.top1_pct OR asset_signals.burned_pct IS NOT excluded.burned_pct
  OR asset_signals.holder_breadth IS NOT excluded.holder_breadth
  OR asset_signals.pct_creator_holders IS NOT excluded.pct_creator_holders
  OR asset_signals.avg_holder_dex IS NOT excluded.avg_holder_dex
  OR asset_signals.low_quality IS NOT excluded.low_quality OR asset_signals.trades IS NOT excluded.trades
  OR asset_signals.self_trade_pct IS NOT excluded.self_trade_pct
  OR asset_signals.first_trade_blk IS NOT excluded.first_trade_blk
  OR asset_signals.last_trade_blk IS NOT excluded.last_trade_blk
  OR asset_signals.dispenses IS NOT excluded.dispenses OR asset_signals.dispense_btc IS NOT excluded.dispense_btc
  OR asset_signals.distinct_traders IS NOT excluded.distinct_traders
  OR asset_signals.distinct_dispensers IS NOT excluded.distinct_dispensers
  OR asset_signals.recent_events IS NOT excluded.recent_events
  OR asset_signals.max_dispense_btc IS NOT excluded.max_dispense_btc
  OR asset_signals.max_trade_xcp IS NOT excluded.max_trade_xcp OR asset_signals.supply IS NOT excluded.supply
  OR asset_signals.max_realized_usd IS NOT excluded.max_realized_usd
  OR asset_signals.distinct_dispense_buyers IS NOT excluded.distinct_dispense_buyers
  OR asset_signals.max_dispense_btc_clean IS NOT excluded.max_dispense_btc_clean
  OR asset_signals.emblem_trades IS NOT excluded.emblem_trades
  OR asset_signals.active_trade_months IS NOT excluded.active_trade_months
  OR asset_signals.last_trade_time IS NOT excluded.last_trade_time
  OR asset_signals.clean_realized_usd IS NOT excluded.clean_realized_usd
  OR asset_signals.distinct_paid_buyers IS NOT excluded.distinct_paid_buyers
  OR asset_signals.clean_active_trade_months IS NOT excluded.clean_active_trade_months
  OR asset_signals.market_venue_count IS NOT excluded.market_venue_count`;

const HOLDER_UPDATE = `WITH identity AS (SELECT asset_id FROM asset_dictionary WHERE asset=?1),
  holding AS (${HOLDER_PROJECTION})
UPDATE asset_signals SET
  holders=holding.holders,top1_pct=holding.top1_pct,burned_pct=holding.burned_pct,
  holder_breadth=holding.holder_breadth,pct_creator_holders=holding.pct_creator_holders,
  avg_holder_dex=holding.avg_holder_dex
FROM holding
WHERE asset_signals.asset_id=(SELECT asset_id FROM identity)
  AND (asset_signals.holders IS NOT holding.holders
    OR asset_signals.top1_pct IS NOT holding.top1_pct
    OR asset_signals.burned_pct IS NOT holding.burned_pct
    OR asset_signals.holder_breadth IS NOT holding.holder_breadth
    OR asset_signals.pct_creator_holders IS NOT holding.pct_creator_holders
    OR asset_signals.avg_holder_dex IS NOT holding.avg_holder_dex)`;

// Heavy protocol assets (especially XCP with ~60k holders and ~130k order matches)
// read >500k rows per UPSERT. Never pack them into a multi-asset D1 batch where
// combined row reads can exceed D1's 10-second resource ceiling.
const SOLO_ASSETS = new Set(["XCP", "BTC"]);
const ASSET_UPSERT_BATCH = 10;
const ASSET_HOLDER_BATCH = 20;

/** Stage touched assets for asynchronous signal convergence instead of blocking hot event replay. */
export async function enqueueCoreAssetSignals(db: D1Database, assets: Iterable<string>): Promise<void> {
  const names = [...new Set(assets)].filter(Boolean);
  for (let index = 0; index < names.length; index += 90) {
    const chunk = names.slice(index, index + 90);
    await db
      .prepare(
        `INSERT INTO asset_signal_dirty(asset_id)
         SELECT asset_id FROM asset_dictionary WHERE asset IN (${chunk.map(() => "?").join(",")})
         ON CONFLICT(asset_id) DO NOTHING`,
      )
      .bind(...chunk)
      .run();
  }
}

/** Refresh volatile asset features from canonical relations for identities touched by an event batch. */
export async function rebuildCoreAssetSignals(db: D1Database, assets: Iterable<string>): Promise<number> {
  const unique = [...new Set(assets)].filter(Boolean);
  const solo = unique.filter((asset) => SOLO_ASSETS.has(asset));
  const regular = unique.filter((asset) => !SOLO_ASSETS.has(asset));
  for (const asset of solo) {
    await db.prepare(UPSERT).bind(asset).run();
  }
  for (let index = 0; index < regular.length; index += ASSET_UPSERT_BATCH) {
    await db.batch(regular.slice(index, index + ASSET_UPSERT_BATCH).map((asset) => db.prepare(UPSERT).bind(asset)));
  }
  return unique.length;
}

/** Refresh only the fields that depend on holder address projections. */
export async function rebuildCoreAssetHolderSignals(db: D1Database, assets: Iterable<string>): Promise<number> {
  const unique = [...new Set(assets)].filter(Boolean);
  const solo = unique.filter((asset) => SOLO_ASSETS.has(asset));
  const regular = unique.filter((asset) => !SOLO_ASSETS.has(asset));
  for (const asset of solo) {
    await db.prepare(HOLDER_UPDATE).bind(asset).run();
  }
  for (let index = 0; index < regular.length; index += ASSET_HOLDER_BATCH) {
    await db.batch(
      regular.slice(index, index + ASSET_HOLDER_BATCH).map((asset) => db.prepare(HOLDER_UPDATE).bind(asset)),
    );
  }
  return unique.length;
}

/** Bounded full-population repair cycle using the same convergent per-identity writer as event maintenance. */
export async function runCoreAssetSignalsStep(
  db: D1Database,
  limit = 120,
  force = false,
): Promise<{ processed: number; cursor: number; cycleComplete: boolean }> {
  const cursor = await getCoreStateInt(db, "asset_signals_cursor");
  // CROSS JOIN pins the join order: the planner otherwise drove this from asset_dictionary and
  // scanned all ~533k dictionary rows per tick to probe a usually-empty dirty queue.
  const dirty = await db
    .prepare(
      `SELECT dirty.asset_id,dictionary.asset FROM asset_signal_dirty dirty
       CROSS JOIN asset_dictionary dictionary ON dictionary.asset_id=dirty.asset_id
       ORDER BY dirty.asset_id LIMIT ?`,
    )
    .bind(limit)
    .all<{ asset_id: number; asset: string }>();
  if (dirty.results.length > 0) {
    // Checkpoint dirty queue deletions per slice so a large sweep backlog drains
    // durably without re-running completed assets if D1 throttles mid-step.
    for (let index = 0; index < dirty.results.length; index += ASSET_UPSERT_BATCH) {
      const slice = dirty.results.slice(index, index + ASSET_UPSERT_BATCH);
      await rebuildCoreAssetSignals(
        db,
        slice.map((row) => row.asset),
      );
      const ids = slice.map((row) => row.asset_id);
      await db
        .prepare(`DELETE FROM asset_signal_dirty WHERE asset_id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .run();
    }
    return { processed: dirty.results.length, cursor, cycleComplete: false };
  }
  const holderDirty = await db
    .prepare(
      `SELECT dirty.asset_id,dictionary.asset FROM asset_holder_signal_dirty dirty
       CROSS JOIN asset_dictionary dictionary ON dictionary.asset_id=dirty.asset_id
       ORDER BY dirty.asset_id LIMIT ?`,
    )
    .bind(limit)
    .all<{ asset_id: number; asset: string }>();
  if (holderDirty.results.length > 0) {
    for (let index = 0; index < holderDirty.results.length; index += ASSET_HOLDER_BATCH) {
      const slice = holderDirty.results.slice(index, index + ASSET_HOLDER_BATCH);
      await rebuildCoreAssetHolderSignals(
        db,
        slice.map((row) => row.asset),
      );
      const ids = slice.map((row) => row.asset_id);
      await db
        .prepare(`DELETE FROM asset_holder_signal_dirty WHERE asset_id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .run();
    }
    return { processed: holderDirty.results.length, cursor, cycleComplete: false };
  }
  if (cursor === 0 && !force && (await getCoreStateInt(db, "asset_signals_cycles")) > 0) {
    const tip =
      Number((await db.prepare(`SELECT MAX(block_index) tip FROM blocks`).first<{ tip: number }>())?.tip) || 0;
    const completed = await getCoreStateInt(db, "asset_signals_completed_block");
    if (tip - completed < FULL_REPAIR_INTERVAL) return { processed: 0, cursor: 0, cycleComplete: true };
  }
  const rows = await db
    .prepare(
      `SELECT dictionary.asset_id,dictionary.asset FROM asset_dictionary dictionary
       JOIN assets asset ON asset.asset_id=dictionary.asset_id
       WHERE dictionary.asset_id>? ORDER BY dictionary.asset_id LIMIT ?`,
    )
    .bind(cursor, limit)
    .all<{ asset_id: number; asset: string }>();
  if (rows.results.length === 0) {
    const lowQualityIssuers = await db
      .prepare(
        `SELECT issuer_id FROM asset_signals WHERE issuer_id IS NOT NULL
         GROUP BY issuer_id HAVING sum(low_quality)>=4
           AND sum(low_quality)*1.0/count(*)>=0.5`,
      )
      .all<{ issuer_id: number }>();
    for (let index = 0; index < lowQualityIssuers.results.length; index += 50) {
      await db.batch(
        lowQualityIssuers.results
          .slice(index, index + 50)
          .map(({ issuer_id }) =>
            db.prepare(`UPDATE asset_signals SET low_quality=1 WHERE low_quality=0 AND issuer_id=?`).bind(issuer_id),
          ),
      );
    }
    await setCoreState(db, "asset_signals_cursor", 0);
    await setCoreState(db, "asset_signals_cycles", (await getCoreStateInt(db, "asset_signals_cycles")) + 1);
    const tip =
      Number((await db.prepare(`SELECT MAX(block_index) tip FROM blocks`).first<{ tip: number }>())?.tip) || 0;
    await setCoreState(db, "asset_signals_completed_block", tip);
    return { processed: 0, cursor: 0, cycleComplete: true };
  }
  await rebuildCoreAssetSignals(
    db,
    rows.results.map((row) => row.asset),
  );
  const next = rows.results.at(-1)?.asset_id ?? cursor;
  await setCoreState(db, "asset_signals_cursor", next);
  return { processed: rows.results.length, cursor: next, cycleComplete: false };
}
