import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { invalidateCollectionReads } from "#api/indexer/collection-cache";

class Statement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}
  async run() {
    const result = this.db.prepare(this.sql).run();
    return { success: true, meta: { changes: result.changes } } as unknown as D1Result;
  }
}

test("collection refresh soft-expires derived caches for SWR and clears empty placeholders", async () => {
  const db = new DatabaseSync(":memory:");
  const future = Math.floor(Date.now() / 1000) + 3_600;
  db.exec(`CREATE TABLE cache(key TEXT PRIMARY KEY, body TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL DEFAULT 0, refreshing_until INTEGER NOT NULL DEFAULT 0);
    INSERT INTO cache VALUES
      ('tags:all', '{"ok":1}', ${future}, ${future}),
      ('collections:profiles:v3', '{"ok":2}', ${future}, 0),
      ('collection-candidates:chosen:2', '', ${future}, ${future}),
      ('stats:all', '{"ok":3}', ${future}, 0);`);
  const binding = {
    prepare: (sql: string) => new Statement(db, sql),
    batch: async (stmts: Statement[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
  await invalidateCollectionReads(binding);
  const rows = db
    .prepare(`SELECT key, body, expires_at < unixepoch() AS expired, refreshing_until FROM cache ORDER BY key`)
    .all()
    .map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { key: "collections:profiles:v3", body: '{"ok":2}', expired: 1, refreshing_until: 0 },
    { key: "stats:all", body: '{"ok":3}', expired: 0, refreshing_until: 0 },
    { key: "tags:all", body: '{"ok":1}', expired: 1, refreshing_until: 0 },
  ]);
});
