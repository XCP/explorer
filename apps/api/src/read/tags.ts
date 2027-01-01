/**
 * Tag/collection score surface — aggregate asset & address scores per tag (the derivative "tag scores"
 * layer: collection scoreboards, cohort stats). Handlers stay thin: they own the score COMPOSITION
 * (the same raw expr the asset-validation endpoint uses) and the raw→tier/percentile mapping, then defer
 * every SQL statement to queries/tags.ts. Parallel to read/assets.ts's /v2/featured + /v2/reputation/asset-*.
 */
import type { Envelope } from "@xcp/shared/envelope";
import type { TagStatsRow, TagDetail, TagMemberRow } from "@xcp/shared/tags";
import { boundedInteger } from "#api/http/numbers";
import { router, lim, cached } from "#api/read/respond";
import { rawSqlExpr, CONVICTION_FACTORS, convictionScore } from "#api/reputation/score";
import { listTagStats, getTagStats, listTagAssetMembers, tagExists, type TagStatsBase } from "#api/queries/tags";
import {
  collectionHolderMakeup,
  collectionProfileExists,
  getCollectionProfile,
  listCollectionProfiles,
} from "#api/queries/collections";

export const tags = router();

/** Members held by one cached slice of a tag; also the largest page a caller can ask for. */
const MEMBER_SLICE = 1000;

// The Conviction RAW expression (who holds it + scarcity, no market inputs) — the community-strength axis the
// aggregate rolls up per collection. The query zeroes it for low_quality members (mirrors scoreConviction).
const CONV_RAW = rawSqlExpr(CONVICTION_FACTORS, 0);

tags.get("/v2/collections", async (c) =>
  cached(
    c,
    "collections:profiles:v3",
    { ttl: 86400, edge: 300, swr: 86400, singleFlight: true, durableWrite: true },
    async () => ({
      result: await listCollectionProfiles(c.env.CORE_DB),
    }),
  ),
);

// The scoped profile still joins every member to signals, ratings, and the full holder set —
// measured at ~78k rows read per run and ~1,500 uncached runs/day, the account's largest reader.
// Tags are low-cardinality (~73), so a per-tag D1 cache bounds the recompute exactly like
// holder-makeup below; the indexed existence probe keeps unknown tags a real 404 rather than a
// cached empty body.
tags.get("/v2/collection-profiles/:tag", async (c) => {
  const tag = c.req.param("tag");
  if (!(await collectionProfileExists(c.env.CORE_DB, tag))) return c.json({ error: "Collection not found" }, 404);
  return cached(
    c,
    `collections:profile:v1:${tag}`,
    { ttl: 21600, edge: 600, swr: 86400, singleFlight: true },
    async () => ({
      result: await getCollectionProfile(c.env.CORE_DB, tag),
    }),
  );
});

// Who HOLDS the collection, by global persona — the H3 persona-mix lens. The classification walks every
// holder of every member (~1.3s cold on the largest collection), and a holder base drifts slowly, so a
// 6-hour D1 cache with a day of stale-while-revalidate keeps the page instant without a builder table.
tags.get("/v2/collection-profiles/:tag/holder-makeup", async (c) => {
  const tag = c.req.param("tag");
  if (!(await collectionProfileExists(c.env.CORE_DB, tag))) return c.json({ error: "Collection not found" }, 404);
  return cached(
    c,
    `collections:holder-makeup:v1:${tag}`,
    { ttl: 21600, edge: 600, swr: 86400, singleFlight: true },
    async () => ({
      result: await collectionHolderMakeup(c.env.CORE_DB, tag),
    }),
  );
});

function enrich(r: TagStatsBase): TagStatsRow {
  return {
    ...r,
    conviction_score: r.avg_conviction != null ? convictionScore(r.avg_conviction) : null,
  };
}

// GET /v2/tags — every distinct tag with its population aggregate. A pure population read (no per-entity
// key), so it gets a daily D1 cache aligned with the daily full tag/signal self-heal. D1 Insights measured
// this population aggregation at ~8.5m rows / 14s; refreshing it hourly recomputed unchanged source data.
tags.get("/v2/tags", async (c) =>
  cached(c, "tags:all", { ttl: 86400, edge: 300, swr: 86400, singleFlight: true, durableWrite: true }, async () => ({
    result: (await listTagStats(c.env.CORE_DB, CONV_RAW)).map(enrich),
  })),
);

// GET /v2/tags/:tag — the aggregate header + a page of asset members (each with a server-computed tier +
// percentile score). Standard envelope with null-terminated next_offset; the aggregate repeats per page.
tags.get("/v2/tags/:tag", async (c) => {
  const tag = c.req.param("tag");
  if (!(await tagExists(c.env.CORE_DB, tag))) return c.json({ error: "Tag not found" }, 404);
  // Cap 1000: collection pages fetch a whole membership in one page so client-side sorting and the
  // card view operate on the full set, not a 50-row window. Protocol-family tags still paginate.
  const limit = lim(c, 50, MEMBER_SLICE),
    offset = boundedInteger(c.req.query("offset"), { defaultValue: 0, min: 0, max: 50_000 });
  // Any page reruns the whole aggregate and ranks every member, so pages are cut from fixed slices cached
  // in D1. Slices past the member count are never computed, which bounds the keys to the tag's size.
  const slice = (index: number): Promise<Response> =>
    cached(
      c,
      index === 0 ? `tags:detail:v1:${tag}:${MEMBER_SLICE}` : `tags:members:v1:${tag}:${index}`,
      { ttl: 21_600, edge: 600, swr: 86_400, singleFlight: true },
      async (): Promise<Envelope<TagDetail | TagMemberRow[]>> => {
        const rows = await listTagAssetMembers(c.env.CORE_DB, tag, MEMBER_SLICE, index * MEMBER_SLICE);
        const next_offset = rows.length === MEMBER_SLICE ? (index + 1) * MEMBER_SLICE : null;
        if (index > 0) return { result: rows, next_offset };
        const stats = await getTagStats(c.env.CORE_DB, CONV_RAW, tag);
        if (!stats) throw new Error(`Tag disappeared while building its cache: ${tag}`);
        return { result: { ...enrich(stats), members: rows }, next_offset };
      },
    );
  const head = await slice(0);
  if (!head.ok) return head;
  const { result: detail } = await head.json<Envelope<TagDetail>>();
  const first = Math.floor(offset / MEMBER_SLICE);
  const last = Math.min(Math.floor((offset + limit - 1) / MEMBER_SLICE), Math.ceil(detail.n_assets / MEMBER_SLICE) - 1);
  const members: TagMemberRow[] = [];
  for (let index = first; index <= last; index++) {
    if (index === 0) {
      members.push(...detail.members);
      continue;
    }
    const response = await slice(index);
    if (!response.ok) return response;
    members.push(...(await response.json<Envelope<TagMemberRow[]>>()).result);
  }
  const start = offset - first * MEMBER_SLICE;
  const rows = members.slice(start, start + limit);
  const body: Envelope<TagDetail> = {
    result: { ...detail, members: rows },
    next_offset: rows.length === limit ? offset + limit : null,
  };
  return new Response(JSON.stringify(body), { headers: head.headers });
});
