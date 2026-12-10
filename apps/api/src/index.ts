/** API Worker composition root: bindings, route modules, error boundary, and cron dispatch. */
import { Hono } from "hono";
import { admin } from "#api/admin";
import { bindReadReplicaSession } from "#api/db";
import type { Env } from "#api/env";
export type { Env } from "#api/env";
import { describeHttpError, requestId } from "#api/http/errors";
import { observePublicReadBudget } from "#api/http/rate-budget";
import { requestTelemetry } from "#api/http/telemetry";
import { syncCoreEvents } from "#api/indexer/sync";
import { read } from "#api/read/router";
import { recoveryRead } from "#api/recovery/read";
import { bitcoinRead } from "#api/bitcoin/read";
import { runCanonicalMaintenance } from "#api/scheduler/canonical-maintenance";
import { runScheduledJob } from "#api/scheduler/job";
import { runRecoveryMaintenance } from "#api/scheduler/recovery-maintenance";
import { verify } from "#api/verify";

const app = new Hono<{ Bindings: Env }>();

// Workers Logs head-samples this bounded record at the configured 1% rate. Entity identifiers and raw
// attacker-controlled paths are deliberately excluded.
/**
 * Let the browser report timing for our own responses.
 *
 * Resource Timing zeroes `requestStart` and `responseStart` for cross-origin
 * responses unless the server opts in, and the site is served from a different
 * host than the API answers from -- so every call measured in a real browser
 * collapses to one opaque `duration`. That makes "queued behind the JS
 * download" and "the worker was slow" indistinguishable, which are opposite
 * problems with opposite fixes.
 *
 * Only timing is exposed, never headers or bodies, and these routes are public
 * and unauthenticated.
 */
app.use("*", async (c, next) => {
  await next();
  c.res.headers.set("Timing-Allow-Origin", "*");
});

app.use("*", requestTelemetry);
app.use("/v2/*", observePublicReadBudget);

// Replica-local, stale-tolerant reads. Cache coordination and fresh-asset lookups recover the
// underlying binding via primaryDatabase() so "first-primary" upgrades still work on sessions.
app.use("/v2/*", async (c, next) => {
  const session = bindReadReplicaSession(c.env.CORE_DB);
  if (session !== c.env.CORE_DB) c.env = { ...c.env, CORE_DB: session };
  await next();
});

app.get("/", (c) => c.text("api.xcp.io ok"));
// Dependency-free liveness. `/v2/status` is the bounded database readiness/lag signal.
app.get("/health", (c) => c.text("ok"));
app.route("/", read);
app.route("/", verify);
// The /api/v1 wallet API was retired 2026-08-18. Seven days of zone analytics
// found 323 requests across 56 distinct /api/v1 paths, and most of those paths
// were vulnerability probes (/api/v1/env, /api/v1/config, /api/v1/settings) --
// genuine calls were roughly eleven a day. It reached this worker only through
// app.xcp.io, whose forwarding now answers 410; see img-cdn. The /img routes on
// that host are untouched and still serve old installs.
app.route("/", admin);
app.route("/", recoveryRead);
app.route("/", bitcoinRead);

app.onError((error, c) => {
  const failure = describeHttpError(error);
  const id = requestId(c.req.header("X-Request-Id"));
  console.error({
    event: "request_error",
    request_id: id,
    method: c.req.method,
    path: c.req.path,
    status: failure.status,
    error: failure.internal,
  });
  c.header("X-Request-Id", id);
  if (failure.status === 503 && c.req.method === "GET") {
    c.header("Retry-After", "12");
    c.header("Cache-Control", "no-store");
  }
  return c.json({ error: failure.publicMessage }, failure.status);
});

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (event.cron === "1-59/2 * * * *") {
      ctx.waitUntil(runScheduledJob("runRecoveryMaintenance", () => runRecoveryMaintenance(env)));
      return;
    }
    ctx.waitUntil(
      (async () => {
        // Canonical ingestion has its own D1 lock and always gets the first opportunity to advance.
        const sync = await runScheduledJob("syncCoreEvents", () => syncCoreEvents(env, { maxEvents: 10_000 }));
        if (sync?.caught_up) {
          await runScheduledJob("runCanonicalMaintenance", () => runCanonicalMaintenance(env));
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
