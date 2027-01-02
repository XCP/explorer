import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { priceIndex } from "#api/card-market/price-index";
import { CARD_MARKET_CACHE_KEY, CARD_MARKET_SALES_CACHE_KEY, refreshCardMarket } from "#api/card-market/refresh";
import { cardMarketReport, resales, type CardSale } from "#api/card-market/report";
import { parseDigirareFill } from "#api/integrations/digirare";
import type { CardMarketReport, CardMarketSalesPlot } from "@xcp/shared/card-market";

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
    return { results: this.db.prepare(this.sql).all(...(this.values as never[])) as T[] };
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...(this.values as never[])) as T | undefined) ?? null;
  }
  async run() {
    this.db.prepare(this.sql).run(...(this.values as never[]));
  }
}

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE cache(key TEXT PRIMARY KEY,body TEXT NOT NULL,ctype TEXT,expires_at INTEGER,refreshing_until INTEGER DEFAULT 0);
    CREATE TABLE collection_membership_evidence(entity_id INTEGER,tag TEXT,source TEXT);
    CREATE TABLE entity_dictionary(entity_id INTEGER PRIMARY KEY,entity_type TEXT,entity_key TEXT);
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT);
    CREATE TABLE asset_signals(asset_id INTEGER PRIMARY KEY,supply REAL,low_quality INTEGER);
    CREATE TABLE assets(asset_id INTEGER PRIMARY KEY,issuer_id INTEGER,supply_normalized TEXT,divisible INTEGER DEFAULT 0);
    CREATE TABLE address_signals(address_id INTEGER PRIMARY KEY,is_burn INTEGER);
    CREATE INDEX idx_address_signals_burns ON address_signals(address_id) WHERE is_burn=1;
    CREATE TABLE balances(address_id INTEGER,asset_id INTEGER,quantity TEXT,utxo_address_id INTEGER);
    CREATE INDEX idx_balances_asset_quantity ON balances(asset_id,CAST(quantity AS INTEGER) DESC) WHERE CAST(quantity AS INTEGER)>0;
    CREATE UNIQUE INDEX idx_balances_address_asset ON balances(address_id,asset_id) WHERE address_id IS NOT NULL;
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT);
    CREATE TABLE prices(currency TEXT,day TEXT,usd REAL);
    CREATE TABLE tags(entity_id INTEGER,tag TEXT,source TEXT);
    CREATE TABLE trades(venue TEXT,ref TEXT,asset_id INTEGER,block_time INTEGER,quantity REAL,currency TEXT,total REAL,
      usd_value REAL,buyer_id INTEGER,seller_id INTEGER,tx_hash BLOB,sale_class TEXT);
    INSERT INTO asset_dictionary VALUES(1,'RAREPEPE'),(2,'TOKEN'),(3,'FAKED'),(4,'LOOSE'),(5,'A5');
    INSERT INTO entity_dictionary SELECT asset_id,'asset',asset FROM asset_dictionary;
    INSERT INTO collection_membership_evidence VALUES
      (1,'rare-pepe','collection'),(1,'rare-pepe','tokenscan'),(2,'rare-pepe','collection'),(3,'rare-pepe','collection');
    INSERT INTO asset_signals VALUES(1,298,0),(2,5000000,0),(3,100,1),(4,1,0);
    INSERT INTO assets(asset_id,issuer_id,supply_normalized) VALUES(5,7,'1');
    INSERT INTO address_dictionary VALUES(10,'maker'),(11,'buyer');
    INSERT INTO tags VALUES(5,'stamp','computed');
  `);
  return db;
}
const env = (db: DatabaseSync) =>
  ({
    CORE_DB: {
      prepare: (sql: string) => new Statement(db, sql),
      batch: async (statements: Statement[]) => {
        for (const statement of statements) await statement.run();
      },
    },
  }) as unknown as Parameters<typeof refreshCardMarket>[0];
const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);
const day = (at: number) => new Date(at * 1000).toISOString().slice(0, 10);

test("the report counts each single-card sale once, across venues", async () => {
  const db = database();
  db.prepare(`INSERT INTO prices VALUES('BTC',?,100000)`).run(day(now - 2 * DAY));
  const add = db.prepare(`INSERT INTO trades VALUES(?,?,?,?,?,'XCP',?,?,?,?,?,?)`);
  const sale = (ref: string, over: Partial<Record<string, unknown>> = {}) => {
    const row = {
      venue: "dex",
      asset: 1,
      at: now - 5 * DAY,
      q: 1,
      total: 10,
      usd: 50,
      b: 11,
      s: 10,
      tx: null,
      c: null,
      ...over,
    };
    add.run(
      row.venue as string,
      ref,
      row.asset as number,
      row.at as number,
      row.q as number,
      row.total as number,
      row.usd as number,
      row.b as number,
      row.s as number,
      row.tx as null,
      row.c as null,
    );
  };
  sale("plain");
  sale("two", { q: 2, usd: 300, total: 60 });
  sale("to-self", { b: 10 });
  sale("bundle", { venue: "emblem", c: "bundle" });
  sale("scam", { venue: "emblem", c: "scam_empty" });
  sale("vault", { venue: "emblem", c: "real", usd: 1_000 });
  sale("fungible", { asset: 2 });
  sale("low-quality", { asset: 3 });
  sale("not-a-card", { asset: 4 });
  // The same Digirare sale, seen on chain as a private deal.
  sale("seen-twice", { venue: "otc", c: "likely", tx: new Uint8Array(32).fill(0xab) });
  sale("stamp", { asset: 5, usd: 20 });
  const fill = {
    txid: "ab".repeat(32),
    asset: "RAREPEPE",
    buyer: "buyer",
    seller: "maker",
    sats: 1_000_000,
    confirmedAt: now - 2 * DAY,
  };
  assert.deepEqual(await refreshCardMarket(env(db), async () => [fill]), { refreshed: true });

  const read = <T>(key: string) =>
    (JSON.parse((db.prepare(`SELECT body FROM cache WHERE key=?`).get(key) as { body: string }).body) as { result: T })
      .result;
  const report = read<CardMarketReport>(CARD_MARKET_CACHE_KEY);
  assert.deepEqual(report.totals, { sales: 4, usd: 2_350, cards: 1, buyers: 1 });
  const sums = report.years.reduce((total, year) => total.map((n, i) => n + year.sales[i]!), [0, 0, 0, 0]);
  assert.deepEqual(sums, [2, 0, 1, 1]);
  assert.equal(report.recent.cards[0]?.asset, "RAREPEPE");
  assert.equal(report.recent.cards[0]?.last_usd, 1_000);
  assert.equal(report.recent.cards[0]?.change_pct, null);
  assert.equal(report.rare_pepe_editions.find((band) => band.from === 101)?.cards, 1);
  assert.equal(report.rare_pepe_editions.at(-1)?.cards, 1);
  assert.equal(report.stamps.art, 1);
  assert.equal(report.stamps.usd, 20);
  const plot = read<CardMarketSalesPlot>(CARD_MARKET_SALES_CACHE_KEY);
  assert.equal(atob(plot.points).length % 4, 0);

  assert.deepEqual(await refreshCardMarket(env(db), async () => []), { refreshed: false });
});

test("a failed build keeps the last report and waits before trying again", async () => {
  const db = database();
  db.prepare(`INSERT INTO cache VALUES(?,'{"result":"last"}','application/json',1,0)`).run(CARD_MARKET_CACHE_KEY);
  const down = async () => Promise.reject(new Error("down"));
  await assert.rejects(refreshCardMarket(env(db), down), /down/);
  assert.deepEqual(await refreshCardMarket(env(db), down), { refreshed: false });
  const row = db.prepare(`SELECT body FROM cache WHERE key=?`).get(CARD_MARKET_CACHE_KEY) as { body: string };
  assert.equal(row.body, '{"result":"last"}');
});

test("the price index follows each card's own price, not which cards sold", () => {
  const sales = [];
  // Every card doubles each quarter, while cheaper cards take over the selling.
  for (let card = 1; card <= 30; card++) {
    for (let quarter = Math.floor(card / 10); quarter < 5; quarter++) {
      sales.push({ assetId: card, quarter, usdEach: (1_000 / card ** 2) * 2 ** quarter });
    }
  }
  const index = priceIndex(sales, 4, 5);
  assert.equal(Math.round(index.get(4)!), 100);
  assert.equal(Math.round(index.get(3)!), 50);
  assert.equal(Math.round(index.get(1)! * 10), 125);
  assert.equal(priceIndex(sales, 4, 1_000).size, 0);
});

test("a resale needs the same wallet, the same card and more than a day", () => {
  const sale = (at: number, seller: number, buyer: number, usd: number, assetId = 1): CardSale => ({
    assetId,
    at,
    venue: "dex",
    currency: "XCP",
    total: 1,
    usd,
    quantity: 1,
    buyer,
    seller,
  });
  assert.deepEqual(
    resales([
      sale(0, 1, 2, 10),
      sale(1_000, 3, 4, 10, 2),
      sale(2_000, 4, 5, 90, 2),
      sale(3 * DAY, 2, 6, 15),
      sale(9 * DAY, 6, 7, 15),
    ]),
    [
      { at: 3 * DAY, profit: true },
      { at: 9 * DAY, profit: false },
    ],
  );
});

test("the spread follows each early collection through 2021 and to the past year", () => {
  const at = Date.UTC(2027, 0, 1) / 1000;
  const sale = (assetId: number, when: number, usd: number, quantity = 1): CardSale => ({
    assetId,
    at: when / 1000,
    venue: "dex",
    currency: "XCP",
    total: 1,
    usd,
    quantity,
    buyer: 1,
    seller: 2,
  });
  const { spread } = cardMarketReport({
    cards: new Map([
      [1, { asset: "FOWCARD", tags: ["force-of-will"], copies: 10, made: 10 }],
      [2, { asset: "LATER", tags: ["fake-rare"], copies: 10, made: 10 }],
    ]),
    rarePepes: [],
    sales: [
      sale(1, Date.UTC(2021, 7, 3), 100),
      sale(1, Date.UTC(2021, 7, 9), 600, 2),
      sale(1, Date.UTC(2021, 7, 20), 200),
      sale(1, Date.UTC(2021, 8, 1), 50, 0.1),
      sale(2, Date.UTC(2021, 8, 1), 900),
      sale(1, Date.UTC(2026, 5, 1), 25),
    ],
    holders: new Map(),
    bitcoin: [],
    stamps: { art: 0, makers: 0, months: [] },
    now: at,
  });
  const force = spread.collections.find(({ tag }) => tag === "force-of-will")!;
  assert.equal(spread.from, "2021-01");
  assert.deepEqual(force.months_usd, [0, 0, 0, 0, 0, 0, 0, 900, 0, 0, 0, 0]);
  assert.deepEqual(force.then, { sales: 3, typical_usd: 200 });
  assert.deepEqual(force.recent, { sales: 1, typical_usd: 25 });
  assert.ok(!spread.collections.some(({ tag }) => tag === "fake-rare"));
});

test("last year prices the same cards against 2021, whatever else sold", () => {
  const sale = (assetId: number, year: number, usd: number): CardSale => ({
    assetId,
    at: Date.UTC(year, 5, 1) / 1000,
    venue: "dex",
    currency: "XCP",
    total: 1,
    usd,
    quantity: 1,
    buyer: 1,
    seller: 2,
  });
  const ids = [1, 2, 3, 4, 5, 6, 7];
  const { last_year } = cardMarketReport({
    cards: new Map(
      ids.map((id) => [id, { asset: `CARD${id}`, tags: id < 7 ? ["rare-pepe"] : ["few"], copies: 10, made: 10 }]),
    ),
    rarePepes: [],
    sales: [
      ...[1, 2, 3, 4, 5, 7].map((id) => sale(id, 2021, 100)),
      sale(6, 2021, 90_000),
      sale(1, 2025, 50),
      ...[1, 2, 3, 4, 5, 7].map((id) => sale(id, 2026, 10)),
    ],
    holders: new Map(),
    bitcoin: [],
    stamps: { art: 0, makers: 0, months: [] },
    now: Date.UTC(2027, 2, 1) / 1000,
  });
  assert.equal(last_year.year, 2026);
  assert.deepEqual(last_year.same_cards, [{ tag: "rare-pepe", cards: 5, then_usd: 500, now_usd: 50 }]);
  assert.deepEqual(last_year.card_changes, {
    cards: 6,
    up: 0,
    change_pct: -90,
    collections: [{ tag: "rare-pepe", cards: 5, change_pct: -90 }],
  });
  const before = Object.fromEntries(last_year.cards.map((card) => [card.asset, card.before_usd]));
  assert.equal(before.CARD1, 50);
  assert.equal(before.CARD2, null);
});

test("a card is listed as still trading when it fell, still sells and is widely held", async () => {
  const db = database();
  const lastYear = new Date(now * 1000).getUTCFullYear() - 1;
  const add = db.prepare(`INSERT INTO trades VALUES('dex',?,?,?,1,'XCP',10,?,?,10,NULL,NULL)`);
  const hold = db.prepare(`INSERT INTO balances(address_id,asset_id,quantity,utxo_address_id) VALUES(?,?,?,?)`);
  db.exec(`UPDATE asset_signals SET supply=200,low_quality=0; INSERT INTO address_signals VALUES(900,1)`);
  // RAREPEPE is spread out, FAKED sits mostly in one wallet, and TOKEN held its price.
  for (const [asset, nowUsd] of [
    [1, 90],
    [2, 1_500],
    [3, 90],
  ] as const) {
    for (let i = 0; i < 10; i++) add.run(`then${asset}-${i}`, asset, Date.UTC(2021, 5, 1 + i) / 1000, 2_000, 100 + i);
    for (let i = 0; i < 5; i++)
      add.run(`now${asset}-${i}`, asset, Date.UTC(lastYear, 5, 1 + i) / 1000, nowUsd, 100 + i);
    for (let i = 0; i < 99; i++) hold.run(1_000 + i, asset, "1", null);
    hold.run(null, asset, asset === 3 ? "100" : "1", 2_000);
    hold.run(900, asset, "500", null);
  }
  await refreshCardMarket(env(db), async () => []);
  const row = db.prepare(`SELECT body FROM cache WHERE key=?`).get(CARD_MARKET_CACHE_KEY) as { body: string };
  const report = (JSON.parse(row.body) as { result: CardMarketReport }).result;
  assert.deepEqual(report.last_year.still_trading, [
    { asset: "RAREPEPE", wallets: 100, sales: 5, then_usd: 2_000, now_usd: 90 },
  ]);
});

test("a Digirare sale counts once confirmed and is refused when malformed", () => {
  const row = { txid: "a", asset: "X", buyer: "b", seller: "s", price_sats: 1, confirmed_at: 5 };
  assert.equal(parseDigirareFill(row)?.confirmedAt, 5);
  assert.equal(parseDigirareFill({ ...row, confirmed_at: null }), null);
  assert.throws(() => parseDigirareFill({ ...row, price_sats: "1" }));
});

test("a mostly burned issue counts by the copies left, and keeps how many were made", async () => {
  const db = database();
  db.exec(`
    INSERT INTO prices VALUES('BTC','${day(now - 2 * DAY)}',100000);
    INSERT INTO assets(asset_id,issuer_id,divisible) VALUES(1,7,1),(2,7,0);
    INSERT INTO address_signals VALUES(20,1),(21,0);
    INSERT INTO balances(address_id,asset_id,quantity) VALUES(20,2,'4999800'),(21,2,'50'),(20,1,'9800000000');
  `);
  const add = db.prepare(`INSERT INTO trades VALUES('dex',?,?,?,1,'XCP',10,50,11,10,NULL,NULL)`);
  add.run("a", 1, now - 5 * DAY);
  add.run("b", 2, now - 5 * DAY);
  await refreshCardMarket(env(db), async () => []);
  const row = db.prepare(`SELECT body FROM cache WHERE key=?`).get(CARD_MARKET_CACHE_KEY) as { body: string };
  const report = (JSON.parse(row.body) as { result: CardMarketReport }).result;
  const left = Object.fromEntries(report.recent.cards.map((card) => [card.asset, [card.copies, card.made]]));
  assert.deepEqual(left, { RAREPEPE: [200, 298], TOKEN: [200, 5_000_000] });
});
