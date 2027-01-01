/**
 * The emblem_trade_dirty queue triggers must survive upsert writers. SQLite strips a trigger
 * body's OR IGNORE when the firing statement carries its own ON CONFLICT clause, so the original
 * triggers aborted on their primary key whenever a crawl re-saw a sale (which is the dedupe design)
 * — killing the Emblem sales and transfer crawls for two weeks. Migration 0080 rebuilds them with
 * conflict-free bodies; these tests replay the exact prod failure shapes.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { reconcileDirtyEmblemTrades } from "#api/indexer/trades";

const CORE_DDL = readdirSync("migrations-core")
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(`migrations-core/${name}`, "utf8"))
  .join("\n");

function seededDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(CORE_DDL);
  return database;
}

const dirtyCount = (database: DatabaseSync): number =>
  Number((database.prepare(`SELECT COUNT(*) c FROM emblem_trade_dirty`).get() as { c: number }).c);

const dirtyProgress = (database: DatabaseSync): number =>
  Number(
    (
      database.prepare(`SELECT value FROM core_state WHERE key='emblem_trade_dirty_remaining'`).get() as {
        value: string;
      }
    ).value,
  );

const contentsDirtyCount = (database: DatabaseSync): number =>
  Number((database.prepare(`SELECT COUNT(*) c FROM emblem_vault_contents_dirty`).get() as { c: number }).c);

const SALE_UPSERT = `INSERT INTO emblem_sales(
    tx_hash,log_index,contract_id,token_id,price_raw,block_number
  ) VALUES(?,?,?,?,?,?)
  ON CONFLICT(tx_hash,log_index,contract_id,token_id) DO UPDATE SET
    price_raw=excluded.price_raw,block_number=excluded.block_number`;

test("re-upserting a sale enqueues its trade exactly once and does not abort", () => {
  const database = seededDatabase();
  database.prepare(SALE_UPSERT).run("0xabc", 1, 7, "42", "100", 20_000_000);
  assert.equal(dirtyCount(database), 1);
  assert.equal(dirtyProgress(database), 1);
  // The prod failure: the DO UPDATE path fired the update trigger with its OR IGNORE stripped.
  database.prepare(SALE_UPSERT).run("0xabc", 1, 7, "42", "200", 20_000_001);
  assert.equal(dirtyCount(database), 1);
  assert.equal(dirtyProgress(database), 1);
  database.prepare(`DELETE FROM emblem_trade_dirty WHERE contract_id=7 AND token_id='42'`).run();
  assert.equal(dirtyCount(database), 0);
  assert.equal(dirtyProgress(database), 0);
});

test("re-upserting an ethereum block re-enqueues its sales without aborting", () => {
  const database = seededDatabase();
  database.prepare(SALE_UPSERT).run("0xabc", 1, 7, "42", "100", 20_000_000);
  database.prepare(SALE_UPSERT).run("0xdef", 2, 7, "42", "150", 20_000_000); // same token, same block
  const BLOCK_UPSERT = `INSERT INTO ethereum_blocks(block_number,block_time) VALUES(?,?)
    ON CONFLICT(block_number) DO UPDATE SET block_time=excluded.block_time
    WHERE ethereum_blocks.block_time IS NOT excluded.block_time`;
  database.prepare(BLOCK_UPSERT).run(20_000_000, 1_700_000_000);
  database.prepare(BLOCK_UPSERT).run(20_000_000, 1_700_000_012); // block_time revision re-fires
  assert.equal(dirtyCount(database), 1);
  // Draining the queue then revising the block re-enqueues the token — the queue's whole purpose.
  database.prepare(`DELETE FROM emblem_trade_dirty`).run();
  database.prepare(BLOCK_UPSERT).run(20_000_000, 1_700_000_099);
  assert.equal(dirtyCount(database), 1);
});

test("vault contents dirty triggers follow send, balance, and sweep upserts without duplicate writes", () => {
  const database = seededDatabase();
  database.prepare(`INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id) VALUES(7,'42',10)`).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`DELETE FROM emblem_vault_contents_dirty`).run();

  database.prepare(`INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id) VALUES(8,'43',NULL)`).run();
  assert.equal(contentsDirtyCount(database), 0);
  database.prepare(`UPDATE emblem_vaults SET btc_address_id=11 WHERE contract_id=8 AND token_id='43'`).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`UPDATE emblem_vaults SET btc_address_id=NULL WHERE contract_id=8 AND token_id='43'`).run();
  assert.equal(contentsDirtyCount(database), 0);

  const sendUpsert = `INSERT INTO sends(
      event_index,tx_index,tx_hash,block_index,source_id,destination_id,asset_id,quantity,msg_index
    ) VALUES(1,2,zeroblob(32),100,20,10,30,'1',0)
    ON CONFLICT(event_index) DO UPDATE SET quantity=excluded.quantity`;
  database.prepare(sendUpsert).run();
  database.prepare(sendUpsert).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`DELETE FROM emblem_vault_contents_dirty`).run();
  database.prepare(`UPDATE sends SET quantity='2' WHERE event_index=1`).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`DELETE FROM emblem_vault_contents_dirty`).run();

  const balanceUpsert = `INSERT INTO balances(balance_id,address_id,asset_id,quantity)
    VALUES(1,10,30,'1')
    ON CONFLICT(balance_id) DO UPDATE SET quantity=excluded.quantity`;
  database.prepare(balanceUpsert).run();
  database.prepare(balanceUpsert).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`DELETE FROM emblem_vault_contents_dirty`).run();
  database.prepare(`UPDATE balances SET quantity='2' WHERE balance_id=1`).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`DELETE FROM emblem_vault_contents_dirty`).run();

  const sweepUpsert = `INSERT INTO sweeps(tx_index,tx_hash,block_index,source_id,destination_id)
    VALUES(3,zeroblob(32),101,10,20)
    ON CONFLICT(tx_index) DO UPDATE SET destination_id=excluded.destination_id`;
  database.prepare(sweepUpsert).run();
  database.prepare(sweepUpsert).run();
  assert.equal(contentsDirtyCount(database), 1);
  database.prepare(`DELETE FROM emblem_vault_contents_dirty`).run();
  database.prepare(`UPDATE sweeps SET block_time=200 WHERE tx_index=3`).run();
  assert.equal(contentsDirtyCount(database), 1);
});

test("the trade queue takes many small vaults at once and a heavy one alone", async () => {
  const db = seededDatabase();
  db.exec(`
    INSERT INTO address_dictionary(address_id,address) VALUES
      (1,'0xcontract'),(2,'eth'),(3,'vault'),(4,'buyer'),(5,'seller');
    INSERT INTO asset_dictionary(asset_id,asset) VALUES(7,'CARD');
    INSERT INTO ethereum_blocks(block_number,block_time) VALUES(100,1668770000);`);
  const vault = db.prepare(`INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id,contents_asset_id,
    contents_qty,vault_kind) VALUES(1,?,3,7,1,'single')`);
  const sale = db.prepare(`INSERT INTO emblem_sales(tx_hash,log_index,contract_id,token_id,price_raw,
    token_address_id,buyer_id,seller_id,block_number) VALUES(?,?,1,?,'1000000000000000000',2,4,5,100)`);
  const sell = (token: string, times: number) => {
    vault.run(token);
    for (let i = 0; i < times; i++) sale.run(`0x${token}`, i, token);
  };
  sell("a", 2);
  sell("b", 3);
  sell("c", 1_200);
  sell("d", 1);
  const recorded = () => (db.prepare(`SELECT COUNT(*) c FROM trades WHERE asset_id=7`).get() as { c: number }).c;
  const core = {
    prepare: (sql: string) => statement(db, sql),
    batch: async (statements: { run: () => Promise<unknown> }[]) => Promise.all(statements.map((s) => s.run())),
  } as unknown as D1Database;

  assert.equal((await reconcileDirtyEmblemTrades(core)).remaining, 2);
  assert.equal(recorded(), 5);
  assert.equal((await reconcileDirtyEmblemTrades(core)).remaining, 1);
  assert.equal(recorded(), 1_205);
  assert.equal((await reconcileDirtyEmblemTrades(core)).remaining, 0);
  assert.equal(recorded(), 1_206);
  assert.deepEqual(await reconcileDirtyEmblemTrades(core), { written: 0, cleared: 0, remaining: 0 });
  db.close();
});

function statement(db: DatabaseSync, sql: string, values: (string | number)[] = []) {
  return {
    bind: (...bound: (string | number)[]) => statement(db, sql, bound),
    all: async () => ({ results: db.prepare(sql).all(...values) }),
    first: async () => db.prepare(sql).get(...values) ?? null,
    run: async () => ({ meta: { rows_written: Number(db.prepare(sql).run(...values).changes) } }),
  };
}
