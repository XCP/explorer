/** Reads behind the card market report. Built on a schedule, never on a public request. */
import { q } from "#api/db";

export interface CardRow {
  asset_id: number;
  asset: string;
  tags: string;
  supply: number | null;
  low_quality: number;
}

/** Every asset in a listed collection, with whether its trading is flagged as not a real market. */
export function collectionCards(db: D1Database): Promise<CardRow[]> {
  return q<CardRow>(
    db,
    `SELECT dictionary.asset_id, dictionary.asset, GROUP_CONCAT(DISTINCT evidence.tag) tags, signals.supply,
            COALESCE(signals.low_quality,0) low_quality
       FROM collection_membership_evidence evidence
       JOIN entity_dictionary entity ON entity.entity_id=evidence.entity_id AND entity.entity_type='asset'
       JOIN asset_dictionary dictionary ON dictionary.asset=entity.entity_key
       LEFT JOIN asset_signals signals ON signals.asset_id=dictionary.asset_id
      GROUP BY dictionary.asset_id`,
  );
}

/** Copies held by burn addresses, which the recorded supply still counts. */
export function burnedCopies(db: D1Database): Promise<{ asset_id: number; burned: number }[]> {
  return q<{ asset_id: number; burned: number }>(
    db,
    `SELECT balance.asset_id,
            SUM(CAST(balance.quantity AS REAL)/(CASE WHEN assets.divisible=1 THEN 1e8 ELSE 1 END)) burned
       FROM address_signals signal INDEXED BY idx_address_signals_burns
       JOIN balances balance INDEXED BY idx_balances_address_asset ON balance.address_id=signal.address_id
       JOIN assets ON assets.asset_id=balance.asset_id
      WHERE signal.is_burn=1
      GROUP BY balance.asset_id`,
  );
}

/** Wallets holding each card, and the share in the largest. Burn addresses are not holders. */
export function cardHolders(
  db: D1Database,
  assetIds: readonly number[],
): Promise<{ asset_id: number; wallets: number; largest: number }[]> {
  return q<{ asset_id: number; wallets: number; largest: number }>(
    db,
    `SELECT balance.asset_id, COUNT(DISTINCT COALESCE(balance.address_id,balance.utxo_address_id)) wallets,
            MAX(CAST(balance.quantity AS REAL))/SUM(CAST(balance.quantity AS REAL)) largest
       FROM json_each(?1) wanted
      CROSS JOIN balances balance INDEXED BY idx_balances_asset_quantity
         ON balance.asset_id=wanted.value AND CAST(balance.quantity AS INTEGER)>0
       LEFT JOIN address_signals signal ON signal.address_id=COALESCE(balance.address_id,balance.utxo_address_id)
      WHERE COALESCE(signal.is_burn,0)=0
      GROUP BY balance.asset_id`,
    JSON.stringify(assetIds),
  );
}

export interface CardSaleRow {
  asset_id: number;
  block_time: number;
  venue: string;
  currency: string;
  total: number;
  usd_value: number;
  quantity: number;
  buyer_id: number | null;
  seller_id: number | null;
  /** Only for private deals, which can also be a sale another venue already reported. */
  otc_tx: string | null;
}

/** Sales of one asset for a known price: no bundles, scams, empty vaults or sales to oneself. */
export function singleAssetSales(db: D1Database, from: number, to: number): Promise<CardSaleRow[]> {
  return q<CardSaleRow>(
    db,
    `SELECT asset_id, block_time, venue, currency, total, usd_value, quantity, buyer_id, seller_id,
            CASE WHEN venue='otc' THEN lower(hex(tx_hash)) END otc_tx
       FROM trades
      WHERE block_time>=?1 AND block_time<?2 AND asset_id IS NOT NULL AND usd_value>0 AND quantity>0
        AND COALESCE(sale_class,'single') IN ('single','real','likely','corroborated')
        AND (buyer_id IS NULL OR seller_id IS NULL OR buyer_id<>seller_id)`,
    from,
    to,
  );
}

export function bitcoinDailyUsd(db: D1Database): Promise<{ day: string; usd: number }[]> {
  return q<{ day: string; usd: number }>(db, `SELECT day, usd FROM prices WHERE currency='BTC' ORDER BY day`);
}

export function addressIds(
  db: D1Database,
  addresses: readonly string[],
): Promise<{ address_id: number; address: string }[]> {
  return q<{ address_id: number; address: string }>(
    db,
    `SELECT address_id, address FROM address_dictionary WHERE address IN (SELECT value FROM json_each(?1))`,
    JSON.stringify(addresses),
  );
}

export interface StampMonthRow {
  month: string;
  sales: number;
  usd: number;
  buyers: number;
}

const STAMP_ASSETS = `SELECT DISTINCT dictionary.asset_id, tag.entity_id
  FROM tags tag
  JOIN entity_dictionary entity ON entity.entity_id=tag.entity_id AND entity.entity_type='asset'
  JOIN asset_dictionary dictionary ON dictionary.asset=entity.entity_key
  WHERE tag.tag='stamp'`;

export function stampMonths(db: D1Database, from: number): Promise<StampMonthRow[]> {
  return q<StampMonthRow>(
    db,
    `WITH stamps AS MATERIALIZED (${STAMP_ASSETS})
     SELECT strftime('%Y-%m',trade.block_time,'unixepoch') month, COUNT(*) sales,
            ROUND(SUM(trade.usd_value)) usd, COUNT(DISTINCT trade.buyer_id) buyers
       FROM stamps
       JOIN assets asset ON asset.asset_id=stamps.asset_id
       LEFT JOIN asset_signals signals ON signals.asset_id=stamps.asset_id
       CROSS JOIN trades trade ON trade.asset_id=stamps.asset_id
      WHERE trade.block_time>=?1 AND trade.usd_value>0
        AND COALESCE(signals.low_quality,0)=0 AND COALESCE(CAST(asset.supply_normalized AS REAL),0)<1000000
        AND (trade.venue<>'emblem' OR trade.sale_class='real')
        AND (trade.buyer_id IS NULL OR trade.seller_id IS NULL OR trade.buyer_id<>trade.seller_id)
      GROUP BY month ORDER BY month`,
    from,
  );
}

/** Stamps that are art rather than SRC-20 or SRC-721 records, and the wallets that issued them. */
export async function stampCensus(db: D1Database): Promise<{ art: number; makers: number }> {
  const [row] = await q<{ art: number; makers: number }>(
    db,
    `WITH stamps AS MATERIALIZED (${STAMP_ASSETS})
     SELECT COUNT(*) art, COUNT(DISTINCT asset.issuer_id) makers
       FROM stamps JOIN assets asset ON asset.asset_id=stamps.asset_id
      WHERE NOT EXISTS(
        SELECT 1 FROM tags other WHERE other.entity_id=stamps.entity_id AND other.tag IN ('src20','src721')
      )`,
  );
  return { art: row?.art ?? 0, makers: row?.makers ?? 0 };
}
