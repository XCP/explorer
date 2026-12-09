/**
 * GET /v2/vaults — Emblem Vault overview. A vault is a Bitcoin address wrapped as an Ethereum NFT (custody
 * bridge); what's vaulted, who funds/cracks vaults, and vaulting activity over time all come from our OWN
 * Counterparty ledger. Thin route over queries/vaults.ts; D1-cached (low-cardinality key).
 */
import { router, cached } from "#api/read/respond";
import { VAULTS_CACHE_KEY, VAULTS_CACHE_TTL, buildVaultsPayload } from "#api/queries/vaults";

export const vaults = router();

vaults.get("/v2/vaults", (c) =>
  cached(
    c,
    VAULTS_CACHE_KEY,
    {
      ttl: VAULTS_CACHE_TTL,
      edge: 120,
      swr: 604_800,
      singleFlight: true,
      durableWrite: true,
    },
    () => buildVaultsPayload(c.env.CORE_DB, { pauseMs: 400, retryOverload: true }),
  ),
);
