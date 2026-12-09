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
import { PERSONA } from "#api/reputation/config";
import { q } from "#api/db";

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

const STAGE2_CHUNK_SIZE = 15;

/** Stage 2: collector holders with a CHOSEN acquisition path, chunked sequentially into small asset
 *  batches so heavy airdrop seeds never hold single-threaded D1 long enough to stall other readers. */
export async function chosenCollectorCounts(db: D1Database, assetIds: number[]): Promise<ChosenCountRow[]> {
  if (assetIds.length === 0) return [];
  const ids = [...new Set(assetIds)];
  const rows: ChosenCountRow[] = [];
  for (let offset = 0; offset < ids.length; offset += STAGE2_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + STAGE2_CHUNK_SIZE);
    rows.push(...(await q<ChosenCountRow>(db, CHOSEN_COLLECTOR_COUNTS_SQL, JSON.stringify(chunk))));
  }
  return rows;
}
