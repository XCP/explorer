/** Scheduled build of the card market report. Requests only ever read the finished copy. */
import type { Env } from "#api/env";
import {
  FIRST_YEAR,
  cardMarketReport,
  cardMarketSalesPlot,
  fallenCards,
  type Card,
  type CardMarketInput,
  type CardSale,
} from "#api/card-market/report";
import { retryOverloadedRead } from "#api/db";
import { listDigirareFills, type DigirareFill } from "#api/integrations/digirare";
import {
  addressIds,
  bitcoinDailyUsd,
  burnedCopies,
  cardHolders,
  collectionCards,
  singleAssetSales,
  stampCensus,
  stampMonths,
} from "#api/queries/card-market";

export const CARD_MARKET_CACHE_KEY = "card-market:v7";
export const CARD_MARKET_SALES_CACHE_KEY = "card-market:sales:v1";
const REFRESH_SECONDS = 12 * 3_600;
/** A failed build waits this long before the next, so an outage cannot rerun it every tick. */
const RETRY_SECONDS = 1_800;
const WINDOW_MONTHS = 3;
/** Fungible supplies are tokens, not cards. */
const MAX_COPIES = 1_000_000;
const STAMPS_FROM = Date.UTC(2023, 0, 1) / 1000;

async function readInput(db: D1Database, fills: readonly DigirareFill[], now: number): Promise<CardMarketInput> {
  const cards = new Map<number, Card>();
  const rarePepes: Card[] = [];
  const burned = new Map((await retryOverloadedRead(() => burnedCopies(db))).map((row) => [row.asset_id, row.burned]));
  for (const row of await retryOverloadedRead(() => collectionCards(db))) {
    // Some early cards were issued divisible and have lost a sliver of one copy since.
    const left = row.supply && Math.round(row.supply - (burned.get(row.asset_id) ?? 0));
    const card = {
      asset: row.asset,
      tags: row.tags.split(","),
      copies: left,
      made: row.supply && Math.round(row.supply),
    };
    if (card.tags.includes("rare-pepe")) rarePepes.push(card);
    if (!row.low_quality && (left ?? 0) < MAX_COPIES) cards.set(row.asset_id, card);
  }
  const bitcoin = await retryOverloadedRead(() => bitcoinDailyUsd(db));
  const sales: CardSale[] = [];
  const listedHere = new Set(fills.map((fill) => fill.txid));
  for (let month = 0; ; month += WINDOW_MONTHS) {
    const from = Date.UTC(FIRST_YEAR, month, 1) / 1000;
    if (from > now) break;
    const to = Date.UTC(FIRST_YEAR, month + WINDOW_MONTHS, 1) / 1000;
    for (const row of await retryOverloadedRead(() => singleAssetSales(db, from, to))) {
      if (!cards.has(row.asset_id) || (row.otc_tx !== null && listedHere.has(row.otc_tx))) continue;
      sales.push({
        assetId: row.asset_id,
        at: row.block_time,
        venue: row.venue,
        currency: row.currency,
        total: row.total,
        usd: row.usd_value,
        quantity: row.quantity,
        buyer: row.buyer_id,
        seller: row.seller_id,
      });
    }
  }
  sales.push(...(await digirareSales(db, fills, cards, bitcoin)));
  sales.sort((a, b) => a.at - b.at);
  const fallen = fallenCards(sales, now).map(({ assetId }) => assetId);
  const holders = new Map((await retryOverloadedRead(() => cardHolders(db, fallen))).map((row) => [row.asset_id, row]));
  const months = await retryOverloadedRead(() => stampMonths(db, STAMPS_FROM));
  return {
    cards,
    rarePepes,
    sales,
    holders,
    bitcoin,
    stamps: { ...(await retryOverloadedRead(() => stampCensus(db))), months },
    now,
  };
}

async function digirareSales(
  db: D1Database,
  fills: readonly DigirareFill[],
  cards: ReadonlyMap<number, Card>,
  bitcoin: CardMarketInput["bitcoin"],
): Promise<CardSale[]> {
  const assets = new Map([...cards].map(([id, card]) => [card.asset, id]));
  const addresses = [...new Set(fills.flatMap((fill) => [fill.buyer, fill.seller]))];
  const ids = new Map((await addressIds(db, addresses)).map((row) => [row.address, row.address_id]));
  // A wallet the ledger has not met yet still counts as one wallet.
  addresses.forEach((address, i) => ids.has(address) || ids.set(address, -1 - i));
  const rates = new Map(bitcoin.map((row) => [row.day, row.usd]));
  const latest = bitcoin.at(-1)?.usd ?? 0;
  return fills.flatMap((fill): CardSale[] => {
    const assetId = assets.get(fill.asset);
    if (assetId === undefined || fill.buyer === fill.seller || fill.sats <= 0) return [];
    const total = fill.sats / 1e8;
    const rate = rates.get(new Date(fill.confirmedAt * 1000).toISOString().slice(0, 10)) ?? latest;
    return [
      {
        assetId,
        at: fill.confirmedAt,
        venue: "digirare",
        currency: "BTC",
        total,
        usd: total * rate,
        quantity: 1,
        buyer: ids.get(fill.buyer)!,
        seller: ids.get(fill.seller)!,
      },
    ];
  });
}

/** One primary-key read while the report is fresh. */
export async function refreshCardMarket(
  env: Pick<Env, "CORE_DB">,
  listFills: () => Promise<DigirareFill[]> = listDigirareFills,
): Promise<{ refreshed: boolean }> {
  const db = env.CORE_DB;
  const now = Math.floor(Date.now() / 1000);
  const held = await db
    .prepare(`SELECT expires_at, refreshing_until FROM cache WHERE key=?`)
    .bind(CARD_MARKET_CACHE_KEY)
    .first<{ expires_at: number; refreshing_until: number }>();
  if (held && (held.expires_at > now || held.refreshing_until > now)) return { refreshed: false };
  await db
    .prepare(
      `INSERT INTO cache (key,body,ctype,expires_at,refreshing_until) VALUES (?,'','application/json',0,?)
       ON CONFLICT(key) DO UPDATE SET refreshing_until=excluded.refreshing_until`,
    )
    .bind(CARD_MARKET_CACHE_KEY, now + RETRY_SECONDS)
    .run();

  const input = await readInput(db, await listFills(), now);
  if (input.sales.length === 0) throw new Error("Card market report found no sales");
  const save = (key: string, result: unknown) =>
    db
      .prepare(
        `INSERT INTO cache (key,body,ctype,expires_at,refreshing_until) VALUES (?,?,'application/json',?,0)
         ON CONFLICT(key) DO UPDATE SET body=excluded.body, expires_at=excluded.expires_at, refreshing_until=0`,
      )
      .bind(key, JSON.stringify({ result }), now + REFRESH_SECONDS);
  const writes = [
    save(CARD_MARKET_SALES_CACHE_KEY, cardMarketSalesPlot(input)),
    save(CARD_MARKET_CACHE_KEY, cardMarketReport(input)),
  ];
  await retryOverloadedRead(() => db.batch(writes));
  return { refreshed: true };
}
