const APPLE_TOUCH_ICON = /^\/apple-touch-icon(?:-[^/]+)?\.png$/;
const MSTILE_ICON = /^\/mstile-[^/]+\.png$/;
const EDGE_HTML_MAX_TTL = 300;
const EDGE_HTML_MIN_TTL = 15;
const EDGE_HTML_CACHE_ORIGIN = "https://xcp.io";

function parseSMaxAge(cacheControl) {
  if (!cacheControl) return 0;
  const lower = cacheControl.toLowerCase();
  if (lower.includes("no-store") || lower.includes("private") || lower.includes("no-cache")) return 0;
  const match = /(?:^|,\s*)s-maxage=(\d+)/i.exec(cacheControl);
  return match ? Number(match[1]) : 0;
}

function isCacheableDocumentRequest(request, url) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const pathname = url.pathname;
  if (
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/wallet-app/")
  ) {
    return false;
  }
  if (url.searchParams.has("_rsc")) return false;
  const headers = request.headers;
  if (
    headers.has("cookie") ||
    headers.has("authorization") ||
    headers.has("rsc") ||
    headers.has("next-router-prefetch") ||
    headers.has("next-router-segment-prefetch") ||
    headers.has("next-action") ||
    headers.has("x-prerender-revalidate") ||
    headers.has("x-nextjs-prerender")
  ) {
    return false;
  }
  return true;
}

function edgeCacheKey(url) {
  const canonical = new URL(url.pathname, EDGE_HTML_CACHE_ORIGIN);
  if (url.search) {
    const entries = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of entries) canonical.searchParams.append(k, v);
  }
  canonical.searchParams.set("__edge_html", "1");
  return new Request(canonical.toString(), { method: "GET" });
}

/**
 * Short-circuit requests that can never match a real xcp.io route before
 * they enter Next.js SSR, R2 incremental cache, or DOQueueHandler revalidation.
 */
export function shortCircuitEdgeRequest(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }

  const pathname = url.pathname.toLowerCase();
  const method = request.method.toUpperCase();

  try {
    decodeURIComponent(url.pathname);
  } catch {
    return new Response(method === "HEAD" ? null : "Bad Request", {
      status: 400,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const isNonExistentProbe =
    pathname.endsWith(".php") ||
    pathname === "/wp-admin" ||
    pathname.startsWith("/wp-admin/") ||
    pathname.startsWith("/wp-content/") ||
    pathname.startsWith("/wp-includes/") ||
    pathname.startsWith("/wordpress/") ||
    pathname === "/.env" ||
    pathname.startsWith("/.env.") ||
    pathname === "/.git" ||
    pathname.startsWith("/.git/") ||
    pathname.startsWith("/.svn/") ||
    pathname.startsWith("/.hg/") ||
    pathname === "/.ds_store" ||
    pathname === "/browserconfig.xml" ||
    pathname === "/safari-pinned-tab.svg" ||
    APPLE_TOUCH_ICON.test(pathname) ||
    MSTILE_ICON.test(pathname);

  if (isNonExistentProbe) {
    return new Response(method === "HEAD" ? null : "Not Found", {
      status: 404,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return null;
}

export function wrapWorkerHandler(handler) {
  return {
    ...handler,
    async fetch(request, env, ctx) {
      const quick = shortCircuitEdgeRequest(request);
      if (quick) return quick;

      let url;
      try {
        url = new URL(request.url);
      } catch {
        return handler.fetch(request, env, ctx);
      }

      const cache = typeof caches === "undefined" ? null : caches.default;
      const cacheable = cache !== null && isCacheableDocumentRequest(request, url);
      const key = cacheable ? edgeCacheKey(url) : null;

      if (key) {
        const hit = await cache.match(key).catch(() => undefined);
        if (hit) {
          const headers = new Headers(hit.headers);
          const origCc = headers.get("x-edge-orig-cc");
          headers.delete("x-edge-orig-cc");
          if (origCc) headers.set("cache-control", origCc);
          else headers.set("cache-control", "public, max-age=0, must-revalidate");
          headers.set("x-edge-html-cache", "HIT");
          if (!headers.has("vary")) {
            headers.set("vary", "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch");
          }
          return new Response(request.method.toUpperCase() === "HEAD" ? null : hit.body, {
            status: hit.status,
            headers,
          });
        }
      }

      const response = await handler.fetch(request, env, ctx);
      if (
        key &&
        request.method.toUpperCase() === "GET" &&
        response.status === 200 &&
        !response.headers.has("set-cookie") &&
        response.headers.get("x-nextjs-cache") !== "STALE"
      ) {
        const sMaxAge = parseSMaxAge(response.headers.get("cache-control"));
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (sMaxAge >= EDGE_HTML_MIN_TTL && contentType.includes("text/html")) {
          const ttl = Math.min(sMaxAge, EDGE_HTML_MAX_TTL);
          const storedHeaders = new Headers(response.headers);
          const origCc = response.headers.get("cache-control");
          if (origCc) storedHeaders.set("x-edge-orig-cc", origCc);
          storedHeaders.set("cache-control", `public, max-age=${ttl}`);
          storedHeaders.delete("vary");
          const stored = new Response(response.clone().body, {
            status: response.status,
            headers: storedHeaders,
          });
          ctx.waitUntil(cache.put(key, stored).catch(() => undefined));
        }
      }

      return response;
    },
  };
}
