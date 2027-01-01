import type { Env } from "#api/env";
import { refreshCardMarket } from "#api/card-market/refresh";
import { runCoreAddressSignalsStep } from "#api/indexer/core-address-signals";
import { maybeRefreshAddressReputations } from "#api/indexer/address-reputation";
import { refreshCollectionCandidates } from "#api/queries/candidates";
import { refreshVaultsCache } from "#api/queries/vaults";
import { reconcileRecoveryAttempts } from "#api/recovery/attempts";
import { reclassifyRecoveryOutputs } from "#api/recovery/reclassify";
import { scanRecoveryTransactions } from "#api/recovery/scanner";
import { refreshRecoveryStats } from "#api/recovery/stats";
import { verifyRecoveryTransactions } from "#api/recovery/verify";
import { runScheduledJob } from "#api/scheduler/job";
import { withRecoveryMaintenanceLease } from "#api/scheduler/maintenance-lease";

/** Independent recovery-database/provider lane; never delays canonical ingestion or projections. */
export async function runRecoveryMaintenance(env: Env): Promise<boolean> {
  return withRecoveryMaintenanceLease(
    env.CORE_DB,
    async () => {
      // Runs once per 24h; on all other ticks this is a single PK lookup (<1 ms). Give the daily
      // snapshot its own fresh invocation budget before scan/verify jobs consume wall time and subrequests.
      const stats = await runScheduledJob("refreshRecoveryStats", () => refreshRecoveryStats(env));
      if (stats?.refreshed) return;
      // Proactively warm /v2/collections/candidates every ~22h so public HTTP traffic never runs
      // the multi-million-row aggregate inline and trips D1's per-window overload breaker.
      const candidates = await runScheduledJob("refreshCollectionCandidates", () => refreshCollectionCandidates(env));
      if (candidates?.refreshed) return;
      // Proactively warm /v2/vaults every ~5h so its 7-query Emblem overview never runs cold on HTTP.
      const vaults = await runScheduledJob("refreshVaultsCache", () => refreshVaultsCache(env));
      if (vaults?.refreshed) return;
      // Reads every card sale twice a day for /v2/card-market, so it also gets an invocation of its own.
      const cards = await runScheduledJob("refreshCardMarket", () => refreshCardMarket(env));
      if (cards?.refreshed) return;
      // Classifier upgrades are rare and R2-backed. Give their bounded queue first use of the recovery
      // invocation so a slow, unrelated CORE_DB projection cannot delay newly proven Bitcoin outputs.
      await runScheduledJob("reclassifyRecoveryOutputs", () => reclassifyRecoveryOutputs(env, 50));
      // Address projection gets a fresh CORE_DB invocation. Running it after the large asset projection can exhaust
      // D1's internal compound-statement budget even though both jobs are independently valid.
      await runScheduledJob("runCoreAddressSignalsStep", () => runCoreAddressSignalsStep(env.CORE_DB));
      await runScheduledJob("maybeRefreshAddressReputations", () => maybeRefreshAddressReputations(env.CORE_DB));
      // Raw-transaction reads are already bounded to five concurrent requests and the scanner advances its
      // durable cursor only after the complete page succeeds. Use a larger page while catching up so a restart
      // does not leave the recovery index days behind the canonical transaction mirror.
      await runScheduledJob("scanRecoveryTransactions", () => scanRecoveryTransactions(env, 100));
      await runScheduledJob("verifyRecoveryTransactions", () => verifyRecoveryTransactions(env, 10));
      await runScheduledJob("reconcileRecoveryAttempts", () => reconcileRecoveryAttempts(env, 25));
    },
    15 * 60,
  );
}
