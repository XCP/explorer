import { discard } from "#api/lib/net";

const ORDINALS_CONTENT_URL = /^https?:\/\/(?:www\.)?ordinals\.com\/content\/([0-9a-f]{64})i(\d+)(?:[?#].*)?$/i;
const DEFAULT_TIMEOUT_MS = 8_000;
// 2 MiB hex = 1 MiB raw reveal transaction; generous for any JSON inscription while bounding Worker memory.
const MAX_TX_HEX_BYTES = 2_097_152;
const DEFAULT_MAX_CONTENT_BYTES = 262_144 * 3 + 3;

const RAW_TX_ENDPOINTS = [
  (txid: string) => `https://mempool.space/api/tx/${txid}/hex`,
  (txid: string) => `https://blockstream.info/api/tx/${txid}/hex`,
] as const;

export interface OrdinalsContentPointer {
  txid: string;
  index: number;
}

export interface DecodedOrdinalsInscription {
  bytes: Uint8Array;
  mime: string | null;
  encoding: string | null;
}

export function parseOrdinalsContentUrl(url: string): OrdinalsContentPointer | null {
  const match = url.match(ORDINALS_CONTENT_URL);
  if (!match) return null;
  const index = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(index) || index < 0) return null;
  return { txid: match[1].toLowerCase(), index };
}

function readVarint(bytes: Uint8Array, offset: number): [number, number] | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first < 0xfd) return [first, offset + 1];
  if (first === 0xfd) {
    if (offset + 3 > bytes.length) return null;
    return [bytes[offset + 1] | (bytes[offset + 2] << 8), offset + 3];
  }
  if (first === 0xfe) {
    if (offset + 5 > bytes.length) return null;
    return [
      (bytes[offset + 1] | (bytes[offset + 2] << 8) | (bytes[offset + 3] << 16)) + bytes[offset + 4] * 0x1000000,
      offset + 5,
    ];
  }
  return null;
}

function allInputWitnesses(raw: Uint8Array): Uint8Array[][] | null {
  if (raw.length < 10) return null;
  let offset = 4;
  if (raw[offset] !== 0x00 || raw[offset + 1] !== 0x01) return null; // not segwit
  offset += 2;

  const inputHeader = readVarint(raw, offset);
  if (!inputHeader) return null;
  const [inputCount] = inputHeader;
  offset = inputHeader[1];

  for (let n = 0; n < inputCount; n++) {
    offset += 36;
    const scriptLen = readVarint(raw, offset);
    if (!scriptLen) return null;
    offset = scriptLen[1] + scriptLen[0] + 4;
    if (offset > raw.length) return null;
  }

  const outputHeader = readVarint(raw, offset);
  if (!outputHeader) return null;
  const [outputCount] = outputHeader;
  offset = outputHeader[1];

  for (let n = 0; n < outputCount; n++) {
    offset += 8;
    const scriptLen = readVarint(raw, offset);
    if (!scriptLen) return null;
    offset = scriptLen[1] + scriptLen[0];
    if (offset > raw.length) return null;
  }

  const all: Uint8Array[][] = [];
  for (let inp = 0; inp < inputCount; inp++) {
    const itemHeader = readVarint(raw, offset);
    if (!itemHeader) return null;
    const [itemCount] = itemHeader;
    offset = itemHeader[1];
    const items: Uint8Array[] = [];
    for (let n = 0; n < itemCount; n++) {
      const lenHeader = readVarint(raw, offset);
      if (!lenHeader) return null;
      const [length] = lenHeader;
      offset = lenHeader[1];
      if (offset + length > raw.length) return null;
      items.push(raw.slice(offset, offset + length));
      offset += length;
    }
    all.push(items);
  }
  return all;
}

interface ScriptItem {
  op?: number;
  push?: Uint8Array;
}

function parseScript(script: Uint8Array): ScriptItem[] {
  const out: ScriptItem[] = [];
  let offset = 0;
  while (offset < script.length) {
    const op = script[offset++];
    if (op >= 1 && op <= 0x4b) {
      if (offset + op > script.length) break;
      out.push({ push: script.slice(offset, offset + op) });
      offset += op;
    } else if (op === 0x4c) {
      if (offset + 1 > script.length) break;
      const len = script[offset];
      if (offset + 1 + len > script.length) break;
      out.push({ push: script.slice(offset + 1, offset + 1 + len) });
      offset += 1 + len;
    } else if (op === 0x4d) {
      if (offset + 2 > script.length) break;
      const len = script[offset] | (script[offset + 1] << 8);
      if (offset + 2 + len > script.length) break;
      out.push({ push: script.slice(offset + 2, offset + 2 + len) });
      offset += 2 + len;
    } else if (op === 0x4e) {
      if (offset + 4 > script.length) break;
      const len =
        (script[offset] | (script[offset + 1] << 8) | (script[offset + 2] << 16)) + script[offset + 3] * 0x1000000;
      if (offset + 4 + len > script.length) break;
      out.push({ push: script.slice(offset + 4, offset + 4 + len) });
      offset += 4 + len;
    } else {
      out.push({ op });
    }
  }
  return out;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!hex.length || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Pure Ordinals inscription decoder: extract the Nth `ord` witness envelope across all segwit inputs
 * of a reveal transaction, handling optional BIP-341 taproot annex and both PUSH1 and OP_1..OP_16 tags.
 */
export function decodeOrdinalsInscription(raw: Uint8Array, inscriptionIndex = 0): DecodedOrdinalsInscription | null {
  if (!Number.isSafeInteger(inscriptionIndex) || inscriptionIndex < 0) return null;
  const witnesses = allInputWitnesses(raw);
  if (!witnesses) return null;

  let seen = 0;
  for (const witness of witnesses) {
    // BIP-341: strip optional taproot annex (final item starting with 0x50) before reading tapscript.
    const stack = witness.length >= 2 && witness[witness.length - 1]?.[0] === 0x50 ? witness.slice(0, -1) : witness;
    if (stack.length < 2) continue;

    const items = parseScript(stack[stack.length - 2]);
    let k = 0;
    while (k < items.length) {
      if (items[k].op === 0x00 && items[k + 1]?.op === 0x63) {
        k += 2;
        const marker = items[k]?.push;
        if (marker && marker.length === 3 && marker[0] === 0x6f && marker[1] === 0x72 && marker[2] === 0x64) {
          k += 1;
          let mime: string | null = null;
          let encoding: string | null = null;
          while (
            k < items.length &&
            items[k].op !== 0x00 &&
            items[k].op !== 0x68 &&
            !(items[k].push && items[k].push!.length === 0)
          ) {
            const tagItem = items[k];
            const value = items[k + 1]?.push;
            const tagByte =
              tagItem.push?.length === 1
                ? tagItem.push[0]
                : tagItem.op !== undefined && tagItem.op >= 0x51 && tagItem.op <= 0x60
                  ? tagItem.op - 0x50
                  : -1;
            if (tagByte === 0x01 && value) mime = new TextDecoder().decode(value);
            else if (tagByte === 0x09 && value) encoding = new TextDecoder().decode(value).trim().toLowerCase();
            k += 2;
          }
          const chunks: Uint8Array[] = [];
          if (k < items.length && items[k].op !== 0x68) {
            k += 1; // OP_0 / empty-push content separator
            while (k < items.length && items[k].op !== 0x68) {
              if (items[k].push) chunks.push(items[k].push!);
              k += 1;
            }
          }
          if (k < items.length && items[k].op === 0x68) k += 1;
          if (seen === inscriptionIndex) {
            const bytes = concatBytes(chunks);
            return bytes.length ? { bytes, mime, encoding } : null;
          }
          seen += 1;
          continue;
        }
      }
      k += 1;
    }
  }
  return null;
}

async function readBoundedStream(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        return concatBytes(chunks);
      }
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function fetchRawTransactionHex(txid: string, timeoutMs: number): Promise<string | null> {
  for (const buildUrl of RAW_TX_ENDPOINTS) {
    const response = await fetch(buildUrl(txid), {
      headers: { "user-agent": "xcp.io/1.0" },
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    if (!response) continue;
    if (!response.ok || !response.body) {
      await discard(response);
      continue;
    }
    const bytes = await readBoundedStream(response.body, MAX_TX_HEX_BYTES).catch(() => null);
    if (!bytes) continue;
    const hex = new TextDecoder().decode(bytes).trim();
    if (hex.length) return hex;
  }
  return null;
}

/**
 * Recover an Ordinals inscription's UTF-8 text directly from its Bitcoin reveal transaction.
 * ordinals.com frequently returns HTTP 403 anti-bot challenges to server-side fetches, while
 * the reveal txid in `/content/<txid>i<n>` is immutable on-chain data.
 */
export async function fetchOrdinalsInscriptionText(
  txid: string,
  index: number,
  options: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<string | null> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const hex = await fetchRawTransactionHex(txid, timeoutMs);
  if (!hex) return null;

  const raw = hexToBytes(hex);
  if (!raw) return null;
  const decoded = decodeOrdinalsInscription(raw, index);
  if (!decoded?.bytes.length) return null;

  let bodyBytes: Uint8Array = decoded.bytes;
  if (decoded.encoding) {
    if (decoded.encoding !== "gzip" || typeof DecompressionStream === "undefined") return null;
    const body = new Response(decoded.bytes as unknown as BodyInit).body;
    if (!body) return null;
    const decompressed = await readBoundedStream(body.pipeThrough(new DecompressionStream("gzip")), maxBytes).catch(
      () => null,
    );
    if (!decompressed) return null;
    bodyBytes = decompressed;
  } else if (bodyBytes.byteLength > maxBytes) {
    bodyBytes = bodyBytes.subarray(0, maxBytes);
  }

  return new TextDecoder().decode(bodyBytes);
}
