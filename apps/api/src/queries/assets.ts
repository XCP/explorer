/**
 * Normalized asset query helpers shared by read/assets.ts: featured grid, holder makeup, and
 * latest USD rate. Legacy pre-normalization list/tab queries moved to queries/core-assets.ts.
 */
import type { FeaturedAsset, HolderTierRow, HolderArchetypes } from "@xcp/shared/assets";
import { q, one } from "#api/db";

/** Featured grid — highest-rated assets with art. */
export function featuredAssets(db: D1Database, limit: number): Promise<FeaturedAsset[]> {
  return q<FeaturedAsset>(
    db,
    `WITH ranked AS (
       SELECT rating.asset_id,dictionary.asset,rating.rating
       FROM asset_ratings rating
       JOIN asset_dictionary dictionary ON dictionary.asset_id=rating.asset_id
       WHERE 1
         AND EXISTS (
           SELECT 1 FROM entity_dictionary entity JOIN tags tag ON tag.entity_id=entity.entity_id
            WHERE entity.entity_type='asset' AND entity.entity_key=dictionary.asset AND tag.tag='has_media'
         )
       ORDER BY rating.rating DESC,dictionary.asset ASC LIMIT ?
     )
     SELECT ranked.asset,state.asset_longname,ROUND(ranked.rating,1) rating
     FROM ranked LEFT JOIN assets state ON state.asset_id=ranked.asset_id
     ORDER BY ranked.rating DESC,ranked.asset ASC`,
    limit,
  );
}

interface HolderMakeupRow extends HolderArchetypes {
  tiers_json: string;
  top_holder_pct: number | null;
}

export interface HolderMakeupProjection {
  tiers: HolderTierRow[];
  archetypes: HolderArchetypes;
  top_holder_pct: number | null;
}

/** Holder tiers, archetypes, and concentration from one holder pass. */
export async function holderMakeup(db: D1Database, asset: string): Promise<HolderMakeupProjection> {
  const row = await one<HolderMakeupRow>(
    db,
    `WITH holder AS (
       SELECT CAST(balance.quantity AS REAL) quantity,signal.is_exchange,signal.is_deposit,
         signal.is_emblem_vault,signal.is_burn,signal.survived_assets,signal.assets_held,
         COALESCE(signal.vault_scams,0)+COALESCE(signal.shell_scams,0)+COALESCE(signal.dump_scams,0) integrity,
         reputation.reputation
       FROM balances balance JOIN address_signals signal ON signal.address_id=balance.address_id
       LEFT JOIN address_reputations reputation ON reputation.address_id=balance.address_id
       WHERE balance.asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset=?1)
         AND balance.address_id IS NOT NULL AND CAST(balance.quantity AS INTEGER)>0
     ), classified AS (
       SELECT quantity,survived_assets,assets_held,SUM(quantity) OVER () total_quantity,
         CASE WHEN is_exchange=1 THEN 'Exchange' WHEN is_deposit=1 THEN 'Deposit'
              WHEN is_emblem_vault=1 THEN 'Vault' WHEN is_burn=1 THEN 'Burn'
              WHEN integrity>0 THEN 'Integrity flag' WHEN reputation>=99 THEN 'Exceptional'
              WHEN reputation>=90 THEN 'Strong' WHEN reputation>=50 THEN 'Established'
              WHEN reputation IS NOT NULL THEN 'Limited' ELSE 'Unrated' END tier
       FROM holder
     ), grouped AS (
       SELECT tier,COUNT(*) holders,ROUND(100.0*SUM(quantity)/MAX(total_quantity),1) pct_supply
       FROM classified GROUP BY tier
     ), totals AS (
       SELECT COALESCE(SUM(CASE WHEN survived_assets>=20 THEN 1 ELSE 0 END),0) creators,
         COALESCE(SUM(CASE WHEN assets_held>=500 THEN 1 ELSE 0 END),0) whales,
         COALESCE(SUM(CASE WHEN assets_held>=100 THEN 1 ELSE 0 END),0) collectors,
         COUNT(*) holders
       FROM classified
     )
     SELECT (SELECT json_group_array(json_object(
              'tier',tier,'holders',holders,'pct_supply',pct_supply)) FROM grouped) tiers_json,
       totals.creators,totals.whales,totals.collectors,totals.holders,
       (SELECT ROUND(signal.top1_pct,1) FROM asset_signals signal
         WHERE signal.asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset=?1)) top_holder_pct
     FROM totals`,
    asset,
  );
  return {
    tiers: row ? (JSON.parse(row.tiers_json) as HolderTierRow[]) : [],
    archetypes: {
      creators: row?.creators ?? 0,
      whales: row?.whales ?? 0,
      collectors: row?.collectors ?? 0,
      holders: row?.holders ?? 0,
    },
    top_holder_pct: row?.top_holder_pct ?? null,
  };
}

/** Latest daily USD rate for a currency (XCP/BTC/ETH) from the prices calendar — the newest priced day. */
export function latestUsdRate(db: D1Database, currency: string): Promise<{ usd: number } | null> {
  return one<{ usd: number }>(db, `SELECT usd FROM prices WHERE currency=? ORDER BY day DESC LIMIT 1`, currency);
}
