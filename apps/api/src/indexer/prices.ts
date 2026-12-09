/**
 * Daily USD price feed + trade USD backfill. Fills `trades.usd_value` so the unified sales stream is comparable
 * in dollars across venues (XCP/BTC/ETH), on top of the USDC rows already priced at ingest.
 *
 *   BTC/USD, ETH/USD  ← Coinbase Exchange daily candles (no key; resumable backfill to 2015/2016)
 *   XCP/USD           ← observed CMC aggregate when available; otherwise XCP/BTC × BTC/USD
 *
 * `prices(day, currency, usd)` is the calendar; `applyTradeUsd` maps each trade's day+currency onto it.
 */
import type { Env } from "#api/env";
import { fetchCoinbaseCandles, fetchCoinbaseSpot } from "#api/integrations/coinbase";
import { fetchDexTradeHistory, fetchDexTradeMarket, type DexTradeObservation } from "#api/integrations/dex-trade";
import { fetchCmcXcpLatest } from "#api/integrations/coinmarketcap";
import { fetchZaifTrades, zaifDailyVwm } from "#api/integrations/zaif";
import { getCoreStateInt, setCoreState } from "#api/indexer/core-state";

// Coinbase product + first-listed day (unix sec) per currency.
const COINS: Record<string, { product: string; start: number }> = {
  BTC: { product: "BTC-USD", start: 1437350400 }, // 2015-07-20
  ETH: { product: "ETH-USD", start: 1463529600 }, // 2016-05-18
};
const DAY = 86400;
const WIN = 300 * DAY; // Coinbase caps candles at 300/request
const WINDOWS_PER_CALL = 8; // ~2400 days per currency per admin call → backfills in ~2 passes

const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

export const APPLY_SPOT_TRADE_USD_SQL = `UPDATE trades SET usd_value=total*(
  SELECT price.usd FROM prices price
  WHERE price.currency=trades.currency AND price.day=date(trades.block_time,'unixepoch'))
WHERE currency IN ('BTC','XCP') AND block_time>=?1 AND block_time<?2
  AND usd_value IS NOT total*(SELECT price.usd FROM prices price
    WHERE price.currency=trades.currency AND price.day=date(trades.block_time,'unixepoch'))`;

type PriceWrite = {
  day: string;
  currency: string;
  usd: number;
  source: string;
  observedDay: string;
  fidelity: number;
  priceKind: "direct" | "derived";
  derivationDepth: number;
  selectionReason: string;
};

/**
 * usd-payment-v1 preserves the established fidelity tiers and makes ties deterministic. A daily Coinbase close
 * outranks its intraday spot fallback; a broad observed aggregate outranks a single latest-execution ticker; direct
 * observations outrank derived cross-rates. Diagnostic disagreement never selects a winner in this policy.
 */
export const PRICE_SELECTION_POLICY = "usd-payment-v1";

/**
 * Which offer wins when several sources price the same day at equal fidelity. Higher takes it.
 *
 * `market_vwm` — the volume-weighted median over every Counterparty execution that day, DEX order
 * matches and dispenser fills pooled together — sits ABOVE the reported and single-print sources
 * because it is the only one anchored in transactions anybody can verify in a block. IOSCO's data
 * sufficiency principle asks exactly that: a benchmark should be "anchored by observable
 * transactions". It ranked 6 until 2026-08-25, beneath every reported figure, which is how a
 * one-execution Dex-Trade spot came to price XCP at $1.83 on a day the chain cleared 25 dispenser
 * fills at $2.85.
 *
 * It only reaches this rank when it clears the liquidity floor (see MARKET_EDGE_MIN_VOLUME_XCP /
 * MARKET_EDGE_MIN_PARTITIONS); a thin day demotes itself to `market_vwm_thin` at the bottom, so a
 * handful of dust trades can never take the day from a real quote. That floor is what makes the
 * promotion safe rather than reckless.
 *
 * `coinbase`/`coinbase_spot` stay above it and are BTC-only, so BTC/USD — the cross-rate this very
 * edge is converted through — is untouched by the change.
 */
const sourceRank = (source: string) => `CASE ${source}
  WHEN 'coinbase' THEN 50
  WHEN 'coinbase_spot' THEN 40
  WHEN 'market_vwm' THEN 35
  WHEN 'coinmarketcap_aggregate' THEN 30
  WHEN 'zaif_vwm' THEN 25
  WHEN 'dextrade_xcpbtc_spot' THEN 20
  WHEN 'burn_vwm' THEN 10
  WHEN 'dex_vwm' THEN 5
  WHEN 'market_vwm_thin' THEN 4
  ELSE 0 END`;

const selectionPredicate = (current = "prices", candidate = "excluded") => `(
  ${candidate}.fidelity>${current}.fidelity OR (
    ${candidate}.fidelity=${current}.fidelity AND (
      ${sourceRank(`${candidate}.source`)}>${sourceRank(`${current}.source`)} OR
      (${candidate}.source=${current}.source)
    )
  )
)`;

export const PRICE_SELECTION_PREDICATE = selectionPredicate();

/** Import Dex-Trade's daily XCP/BTC candle history (their chart endpoint reaches back to 2024-06-30)
 *  as venue=cex observations with executed volume — the corroboration series the single-day spot
 *  captures never accumulated. Candle prices are satoshis (÷1e8 → BTC/XCP); volume is base-asset
 *  satoshi units (÷1e8 → XCP). Observations only: the daily calendar's selection policy is untouched. */
export async function importDexTradeHistory(env: Env): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1_000);
  const out: Record<string, unknown> = {};
  for (const pair of ["XCPBTC", "PEPECASHBTC"] as const) {
    const base = pair.slice(0, -3); // XCP | PEPECASH — the candle pair minus its BTC quote
    try {
      const candles = await fetchDexTradeHistory(pair, now);
      let written = 0;
      for (let i = 0; i < candles.length; i += 50) {
        const batch = candles.slice(i, i + 50).map((candle) =>
          env.CORE_DB.prepare(
            `INSERT INTO market_price_observations(
               day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method)
             VALUES(date(?1,'unixepoch'),?4,'BTC','dex-trade','cex',?2,?3,0,?1,?1,'daily_close')
             ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET
               price=excluded.price,volume_base=excluded.volume_base,method=excluded.method,
               first_time=excluded.first_time,last_time=excluded.last_time`,
          ).bind(candle.time, candle.close / 1e8, candle.volume / 1e8, base),
        );
        const results = await env.CORE_DB.batch(batch);
        written += results.length;
      }
      out[base] = { candles: candles.length, written, from: candles[0]?.time, to: candles[candles.length - 1]?.time };
    } catch (error) {
      out[base] = { err: error instanceof Error ? error.message : String(error) };
    }
  }
  return out;
}

/** Keep the two strongest XCP sources flowing forward: CMC's aggregate (one free-tier credit per
 *  poll — the calendar's dominant source stopped accruing when the one-shot imports ended) and
 *  Zaif's live XCP/JPY tape (best-measured source in the audit; the monthly CSV import stays
 *  authoritative and overwrites live rows via its distinct method label). CMC lands in BOTH the
 *  observation store and the daily calendar at its established rank; Zaif stays observation-only
 *  until a selection-policy change is decided on its own merits. */
export async function crawlMarketQuotes(env: Env): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if (env.CMC_API_KEY) {
    try {
      const quote = await fetchCmcXcpLatest(env.CMC_API_KEY);
      const day = quote.lastUpdated.slice(0, 10);
      await env.CORE_DB.prepare(
        `INSERT INTO market_price_observations(
           day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method)
         VALUES(?1,'XCP','USD','coinmarketcap','aggregate',?2,?3,0,?4,?4,'latest_quote')
         ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET
           price=excluded.price,volume_base=excluded.volume_base,
           first_time=COALESCE(market_price_observations.first_time,excluded.first_time),
           last_time=excluded.last_time,method=excluded.method`,
      )
        .bind(
          day,
          quote.priceUsd,
          // volume_base is base-asset units everywhere else in this table (XCP), and CMC reports
          // volume_24h in DOLLARS. Dividing by the price from the SAME quote converts it exactly.
          // It used to bind a literal 0 here despite the parser already returning the figure, which
          // silently gave the aggregate no weight in anything that reasons about volume.
          quote.volume24hUsd / quote.priceUsd,
          Math.floor(Date.parse(quote.lastUpdated) / 1000),
        )
        .run();
      await upsertPrices(env.CORE_DB, [
        {
          day,
          currency: "XCP",
          usd: quote.priceUsd,
          source: "coinmarketcap_aggregate",
          observedDay: day,
          fidelity: 2,
          priceKind: "direct",
          derivationDepth: 0,
          selectionReason: "direct_aggregate_usd",
        },
      ]);
      out.cmc = { day, usd: quote.priceUsd };
    } catch (error) {
      out.cmc = { err: error instanceof Error ? error.message : String(error) };
    }
  } else {
    out.cmc = { skipped: "CMC_API_KEY not configured" };
  }
  try {
    const days = zaifDailyVwm(await fetchZaifTrades("xcp_jpy"));
    let written = 0;
    for (const dayRow of days) {
      const result = await env.CORE_DB.prepare(
        `INSERT INTO market_price_observations(
           day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method)
         VALUES(?1,'XCP','JPY','zaif','cex',?2,?3,?4,?5,?6,'live_poll_vwm')
         ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET
           price=excluded.price,volume_base=excluded.volume_base,trades=excluded.trades,
           first_time=excluded.first_time,last_time=excluded.last_time
         WHERE market_price_observations.method='live_poll_vwm'`,
      )
        .bind(dayRow.day, dayRow.price, dayRow.volume, dayRow.trades, dayRow.firstTime, dayRow.lastTime)
        .run();
      written += result.meta.rows_written ?? 0;
    }
    out.zaif = { days: days.length, written };
  } catch (error) {
    out.zaif = { err: error instanceof Error ? error.message : String(error) };
  }
  return out;
}

/**
 * Rebuild only one UTC day's on-chain XCP/BTC observations.
 *
 * The canonical mirror is already caught up when this runs. The block-time lookup rides
 * idx_blocks_time, then every source query is fenced to that small block range and forced onto its
 * block/asset index. This makes confirmed fills visible on the next block without repeating the
 * full-history price crawl (which deliberately remains gated at 144 blocks).
 */
export async function refreshDayMarketObservations(env: Env, day: string): Promise<Record<string, number>> {
  const startTime = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1_000);
  if (!Number.isFinite(startTime)) return { invalid_day: 1 };
  const range = await env.CORE_DB.prepare(
    `SELECT MIN(block_index) from_block,MAX(block_index)+1 to_block
     FROM blocks INDEXED BY idx_blocks_time WHERE block_time>=?1 AND block_time<?2`,
  )
    .bind(startTime, startTime + DAY)
    .first<{ from_block: number | null; to_block: number | null }>();
  if (range?.from_block == null || range.to_block == null) return { empty_day: 1 };

  const [dex, dispense, market] = await env.CORE_DB.batch([
    env.CORE_DB.prepare(BUILD_COUNTERPARTY_PRICE_OBSERVATIONS_DAY_SQL).bind(day, range.from_block, range.to_block),
    env.CORE_DB.prepare(BUILD_DISPENSE_PRICE_OBSERVATIONS_DAY_SQL).bind(day, range.from_block, range.to_block),
    env.CORE_DB.prepare(BUILD_MARKET_PRICE_OBSERVATIONS_DAY_SQL).bind(day, range.from_block, range.to_block),
  ]);
  return {
    dex_rows: dex.meta.rows_written ?? 0,
    dispense_rows: dispense.meta.rows_written ?? 0,
    market_rows: market.meta.rows_written ?? 0,
  };
}

/**
 * Re-derive ONE day's chain-priced XCP/USD, at the cadence the exchange spot is written.
 *
 * The chain-derived build lived only inside crawlPrices, gated at 144 blocks, while the Dex-Trade
 * spot beside it is gated at 1. So a single exchange execution took every new UTC day within
 * minutes of midnight and held it — with nothing on the chain's side written to outrank it — until
 * the daily job happened to fire, hours later. The published XCP price stepped from ~$1.82 to
 * ~$2.87 and back once a day, and `change_pct` reported that step as a market move: -24.9% on a
 * day the chain had not moved 2%. Neither the rank order nor the liquidity floor was at fault;
 * the better source was simply recomputed 144 times less often than the one it outranks.
 *
 * Scoped to a single day, this reads today's BTC row and seeks at most DERIVED_FRESH_DAYS rows of
 * market_price_observations through idx_market_price_pair_day, and writes at most one row. That is
 * what makes it safe on a per-block schedule: the expensive part of crawlPrices is the full-history
 * observation rebuild over dispenses and order_matches, and this deliberately does not do it.
 * Today's fills are refreshed immediately beforehand by refreshDayMarketObservations; the expensive
 * full-history reconciliation still stays on its daily cadence. `observed_day` and `age_days` state
 * how old the selected edge is.
 *
 * The thin build runs too, in the same order the daily job runs them, so a day with no qualified
 * edge inside the window still carries a chain price at fidelity 1 rather than none. It cannot
 * displace a real quote; it only fills what nothing better covers.
 */
export async function refreshDayXcpUsd(env: Env, day: string): Promise<Record<string, number>> {
  const full = await env.CORE_DB.prepare(BUILD_XCP_USD_DAY_SQL).bind(day).run();
  const thin = await env.CORE_DB.prepare(BUILD_THIN_XCP_USD_DAY_SQL).bind(day).run();
  return {
    market_vwm_rows: full.meta.rows_written ?? 0,
    thin_rows: thin.meta.rows_written ?? 0,
  };
}

/** Persist a directly observed BTC/USD ticker and a recent XCP/BTC exchange ticker, with explicit lower
 * fidelity than the completed daily calendar but higher fidelity than a carried on-chain edge. This prices
 * today's new sales immediately; it never rewrites a historical day with today's quote. */
export async function crawlSpotPrices(env: Env): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1_000);
  try {
    // BTC/USD is the independent base quote needed by every same-day BTC trade. Do not couple its
    // persistence to a thinner XCP/BTC venue: a Dex-Trade outage previously discarded a successful
    // Coinbase quote and left all of today's BTC dispenses without USD values.
    const btcUsd = await fetchCoinbaseSpot("BTC-USD");
    const day = isoDay(now);
    const rows: PriceWrite[] = [
      {
        day,
        currency: "BTC",
        usd: btcUsd,
        source: "coinbase_spot",
        observedDay: day,
        fidelity: 2,
        priceKind: "direct",
        derivationDepth: 0,
        selectionReason: "same_day_spot_fallback",
      },
    ];
    let xcp: DexTradeObservation | null = null;
    let xcpError: string | null = null;
    try {
      xcp = await fetchDexTradeMarket("XCPBTC");
      await upsertDexTradeObservation(env.CORE_DB, xcp);
      // Held to the same evidence bar as the on-chain edge. Until now this
      // wrote tier 2 on ANY successful fetch — a single execution of any size —
      // while the chain's own median had to clear ten fills and a hundred XCP to
      // reach the same tier. The floor was measured against thin ON-CHAIN days
      // and never asked of an exchange, though a one-print ticker has precisely
      // the same failure mode: one trade at whatever price someone took.
      //
      // Only the volume half can apply; a latest-execution ticker is one trade
      // by construction, and that is itself the point. Failing the bar demotes
      // rather than deletes, exactly as a thin on-chain day falls to the thin
      // tier — no day loses its price, it just stops outranking better evidence.
      const spotQualified = xcp.latestVolume >= SPOT_MIN_VOLUME_XCP;
      rows.push({
        day,
        currency: "XCP",
        usd: xcp.price * btcUsd,
        source: "dextrade_xcpbtc_spot",
        observedDay: day,
        fidelity: spotQualified ? 2 : 1,
        priceKind: "derived",
        derivationDepth: 1,
        selectionReason: spotQualified ? "same_day_spot_fallback" : "same_day_spot_below_liquidity_floor",
      });
    } catch (error) {
      xcpError = error instanceof Error ? error.message : String(error);
    }
    let pepecash: DexTradeObservation | null = null;
    try {
      pepecash = await fetchDexTradeMarket("PEPECASHBTC");
      await upsertDexTradeObservation(env.CORE_DB, pepecash);
    } catch {
      // PEPECASH is thin; lack of a fresh execution must not block BTC/XCP maintenance.
    }
    await upsertPrices(env.CORE_DB, rows);
    const chainObservations = await refreshDayMarketObservations(env, day);
    const chainDay = await refreshDayXcpUsd(env, day);
    const dayStart = now - (now % DAY);
    const applied = await env.CORE_DB.prepare(APPLY_SPOT_TRADE_USD_SQL)
      .bind(dayStart, dayStart + DAY)
      .run();
    return {
      day,
      BTC: btcUsd,
      XCP: xcp ? xcp.price * btcUsd : null,
      xcp_error: xcpError,
      dextrade_observations: [xcp?.pair, pepecash?.pair].filter(Boolean),
      chain_observations: chainObservations,
      chain_day: chainDay,
      priced_rows: applied.meta.rows_written ?? 0,
    };
  } catch (error) {
    return { err: error instanceof Error ? error.message : String(error) };
  }
}

async function upsertDexTradeObservation(db: D1Database, observation: DexTradeObservation): Promise<void> {
  const baseCurrency = observation.pair.slice(0, -3);
  await db
    .prepare(
      `INSERT INTO market_price_observations(
    day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET
    price=excluded.price,volume_base=excluded.volume_base,trades=excluded.trades,
    first_time=excluded.first_time,last_time=excluded.last_time,method=excluded.method
  WHERE excluded.last_time>COALESCE(market_price_observations.last_time,0)`,
    )
    .bind(
      isoDay(observation.latestTime),
      baseCurrency,
      "BTC",
      "dex-trade",
      "cex",
      observation.latestPrice,
      observation.latestVolume,
      1,
      observation.latestTime,
      observation.latestTime,
      "latest_observed_execution",
    )
    .run();
}

const DERIVED_FRESH_DAYS = 7;

/**
 * Liquidity floor for the market edge to price a day at full rank. Days below it still price via the
 * THIN tier, which ranks beneath every other source and so only fills days nothing better covers.
 *
 * ORIGINALLY calibrated against the CMC aggregate (2026-07-20), which was CIRCULAR: it tuned the
 * on-chain price to agree with CMC, and CMC is the source we later concluded is wrong for XCP.
 * RE-DERIVED 2026-08-25 against DEX-versus-dispenser agreement instead, with no exchange in the
 * measurement. RE-DERIVED AGAIN 2026-08-26, which is this shape: the trade COUNT is gone, and what
 * remains is volume and time-spread.
 *
 * The 2026-08-26 sweep, on the 290 days both venues traded (2020-02-06..2026-06-28; the prior note's
 * 295 days and its n=147 at >=15 trades reproduce here as 290 and n=144, so the construction matches):
 *
 *   floor                    p95 |ln(dex/disp)|     >1.0    max    published p95   coverage of 2026
 *   no floor at all          0.788 [0.470, 1.099]      8   21.74       0.558              100%
 *   t>=10 v>=1  p>=4 (old)   0.433 [0.402, 0.765]      2    4.62       0.196               46%
 *   v>=50       p>=5 (this)  0.433 [0.400, 0.597]      1    1.10       0.196               75%
 *
 * Two things that sweep settled, neither visible to the previous note because it looked at the
 * MEDIAN. On the median a floor is not distinguishable from no floor at all — 0.131 unfiltered
 * against 0.112, intervals overlapping. That is not evidence the floor is useless; it is evidence
 * the median is the wrong statistic for it. A floor exists to stop a rare bad day, and rare bad days
 * live in the tail: unfiltered, the p95 is 0.788 and eight days disagree by more than e^1. Any floor
 * cuts that to one or two. So the floor earns its place, and it earns it in the tail.
 *
 * Second, the trade count was the leg buying none of that. Swapping `t>=10 v>=1` for `v>=50` and one
 * more bucket leaves the p95 identical on both validators, drops the worst case from 4.62 to 1.10,
 * and takes effective coverage of 2026 — the share of days some qualified edge falls within
 * DERIVED_FRESH_DAYS of, which is what actually decides whether an exchange takes the day — from 46%
 * to 75%. It costs 2 validator days and gains 38.
 *
 * The count had to go because it measures the wrong thing. It cannot see volume or time, so it reads
 * one buyer sweeping 400 XCP in four dispenses as thinner evidence than forty dust fills, when the
 * opposite is true. Days like 2026-08-06 (8 fills, 500 XCP) and 2026-08-09 (4 fills, 396 XCP) were
 * rejected on a count of transactions while carrying more money than most days that passed.
 *
 * The single worst day in the whole validator shows the same defect from the other side. 2020-08-28
 * has 11 fills across 4 buckets, so it cleared `t>=10 p>=4` on the nose — and the DEX and the
 * dispensers were 101x apart on it, one lone dispense at 100x the book. The count admitted it; a
 * fifth bucket rejects it. (That day's published price survived anyway, because the middle-bucket
 * median excluded the outlier. A floor is judged on the evidence it admits, not only on what leaked
 * through.) Note the earlier entry recorded this day as demoted with "11 in three" — three is the
 * DEX venue's own bucket count, and the floor is applied to the POOLED market row, which has four.
 *
 * MIN_PARTITIONS is the piece that has survived every re-derivation, and it does two jobs. It is the
 * only input that can see WHEN trading happened, so it is the whole defence against a burst. It is
 * also what keeps a dust fill out of the day's price: that price is the AVG of the middle one or two
 * BUCKET medians, unweighted, so an hour holding a single 1e-8 XCP fill counts as much as an hour
 * holding 500 XCP. At two buckets that lone fill is half the answer — 2020-09-14 prices at 5e13 sats
 * by exactly that mechanism. At five it cannot reach the middle. Anyone lowering this should
 * volume-weight that top-level median first.
 *
 * MIN_VOLUME_XCP at 50 is a floor on money at stake, and the sweep is flat across 25/50/100/200 on
 * both validators — 50 is chosen for costing the least coverage at that flatness, NOT because the
 * data singles it out. The same caution as before applies, and harder: these thresholds cannot be
 * told apart on this evidence, and the validator is now historical. The XCP/BTC DEX book has cleared
 * 2 matches in the last 90 days, so there is no second on-chain venue left to re-derive against.
 */
const MARKET_EDGE_MIN_VOLUME_XCP = 50;
const MARKET_EDGE_MIN_PARTITIONS = 5;

/**
 * The exchange spot's own volume bar, deliberately NOT the on-chain constant it used to share.
 *
 * Both are "XCP behind the quote", but they count incomparable things: the on-chain floor measures a
 * whole day's aggregate across many fills, and a latest-execution ticker is one trade by
 * construction. Now that the on-chain leg is 50, sharing it would silently demand a single Dex-Trade
 * print of 50 XCP and retune the spot tier as a side effect of a sweep that never measured it. The
 * bar stays where it was measured; failing it demotes rather than deletes, exactly as before.
 */
const SPOT_MIN_VOLUME_XCP = 1;

const observationDay = (alias: string, scoped: boolean) => (scoped ? "?1" : `date(${alias}.block_time,'unixepoch')`);

const observationScope = (alias: string, scoped: boolean) =>
  scoped
    ? ` AND ${alias}.block_index>=?2 AND ${alias}.block_index<?3
      AND date(${alias}.block_time,'unixepoch')=?1`
    : "";

const buildCounterpartyPriceObservationsSql = (scoped: boolean) => `INSERT INTO market_price_observations(
  day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method)
  WITH observations AS (
    SELECT ${observationDay("match", scoped)} day,
      CASE WHEN forward_asset.asset='XCP'
        THEN CAST(match.backward_quantity AS REAL)/CAST(match.forward_quantity AS REAL)
        ELSE CAST(match.forward_quantity AS REAL)/CAST(match.backward_quantity AS REAL) END price,
      CASE WHEN forward_asset.asset='XCP' THEN CAST(match.forward_quantity AS INTEGER)
        ELSE CAST(match.backward_quantity AS INTEGER) END volume_xcp,
      match.block_time observation_time
    FROM order_matches match${scoped ? " INDEXED BY idx_order_matches_block" : ""}
    JOIN asset_dictionary forward_asset ON forward_asset.asset_id=match.forward_asset_id
    JOIN asset_dictionary backward_asset ON backward_asset.asset_id=match.backward_asset_id
    WHERE match.status='completed' AND CAST(match.forward_quantity AS INTEGER)>0
      AND CAST(match.backward_quantity AS INTEGER)>0
      AND ((forward_asset.asset='XCP' AND backward_asset.asset='BTC')
        OR (forward_asset.asset='BTC' AND backward_asset.asset='XCP'))${observationScope("match", scoped)}
  ), ranked AS (
    SELECT day,price,volume_xcp,observation_time,
      SUM(volume_xcp) OVER(PARTITION BY day ORDER BY price ROWS UNBOUNDED PRECEDING) cumulative_volume,
      SUM(volume_xcp) OVER(PARTITION BY day) total_volume,
      COUNT(*) OVER(PARTITION BY day) trades,
      MIN(observation_time) OVER(PARTITION BY day) first_time,
      MAX(observation_time) OVER(PARTITION BY day) last_time
    FROM observations
  )
  SELECT day,'XCP','BTC','counterparty','dex',MIN(price),MAX(total_volume)/1e8,MAX(trades),
    MIN(first_time),MAX(last_time),'volume_weighted_median'
  FROM ranked WHERE cumulative_volume*2>=total_volume GROUP BY day
  ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET price=excluded.price,
    volume_base=excluded.volume_base,trades=excluded.trades,first_time=excluded.first_time,
    last_time=excluded.last_time,method=excluded.method
  WHERE market_price_observations.price IS NOT excluded.price
    OR market_price_observations.volume_base IS NOT excluded.volume_base
    OR market_price_observations.trades IS NOT excluded.trades
    OR market_price_observations.first_time IS NOT excluded.first_time
    OR market_price_observations.last_time IS NOT excluded.last_time
    OR market_price_observations.method IS NOT excluded.method`;

export const BUILD_COUNTERPARTY_PRICE_OBSERVATIONS_SQL = buildCounterpartyPriceObservationsSql(false);
export const BUILD_COUNTERPARTY_PRICE_OBSERVATIONS_DAY_SQL = buildCounterpartyPriceObservationsSql(true);

export const PRUNE_COUNTERPARTY_PRICE_OBSERVATIONS_SQL = `DELETE FROM market_price_observations
  WHERE source='counterparty' AND venue='dex' AND base_currency='XCP' AND quote_currency='BTC'
    AND day NOT IN (
    SELECT DISTINCT date(match.block_time,'unixepoch')
    FROM order_matches match
    JOIN asset_dictionary forward_asset ON forward_asset.asset_id=match.forward_asset_id
    JOIN asset_dictionary backward_asset ON backward_asset.asset_id=match.backward_asset_id
    WHERE match.status='completed' AND match.block_time IS NOT NULL
      AND CAST(match.forward_quantity AS INTEGER)>0 AND CAST(match.backward_quantity AS INTEGER)>0
      AND ((forward_asset.asset='XCP' AND backward_asset.asset='BTC')
        OR (forward_asset.asset='BTC' AND backward_asset.asset='XCP'))
  )`;

/** XCP-for-BTC dispenses use payment-capped allocated execution prices — the venue that carried XCP/BTC liquidity
 *  through the DEX's quiet years (2021: 4,446 fills/159.8 BTC vs a fading order book). Executions
 *  only — open dispensers are asks, not prices — and literal self-fills are excluded, consistent
 *  with the volume rule everywhere else. */
const buildDispensePriceObservationsSql = (scoped: boolean) => `INSERT INTO market_price_observations(
  day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method)
  WITH observations AS (
    SELECT ${observationDay("dispense", scoped)} day,
      (dispense.quote_sats/CAST(dispense.dispense_quantity AS REAL)) price,
      CAST(dispense.dispense_quantity AS INTEGER) volume_xcp,
      dispense.block_time observation_time
    FROM dispenses dispense${scoped ? " INDEXED BY idx_dispenses_asset" : ""}
    LEFT JOIN dispensers parent ON parent.tx_index=dispense.dispenser_tx_index
    WHERE dispense.asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset='XCP')
      AND dispense.block_time IS NOT NULL AND dispense.source_id<>dispense.destination_id
      AND dispense.quote_sats>0 AND CAST(dispense.dispense_quantity AS INTEGER)>0
      ${observationScope("dispense", scoped)}
  ), ranked AS (
    SELECT day,price,volume_xcp,observation_time,
      SUM(volume_xcp) OVER(PARTITION BY day ORDER BY price ROWS UNBOUNDED PRECEDING) cumulative_volume,
      SUM(volume_xcp) OVER(PARTITION BY day) total_volume,
      COUNT(*) OVER(PARTITION BY day) trades,
      MIN(observation_time) OVER(PARTITION BY day) first_time,
      MAX(observation_time) OVER(PARTITION BY day) last_time
    FROM observations
  )
  SELECT day,'XCP','BTC','counterparty','dispense',MIN(price),MAX(total_volume)/1e8,MAX(trades),
    MIN(first_time),MAX(last_time),'volume_weighted_median'
  FROM ranked WHERE cumulative_volume*2>=total_volume GROUP BY day
  ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET price=excluded.price,
    volume_base=excluded.volume_base,trades=excluded.trades,first_time=excluded.first_time,
    last_time=excluded.last_time,method=excluded.method
  WHERE market_price_observations.price IS NOT excluded.price
    OR market_price_observations.volume_base IS NOT excluded.volume_base
    OR market_price_observations.trades IS NOT excluded.trades
    OR market_price_observations.first_time IS NOT excluded.first_time
    OR market_price_observations.last_time IS NOT excluded.last_time
    OR market_price_observations.method IS NOT excluded.method`;

export const BUILD_DISPENSE_PRICE_OBSERVATIONS_SQL = buildDispensePriceObservationsSql(false);
export const BUILD_DISPENSE_PRICE_OBSERVATIONS_DAY_SQL = buildDispensePriceObservationsSql(true);

export const PRUNE_DISPENSE_PRICE_OBSERVATIONS_SQL = `DELETE FROM market_price_observations
  WHERE source='counterparty' AND venue='dispense' AND base_currency='XCP' AND quote_currency='BTC'
    AND day NOT IN (
    SELECT DISTINCT date(dispense.block_time,'unixepoch') FROM dispenses dispense
    WHERE dispense.asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset='XCP')
      AND dispense.block_time IS NOT NULL AND dispense.source_id<>dispense.destination_id
      AND dispense.quote_sats>0 AND CAST(dispense.dispense_quantity AS INTEGER)>0
  )`;

/** The combined on-chain XCP/BTC edge: a volume-weighted median over the union of DEX order matches
 *  and dispense executions — not a blend of per-venue medians. This is the edge the USD cross-rate
 *  consumes; the per-venue rows above it exist for provenance and display.
 *
 *  PARTITIONED, after CME CF's Cryptocurrency Reference Rate: the day is cut into hourly buckets,
 *  each bucket gets its own volume-weighted median, and the day is the MEDIAN of those bucket
 *  medians. Weighting by size WITHIN a bucket but weighting buckets EQUALLY is the point — it is
 *  what stops one burst of trading owning the day's price. On a fixture where a single hour dumps
 *  eight oversized fills at half the prevailing rate, the unpartitioned whole-day median lands at
 *  50% of the honest price and this lands at 100%; on a day without a burst the two agree exactly.
 *
 *  MEDIAN of the bucket medians, not the mean, and the difference is not cosmetic. CME CF averages
 *  its partitions, but CME's partitions are dense — its constituent exchanges trade continuously, so
 *  a partition median is itself a robust statistic. An on-chain day is sparse: on 2021-08-09 eleven
 *  buckets held thirteen fills, ten of them holding exactly one, and in a one-fill bucket "the median
 *  of the bucket" is just that fill with no robustness left in it. One of those fills was a dispenser
 *  paying 0.03 BTC for a single satoshi of XCP — real, on-chain, and economically meaningless at a
 *  price of 3,000,000 BTC/XCP. Averaged, it contributed 3000000/11 and priced XCP at $12.6 BILLION
 *  for the day, which is how it became the site's all-time high. A median outvotes it 10-to-1.
 *
 *  The lesson worth keeping: the whole-day volume-weighted median this replaced was ALREADY immune
 *  to that fill, because one satoshi out of 3e11 never reaches the 50% cumulative-volume point.
 *  Partitioning bought protection from bursts and, taking the mean, sold back protection from
 *  outliers. Taking the median buys the first without selling the second.
 *
 *  Buckets that have no fills are skipped rather than counted as zero. CME CF can require every
 *  partition because its constituents trade continuously; an on-chain day is sparse by nature, and a
 *  day with fills in three hours is honestly described by those three.
 *
 *  The position IN ((n+1)/2,(n+2)/2) pair is integer division doing a real median: for an odd count
 *  both terms name the middle row, for an even count they name the middle two and AVG takes them.
 *
 *  ROUND(...,12) because rule 9 forbids a float that can drift: this is recomputed every crawl, and
 *  without quantisation a last-bit difference would re-write the row — and re-fire the price-selection
 *  trigger — on every single tick, forever. */
const buildMarketPriceObservationsSql = (scoped: boolean) => `INSERT INTO market_price_observations(
  day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method,partitions)
  WITH observations AS (
    SELECT ${observationDay("match", scoped)} day,
      CASE WHEN forward_asset.asset='XCP'
        THEN CAST(match.backward_quantity AS REAL)/CAST(match.forward_quantity AS REAL)
        ELSE CAST(match.forward_quantity AS REAL)/CAST(match.backward_quantity AS REAL) END price,
      CASE WHEN forward_asset.asset='XCP' THEN CAST(match.forward_quantity AS INTEGER)
        ELSE CAST(match.backward_quantity AS INTEGER) END volume_xcp,
      match.block_time observation_time
    FROM order_matches match${scoped ? " INDEXED BY idx_order_matches_block" : ""}
    JOIN asset_dictionary forward_asset ON forward_asset.asset_id=match.forward_asset_id
    JOIN asset_dictionary backward_asset ON backward_asset.asset_id=match.backward_asset_id
    WHERE match.status='completed' AND CAST(match.forward_quantity AS INTEGER)>0
      AND CAST(match.backward_quantity AS INTEGER)>0
      AND ((forward_asset.asset='XCP' AND backward_asset.asset='BTC')
        OR (forward_asset.asset='BTC' AND backward_asset.asset='XCP'))${observationScope("match", scoped)}
    UNION ALL
    SELECT ${observationDay("dispense", scoped)} day,
      (dispense.quote_sats/CAST(dispense.dispense_quantity AS REAL)) price,
      CAST(dispense.dispense_quantity AS INTEGER) volume_xcp,
      dispense.block_time observation_time
    FROM dispenses dispense${scoped ? " INDEXED BY idx_dispenses_asset" : ""}
    LEFT JOIN dispensers parent ON parent.tx_index=dispense.dispenser_tx_index
    WHERE dispense.asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset='XCP')
      AND dispense.block_time IS NOT NULL AND dispense.source_id<>dispense.destination_id
      AND dispense.quote_sats>0 AND CAST(dispense.dispense_quantity AS INTEGER)>0
      ${observationScope("dispense", scoped)}
  ), bucketed AS (
    SELECT day,CAST(strftime('%H',observation_time,'unixepoch') AS INTEGER) partition_index,
      price,volume_xcp,observation_time
    FROM observations
  ), ranked AS (
    SELECT day,partition_index,price,volume_xcp,
      SUM(volume_xcp) OVER(PARTITION BY day,partition_index ORDER BY price ROWS UNBOUNDED PRECEDING) cumulative_volume,
      SUM(volume_xcp) OVER(PARTITION BY day,partition_index) partition_volume
    FROM bucketed
  ), partition_medians AS (
    SELECT day,partition_index,MIN(price) partition_price
    FROM ranked WHERE cumulative_volume*2>=partition_volume GROUP BY day,partition_index
  ), ranked_partitions AS (
    SELECT day,partition_price,
      ROW_NUMBER() OVER(PARTITION BY day ORDER BY partition_price) position,
      COUNT(*) OVER(PARTITION BY day) partitions
    FROM partition_medians
  ), daily AS (
    SELECT day,SUM(volume_xcp) total_volume,COUNT(*) trades,
      MIN(observation_time) first_time,MAX(observation_time) last_time
    FROM observations GROUP BY day
  )
  SELECT ranked_partitions.day,'XCP','BTC','counterparty','market',
    ROUND(AVG(ranked_partitions.partition_price),12),
    MAX(daily.total_volume)/1e8,MAX(daily.trades),MAX(daily.first_time),MAX(daily.last_time),
    'hourly_partitioned_volume_weighted_median',MAX(ranked_partitions.partitions)
  FROM ranked_partitions JOIN daily ON daily.day=ranked_partitions.day
  WHERE ranked_partitions.position IN ((partitions+1)/2,(partitions+2)/2)
  GROUP BY ranked_partitions.day
  ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET price=excluded.price,
    volume_base=excluded.volume_base,trades=excluded.trades,first_time=excluded.first_time,
    last_time=excluded.last_time,method=excluded.method,partitions=excluded.partitions
  WHERE market_price_observations.price IS NOT excluded.price
    OR market_price_observations.volume_base IS NOT excluded.volume_base
    OR market_price_observations.trades IS NOT excluded.trades
    OR market_price_observations.first_time IS NOT excluded.first_time
    OR market_price_observations.last_time IS NOT excluded.last_time
    OR market_price_observations.method IS NOT excluded.method
    OR market_price_observations.partitions IS NOT excluded.partitions`;

export const BUILD_MARKET_PRICE_OBSERVATIONS_SQL = buildMarketPriceObservationsSql(false);
export const BUILD_MARKET_PRICE_OBSERVATIONS_DAY_SQL = buildMarketPriceObservationsSql(true);

export const PRUNE_MARKET_PRICE_OBSERVATIONS_SQL = `DELETE FROM market_price_observations
  WHERE source='counterparty' AND venue='market' AND base_currency='XCP' AND quote_currency='BTC'
    AND day NOT IN (
      SELECT date(match.block_time,'unixepoch')
      FROM order_matches match
      JOIN asset_dictionary forward_asset ON forward_asset.asset_id=match.forward_asset_id
      JOIN asset_dictionary backward_asset ON backward_asset.asset_id=match.backward_asset_id
      WHERE match.status='completed' AND match.block_time IS NOT NULL
        AND CAST(match.forward_quantity AS INTEGER)>0 AND CAST(match.backward_quantity AS INTEGER)>0
        AND ((forward_asset.asset='XCP' AND backward_asset.asset='BTC')
          OR (forward_asset.asset='BTC' AND backward_asset.asset='XCP'))
      UNION
      SELECT date(dispense.block_time,'unixepoch') FROM dispenses dispense
      WHERE dispense.asset_id=(SELECT asset_id FROM asset_dictionary WHERE asset='XCP')
        AND dispense.block_time IS NOT NULL AND dispense.source_id<>dispense.destination_id
        AND dispense.quote_sats>0 AND CAST(dispense.dispense_quantity AS INTEGER)>0
  )`;

/** Genesis burns are protocol conversions, not trades. They form the authoritative pre-DEX XCP/BTC edge. */
export const BUILD_BURN_PRICE_OBSERVATIONS_SQL = `INSERT INTO market_price_observations(
  day,base_currency,quote_currency,source,venue,price,volume_base,trades,first_time,last_time,method)
  WITH observations AS (
    SELECT date(block_time,'unixepoch') day,
      CAST(burned AS REAL)/CAST(earned AS REAL) price,
      CAST(earned AS INTEGER) volume_xcp,block_time observation_time
    FROM burns WHERE status='valid' AND block_time IS NOT NULL
      AND CAST(burned AS INTEGER)>0 AND CAST(earned AS INTEGER)>0
  ), ranked AS (
    SELECT day,price,volume_xcp,observation_time,
      SUM(volume_xcp) OVER(PARTITION BY day ORDER BY price ROWS UNBOUNDED PRECEDING) cumulative_volume,
      SUM(volume_xcp) OVER(PARTITION BY day) total_volume,
      COUNT(*) OVER(PARTITION BY day) conversions,
      MIN(observation_time) OVER(PARTITION BY day) first_time,
      MAX(observation_time) OVER(PARTITION BY day) last_time
    FROM observations
  )
  SELECT day,'XCP','BTC','counterparty','burn',MIN(price),MAX(total_volume)/1e8,MAX(conversions),
    MIN(first_time),MAX(last_time),'protocol_conversion_vwm'
  FROM ranked WHERE cumulative_volume*2>=total_volume GROUP BY day
  ON CONFLICT(day,base_currency,quote_currency,source,venue) DO UPDATE SET price=excluded.price,
    volume_base=excluded.volume_base,trades=excluded.trades,first_time=excluded.first_time,
    last_time=excluded.last_time,method=excluded.method
  WHERE market_price_observations.price IS NOT excluded.price
    OR market_price_observations.volume_base IS NOT excluded.volume_base
    OR market_price_observations.trades IS NOT excluded.trades
    OR market_price_observations.first_time IS NOT excluded.first_time
    OR market_price_observations.last_time IS NOT excluded.last_time
    OR market_price_observations.method IS NOT excluded.method`;

export const PRUNE_BURN_PRICE_OBSERVATIONS_SQL = `DELETE FROM market_price_observations
  WHERE source='counterparty' AND venue='burn' AND base_currency='XCP' AND quote_currency='BTC'
    AND day NOT IN (SELECT DISTINCT date(block_time,'unixepoch') FROM burns
      WHERE status='valid' AND block_time IS NOT NULL
        AND CAST(burned AS INTEGER)>0 AND CAST(earned AS INTEGER)>0)`;

/** Direct aggregate USD observations outrank a cross-rate, while retaining explicit source provenance. */
export const BUILD_OBSERVED_USD_SQL = `INSERT INTO prices(day,currency,usd,source,observed_day,fidelity,
    policy_version,price_kind,age_days,derivation_depth,observation_count,venue_count,volume_base,
    disagreement_class,selection_reason)
  SELECT day,base_currency,price,'coinmarketcap_aggregate',day,2,'${PRICE_SELECTION_POLICY}','direct',0,0,
    NULLIF(trades,0),1,NULLIF(volume_base,0),'not_evaluated','direct_aggregate_usd' FROM market_price_observations
  WHERE base_currency IN ('BTC','XCP') AND quote_currency='USD'
    AND source='coinmarketcap' AND venue='aggregate' AND price>0
  ON CONFLICT(day,currency) DO UPDATE SET usd=excluded.usd,source=excluded.source,
    observed_day=excluded.observed_day,fidelity=excluded.fidelity,policy_version=excluded.policy_version,
    price_kind=excluded.price_kind,age_days=excluded.age_days,derivation_depth=excluded.derivation_depth,
    observation_count=excluded.observation_count,venue_count=excluded.venue_count,volume_base=excluded.volume_base,
    disagreement_class=excluded.disagreement_class,selection_reason=excluded.selection_reason
  WHERE ${PRICE_SELECTION_PREDICATE} AND (
    prices.usd IS NOT excluded.usd OR prices.source IS NOT excluded.source
    OR prices.observed_day IS NOT excluded.observed_day OR prices.fidelity IS NOT excluded.fidelity)`;

export const PRUNE_OBSERVED_USD_SQL = `DELETE FROM prices
  WHERE currency IN ('BTC','XCP') AND source='coinmarketcap_aggregate' AND NOT EXISTS (
    SELECT 1 FROM market_price_observations observation
    WHERE observation.day=prices.day AND observation.base_currency=prices.currency
      AND observation.quote_currency='USD'
      AND observation.source='coinmarketcap' AND observation.venue='aggregate' AND observation.price>0)`;

/** Zaif XCP/JPY daily VWM through the official ECB cross (EUR/USD ÷ EUR/JPY, ≤4-day weekend carry) —
 *  the best-measured XCP source in the audit (0.032 median |ln err| vs CMC; ranked-Zaif-first beat
 *  every alternative 2× in the 749-day CMC holdout, see the 2026-07-21 proposal). UNfloored by
 *  measurement: an order book prices even single fills sanely. Ranked between the CMC aggregate
 *  (which keeps every day it covers) and the Dex-Trade spot it supersedes as first fallback. */
export const BUILD_ZAIF_XCP_USD_SQL = `INSERT INTO prices(day,currency,usd,source,observed_day,fidelity,
    policy_version,price_kind,age_days,derivation_depth,observation_count,venue_count,volume_base,
    disagreement_class,selection_reason)
  SELECT z.day,'XCP',z.price*usd_leg.price/jpy_leg.price,'zaif_vwm',z.day,2,'${PRICE_SELECTION_POLICY}','derived',
    0,1,NULLIF(z.trades,0),1,NULLIF(z.volume_base,0),'not_evaluated','first_party_cex_fx_cross'
  FROM market_price_observations z
  JOIN market_price_observations usd_leg ON usd_leg.source='ecb' AND usd_leg.venue='reference'
    AND usd_leg.base_currency='EUR' AND usd_leg.quote_currency='USD' AND usd_leg.day=(
      SELECT u.day FROM market_price_observations u
      WHERE u.source='ecb' AND u.venue='reference' AND u.base_currency='EUR' AND u.quote_currency='USD'
        AND u.day<=z.day AND u.day>=date(z.day,'-4 days') ORDER BY u.day DESC LIMIT 1)
  JOIN market_price_observations jpy_leg ON jpy_leg.source='ecb' AND jpy_leg.venue='reference'
    AND jpy_leg.base_currency='EUR' AND jpy_leg.quote_currency='JPY' AND jpy_leg.day=(
      SELECT j.day FROM market_price_observations j
      WHERE j.source='ecb' AND j.venue='reference' AND j.base_currency='EUR' AND j.quote_currency='JPY'
        AND j.day<=z.day AND j.day>=date(z.day,'-4 days') ORDER BY j.day DESC LIMIT 1)
  WHERE z.source='zaif' AND z.venue='cex' AND z.base_currency='XCP' AND z.quote_currency='JPY'
    AND z.price>0 AND usd_leg.price>0 AND jpy_leg.price>0
  ON CONFLICT(day,currency) DO UPDATE SET usd=excluded.usd,source=excluded.source,
    observed_day=excluded.observed_day,fidelity=excluded.fidelity,policy_version=excluded.policy_version,
    price_kind=excluded.price_kind,age_days=excluded.age_days,derivation_depth=excluded.derivation_depth,
    observation_count=excluded.observation_count,venue_count=excluded.venue_count,volume_base=excluded.volume_base,
    disagreement_class=excluded.disagreement_class,selection_reason=excluded.selection_reason
  WHERE ${PRICE_SELECTION_PREDICATE} AND (
    prices.usd IS NOT excluded.usd OR prices.source IS NOT excluded.source
    OR prices.observed_day IS NOT excluded.observed_day OR prices.fidelity IS NOT excluded.fidelity
  )`;

export const PRUNE_ZAIF_XCP_USD_SQL = `DELETE FROM prices
  WHERE currency='XCP' AND source='zaif_vwm' AND NOT EXISTS (
    SELECT 1 FROM market_price_observations z
    WHERE z.source='zaif' AND z.venue='cex' AND z.base_currency='XCP' AND z.quote_currency='JPY'
      AND z.day=prices.day AND z.price>0
      AND EXISTS (SELECT 1 FROM market_price_observations u
        WHERE u.source='ecb' AND u.venue='reference' AND u.base_currency='EUR' AND u.quote_currency='USD'
          AND u.day<=z.day AND u.day>=date(z.day,'-4 days'))
      AND EXISTS (SELECT 1 FROM market_price_observations j
        WHERE j.source='ecb' AND j.venue='reference' AND j.base_currency='EUR' AND j.quote_currency='JPY'
          AND j.day<=z.day AND j.day>=date(z.day,'-4 days'))
  )`;

/** During the genesis burn, on-chain BTC/XCP conversion × same-day BTC/USD is reproducible XCP/USD evidence. */
export const BUILD_BURN_XCP_USD_SQL = `INSERT INTO prices(day,currency,usd,source,observed_day,fidelity,
    policy_version,price_kind,age_days,derivation_depth,observation_count,venue_count,volume_base,
    disagreement_class,selection_reason)
  SELECT btc.day,'XCP',edge.price*btc.usd,'burn_vwm',edge.day,1,'${PRICE_SELECTION_POLICY}','derived',0,1,
    edge.trades,1,edge.volume_base,'not_evaluated','same_day_burn_cross_rate'
  FROM prices btc JOIN market_price_observations edge ON edge.day=btc.day
  WHERE btc.currency='BTC' AND edge.base_currency='XCP' AND edge.quote_currency='BTC'
    AND edge.source='counterparty' AND edge.venue='burn'
  ON CONFLICT(day,currency) DO UPDATE SET usd=excluded.usd,source=excluded.source,
    observed_day=excluded.observed_day,fidelity=excluded.fidelity,policy_version=excluded.policy_version,
    price_kind=excluded.price_kind,age_days=excluded.age_days,derivation_depth=excluded.derivation_depth,
    observation_count=excluded.observation_count,venue_count=excluded.venue_count,volume_base=excluded.volume_base,
    disagreement_class=excluded.disagreement_class,selection_reason=excluded.selection_reason
  WHERE ${PRICE_SELECTION_PREDICATE} AND (
    prices.usd IS NOT excluded.usd OR prices.source IS NOT excluded.source
    OR prices.observed_day IS NOT excluded.observed_day OR prices.fidelity IS NOT excluded.fidelity)`;

export const PRUNE_BURN_XCP_USD_SQL = `DELETE FROM prices
  WHERE currency='XCP' AND source='burn_vwm' AND NOT EXISTS (
    SELECT 1 FROM prices btc JOIN market_price_observations edge ON edge.day=btc.day
    WHERE btc.currency='BTC' AND btc.day=prices.day AND edge.base_currency='XCP' AND edge.quote_currency='BTC'
      AND edge.source='counterparty' AND edge.venue='burn')`;

/**
 * The cross-rate that prices XCP from its own chain: the qualified on-chain edge times BTC/USD.
 *
 * Tier 2 whether the edge is same-day or carried, because XCP is priced from its own chain and the
 * exchanges are the fallback — not the other way round. That inversion is the whole point.
 *
 * XCP has almost no exchange presence. What exists is one venue that goes dark unpredictably and one
 * Japan-only book almost nobody trades; CoinMarketCap's aggregate is largely those same venues added
 * up. Dispensers and the DEX are where XCP actually changes hands, and they clear consistently around
 * 55% above what those exchanges print — a persistent gap, not noise.
 *
 * So the freshness argument inverts too. crawlSpotPrices claims "higher fidelity than a CARRIED
 * on-chain edge", and that reads as obvious until you ask what the alternative is: a single Dex-Trade
 * execution. A real on-chain median from within the last DERIVED_FRESH_DAYS is better evidence than
 * one print from a thin venue today, so a carried edge holds the tier. Freshness has not been thrown
 * away — it is recorded in age_days and selection_reason, where it describes the row without
 * silently handing the day to worse evidence.
 *
 * Worth being explicit that the floor which gates this build was calibrated against the CMC aggregate
 * — the very number in question. Tuning the honest source to agree with the doubtful one and calling
 * the residue "error" is circular, and it is why the floor still deserves its own re-examination.
 * What it must never do again is what it did here: reject an on-chain day for thin evidence and hand
 * that day to a source with less.
 *
 * The floor still decides WHICH on-chain day is trustworthy enough to anchor. A day under
 * MARKET_EDGE_MIN_VOLUME_XCP or MARKET_EDGE_MIN_PARTITIONS never reaches this build; it either carries a
 * qualified edge forward or falls to market_vwm_thin, which stays at fidelity 1 beneath every source
 * so dust can never take a day. The change is only that a thin day now reaches for a real price from
 * last week before it reaches for an exchange.
 */
const xcpUsdBuildSql = (scope: string) => `INSERT INTO prices(day,currency,usd,source,observed_day,fidelity,
    policy_version,price_kind,age_days,derivation_depth,observation_count,venue_count,volume_base,
    disagreement_class,selection_reason)
  SELECT btc.day,'XCP',edge.price*btc.usd,'market_vwm',edge.day,2,'${PRICE_SELECTION_POLICY}','derived',
    CAST(julianday(btc.day)-julianday(edge.day) AS INTEGER),1,edge.trades,1,edge.volume_base,
    'not_evaluated','fresh_market_cross_rate'
  FROM prices btc
  JOIN market_price_observations edge ON edge.day=(
    SELECT recent.day FROM market_price_observations recent
    WHERE recent.day BETWEEN date(btc.day,'-${DERIVED_FRESH_DAYS} days') AND btc.day
      AND recent.base_currency='XCP' AND recent.quote_currency='BTC'
      AND recent.source='counterparty' AND recent.venue='market'
      AND recent.volume_base>=${MARKET_EDGE_MIN_VOLUME_XCP}
      AND recent.partitions>=${MARKET_EDGE_MIN_PARTITIONS}
    ORDER BY recent.day DESC LIMIT 1)
  WHERE btc.currency='BTC'${scope} AND edge.base_currency='XCP' AND edge.quote_currency='BTC'
    AND edge.source='counterparty' AND edge.venue='market'
    AND edge.volume_base>=${MARKET_EDGE_MIN_VOLUME_XCP}
    AND edge.partitions>=${MARKET_EDGE_MIN_PARTITIONS}
  ON CONFLICT(day,currency) DO UPDATE SET usd=excluded.usd,source=excluded.source,
    observed_day=excluded.observed_day,fidelity=excluded.fidelity,policy_version=excluded.policy_version,
    price_kind=excluded.price_kind,age_days=excluded.age_days,derivation_depth=excluded.derivation_depth,
    observation_count=excluded.observation_count,venue_count=excluded.venue_count,volume_base=excluded.volume_base,
    disagreement_class=excluded.disagreement_class,selection_reason=excluded.selection_reason
  WHERE ${PRICE_SELECTION_PREDICATE} AND (
    prices.usd IS NOT excluded.usd OR prices.source IS NOT excluded.source
    OR prices.observed_day IS NOT excluded.observed_day OR prices.fidelity IS NOT excluded.fidelity
  )`;

/** The whole calendar, for the daily reconciliation. */
export const BUILD_XCP_USD_SQL = xcpUsdBuildSql("");
/** One day, for the every-block refresh. Bound to an explicit day rather than date('now') so the
 *  statement records which day it priced and a test can drive it. */
export const BUILD_XCP_USD_DAY_SQL = xcpUsdBuildSql(" AND btc.day=?1");

/** The thin tier: same cross-rate over the freshest edge REGARDLESS of the liquidity floor, at a
 *  rank beneath every other source — it can never displace anything, so it only ever fills days
 *  that would otherwise have no price at all. Labeled distinctly so a reader always sees that the
 *  day was priced on thin evidence. */
const thinXcpUsdBuildSql = (scope: string) => `INSERT INTO prices(day,currency,usd,source,observed_day,fidelity,
    policy_version,price_kind,age_days,derivation_depth,observation_count,venue_count,volume_base,
    disagreement_class,selection_reason)
  SELECT btc.day,'XCP',edge.price*btc.usd,'market_vwm_thin',edge.day,1,'${PRICE_SELECTION_POLICY}','derived',
    CAST(julianday(btc.day)-julianday(edge.day) AS INTEGER),1,edge.trades,1,edge.volume_base,
    'not_evaluated','thin_market_cross_rate'
  FROM prices btc
  JOIN market_price_observations edge ON edge.day=(
    SELECT recent.day FROM market_price_observations recent
    WHERE recent.day BETWEEN date(btc.day,'-${DERIVED_FRESH_DAYS} days') AND btc.day
      AND recent.base_currency='XCP' AND recent.quote_currency='BTC'
      AND recent.source='counterparty' AND recent.venue='market'
    ORDER BY recent.day DESC LIMIT 1)
  WHERE btc.currency='BTC'${scope} AND edge.base_currency='XCP' AND edge.quote_currency='BTC'
    AND edge.source='counterparty' AND edge.venue='market'
  ON CONFLICT(day,currency) DO UPDATE SET usd=excluded.usd,source=excluded.source,
    observed_day=excluded.observed_day,fidelity=excluded.fidelity,policy_version=excluded.policy_version,
    price_kind=excluded.price_kind,age_days=excluded.age_days,derivation_depth=excluded.derivation_depth,
    observation_count=excluded.observation_count,venue_count=excluded.venue_count,volume_base=excluded.volume_base,
    disagreement_class=excluded.disagreement_class,selection_reason=excluded.selection_reason
  WHERE ${PRICE_SELECTION_PREDICATE} AND (
    prices.usd IS NOT excluded.usd OR prices.source IS NOT excluded.source
    OR prices.observed_day IS NOT excluded.observed_day OR prices.fidelity IS NOT excluded.fidelity
  )`;

export const BUILD_THIN_XCP_USD_SQL = thinXcpUsdBuildSql("");
export const BUILD_THIN_XCP_USD_DAY_SQL = thinXcpUsdBuildSql(" AND btc.day=?1");

// Each tier must remain RE-DERIVABLE at its own rank or it goes: a full-rank market_vwm row needs a
// liquidity-QUALIFIED edge in its freshness window (else it was priced under a laxer regime and the
// thin build re-labels it honestly next pass), a thin row needs any edge at all, and a transitional
// dex_vwm row is stale by definition. Runs BEFORE the builds so one crawl converges.
export const PRUNE_XCP_USD_SQL = `DELETE FROM prices
  WHERE currency='XCP' AND (
    source='dex_vwm'
    OR (source='market_vwm' AND NOT EXISTS (
      SELECT 1 FROM market_price_observations recent
      WHERE recent.day BETWEEN date(prices.day,'-${DERIVED_FRESH_DAYS} days') AND prices.day
        AND recent.base_currency='XCP' AND recent.quote_currency='BTC'
        AND recent.source='counterparty' AND recent.venue='market'
        AND recent.volume_base>=${MARKET_EDGE_MIN_VOLUME_XCP}
        AND recent.partitions>=${MARKET_EDGE_MIN_PARTITIONS}))
    OR (source='market_vwm_thin' AND NOT EXISTS (
      SELECT 1 FROM market_price_observations recent
      WHERE recent.day BETWEEN date(prices.day,'-${DERIVED_FRESH_DAYS} days') AND prices.day
        AND recent.base_currency='XCP' AND recent.quote_currency='BTC'
        AND recent.source='counterparty' AND recent.venue='market'))
  )`;

async function upsertPrices(db: D1Database, rows: PriceWrite[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const results = await db.batch(
      rows.slice(i, i + 100).map((row) =>
        db
          .prepare(
            `INSERT INTO prices(day,currency,usd,source,observed_day,fidelity,policy_version,price_kind,age_days,
               derivation_depth,observation_count,venue_count,volume_base,disagreement_class,selection_reason)
             VALUES(?,?,?,?,?,?,'${PRICE_SELECTION_POLICY}',?,0,?,1,1,NULL,'not_evaluated',?)
             ON CONFLICT(day,currency) DO UPDATE SET usd=excluded.usd,source=excluded.source,
               observed_day=excluded.observed_day,fidelity=excluded.fidelity,policy_version=excluded.policy_version,
               price_kind=excluded.price_kind,age_days=excluded.age_days,derivation_depth=excluded.derivation_depth,
               observation_count=excluded.observation_count,venue_count=excluded.venue_count,
               volume_base=excluded.volume_base,disagreement_class=excluded.disagreement_class,
               selection_reason=excluded.selection_reason
             WHERE ${PRICE_SELECTION_PREDICATE} AND (
               prices.usd IS NOT excluded.usd OR prices.source IS NOT excluded.source
               OR prices.observed_day IS NOT excluded.observed_day OR prices.fidelity IS NOT excluded.fidelity
             )`,
          )
          .bind(
            row.day,
            row.currency,
            row.usd,
            row.source,
            row.observedDay,
            row.fidelity,
            row.priceKind,
            row.derivationDepth,
            row.selectionReason,
          ),
      ),
    );
    for (const result of results) written += Number(result.meta?.changes ?? result.meta?.rows_written ?? 0);
  }
  return written;
}

// One Coinbase window: [[time, low, high, open, close, volume], ...] (close = index 4).
async function cbWindow(product: string, start: number, end: number) {
  return fetchCoinbaseCandles(product, start, end, DAY);
}

/** Backfill BTC/ETH from Coinbase (resumable per-currency cursor), then re-derive XCP from our DEX × BTC. */
export async function crawlPrices(env: Env): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const out: Record<string, unknown> = {};
  let coinbaseChanged = 0;

  for (const [cur, cfg] of Object.entries(COINS)) {
    let cursor = (await getCoreStateInt(env.CORE_DB, `prices_cur_${cur}`)) || cfg.start;
    let filled = 0;
    for (let w = 0; w < WINDOWS_PER_CALL && cursor < now; w++) {
      const end = Math.min(cursor + WIN, now);
      let rows: Awaited<ReturnType<typeof cbWindow>>;
      try {
        rows = await cbWindow(cfg.product, cursor, end);
      } catch (e) {
        out[`${cur}_err`] = String(e).slice(0, 60);
        break;
      }
      if (rows.length) {
        const prices = rows.map((r) => ({
          day: isoDay(r.time),
          currency: cur,
          usd: r.close,
          source: "coinbase",
          observedDay: isoDay(r.time),
          fidelity: 3,
          priceKind: "direct" as const,
          derivationDepth: 0,
          selectionReason: "primary_daily_close",
        }));
        coinbaseChanged += await upsertPrices(env.CORE_DB, prices);
        filled += rows.length;
      }
      cursor = end;
    }
    // don't pin the cursor at `now` while backfilling incompletely; leave a 2-day lip so the tail refreshes
    await setCoreState(env.CORE_DB, `prices_cur_${cur}`, Math.min(cursor, now - 2 * DAY));
    out[cur] = filled;
  }

  // Fold order matches once into a tiny indexed daily series. The former non-materialized CTE was searched
  // twice per BTC calendar day and D1 reported 8.3m rows read; this scans matches once, then seeks days.
  const xcpBtcUpsert = await env.CORE_DB.prepare(BUILD_COUNTERPARTY_PRICE_OBSERVATIONS_SQL).run();
  const xcpBtcPrune = await env.CORE_DB.prepare(PRUNE_COUNTERPARTY_PRICE_OBSERVATIONS_SQL).run();
  const dispenseUpsert = await env.CORE_DB.prepare(BUILD_DISPENSE_PRICE_OBSERVATIONS_SQL).run();
  const dispensePrune = await env.CORE_DB.prepare(PRUNE_DISPENSE_PRICE_OBSERVATIONS_SQL).run();
  const marketUpsert = await env.CORE_DB.prepare(BUILD_MARKET_PRICE_OBSERVATIONS_SQL).run();
  const marketPrune = await env.CORE_DB.prepare(PRUNE_MARKET_PRICE_OBSERVATIONS_SQL).run();
  const burnUpsert = await env.CORE_DB.prepare(BUILD_BURN_PRICE_OBSERVATIONS_SQL).run();
  const burnPrune = await env.CORE_DB.prepare(PRUNE_BURN_PRICE_OBSERVATIONS_SQL).run();

  const observedUsdUpsert = await env.CORE_DB.prepare(BUILD_OBSERVED_USD_SQL).run();
  const observedUsdPrune = await env.CORE_DB.prepare(PRUNE_OBSERVED_USD_SQL).run();
  const burnXcpUsdUpsert = await env.CORE_DB.prepare(BUILD_BURN_XCP_USD_SQL).run();
  const burnXcpUsdPrune = await env.CORE_DB.prepare(PRUNE_BURN_XCP_USD_SQL).run();
  const zaifXcpUsdPrune = await env.CORE_DB.prepare(PRUNE_ZAIF_XCP_USD_SQL).run();
  const zaifXcpUsdUpsert = await env.CORE_DB.prepare(BUILD_ZAIF_XCP_USD_SQL).run();
  const xcpUsdPrune = await env.CORE_DB.prepare(PRUNE_XCP_USD_SQL).run();
  const xcpUsdUpsert = await env.CORE_DB.prepare(BUILD_XCP_USD_SQL).run();
  const thinXcpUsdUpsert = await env.CORE_DB.prepare(BUILD_THIN_XCP_USD_SQL).run();
  out.derived = {
    xcp_btc_upserted: xcpBtcUpsert.meta.rows_written ?? 0,
    xcp_btc_pruned: xcpBtcPrune.meta.rows_written ?? 0,
    dispense_upserted: dispenseUpsert.meta.rows_written ?? 0,
    dispense_pruned: dispensePrune.meta.rows_written ?? 0,
    market_upserted: marketUpsert.meta.rows_written ?? 0,
    market_pruned: marketPrune.meta.rows_written ?? 0,
    burn_xcp_btc_upserted: burnUpsert.meta.rows_written ?? 0,
    burn_xcp_btc_pruned: burnPrune.meta.rows_written ?? 0,
    observed_usd_upserted: observedUsdUpsert.meta.rows_written ?? 0,
    observed_usd_pruned: observedUsdPrune.meta.rows_written ?? 0,
    burn_xcp_usd_upserted: burnXcpUsdUpsert.meta.rows_written ?? 0,
    burn_xcp_usd_pruned: burnXcpUsdPrune.meta.rows_written ?? 0,
    zaif_xcp_usd_upserted: zaifXcpUsdUpsert.meta.rows_written ?? 0,
    zaif_xcp_usd_pruned: zaifXcpUsdPrune.meta.rows_written ?? 0,
    xcp_usd_upserted: xcpUsdUpsert.meta.rows_written ?? 0,
    thin_xcp_usd_upserted: thinXcpUsdUpsert.meta.rows_written ?? 0,
    xcp_usd_pruned: xcpUsdPrune.meta.rows_written ?? 0,
  };

  const derivedPricesChanged =
    (observedUsdUpsert.meta.changes ?? observedUsdUpsert.meta.rows_written ?? 0) +
    (observedUsdPrune.meta.changes ?? observedUsdPrune.meta.rows_written ?? 0) +
    (burnXcpUsdUpsert.meta.changes ?? burnXcpUsdUpsert.meta.rows_written ?? 0) +
    (burnXcpUsdPrune.meta.changes ?? burnXcpUsdPrune.meta.rows_written ?? 0) +
    (zaifXcpUsdUpsert.meta.changes ?? zaifXcpUsdUpsert.meta.rows_written ?? 0) +
    (zaifXcpUsdPrune.meta.changes ?? zaifXcpUsdPrune.meta.rows_written ?? 0) +
    (xcpUsdUpsert.meta.changes ?? xcpUsdUpsert.meta.rows_written ?? 0) +
    (thinXcpUsdUpsert.meta.changes ?? thinXcpUsdUpsert.meta.rows_written ?? 0) +
    (xcpUsdPrune.meta.changes ?? xcpUsdPrune.meta.rows_written ?? 0);
  const pricesChanged = coinbaseChanged + derivedPricesChanged;
  out.prices_changed = pricesChanged;

  const c = await env.CORE_DB.prepare(
    `SELECT currency, COUNT(*) n, MIN(day) lo, MAX(day) hi FROM prices GROUP BY currency`,
  ).all();
  // Only schedule a full trade-USD reconciliation when calendar rows actually changed;
  // resetting usd_cur unconditionally rescans the entire trades table daily even when prices were idle.
  if (pricesChanged > 0) {
    await setCoreState(env.CORE_DB, "usd_cur", 0);
    await setCoreState(env.CORE_DB, "pricing_health_day", 0);
  }
  out.calendar = c.results ?? [];
  return out;
}

const USD_WINDOW = 200_000; // rows per apply call (rowid-windowed — contiguous across venues)

export const REFRESH_PRICING_HEALTH_SQL = `INSERT INTO pricing_health(
    currency,trades,missing,divergent,latest_price_day,latest_price_source,latest_observed_day,generated_at)
  WITH currencies(currency) AS (VALUES('BTC'),('ETH'),('XCP'),('USDC')),
  trade_health AS (
    SELECT trade.currency,COUNT(*) trades,SUM(trade.usd_value IS NULL) missing,
      SUM(CASE
        WHEN trade.currency='USDC' THEN trade.usd_value IS NOT trade.total
        WHEN price.usd IS NULL THEN trade.usd_value IS NOT NULL
        ELSE trade.usd_value IS NOT trade.total*price.usd
      END) divergent
    FROM trades trade LEFT JOIN prices price
      ON price.currency=trade.currency AND price.day=date(trade.block_time,'unixepoch')
    WHERE trade.currency IN ('BTC','ETH','XCP','USDC') GROUP BY trade.currency
  ), latest AS (
    SELECT price.currency,price.day,price.source,price.observed_day,
      ROW_NUMBER() OVER(PARTITION BY price.currency ORDER BY price.day DESC) rank
    FROM prices price
  )
  SELECT currencies.currency,COALESCE(trade_health.trades,0),COALESCE(trade_health.missing,0),
    COALESCE(trade_health.divergent,0),latest.day,latest.source,latest.observed_day,?
  FROM currencies LEFT JOIN trade_health USING(currency)
  LEFT JOIN latest ON latest.currency=currencies.currency AND latest.rank=1
  ON CONFLICT(currency) DO UPDATE SET trades=excluded.trades,missing=excluded.missing,
    divergent=excluded.divergent,latest_price_day=excluded.latest_price_day,
    latest_price_source=excluded.latest_price_source,latest_observed_day=excluded.latest_observed_day,
    generated_at=excluded.generated_at`;

async function maybeRefreshPricingHealth(db: D1Database, now: number) {
  const day = isoDay(now);
  const refreshedDay = await getCoreStateInt(db, "pricing_health_day");
  const dayNumber = Math.floor(now / DAY);
  if (refreshedDay === dayNumber) return false;
  await db.prepare(REFRESH_PRICING_HEALTH_SQL).bind(now).run();
  await setCoreState(db, "pricing_health_day", dayNumber);
  return day;
}

export function tradeUsdWindow(cursor: number, tip: number): { from: number; to: number } | null {
  return cursor >= tip ? null : { from: cursor, to: Math.min(cursor + USD_WINDOW, tip) };
}

export const APPLY_TRADE_USD_SQL = `UPDATE trades SET usd_value=total*(
    SELECT price.usd FROM prices price
    WHERE price.currency=trades.currency AND price.day=date(trades.block_time,'unixepoch'))
  WHERE currency NOT IN ('USD','USDC') AND rowid>? AND rowid<=?
    AND usd_value IS NOT total*(SELECT price.usd FROM prices price
      WHERE price.currency=trades.currency AND price.day=date(trades.block_time,'unixepoch'))`;

/** Reconcile the daily-reset history or newly appended rows, then remain idle when caught up. */
export async function applyTradeUsd(env: Env): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const tip = Number((await env.CORE_DB.prepare(`SELECT MAX(rowid) m FROM trades`).first<{ m: number }>())?.m) || 0;
  const cur = await getCoreStateInt(env.CORE_DB, "usd_cur");
  const window = tradeUsdWindow(cur, tip);
  if (!window) {
    const pricing_health_day = await maybeRefreshPricingHealth(env.CORE_DB, now);
    return { from: cur, to: cur, tip, priced_rows: 0, done: true, pricing_health_day };
  }
  const hi = window.to;
  const result = await env.CORE_DB.prepare(APPLY_TRADE_USD_SQL).bind(cur, hi).run();
  await setCoreState(env.CORE_DB, "usd_cur", hi);
  const pricing_health_day = hi >= tip ? await maybeRefreshPricingHealth(env.CORE_DB, now) : false;
  return { from: cur, to: hi, tip, priced_rows: result.meta.rows_written ?? 0, done: hi >= tip, pricing_health_day };
}
