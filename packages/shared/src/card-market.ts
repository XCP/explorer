/** The collectible card market across every venue: GET /v2/card-market and /v2/card-market/sales. */

/** Venue positions used by every four-number tuple below. */
export const CARD_MARKET_VENUES = ["dex", "dispenser", "emblem", "other"] as const;
export type VenueTotals = [dex: number, dispenser: number, emblem: number, other: number];

export interface CardMarketPeriod {
  usd: number;
  sales: number;
  buyers: number;
  /** Median price of one card. */
  typical_usd: number;
}

export interface CardMarketYear {
  year: number;
  /** The year still in progress. */
  partial: boolean;
  usd: VenueTotals;
  sales: VenueTotals;
  buyers: number;
  /** 25th, 50th and 75th percentile price of one card. */
  quartiles_usd: [number, number, number];
  sales_over_1k: number;
  /** Resales of the same card by the same wallet, held over a day, that made more than they cost. */
  resale_profit_pct: number | null;
  top10_cards_pct: number;
}

export interface CardMarketMonth {
  month: string;
  sales: number;
  usd: number;
  typical_usd: number;
  top_asset: string | null;
  top_usd: number;
}

export interface CardMarketQuarter {
  year: number;
  quarter: number;
  /** Repeat-sales price index, fourth quarter of 2021 = 100. Null where too few cards resold. */
  price_index: number | null;
  /** Bitcoin on the same base. */
  bitcoin_index: number | null;
  resale_profit_pct: number | null;
  resales: number;
}

export interface CardMarketCollection {
  tag: string;
  usd: number;
  /** Dollars per year, aligned with the years from CardMarketReport.collection_from_year. */
  years_usd: number[];
}

export interface CardMarketCard {
  asset: string;
  /** Copies left: made, less any sent to a burn address. */
  copies: number | null;
  made: number | null;
  sales: number;
  usd: number;
  typical_usd: number;
  last_usd: number;
  last_at: number;
  /** Typical price over the span before. Null without a sale then. */
  before_usd: number | null;
  /** Typical price against the span before. Null with too few sales to say. */
  change_pct: number | null;
}

export interface CardMarketSale {
  asset: string;
  at: number;
  usd: number;
  price: number;
  currency: string;
}

export interface CardMarketReport {
  generated_at: number;
  totals: { sales: number; usd: number; cards: number; buyers: number };
  /** The twelve months to generated_at, and the twelve before. */
  recent: { current: CardMarketPeriod; previous: CardMarketPeriod; cards: CardMarketCard[] };
  /** The last full calendar year: its biggest cards, and the same cards priced in 2021 and then. */
  last_year: {
    year: number;
    cards: CardMarketCard[];
    /** One of each card that sold in both years, by collection, where there are enough to compare. */
    same_cards: { tag: string; cards: number; then_usd: number; now_usd: number }[];
    /** How the typical price of a card moved since 2021, for the cards that sold in both years. */
    card_changes: {
      cards: number;
      up: number;
      change_pct: number;
      collections: { tag: string; cards: number; change_pct: number }[];
    };
    /** Cards that sold well in 2021, are spread over many wallets, cost a fraction now and still sell. Dearest in 2021 first. */
    still_trading: { asset: string; wallets: number; sales: number; then_usd: number; now_usd: number }[];
  };
  years: CardMarketYear[];
  months: CardMarketMonth[];
  quarters: CardMarketQuarter[];
  collection_from_year: number;
  collections: CardMarketCollection[];
  /** How spending reached the early collections in 2021, a month at a time, and where each stands now. */
  spread: {
    from: string;
    collections: {
      tag: string;
      months_usd: number[];
      then: { sales: number; typical_usd: number };
      recent: { sales: number; typical_usd: number };
    }[];
  };
  /** Share of dollars, sales and typical price since 2021 by how many copies a card has. */
  editions: { from: number; to: number; usd_pct: number; sales: number; typical_usd: number }[];
  rare_pepe_editions: { from: number; to: number | null; cards: number }[];
  /** Every sale of a few long-lived cards, oldest first: [unix time, dollars each]. */
  card_sales: Record<string, [number, number][]>;
  top_sales: { all_time: CardMarketSale[]; recent: CardMarketSale[] };
  stamps: {
    art: number;
    makers: number;
    sales: number;
    usd: number;
    recent_sales: number;
    months: { month: string; sales: number; usd: number; buyers: number }[];
  };
}

/** Each sale as four bytes, base64: day since start (16-bit little-endian), price step, and
 * venue + 4 × collection. Price step is log10(usd) from -1 to 6 over 0 to 250. */
export interface CardMarketSalesPlot {
  start: string;
  days: number;
  collections: string[];
  points: string;
}
