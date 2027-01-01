/**
 * What an Emblem vault held when it first sold. A vault's address is public, so anyone can send to it
 * afterwards, and airdrops to every holder of a famous card land in its vaults too. Counting everything that
 * ever arrived turned one-card vaults into bundles and hid their sales from the card.
 *
 * Balances come from the ledger, which records every credit and debit however the card moved. Some tokens
 * sold before their address was filled; for those, the first day of arrivals is what the vault was made for.
 */
const FIRST_DAY_BLOCKS = 144;

export interface FirstSaleHolding {
  asset: string;
  quantity: number;
  /** When the holding was read: a card that left earlier and came back was not cracked. */
  at: number;
}

/** Holdings by vault rowid. Vaults that never sold, or held nothing, are absent. */
export async function holdingsAtFirstSale(
  db: D1Database,
  rowids: readonly number[],
): Promise<Map<number, FirstSaleHolding[]>> {
  const byVault = new Map<number, FirstSaleHolding[]>();
  if (!rowids.length) return byVault;
  if (rowids.some((rowid) => !Number.isSafeInteger(rowid) || rowid <= 0)) throw new Error("invalid Emblem vault rowid");
  const { results } = await db
    .prepare(
      `WITH sold AS MATERIALIZED (
         SELECT vault.rowid vault_rowid,vault.btc_address_id address_id,
           (SELECT block.block_index FROM blocks block WHERE block.block_time<(
              SELECT MIN(ethereum_block.block_time) FROM emblem_sales sale
              JOIN ethereum_blocks ethereum_block ON ethereum_block.block_number=sale.block_number
              WHERE sale.contract_id=vault.contract_id AND sale.token_id=vault.token_id
            ) ORDER BY block.block_time DESC LIMIT 1) sale_block,
           (SELECT MIN(event.block_index) FROM ledger_events event INDEXED BY idx_ledger_address_page
              JOIN asset_dictionary asset ON asset.asset_id=event.asset_id
             WHERE event.address_id=vault.btc_address_id AND event.direction=1 AND asset.asset<>'XCP') arrival_block
         FROM emblem_vaults vault WHERE vault.rowid IN (${rowids.join(",")})
       ), cutoff AS MATERIALIZED (
         SELECT vault_rowid,address_id,
           CASE WHEN arrival_block>sale_block THEN arrival_block+${FIRST_DAY_BLOCKS} ELSE sale_block END block_index
         FROM sold WHERE sale_block IS NOT NULL AND arrival_block IS NOT NULL
       )
       SELECT cutoff.vault_rowid,asset.asset,
         SUM(CASE event.direction WHEN 1 THEN 1 ELSE -1 END*CAST(event.quantity AS INTEGER))
           /CASE WHEN registered.divisible=1 THEN 1e8 ELSE 1.0 END quantity,
         (SELECT block.block_time FROM blocks block WHERE block.block_index<=cutoff.block_index
           ORDER BY block.block_index DESC LIMIT 1) at
       FROM cutoff
       CROSS JOIN ledger_events event INDEXED BY idx_ledger_address_page
         ON event.address_id=cutoff.address_id AND event.block_index<=cutoff.block_index
       JOIN asset_dictionary asset ON asset.asset_id=event.asset_id
       LEFT JOIN assets registered ON registered.asset_id=event.asset_id
       WHERE asset.asset<>'XCP'
       GROUP BY cutoff.vault_rowid,event.asset_id
       HAVING SUM(CASE event.direction WHEN 1 THEN 1 ELSE -1 END*CAST(event.quantity AS INTEGER))>0`,
    )
    .all<FirstSaleHolding & { vault_rowid: number }>();
  for (const { vault_rowid, asset, quantity, at } of results) {
    const held = byVault.get(vault_rowid) ?? [];
    held.push({ asset, quantity, at });
    byVault.set(vault_rowid, held);
  }
  return byVault;
}
