/**
 * Emblem Vault insights (GET /v2/emblem/*). Thin routes over queries/emblem.ts: which assets are locked in
 * vaults, the vault records themselves, and the funded/cracked/deposit segmentation. Contents are always
 * derived from our OWN Counterparty ledger — Emblem is never trusted for what's inside.
 */
import type { EmblemAssetRow } from "@xcp/shared/emblem";
import { router, J, lim, off, cached, cachedPart } from "#api/read/respond";
import { emblemStats, emblemAssets, emblemVaults } from "#api/queries/emblem";

export const emblem = router();

// Segmentation summary: vault counts + the funded/cracked/deposit split + a "real user" count that strips
// out infrastructure (vaults, exchanges, burns, deposit plumbing). empty = vaults − funded.
emblem.get("/v2/emblem/stats", async (c) => {
  const s = await emblemStats(c.env.CORE_DB);
  return J(c, { result: { ...s, empty: (s?.vaults ?? 0) - (s?.funded ?? 0) } }, 600);
});

// Assets currently locked inside Emblem vaults (held by a vault Bitcoin address), by vault count. The
// grouping costs the same for any page and the whole list is a few hundred KB, so one entry serves them all.
emblem.get("/v2/emblem/assets", async (c) => {
  const limit = lim(c);
  const offset = off(c);
  return cachedPart<EmblemAssetRow[]>(
    c,
    "emblem-assets:all:1",
    { ttl: 600, edge: 120, swr: 86_400 },
    () => emblemAssets(c.env.CORE_DB),
    (all) => {
      const result = all.slice(offset, offset + limit);
      return { result, next_offset: result.length === limit ? offset + limit : null };
    },
  );
});

// The vaults themselves: token id + contract + BTC address, and whether they currently hold Counterparty value.
emblem.get("/v2/emblem/vaults", async (c) => {
  const result = await emblemVaults(c.env.CORE_DB, { limit: lim(c), offset: off(c) });
  return J(c, { result, next_offset: result.length === lim(c) ? off(c) + lim(c) : null }, 120);
});
