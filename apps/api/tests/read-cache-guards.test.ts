import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Env } from "#api/env";
import { assets } from "#api/read/assets";
import { emblem } from "#api/read/emblem";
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

/** Counts how often a statement matching `pattern` reaches the database. */
function counting(env: Env, pattern: RegExp) {
  const database = env.CORE_DB;
  const seen = { count: 0 };
  const CORE_DB = {
    ...database,
    prepare(sql: string) {
      if (pattern.test(sql)) seen.count++;
      return database.prepare(sql);
    },
  } as unknown as D1Database;
  return { seen, env: { ...env, CORE_DB } as Env };
}

async function json<T>(response: Response | Promise<Response>): Promise<T> {
  const settled = await response;
  assert.equal(settled.status, 200, await settled.clone().text());
  return settled.json<T>();
}

/** SUBJECT held by `holders` addresses, each of whom also holds the first few CARDs. */
function seedHolders(sqlite: DatabaseSync, holders: number): void {
  sqlite.exec(`INSERT INTO asset_dictionary(asset_id,asset) VALUES(100,'SUBJECT');
    INSERT INTO assets(asset_id,divisible) VALUES(100,0);`);
  const address = sqlite.prepare(`INSERT INTO address_dictionary(address_id,address) VALUES(?,?)`);
  const asset = sqlite.prepare(`INSERT INTO asset_dictionary(asset_id,asset) VALUES(?,?)`);
  const balance = sqlite.prepare(
    `INSERT INTO balances(address_id,asset_id,quantity,quantity_normalized,updated_event_index) VALUES(?,?,'1','1',1)`,
  );
  const ledger = sqlite.prepare(
    `INSERT INTO ledger_events(event_index,block_index,address_id,asset_id,quantity,direction) VALUES(?,1,?,100,'1',1)`,
  );
  let eventIndex = 0;
  for (let index = 1; index <= holders; index++) {
    const id = 100 + index;
    address.run(id, `holder${String(index).padStart(3, "0")}`);
    asset.run(id, `CARD${String(index).padStart(3, "0")}`);
    for (let event = 0; event <= index % 7; event++) ledger.run(++eventIndex, id);
  }
  for (let index = 1; index <= holders; index++) {
    balance.run(100 + index, 100);
    for (let card = 1; card <= index; card++) balance.run(100 + index, 100 + card);
  }
}

test("active-users and cohort compute one report whatever limit is asked for", async () => {
  const fixtures = fixture();
  seedHolders(fixtures.sqlite, 60);
  const { seen, env } = counting(fixtures.env, /FROM ledger_events event JOIN address_dictionary|FROM subject_holders/);
  for (const [path, largest] of [
    ["active-users", 50],
    ["cohort", 36],
  ] as const) {
    seen.count = 0;
    const read = (limit: number) =>
      json<{ result: unknown[] }>(assets.request(`http://test/v2/assets/SUBJECT/${path}?limit=${limit}`, {}, env));
    const all = await read(largest);
    assert.equal(all.result.length, largest);
    for (const limit of [1, 7, 18, 23]) assert.deepEqual((await read(limit)).result, all.result.slice(0, limit));
    assert.equal(seen.count, 1, path);
  }
  assert.equal(fixtures.sqlite.prepare(`SELECT COUNT(*) n FROM cache`).get()?.n, 2);
  fixtures.sqlite.close();
});

test("every page of Emblem assets is cut from one cached list", async () => {
  const fixtures = fixture();
  seedHolders(fixtures.sqlite, 9);
  fixtures.sqlite.exec(`INSERT INTO emblem_vaults(token_id,contract_id,btc_address_id)
    SELECT CAST(address_id AS TEXT),1,address_id FROM address_dictionary WHERE address LIKE 'holder%'`);
  const { seen, env } = counting(fixtures.env, /FROM emblem_vaults vault/);
  type Page = { result: { asset: string; vaults: number }[]; next_offset: number | null };
  const read = (query: string) => json<Page>(emblem.request(`http://test/v2/emblem/assets?${query}`, {}, env));

  const all = await read("limit=100");
  assert.deepEqual(all.result.slice(0, 3), [
    { asset: "CARD001", vaults: 9 },
    { asset: "SUBJECT", vaults: 9 },
    { asset: "CARD002", vaults: 8 },
  ]);
  assert.equal(all.next_offset, null);
  assert.deepEqual(await read("limit=3&offset=2"), { result: all.result.slice(2, 5), next_offset: 5 });
  assert.deepEqual(await read("limit=3&offset=900"), { result: [], next_offset: null });
  assert.equal(seen.count, 1);
  assert.equal(fixtures.sqlite.prepare(`SELECT COUNT(*) n FROM cache`).get()?.n, 1);
  fixtures.sqlite.close();
});

test("any page of a tag is cut from cached member slices", async () => {
  const fixtures = fixture();
  fixtures.sqlite.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100)
      INSERT INTO asset_dictionary(asset_id,asset) SELECT 1000+i,printf('CARD%05d',i) FROM n;
    INSERT INTO assets(asset_id,divisible) SELECT asset_id,0 FROM asset_dictionary WHERE asset_id>1000;
    INSERT INTO asset_signals(asset_id) SELECT asset_id FROM asset_dictionary WHERE asset_id>1000 ON CONFLICT DO NOTHING;
    INSERT OR IGNORE INTO entity_dictionary(entity_type,entity_key) SELECT 'asset',asset FROM asset_dictionary WHERE asset_id>1000;
    INSERT OR IGNORE INTO tags(entity_id,tag,source)
      SELECT entity_id,'bigset','curated' FROM entity_dictionary WHERE entity_key GLOB 'CARD*';`);
  const { seen, env } = counting(fixtures.env, /AVG\(creator_pct\)|signal\.\*,rating\.rating/);
  type Page = { result: { n_assets: number; members: { asset: string }[] }; next_offset: number | null };
  const read = (limit: number, offset: number) =>
    json<Page>(tags.request(`http://test/v2/tags/bigset?limit=${limit}&offset=${offset}`, {}, env));
  const card = (index: number) => `CARD${String(index).padStart(5, "0")}`;

  for (const [limit, offset, next] of [
    [50, 0, 50],
    [37, 963, 1000],
    [100, 950, 1050],
    [1000, 1050, 2050],
    [7, 2093, 2100],
    [8, 2093, null],
    [50, 2100, null],
    [50, 50_000, null],
  ] as const) {
    const page = await read(limit, offset);
    const length = Math.max(0, Math.min(limit, 2100 - offset));
    assert.equal(page.result.n_assets, 2100);
    assert.deepEqual(
      page.result.members.map((member) => member.asset),
      Array.from({ length }, (_, index) => card(offset + index + 1)),
      `limit ${limit} offset ${offset}`,
    );
    assert.equal(page.next_offset, next);
  }
  // One aggregate and three member slices, however the pages are cut.
  assert.equal(seen.count, 4);
  assert.equal(fixtures.sqlite.prepare(`SELECT COUNT(*) n FROM cache`).get()?.n, 3);
  fixtures.sqlite.close();
});
