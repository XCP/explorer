import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import type { Env } from "#api/env";
import { reconcileRecoveryAttempts, type AttemptProviders } from "#api/recovery/attempts";
import { parseRecoveryTransaction } from "#api/recovery/raw-transaction";
import { recoveryRead } from "#api/recovery/read";
import { bareMultisigScript, ownerAddress, signedRecovery } from "#tests/recovery-signing";

class Statement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly values: (string | number | null)[] = [],
  ) {}
  bind(...values: (string | number | null)[]) {
    return new Statement(this.db, this.sql, values);
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
}

const parent = "a1".repeat(32);
const outputs = [{ valueSats: 9_000, scriptHex: "51" }];
const spend = (vouts: number[], options = {}) =>
  signedRecovery(
    vouts.map((vout) => ({ txid: parent, vout })),
    outputs,
    options,
  );
const unsigned = { alter: () => new Uint8Array() };
const txidOf = (raw: string) => parseRecoveryTransaction(raw).txid;

/** Three recoverable outputs of 10,000 sats belonging to the owner. */
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync("migrations-recovery").sort())
    sqlite.exec(readFileSync(`migrations-recovery/${name}`, "utf8"));
  sqlite.exec(`INSERT INTO recovery_state(key,value,updated_at) VALUES('read_ready','1',1)
    ON CONFLICT(key) DO UPDATE SET value='1'`);
  const output = sqlite.prepare(`INSERT INTO recovery_outputs(txid,vout,value_sats,script_pubkey_hex,layout,
      recovery_key_position,recovery_address,classification,reason,verified_at,classifier_version)
    VALUES(?,?,10000,?,'historical-1-of-2',0,?,'recoverable','fixture',1,2)`);
  for (const vout of [0, 1, 2]) output.run(parent, vout, bareMultisigScript, ownerAddress);
  const objects = new Map<string, string>([[`transactions/${parent}.hex`, "raw"]]);
  const env = {
    RECOVERY_DB: {
      prepare: (sql: string) => new Statement(sqlite, sql),
      batch: async (statements: Statement[]) => Promise.all(statements.map((statement) => statement.all())),
    },
    RECOVERY_TRANSACTIONS: {
      get: async (key: string) => (objects.has(key) ? { text: async () => objects.get(key)! } : null),
      put: async (key: string, value: string) => void objects.set(key, value),
    },
    RECOVERY_FEE_ADDRESSES: "1BitcoinEaterAddressDontSendf59kuE",
    RECOVERY_FEE_PERCENT: "9",
    RECOVERY_FEE_EXEMPTION_SATS: "1000000",
    ELECTRS_API_BASE: "https://electrs.example",
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.route("/", recoveryRead);

  return {
    sqlite,
    env,
    async report(raw: string) {
      const response = await app.request(
        `/addresses/${ownerAddress}/recoveries`,
        {
          method: "POST",
          body: JSON.stringify({
            raw_transaction_hex: raw,
            network_fee_sats: parseRecoveryTransaction(raw).inputs.length * 10_000 - 9_000,
            service_fee_sats: 0,
            output_value_sats: 9_000,
          }),
        },
        env,
      );
      return { status: response.status, body: await response.json<{ error?: string }>() };
    },
    /** The outputs still offered to the owner. */
    offered() {
      return sqlite
        .prepare(
          `SELECT vout FROM recovery_outputs o WHERE NOT EXISTS (SELECT 1 FROM recovery_attempt_inputs i
             JOIN recovery_attempts a ON a.txid=i.recovery_txid AND a.inputs_released=0
             WHERE i.input_txid=o.txid AND i.input_vout=o.vout) ORDER BY vout`,
        )
        .all()
        .map((row) => row.vout);
    },
    /** An attempt recorded before reports were checked. */
    recordUnchecked(raw: string, stored = true) {
      const { txid, inputs } = parseRecoveryTransaction(raw);
      sqlite
        .prepare(
          `INSERT INTO recovery_attempts(txid,address,status,network_fee_sats,service_fee_sats,output_value_sats,
             reported_at,updated_at,status_reason) VALUES(?,?,'pending',1,0,1,?,1,'awaiting-chain-evidence')`,
        )
        .run(txid, ownerAddress, Math.floor(Date.now() / 1000) - 60);
      const input = sqlite.prepare(`INSERT INTO recovery_attempt_inputs VALUES(?,?,?)`);
      for (const { txid: inputTxid, vout } of inputs) input.run(txid, inputTxid, vout);
      if (stored) objects.set(`recoveries/${txid}.hex`, raw);
      return txid;
    },
    attempt: (txid: string) => ({
      ...sqlite
        .prepare(`SELECT status,status_reason,inputs_released,settlement_pending FROM recovery_attempts WHERE txid=?`)
        .get(txid),
    }),
  };
}

const unspent = { spent: false, txid: null, block_height: null };
const network = (overrides: Partial<AttemptProviders> = {}): AttemptProviders => ({
  tipHeight: async () => 900_000,
  transactionStatus: async () => null,
  transactionOutspends: async () => [unspent, unspent, unspent],
  ...overrides,
});

test("a report the owner did not sign is refused and withholds nothing", async () => {
  const { report, offered, sqlite } = fixture();
  for (const options of [unsigned, { key: new Uint8Array(32).fill(9) }]) {
    assert.deepEqual(await report(spend([0, 1], options)), {
      status: 400,
      body: { error: "recovery is not signed by this address" },
    });
  }
  assert.deepEqual(offered(), [0, 1, 2]);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM recovery_attempts`).get()?.n, 0);
});

test("a report the owner signed withholds its inputs and stops a second spend of them", async () => {
  const { report, offered } = fixture();
  assert.equal((await report(spend([0, 1]))).status, 201);
  assert.deepEqual(offered(), [2]);
  assert.equal((await report(spend([0, 1]))).status, 201, "the same report can be repeated");
  const second = await report(spend([1, 2]));
  assert.equal(second.status, 409);
  assert.match(String(second.body.error), /already pending/);
});

test("a spend the chain already shows is accepted without rechecking its signatures", async () => {
  const { report, sqlite } = fixture();
  const raw = spend([0], unsigned);
  sqlite.prepare(`UPDATE recovery_outputs SET classification='spent',spent_by_txid=? WHERE vout=0`).run(txidOf(raw));
  assert.equal((await report(raw)).status, 201);
});

test("an unchecked pending attempt does not stand in the way of the owner's own report", async () => {
  const { report, recordUnchecked } = fixture();
  recordUnchecked(spend([0, 1], unsigned));
  assert.equal((await report(spend([0, 1]))).status, 201);
});

test("reconciliation returns the inputs of an unchecked attempt the owner never signed", async () => {
  for (const transactionOutspends of [
    network().transactionOutspends,
    // One input spent elsewhere must not keep the others withheld.
    async () => [{ spent: true, txid: "ee".repeat(32), block_height: null }, unspent, unspent],
  ]) {
    const { env, recordUnchecked, offered, attempt } = fixture();
    const txid = recordUnchecked(spend([0, 1], unsigned));
    assert.deepEqual(offered(), [2]);
    assert.deepEqual(await reconcileRecoveryAttempts(env, 25, network({ transactionOutspends })), {
      checked: 1,
      failed: 0,
    });
    assert.deepEqual(attempt(txid), {
      status: "failed",
      status_reason: "not-signed-by-owner",
      inputs_released: 1,
      settlement_pending: 0,
    });
    assert.deepEqual(offered(), [0, 1, 2]);
  }
});

test("reconciliation keeps withholding what the owner signed or the network has seen", async () => {
  const mempool = { confirmed: false, blockHeight: null, blockHash: null, blockTime: null };
  const cases = [
    { raw: spend([0, 1]), stored: true, providers: network(), reason: "transaction-not-seen-inputs-unspent" },
    {
      raw: spend([0, 1], unsigned),
      stored: true,
      providers: network({ transactionStatus: async () => mempool }),
      reason: "transaction-in-mempool",
    },
    // Nothing to check the signatures against: wait, as before.
    { raw: spend([0, 1]), stored: false, providers: network(), reason: "transaction-not-seen-inputs-unspent" },
  ];
  for (const { raw, stored, providers, reason } of cases) {
    const { env, report, recordUnchecked, offered, attempt } = fixture();
    const txid = recordUnchecked(raw, stored);
    assert.deepEqual(await reconcileRecoveryAttempts(env, 25, providers), { checked: 1, failed: 0 });
    assert.deepEqual(attempt(txid), {
      status: "pending",
      status_reason: reason,
      inputs_released: 0,
      settlement_pending: 1,
    });
    assert.deepEqual(offered(), [2]);
    // Once known to be the owner's, it holds its inputs against a second report.
    if (stored) assert.equal((await report(spend([1, 2]))).status, 409);
  }
});
