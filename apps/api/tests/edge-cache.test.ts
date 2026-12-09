import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalEdgeCacheTarget, isEdgeCacheableResponse, READ_EDGE_CACHE_VERSION } from "#api/read/edge-cache";

test("canonicalEdgeCacheTarget strips tracking params, sorts allowlisted params, and normalizes safe paths", () => {
  const first = canonicalEdgeCacheTarget(
    "https://api.xcp.io/v2/assets/pepecash/balances?offset=0&utm_source=twitter&limit=50&fbclid=abc",
  );
  const second = canonicalEdgeCacheTarget("https://api.xcp.io/v2/assets/PEPECASH/balances?limit=50&offset=0");
  assert.equal(first.keyUrl.toString(), second.keyUrl.toString());
  assert.equal(
    first.keyUrl.toString(),
    `https://api.xcp.io/v2/assets/PEPECASH/balances?limit=50&offset=0&__read_contract=${READ_EDGE_CACHE_VERSION}`,
  );

  // Asset detail and tags preserve case because subasset longnames and tag slugs are case-sensitive.
  const subasset = canonicalEdgeCacheTarget("https://api.xcp.io/v2/assets/PARENT.MixedCase?utm_campaign=x");
  assert.equal(subasset.keyUrl.pathname, "/v2/assets/PARENT.MixedCase");
  assert.equal(subasset.isAssetDetail, true);

  const txHash = "A".repeat(64);
  const tx = canonicalEdgeCacheTarget(`https://api.xcp.io/v2/transactions/${txHash}?foo=bar`);
  assert.equal(tx.keyUrl.pathname, `/v2/transactions/${"a".repeat(64)}`);
});

test("isEdgeCacheableResponse rejects private, no-store, max-age=0, and non-200 responses", () => {
  const response = (status: number, cc?: string) =>
    new Response("{}", { status, headers: cc ? { "cache-control": cc } : {} });

  assert.equal(isEdgeCacheableResponse(response(200, "public, max-age=30, stale-while-revalidate=30")), true);
  assert.equal(isEdgeCacheableResponse(response(200, "private, max-age=10")), false);
  assert.equal(isEdgeCacheableResponse(response(200, "public, max-age=0")), false);
  assert.equal(isEdgeCacheableResponse(response(200, "no-store")), false);
  assert.equal(isEdgeCacheableResponse(response(404, "public, max-age=60")), false);
  assert.equal(isEdgeCacheableResponse(response(503, "public, max-age=60")), false);
});
