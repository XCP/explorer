import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Env } from "#api/env";
import {
  RECOVERY_STATS_ADDRESSES_SQL,
  RECOVERY_STATS_MONTHS_SQL,
  RECOVERY_STATS_SPENT_HEIGHTS_SQL,
  RECOVERY_STATS_SUMMARY_SQL,
  refreshRecoveryStats,
} from "#api/recovery/stats";

const migrations = readdirSync("migrations-recovery")
  .filter((name) => /^\d{4}_.+\.sql$/.test(name))
  .sort()
  .map((name) => readFileSync(`migrations-recovery/${name}`, "utf8"));

class TestStatement {
  private bound: unknown[] = [];
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}
  bind(...values: unknown[]) {
    this.bound = values;
    return this;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...(this.bound as never[])) as T[] };
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...(this.bound as never[])) as T | undefined) ?? null;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...(this.bound as never[]));
    return { meta: { changes: Number(info.changes) } };
  }
}

function asD1(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new TestStatement(db, sql),
    batch: async (statements: TestStatement[]) => {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
}

function recoveryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const sql of migrations) db.exec(sql);
  return db;
}

function planDetails(db: DatabaseSync, sql: string): string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);
}

const txid = (n: number) => n.toString(16).padStart(64, "0");

test("recovery stats queries use partial covering indexes without grouping temp B-trees", () => {
  const db = recoveryDatabase();

  const summaryPlan = planDetails(db, RECOVERY_STATS_SUMMARY_SQL);
  assert.ok(
    summaryPlan.some((d) => d.includes("USING COVERING INDEX idx_recovery_outputs_recoverable_stats")),
    `summary plan should cover via idx_recovery_outputs_recoverable_stats, got: ${summaryPlan.join(" | ")}`,
  );

  const monthsPlan = planDetails(db, RECOVERY_STATS_MONTHS_SQL);
  assert.ok(
    monthsPlan.some((d) => d.includes("USING COVERING INDEX idx_recovery_outputs_recoverable_stats")),
    `months plan should cover via idx_recovery_outputs_recoverable_stats, got: ${monthsPlan.join(" | ")}`,
  );

  const addressesPlan = planDetails(db, RECOVERY_STATS_ADDRESSES_SQL);
  assert.ok(
    addressesPlan.some((d) => d.includes("USING COVERING INDEX idx_recovery_outputs_recoverable_stats")),
    `addresses plan should cover via idx_recovery_outputs_recoverable_stats, got: ${addressesPlan.join(" | ")}`,
  );
  assert.ok(
    !addressesPlan.some((d) => d.includes("TEMP B-TREE FOR GROUP BY")),
    `addresses plan must stream GROUP BY in index order, got: ${addressesPlan.join(" | ")}`,
  );

  const spentPlan = planDetails(db, RECOVERY_STATS_SPENT_HEIGHTS_SQL);
  assert.ok(
    spentPlan.some((d) => d.includes("USING COVERING INDEX idx_recovery_outputs_spent_stats")),
    `spentHeights plan should cover via idx_recovery_outputs_spent_stats, got: ${spentPlan.join(" | ")}`,
  );
  assert.ok(
    !spentPlan.some((d) => d.includes("TEMP B-TREE FOR GROUP BY")),
    `spentHeights plan must stream GROUP BY in index order, got: ${spentPlan.join(" | ")}`,
  );
  assert.ok(
    !spentPlan.some((d) => d.includes("TEMP B-TREE FOR ORDER BY")),
    `spentHeights plan must stream ORDER BY in index order, got: ${spentPlan.join(" | ")}`,
  );
});

test("refreshRecoveryStats materializes summary, monthly, address, and recovered snapshots", async () => {
  const recovery = recoveryDatabase();
  const core = new DatabaseSync(":memory:");
  core.exec(`CREATE TABLE blocks(block_index INTEGER PRIMARY KEY, block_time INTEGER);`);

  const jan2024 = Date.UTC(2024, 0, 1) / 1_000;
  const feb2024 = Date.UTC(2024, 1, 1) / 1_000;
  core.prepare(`INSERT INTO blocks VALUES (?,?), (?,?)`).run(825_000, jan2024 + 500, 829_000, feb2024 + 500);

  const insertOutput = recovery.prepare(
    `INSERT INTO recovery_outputs
      (txid,vout,value_sats,script_pubkey_hex,layout,recovery_address,classification,reason,
       block_height,block_time,spent_by_txid,spent_height,verified_at,classifier_version)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  // Two unprotected outputs for 1Alpha (Jan 2024) + one stamp-protected output for 1Beta (Feb 2024).
  insertOutput.run(
    txid(1),
    0,
    10_000,
    "51",
    "historical-1-of-2",
    "1Alpha",
    "recoverable",
    "ok",
    825_000,
    jan2024 + 100,
    null,
    null,
    1,
    1,
  );
  insertOutput.run(
    txid(2),
    0,
    5_000,
    "51",
    "historical-1-of-2",
    "1Alpha",
    "recoverable",
    "ok",
    825_001,
    jan2024 + 200,
    null,
    null,
    1,
    1,
  );
  insertOutput.run(
    txid(3),
    0,
    20_000,
    "51",
    "current-1-of-3",
    "1Beta",
    "recoverable",
    "ok",
    829_000,
    feb2024 + 100,
    null,
    null,
    1,
    1,
  );
  // Two spent outputs in the same spend tx at block 825_000, plus one in another tx at 829_000.
  insertOutput.run(
    txid(4),
    0,
    3_000,
    "51",
    "historical-1-of-2",
    "1Alpha",
    "spent",
    "spent",
    800_000,
    jan2024,
    txid(90),
    825_000,
    1,
    1,
  );
  insertOutput.run(
    txid(4),
    1,
    4_000,
    "51",
    "historical-1-of-2",
    "1Alpha",
    "spent",
    "spent",
    800_000,
    jan2024,
    txid(90),
    825_000,
    1,
    1,
  );
  insertOutput.run(
    txid(5),
    0,
    6_000,
    "51",
    "historical-1-of-2",
    "1Beta",
    "spent",
    "spent",
    800_000,
    jan2024,
    txid(91),
    829_000,
    1,
    1,
  );
  // Unverified output should be excluded from both recoverable and spent aggregates.
  insertOutput.run(
    txid(6),
    0,
    99_000,
    "51",
    "historical-1-of-2",
    "1Gamma",
    "unverified",
    "pending",
    825_000,
    jan2024,
    null,
    null,
    1,
    1,
  );

  recovery
    .prepare(`INSERT INTO recovery_protected_transactions(txid,protection_kind,protected_at) VALUES (?,'stamp',1)`)
    .run(txid(3));
  // Stale row that should be pruned on refresh.
  recovery.prepare(`INSERT INTO recovery_address_stats VALUES ('1Stale',1,100,0,0,1)`).run();

  const env = { RECOVERY_DB: asD1(recovery), CORE_DB: asD1(core) } as Env;
  const result = await refreshRecoveryStats(env, true);
  assert.deepEqual(result, { refreshed: true });

  const snapshot = recovery.prepare(`SELECT * FROM recovery_stats_snapshot WHERE singleton=1`).get() as Record<
    string,
    number
  >;
  assert.equal(snapshot.recoverable_outputs, 3);
  assert.equal(snapshot.recoverable_sats, 35_000);
  assert.equal(snapshot.protected_stamp_outputs, 1);
  assert.equal(snapshot.protected_stamp_sats, 20_000);
  assert.equal(snapshot.unprotected_outputs, 2);
  assert.equal(snapshot.unprotected_sats, 15_000);
  assert.equal(snapshot.recovery_addresses, 2);

  const addressRows = recovery
    .prepare(
      `SELECT address,unprotected_outputs,unprotected_sats,protected_stamp_outputs,protected_stamp_sats FROM recovery_address_stats ORDER BY unprotected_sats DESC`,
    )
    .all();
  assert.deepEqual(
    addressRows.map((row) => ({ ...row })),
    [
      {
        address: "1Alpha",
        unprotected_outputs: 2,
        unprotected_sats: 15_000,
        protected_stamp_outputs: 0,
        protected_stamp_sats: 0,
      },
      {
        address: "1Beta",
        unprotected_outputs: 0,
        unprotected_sats: 0,
        protected_stamp_outputs: 1,
        protected_stamp_sats: 20_000,
      },
    ],
  );

  const recoveredRows = recovery
    .prepare(`SELECT month,outputs,spending_transactions,gross_sats FROM recovery_monthly_recovered ORDER BY month`)
    .all();
  assert.deepEqual(
    recoveredRows.map((row) => ({ ...row })),
    [
      { month: jan2024, outputs: 2, spending_transactions: 1, gross_sats: 7_000 },
      { month: feb2024, outputs: 1, spending_transactions: 1, gross_sats: 6_000 },
    ],
  );

  const retryAfter = recovery
    .prepare(`SELECT value FROM recovery_state WHERE key='stats_refresh_retry_after'`)
    .get() as {
    value: string;
  };
  assert.equal(retryAfter.value, "0");
});
