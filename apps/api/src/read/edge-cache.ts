/**
 * Per-colo Worker Cache API middleware shared by public read routers.
 * SSR reads arrive via the API_WORKER service binding, which bypasses Cloudflare's CDN edge cache,
 * so read GETs cache inside the Worker itself using canonicalized keys (allowlisted sorted query
 * params and normalized case on case-insensitive sub-routes) and optional last-good fallbacks.
 */
import type { Context, Next } from "hono";
import type { Env } from "#api/env";
import { graphLimit } from "#api/read/graph";

// The Cache API is keyed before route handlers run, so D1 cache-key changes alone cannot invalidate an
// already-cached response. Bump this contract version when a read response's historical meaning changes.
export const READ_EDGE_CACHE_VERSION = "23"; // Payment-capped dispense allocations, including historical records.

const REPORT_FALLBACK_TTL: Record<string, number> = {
  "/v2/addresses/census": 604800,
  "/v2/price": 300,
  "/v2/price/ticker": 300,
  "/v2/price/ohlc": 3600,
};

// Every query parameter actually consumed by public GET routes across read/, recovery/read, and bitcoin/read.
// Unknown tracking parameters (?utm_*, ?fbclid, etc.) are stripped so they cannot bust the edge cache.
const ALLOWED_READ_QUERY_PARAMS = new Set([
  "addresses",
  "asset",
  "currency",
  "days",
  "dir",
  "event",
  "from",
  "include",
  "include_hidden",
  "include_low_quality",
  "include_protected_stamps",
  "limit",
  "offset",
  "page",
  "query",
  "ref",
  "sort",
  "to",
  "type",
  "venue",
]);

/**
 * Normalize paths only where the route handler is provably case-insensitive.
 * `/v2/assets/:asset` (detail) and `/v2/tags/:tag` are intentionally NOT folded: Counterparty
 * subasset longnames (e.g. `PARENT.Child`) and tag slugs are case-sensitive in SQLite.
 */
function canonicalizePath(pathname: string): string {
  const assetSubroute = /^(\/v2\/assets\/)([^/]+)(\/[^/]+)$/.exec(pathname);
  if (assetSubroute) return `${assetSubroute[1]}${assetSubroute[2].toUpperCase()}${assetSubroute[3]}`;
  const graphAsset = /^(\/v2\/graph\/asset\/)([^/]+)$/.exec(pathname);
  if (graphAsset) return `${graphAsset[1]}${graphAsset[2].toUpperCase()}`;
  const txRoute = /^(\/v2\/transactions\/)([0-9a-fA-F]{64})(\/[^/]+)?$/.exec(pathname);
  if (txRoute) return `${txRoute[1]}${txRoute[2].toLowerCase()}${txRoute[3] ?? ""}`;
  const mempoolTx = /^(\/v2\/mempool\/transactions\/)([0-9a-fA-F]{64})$/.exec(pathname);
  if (mempoolTx) return `${mempoolTx[1]}${mempoolTx[2].toLowerCase()}`;
  const dispenserMempool = /^(\/v2\/dispensers\/)([0-9a-fA-F]{64})(\/mempool)$/.exec(pathname);
  if (dispenserMempool) return `${dispenserMempool[1]}${dispenserMempool[2].toLowerCase()}${dispenserMempool[3]}`;
  return pathname;
}

export function canonicalEdgeCacheTarget(rawUrl: string): {
  keyUrl: URL;
  graphKind: string | undefined;
  reportTtl: number | undefined;
  isAssetDetail: boolean;
} {
  const keyUrl = new URL(rawUrl);
  keyUrl.pathname = canonicalizePath(keyUrl.pathname);
  const graphKind = /^\/v2\/graph\/(asset|address)\/[^/]+$/.exec(keyUrl.pathname)?.[1];
  const reportTtl = REPORT_FALLBACK_TTL[keyUrl.pathname];
  if (graphKind || reportTtl || keyUrl.pathname === "/v2/status") {
    const limit = keyUrl.searchParams.get("limit");
    keyUrl.search = "";
    if (graphKind) keyUrl.searchParams.set("limit", String(graphLimit(graphKind, limit ?? undefined)));
  } else {
    const kept: Array<[string, string]> = [];
    for (const [name, value] of keyUrl.searchParams.entries()) {
      if (ALLOWED_READ_QUERY_PARAMS.has(name)) kept.push([name, value]);
    }
    kept.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));
    keyUrl.search = "";
    for (const [name, value] of kept) keyUrl.searchParams.append(name, value);
  }
  keyUrl.searchParams.set("__read_contract", READ_EDGE_CACHE_VERSION);
  const isAssetDetail = /^\/v2\/assets\/[^/]+$/.test(keyUrl.pathname);
  return { keyUrl, graphKind, reportTtl, isAssetDetail };
}

export function isEdgeCacheableResponse(res: Response | undefined): boolean {
  if (!res || res.status !== 200) return false;
  const cc = (res.headers.get("cache-control") || "").toLowerCase();
  return (
    cc.includes("public") &&
    cc.includes("max-age") &&
    !cc.includes("max-age=0") &&
    !cc.includes("private") &&
    !cc.includes("no-store")
  );
}

export async function edgeCache(c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> {
  const cache = typeof caches !== "undefined" ? caches.default : undefined;
  if (c.req.method !== "GET" || !cache) return next();
  const { keyUrl, graphKind, reportTtl, isAssetDetail } = canonicalEdgeCacheTarget(c.req.url);
  const key = new Request(keyUrl);
  const fallbackTtl = isAssetDetail ? 604800 : graphKind ? 86400 : reportTtl;
  const fallbackUrl = new URL(isAssetDetail ? keyUrl.origin + keyUrl.pathname : keyUrl);
  fallbackUrl.searchParams.set(isAssetDetail ? "__asset_last_good" : "__last_good", READ_EDGE_CACHE_VERSION);
  const fallbackKey = new Request(fallbackUrl);
  const lastGood = async () => {
    if (!fallbackTtl) return undefined;
    const stale = await cache.match(fallbackKey).catch(() => undefined);
    if (!stale) return undefined;
    const response = new Response(stale.body, stale);
    response.headers.set("cache-control", "no-store");
    response.headers.set("warning", '110 - "stale response served after origin failure"');
    response.headers.set("x-cache", "STALE-IF-ERROR");
    return response;
  };
  const hit = await cache.match(key).catch(() => undefined);
  if (hit) {
    const r = new Response(hit.body, hit);
    r.headers.set("x-cache", "HIT");
    return r;
  }
  try {
    await next();
  } catch (error) {
    const stale = await lastGood();
    if (stale) {
      c.res = stale;
      return;
    }
    throw error;
  }
  const res = c.res;
  if (res && res.status >= 500) {
    const stale = await lastGood();
    if (stale) {
      c.res = stale;
      return;
    }
  }
  if (isEdgeCacheableResponse(res)) {
    try {
      c.executionCtx.waitUntil(cache.put(key, res.clone()));
      if (fallbackTtl) {
        const durable = res.clone();
        durable.headers.set("cache-control", `public, max-age=${fallbackTtl}`);
        c.executionCtx.waitUntil(cache.put(fallbackKey, durable));
      }
    } catch {
      /* no executionCtx (dev) */
    }
    // Hono uses c.res (not a middleware's post-next() return value), so replace it to stamp the header.
    const out = new Response(res.body, res);
    out.headers.set("x-cache", "MISS");
    c.res = out;
  }
}
