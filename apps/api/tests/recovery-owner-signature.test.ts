import { test } from "node:test";
import assert from "node:assert/strict";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { isSignedByOwner } from "#api/recovery/owner-signature";
import { parseRecoveryTransaction } from "#api/recovery/raw-transaction";
import { bareMultisigScript, ownerAddress, signedRecovery } from "#tests/recovery-signing";

/** Mainnet b2436df9…32cc, block 956004: one 1-of-3 data output spent by its first key. */
const MAINNET = {
  raw: "02000000010b8384e7698c6e172b223f8403243ccf43800efe83e3b53322e554a3f6573af2000000004a00483045022100b006059c372fc92ad9f65362cd7064094de8dfbffdff6d9c0e5f27fa4bbb7cf60220346c73922feecb7d2c73af4c2c84940a8937e0ae2f219e9dfb58092b3f399ada01ffffffff01e41d00000000000016001432ade5f325d1c0f33c23aca6481a7274fc59bf0000000000",
  script:
    "512103eba20cc383ff083517fddb6bb66e0ae43d60c7db27dca2df4e4c9542c4bb8c17210336198261f5805511ff2c98910ef3b7b35f9bd9499d7f3fb0277d2ca74d060202210379409f52072b40d98edff0400867503aac43914379beefbd9f73d77825d8a3e053ae",
  address: "1ENcj13XSv2EugPR5aQirDnkwyATFv5fvD",
};

const inputs = [
  { txid: "a1".repeat(32), vout: 0 },
  { txid: "a1".repeat(32), vout: 1 },
  { txid: "b2".repeat(32), vout: 300 },
];
const outputs = [
  { valueSats: 20_000, scriptHex: "0014" + "11".repeat(20) },
  { valueSats: 900, scriptHex: "51" },
];

const signed = (raw: string, script = bareMultisigScript, address = ownerAddress) => {
  const transaction = parseRecoveryTransaction(raw);
  return isSignedByOwner(
    transaction,
    transaction.inputs.map(() => script),
    address,
  );
};

test("a confirmed mainnet recovery is its owner's and nobody else's", () => {
  assert.equal(signed(MAINNET.raw, MAINNET.script, MAINNET.address), true);
  assert.equal(signed(MAINNET.raw, MAINNET.script, ownerAddress), false);
});

test("a recovery signed by the wallet is accepted up to its largest size", () => {
  assert.equal(signed(signedRecovery(inputs, outputs)), true);
  // More than 252 inputs changes how the count is encoded.
  const many = Array.from({ length: 260 }, (_, vout) => ({ txid: "c3".repeat(32), vout }));
  assert.equal(signed(signedRecovery(many, outputs)), true);
});

test("only the owner's signatures over the whole transaction count", () => {
  const raw = signedRecovery(inputs, outputs);
  const replaceOnce = (from: string, to: string) => {
    assert.equal(raw.split(from).length, 2);
    return raw.replace(from, to);
  };
  const highS = (signature: Uint8Array) => {
    const parsed = secp256k1.Signature.fromBytes(signature, "der");
    return new secp256k1.Signature(parsed.r, secp256k1.Point.CURVE().n - parsed.s).toBytes("der");
  };
  const rejected: Record<string, string> = {
    "another key": signedRecovery(inputs, outputs, { key: new Uint8Array(32).fill(9) }),
    "a changed output value": replaceOnce("204e000000000000", "214e000000000000"),
    "a changed destination": replaceOnce("11".repeat(20), "12".repeat(20)),
    "a changed input": replaceOnce("b2".repeat(32), "b3".repeat(32)),
    "a signature for no outputs": signedRecovery(inputs, outputs, { sighash: 0x02 }),
    "a signature for one output": signedRecovery(inputs, outputs, { sighash: 0x03 }),
    "a signature for one input": signedRecovery(inputs, outputs, { sighash: 0x81 }),
    "a signature the network would not relay": signedRecovery(inputs, outputs, { alter: highS }),
    "an unreadable signature": signedRecovery(inputs, outputs, { alter: () => new Uint8Array(70).fill(1) }),
    "no signature": signedRecovery(inputs, outputs, { alter: () => new Uint8Array() }),
  };
  for (const [name, transaction] of Object.entries(rejected)) assert.equal(signed(transaction), false, name);

  // One unsigned input is enough to refuse the rest.
  const transaction = parseRecoveryTransaction(raw);
  transaction.signing.scriptSigs[1] = new Uint8Array();
  assert.equal(
    isSignedByOwner(
      transaction,
      inputs.map(() => bareMultisigScript),
      ownerAddress,
    ),
    false,
  );
  assert.equal(signed(raw, bareMultisigScript.replace(/^51/, "52")), false, "a script needing two signatures");
});
