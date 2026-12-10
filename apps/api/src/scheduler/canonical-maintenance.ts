import { getCoreStateInt, setCoreState } from "#api/indexer/core-state";
import type { Env } from "#api/env";
import { crawlAssetSupply } from "#api/indexer/asset-supply";
import { refreshAssetEmergence } from "#api/indexer/asset-emergence";
import { backfillBitcoinBlockCounts } from "#api/indexer/bitcoin-block-counts";
import { reconcileStagedBitcoinFees } from "#api/indexer/bitcoin-fees";
import { crawlCollections } from "#api/indexer/collections";
import { runCoreAssetSignalsStep } from "#api/indexer/core-asset-signals";
import { buildCuratedCollections } from "#api/indexer/curated-collections";
import { reconcileRecentDailyTransactions } from "#api/indexer/daily-metrics";
import { crawlEmblemMeta } from "#api/indexer/emblem-meta";
import { buildScamAttribution } from "#api/indexer/emblem-scam";
import { crawlEmblemTransfers } from "#api/indexer/emblem-transfers";
import { backfillEthereumBlockTimes } from "#api/indexer/ethereum-block-times";
import { crawlEmblemStep, maybeRefreshEmblemStats } from "#api/indexer/emblem";
import { maybeRefreshExchangeTopAssets } from "#api/indexer/exchange-top-assets";
import { buildIssuerCollections } from "#api/indexer/issuer-collections";
import { crawlPrices, crawlSpotPrices, crawlMarketQuotes, applyTradeUsd } from "#api/indexer/prices";
import { repairUnaccountedDispenses } from "#api/indexer/dispense-accounting";
import { maybeRefreshXcpSupply } from "#api/indexer/xcp-supply";
import { maybeRefreshAssetActivityOutlook } from "#api/indexer/asset-activity-outlook";
import { maybeRefreshAssetRatings } from "#api/indexer/asset-rating";
import { crawlScarceSales } from "#api/indexer/scarce-sales";
import { buildTagsStep } from "#api/indexer/tags";
import { crawlTokenscanCollections } from "#api/indexer/tokenscan-collections";
import { buildTrades } from "#api/indexer/trades";
import { classifyVaults } from "#api/indexer/vault-contents";
import { evictExpiredCache } from "#api/scheduler/cache-eviction";
import { runCoreBlockGated } from "#api/scheduler/core-block-gate";
import { runScheduledJob } from "#api/scheduler/job";
import { withCanonicalMaintenanceLease } from "#api/scheduler/maintenance-lease";

const maybeAnalyze = (env: Env) =>
  runCoreBlockGated(env.CORE_DB, "last_analyze_blk", 1008, () => env.CORE_DB.prepare(`PRAGMA optimize`).run());

const maybeCrawlCollections = (env: Env) =>
  runCoreBlockGated(env.CORE_DB, "collections_synced_blk", 144, () => crawlCollections(env));

const maybeCrawlTokenscan = (env: Env) =>
  runCoreBlockGated(env.CORE_DB, "tokenscan_synced_blk", 1008, () => crawlTokenscanCollections(env));

// Returns the provider's result so runScheduledJob can log its progress — including the soft-failure
// err/failed/skipped strings that keep the cursor from advancing. Swallowing the result here made the
// Emblem sales crawl fail invisibly for two weeks: every run logged a bare "success".
async function blockGatedProviderJob(
  env: Env,
  stateKey: string,
  interval: number,
  run: () => Promise<{ err?: unknown; failed?: unknown; skipped?: unknown }>,
): Promise<Record<string, unknown> | undefined> {
  let progress: Record<string, unknown> | undefined;
  await runCoreBlockGated(
    env.CORE_DB,
    stateKey,
    interval,
    async () => {
      const result = await run();
      progress = result;
      return result;
    },
    (result) => result.err === undefined && result.failed === undefined && result.skipped === undefined,
  );
  return progress;
}

const maybeRebuildTags = (env: Env) =>
  runCoreBlockGated(
    env.CORE_DB,
    "tags_rebuilt_blk",
    144,
    async (tip, previous) => {
      if ((await getCoreStateInt(env.CORE_DB, "tag_rules_completed_blk")) <= previous) {
        const step = await buildTagsStep(env, 6);
        if (!step.complete) {
          // Clean chunk progress: clear the failure cooldown so the next tick resumes from tag_rule_cursor.
          await setCoreState(env.CORE_DB, "tags_rebuilt_blk_retry_after", 0);
          return { complete: false };
        }
        await setCoreState(env.CORE_DB, "tag_rules_completed_blk", tip);
      }
      const stages = [
        ["issuer_collections_completed_blk", buildIssuerCollections],
        ["curated_collections_completed_blk", buildCuratedCollections],
      ] as const;
      for (const [key, run] of stages) {
        if ((await getCoreStateInt(env.CORE_DB, key)) > previous) continue;
        await run(env);
        await setCoreState(env.CORE_DB, key, tip);
      }
      return { complete: true };
    },
    (result) => result.complete,
  );

const maybeCrawlPrices = (env: Env) =>
  runCoreBlockGated(
    env.CORE_DB,
    "prices_synced_blk",
    144,
    () => crawlPrices(env),
    (result) => result.BTC_err === undefined && result.ETH_err === undefined,
  );

const maybeCrawlSpotPrices = (env: Env) =>
  blockGatedProviderJob(env, "spot_prices_synced_blk", 1, () => crawlSpotPrices(env));

// ~36 blocks ≈ 6 hours: four CMC free-tier credits a day, and Zaif's 150-trade public window
// comfortably spans that gap on a pair that prints a handful of executions daily.
const maybeCrawlMarketQuotes = (env: Env) =>
  blockGatedProviderJob(env, "market_quotes_synced_blk", 36, () => crawlMarketQuotes(env));

const maybeRefreshAssetEmergence = (env: Env) =>
  runCoreBlockGated(env.CORE_DB, "asset_emergence_refreshed_blk", 6, () => refreshAssetEmergence(env.CORE_DB));

/** Serialized, replay-safe projections derived from the canonical mirror. */
export async function runCanonicalMaintenance(env: Env): Promise<boolean> {
  return withCanonicalMaintenanceLease(
    env.CORE_DB,
    async () => {
      await runScheduledJob("repairUnaccountedDispenses", () => repairUnaccountedDispenses(env.CORE_DB));
      await runScheduledJob("backfillBitcoinBlockCounts", () => backfillBitcoinBlockCounts(env));
      await runScheduledJob("reconcileStagedBitcoinFees", () => reconcileStagedBitcoinFees(env));
      await runScheduledJob("reconcileRecentDailyTransactions", () => reconcileRecentDailyTransactions(env.CORE_DB));
      // Preserve projection dependency order: trades enqueue affected assets,
      // signals consume those assets, and Rating consumes the repaired signals.
      await runScheduledJob("buildTrades", () => buildTrades(env));
      // Fresh sales need today's quote promptly. Historical calendar reconciliation remains the bounded daily job below.
      await runScheduledJob("crawlSpotPrices", () => maybeCrawlSpotPrices(env));
      await runScheduledJob("crawlMarketQuotes", () => maybeCrawlMarketQuotes(env));
      await runScheduledJob("applyTradeUsd", () => applyTradeUsd(env));
      await runScheduledJob("runCoreAssetSignalsStep", () => runCoreAssetSignalsStep(env.CORE_DB));
      await runScheduledJob("maybeRefreshAssetRatings", () => maybeRefreshAssetRatings(env.CORE_DB));
      await runScheduledJob("maybeRefreshAssetActivityOutlook", () => maybeRefreshAssetActivityOutlook(env.CORE_DB));
      await runScheduledJob("maybeRefreshExchangeTopAssets", () => maybeRefreshExchangeTopAssets(env));
      await runScheduledJob("maybeRebuildTags", () => maybeRebuildTags(env));
      await runScheduledJob("crawlEmblem", () => crawlEmblemStep(env));
      await runScheduledJob("refreshEmblemStats", () => maybeRefreshEmblemStats(env));
      await runScheduledJob("crawlAssetSupply", () => crawlAssetSupply(env));
      await runScheduledJob("maybeAnalyze", () => maybeAnalyze(env));
      await runScheduledJob("crawlCollections", () => maybeCrawlCollections(env));
      await runScheduledJob("crawlTokenscan", () => maybeCrawlTokenscan(env));
      await runScheduledJob("crawlEmblemTransfers", () => crawlEmblemTransfers(env));
      await runScheduledJob("backfillEthereumBlockTimes", () => backfillEthereumBlockTimes(env));
      await runScheduledJob("crawlScarceSales", () => crawlScarceSales(env));
      await runScheduledJob("classifyVaults", () => classifyVaults(env));
      await runScheduledJob("crawlEmblemMeta", () => crawlEmblemMeta(env));
      await runScheduledJob("buildScamAttribution", () => buildScamAttribution(env));
      await runScheduledJob("refreshAssetEmergence", () => maybeRefreshAssetEmergence(env));
      await runScheduledJob("crawlPrices", () => maybeCrawlPrices(env));
      // Keeps the supply projection current. /v2/price reads it instead of
      // re-deriving 3.3M rows on every cache miss — see indexer/xcp-supply.ts.
      await runScheduledJob("refreshXcpSupply", () => maybeRefreshXcpSupply(env));
      // Bounded, oldest-first, and idle once caught up — see cache-eviction.ts for
      // why it evicts on a grace period rather than on expiry.
      await runScheduledJob("evictExpiredCache", () => evictExpiredCache(env.CORE_DB));
    },
    15 * 60,
  );
}
