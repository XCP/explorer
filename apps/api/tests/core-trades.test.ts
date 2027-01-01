import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Env } from "#api/env";
import {
  SCARCE_TRADES_SQL,
  buildTrades,
  DISPENSE_TRADE_LEGS_SQL,
  DISPENSE_TRADES_SQL,
  SWAPBOT_TRADE_LEGS_SQL,
  SWAPBOT_TRADES_SQL,
  coreDexTradesSql,
  emblemTradesSql,
} from "#api/indexer/trades";
import { FIRSTS_CATALOG } from "#api/queries/firsts";
import { listTrades, tradeVenueStats, tradeVenueStatsSql } from "#api/queries/trades";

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
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
  async run() {
    const { changes } = this.db.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes, rows_written: changes } };
  }
}

function d1(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Statement(db, sql),
    batch: (statements: Statement[]) => Promise.all(statements.map((statement) => statement.run())),
  } as unknown as D1Database;
}

function coreDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync("migrations-core").sort()) {
    if (name.endsWith(".sql")) db.exec(readFileSync(`migrations-core/${name}`, "utf8"));
  }
  return db;
}

test("Tokenly Swapbot matcher accepts documented mechanical returns and withholds ambiguous outputs", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE tokenly_swapbots(
      address TEXT PRIMARY KEY,active_from_block INTEGER,active_to_block INTEGER,
      match_window_blocks INTEGER);
    CREATE TABLE tokenly_swapbot_inputs(address TEXT,asset TEXT,PRIMARY KEY(address,asset));
    CREATE TABLE sends(
      event_index INTEGER PRIMARY KEY,tx_hash BLOB,block_index INTEGER,block_time INTEGER,
      source_id INTEGER,destination_id INTEGER,asset_id INTEGER,quantity_normalized TEXT);
    CREATE TABLE trades(
      venue TEXT,ref TEXT,asset_id INTEGER,block_time INTEGER,block_index INTEGER,quantity REAL,
      currency TEXT,total REAL,price REAL GENERATED ALWAYS AS (total/quantity) VIRTUAL,usd_value REAL,
      buyer_id INTEGER,seller_id INTEGER,tx_hash BLOB,external_tx_hash TEXT,sale_class TEXT,
      PRIMARY KEY(venue,ref));
    CREATE TABLE trade_legs(venue TEXT,trade_ref TEXT,leg_index INTEGER,asset_id INTEGER,quantity REAL,
      PRIMARY KEY(venue,trade_ref,leg_index));
    INSERT INTO asset_dictionary VALUES(1,'BITCRYSTALS'),(2,'CARD');
    INSERT INTO address_dictionary VALUES(1,'bot'),(2,'buyer');
    INSERT INTO tokenly_swapbots VALUES('bot',100,200,12);
    INSERT INTO tokenly_swapbot_inputs VALUES('bot','BITCRYSTALS');
    INSERT INTO sends VALUES
      (10,x'10',110,1000,2,1,1,'250'),
      (11,x'11',113,1100,1,2,2,'1'),
      (20,x'20',120,1200,2,1,1,'300'),
      (21,x'21',121,1210,2,1,1,'400'),
      (22,x'22',123,1300,1,2,2,'1');
  `);
  db.exec(SWAPBOT_TRADES_SQL);
  db.exec(SWAPBOT_TRADE_LEGS_SQL);
  assert.deepEqual(
    db
      .prepare(`SELECT venue,ref,asset_id,quantity,currency,total,buyer_id,seller_id,sale_class FROM trades`)
      .all()
      .map((row) => ({ ...row })),
    [
      {
        venue: "tokenly_swapbot",
        ref: "10",
        asset_id: 2,
        quantity: 1,
        currency: "BITCRYSTALS",
        total: 250,
        buyer_id: 2,
        seller_id: 1,
        sale_class: "single",
      },
    ],
  );
  assert.deepEqual(
    db
      .prepare(`SELECT venue,trade_ref,leg_index,asset_id,quantity FROM trade_legs`)
      .all()
      .map((row) => ({ ...row })),
    [{ venue: "tokenly_swapbot", trade_ref: "10", leg_index: 11, asset_id: 2, quantity: 1 }],
  );
});

test("compact trades restore public identities, filters, and venue totals", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE telegram_imports(sha256 TEXT PRIMARY KEY,chat_url TEXT);
    CREATE TABLE telegram_sales(chat_id TEXT,message_id INTEGER,chat_name TEXT,import_sha256 TEXT);
    CREATE TABLE tokenly_swapbots(address TEXT PRIMARY KEY,bot_slug TEXT,evidence_url TEXT);
    CREATE TABLE asset_signals(asset_id INTEGER PRIMARY KEY,low_quality INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE trades(
      venue TEXT,ref TEXT,asset_id INTEGER,block_time INTEGER,block_index INTEGER,quantity REAL,
      currency TEXT,total REAL,price REAL GENERATED ALWAYS AS (total/quantity) VIRTUAL,usd_value REAL,
      buyer_id INTEGER,seller_id INTEGER,tx_hash BLOB,external_tx_hash TEXT,sale_class TEXT,PRIMARY KEY(venue,ref)
    );
    CREATE TABLE trade_legs(
      venue TEXT,trade_ref TEXT,leg_index INTEGER,asset_id INTEGER,quantity REAL,
      PRIMARY KEY(venue,trade_ref,leg_index));
    CREATE TABLE prices(day TEXT,currency TEXT,usd REAL,source TEXT,observed_day TEXT,PRIMARY KEY(day,currency));
    INSERT INTO asset_dictionary VALUES(1,'XCP'),(2,'RAREPEPE');
    INSERT INTO address_dictionary VALUES(1,'buyer'),(2,'seller');
    INSERT INTO trades(venue,ref,asset_id,block_time,block_index,quantity,currency,total,usd_value,buyer_id,seller_id,tx_hash)
      VALUES('dispense','1',1,20,10,2,'BTC',0.5,30000,1,2,x'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    INSERT INTO trades(venue,ref,asset_id,block_time,block_index,quantity,currency,total,usd_value,external_tx_hash)
      VALUES('emblem','2',2,10,9,1,'ETH',3,6000,'ethereum-hash');
    INSERT INTO prices VALUES('1970-01-01','BTC',60000,'coinbase','1970-01-01');
  `);

  const rows = (await listTrades(d1(db), { asset: "xcp", limit: 10, offset: 0 })).map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    {
      venue: "dispense",
      ref: "1",
      asset: "XCP",
      block_time: 20,
      block_index: 10,
      quantity: 2,
      currency: "BTC",
      total: 0.5,
      price: 0.25,
      usd_value: 30000,
      usd_basis: "execution_day",
      usd_source: "coinbase",
      usd_price_day: "1970-01-01",
      usd_observed_day: "1970-01-01",
      low_quality: 0,
      buyer: "buyer",
      seller: "seller",
      tx_hash: "a".repeat(64),
      sale_class: null,
      leg_count: 1,
      source_name: null,
      source_url: null,
    },
  ]);
  assert.deepEqual(
    (await tradeVenueStats(d1(db))).map((row) => ({ ...row })),
    [
      {
        venue: "dispense",
        trades: 1,
        assets: 1,
        last_time: 20,
        usd_known: 30000,
        usd_unpriced_trades: 0,
        low_quality_trades: 0,
      },
      {
        venue: "emblem",
        trades: 1,
        assets: 1,
        last_time: 10,
        usd_known: 6000,
        usd_unpriced_trades: 0,
        low_quality_trades: 0,
      },
    ],
  );
});

test("recent trades do not substitute a current quote for execution-day USD", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE telegram_imports(sha256 TEXT PRIMARY KEY,chat_url TEXT);
    CREATE TABLE telegram_sales(chat_id TEXT,message_id INTEGER,chat_name TEXT,import_sha256 TEXT);
    CREATE TABLE tokenly_swapbots(address TEXT PRIMARY KEY,bot_slug TEXT,evidence_url TEXT);
    CREATE TABLE asset_signals(asset_id INTEGER PRIMARY KEY,low_quality INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE trades(
      venue TEXT,ref TEXT,asset_id INTEGER,block_time INTEGER,block_index INTEGER,quantity REAL,
      currency TEXT,total REAL,price REAL GENERATED ALWAYS AS (total/quantity) VIRTUAL,usd_value REAL,
      buyer_id INTEGER,seller_id INTEGER,tx_hash BLOB,external_tx_hash TEXT,sale_class TEXT,PRIMARY KEY(venue,ref));
    CREATE TABLE trade_legs(venue TEXT,trade_ref TEXT,leg_index INTEGER,asset_id INTEGER,quantity REAL,
      PRIMARY KEY(venue,trade_ref,leg_index));
    CREATE TABLE prices(day TEXT,currency TEXT,usd REAL,source TEXT,observed_day TEXT,PRIMARY KEY(day,currency));
    INSERT INTO asset_dictionary VALUES(1,'CARD');
    INSERT INTO prices VALUES(date('now'),'XCP',1.5,'current_quote',date('now'));
    INSERT INTO trades(venue,ref,asset_id,block_time,block_index,quantity,currency,total)
      VALUES('dex','recent',1,unixepoch('now','-1 day'),1,1,'XCP',125);
  `);
  const [row] = await listTrades(d1(db), { asset: "CARD", limit: 1, offset: 0 });
  assert.equal(row.usd_value, null);
});

test("compact venue builders preserve canonical identities and bundled Emblem sales", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE telegram_imports(sha256 TEXT PRIMARY KEY,chat_url TEXT);
    CREATE TABLE telegram_sales(chat_id TEXT,message_id INTEGER,chat_name TEXT,import_sha256 TEXT);
    CREATE TABLE tokenly_swapbots(address TEXT PRIMARY KEY,bot_slug TEXT,evidence_url TEXT);
    CREATE TABLE assets(asset_id INTEGER PRIMARY KEY,divisible INTEGER);
    CREATE TABLE asset_signals(asset_id INTEGER PRIMARY KEY,low_quality INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE prices(day TEXT,currency TEXT,usd REAL,PRIMARY KEY(day,currency));
    CREATE TABLE order_matches(
      tx0_hash BLOB,tx1_hash BLOB,tx0_address_id INTEGER,tx1_address_id INTEGER,
      forward_asset_id INTEGER,forward_quantity TEXT,backward_asset_id INTEGER,backward_quantity TEXT,
      block_index INTEGER,block_time INTEGER,status TEXT);
    CREATE TABLE transactions(tx_index INTEGER PRIMARY KEY,tx_hash BLOB);
    CREATE TABLE transaction_outputs(
      tx_index INTEGER,out_index INTEGER,block_index INTEGER,destination_id INTEGER,btc_amount TEXT);
    CREATE TABLE dispenses(
      event_index INTEGER,tx_index INTEGER,dispense_index INTEGER,asset_id INTEGER,block_time INTEGER,block_index INTEGER,
      dispense_quantity_normalized TEXT,btc_amount TEXT,destination_id INTEGER,source_id INTEGER,tx_hash BLOB,quote_sats REAL);
    CREATE TABLE emblem_sales(
      tx_hash TEXT,log_index INTEGER,contract_id INTEGER,token_id TEXT,price_raw TEXT,
      token_address_id INTEGER,buyer_id INTEGER,seller_id INTEGER,block_number INTEGER);
    CREATE TABLE ethereum_blocks(block_number INTEGER PRIMARY KEY,block_time INTEGER);
    CREATE TABLE emblem_vaults(
      token_id TEXT,contract_id INTEGER,contents_asset_id INTEGER,contents_qty REAL,vault_kind TEXT,
      cracked_at INTEGER,is_scam_shell INTEGER,btc_address_id INTEGER,is_dump INTEGER DEFAULT 0);
    CREATE TABLE scarce_city_sales(asset_id INTEGER,sold_at INTEGER,price_btc REAL);
    CREATE TABLE trades(
      venue TEXT,ref TEXT,asset_id INTEGER,block_time INTEGER,block_index INTEGER,quantity REAL,
      currency TEXT,total REAL,price REAL GENERATED ALWAYS AS (total/quantity) VIRTUAL,usd_value REAL,
      buyer_id INTEGER,seller_id INTEGER,tx_hash BLOB,external_tx_hash TEXT,sale_class TEXT,
      PRIMARY KEY(venue,ref));
    CREATE TABLE trade_legs(
      venue TEXT,trade_ref TEXT,leg_index INTEGER,asset_id INTEGER,quantity REAL,
      PRIMARY KEY(venue,trade_ref,leg_index));
    INSERT INTO asset_dictionary VALUES(1,'XCP'),(2,'BTC'),(3,'CARD'),(4,'OTHER');
    INSERT INTO assets VALUES(3,0);
    INSERT INTO address_dictionary VALUES
      (1,'buyer'),(2,'seller'),(3,'0xcontract'),(4,'eth'),(5,'btc-vault');
    INSERT INTO order_matches VALUES(
      x'${"11".repeat(32)}',x'${"22".repeat(32)}',1,2,1,'100000000',3,'2',100,1000,'completed');
    INSERT INTO transactions VALUES(9,x'${"33".repeat(32)}');
    INSERT INTO transaction_outputs VALUES(9,0,101,2,'50000000');
    INSERT INTO dispenses(event_index,tx_index,dispense_index,asset_id,block_time,block_index,dispense_quantity_normalized,btc_amount,destination_id,source_id,tx_hash) VALUES(77,9,0,3,1001,101,'4','50000000',1,2,x'${"33".repeat(32)}');
    INSERT INTO transactions VALUES(10,x'${"44".repeat(32)}');
    INSERT INTO transaction_outputs VALUES(10,1,102,2,'60000000');
    INSERT INTO dispenses(event_index,tx_index,dispense_index,asset_id,block_time,block_index,dispense_quantity_normalized,btc_amount,destination_id,source_id,tx_hash) VALUES
      (78,10,0,3,1002,102,'1','60000000',1,2,x'${"44".repeat(32)}'),
      (79,10,1,4,1002,102,'2','60000000',1,2,x'${"44".repeat(32)}');
    INSERT INTO transactions VALUES(11,x'${"55".repeat(32)}');
    INSERT INTO dispenses(event_index,tx_index,dispense_index,asset_id,block_time,block_index,dispense_quantity_normalized,btc_amount,destination_id,source_id,tx_hash) VALUES
      (80,11,0,3,1003,103,'3','70000000',1,2,x'${"55".repeat(32)}'),
      (81,11,1,4,1003,103,'5','70000000',1,2,x'${"55".repeat(32)}');
    INSERT INTO emblem_sales VALUES
      ('0xeth',9,3,'7','1000000000000000000',4,1,2,16000000),
      ('0xeth',9,3,'8','2000000000000000000',4,1,2,16000000),
      ('0xeth',9,3,'9','3000000000000000000',4,1,2,16000000);
    INSERT INTO ethereum_blocks VALUES(16000000,1668770000);
    INSERT INTO emblem_vaults VALUES
      ('7',3,3,1,'single',NULL,0,5,0),('8',3,3,1,'single',NULL,0,5,0),
      ('9',3,3,1,'single',NULL,0,5,1);
    INSERT INTO scarce_city_sales VALUES(3,2000,0.25);
  `);
  // Allocated legs: a bundle payment appears once in the parent trade.
  db.exec(
    `UPDATE dispenses SET quote_sats=CAST(btc_amount AS REAL)/(SELECT COUNT(*) FROM dispenses sibling WHERE sibling.tx_index=dispenses.tx_index)`,
  );
  db.prepare(coreDexTradesSql()).run(0, 200);
  db.prepare(DISPENSE_TRADES_SQL).run(0, 200);
  db.prepare(DISPENSE_TRADE_LEGS_SQL).run(0, 200);
  db.prepare(emblemTradesSql("")).run();
  db.prepare(SCARCE_TRADES_SQL).run();
  assert.equal(db.prepare(coreDexTradesSql()).run(0, 200).changes, 0);
  assert.equal(db.prepare(DISPENSE_TRADES_SQL).run(0, 200).changes, 0);
  assert.equal(db.prepare(DISPENSE_TRADE_LEGS_SQL).run(0, 200).changes, 0);
  assert.equal(db.prepare(emblemTradesSql("")).run().changes, 0);
  assert.equal(db.prepare(SCARCE_TRADES_SQL).run().changes, 0);
  assert.deepEqual(
    { ...db.prepare(`SELECT asset_id,sale_class FROM trades WHERE venue='emblem' AND ref LIKE '%_9'`).get() },
    { asset_id: null, sale_class: "scam_dump" },
  );
  assert.deepEqual(
    db
      .prepare(`SELECT venue,ref,asset_id,quantity,currency,total FROM trades ORDER BY venue,ref`)
      .all()
      .map((row) => ({ ...row })),
    [
      {
        venue: "dex",
        ref: `${"11".repeat(32)}_${"22".repeat(32)}`,
        asset_id: 3,
        quantity: 2,
        currency: "XCP",
        total: 1,
      },
      { venue: "dispense", ref: `${"33".repeat(32)}:0`, asset_id: 3, quantity: 4, currency: "BTC", total: 0.5 },
      {
        venue: "dispense",
        ref: `${"44".repeat(32)}:1`,
        asset_id: null,
        quantity: null,
        currency: "BTC",
        total: 0.6,
      },
      {
        venue: "dispense",
        ref: `${"55".repeat(32)}:e80`,
        asset_id: null,
        quantity: null,
        currency: "BTC",
        total: 0.7,
      },
      { venue: "emblem", ref: "0xeth_9_0xcontract_7", asset_id: 3, quantity: 1, currency: "ETH", total: 1 },
      { venue: "emblem", ref: "0xeth_9_0xcontract_8", asset_id: 3, quantity: 1, currency: "ETH", total: 2 },
      { venue: "emblem", ref: "0xeth_9_0xcontract_9", asset_id: null, quantity: 1, currency: "ETH", total: 3 },
      { venue: "scarce.city", ref: "CARD_2000", asset_id: 3, quantity: 1, currency: "BTC", total: 0.25 },
    ],
  );
  assert.deepEqual(
    db
      .prepare(
        `SELECT leg_index,asset_id,quantity FROM trade_legs
         WHERE venue='dispense' AND trade_ref=? ORDER BY leg_index`,
      )
      .all(`${"44".repeat(32)}:1`)
      .map((row) => ({ ...row })),
    [
      { leg_index: 0, asset_id: 3, quantity: 1 },
      { leg_index: 1, asset_id: 4, quantity: 2 },
    ],
  );
  assert.deepEqual(
    db
      .prepare(
        `SELECT leg_index,asset_id,quantity FROM trade_legs
         WHERE venue='dispense' AND trade_ref=? ORDER BY leg_index`,
      )
      .all(`${"55".repeat(32)}:e80`)
      .map((row) => ({ ...row })),
    [
      { leg_index: 0, asset_id: 3, quantity: 3 },
      { leg_index: 1, asset_id: 4, quantity: 5 },
    ],
  );
  // A vault can be classified as a dump after its sales were first projected.
  // Reconciliation must remove the asset attribution instead of preserving stale
  // buyers, volume, and Rating evidence.
  db.prepare(`UPDATE emblem_vaults SET is_dump=1 WHERE token_id='7' AND contract_id=3`).run();
  db.prepare(emblemTradesSql("AND sale.contract_id=3 AND sale.token_id='7'")).run();
  assert.deepEqual(
    { ...db.prepare(`SELECT asset_id,sale_class FROM trades WHERE venue='emblem' AND ref LIKE '%_7'`).get() },
    { asset_id: null, sale_class: "scam_dump" },
  );
});

test("trade identity migration replaces source-local and lossy references", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT);
    CREATE TABLE telegram_imports(sha256 TEXT PRIMARY KEY,chat_url TEXT);
    CREATE TABLE telegram_sales(chat_id TEXT,message_id INTEGER,chat_name TEXT,import_sha256 TEXT);
    CREATE TABLE tokenly_swapbots(address TEXT PRIMARY KEY,bot_slug TEXT,evidence_url TEXT);
    CREATE TABLE dispenses(event_index INTEGER,dispense_id INTEGER);
    CREATE TABLE emblem_sales(tx_hash TEXT,log_index INTEGER,contract_id INTEGER,token_id TEXT);
    CREATE TABLE trades(venue TEXT,ref TEXT,asset_id INTEGER,PRIMARY KEY(venue,ref));
    INSERT INTO address_dictionary VALUES(3,'0xcontract');
    INSERT INTO dispenses VALUES(77,9001);
    INSERT INTO emblem_sales VALUES('0xeth',9,3,'7'),('0xeth',9,3,'8');
    INSERT INTO trades(venue,ref) VALUES('dispense','9001'),('emblem','0xeth_9');
  `);
  db.exec(readFileSync("migrations-core/0020_trade_identities.sql", "utf8"));
  assert.deepEqual(
    db
      .prepare(`SELECT venue,ref FROM trades ORDER BY venue`)
      .all()
      .map((row) => ({ ...row })),
    [
      { venue: "dispense", ref: "77" },
      { venue: "emblem", ref: "0xeth_9_0xcontract_7" },
    ],
  );
});

test("trade signal triggers tolerate repeated assets inside a parent upsert", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE asset_signal_dirty(asset_id INTEGER PRIMARY KEY);
    CREATE TABLE trades(
      venue TEXT,ref TEXT,asset_id INTEGER,block_time INTEGER,total REAL,usd_value REAL,
      buyer_id INTEGER,seller_id INTEGER,sale_class TEXT,PRIMARY KEY(venue,ref)
    );
    CREATE TRIGGER asset_signal_dirty_trade_insert AFTER INSERT ON trades
    WHEN NEW.asset_id IS NOT NULL BEGIN
      INSERT OR IGNORE INTO asset_signal_dirty(asset_id) VALUES(NEW.asset_id);
    END;
    CREATE TRIGGER asset_signal_dirty_trade_update AFTER UPDATE ON trades
    WHEN OLD.asset_id IS NOT NEW.asset_id OR OLD.block_time IS NOT NEW.block_time
      OR OLD.total IS NOT NEW.total OR OLD.usd_value IS NOT NEW.usd_value
      OR OLD.buyer_id IS NOT NEW.buyer_id OR OLD.seller_id IS NOT NEW.seller_id
      OR OLD.sale_class IS NOT NEW.sale_class BEGIN
      INSERT OR IGNORE INTO asset_signal_dirty(asset_id) SELECT OLD.asset_id WHERE OLD.asset_id IS NOT NULL;
      INSERT OR IGNORE INTO asset_signal_dirty(asset_id) SELECT NEW.asset_id WHERE NEW.asset_id IS NOT NULL;
    END;
    CREATE TRIGGER asset_signal_dirty_trade_delete AFTER DELETE ON trades
    WHEN OLD.asset_id IS NOT NULL BEGIN
      INSERT OR IGNORE INTO asset_signal_dirty(asset_id) VALUES(OLD.asset_id);
    END;
  `);
  db.exec(readFileSync("migrations-core/0066_trade_signal_trigger_conflicts.sql", "utf8"));
  db.exec(`
    INSERT INTO trades(venue,ref,asset_id,sale_class) VALUES
      ('emblem','one',7,'real'),('emblem','two',7,'real')
    ON CONFLICT(venue,ref) DO UPDATE SET sale_class=excluded.sale_class;
  `);
  assert.deepEqual(
    db
      .prepare(`SELECT asset_id FROM asset_signal_dirty`)
      .all()
      .map((row) => ({ ...row })),
    [{ asset_id: 7 }],
  );
});

test("tradeVenueStats filters all four low-quality paths and seeks lowq sets via covering indexes", async () => {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync("migrations-core")
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(`migrations-core/${name}`, "utf8"));
  }
  db.exec(`
    INSERT INTO asset_dictionary(asset_id,asset) VALUES (101,'GOOD'),(102,'BADASSET'),(103,'BADCURR'),(104,'BADLEG');
    INSERT INTO asset_signals(asset_id,low_quality) VALUES (101,0),(102,1),(103,1),(104,1);
    INSERT INTO trades(venue,ref,asset_id,block_time,block_index,quantity,currency,total,usd_value,buyer_id,seller_id,sale_class) VALUES
      ('dex','clean',101,100,10,1,'XCP',10,100,1,2,'single'),
      ('dex','bad-asset',102,101,10,1,'XCP',10,50,1,2,'single'),
      ('dex','bad-curr',101,102,10,1,'BADCURR',10,40,1,2,'single'),
      ('dex','scam',101,103,10,1,'XCP',10,30,1,2,'scam_empty'),
      ('dex','bad-bundle',101,104,10,1,'XCP',10,20,1,2,'bundle');
    INSERT INTO trade_legs(venue,trade_ref,leg_index,asset_id,quantity) VALUES ('dex','bad-bundle',0,104,1);
  `);

  assert.deepEqual(
    (await tradeVenueStats(d1(db), false)).map((row) => ({ ...row })),
    [
      {
        venue: "dex",
        trades: 1,
        assets: 1,
        last_time: 100,
        usd_known: 100,
        usd_unpriced_trades: 0,
        low_quality_trades: 0,
      },
    ],
  );
  assert.deepEqual(
    (await tradeVenueStats(d1(db), true)).map((row) => ({ ...row })),
    [
      {
        venue: "dex",
        trades: 5,
        assets: 2,
        last_time: 104,
        usd_known: 240,
        usd_unpriced_trades: 0,
        low_quality_trades: 4,
      },
    ],
  );

  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${tradeVenueStatsSql(false)}`).all() as { detail: string }[]).map(
    (row) => row.detail,
  );
  assert.ok(
    plan.some((line) => line.includes("SEARCH leg USING COVERING INDEX idx_trade_legs_asset (asset_id=?)")),
    `expected covering index seek on trade_legs, got:\n${plan.join("\n")}`,
  );
  assert.ok(
    !plan.some((line) => line.includes("CORRELATED")),
    `expected no correlated EXISTS per trade row, got:\n${plan.join("\n")}`,
  );
  assert.ok(
    !plan.some((line) => line.includes("SCAN dictionary")),
    `expected PK lookup on asset_dictionary, not full scan, got:\n${plan.join("\n")}`,
  );
});

/** One XCP seller and one BTC seller, in both match orientations. Neither asset has an issuance. */
function seedNativePairs(db: DatabaseSync): void {
  const id = (asset: string) =>
    Number(db.prepare(`SELECT asset_id FROM asset_dictionary WHERE asset=?`).get(asset)?.asset_id);
  db.exec(`INSERT INTO blocks(block_index,block_hash,block_time) VALUES(981069,randomblob(32),1797861792);
    INSERT INTO address_dictionary(address_id,address) VALUES(901,'maker'),(902,'taker');`);
  const match =
    db.prepare(`INSERT INTO order_matches(tx0_index,tx1_index,tx0_hash,tx1_hash,tx0_address_id,tx1_address_id,
      forward_asset_id,forward_quantity,backward_asset_id,backward_quantity,block_index,block_time,status)
    VALUES(?,?,?,?,901,902,?,?,?,?,981069,1797861792,'completed')`);
  const hash = (byte: number) => new Uint8Array(32).fill(byte);
  match.run(1, 2, hash(1), hash(2), id("BTC"), "834559", id("XCP"), "16299980469");
  match.run(3, 4, hash(3), hash(4), id("XCP"), "16299980469", id("BTC"), "834559");
}

const nativeTrades = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT asset.asset,trade.quantity,trade.currency,trade.total,trade.price FROM trades trade
       JOIN asset_dictionary asset USING(asset_id) WHERE venue='dex' ORDER BY ref`,
    )
    .all()
    .map((row) => ({ ...row }));

const NATIVE_TRADES = [
  { asset: "XCP", quantity: 162.99980469, currency: "BTC", total: 0.00834559, price: 0.00834559 / 162.99980469 },
  { asset: "BTC", quantity: 0.00834559, currency: "XCP", total: 162.99980469, price: 162.99980469 / 0.00834559 },
];

test("XCP and BTC sold on the DEX are recorded in whole units", () => {
  const db = coreDatabase();
  seedNativePairs(db);
  db.prepare(coreDexTradesSql()).run(0, 981069);
  assert.deepEqual(nativeTrades(db), NATIVE_TRADES);
  db.close();
});

test("the periodic DEX reconcile corrects stored quantities once and keeps their USD value", async () => {
  const db = coreDatabase();
  seedNativePairs(db);
  db.prepare(coreDexTradesSql()).run(0, 981069);
  db.exec(`UPDATE trades SET quantity=quantity*1e8,usd_value=375.5;
    INSERT INTO core_state(key,value) VALUES('trades_cur_dex','981069'),
      ('trades_dex_reconcile_block','750000'),('trades_dex_reconcile_run_block','981000');`);
  const env = { CORE_DB: d1(db) } as unknown as Env;

  assert.equal((await buildTrades(env)).writes.dex_reconcile, 2);
  assert.deepEqual(nativeTrades(db), NATIVE_TRADES);
  assert.deepEqual(
    db
      .prepare(`SELECT DISTINCT usd_value FROM trades`)
      .all()
      .map((row) => row.usd_value),
    [375.5],
  );

  db.exec(`UPDATE core_state SET value='750000' WHERE key='trades_dex_reconcile_block';
    UPDATE core_state SET value='981000' WHERE key='trades_dex_reconcile_run_block'`);
  assert.equal((await buildTrades(env)).writes.dex_reconcile, 0);
  db.close();
});

test("the periodic DEX reconcile starts over once it has reached the tip", async () => {
  const db = coreDatabase();
  db.exec(`INSERT INTO blocks(block_index,block_hash,block_time) VALUES(300000,randomblob(32),1)`);
  const env = { CORE_DB: d1(db) } as unknown as Env;
  const reached: number[] = [];
  for (const tip of [300_000, 300_006, 300_012, 300_018]) {
    db.exec(`INSERT OR IGNORE INTO blocks(block_index,block_hash,block_time) VALUES(${tip},randomblob(32),1)`);
    await buildTrades(env);
    reached.push(
      Number(db.prepare(`SELECT value FROM core_state WHERE key='trades_dex_reconcile_block'`).get()?.value),
    );
  }
  assert.deepEqual(reached, [250_000, 300_006, 250_000, 300_018]);
  db.close();
});

test("exchanging BTC for XCP is not an asset-sale price milestone", async () => {
  const db = coreDatabase();
  db.exec(`INSERT INTO asset_dictionary(asset_id,asset) VALUES(901,'CARD');
    INSERT INTO trades(venue,ref,asset_id,block_time,block_index,quantity,currency,total,tx_hash) VALUES
      ('dex','native',(SELECT asset_id FROM asset_dictionary WHERE asset='BTC'),100,10,0.1,'XCP',500,randomblob(32)),
      ('dex','card',901,200,20,1,'XCP',1500,randomblob(32))`);
  const first = FIRSTS_CATALOG.find((entry) => entry.key === "sale_1000_xcp");
  assert.equal(db.prepare(first!.sql).get()?.ref, "CARD");
  db.close();
});

test("a currency filter reads only that currency, known or not", async () => {
  const db = coreDatabase();
  db.exec(`INSERT INTO trades(venue,ref,block_time,block_index,quantity,currency,total) VALUES
    ('dispense','a',100,1,1,'BTC',1),('dex','b',200,2,1,'XCP',1),('dex','c',300,3,1,'RARECOIN',1),
    ('otc','d',300,3,1,'RARECOIN',1),('dex','e',400,4,1,'RARECOIN',1)`);
  const plans: string[] = [];
  const database = {
    prepare(sql: string) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
      return {
        bind(...values: string[]) {
          plans.push(
            plan
              .all(...values)
              .map((row) => row.detail)
              .join("\n"),
          );
          return new Statement(db, sql).bind(...values);
        },
      };
    },
  } as unknown as D1Database;
  const refs = async (filter: { venue?: string; currency: string }) =>
    (await listTrades(database, { ...filter, limit: 10, offset: 0 })).map((row) => row.ref);

  assert.deepEqual(await refs({ currency: "rarecoin" }), ["e", "c", "d"]);
  assert.deepEqual(await refs({ currency: "nosuchcoin" }), []);
  assert.deepEqual(await refs({ venue: "dex", currency: "BTC" }), []);
  assert.match(plans[1], /SEARCH trade USING INDEX \w+ \(currency=\?\)/);
  assert.match(plans[2], /SEARCH trade USING INDEX \w+ \(venue=\? AND currency=\?\)/);
  db.close();
});
