/** Turns every card sale into the card market report. Pure: the same sales always give the same page. */
import type {
  CardMarketCard,
  CardMarketPeriod,
  CardMarketReport,
  CardMarketSale,
  CardMarketSalesPlot,
  VenueTotals,
} from "@xcp/shared/card-market";
import { median, priceIndex } from "#api/card-market/price-index";
import type { StampMonthRow } from "#api/queries/card-market";

export interface Card {
  asset: string;
  tags: readonly string[];
  /** Copies left: made, less any sent to a burn address. */
  copies: number | null;
  made: number | null;
}

/** Amounts are for the whole sale; `usd / quantity` is the price of one. */
export interface CardSale {
  assetId: number;
  at: number;
  venue: string;
  currency: string;
  total: number;
  usd: number;
  quantity: number;
  buyer: number | null;
  seller: number | null;
}

export interface CardMarketInput {
  /** Everything counted as a card, by asset id. */
  cards: ReadonlyMap<number, Card>;
  /** The whole directory, including supplies too large to trade as cards. */
  rarePepes: readonly Card[];
  /** Oldest first. */
  sales: readonly CardSale[];
  /** Who holds the cards `fallenCards` names, by asset id. */
  holders: ReadonlyMap<number, { wallets: number; largest: number }>;
  bitcoin: readonly { day: string; usd: number }[];
  stamps: { art: number; makers: number; months: readonly StampMonthRow[] };
  now: number;
}

const DAY = 86_400;
const YEAR = 365 * DAY;
export const FIRST_YEAR = 2014;
const COLLECTION_FROM_YEAR = 2016;
const INDEX_FROM_QUARTER = 2016 * 4;
/** The fourth quarter of 2021, when card prices peaked. */
const BASE_QUARTER = 2021 * 4 + 3;
/** A slice of a card is not a price for the card. */
const WHOLE_ENOUGH = 0.5;
const MIN_QUANTITY_FOR_TYPICAL = 0.01;
const MIN_RESALES = 30;
const MIN_SALES_FOR_CHANGE = 4;
const LISTED_CARDS = 12;
const LISTED_COLLECTIONS = 12;
const MIN_SAME_CARDS = 5;
/** What it takes to be listed as fallen in price and still trading. */
const FALLEN = {
  thenUsd: 1_000,
  thenSales: 10,
  nowSales: 5,
  nowBuyers: 4,
  priceLeft: 0.1,
  wallets: 100,
  largest: 0.15,
};
const LONG_LIVED = ["SATOSHICARD", "FDCARD", "RAREPEPE", "PEPEKACHU"];
const PLOTTED_COLLECTIONS = ["rare-pepe", "spells-of-genesis", "fake-rare", "bitcorn"];
/** Collections from before 2018, in the order collectors rediscovered them. */
const EARLY_COLLECTIONS = [
  "rare-pepe",
  "spells-of-genesis",
  "sarutobi-island",
  "force-of-will",
  "age-of-chains",
  "memorychain",
  "oasis-mining",
];
const SPREAD_YEAR = 2021;
const EDITION_BANDS = [
  [1, 1],
  [2, 24],
  [25, 100],
  [101, 300],
  [301, 1_000],
  [1_001, 10_000],
  [10_001, 1_000_000],
] as const;
const RARE_PEPE_BANDS = [
  [1, 1],
  [2, 99],
  [100, 100],
  [101, 299],
  [300, 1_000],
  [1_001, null],
] as const;

const each = (sale: CardSale): number => sale.usd / sale.quantity;
const whole = (sale: CardSale): boolean => sale.quantity >= WHOLE_ENOUGH;
const usdOf = (sales: readonly CardSale[]): number => sales.reduce((sum, sale) => sum + sale.usd, 0);
const yearOf = (at: number): number => new Date(at * 1000).getUTCFullYear();
const quarterOf = (at: number): number => {
  const date = new Date(at * 1000);
  return date.getUTCFullYear() * 4 + Math.floor(date.getUTCMonth() / 3);
};
const rounded = (value: number, digits = 3): number => Number(value.toPrecision(digits));
const venueSlot = (venue: string): number =>
  venue === "dex" ? 0 : venue === "dispense" ? 1 : venue === "emblem" ? 2 : 3;

function groupBy<T, K>(rows: readonly T[], key: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

const buyersOf = (sales: readonly CardSale[]): number =>
  new Set(sales.flatMap((sale) => (sale.buyer === null ? [] : [sale.buyer]))).size;

const period = (sales: readonly CardSale[]): CardMarketPeriod => ({
  usd: Math.round(usdOf(sales)),
  sales: sales.length,
  buyers: buyersOf(sales),
  typical_usd: rounded(median(sales.filter((sale) => sale.quantity >= MIN_QUANTITY_FOR_TYPICAL).map(each))),
});

/** Each time a wallet sold a card it had bought more than a day before, and whether it got more for it. */
export function resales(sales: readonly CardSale[]): { at: number; profit: boolean }[] {
  const held = new Map<string, { usd: number; at: number }>();
  const found: { at: number; profit: boolean }[] = [];
  for (const sale of sales) {
    if (!whole(sale)) continue;
    if (sale.seller !== null) {
      const key = `${sale.seller}:${sale.assetId}`;
      const bought = held.get(key);
      if (bought && sale.at - bought.at > DAY) found.push({ at: sale.at, profit: each(sale) > bought.usd });
      held.delete(key);
    }
    if (sale.buyer !== null) {
      const key = `${sale.buyer}:${sale.assetId}`;
      if (!held.has(key)) held.set(key, { usd: each(sale), at: sale.at });
    }
  }
  return found;
}

const profitPct = (rows: readonly { profit: boolean }[] = []): number | null =>
  rows.length < MIN_RESALES ? null : Math.round((100 * rows.filter((row) => row.profit).length) / rows.length);

function recentCards(
  cards: CardMarketInput["cards"],
  current: readonly CardSale[],
  previous: readonly CardSale[],
): CardMarketCard[] {
  const before = groupBy(previous.filter(whole), (sale) => sale.assetId);
  return [...groupBy(current, (sale) => sale.assetId)]
    .flatMap(([assetId, all]): CardMarketCard[] => {
      const sold = all.filter(whole);
      const last = sold.at(-1);
      if (!last) return [];
      const card = cards.get(assetId)!;
      const typical = median(sold.map(each));
      const earlier = before.get(assetId) ?? [];
      const comparable = sold.length >= MIN_SALES_FOR_CHANGE && earlier.length >= MIN_SALES_FOR_CHANGE;
      return [
        {
          asset: card.asset,
          copies: card.copies,
          made: card.made,
          sales: sold.length,
          usd: Math.round(usdOf(all)),
          typical_usd: rounded(typical),
          last_usd: rounded(each(last)),
          last_at: last.at,
          before_usd: earlier.length ? rounded(median(earlier.map(each))) : null,
          change_pct: comparable ? Math.round(100 * (typical / median(earlier.map(each)) - 1)) : null,
        },
      ];
    })
    .sort((a, b) => b.usd - a.usd)
    .slice(0, LISTED_CARDS);
}

/** The highest sale of each card, dearest first. */
function topSales(cards: CardMarketInput["cards"], sales: readonly CardSale[]): CardMarketSale[] {
  const best = new Map<number, CardSale>();
  for (const sale of sales) {
    if (sale.quantity < 1) continue;
    const held = best.get(sale.assetId);
    if (!held || each(sale) > each(held)) best.set(sale.assetId, sale);
  }
  return [...best.values()]
    .sort((a, b) => each(b) - each(a))
    .slice(0, LISTED_CARDS)
    .map((sale) => ({
      asset: cards.get(sale.assetId)!.asset,
      at: sale.at,
      usd: Math.round(each(sale)),
      price: rounded(sale.total / sale.quantity, 4),
      currency: sale.currency,
    }));
}

function yearRows({ cards, sales, now }: CardMarketInput, sold: ReturnType<typeof resales>) {
  const profits = groupBy(sold, (row) => yearOf(row.at));
  return [...groupBy(sales, (sale) => yearOf(sale.at))].map(([year, rows]) => {
    const usd: VenueTotals = [0, 0, 0, 0];
    const count: VenueTotals = [0, 0, 0, 0];
    for (const sale of rows) {
      usd[venueSlot(sale.venue)]! += sale.usd;
      count[venueSlot(sale.venue)]! += 1;
    }
    const prices = rows.filter((sale) => sale.quantity >= MIN_QUANTITY_FOR_TYPICAL).map(each);
    prices.sort((a, b) => a - b);
    const at = (share: number) => rounded(prices[Math.min(prices.length - 1, Math.floor(prices.length * share))] ?? 0);
    const byCard = [...groupBy(rows, (sale) => cards.get(sale.assetId)!.asset).values()].map(usdOf);
    byCard.sort((a, b) => b - a);
    const top = byCard.slice(0, 10).reduce((sum, value) => sum + value, 0);
    return {
      year,
      partial: year === yearOf(now),
      usd: usd.map(Math.round) as VenueTotals,
      sales: count,
      buyers: buyersOf(rows),
      quartiles_usd: [at(0.25), at(0.5), at(0.75)] as [number, number, number],
      sales_over_1k: rows.filter((sale) => whole(sale) && each(sale) >= 1_000).length,
      resale_profit_pct: profitPct(profits.get(year)),
      top10_cards_pct: Math.round((100 * top) / usdOf(rows)),
    };
  });
}

function monthRows({ cards, sales }: CardMarketInput) {
  return [...groupBy(sales, (sale) => new Date(sale.at * 1000).toISOString().slice(0, 7))].map(([month, rows]) => {
    const priced = rows.filter((sale) => sale.quantity >= MIN_QUANTITY_FOR_TYPICAL);
    const top = priced.reduce<CardSale | null>((best, sale) => (best && each(best) >= each(sale) ? best : sale), null);
    return {
      month,
      sales: rows.length,
      usd: Math.round(usdOf(rows)),
      typical_usd: rounded(median(priced.map(each))),
      top_asset: top && cards.get(top.assetId)!.asset,
      top_usd: top ? Math.round(each(top)) : 0,
    };
  });
}

function quarterRows({ sales, bitcoin, now }: CardMarketInput, sold: ReturnType<typeof resales>) {
  const levels = priceIndex(
    sales.filter(whole).map((sale) => ({ assetId: sale.assetId, quarter: quarterOf(sale.at), usdEach: each(sale) })),
    BASE_QUARTER,
  );
  const days = groupBy(bitcoin, (row) => quarterOf(Date.parse(row.day) / 1000));
  const bitcoinIn = (quarter: number) => median((days.get(quarter) ?? []).map((row) => row.usd));
  const base = bitcoinIn(BASE_QUARTER);
  const profits = groupBy(sold, (row) => quarterOf(row.at));
  // The quarter in progress waits until it is complete: a few early sales would draw a false turn.
  return Array.from({ length: Math.max(0, quarterOf(now) - INDEX_FROM_QUARTER) }, (_, i) => {
    const quarter = INDEX_FROM_QUARTER + i;
    const level = levels.get(quarter);
    const btc = bitcoinIn(quarter);
    return {
      year: Math.floor(quarter / 4),
      quarter: (quarter % 4) + 1,
      price_index: level === undefined ? null : rounded(level),
      bitcoin_index: base > 0 && btc > 0 ? rounded((100 * btc) / base) : null,
      resale_profit_pct: profitPct(profits.get(quarter)),
      resales: profits.get(quarter)?.length ?? 0,
    };
  });
}

function collectionRows({ cards, sales, now }: CardMarketInput) {
  const totals = new Map<string, { usd: number; years: number[] }>();
  const years = yearOf(now) - COLLECTION_FROM_YEAR + 1;
  for (const sale of sales) {
    const year = yearOf(sale.at) - COLLECTION_FROM_YEAR;
    for (const tag of cards.get(sale.assetId)!.tags) {
      let total = totals.get(tag);
      if (!total) totals.set(tag, (total = { usd: 0, years: Array<number>(years).fill(0) }));
      total.usd += sale.usd;
      if (year >= 0) total.years[year]! += sale.usd;
    }
  }
  return [...totals]
    .sort(([, a], [, b]) => b.usd - a.usd)
    .slice(0, LISTED_COLLECTIONS)
    .map(([tag, total]) => ({ tag, usd: Math.round(total.usd), years_usd: total.years.map(Math.round) }));
}

function spreadRows({ cards, sales }: CardMarketInput, current: readonly CardSale[]): CardMarketReport["spread"] {
  const within = (tag: string, rows: readonly CardSale[]) =>
    rows.filter((sale) => whole(sale) && cards.get(sale.assetId)!.tags.includes(tag));
  const typical = (rows: readonly CardSale[]) => ({
    sales: rows.length,
    typical_usd: rounded(median(rows.map(each))),
  });
  const boom = sales.filter((sale) => yearOf(sale.at) === SPREAD_YEAR);
  return {
    from: `${SPREAD_YEAR}-01`,
    collections: EARLY_COLLECTIONS.map((tag) => {
      const then = within(tag, boom);
      const months = Array<number>(12).fill(0);
      for (const sale of then) months[new Date(sale.at * 1000).getUTCMonth()]! += sale.usd;
      return {
        tag,
        months_usd: months.map(Math.round),
        then: typical(then),
        recent: typical(within(tag, current)),
      };
    }),
  };
}

function editionRows({ cards, sales }: CardMarketInput) {
  const all = usdOf(sales);
  const copiesOf = (sale: CardSale) => cards.get(sale.assetId)!.copies ?? 0;
  return EDITION_BANDS.map(([from, to]) => {
    const rows = sales.filter((sale) => copiesOf(sale) >= from && copiesOf(sale) <= to);
    const prices = rows.filter((sale) => whole(sale) && yearOf(sale.at) >= 2021).map(each);
    return {
      from,
      to,
      usd_pct: Number(((100 * usdOf(rows)) / all).toFixed(1)),
      sales: rows.length,
      typical_usd: rounded(median(prices)),
    };
  });
}

/** One of each card that sold in both years, at its typical price in each, so a year of cheap sales is not a fall. */
function sameCards(
  cards: CardMarketInput["cards"],
  then: readonly CardSale[],
  now: readonly CardSale[],
  tags: readonly string[],
): CardMarketReport["last_year"]["same_cards"] {
  const before = groupBy(then.filter(whole), (sale) => sale.assetId);
  const after = groupBy(now.filter(whole), (sale) => sale.assetId);
  const both = [...after.keys()].filter((id) => before.has(id));
  const cost = (sold: ReadonlyMap<number, CardSale[]>, ids: readonly number[]) =>
    Math.round(ids.reduce((sum, id) => sum + median(sold.get(id)!.map(each)), 0));
  return tags.flatMap((tag) => {
    const ids = both.filter((id) => cards.get(id)!.tags.includes(tag));
    if (ids.length < MIN_SAME_CARDS) return [];
    return [{ tag, cards: ids.length, then_usd: cost(before, ids), now_usd: cost(after, ids) }];
  });
}

/** Each card that sold in both years against itself, so neither a dear card nor a year of cheap sales decides it. */
function cardChanges(
  cards: CardMarketInput["cards"],
  then: readonly CardSale[],
  now: readonly CardSale[],
  tags: readonly string[],
): CardMarketReport["last_year"]["card_changes"] {
  const before = groupBy(then.filter(whole), (sale) => sale.assetId);
  const moves = [...groupBy(now.filter(whole), (sale) => sale.assetId)].flatMap(([assetId, after]) => {
    const earlier = before.get(assetId);
    if (!earlier) return [];
    return [{ tags: cards.get(assetId)!.tags, left: median(after.map(each)) / median(earlier.map(each)) }];
  });
  const change = (rows: typeof moves) => Math.round(100 * (median(rows.map((row) => row.left)) - 1));
  return {
    cards: moves.length,
    up: moves.filter((row) => row.left > 1).length,
    change_pct: moves.length ? change(moves) : 0,
    collections: tags.flatMap((tag) => {
      const rows = moves.filter((row) => row.tags.includes(tag));
      return rows.length < MIN_SAME_CARDS ? [] : [{ tag, cards: rows.length, change_pct: change(rows) }];
    }),
  };
}

/** Cards with a real market in 2021 that still sell, for a tenth of the price or less. Dearest in 2021 first. */
export function fallenCards(sales: readonly CardSale[], now: number) {
  const inYear = (year: number) =>
    groupBy(
      sales.filter((sale) => whole(sale) && yearOf(sale.at) === year),
      (sale) => sale.assetId,
    );
  const before = inYear(SPREAD_YEAR);
  return [...inYear(yearOf(now) - 1)]
    .flatMap(([assetId, after]) => {
      const then = before.get(assetId) ?? [];
      const thenUsd = median(then.map(each));
      const nowUsd = median(after.map(each));
      const traded = then.length >= FALLEN.thenSales && after.length >= FALLEN.nowSales;
      if (!traded || buyersOf(after) < FALLEN.nowBuyers) return [];
      if (thenUsd < FALLEN.thenUsd || nowUsd > thenUsd * FALLEN.priceLeft) return [];
      return [{ assetId, sales: after.length, then_usd: rounded(thenUsd), now_usd: rounded(nowUsd) }];
    })
    .sort((a, b) => b.then_usd - a.then_usd);
}

function stillTrading({ cards, sales, holders, now }: CardMarketInput): CardMarketReport["last_year"]["still_trading"] {
  return fallenCards(sales, now)
    .flatMap(({ assetId, ...row }) => {
      const held = holders.get(assetId);
      if (!held || held.wallets < FALLEN.wallets || held.largest > FALLEN.largest) return [];
      return [{ asset: cards.get(assetId)!.asset, wallets: held.wallets, ...row }];
    })
    .slice(0, LISTED_CARDS);
}

export function cardMarketReport(input: CardMarketInput): CardMarketReport {
  const { cards, rarePepes, sales, stamps, now } = input;
  const current = sales.filter((sale) => sale.at > now - YEAR);
  const previous = sales.filter((sale) => sale.at > now - 2 * YEAR && sale.at <= now - YEAR);
  const sold = resales(sales);
  const lastYear = yearOf(now) - 1;
  const inYear = (year: number) => sales.filter((sale) => yearOf(sale.at) === year);
  const collections = collectionRows(input);
  const ids = new Map([...cards].map(([id, card]) => [card.asset, id]));
  const recentMonth = new Date((now - YEAR) * 1000).toISOString().slice(0, 7);
  return {
    generated_at: now,
    totals: {
      sales: sales.length,
      usd: Math.round(usdOf(sales)),
      cards: new Set(sales.map((sale) => sale.assetId)).size,
      buyers: buyersOf(sales),
    },
    recent: { current: period(current), previous: period(previous), cards: recentCards(cards, current, previous) },
    last_year: {
      year: lastYear,
      cards: recentCards(cards, inYear(lastYear), inYear(lastYear - 1)),
      same_cards: sameCards(
        cards,
        inYear(SPREAD_YEAR),
        inYear(lastYear),
        collections.map(({ tag }) => tag),
      ),
      card_changes: cardChanges(
        cards,
        inYear(SPREAD_YEAR),
        inYear(lastYear),
        collections.map(({ tag }) => tag),
      ),
      still_trading: stillTrading(input),
    },
    years: yearRows(input, sold),
    months: monthRows(input),
    quarters: quarterRows(input, sold),
    collection_from_year: COLLECTION_FROM_YEAR,
    collections,
    spread: spreadRows(input, current),
    editions: editionRows(input),
    rare_pepe_editions: RARE_PEPE_BANDS.map(([from, to]) => ({
      from,
      to,
      cards: rarePepes.filter(({ made }) => made !== null && made >= from && made <= (to ?? Infinity)).length,
    })),
    card_sales: Object.fromEntries(
      LONG_LIVED.map((asset) => [
        asset,
        sales
          .filter((sale) => sale.assetId === ids.get(asset) && whole(sale))
          .map((sale): [number, number] => [sale.at, Math.round(each(sale))]),
      ]),
    ),
    top_sales: { all_time: topSales(cards, sales), recent: topSales(cards, current) },
    stamps: {
      art: stamps.art,
      makers: stamps.makers,
      sales: stamps.months.reduce((sum, row) => sum + row.sales, 0),
      usd: stamps.months.reduce((sum, row) => sum + row.usd, 0),
      recent_sales: stamps.months.filter((row) => row.month > recentMonth).reduce((sum, row) => sum + row.sales, 0),
      months: [...stamps.months],
    },
  };
}

/** Sales on the same spot, to the width of a pixel, are one dot. */
const PLOT_DAY_STEP = 3;

export function cardMarketSalesPlot({ cards, sales, now }: CardMarketInput): CardMarketSalesPlot {
  const start = Date.UTC(FIRST_YEAR, 0, 1) / 1000;
  const spots = new Set<number>();
  for (const sale of sales) {
    if (sale.quantity < MIN_QUANTITY_FOR_TYPICAL || each(sale) < 0.1) continue;
    const day = Math.floor((sale.at - start) / DAY / PLOT_DAY_STEP) * PLOT_DAY_STEP;
    const step = Math.min(255, Math.round(((Math.log10(each(sale)) + 1) / 7) * 250));
    const tags = cards.get(sale.assetId)!.tags;
    const found = PLOTTED_COLLECTIONS.findIndex((tag) => tags.includes(tag));
    const collection = found < 0 ? PLOTTED_COLLECTIONS.length : found;
    spots.add(day * 65_536 + step * 256 + venueSlot(sale.venue) + collection * 4);
  }
  const bytes = new Uint8Array(spots.size * 4);
  [...spots]
    .sort((a, b) => a - b)
    .forEach((spot, i) => {
      const day = Math.floor(spot / 65_536);
      bytes.set([day & 255, day >> 8, (spot >> 8) & 255, spot & 255], i * 4);
    });
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8_192) binary += String.fromCharCode(...bytes.subarray(i, i + 8_192));
  return {
    start: `${FIRST_YEAR}-01-01`,
    days: Math.ceil((now - start) / DAY),
    collections: PLOTTED_COLLECTIONS,
    points: btoa(binary),
  };
}
