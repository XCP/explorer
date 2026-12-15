import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hasNonCloudflareCookie,
  isDynamicEdgeCacheCandidate,
  resolveDynamicEdgeHtmlTtl,
  wrapWorkerHandler,
} from "../worker-edge-guard.mjs";

function makeMemoryCache() {
  const store = new Map();
  return {
    store,
    async match(req) {
      const entry = store.get(req.url);
      return entry ? entry.clone() : undefined;
    },
    async put(req, res) {
      const body = await res.arrayBuffer();
      store.set(req.url, new Response(body, { status: res.status, headers: res.headers }));
    },
  };
}

function makeCtx() {
  const pending = [];
  return {
    waitUntil(promise) {
      pending.push(promise);
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

describe("worker-edge-guard dynamic route caching", () => {
  it("treats Cloudflare-only cookies as cacheable but skips app/auth cookies", () => {
    assert.equal(hasNonCloudflareCookie(null), false);
    assert.equal(hasNonCloudflareCookie(""), false);
    assert.equal(hasNonCloudflareCookie("cf_clearance=abc123; __cf_bm=def456; _cfuvid=ghi"), false);
    assert.equal(hasNonCloudflareCookie("cf_clearance=abc123; CF_Authorization=secret"), true);
    assert.equal(hasNonCloudflareCookie("session=1"), true);
  });

  it("identifies dynamic edge cache candidates accurately", () => {
    assert.equal(isDynamicEdgeCacheCandidate("/block/734086"), true);
    assert.equal(isDynamicEdgeCacheCandidate("/block/abc"), false);
    assert.equal(
      isDynamicEdgeCacheCandidate("/tx/c0b7d09eb32da0e67c522e613a37f4cf4d98083320e0aeab842b42c50781c8cc"),
      true,
    );
    assert.equal(isDynamicEdgeCacheCandidate("/address/1CounterpartyXXXXXXXXXXXXXXXUWLpVr"), true);
    assert.equal(isDynamicEdgeCacheCandidate("/"), false);
    assert.equal(isDynamicEdgeCacheCandidate("/mempool"), false);
  });

  it("resolves safe TTLs and rejects streamed not-found/error/mempool HTML", () => {
    const confirmedTxHtml =
      '<!DOCTYPE html><html><head><title>Order (cancelled)</title></head><body>{"status":"confirmed","confirmations":100}</body></html>';
    const openDispenserHtml =
      '<!DOCTYPE html><html><head><title>Buy XCP — 0.01 BTC · OPEN</title></head><body>{"status":"confirmed","confirmations":10}</body></html>';
    const mempoolTxHtml =
      '<!DOCTYPE html><html><head><title>Send (unconfirmed)</title></head><body>{"status":"mempool","confirmations":0}</body></html>';
    const streamed404Html =
      '<!DOCTYPE html><html><head><meta name="robots" content="noindex"/></head><body>NEXT_HTTP_ERROR_FALLBACK;404</body></html>';
    const blockHtml = "<!DOCTYPE html><html><head><title>Block 734,086</title></head><body>Block data</body></html>";

    assert.equal(resolveDynamicEdgeHtmlTtl("/tx/abc123", confirmedTxHtml), 300);
    assert.equal(resolveDynamicEdgeHtmlTtl("/tx/abc123", openDispenserHtml), 30);
    assert.equal(resolveDynamicEdgeHtmlTtl("/tx/abc123", mempoolTxHtml), 0);
    assert.equal(resolveDynamicEdgeHtmlTtl("/tx/abc123", streamed404Html), 0);
    assert.equal(resolveDynamicEdgeHtmlTtl("/tx/abc123", "<html><body>no status marker</body></html>"), 0);
    assert.equal(resolveDynamicEdgeHtmlTtl("/block/734086", blockHtml), 300);
    assert.equal(resolveDynamicEdgeHtmlTtl("/block/99999999", streamed404Html), 0);
    assert.equal(resolveDynamicEdgeHtmlTtl("/address/1abc", "<html><body>Address shell</body></html>"), 300);
    assert.equal(resolveDynamicEdgeHtmlTtl("/address/1abc", streamed404Html), 0);
  });

  it("caches confirmed /tx and /block responses in caches.default and preserves origin Cache-Control", async () => {
    const cache = makeMemoryCache();
    const prevCaches = globalThis.caches;
    globalThis.caches = { default: cache };
    try {
      let calls = 0;
      const wrapped = wrapWorkerHandler({
        async fetch() {
          calls++;
          return new Response('<html><body>{"status":"confirmed"}</body></html>', {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
            },
          });
        },
      });

      const ctx1 = makeCtx();
      const res1 = await wrapped.fetch(
        new Request("https://xcp.io/tx/c0b7d09eb32da0e67c522e613a37f4cf4d98083320e0aeab842b42c50781c8cc", {
          headers: { cookie: "cf_clearance=passed123" },
        }),
        {},
        ctx1,
      );
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("x-edge-html-cache"), null);
      await res1.text();
      await ctx1.flush();
      assert.equal(calls, 1);
      assert.equal(cache.store.size, 1);

      const ctx2 = makeCtx();
      const res2 = await wrapped.fetch(
        new Request("https://xcp.io/tx/c0b7d09eb32da0e67c522e613a37f4cf4d98083320e0aeab842b42c50781c8cc", {
          headers: { cookie: "cf_clearance=other456" },
        }),
        {},
        ctx2,
      );
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("x-edge-html-cache"), "HIT");
      assert.equal(res2.headers.get("cache-control"), "private, no-cache, no-store, max-age=0, must-revalidate");
      assert.equal(calls, 1);
    } finally {
      globalThis.caches = prevCaches;
    }
  });

  it("never caches streamed 404 or mempool /tx responses", async () => {
    const cache = makeMemoryCache();
    const prevCaches = globalThis.caches;
    globalThis.caches = { default: cache };
    try {
      let mode = "404";
      const wrapped = wrapWorkerHandler({
        async fetch() {
          const body =
            mode === "404"
              ? '<html><head><meta name="robots" content="noindex"/></head><body>NEXT_HTTP_ERROR_FALLBACK;404</body></html>'
              : '<html><body>{"status":"mempool","confirmations":0}</body></html>';
          return new Response(body, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
            },
          });
        },
      });

      const ctx1 = makeCtx();
      const r1 = await wrapped.fetch(new Request("https://xcp.io/block/99999999"), {}, ctx1);
      await r1.text();
      await ctx1.flush();
      assert.equal(cache.store.size, 0);

      mode = "mempool";
      const ctx2 = makeCtx();
      const r2 = await wrapped.fetch(new Request("https://xcp.io/tx/aaaa"), {}, ctx2);
      await r2.text();
      await ctx2.flush();
      assert.equal(cache.store.size, 0);
    } finally {
      globalThis.caches = prevCaches;
    }
  });

  it("handles chunked streaming SSR responses cleanly and caches full body", async () => {
    const cache = makeMemoryCache();
    const prevCaches = globalThis.caches;
    globalThis.caches = { default: cache };
    try {
      let calls = 0;
      const wrapped = wrapWorkerHandler({
        async fetch() {
          calls++;
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("<!DOCTYPE html><html><body>"));
              controller.enqueue(encoder.encode("<main>Block 734,086</main></body></html>"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
            },
          });
        },
      });

      const ctx1 = makeCtx();
      const r1 = await wrapped.fetch(new Request("https://xcp.io/block/734086"), {}, ctx1);
      const body1 = await r1.text();
      await ctx1.flush();
      assert.equal(body1, "<!DOCTYPE html><html><body><main>Block 734,086</main></body></html>");
      assert.equal(cache.store.size, 1);

      const ctx2 = makeCtx();
      const r2 = await wrapped.fetch(new Request("https://xcp.io/block/734086"), {}, ctx2);
      const body2 = await r2.text();
      assert.equal(r2.headers.get("x-edge-html-cache"), "HIT");
      assert.equal(body2, body1);
      assert.equal(calls, 1);
    } finally {
      globalThis.caches = prevCaches;
    }
  });
});
