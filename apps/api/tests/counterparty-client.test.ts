import { test } from "node:test";
import assert from "node:assert/strict";
import type { Env } from "#api/env";
import {
  CounterpartyProtocolError,
  counterpartyJson,
  getUpstreamProtocolStatus,
  parseCounterpartyResponse,
  resetUpstreamProtocolStatus,
} from "#api/integrations/counterparty";
import { stats } from "#api/read/stats";

test("Counterparty response parsing preserves large integer precision", () => {
  const response = parseCounterpartyResponse<{ result: { quantity: string } }>(
    '{"result":{"quantity":9223372036854775807}}',
  );
  assert.equal(response.result.quantity, "9223372036854775807");
});

test("Counterparty response parsing rejects malformed and error envelopes", () => {
  assert.throws(() => parseCounterpartyResponse("[]"), /must be an object/);
  assert.throws(() => parseCounterpartyResponse('{"error":"rate limited"}'), /rate limited/);
  assert.throws(() => parseCounterpartyResponse("not-json"), /Unexpected token/);
});

test("Counterparty retries respect the total deadline and cap Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  resetUpstreamProtocolStatus();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("unavailable", { status: 503, headers: { "retry-after": "999" } });
  };
  try {
    let failure: unknown;
    try {
      await counterpartyJson("https://counterparty.invalid", "/events", {
        timeoutMs: 1_000,
        totalTimeoutMs: 10,
        maxRetries: 10,
      });
    } catch (error) {
      failure = error;
    }
    assert.match(String(failure), /request deadline exceeded/);
    assert.ok(calls >= 1 && calls <= 2, `unexpected retry count: ${calls}`);
  } finally {
    globalThis.fetch = originalFetch;
    resetUpstreamProtocolStatus();
  }
});

test("Counterparty 503 with incompatible protocol status fails fast without retries", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  resetUpstreamProtocolStatus();
  let calls = 0;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args[0]);
  };
  globalThis.fetch = async () => {
    calls++;
    return new Response('{"error":"protocol_upgrade_required"}', {
      status: 503,
      headers: {
        "X-COUNTERPARTY-PROTOCOL-STATUS": "incompatible",
        "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
      },
    });
  };
  try {
    let failure: unknown;
    try {
      await counterpartyJson("https://counterparty.invalid", "/events", {
        timeoutMs: 1_000,
        totalTimeoutMs: 10_000,
        maxRetries: 4,
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(calls, 1, "incompatible protocol 503 must fail fast on attempt 1");
    if (!(failure instanceof CounterpartyProtocolError)) {
      throw new Error(`expected CounterpartyProtocolError, got ${String(failure)}`);
    }
    assert.equal(failure.status, 503);
    assert.equal(failure.protocolStatus, "incompatible");
    assert.equal(failure.requiredVersion, "11.7.0");
    assert.match(failure.message, /incompatible/);
    assert.match(failure.message, /11\.7\.0/);

    const snapshot = getUpstreamProtocolStatus();
    if (snapshot === null) {
      throw new Error("expected upstream protocol snapshot");
    }
    assert.equal(snapshot.status, "incompatible");
    assert.equal(snapshot.required_version, "11.7.0");
    assert.equal(typeof snapshot.observed_at, "number");
    assert.equal(warnings.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    resetUpstreamProtocolStatus();
  }
});

test("Counterparty 503 with unknown protocol status fails fast without retries", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  resetUpstreamProtocolStatus();
  let calls = 0;
  console.warn = () => {};
  globalThis.fetch = async () => {
    calls++;
    return new Response('{"error":"protocol_status_unknown"}', {
      status: 503,
      headers: {
        "X-COUNTERPARTY-PROTOCOL-STATUS": "unknown",
      },
    });
  };
  try {
    let failure: unknown;
    try {
      await counterpartyJson("https://counterparty.invalid", "/events", {
        timeoutMs: 1_000,
        totalTimeoutMs: 10_000,
        maxRetries: 4,
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(calls, 1, "unknown protocol 503 must fail fast on attempt 1");
    if (!(failure instanceof CounterpartyProtocolError)) {
      throw new Error(`expected CounterpartyProtocolError, got ${String(failure)}`);
    }
    assert.equal(failure.status, 503);
    assert.equal(failure.protocolStatus, "unknown");
    assert.equal(failure.requiredVersion, null);
    assert.match(failure.message, /unknown/);

    const snapshot = getUpstreamProtocolStatus();
    if (snapshot === null) {
      throw new Error("expected upstream protocol snapshot");
    }
    assert.equal(snapshot.status, "unknown");
    assert.equal(snapshot.required_version, null);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    resetUpstreamProtocolStatus();
  }
});

test("Ordinary Counterparty 503 without incompatible or unknown protocol header still retries", async () => {
  const originalFetch = globalThis.fetch;
  resetUpstreamProtocolStatus();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response("temporarily unavailable", { status: 503 });
    }
    return new Response('{"result":{"ok":true}}', {
      status: 200,
      headers: { "X-COUNTERPARTY-PROTOCOL-STATUS": "compatible" },
    });
  };
  try {
    const payload = await counterpartyJson<{ result: { ok: boolean } }>("https://counterparty.invalid", "/events", {
      timeoutMs: 1_000,
      totalTimeoutMs: 10_000,
      maxRetries: 2,
    });
    assert.equal(calls, 2, "ordinary 503 should retry and succeed on the next attempt");
    assert.equal(payload.result.ok, true);
    assert.equal(getUpstreamProtocolStatus()?.status, "compatible");
  } finally {
    globalThis.fetch = originalFetch;
    resetUpstreamProtocolStatus();
  }
});

test("Counterparty 200 with upgrade_pending succeeds, updates snapshot, and warns once per transition", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  resetUpstreamProtocolStatus();
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args[0]);
  };
  let call = 0;
  globalThis.fetch = async () => {
    call++;
    if (call <= 2) {
      return new Response('{"result":{"block_index":900000}}', {
        status: 200,
        headers: {
          "X-COUNTERPARTY-PROTOCOL-STATUS": "upgrade_pending",
          "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
        },
      });
    }
    return new Response('{"result":{"block_index":900001}}', {
      status: 200,
      headers: {
        "X-COUNTERPARTY-PROTOCOL-STATUS": "stale",
      },
    });
  };
  try {
    const first = await counterpartyJson<{ result: { block_index: number } }>(
      "https://counterparty.invalid",
      "/blocks/last",
    );
    assert.equal(first.result.block_index, 900000);
    const snapshot = getUpstreamProtocolStatus();
    if (snapshot === null) {
      throw new Error("expected upstream protocol snapshot");
    }
    assert.equal(snapshot.status, "upgrade_pending");
    assert.equal(snapshot.required_version, "11.7.0");
    assert.equal(warnings.length, 1);

    await counterpartyJson("https://counterparty.invalid", "/blocks/last");
    assert.equal(warnings.length, 1, "repeated identical non-compatible status must not re-warn");

    await counterpartyJson("https://counterparty.invalid", "/blocks/last");
    assert.equal(warnings.length, 2, "transitioning to a new non-compatible status must log once");
    assert.equal(getUpstreamProtocolStatus()?.status, "stale");
    assert.equal(getUpstreamProtocolStatus()?.required_version, null);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    resetUpstreamProtocolStatus();
  }
});

test("GET /v2/status exposes observed upstream_protocol snapshot", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  resetUpstreamProtocolStatus();
  console.warn = () => {};
  const db = {
    prepare: () => ({
      bind() {
        return this;
      },
      first: async () => ({ tip: 900000, indexed_block: "900000", lag_blocks: 0, synced: 1 }),
    }),
  } as unknown as D1Database;
  const env = { CORE_DB: db } as Env;
  try {
    const before = await stats.request("https://api.xcp.io/v2/status", undefined, env);
    assert.equal(before.status, 200);
    const beforeJson = (await before.json()) as {
      result: { tip: number; synced: boolean; upstream_protocol: unknown };
    };
    assert.equal(beforeJson.result.tip, 900000);
    assert.equal(beforeJson.result.synced, true);
    assert.equal(beforeJson.result.upstream_protocol, null);

    globalThis.fetch = async () =>
      new Response('{"result":{"ok":true}}', {
        status: 200,
        headers: {
          "X-COUNTERPARTY-PROTOCOL-STATUS": "upgrade_pending",
          "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
        },
      });
    await counterpartyJson("https://counterparty.invalid", "/blocks/last");

    const after = await stats.request("https://api.xcp.io/v2/status", undefined, env);
    assert.equal(after.status, 200);
    const afterJson = (await after.json()) as {
      result: { upstream_protocol: { status: string; required_version: string | null; observed_at: number } | null };
    };
    assert.equal(afterJson.result.upstream_protocol?.status, "upgrade_pending");
    assert.equal(afterJson.result.upstream_protocol?.required_version, "11.7.0");
    assert.equal(typeof afterJson.result.upstream_protocol?.observed_at, "number");
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    resetUpstreamProtocolStatus();
  }
});
