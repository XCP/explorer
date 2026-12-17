import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchExternalMetadata } from "#api/integrations/external-metadata";
import { decodeOrdinalsInscription, parseOrdinalsContentUrl } from "#api/integrations/ordinals";

async function gzipBytes(text: string): Promise<Uint8Array> {
  const stream = new Response(new TextEncoder().encode(text)).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function varint(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.from([n]);
  if (n <= 0xffff) return Uint8Array.from([0xfd, n & 0xff, (n >> 8) & 0xff]);
  throw new Error("varint too large for test helper");
}

function pushData(data: Uint8Array): Uint8Array {
  if (data.length <= 0x4b) return Uint8Array.from([data.length, ...data]);
  if (data.length <= 0xff) return Uint8Array.from([0x4c, data.length, ...data]);
  return Uint8Array.from([0x4d, data.length & 0xff, (data.length >> 8) & 0xff, ...data]);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildOrdEnvelope(opts: {
  mime?: string;
  encoding?: string;
  useOp1Tag?: boolean;
  body: Uint8Array;
  chunkSize?: number;
}): Uint8Array {
  const parts: Uint8Array[] = [
    Uint8Array.from([0x00, 0x63]), // OP_0 OP_IF
    pushData(new TextEncoder().encode("ord")),
  ];
  if (opts.mime) {
    parts.push(opts.useOp1Tag ? Uint8Array.from([0x51]) : pushData(Uint8Array.from([0x01])));
    parts.push(pushData(new TextEncoder().encode(opts.mime)));
  }
  if (opts.encoding) {
    parts.push(pushData(Uint8Array.from([0x09])));
    parts.push(pushData(new TextEncoder().encode(opts.encoding)));
  }
  parts.push(Uint8Array.from([0x00])); // OP_0 separator
  const chunkSize = opts.chunkSize ?? 520;
  for (let i = 0; i < opts.body.length; i += chunkSize) {
    parts.push(pushData(opts.body.subarray(i, i + chunkSize)));
  }
  parts.push(Uint8Array.from([0x68])); // OP_ENDIF
  return concat(...parts);
}

function buildSegwitTx(witnesses: Uint8Array[][]): Uint8Array {
  const parts: Uint8Array[] = [
    Uint8Array.from([0x02, 0x00, 0x00, 0x00]), // version 2
    Uint8Array.from([0x00, 0x01]), // segwit marker + flag
    varint(witnesses.length),
  ];
  for (let i = 0; i < witnesses.length; i++) {
    parts.push(new Uint8Array(32)); // prev txid
    parts.push(Uint8Array.from([i, 0x00, 0x00, 0x00])); // vout
    parts.push(Uint8Array.from([0x00])); // scriptSig len
    parts.push(Uint8Array.from([0xff, 0xff, 0xff, 0xff])); // sequence
  }
  parts.push(Uint8Array.from([0x01])); // 1 output
  parts.push(new Uint8Array(8)); // value
  parts.push(Uint8Array.from([0x01, 0x51])); // scriptPubKey
  for (const stack of witnesses) {
    parts.push(varint(stack.length));
    for (const item of stack) {
      parts.push(varint(item.length), item);
    }
  }
  parts.push(Uint8Array.from([0x00, 0x00, 0x00, 0x00])); // locktime
  return concat(...parts);
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("parseOrdinalsContentUrl matches ordinals.com content links with optional query suffixes", () => {
  const txid = "14b5e32cbdac79ab2422d2dd0c1a445c350054ed4476e48b89b71e9a1116856d";
  assert.deepEqual(parseOrdinalsContentUrl(`https://ordinals.com/content/${txid}i0?.json`), { txid, index: 0 });
  assert.deepEqual(parseOrdinalsContentUrl(`https://www.ordinals.com/content/${txid.toUpperCase()}i12`), {
    txid,
    index: 12,
  });
  assert.equal(
    parseOrdinalsContentUrl("https://arweave.net/HBXd2iSH8x1M7SW642J00sLPFvuXTjvJodNIHz3FIlA/frolic.json"),
    null,
  );
  assert.equal(parseOrdinalsContentUrl("https://ordinals.com/content/not-a-txidi0?.json"), null);
});

test("decodeOrdinalsInscription handles chunked JSON, OP_1 tags, BIP-341 annex, and multi-inscription txs", () => {
  const first = JSON.stringify({ asset: "FIRST", pad: "a".repeat(700) });
  const second = JSON.stringify({ asset: "SECOND", ok: true });
  const tapscript = concat(
    buildOrdEnvelope({
      mime: "application/json",
      useOp1Tag: true,
      body: new TextEncoder().encode(first),
      chunkSize: 200,
    }),
    buildOrdEnvelope({ mime: "application/json", body: new TextEncoder().encode(second) }),
  );
  const annex = Uint8Array.from([0x50, 0x01, 0x02]);
  const raw = buildSegwitTx([[new Uint8Array(64), tapscript, new Uint8Array(33), annex]]);

  const i0 = decodeOrdinalsInscription(raw, 0);
  if (!i0) throw new Error("expected inscription 0");
  assert.equal(i0.mime, "application/json");
  assert.equal(new TextDecoder().decode(i0.bytes), first);

  const i1 = decodeOrdinalsInscription(raw, 1);
  if (!i1) throw new Error("expected inscription 1");
  assert.equal(new TextDecoder().decode(i1.bytes), second);

  assert.equal(decodeOrdinalsInscription(raw, 2), null);
});

test("fetchExternalMetadata falls back to Bitcoin reveal tx on ordinals.com 403 and preserves exact SHA-256", async () => {
  const txid = "14b5e32cbdac79ab2422d2dd0c1a445c350054ed4476e48b89b71e9a1116856d";
  const payload = JSON.stringify(
    { asset: "TESTZZ", description: "Test of the FROLIC description update (JSON-C)" },
    null,
    4,
  );
  const payloadBytes = new TextEncoder().encode(payload);
  const expectedDigest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", payloadBytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const tapscript = buildOrdEnvelope({ mime: "application/json", body: payloadBytes });
  const txHex = bytesToHex(buildSegwitTx([[new Uint8Array(64), tapscript, new Uint8Array(33)]]));

  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);
    if (url.startsWith("https://ordinals.com/")) return new Response("blocked", { status: 403 });
    if (url === `https://mempool.space/api/tx/${txid}/hex`) return new Response(txHex, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const result = await fetchExternalMetadata([`https://ordinals.com/content/${txid}i0?.json`]);
    assert.equal(result.text, payload);
    assert.equal(result.lastStatus, 403);
    if (result.text === null) throw new Error("expected decoded text");
    const actualDigest = [
      ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(result.text))),
    ]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    assert.equal(actualDigest, expectedDigest);
    assert.deepEqual(seenUrls, [
      `https://ordinals.com/content/${txid}i0?.json`,
      `https://mempool.space/api/tx/${txid}/hex`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchExternalMetadata falls back to blockstream.info and decompresses gzipped inscriptions", async () => {
  const txid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const payload = JSON.stringify({ asset: "FROLIC", compressed: true });
  const gzipped = await gzipBytes(payload);
  const tapscript = buildOrdEnvelope({ mime: "application/json", encoding: "gzip", body: gzipped });
  const txHex = bytesToHex(buildSegwitTx([[new Uint8Array(64), tapscript, new Uint8Array(33)]]));

  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);
    if (url.startsWith("https://ordinals.com/")) return new Response("blocked", { status: 403 });
    if (url.startsWith("https://mempool.space/")) return new Response("rate limited", { status: 429 });
    if (url === `https://blockstream.info/api/tx/${txid}/hex`) return new Response(txHex, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const result = await fetchExternalMetadata([`https://ordinals.com/content/${txid}i0?.json`]);
    assert.equal(result.text, payload);
    assert.deepEqual(seenUrls, [
      `https://ordinals.com/content/${txid}i0?.json`,
      `https://mempool.space/api/tx/${txid}/hex`,
      `https://blockstream.info/api/tx/${txid}/hex`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchExternalMetadata returns null cleanly for unsupported brotli encoding", async () => {
  const txid = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const tapscript = buildOrdEnvelope({
    mime: "application/json",
    encoding: "br",
    body: new TextEncoder().encode("not-plain-json"),
  });
  const txHex = bytesToHex(buildSegwitTx([[new Uint8Array(64), tapscript, new Uint8Array(33)]]));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://ordinals.com/")) return new Response("blocked", { status: 403 });
    if (url === `https://mempool.space/api/tx/${txid}/hex`) return new Response(txHex, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const result = await fetchExternalMetadata([`https://ordinals.com/content/${txid}i0?.json`]);
    assert.equal(result.text, null);
    assert.equal(result.lastStatus, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
