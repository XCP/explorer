import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";
import queueCache from "@opennextjs/cloudflare/overrides/queue/queue-cache";
import type {
  CacheEntryType,
  CacheValue,
  IncrementalCache,
  WithLastModified,
} from "@opennextjs/aws/types/overrides.js";

/**
 * R2 stores ISR renders; this wrapper adds two critical cost/latency fixes proven on digirare.com:
 *
 * 1. Cold-isolate freshness: Next decides staleness from `lastModified` + the route's revalidate,
 *    looking up revalidate in the prerender manifest or an in-memory map filled when THIS isolate
 *    last wrote the route. On-demand ISR paths (`/asset/FOO`, `/tag/BAR`, `/reputation/BAZ`) are
 *    in neither on a cold isolate, so Next fell back to 1 second and treated seconds-old entries as
 *    STALE — fanning out `DOQueueHandler` revalidations, self-fetch SSR CPU, and R2 `PutObject`
 *    writes on every cold isolate hit. The entry itself carries `value.revalidate`, so reporting
 *    a young entry as fresh lets Next serve a HIT until its real revalidate window expires.
 *
 * 2. Skip R2 for Next's data cache (`cacheType === "fetch"`): server reads go through `API_WORKER`
 *    (`xcp-api`), which already caches responses in Cloudflare's Cache API and D1 for $0. Writing
 *    `.fetch` blobs to R2 doubled Class A `PutObject` volume with no latency win.
 *
 * 3. `withRegionalCache(..., { mode: "short-lived" })` fronts R2 with the per-colo Cache API so
 *    repeat HITs avoid paying R2 RTT and Class B reads.
 */
const store = withRegionalCache(r2IncrementalCache, { mode: "short-lived" });

const incrementalCache: IncrementalCache = {
  name: r2IncrementalCache.name,
  async get<CacheType extends CacheEntryType = "cache">(
    key: string,
    cacheType?: CacheType,
  ): Promise<WithLastModified<CacheValue<CacheType>> | null> {
    if (cacheType === "fetch") return null;
    const entry = await store.get(key, cacheType);
    if (!entry?.value || entry.lastModified === undefined) return entry;
    const revalidate = entry.value.revalidate;
    if (typeof revalidate !== "number" || revalidate <= 0) return entry;
    const now = Date.now();
    return now - entry.lastModified < revalidate * 1000 ? { ...entry, lastModified: now } : entry;
  },
  set: async (key, value, cacheType) => {
    if (cacheType === "fetch") return;
    await store.set(key, value, cacheType);
  },
  delete: (key) => store.delete(key),
};

export default defineCloudflareConfig({
  incrementalCache,
  queue: queueCache(doQueue, { regionalCacheTtlSec: 30, waitForQueueAck: true }),
});
