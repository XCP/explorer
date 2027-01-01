import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { editionContractsKnown, rememberEditionContracts } from "#api/indexer/emblem-editions";
import { classifyVaults } from "#api/indexer/vault-contents";

class Statement {
  private args: unknown[] = [];
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}
  bind(...args: unknown[]) {
    this.args = args;
    return this;
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.args) as T | undefined) ?? null;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.args) as T[] };
  }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.args);
    return { meta: { rows_written: result.changes } };
  }
}

const d1 = (db: DatabaseSync): D1Database =>
  ({
    prepare: (sql: string) => new Statement(db, sql),
    batch: async (statements: Statement[]) => Promise.all(statements.map((statement) => statement.run())),
  }) as unknown as D1Database;

const SALE_TABLES = `
    CREATE TABLE assets(asset_id INTEGER PRIMARY KEY,divisible INTEGER);
    CREATE TABLE emblem_sales(contract_id INTEGER,token_id TEXT,block_number INTEGER);
    CREATE TABLE ethereum_blocks(block_number INTEGER PRIMARY KEY,block_time INTEGER);
    CREATE TABLE ledger_events(
      event_index INTEGER PRIMARY KEY,direction INTEGER,block_index INTEGER,address_id INTEGER,
      asset_id INTEGER,quantity TEXT);
    CREATE INDEX idx_ledger_address_page ON ledger_events(address_id,block_index DESC,event_index DESC);`;

test("vault classification derives compact identities, contents, and crack recipient", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE blocks(block_index INTEGER PRIMARY KEY,block_time INTEGER);
    ${SALE_TABLES}
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE emblem_vaults(
      contract_id INTEGER,token_id TEXT,btc_address_id INTEGER,contents_asset_id INTEGER,contents_qty REAL,
      vault_kind TEXT,funded INTEGER DEFAULT 0,cracked_at INTEGER,cracker_address_id INTEGER,
      classified INTEGER DEFAULT 0,PRIMARY KEY(contract_id,token_id));
    CREATE TABLE emblem_vault_contents_dirty(
      contract_id INTEGER,token_id TEXT,PRIMARY KEY(contract_id,token_id)) WITHOUT ROWID;
    CREATE TABLE sends(
      event_index INTEGER,source_id INTEGER,destination_id INTEGER,source_address_id INTEGER,
      destination_address_id INTEGER,asset_id INTEGER,quantity TEXT,quantity_normalized TEXT,
      block_index INTEGER,block_time INTEGER);
    CREATE INDEX idx_sends_source ON sends(source_id,block_index DESC,event_index DESC);
    CREATE INDEX idx_sends_destination ON sends(destination_id,block_index DESC,event_index DESC);
    CREATE INDEX idx_sends_source_address ON sends(source_address_id,block_index DESC,event_index DESC)
      WHERE source_address_id IS NOT NULL;
    CREATE INDEX idx_sends_destination_address ON sends(destination_address_id,block_index DESC,event_index DESC)
      WHERE destination_address_id IS NOT NULL;
    CREATE TABLE balances(address_id INTEGER,asset_id INTEGER,quantity TEXT,quantity_normalized TEXT);
    CREATE TABLE sweeps(source_id INTEGER,destination_id INTEGER,block_time INTEGER);
    CREATE INDEX idx_sweeps_source ON sweeps(source_id);
    INSERT INTO address_dictionary VALUES
      (10,'vault-single'),(11,'vault-multi'),(12,'vault-foreign'),(20,'funder'),(30,'cracker'),(40,'contract');
    INSERT INTO asset_dictionary VALUES(1,'XCP'),(2,'CARD'),(3,'OTHER');
    INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id) VALUES(40,'1',10),(40,'2',11),(40,'3',12);
    INSERT INTO emblem_vault_contents_dirty VALUES(40,'1'),(40,'2'),(40,'3');
    INSERT INTO blocks(block_index) VALUES(100);
    INSERT INTO sends VALUES
      (1,20,10,NULL,NULL,2,'200000000','2',1,100),
      (2,10,30,NULL,NULL,2,'200000000','2',2,200),
      (3,20,11,NULL,NULL,2,'100000000','1',1,100),
      (4,20,11,NULL,NULL,3,'100000000','1',1,101),
      (5,20,99,NULL,10,2,'100000000','1',1,110),
      (6,99,99,10,30,2,'100000000','1',3,190);
    INSERT INTO sweeps VALUES(11,30,150),(12,30,160),(20,30,170);
  `);
  const result = await classifyVaults({ CORE_DB: d1(sqlite) } as never);
  assert.equal(result.classified, 3);
  assert.equal(result.source, "dirty");
  assert.equal(
    (sqlite.prepare(`SELECT COUNT(*) count FROM emblem_vault_contents_dirty`).get() as { count: number }).count,
    0,
  );
  assert.deepEqual(
    sqlite
      .prepare(
        `SELECT vault.token_id,vault.vault_kind,vault.funded,asset.asset contents_asset,vault.contents_qty,
           vault.cracked_at,cracker.address cracker
         FROM emblem_vaults vault
         LEFT JOIN asset_dictionary asset ON asset.asset_id=vault.contents_asset_id
         LEFT JOIN address_dictionary cracker ON cracker.address_id=vault.cracker_address_id
         ORDER BY vault.token_id`,
      )
      .all()
      .map((row) => ({ ...row })),
    [
      {
        token_id: "1",
        vault_kind: "single",
        funded: 1,
        contents_asset: "CARD",
        contents_qty: 3,
        cracked_at: 190,
        cracker: "cracker",
      },
      {
        token_id: "2",
        vault_kind: "multi",
        funded: 1,
        contents_asset: null,
        contents_qty: null,
        cracked_at: 150,
        cracker: "cracker",
      },
      {
        token_id: "3",
        vault_kind: "foreign",
        funded: 0,
        contents_asset: null,
        contents_qty: null,
        cracked_at: null,
        cracker: null,
      },
    ],
  );

  sqlite.prepare(`UPDATE blocks SET block_index=106`).run();
  const reconcile = await classifyVaults({ CORE_DB: d1(sqlite) } as never);
  assert.equal(reconcile.source, "reconcile");
  assert.equal(reconcile.classified, 3);
  const gated = await classifyVaults({ CORE_DB: d1(sqlite) } as never);
  assert.equal(gated.idle, true);

  sqlite.prepare(`INSERT INTO emblem_vault_contents_dirty VALUES(40,'1')`).run();
  const priority = await classifyVaults({ CORE_DB: d1(sqlite) } as never);
  assert.equal(priority.source, "dirty");
  assert.equal(priority.classified, 1);
  sqlite.close();
});

test("a vault's card is what it held at its first sale, whatever was sent to it later", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE blocks(block_index INTEGER PRIMARY KEY,block_time INTEGER);
    ${SALE_TABLES}
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE emblem_vaults(
      contract_id INTEGER,token_id TEXT,btc_address_id INTEGER,contents_asset_id INTEGER,contents_qty REAL,
      vault_kind TEXT,funded INTEGER DEFAULT 0,cracked_at INTEGER,cracker_address_id INTEGER,
      classified INTEGER DEFAULT 0,PRIMARY KEY(contract_id,token_id));
    CREATE TABLE emblem_vault_contents_dirty(
      contract_id INTEGER,token_id TEXT,PRIMARY KEY(contract_id,token_id)) WITHOUT ROWID;
    CREATE TABLE sends(
      event_index INTEGER PRIMARY KEY,source_id INTEGER,destination_id INTEGER,source_address_id INTEGER,
      destination_address_id INTEGER,asset_id INTEGER,quantity TEXT,quantity_normalized TEXT,
      block_index INTEGER,block_time INTEGER);
    CREATE INDEX idx_sends_source ON sends(source_id,block_index DESC,event_index DESC);
    CREATE INDEX idx_sends_destination ON sends(destination_id,block_index DESC,event_index DESC);
    CREATE INDEX idx_sends_source_address ON sends(source_address_id) WHERE source_address_id IS NOT NULL;
    CREATE INDEX idx_sends_destination_address ON sends(destination_address_id)
      WHERE destination_address_id IS NOT NULL;
    CREATE TABLE balances(address_id INTEGER,asset_id INTEGER,quantity TEXT,quantity_normalized TEXT);
    CREATE TABLE sweeps(source_id INTEGER,destination_id INTEGER,block_time INTEGER);
    CREATE INDEX idx_sweeps_source ON sweeps(source_id);
    -- Every send is a debit and a credit in the ledger.
    CREATE TRIGGER mirror AFTER INSERT ON sends BEGIN
      INSERT INTO ledger_events(direction,block_index,address_id,asset_id,quantity)
      VALUES(0,NEW.block_index,NEW.source_id,NEW.asset_id,NEW.quantity),
            (1,NEW.block_index,NEW.destination_id,NEW.asset_id,NEW.quantity);
    END;
    INSERT INTO asset_dictionary VALUES(1,'XCP'),(2,'RAREPEPE'),(3,'AIRDROP'),(4,'PEPEFIBER');
    INSERT INTO assets VALUES(1,1),(2,0),(3,0),(4,1);
    INSERT INTO address_dictionary VALUES(20,'funder'),(30,'owner'),(40,'contract');
  `);
  const day = (block: number) => block * 600;
  for (let block = 1; block <= 2000; block++) sqlite.prepare(`INSERT INTO blocks VALUES(?,?)`).run(block, day(block));
  let event = 0;
  const vault = (token: string, address: number) => {
    sqlite.prepare(`INSERT INTO address_dictionary VALUES(?,?)`).run(address, `vault-${token}`);
    sqlite.prepare(`INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id) VALUES(40,?,?)`).run(token, address);
    sqlite.prepare(`INSERT INTO emblem_vault_contents_dirty VALUES(40,?)`).run(token);
  };
  const send = (from: number, to: number, asset: number, block: number, quantity = "1") =>
    sqlite
      .prepare(
        `INSERT INTO sends(event_index,source_id,destination_id,asset_id,quantity,quantity_normalized,
           block_index,block_time) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(++event, from, to, asset, quantity, quantity, block, day(block));
  const sale = (token: string, block: number) => {
    sqlite.prepare(`INSERT OR IGNORE INTO ethereum_blocks VALUES(?,?)`).run(block, day(block) + 1);
    sqlite.prepare(`INSERT INTO emblem_sales VALUES(40,?,?)`).run(token, block);
  };

  // Airdropped to after its first sale, and resold since.
  vault("airdropped", 100);
  send(20, 100, 2, 10);
  sale("airdropped", 20);
  send(20, 100, 3, 30);
  sale("airdropped", 40);
  // The airdrop was cleared out; the card was not.
  vault("tidied", 101);
  send(20, 101, 2, 10);
  sale("tidied", 20);
  send(20, 101, 3, 30);
  send(101, 30, 3, 50);
  // The card itself left.
  vault("cracked", 102);
  send(20, 102, 2, 10);
  sale("cracked", 20);
  send(20, 102, 3, 30);
  send(102, 30, 2, 60);
  // Two cards on the day it sold.
  vault("bundle", 103);
  send(20, 103, 2, 10);
  send(20, 103, 4, 11);
  sale("bundle", 20);
  // Sold before its address was filled.
  vault("filled-later", 104);
  sale("filled-later", 20);
  send(20, 104, 4, 300, "50000000");
  send(20, 104, 3, 900);
  // The same, filled with two cards over an afternoon.
  vault("bundle-filled-later", 105);
  sale("bundle-filled-later", 20);
  send(20, 105, 2, 300);
  send(20, 105, 4, 320);
  // Never sold, so nothing says which came with it.
  vault("unsold", 106);
  send(20, 106, 2, 10);
  send(20, 106, 3, 30);
  // One card was swapped out for another before it was ever sold.
  vault("swapped", 107);
  send(20, 107, 3, 5);
  send(107, 30, 3, 8);
  send(20, 107, 2, 10);
  sale("swapped", 20);

  await classifyVaults({ CORE_DB: d1(sqlite) } as never);
  const classified = sqlite
    .prepare(
      `SELECT vault.token_id,vault.vault_kind,asset.asset,vault.contents_qty,vault.cracked_at FROM emblem_vaults vault
       LEFT JOIN asset_dictionary asset ON asset.asset_id=vault.contents_asset_id ORDER BY vault.rowid`,
    )
    .all()
    .map((row) => Object.values(row));
  assert.deepEqual(classified, [
    ["airdropped", "single", "RAREPEPE", 1, null],
    ["tidied", "single", "RAREPEPE", 1, null],
    ["cracked", "single", "RAREPEPE", 1, day(60)],
    ["bundle", "multi", null, null, null],
    ["filled-later", "single", "PEPEFIBER", 0.5, null],
    ["bundle-filled-later", "multi", null, null, null],
    ["unsold", "multi", null, null, null],
    ["swapped", "single", "RAREPEPE", 1, null],
  ]);
  sqlite.close();
});

test("one copy of an edition leaving its vault does not taint the others", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE core_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE blocks(block_index INTEGER PRIMARY KEY,block_time INTEGER);
    ${SALE_TABLES}
    CREATE TABLE address_dictionary(address_id INTEGER PRIMARY KEY,address TEXT UNIQUE);
    CREATE TABLE asset_dictionary(asset_id INTEGER PRIMARY KEY,asset TEXT UNIQUE);
    CREATE TABLE emblem_vaults(
      contract_id INTEGER,token_id TEXT,btc_address_id INTEGER,contents_asset_id INTEGER,contents_qty REAL,
      vault_kind TEXT,funded INTEGER DEFAULT 0,cracked_at INTEGER,cracker_address_id INTEGER,
      classified INTEGER DEFAULT 0,PRIMARY KEY(contract_id,token_id));
    CREATE TABLE emblem_vault_contents_dirty(
      contract_id INTEGER,token_id TEXT,PRIMARY KEY(contract_id,token_id)) WITHOUT ROWID;
    CREATE TABLE sends(
      event_index INTEGER PRIMARY KEY,source_id INTEGER,destination_id INTEGER,source_address_id INTEGER,
      destination_address_id INTEGER,asset_id INTEGER,quantity TEXT,quantity_normalized TEXT,
      block_index INTEGER,block_time INTEGER);
    CREATE INDEX idx_sends_source ON sends(source_id,block_index DESC,event_index DESC);
    CREATE INDEX idx_sends_destination ON sends(destination_id,block_index DESC,event_index DESC);
    CREATE INDEX idx_sends_source_address ON sends(source_address_id) WHERE source_address_id IS NOT NULL;
    CREATE INDEX idx_sends_destination_address ON sends(destination_address_id)
      WHERE destination_address_id IS NOT NULL;
    CREATE TABLE balances(address_id INTEGER,asset_id INTEGER,quantity TEXT,quantity_normalized TEXT);
    CREATE TABLE sweeps(source_id INTEGER,destination_id INTEGER,block_time INTEGER);
    CREATE INDEX idx_sweeps_source ON sweeps(source_id);
    -- Every send is a debit and a credit in the ledger.
    CREATE TRIGGER mirror AFTER INSERT ON sends BEGIN
      INSERT INTO ledger_events(direction,block_index,address_id,asset_id,quantity)
      VALUES(0,NEW.block_index,NEW.source_id,NEW.asset_id,NEW.quantity),
            (1,NEW.block_index,NEW.destination_id,NEW.asset_id,NEW.quantity);
    END;
    INSERT INTO asset_dictionary VALUES(1,'XCP'),(2,'RAREPEPE'),(3,'AIRDROP'),(4,'PEPEFIBER');
    INSERT INTO assets VALUES(1,1),(2,0),(3,0),(4,1);
    INSERT INTO address_dictionary VALUES(20,'funder'),(30,'owner'),(40,'contract');
  `);
  const day = (block: number) => block * 600;
  for (let block = 1; block <= 2000; block++) sqlite.prepare(`INSERT INTO blocks VALUES(?,?)`).run(block, day(block));
  let event = 0;
  const vault = (token: string, address: number) => {
    sqlite.prepare(`INSERT INTO address_dictionary VALUES(?,?)`).run(address, `vault-${token}`);
    sqlite.prepare(`INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id) VALUES(40,?,?)`).run(token, address);
    sqlite.prepare(`INSERT INTO emblem_vault_contents_dirty VALUES(40,?)`).run(token);
  };
  const send = (from: number, to: number, asset: number, block: number, quantity = "1") =>
    sqlite
      .prepare(
        `INSERT INTO sends(event_index,source_id,destination_id,asset_id,quantity,quantity_normalized,
           block_index,block_time) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(++event, from, to, asset, quantity, quantity, block, day(block));
  const sale = (token: string, block: number) => {
    sqlite.prepare(`INSERT OR IGNORE INTO ethereum_blocks VALUES(?,?)`).run(block, day(block) + 1);
    sqlite.prepare(`INSERT INTO emblem_sales VALUES(40,?,?)`).run(token, block);
  };

  sqlite.exec(`ALTER TABLE emblem_vaults ADD COLUMN claimed_asset_id INTEGER;
    INSERT INTO address_dictionary VALUES(41,'0xedition')`);
  const edition = (token: string, address: number, claimed: number | null) => {
    vault(token, address);
    sqlite.prepare(`UPDATE emblem_vaults SET contract_id=41,claimed_asset_id=? WHERE token_id=?`).run(claimed, token);
    sqlite.prepare(`DELETE FROM emblem_vault_contents_dirty WHERE token_id=?`).run(token);
    sqlite.prepare(`INSERT INTO emblem_vault_contents_dirty VALUES(41,?)`).run(token);
  };
  const classified = () =>
    sqlite
      .prepare(
        `SELECT vault.token_id,vault.vault_kind,asset.asset,vault.contents_qty,vault.cracked_at,vault.cracker_address_id
         FROM emblem_vaults vault LEFT JOIN asset_dictionary asset ON asset.asset_id=vault.contents_asset_id
         ORDER BY vault.rowid`,
      )
      .all()
      .map((row) => Object.values(row));

  edition("redeemed", 100, null);
  send(20, 100, 2, 10);
  send(100, 30, 2, 60);
  edition("empty-but-named", 101, 2);
  edition("several-but-named", 102, 4);
  send(20, 102, 3, 10);
  send(20, 102, 4, 11);
  edition("intact", 103, null);
  send(20, 103, 2, 10);
  vault("one-of-one", 104);
  send(20, 104, 2, 10);
  send(104, 30, 2, 60);
  vault("empty-claim", 105);
  sqlite.exec(`UPDATE emblem_vaults SET claimed_asset_id=2 WHERE token_id='empty-claim'`);

  const env = { CORE_DB: d1(sqlite) } as never;
  await classifyVaults(env);
  assert.deepEqual(classified()[0], ["redeemed", "single", "RAREPEPE", 1, day(60), 30]);

  // Learning which contracts are editions queues only what it can change.
  assert.equal(await editionContractsKnown(d1(sqlite)), false);
  await rememberEditionContracts(d1(sqlite), ["0xedition"]);
  assert.equal(await editionContractsKnown(d1(sqlite)), true);
  assert.deepEqual(
    sqlite
      .prepare(`SELECT token_id FROM emblem_vault_contents_dirty ORDER BY token_id`)
      .all()
      .map((r) => r.token_id),
    ["empty-but-named", "redeemed", "several-but-named"],
  );
  await classifyVaults(env);
  assert.deepEqual(classified(), [
    ["redeemed", "single", "RAREPEPE", 1, null, null],
    ["empty-but-named", "single", "RAREPEPE", 1, null, null],
    ["several-but-named", "single", "PEPEFIBER", 1, null, null],
    ["intact", "single", "RAREPEPE", 1, null, null],
    ["one-of-one", "single", "RAREPEPE", 1, day(60), 30],
    ["empty-claim", "foreign", null, null, null, null],
  ]);
  sqlite.close();
});
