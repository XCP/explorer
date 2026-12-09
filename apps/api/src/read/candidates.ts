/**
 * GET /v2/collections/candidates — the collection-candidate discovery board. Untagged assets ranked
 * by collectors who CHOSE them (trade / dispense / non-distributor send) — the owner's curation feed.
 * Composed from two bounded query stages (see queries/candidates.ts) so no single D1 statement nears
 * the CPU limit; the whole computation runs at most once a day behind the D1 cache.
 */
import { router, cached } from "#api/read/respond";
import {
  COLLECTION_CANDIDATES_CACHE_KEY,
  COLLECTION_CANDIDATES_TTL,
  buildCollectionCandidates,
} from "#api/queries/candidates";

export const candidates = router();

candidates.get("/v2/collections/candidates", (c) =>
  cached(
    c,
    COLLECTION_CANDIDATES_CACHE_KEY,
    {
      ttl: COLLECTION_CANDIDATES_TTL,
      edge: 300,
      swr: 604800,
      staleKey: "collection-candidates:chosen:1",
      singleFlight: true,
      durableWrite: true,
    },
    () => buildCollectionCandidates(c.env.CORE_DB, { pauseMs: 400, retryOverload: true }),
  ),
);
