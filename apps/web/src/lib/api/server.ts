import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { API_BASE } from "@/lib/api/url";
import { ApiResponseError, readJsonResponse } from "@/lib/api/response";
import { discard } from "@/lib/net";

const BINDING_TIMEOUT_MS = 5_000;
const ORIGIN_TIMEOUT_MS = 15_000;

/** Thrown on a canonical 404 so route pages can translate it to Next's notFound(). */
export class NotFoundError extends Error {
  constructor(readonly path: string) {
    super(`Not found: ${path}`);
    this.name = "NotFoundError";
  }
}

type NextFetchInit = RequestInit & { next?: { revalidate?: number } };

// Production Server Components use the sibling Worker binding. Next dev and `next build`
// prerendering fall back to the public origin because `initOpenNextCloudflareForDev()` exposes
// a placeholder service binding stub that returns 503 when no local sibling Worker is running.
async function serverFetch(url: string, init: NextFetchInit): Promise<Response> {
  if (process.env.NODE_ENV === "production" && process.env.NEXT_PHASE !== "phase-production-build") {
    let usedBinding = false;
    try {
      // Async context access works in both SSR and SSG. The synchronous form throws while Next is
      // prerendering static routes, producing noisy build errors and an avoidable public-origin fetch.
      const binding = (await getCloudflareContext({ async: true })).env.API_WORKER;
      if (binding) {
        usedBinding = true;
        // Service-binding fetch bypasses Next's patched global fetch (so `next.revalidate` is ignored here;
        // page-level `export const revalidate` controls OpenNext R2 ISR caching instead).
        const { next: _ignored, ...bindingInit } = init;
        const response = await binding.fetch(url, {
          ...bindingInit,
          signal: AbortSignal.timeout(BINDING_TIMEOUT_MS),
        });
        if (response.status >= 500) {
          // A 5xx (e.g. 503 D1 overload) came from the same API Worker — retrying via public
          // api.xcp.io would hit the same Worker and double D1 load during an overload.
          console.error(`serverFetch binding ${url} -> ${response.status}`);
        }
        return response;
      }
      console.error(`serverFetch: API_WORKER binding missing for ${url}`);
    } catch (error) {
      console.error(
        `serverFetch binding threw for ${url}:`,
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      );
      // Once the live service binding was actually invoked, never double-send the same failing
      // request over the public internet back to the same API Worker.
      if (usedBinding) throw error;
    }
  }
  const fallback = await fetch(url, { ...init, signal: AbortSignal.timeout(ORIGIN_TIMEOUT_MS) });
  if (fallback.status >= 500) console.error(`serverFetch fallback ${url} -> ${fallback.status}`);
  return fallback;
}

/** Server-side API read with route-selected freshness and canonical 404 translation. */
export async function getJson<T>(path: string, options: { revalidate?: number } = {}): Promise<T> {
  try {
    const response = await serverFetch(API_BASE + path, { next: { revalidate: options.revalidate ?? 30 } });
    if (response.status === 404) {
      // Only the API's own JSON 404 means "this resource does not exist". A 404 from the transport
      // (e.g. Cloudflare's block on sibling workers.dev fetches after a binding timeout) is an
      // infrastructure failure — treating it as NotFound turns transient outages into rendered,
      // ISR-cached not-found pages (the /year launch failure mode).
      await discard(response);
      if (response.headers.get("content-type")?.includes("json")) throw new NotFoundError(path);
      throw new ApiResponseError(response.status, `non-API 404 for ${path}`);
    }
    return await readJsonResponse<T>(response);
  } catch (error) {
    // Surfaced in `wrangler tail` — server-side read failures are otherwise invisible in prod.
    console.error(
      `getJson ${path} failed:`,
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
    throw error;
  }
}

export type { Envelope } from "@xcp/shared/envelope";
