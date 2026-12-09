import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Env } from "#api/env";
import { assets } from "#api/read/assets";
import { chain } from "#api/read/chain";
import { stats } from "#api/read/stats";
import { tags } from "#api/read/tags";
import { coreAssetActivityVenues, listAssetPoolMatches } from "#api/queries/core-assets";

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

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const sql of migrations) sqlite.exec(sql);
  const db = {
    prepare: (sql: string) => new Statement(sqlite, sql),
    async batch(items: Statement[]) {
      const results = [];
      for (const item of items) results.push(await item.run());
      return results;
    },
  } as unknown as D1Database;
  return { sqlite, db, env: { CORE_DB: db } as unknown as Env };
}

test("unknown entities never write rows into the D1 response cache", async () => {
  const { sqlite, env } = fixture();

  const tagMakeup = await tags.request("http://test/v2/collection-profiles/does-not-exist/holder-makeup", {}, env);
  assert.equal(tagMakeup.status, 404);

  const assetMakeup = await assets.request("http://test/v2/assets/NO_SUCH_ASSET/holder-makeup", {}, env);
  assert.equal(assetMakeup.status, 200);
  const assetHistory = await assets.request("http://test/v2/assets/NO_SUCH_ASSET/holder-history", {}, env);
  assert.equal(assetHistory.status, 200);
  const assetRelated = await assets.request("http://test/v2/assets/NO_SUCH_ASSET/related", {}, env);
  assert.equal(assetRelated.status, 200);
  const assetActivity = await assets.request("http://test/v2/assets/NO_SUCH_ASSET/activity", {}, env);
  assert.equal(assetActivity.status, 200);

  assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM cache`).get()?.n, 0);
  sqlite.close();
});

test("/v2/metrics persists only canonical day buckets to the D1 cache", async () => {
  const { sqlite, env } = fixture();

  const arbitrary = await stats.request("http://test/v2/metrics?days=123", {}, env);
  assert.equal(arbitrary.status, 200);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM cache`).get()?.n, 0);

  const bucket = await stats.request("http://test/v2/metrics?days=90", {}, env);
  assert.equal(bucket.status, 200);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM cache WHERE key='metrics:v2:90'`).get()?.n, 1);
  sqlite.close();
});

test("/v2/blocks/:n uses a 24h edge TTL for finalized historical blocks and 30s near tip", async () => {
  const { sqlite, env } = fixture();
  sqlite.exec(`
    INSERT INTO blocks(block_index,block_hash,block_time,transaction_count)
      VALUES(900000,zeroblob(32),1700000000,0),(900050,randomblob(32),1700030000,0);
  `);

  const finalized = await chain.request("http://test/v2/blocks/900000", {}, env);
  assert.equal(finalized.status, 200);
  assert.match(finalized.headers.get("cache-control") ?? "", /max-age=86400/);

  const recent = await chain.request("http://test/v2/blocks/900050", {}, env);
  assert.equal(recent.status, 200);
  assert.match(recent.headers.get("cache-control") ?? "", /max-age=30,/);
  sqlite.close();
});

test("coreAssetActivityVenues and listAssetPoolMatches seek per-side indexes and count self-pairs once", async () => {
  const { sqlite, db } = fixture();
  sqlite.exec(`
    INSERT INTO asset_dictionary(asset_id,asset) VALUES(10,'RARE'),(11,'OTHER');
    INSERT INTO address_dictionary(address_id,address) VALUES(10,'1alice');
    INSERT INTO orders(tx_index,tx_hash,block_index,block_time,source_id,give_asset_id,give_quantity,get_asset_id,get_quantity,status)
      VALUES
        (1,randomblob(32),500,1700000000,10,10,'1',11,'1','open'),
        (2,randomblob(32),501,1700000100,10,11,'1',10,'1','open'),
        (3,randomblob(32),502,1700000200,10,10,'1',10,'1','open');
    INSERT INTO order_matches(tx0_index,tx1_index,tx0_hash,tx1_hash,block_index,block_time,forward_asset_id,forward_quantity,backward_asset_id,backward_quantity)
      VALUES
        (1,2,randomblob(32),randomblob(32),500,1700000000,10,'1',11,'1'),
        (2,3,randomblob(32),randomblob(32),501,1700000100,11,'1',10,'1'),
        (3,4,randomblob(32),randomblob(32),502,1700000200,10,'1',10,'1');
    INSERT INTO pool_matches(event_index,tx_index,tx_hash,block_index,block_time,source_id,lp_asset,pair,forward_asset_id,forward_quantity,backward_asset_id,backward_quantity)
      VALUES
        (1,1,randomblob(32),500,1700000000,10,'LP1','RARE/OTHER',10,'1',11,'1'),
        (2,2,randomblob(32),501,1700000100,10,'LP1','RARE/OTHER',11,'1',10,'1');
  `);

  const venues = await coreAssetActivityVenues(db, "RARE");
  assert.deepEqual(
    venues.map((row) => ({ ...row })),
    [{ month: "2023-11", orders: 6, dispensers: 0 }],
  );

  const matches = await listAssetPoolMatches(db, "RARE", 10, 0);
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((row) => row.block_index),
    [501, 500],
  );
  sqlite.close();
});
