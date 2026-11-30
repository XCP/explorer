/** Emblem empty-shell and high-supply dump attribution, derived entirely from canonical relations. */
import type { Env } from "#api/env";
import { claimCoreMaintenance, getCoreStateInt, setCoreStateStatement } from "#api/indexer/core-state";

const HEAVY_DAILY = 144;
const HIGH_SUPPLY_DUMP = 1_000_000;

export const ENSURE_VAULT_SIGNAL_ROWS_SQL = `INSERT OR IGNORE INTO address_signals(address_id)
  SELECT btc_address_id FROM emblem_vaults WHERE btc_address_id IS NOT NULL
  UNION SELECT cracker_address_id FROM emblem_vaults WHERE cracker_address_id IS NOT NULL`;

export const REFRESH_VAULT_FLAGS_SQL = `UPDATE address_signals AS signal
  SET is_emblem_vault=EXISTS(SELECT 1 FROM emblem_vaults vault WHERE vault.btc_address_id=signal.address_id)
  WHERE signal.is_emblem_vault IS NOT
    EXISTS(SELECT 1 FROM emblem_vaults vault WHERE vault.btc_address_id=signal.address_id)`;

const VAULT_SCAM_CTE = `WITH attribution AS (
  SELECT cracker_id,COUNT(*) scams FROM (
    SELECT DISTINCT vault.cracker_address_id cracker_id,vault.contract_id,vault.token_id
    FROM emblem_vaults vault
    WHERE vault.cracker_address_id IS NOT NULL AND vault.cracked_at IS NOT NULL
      AND EXISTS(SELECT 1 FROM emblem_sales sale
        JOIN ethereum_blocks ethereum_block ON ethereum_block.block_number=sale.block_number
        WHERE sale.contract_id=vault.contract_id AND sale.token_id=vault.token_id
          AND ethereum_block.block_time>=vault.cracked_at)
  ) GROUP BY cracker_id
)`;

export const ENSURE_VAULT_SCAM_SIGNAL_ROWS_SQL = `${VAULT_SCAM_CTE}
  INSERT OR IGNORE INTO address_signals(address_id) SELECT cracker_id FROM attribution`;

export const REFRESH_VAULT_SCAM_SIGNALS_SQL = `${VAULT_SCAM_CTE}
  UPDATE address_signals AS signal SET vault_scams=COALESCE(
    (SELECT scams FROM attribution WHERE cracker_id=signal.address_id),0)
  WHERE signal.vault_scams IS NOT COALESCE(
    (SELECT scams FROM attribution WHERE cracker_id=signal.address_id),0)`;

// Legacy compatibility only. A large inbound-peer count is an activity shape, not an
// address identity: it can describe an exchange, collector, trader, distributor, or sink.
// Keep the column until a schema rebuild can remove it, but do not infer a "service" class.
export const REFRESH_LIKELY_SERVICE_SQL = `UPDATE address_signals SET likely_service=0 WHERE likely_service<>0`;

export const CLASSIFY_SCAM_SHELLS_SQL = `UPDATE emblem_vaults AS vault SET is_scam_shell=CASE WHEN
  vault.vault_kind='foreign' AND vault.claimed_asset_id IS NOT NULL AND COALESCE(vault.has_contents,0)=0
  AND EXISTS(SELECT 1 FROM emblem_vaults real
    WHERE real.vault_kind='single' AND real.contents_asset_id=vault.claimed_asset_id)
  THEN 1 ELSE 0 END
WHERE vault.is_scam_shell IS NOT CASE WHEN
  vault.vault_kind='foreign' AND vault.claimed_asset_id IS NOT NULL AND COALESCE(vault.has_contents,0)=0
  AND EXISTS(SELECT 1 FROM emblem_vaults real
    WHERE real.vault_kind='single' AND real.contents_asset_id=vault.claimed_asset_id)
  THEN 1 ELSE 0 END`;

// Enumerate shell sales once using the vault and token keys. A correlated scan
// of the sale history for each formerly active seller blocked the primary.
export const REFRESH_SCAM_SELLERS_SQL = `WITH counts AS MATERIALIZED (
  SELECT sale.seller_id,COUNT(DISTINCT vault.contract_id || ':' || vault.token_id) scams
  FROM emblem_vaults vault CROSS JOIN emblem_sales sale
    ON sale.contract_id=vault.contract_id AND sale.token_id=vault.token_id
  WHERE vault.is_scam_shell=1 AND sale.seller_id IS NOT NULL GROUP BY sale.seller_id
)
INSERT INTO emblem_scam_sellers(seller_id,scams)
  SELECT seller_id,scams FROM counts
  UNION ALL SELECT seller_id,0 FROM emblem_scam_sellers
    WHERE scams<>0 AND seller_id NOT IN (SELECT seller_id FROM counts)
  ON CONFLICT(seller_id) DO UPDATE SET scams=excluded.scams WHERE scams IS NOT excluded.scams`;

const ATTRIBUTION_CTE = `WITH edges AS (
    SELECT seller.seller_id,seller.scams,send.source_address_id funder_id,
      COUNT(DISTINCT vault.btc_address_id) funded_vaults
    FROM emblem_vaults vault
    CROSS JOIN emblem_sales sale ON vault.token_id=sale.token_id AND vault.contract_id=sale.contract_id
    CROSS JOIN emblem_scam_sellers seller ON seller.seller_id=sale.seller_id AND seller.scams>0
    CROSS JOIN sends send ON send.destination_address_id=vault.btc_address_id
    JOIN asset_dictionary asset ON asset.asset_id=send.asset_id AND asset.asset<>'XCP'
    WHERE vault.vault_kind='single' AND vault.btc_address_id IS NOT NULL AND send.source_address_id IS NOT NULL
    GROUP BY seller.seller_id,send.source_address_id
  ), ranked AS (
    SELECT *,ROW_NUMBER() OVER(PARTITION BY seller_id ORDER BY funded_vaults DESC,funder_id) position
    FROM edges
  ), attribution AS (
    SELECT funder_id,SUM(scams) scams FROM ranked WHERE position=1 AND funded_vaults>=2 GROUP BY funder_id
  )`;

export const ENSURE_SHELL_SIGNAL_ROWS_SQL = `${ATTRIBUTION_CTE}
  INSERT OR IGNORE INTO address_signals(address_id) SELECT funder_id FROM attribution`;

export const REFRESH_SHELL_SIGNALS_SQL = `${ATTRIBUTION_CTE}
  UPDATE address_signals AS signal SET shell_scams=COALESCE(
    (SELECT attribution.scams FROM attribution WHERE attribution.funder_id=signal.address_id),0)
  WHERE signal.shell_scams IS NOT COALESCE(
    (SELECT attribution.scams FROM attribution WHERE attribution.funder_id=signal.address_id),0)`;

export const CLASSIFY_DUMP_VAULTS_SQL = `UPDATE emblem_vaults AS vault SET is_dump=CASE WHEN
  vault.vault_kind='single' AND COALESCE(vault.contents_qty,1)<=1
  AND EXISTS(SELECT 1 FROM asset_signals signal
    WHERE signal.asset_id=vault.contents_asset_id AND signal.supply>=${HIGH_SUPPLY_DUMP})
  AND EXISTS(SELECT 1 FROM emblem_sales sale
    WHERE sale.token_id=vault.token_id AND sale.contract_id=vault.contract_id)
  THEN 1 ELSE 0 END
WHERE vault.is_dump IS NOT CASE WHEN
  vault.vault_kind='single' AND COALESCE(vault.contents_qty,1)<=1
  AND EXISTS(SELECT 1 FROM asset_signals signal
    WHERE signal.asset_id=vault.contents_asset_id AND signal.supply>=${HIGH_SUPPLY_DUMP})
  AND EXISTS(SELECT 1 FROM emblem_sales sale
    WHERE sale.token_id=vault.token_id AND sale.contract_id=vault.contract_id)
  THEN 1 ELSE 0 END`;

const DUMP_CTE = `WITH attribution AS (
    SELECT send.source_address_id address_id,COUNT(DISTINCT vault.contract_id || ':' || vault.token_id) scams
    FROM emblem_vaults vault CROSS JOIN sends send
      ON send.destination_address_id=vault.btc_address_id AND send.asset_id=vault.contents_asset_id
    JOIN asset_dictionary asset ON asset.asset_id=send.asset_id AND asset.asset<>'XCP'
    WHERE vault.is_dump=1 AND send.source_address_id IS NOT NULL GROUP BY send.source_address_id
  )`;

export const ENSURE_DUMP_SIGNAL_ROWS_SQL = `${DUMP_CTE}
  INSERT OR IGNORE INTO address_signals(address_id) SELECT address_id FROM attribution`;

export const REFRESH_DUMP_SIGNALS_SQL = `${DUMP_CTE}
  UPDATE address_signals AS signal SET dump_scams=COALESCE(
    (SELECT attribution.scams FROM attribution WHERE attribution.address_id=signal.address_id),0)
  WHERE signal.dump_scams IS NOT COALESCE(
    (SELECT attribution.scams FROM attribution WHERE attribution.address_id=signal.address_id),0)`;

export async function buildScamAttribution(env: Env, force = false): Promise<Record<string, unknown>> {
  const tip = Number(
    (await env.CORE_DB.prepare(`SELECT MAX(block_index) block FROM blocks`).first<{ block: number }>())?.block ?? 0,
  );
  const last = await getCoreStateInt(env.CORE_DB, "scam_attrib_block");
  if (!force && tip - last < HEAVY_DAILY) return { skipped: "not due", tip, last };

  const retryKey = "scam_attrib_retry_after";
  if (!(await claimCoreMaintenance(env.CORE_DB, retryKey, Math.floor(Date.now() / 1000), 21600)))
    return { skipped: "attribution cooling down", tip, last };

  await env.CORE_DB.batch([
    env.CORE_DB.prepare(ENSURE_VAULT_SIGNAL_ROWS_SQL),
    env.CORE_DB.prepare(REFRESH_VAULT_FLAGS_SQL),
    env.CORE_DB.prepare(CLASSIFY_SCAM_SHELLS_SQL),
    env.CORE_DB.prepare(REFRESH_SCAM_SELLERS_SQL),
  ]);
  await env.CORE_DB.prepare(ENSURE_SHELL_SIGNAL_ROWS_SQL).run();
  await env.CORE_DB.prepare(REFRESH_SHELL_SIGNALS_SQL).run();
  await env.CORE_DB.prepare(CLASSIFY_DUMP_VAULTS_SQL).run();
  await env.CORE_DB.prepare(ENSURE_DUMP_SIGNAL_ROWS_SQL).run();
  await env.CORE_DB.prepare(REFRESH_DUMP_SIGNALS_SQL).run();
  await env.CORE_DB.prepare(ENSURE_VAULT_SCAM_SIGNAL_ROWS_SQL).run();
  await env.CORE_DB.prepare(REFRESH_VAULT_SCAM_SIGNALS_SQL).run();
  await env.CORE_DB.prepare(REFRESH_LIKELY_SERVICE_SQL).run();
  await env.CORE_DB.batch([
    setCoreStateStatement(env.CORE_DB, "scam_attrib_block", tip),
    setCoreStateStatement(env.CORE_DB, retryKey, 0),
  ]);

  const summary = await env.CORE_DB.prepare(
    `SELECT
      (SELECT COUNT(*) FROM emblem_vaults WHERE is_scam_shell=1) genuine_shells,
      (SELECT COUNT(*) FROM emblem_scam_sellers WHERE scams>0) scam_sellers,
      (SELECT COUNT(*) FROM address_signals WHERE shell_scams>0) btc_identities,
      (SELECT COALESCE(SUM(shell_scams),0) FROM address_signals) attributed_shells,
      (SELECT COUNT(*) FROM emblem_vaults WHERE is_dump=1) dump_vaults,
      (SELECT COUNT(*) FROM address_signals WHERE dump_scams>0) dump_actors,
      (SELECT COALESCE(SUM(dump_scams),0) FROM address_signals) attributed_dumps`,
  ).first<Record<string, number>>();
  return { tip, ...(summary ?? {}) };
}
