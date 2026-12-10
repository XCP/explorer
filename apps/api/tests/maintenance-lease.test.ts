import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  withAllMaintenanceLeases,
  withCanonicalMaintenanceLease,
  withRecoveryMaintenanceLease,
} from "#api/scheduler/maintenance-lease";

class Statement {
  private values: unknown[] = [];
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}
  bind(...values: unknown[]) {
    this.values = values;
    return this;
  }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: result.changes } };
  }
}

test("canonical maintenance lease excludes overlap and releases after completion", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
  const db = { prepare: (sql: string) => new Statement(sqlite, sql) } as unknown as D1Database;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const first = withCanonicalMaintenanceLease(db, () => held);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    await withCanonicalMaintenanceLease(db, async () => {
      throw new Error("overlapping lease ran");
    }),
    false,
  );
  release();
  assert.equal(await first, true);
  assert.equal(await withCanonicalMaintenanceLease(db, async () => {}), true);
});

test("canonical maintenance lease releases after a failed chain", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
  const db = { prepare: (sql: string) => new Statement(sqlite, sql) } as unknown as D1Database;
  let failed = false;
  try {
    await withCanonicalMaintenanceLease(db, async () => {
      throw new Error("failed");
    });
  } catch {
    failed = true;
  }
  assert.equal(failed, true);
  assert.equal(await withCanonicalMaintenanceLease(db, async () => {}), true);
});

test("recovery lease excludes overlapping recovery ticks and fences combined rollback lease", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
  const db = { prepare: (sql: string) => new Statement(sqlite, sql) } as unknown as D1Database;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const recovery = withRecoveryMaintenanceLease(db, () => held);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(
    await withRecoveryMaintenanceLease(db, async () => {
      throw new Error("overlapping recovery ran");
    }),
    false,
  );
  assert.equal(
    await withAllMaintenanceLeases(db, async () => {
      throw new Error("rollback ran during recovery");
    }),
    false,
  );
  // Failed combined acquisition must release the canonical lease it claimed first.
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) n FROM core_state WHERE key='canonical_maintenance_lease_until'`).get()?.n,
    0,
  );

  release();
  assert.equal(await recovery, true);
  assert.equal(await withAllMaintenanceLeases(db, async () => {}), true);
  sqlite.close();
});

test("lease release retries once on transient D1 failure and succeeds", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
  let deleteAttempts = 0;
  const db = {
    prepare: (sql: string) => {
      const stmt = new Statement(sqlite, sql);
      if (sql.startsWith("DELETE FROM core_state")) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = async () => {
          deleteAttempts++;
          if (deleteAttempts === 1) throw new Error("D1_ERROR: D1 DB is overloaded");
          return origRun();
        };
      }
      return stmt;
    },
  } as unknown as D1Database;
  assert.equal(await withCanonicalMaintenanceLease(db, async () => {}), true);
  assert.equal(deleteAttempts, 2);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) n FROM core_state WHERE key='canonical_maintenance_lease_until'`).get()?.n,
    0,
  );
  sqlite.close();
});

test("lease release logs and does not throw when D1 stays overloaded", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
  let deleteAttempts = 0;
  const db = {
    prepare: (sql: string) => {
      const stmt = new Statement(sqlite, sql);
      if (sql.startsWith("DELETE FROM core_state")) {
        stmt.run = async () => {
          deleteAttempts++;
          throw new Error("D1_ERROR: D1 DB is overloaded");
        };
      }
      return stmt;
    },
  } as unknown as D1Database;
  const origError = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => logged.push(args);
  try {
    assert.equal(await withCanonicalMaintenanceLease(db, async () => {}), true);
  } finally {
    console.error = origError;
  }
  assert.equal(deleteAttempts, 2);
  assert.equal(logged.length, 1);
  sqlite.close();
});
