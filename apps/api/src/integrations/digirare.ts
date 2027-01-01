import { discard } from "#api/lib/net";

const FILLS_URL = "https://api.digirare.com/v1/fills";
const PAGE_SIZE = 100;
const MAX_PAGES = 200;
const REQUEST_TIMEOUT_MS = 10_000;

export interface DigirareFill {
  txid: string;
  asset: string;
  buyer: string;
  seller: string;
  sats: number;
  confirmedAt: number;
}

/** One confirmed marketplace sale, or null while it waits for a block. */
export function parseDigirareFill(value: unknown): DigirareFill | null {
  if (typeof value !== "object" || value === null) throw new Error("Digirare fill must be an object");
  const row = value as Record<string, unknown>;
  const { txid, asset, buyer, seller, price_sats: sats, confirmed_at: confirmedAt } = row;
  if (
    typeof txid !== "string" ||
    typeof asset !== "string" ||
    typeof buyer !== "string" ||
    typeof seller !== "string" ||
    typeof sats !== "number" ||
    !Number.isSafeInteger(sats)
  ) {
    throw new Error("Digirare fill has an invalid field");
  }
  return typeof confirmedAt === "number" ? { txid, asset, buyer, seller, sats, confirmedAt } : null;
}

/** Every confirmed sale. A missing page throws, so a partial history never passes for a whole one. */
export async function listDigirareFills(): Promise<DigirareFill[]> {
  const fills: DigirareFill[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) });
    const response = await fetch(`${FILLS_URL}?${query}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) {
      await discard(response);
      throw new Error(`Digirare fills request failed (${response.status})`);
    }
    const body = (await response.json()) as { result?: unknown; next_cursor?: unknown };
    if (!Array.isArray(body.result)) throw new Error("Digirare fills response has no result");
    for (const row of body.result) {
      const fill = parseDigirareFill(row);
      if (fill) fills.push(fill);
    }
    cursor = typeof body.next_cursor === "string" ? body.next_cursor : null;
    if (!cursor) return fills;
  }
  throw new Error("Digirare fills did not end");
}
