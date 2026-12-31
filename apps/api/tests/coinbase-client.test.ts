import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchCoinbaseCandles, parseCoinbaseCandles, parseCoinbaseTicker } from "#api/integrations/coinbase";

test("Coinbase candle parsing keeps only fields consumed by the price indexer", () => {
  assert.deepEqual(parseCoinbaseCandles([[1_700_000_000, 10, 20, 12, 18, 100]]), [{ time: 1_700_000_000, close: 18 }]);
});

test("Coinbase ticker parser accepts only a positive price", () => {
  assert.equal(parseCoinbaseTicker({ price: "64123.03" }), 64123.03);
  assert.throws(() => parseCoinbaseTicker({ price: "0" }), /invalid price/);
});

test("Coinbase candle parsing rejects provider drift", () => {
  assert.throws(() => parseCoinbaseCandles({ candles: [] }), /must be an array/);
  assert.throws(() => parseCoinbaseCandles([[1, 2]]), /invalid shape/);
  assert.throws(() => parseCoinbaseCandles([[1, 2, 3, 4, "5", 6]]), /invalid numeric fields/);
  assert.throws(() => parseCoinbaseCandles([[1, 2, 3, 4, Number.NaN, 6]]), /invalid numeric fields/);
});

test("Coinbase candles are retried, and the last failure is reported", async () => {
  let calls = 0;
  const failing = (times: number) => {
    calls = 0;
    return (async () =>
      ++calls <= times ? new Response("", { status: 429 }) : Response.json([[1, 1, 2, 1, 1.5, 3]])) as typeof fetch;
  };
  assert.deepEqual(await fetchCoinbaseCandles("BTC-USD", 0, 1, 86_400, failing(2), [0, 0]), [{ time: 1, close: 1.5 }]);
  assert.equal(calls, 3);
  await assert.rejects(fetchCoinbaseCandles("BTC-USD", 0, 1, 86_400, failing(9), [0, 0]), /request failed: 429/);
  assert.equal(calls, 3);
});
