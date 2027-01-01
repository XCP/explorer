/**
 * Response plumbing shared by the read API route modules: the router factory, the JSON envelope helper,
 * the D1-backed response cache, pagination parsing, and JS rounding. No SQL lives here — query functions
 * own their SQL in src/queries/<domain>.ts. Single source of truth so the per-domain routers stay thin.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "#api/env";
import { boundedInteger } from "#api/http/numbers";
import { isD1Overloaded, primaryDatabase } from "#api/db";

export type ReadApp = Hono<{ Bindings: Env }>;
export type Ctx = Context<{ Bindings: Env }>;
export const router = (): ReadApp => new Hono<{ Bindings: Env }>();

/* ---------- response + pagination ---------- */
// Envelope: { result, result_count?, next_offset? }. Cached at the edge via cache-control.
export const J = (c: Ctx, body: unknown, ttl = 30) =>
  c.json(body, 200, {
    "cache-control": `public, max-age=${ttl}, stale-while-revalidate=${ttl}`,
    "access-control-allow-origin": "*",
  });

const CACHE_REFRESH_LEASE_SECONDS = 60;
/** Cold singleFlight misses block contenders with 503; keep the lease tight so an evicted worker recovers quickly. */
const COLD_SINGLE_FLIGHT_LEASE_SECONDS = 45;
const CACHE_WRITE_RETRY_DELAYS_MS = [250, 750, 2_000, 4_000] as const;

/** Atomically elect one stale-cache request to refresh while every contender serves the existing body. */
export async function claimCacheRefresh(
  db: D1Database,
  key: string,
  now: number,
  leaseSeconds = CACHE_REFRESH_LEASE_SECONDS,
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE cache SET refreshing_until=? WHERE key=? AND refreshing_until<?`)
    .bind(now + leaseSeconds, key, now)
    .run();
  return (result.meta.rows_written ?? 0) === 1;
}

const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * An expensive producer can briefly saturate D1, causing the immediately following cache INSERT to
 * fail. Retrying only that explicit overload prevents a successful result from becoming an endless
 * cold-cache recomputation loop; schema/auth/logic errors still fail immediately.
 */
export async function retryD1CacheWrite(
  write: () => Promise<void>,
  pause: (milliseconds: number) => Promise<void> = wait,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await write();
      return;
    } catch (error) {
      const overloaded = isD1Overloaded(error);
      if (!overloaded || attempt >= CACHE_WRITE_RETRY_DELAYS_MS.length) throw error;
      await pause(CACHE_WRITE_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

/**
 * D1-backed response cache (the `cache` table: key, body, ctype, expires_at) with stale-while-revalidate.
 * Layer 2 above the per-colo edge cache: it PERSISTS across colos and cold edge, so a heavy aggregation
 * (e.g. the home COUNT(*) over millions of rows, or the leaderboards fan-out) runs at most once per `ttl`
 * GLOBALLY instead of once per colo per edge-TTL. On a stale-but-usable hit we serve the cached body
 * immediately and recompute in the background via waitUntil, so a user never blocks on the slow query.
 * Use ONLY for low-cardinality, global (non per-entity) endpoints so the key space stays tiny.
 */
export async function cached(
  c: Ctx,
  key: string,
  opts: {
    ttl: number;
    edge?: number;
    swr?: number;
    /** A previous cache key (e.g. the prior version of a versioned key). On a primary miss the
     *  stale body serves immediately and the primary computes in the background, so a version
     *  bump never opens a cold window for readers. */
    staleKey?: string;
    /** Require a successful cache publication before returning an expensive cold result. */
    durableWrite?: boolean;
    /** Elect one producer on cache misses for expensive global reports. */
    singleFlight?: boolean;
  },
  producer: () => Promise<unknown>,
): Promise<Response> {
  const { ttl, edge = Math.min(ttl, 30), swr = ttl, staleKey, durableWrite = false } = opts;
  // Public query producers keep using the replica-local database from the route context. Cache rows
  // and their refresh lease use the primary so every colo observes one global coordination point.
  const cacheDb = primaryDatabase(c.env.CORE_DB);
  const now = Math.floor(Date.now() / 1000);
  const send = (body: string, ctype = "application/json", maxAge = edge) =>
    c.body(body, 200, {
      "content-type": ctype,
      "cache-control": `public, max-age=${maxAge}`,
      "access-control-allow-origin": "*",
    });
  const write = async (): Promise<string> => {
    const body = JSON.stringify(await producer());
    const persist = async () => {
      await cacheDb
        .prepare(
          `INSERT INTO cache (key,body,ctype,expires_at,refreshing_until) VALUES (?,?,'application/json',?,0)
         ON CONFLICT(key) DO UPDATE SET body=excluded.body, ctype=excluded.ctype,
           expires_at=excluded.expires_at,refreshing_until=0`,
        )
        .bind(key, body, Math.floor(Date.now() / 1000) + ttl)
        .run();
    };
    if (durableWrite) await retryD1CacheWrite(persist);
    else await persist().catch(() => {});
    return body;
  };
  const hit = await cacheDb
    .prepare(`SELECT body, ctype, expires_at FROM cache WHERE key=?`)
    .bind(key)
    .first<{ body: string; ctype: string; expires_at: number }>()
    .catch((error: unknown) => {
      // An unavailable cache lookup must not trigger a more expensive cold computation.
      if (isD1Overloaded(error)) throw error;
      return null;
    });
  if (hit?.body) {
    if (now < hit.expires_at) {
      const response = send(hit.body, hit.ctype);
      response.headers.set("x-d1-cache", "HIT");
      return response;
    }
    if (now < hit.expires_at + swr) {
      // stale: serve now, refresh in bg
      const ctx = (() => {
        try {
          return c.executionCtx;
        } catch {
          return null;
        }
      })();
      if (ctx) {
        const claimed = await claimCacheRefresh(cacheDb, key, now, opts.singleFlight ? 300 : undefined).catch(
          () => false,
        );
        if (claimed) ctx.waitUntil(write().catch(() => {}));
        const response = send(hit.body, hit.ctype);
        response.headers.set("x-d1-cache", "STALE");
        return response;
      }
    }
  }
  if (staleKey) {
    const prior = await cacheDb
      .prepare(`SELECT body, ctype FROM cache WHERE key=?`)
      .bind(staleKey)
      .first<{ body: string; ctype: string }>()
      .catch(() => null);
    if (prior?.body) {
      const ctx = (() => {
        try {
          return c.executionCtx;
        } catch {
          return null;
        }
      })();
      if (ctx) {
        const now2 = Math.floor(Date.now() / 1000);
        const claimed = await claimCacheRefresh(cacheDb, staleKey, now2, opts.singleFlight ? 300 : undefined).catch(
          () => false,
        );
        if (claimed) ctx.waitUntil(write().catch(() => {}));
        // max-age=0 keeps the edge middleware from pinning the PRIOR version's body under the
        // CURRENT contract key for the full edge TTL — the recompute must be the first body cached.
        const response = send(prior.body, prior.ctype, 0);
        response.headers.set("x-d1-cache", "STALE-VERSION");
        return response;
      }
    }
  }
  let singleFlightLeaseUntil: number | null = null;
  if (opts.singleFlight) {
    singleFlightLeaseUntil = now + COLD_SINGLE_FLIGHT_LEASE_SECONDS;
    const claim = await cacheDb
      .prepare(
        `INSERT INTO cache(key,body,ctype,expires_at,refreshing_until) VALUES(?,'','application/json',?,?)
       ON CONFLICT(key) DO UPDATE SET refreshing_until=excluded.refreshing_until
       WHERE cache.expires_at<=? AND cache.refreshing_until<?`,
      )
      .bind(key, now, singleFlightLeaseUntil, now, now)
      .run();
    if (!claim.meta.changes) {
      const winner = await cacheDb
        .prepare("SELECT body,ctype FROM cache WHERE key=?")
        .bind(key)
        .first<{ body: string; ctype: string }>();
      if (winner?.body) return send(winner.body, winner.ctype, 0);
      return c.json({ error: "Report is being prepared" }, 503, { "Retry-After": "30", "Cache-Control": "no-store" });
    }
  }
  const started = Date.now();
  const compute = write().catch(async (error: unknown) => {
    if (singleFlightLeaseUntil !== null) {
      await cacheDb
        .prepare(`UPDATE cache SET refreshing_until=0 WHERE key=? AND refreshing_until=?`)
        .bind(key, singleFlightLeaseUntil)
        .run()
        .catch(() => {});
    }
    throw error;
  });
  // Keep computing and publishing the cache entry even if the winning caller disconnects mid-query,
  // so a client abort cannot strand an empty singleFlight placeholder behind a 503 lease.
  if (singleFlightLeaseUntil !== null) {
    const ctx = (() => {
      try {
        return c.executionCtx;
      } catch {
        return null;
      }
    })();
    if (ctx) ctx.waitUntil(compute.catch(() => {}));
  }
  const body = await compute; // miss / too stale: compute now
  const response = send(body);
  response.headers.set("x-d1-cache", "MISS");
  response.headers.set("server-timing", `producer;dur=${Date.now() - started}`);
  return response;
}
/**
 * Serve part of one cached report. When every page of a report costs the same query, its largest shape is
 * the only one worth computing: callers choose what they are sent, never what the database does.
 */
export async function cachedPart<T>(
  c: Ctx,
  key: string,
  opts: Parameters<typeof cached>[2],
  producer: () => Promise<T>,
  part: (report: T) => unknown,
): Promise<Response> {
  const response = await cached(c, key, opts, producer);
  if (!response.ok) return response;
  return new Response(JSON.stringify(part(await response.json<T>())), { headers: response.headers });
}
export const lim = (c: Ctx, def = 50, max = 100) =>
  boundedInteger(c.req.query("limit"), { defaultValue: def, min: 1, max });
export const off = (c: Ctx) => boundedInteger(c.req.query("offset"), { defaultValue: 0, min: 0 });

/* ---------- formatting ---------- */
// single JS rounding strategy (replaces the per-endpoint num()/Math.round mix).
export const round = (v: unknown, dp = 1) => {
  const p = 10 ** dp;
  return Math.round((Number(v) || 0) * p) / p;
};

// Reputation/quality scoring moved to src/reputation/ — config.ts (the tuning surface) + score.ts (engine).
