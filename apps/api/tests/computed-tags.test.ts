import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Env } from "#api/env";
import { buildTags, buildTagsScoped, buildTagsStep } from "#api/indexer/tags";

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
    return { success: true, meta: { rows_written: Number(result.changes) } };
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
}

function d1(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(statements: Statement[]) {
      for (const statement of statements) await statement.run();
      return [];
    },
  } as unknown as D1Database;
}

test("compact computed tags converge while preserving independently owned tags", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(migration);
  sqlite.exec(`
    INSERT INTO address_dictionary(address) VALUES('trader');
    INSERT INTO asset_dictionary(asset) VALUES('CARD');
    INSERT INTO blocks(block_index,block_hash,block_time) VALUES(900000,zeroblob(32),1);
    INSERT INTO assets(asset_id,type,first_issuance_block_index)
      SELECT asset_id,'asset',300000 FROM asset_dictionary WHERE asset='CARD';
    INSERT INTO address_signals(address_id,dex_trades,first_block,last_block)
      SELECT address_id,100,100000,900000 FROM address_dictionary WHERE address='trader';
    INSERT INTO asset_signals(asset_id,trades,holders)
      SELECT asset_id,10,50 FROM asset_dictionary WHERE asset='CARD';
    INSERT INTO entity_dictionary(entity_type,entity_key) VALUES('asset','CARD');
    INSERT INTO tags(entity_id,tag,source)
      SELECT entity_id,'stamp','protocol' FROM entity_dictionary WHERE entity_key='CARD';
    INSERT INTO tags(entity_id,tag,source)
      SELECT entity_id,'broad','manual' FROM entity_dictionary WHERE entity_key='CARD';
  `);
  const env = { CORE_DB: d1(sqlite) } as Env;
  await buildTags(env);
  const tags = () =>
    sqlite
      .prepare(
        `SELECT entity.entity_key,tag.tag,tag.source FROM tags tag
    JOIN entity_dictionary entity ON entity.entity_id=tag.entity_id ORDER BY entity.entity_key,tag.tag`,
      )
      .all()
      .map((row) => ({ ...row }));
  assert.equal(
    tags().some((row) => row.entity_key === "trader" && row.tag === "frequent_dex_trader"),
    true,
  );
  assert.equal(
    tags().some((row) => ["named", "subasset", "numeric", "liquid", "og"].includes(String(row.tag))),
    false,
  );
  assert.equal(
    tags().some((row) => row.entity_key === "CARD" && row.tag === "stamp" && row.source === "protocol"),
    true,
  );
  assert.equal(
    tags().some((row) => row.entity_key === "CARD" && row.tag === "broad" && row.source === "manual"),
    true,
  );

  sqlite.exec(`UPDATE address_signals SET dex_trades=0; UPDATE asset_signals SET trades=0,holders=0`);
  await buildTagsScoped(env, { assets: ["CARD"], addrs: ["trader"] });
  assert.equal(
    tags().some((row) => row.tag === "frequent_dex_trader"),
    false,
  );
  assert.equal(
    tags().some((row) => row.tag === "stamp" && row.source === "protocol"),
    true,
  );
  assert.equal(
    tags().some((row) => row.tag === "broad" && row.source === "manual"),
    true,
  );
});

test("ensureEntities advances dictionary watermarks and picks up newly added rows", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(migration);
  sqlite.exec(`
    INSERT INTO address_dictionary(address) VALUES('addr1');
    INSERT INTO asset_dictionary(asset) VALUES('ASSET1');
    INSERT INTO address_signals(address_id,is_btns_user,first_block,last_block)
      SELECT address_id,1,100,200 FROM address_dictionary WHERE address='addr1';
  `);
  const env = { CORE_DB: d1(sqlite) } as Env;
  await buildTags(env);

  const cursor = (key: string) =>
    (sqlite.prepare(`SELECT value FROM core_state WHERE key=?`).get(key) as { value: string } | undefined)?.value;
  const maxAddr1 = String(
    (sqlite.prepare(`SELECT MAX(address_id) m FROM address_dictionary`).get() as { m: number }).m,
  );
  const maxAsset1 = String((sqlite.prepare(`SELECT MAX(asset_id) m FROM asset_dictionary`).get() as { m: number }).m);
  assert.equal(cursor("entity_dictionary_addr_cursor"), maxAddr1);
  assert.equal(cursor("entity_dictionary_asset_cursor"), maxAsset1);

  sqlite.exec(`
    INSERT INTO address_dictionary(address) VALUES('addr2');
    INSERT INTO address_signals(address_id,dividends,first_block,last_block)
      SELECT address_id,2,100,200 FROM address_dictionary WHERE address='addr2';
  `);
  await buildTags(env);
  const maxAddr2 = String(
    (sqlite.prepare(`SELECT MAX(address_id) m FROM address_dictionary`).get() as { m: number }).m,
  );
  assert.equal(cursor("entity_dictionary_addr_cursor"), maxAddr2);
  assert.notEqual(maxAddr2, maxAddr1);
  const hasDivPayer = sqlite
    .prepare(
      `SELECT 1 FROM tags t JOIN entity_dictionary e ON e.entity_id=t.entity_id
       WHERE e.entity_key='addr2' AND t.tag='dividend_payer' AND t.source='computed'`,
    )
    .get();
  assert.ok(hasDivPayer);
});

test("computed tag rules use partial and vault indexes instead of full-table scans", () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(migration);
  const plan = (sql: string) =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join(" | ");

  assert.match(plan(`SELECT address_id FROM address_signals WHERE dex_trades>=10`), /idx_address_signals_dex_trades/);
  assert.match(
    plan(`SELECT address_id FROM address_signals WHERE dex_trades>=10 AND dex_trades>=100`),
    /idx_address_signals_dex_trades/,
  );
  assert.match(plan(`SELECT address_id FROM address_signals WHERE dispenses>=5`), /idx_address_signals_dispenses/);
  assert.match(
    plan(`SELECT address_id FROM address_signals WHERE assets_burned>=3`),
    /idx_address_signals_assets_burned/,
  );
  assert.match(plan(`SELECT address_id FROM address_signals WHERE dividends>=1`), /idx_address_signals_dividends/);
  assert.match(plan(`SELECT address_id FROM address_signals WHERE is_btns_user=1`), /idx_address_signals_btns_user/);
  assert.match(
    plan(`SELECT address_id FROM address_signals WHERE is_emblem_vault=1`),
    /idx_address_signals_emblem_vault/,
  );
  assert.match(plan(`SELECT asset_id FROM asset_signals WHERE holders>=50`), /idx_asset_signals_broad/);
  assert.match(
    plan(`SELECT asset_id FROM asset_signals WHERE last_trade_blk-first_trade_blk>=43800`),
    /idx_asset_signals_durable/,
  );
  assert.match(
    plan(`SELECT asset_id FROM assets WHERE first_issuance_block_index<470436 AND first_issuance_block_index<367561`),
    /idx_assets_first_issuance_early/,
  );
});

test("buildTagsStep checkpoints progress across bounded chunks and converges cleanly", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(migration);
  sqlite.exec(`
    INSERT INTO address_dictionary(address) VALUES('trader');
    INSERT INTO asset_dictionary(asset) VALUES('EARLY');
    INSERT INTO blocks(block_index,block_hash,block_time) VALUES(900000,zeroblob(32),1);
    INSERT INTO assets(asset_id,type,first_issuance_block_index)
      SELECT asset_id,'asset',300000 FROM asset_dictionary WHERE asset='EARLY';
    INSERT INTO address_signals(address_id,dex_trades,is_btns_user,first_block,last_block)
      SELECT address_id,120,1,100000,900000 FROM address_dictionary WHERE address='trader';
    INSERT INTO asset_signals(asset_id,trades,holders)
      SELECT asset_id,10,60 FROM asset_dictionary WHERE asset='EARLY';
  `);
  const env = { CORE_DB: d1(sqlite) } as Env;
  const cursor = () =>
    (sqlite.prepare(`SELECT value FROM core_state WHERE key='tag_rule_cursor'`).get() as { value: string } | undefined)
      ?.value;

  const first = await buildTagsStep(env, 6);
  assert.equal(first.complete, false);
  assert.equal(first.cursor, 6);
  assert.equal(cursor(), "6");

  let steps = 1;
  let last = first;
  while (!last.complete && steps < 10) {
    last = await buildTagsStep(env, 6);
    steps++;
  }
  assert.equal(last.complete, true);
  assert.equal(last.cursor, 0);
  assert.equal(cursor(), "0");
  assert.ok(steps >= 4);

  const tags = sqlite
    .prepare(
      `SELECT e.entity_key, t.tag FROM tags t JOIN entity_dictionary e ON e.entity_id=t.entity_id
       WHERE t.source='computed' ORDER BY e.entity_key, t.tag`,
    )
    .all()
    .map((r) => ({ ...r }));
  assert.equal(
    tags.some((r) => r.entity_key === "trader" && r.tag === "frequent_dex_trader"),
    true,
  );
  assert.equal(
    tags.some((r) => r.entity_key === "trader" && r.tag === "btns_user"),
    true,
  );
  assert.equal(
    tags.some((r) => r.entity_key === "EARLY" && r.tag === "pre-ethereum"),
    true,
  );
  assert.equal(
    tags.some((r) => r.entity_key === "EARLY" && r.tag === "broad"),
    true,
  );
});
