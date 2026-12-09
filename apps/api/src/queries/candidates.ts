/**
 * Collection-candidate discovery — the SQL behind GET /v2/collections/candidates. Surfaces untagged
 * assets the collector base has already chosen: ranked by how many collector-persona addresses hold
 * them through a CHOSEN acquisition path — a trade, a dispense, or a send from anyone except the
 * asset's dominant distributor. That last clause is the airdrop gate: a single address spraying an
 * asset to nine thousand wallets manufactures holders, not collectors (ground truth: XCERPASS reads
 * 81% "collectors" by raw holding and 0% by choice; FoldingCoin reads 98% by choice).
 *
 * Two bounded stages keep the work below D1's CPU limit: seeds (raw collector-held ranking), then
 * chosen counts over only those seeds. The second stage uses one JSON bind, avoiding both repeated
 * collector scans and D1's SQL-variable ceiling.
 */
import type { Envelope } from "@xcp/shared/envelope";
import type { CollectionCandidate, CollectionCandidatesPayload } from "@xcp/shared/collections";
import type { Env } from "#api/env";
import { PERSONA } from "#api/reputation/config";
import { q, retryOverloadedRead } from "#api/db";

export const COLLECTION_CANDIDATES_CACHE_KEY = "collection-candidates:chosen:2";
export const COLLECTION_CANDIDATES_TTL = 86_400;
const REFRESH_AHEAD_SECONDS = 2 * 3600;
const SEED_LIMIT = 150;
const BOARD_SIZE = 100;

const COLLECTION_SOURCES = "'manual','issuer','discovered','collection','digirare','tokenscan'";

// The H2 global persona, collector-primary — the same thresholds the address header and the
// collection holder-makeup use (reputation/config.ts), so "collector" means one thing everywhere.
const COLLECTOR_PREDICATE = `s.is_exchange=0 AND s.is_deposit=0 AND s.is_emblem_vault=0 AND s.is_burn=0
    AND s.vault_scams+s.shell_scams+s.dump_scams=0 AND r.reputation IS NOT NULL
    AND s.assets_held>0 AND s.assets_held >= ${PERSONA.collectorFloor}
    AND MIN(ln(1+s.assets_held+0.5*s.assets_received)/ln(1+${PERSONA.collectorCap}), 1.0) > MAX(
      CASE WHEN s.assets_issued+s.stamps_created+2*s.src20_deploys >= ${PERSONA.creatorFloor}
        THEN MIN(ln(1+s.assets_issued+s.stamps_created+2*s.src20_deploys)/ln(1+${PERSONA.creatorCap}), 1.0) ELSE 0 END,
      CASE WHEN s.dispenses >= ${PERSONA.merchantFloor}
        THEN MIN(ln(1+s.dispenses)/ln(1+${PERSONA.merchantCap}), 1.0) ELSE 0 END,
      CASE WHEN s.dex_trades >= ${PERSONA.traderFloor}
        THEN MIN(ln(1+s.dex_trades)/ln(1+${PERSONA.traderCap}), 1.0) ELSE 0 END)`;

const COLLECTOR_SET = `SELECT s.address_id
  FROM address_signals s INDEXED BY idx_address_signals_assets_held
  JOIN address_reputations r ON r.address_id=s.address_id
  WHERE ${COLLECTOR_PREDICATE}`;

export interface CandidateSeedRow {
  asset_id: number;
  asset: string;
  asset_longname: string | null;
  issuer: string | null;
  collector_holders: number;
  holders: number | null;
}

/** Stage 1: untagged assets ranked by raw collector-persona holders (airdrops still inflate this —
 *  stage 2 deflates them). Low-quality assets never seed: both the computed signal and the curated
 *  lowq set (the owner's standing verdicts, which also feed the signal on its next rebuild). */
export function collectorCandidateSeeds(db: D1Database, limit = 150): Promise<CandidateSeedRow[]> {
  return q<CandidateSeedRow>(
    db,
    `WITH collectors AS MATERIALIZED (${COLLECTOR_SET}),
     holder_counts AS MATERIALIZED (
       SELECT b.asset_id,COUNT(*) collector_holders
       FROM collectors c
       CROSS JOIN balances b INDEXED BY idx_balances_address_asset
       WHERE b.address_id=c.address_id AND CAST(b.quantity AS INTEGER)>0
       GROUP BY b.asset_id HAVING COUNT(*)>=5
     ), tagged_assets AS MATERIALIZED (
       SELECT DISTINCT dictionary.asset_id
       FROM collection_membership_evidence evidence
       JOIN entity_dictionary entity ON entity.entity_id=evidence.entity_id AND entity.entity_type='asset'
       JOIN asset_dictionary dictionary ON dictionary.asset=entity.entity_key
       WHERE evidence.source IN (${COLLECTION_SOURCES})
     ), curated_lowq AS MATERIALIZED (
       SELECT dictionary.asset_id FROM curated
       JOIN asset_dictionary dictionary ON dictionary.asset=curated.key
       WHERE curated.kind='lowq'
     )
     SELECT counts.asset_id, d.asset, a.asset_longname,
            issuer_address.address issuer,
            counts.collector_holders, sig.holders
     FROM holder_counts counts
     JOIN asset_dictionary d ON d.asset_id=counts.asset_id
     LEFT JOIN assets a ON a.asset_id=counts.asset_id
     LEFT JOIN address_dictionary issuer_address ON issuer_address.address_id=a.issuer_id
     LEFT JOIN asset_signals sig ON sig.asset_id=counts.asset_id
     WHERE d.asset NOT IN ('XCP','BTC')
       AND COALESCE(sig.low_quality,0)=0
       AND counts.asset_id NOT IN (SELECT asset_id FROM curated_lowq)
       AND counts.asset_id NOT IN (SELECT asset_id FROM tagged_assets)
     ORDER BY counts.collector_holders DESC,counts.asset_id LIMIT ?`,
    limit,
  );
}

export interface ChosenCountRow {
  asset_id: number;
  chosen_collectors: number;
}

/** Stage 2 SQL: collector holders with a CHOSEN acquisition path — any dispense, any DEX match, or a
 *  send from anyone but the asset's single widest-reaching sender.
 *
 *  Every arm uses `target t CROSS JOIN <table> INDEXED BY ...` and the outer query drives from
 *  `acquirers acq CROSS JOIN ...`: without explicit join order, SQLite flips the joins and full-scans
 *  sends, dispenses, order_matches (twice), and balances. Materializing distinct send_edges once per
 *  small asset chunk avoids scanning sends twice and eliminates COUNT(DISTINCT) in sender_reach. */
export const CHOSEN_COLLECTOR_COUNTS_SQL = `WITH target(asset_id) AS MATERIALIZED (SELECT CAST(value AS INTEGER) FROM json_each(?)),
     send_edges AS MATERIALIZED (
       SELECT DISTINCT s.asset_id, s.source_id, s.destination_id
       FROM target t
       CROSS JOIN sends s INDEXED BY idx_sends_asset ON s.asset_id=t.asset_id
       WHERE s.destination_id IS NOT NULL
     ), sender_reach AS (
       SELECT asset_id, source_id,
              ROW_NUMBER() OVER (PARTITION BY asset_id ORDER BY COUNT(*) DESC, source_id ASC) rn
       FROM send_edges
       GROUP BY asset_id, source_id
     ), top_sender AS MATERIALIZED (
       SELECT asset_id, source_id FROM sender_reach WHERE rn=1
     ), acquirers AS (
       SELECT e.asset_id, e.destination_id address_id
       FROM send_edges e
       LEFT JOIN top_sender m ON m.asset_id=e.asset_id AND m.source_id=e.source_id
       WHERE m.asset_id IS NULL
       UNION
       SELECT dis.asset_id, dis.destination_id
       FROM target t
       CROSS JOIN dispenses dis INDEXED BY idx_dispenses_asset ON dis.asset_id=t.asset_id
       UNION
       SELECT t.asset_id, om.tx1_address_id
       FROM target t
       CROSS JOIN order_matches om INDEXED BY idx_order_matches_forward_asset ON om.forward_asset_id=t.asset_id
       WHERE om.tx1_address_id IS NOT NULL
       UNION
       SELECT t.asset_id, om.tx0_address_id
       FROM target t
       CROSS JOIN order_matches om INDEXED BY idx_order_matches_backward_asset ON om.backward_asset_id=t.asset_id
       WHERE om.tx0_address_id IS NOT NULL
     )
     SELECT b.asset_id, COUNT(DISTINCT b.address_id) chosen_collectors
     FROM acquirers acq
     CROSS JOIN address_signals s ON s.address_id=acq.address_id
     CROSS JOIN balances b INDEXED BY idx_balances_asset_address
       ON b.asset_id=acq.asset_id AND b.address_id=acq.address_id
     CROSS JOIN address_reputations r ON r.address_id=b.address_id
     WHERE CAST(b.quantity AS INTEGER)>0 AND ${COLLECTOR_PREDICATE}
     GROUP BY b.asset_id`;

const STAGE2_CHUNK_SIZE = 10;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Partition seeds round-robin across chunks so the highest-holder assets (which carry the most
 *  historical sends, e.g. LTBCOIN / FLDC / SJCX) spread across separate D1 statements instead of
 *  clustering into chunk 0 and tripping D1's per-window CPU breaker. */
export function interleaveAssetChunks(ids: number[], chunkSize = STAGE2_CHUNK_SIZE): number[][] {
  if (ids.length === 0) return [];
  const chunkCount = Math.ceil(ids.length / chunkSize);
  const chunks: number[][] = Array.from({ length: chunkCount }, () => []);
  for (let i = 0; i < ids.length; i++) chunks[i % chunkCount]!.push(ids[i]!);
  return chunks;
}

export interface CandidateBuildOptions {
  pauseMs?: number;
  retryOverload?: boolean;
}

/** Stage 2: collector holders with a CHOSEN acquisition path, interleaved into small sequential
 *  batches so heavy seeds never hold single-threaded D1 long enough to stall other readers. */
export async function chosenCollectorCounts(
  db: D1Database,
  assetIds: number[],
  options: CandidateBuildOptions = {},
): Promise<ChosenCountRow[]> {
  if (assetIds.length === 0) return [];
  const { pauseMs = 0, retryOverload = false } = options;
  const chunks = interleaveAssetChunks([...new Set(assetIds)], STAGE2_CHUNK_SIZE);
  const rows: ChosenCountRow[] = [];
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0 && pauseMs > 0) await pause(pauseMs);
    const run = () => q<ChosenCountRow>(db, CHOSEN_COLLECTOR_COUNTS_SQL, JSON.stringify(chunks[i]!));
    rows.push(...(retryOverload ? await retryOverloadedRead(run) : await run()));
  }
  return rows;
}

export async function buildCollectionCandidates(
  db: D1Database,
  options: CandidateBuildOptions = {},
): Promise<Envelope<CollectionCandidatesPayload>> {
  const { pauseMs = 0, retryOverload = false } = options;
  const runSeeds = () => collectorCandidateSeeds(db, SEED_LIMIT);
  const seeds = retryOverload ? await retryOverloadedRead(runSeeds) : await runSeeds();
  if (pauseMs > 0) await pause(pauseMs);
  const chosen = new Map<number, number>();
  for (const row of await chosenCollectorCounts(
    db,
    seeds.map((seed) => seed.asset_id),
    { pauseMs: Math.min(pauseMs, 500), retryOverload },
  )) {
    chosen.set(row.asset_id, row.chosen_collectors);
  }
  const board: CollectionCandidate[] = seeds
    .map((seed) => ({
      asset: seed.asset,
      asset_longname: seed.asset_longname,
      issuer: seed.issuer,
      chosen_collectors: chosen.get(seed.asset_id) ?? 0,
      collector_holders: seed.collector_holders,
      holders: seed.holders,
    }))
    .filter((row) => row.chosen_collectors > 0)
    .sort((a, b) => b.chosen_collectors - a.chosen_collectors)
    .slice(0, BOARD_SIZE);
  return { result: { candidates: board } };
}

/** Daily scheduled refresh for GET /v2/collections/candidates. On all other ticks this is a single
 *  PK lookup (<1 ms); once every ~22h it computes the board gently in interleaved chunks so no
 *  public HTTP request ever has to run the multi-million-row aggregate inline. */
export async function refreshCollectionCandidates(
  env: Env,
  options: CandidateBuildOptions = { pauseMs: 1_500, retryOverload: true },
): Promise<{ refreshed: boolean; candidates?: number }> {
  const now = Math.floor(Date.now() / 1000);
  const current = await env.CORE_DB.prepare(`SELECT expires_at, length(body) body_len FROM cache WHERE key=?`)
    .bind(COLLECTION_CANDIDATES_CACHE_KEY)
    .first<{ expires_at: number; body_len: number }>();
  if (current && current.body_len > 0 && current.expires_at - now > REFRESH_AHEAD_SECONDS) {
    return { refreshed: false };
  }
  const envelope = await buildCollectionCandidates(env.CORE_DB, options);
  const body = JSON.stringify(envelope);
  const write = () =>
    env.CORE_DB.prepare(
      `INSERT INTO cache (key,body,ctype,expires_at,refreshing_until) VALUES (?,?,'application/json',?,0)
       ON CONFLICT(key) DO UPDATE SET body=excluded.body, ctype=excluded.ctype,
         expires_at=excluded.expires_at, refreshing_until=0`,
    )
      .bind(COLLECTION_CANDIDATES_CACHE_KEY, body, Math.floor(Date.now() / 1000) + COLLECTION_CANDIDATES_TTL)
      .run();
  if (options.retryOverload) await retryOverloadedRead(write);
  else await write();
  return { refreshed: true, candidates: envelope.result.candidates.length };
}
