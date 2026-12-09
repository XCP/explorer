/**
 * Vault queries — the SQL behind GET /v2/vaults (Emblem Vault overview). "What's inside" is always derived
 * from our OWN Counterparty ledger (balances/sends), never trusted from Emblem.
 */
import type { Envelope } from "@xcp/shared/envelope";
import type { VaultsPayload } from "@xcp/shared/emblem";
import type { MetricPoint } from "@xcp/shared/stats";
import type { Env } from "#api/env";
import { q, one, retryOverloadedRead } from "#api/db";

export const VAULTS_CACHE_KEY = "vaults";
export const VAULTS_CACHE_TTL = 21_600;
const VAULTS_REFRESH_AHEAD_SECONDS = 3_600;

type VaultSummary = NonNullable<VaultsPayload["summary"]>;
type VaultTopAsset = VaultsPayload["top_assets"][number];
type VaultTopAddr = VaultsPayload["top_funders"][number];
type SaleClassRow = VaultsPayload["sales_by_class"][number];
type TopSoldRow = VaultsPayload["top_sold_assets"][number];

/** Honest vault census (Counterparty vs foreign) + the Emblem sales market (count + realized USD). */
export function vaultSummary(db: D1Database): Promise<VaultSummary | null> {
  return one<VaultSummary>(
    db,
    `WITH census AS (
       SELECT COUNT(*) total_vaults,
              SUM(vault_kind IN ('single','multi')) counterparty_vaults,
              SUM(vault_kind='foreign') foreign_vaults,
              SUM(is_scam_shell=1) scam_shells
         FROM emblem_vaults
     ), funded AS (
       SELECT COUNT(DISTINCT vault.token_id) funded_vaults
         FROM emblem_vaults vault
         CROSS JOIN balances balance INDEXED BY idx_balances_address_asset
           ON balance.address_id=vault.btc_address_id AND CAST(balance.quantity AS INTEGER)>0
     ), market AS (
       SELECT COUNT(*) sales,
              COALESCE(ROUND(SUM(CASE WHEN sale_class IN ('real','bundle') THEN usd_value ELSE 0 END)),0) realized_usd
         FROM trades WHERE venue='emblem'
     )
     SELECT census.*,funded.funded_vaults,market.sales,market.realized_usd FROM census,funded,market`,
  );
}

/** Emblem sales split by verdict: real (attributed CP card) / bundle / scam_empty / non_counterparty. */
export function vaultSalesByClass(db: D1Database): Promise<SaleClassRow[]> {
  return q<SaleClassRow>(
    db,
    `SELECT COALESCE(sale_class,'unknown') sale_class, COUNT(*) sales, COALESCE(ROUND(SUM(COALESCE(usd_value,0))),0) usd
       FROM trades WHERE venue='emblem' GROUP BY sale_class ORDER BY usd DESC`,
  );
}

/** Most-sold Counterparty cards on the Emblem (ETH) market — realized USD of REAL sales only. */
export function vaultTopSoldAssets(db: D1Database): Promise<TopSoldRow[]> {
  return q<TopSoldRow>(
    db,
    `SELECT dictionary.asset, asset.asset_longname, COALESCE(ROUND(SUM(trade.usd_value)),0) usd, COUNT(*) sales
       FROM trades trade
       JOIN asset_dictionary dictionary ON dictionary.asset_id=trade.asset_id
       LEFT JOIN assets asset ON asset.asset_id=trade.asset_id
      WHERE trade.venue='emblem' AND trade.sale_class='real' AND trade.usd_value>0
      GROUP BY trade.asset_id ORDER BY usd DESC LIMIT 15`,
  );
}

/** Most-vaulted assets: held in the most distinct vault boxes. */
export function vaultTopAssets(db: D1Database): Promise<VaultTopAsset[]> {
  return q<VaultTopAsset>(
    db,
    `SELECT dictionary.asset, asset.asset_longname, COUNT(DISTINCT b.address_id) vaults
       FROM emblem_vaults e
       CROSS JOIN balances b INDEXED BY idx_balances_address_asset
         ON b.address_id=e.btc_address_id AND CAST(b.quantity AS INTEGER)>0
       JOIN asset_dictionary dictionary ON dictionary.asset_id=b.asset_id
       LEFT JOIN assets asset ON asset.asset_id=b.asset_id
      GROUP BY b.asset_id ORDER BY vaults DESC LIMIT 15`,
  );
}

/** Top funders: addresses that sent assets INTO vaults, by distinct vaults touched. */
export function vaultTopFunders(db: D1Database): Promise<VaultTopAddr[]> {
  return q<VaultTopAddr>(
    db,
    `SELECT address.address, COUNT(DISTINCT send.destination_id) vaults
       FROM emblem_vaults vault
       CROSS JOIN sends send INDEXED BY idx_sends_destination ON send.destination_id=vault.btc_address_id
       JOIN address_dictionary address ON address.address_id=send.source_id
      GROUP BY send.source_id ORDER BY vaults DESC LIMIT 12`,
  );
}

/** Top crackers: addresses that pulled assets OUT of vaults, by distinct vaults touched. */
export function vaultTopCrackers(db: D1Database): Promise<VaultTopAddr[]> {
  return q<VaultTopAddr>(
    db,
    `SELECT address.address, COUNT(DISTINCT send.source_id) vaults
       FROM emblem_vaults vault
       CROSS JOIN sends send INDEXED BY idx_sends_source ON send.source_id=vault.btc_address_id
       JOIN address_dictionary address ON address.address_id=send.destination_id
      GROUP BY send.destination_id ORDER BY vaults DESC LIMIT 12`,
  );
}

/** Emblem sales market over time: realized USD of Counterparty-card sales per MONTH (the market spans
 *  2020→now, so monthly not daily), oldest-first for charting. */
export function vaultSalesActivity(db: D1Database): Promise<MetricPoint[]> {
  return q<{ t: number; v: number }>(
    db,
    `SELECT CAST(strftime('%s', block_time, 'unixepoch', 'start of month') AS INTEGER) t, COALESCE(ROUND(SUM(COALESCE(usd_value,0))),0) v
       FROM trades WHERE venue='emblem' AND sale_class IN ('real','bundle') AND block_time>0
      GROUP BY t ORDER BY t`,
  ).then((rows) => rows.map((r) => ({ t: Number(r.t) || 0, v: Number(r.v) || 0 })));
}

export interface VaultBuildOptions {
  pauseMs?: number;
  retryOverload?: boolean;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Compose GET /v2/vaults sequentially, spacing out the two heaviest scans (vaultSummary and
 *  vaultTopFunders) so the aggregate never trips D1's per-window overload breaker. */
export async function buildVaultsPayload(
  db: D1Database,
  options: VaultBuildOptions = {},
): Promise<Envelope<VaultsPayload>> {
  const { pauseMs = 0, retryOverload = false } = options;
  const run = async <T>(fn: () => Promise<T>): Promise<T> => (retryOverload ? retryOverloadedRead(fn) : fn());
  const summary = await run(() => vaultSummary(db));
  if (pauseMs > 0) await wait(pauseMs);
  const sales_by_class = await run(() => vaultSalesByClass(db));
  const top_sold_assets = await run(() => vaultTopSoldAssets(db));
  const top_assets = await run(() => vaultTopAssets(db));
  const sales_activity = await run(() => vaultSalesActivity(db));
  const top_crackers = await run(() => vaultTopCrackers(db));
  if (pauseMs > 0) await wait(pauseMs);
  const top_funders = await run(() => vaultTopFunders(db));
  return {
    result: { summary, sales_by_class, top_sold_assets, top_assets, top_funders, top_crackers, sales_activity },
  };
}

/** Proactive scheduled refresh for GET /v2/vaults. Single PK lookup (<1 ms) while fresh; refreshes
 *  ahead of expiry so public HTTP requests never run the 8s aggregate inline or drop cache writes. */
export async function refreshVaultsCache(
  env: Env,
  options: VaultBuildOptions = { pauseMs: 1_500, retryOverload: true },
): Promise<{ refreshed: boolean }> {
  const now = Math.floor(Date.now() / 1000);
  const current = await env.CORE_DB.prepare(`SELECT expires_at, length(body) body_len FROM cache WHERE key=?`)
    .bind(VAULTS_CACHE_KEY)
    .first<{ expires_at: number; body_len: number }>();
  if (current && current.body_len > 0 && current.expires_at - now > VAULTS_REFRESH_AHEAD_SECONDS) {
    return { refreshed: false };
  }
  const envelope = await buildVaultsPayload(env.CORE_DB, options);
  const body = JSON.stringify(envelope);
  const write = () =>
    env.CORE_DB.prepare(
      `INSERT INTO cache (key,body,ctype,expires_at,refreshing_until) VALUES (?,?,'application/json',?,0)
       ON CONFLICT(key) DO UPDATE SET body=excluded.body, ctype=excluded.ctype,
         expires_at=excluded.expires_at, refreshing_until=0`,
    )
      .bind(VAULTS_CACHE_KEY, body, Math.floor(Date.now() / 1000) + VAULTS_CACHE_TTL)
      .run();
  if (options.retryOverload) await retryOverloadedRead(write);
  else await write();
  return { refreshed: true };
}
