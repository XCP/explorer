import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initializeUndo } from "#api/indexer/reorg-undo";
import { rollbackCoreDatabase, syncCoreEvents } from "#api/indexer/sync";
import { withCanonicalMaintenanceLease } from "#api/scheduler/maintenance-lease";

const migrations = readdirSync("migrations-core")
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(`migrations-core/${name}`, "utf8"));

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
    return { success: true, meta: { changes: Number(result.changes), rows_written: Number(result.changes) } };
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
}

function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Statement(sqlite, sql),
    async batch(items: Statement[]) {
      const results = [];
      for (const item of items) results.push(await item.run());
      return results;
    },
  } as unknown as D1Database;
}

test("rollbackCoreDatabase expires fresh D1 response cache rows without deleting them", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const sql of migrations) sqlite.exec(sql);
  const future = Math.floor(Date.now() / 1000) + 3600;
  sqlite.exec(`
    INSERT INTO blocks(block_index,block_hash,block_time) VALUES(100,zeroblob(32),1),(101,randomblob(32),2);
    INSERT INTO cache(key,body,ctype,expires_at,refreshing_until) VALUES('home','{"tip":101}','application/json',${future},0);
  `);

  const db = d1(sqlite);
  await initializeUndo(db, 99);
  await rollbackCoreDatabase(db, 100, 0);

  const row = sqlite.prepare(`SELECT body,expires_at FROM cache WHERE key='home'`).get() as {
    body: string;
    expires_at: number;
  };
  assert.equal(row.body, '{"tip":101}', "stale body stays available for SWR");
  assert.ok(row.expires_at < Math.floor(Date.now() / 1000), "fresh cache entry is expired immediately on rollback");
  sqlite.close();
});

test("syncCoreEvents defers pending rollback while canonical maintenance holds its lease", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const sql of migrations) sqlite.exec(sql);
  const hash = "11".repeat(32);
  sqlite.exec(`
    INSERT INTO blocks(block_index,block_hash,block_time,ledger_hash,messages_hash)
      VALUES(100,x'${hash}',1,x'${"22".repeat(32)}',x'${"33".repeat(32)}'),
            (101,x'${"44".repeat(32)}',2,x'${"55".repeat(32)}',x'${"66".repeat(32)}');
    INSERT INTO core_state(key,value) VALUES
      ('last_event_index','10'),
      ('last_block_index','101'),
      ('reorg_undo_floor','99'),
      ('rollback_to','100'),
      ('rollback_event_index','5'),
      ('rollback_cursor_block','100');
  `);
  const db = d1(sqlite);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        result: {
          block_index: 100,
          block_hash: hash,
          ledger_hash: "22".repeat(32),
          messages_hash: "33".repeat(32),
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    let result: Record<string, unknown> | undefined;
    await withCanonicalMaintenanceLease(db, async () => {
      result = await syncCoreEvents({ CORE_DB: db, COUNTERPARTY_API_BASE: "https://counterparty.test" });
    });
    assert.deepEqual(result, { deferred: "maintenance_active", caught_up: false });
    assert.equal(
      sqlite.prepare(`SELECT COUNT(*) n FROM blocks WHERE block_index=101`).get()?.n,
      1,
      "block 101 must not be rolled back while canonical maintenance is active",
    );
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});
