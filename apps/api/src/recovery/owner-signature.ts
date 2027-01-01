import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { p2pkhAddress, parseBareMultisig } from "#api/recovery/classifier";
import type { ParsedRecoveryTransaction, RecoverySigningFields } from "#api/recovery/raw-transaction";

const SIGHASH_ALL = 0x01;
/** An outpoint, an empty script and a sequence: how the other inputs appear in a legacy signature hash. */
const BLANK_INPUT_BYTES = 41;
/** Bitcoin Core does not relay a larger transaction, and each input hashes a copy of it. */
const MAX_RELAYED_BYTES = 100_000;

/** The DER signature of a `OP_0 <signature>` script committing to the whole transaction, or null. */
function wholeTransactionSignature(scriptSig: Uint8Array): Uint8Array | null {
  const length = scriptSig[1];
  if (scriptSig[0] !== 0x00 || length === undefined || length > 0x4b || scriptSig.length !== length + 2) return null;
  return scriptSig.at(-1) === SIGHASH_ALL ? scriptSig.subarray(2, -1) : null;
}

function signatureHash(fields: RecoverySigningFields, blankInputs: Uint8Array, index: number, script: Uint8Array) {
  const start = index * BLANK_INPUT_BYTES;
  const count = fields.scriptSigs.length;
  // Scripts here are at most 201 bytes and a recovery spends at most 420 outputs.
  const compactSize = (value: number) => (value < 0xfd ? [value] : [0xfd, value & 0xff, value >> 8]);
  const preimage = sha256.create();
  for (const part of [
    fields.version,
    Uint8Array.from(compactSize(count)),
    blankInputs.subarray(0, start + 36),
    Uint8Array.from(compactSize(script.length)),
    script,
    blankInputs.subarray(start + 37),
    fields.outputs,
    fields.locktime,
    Uint8Array.of(SIGHASH_ALL, 0, 0, 0),
  ])
    preimage.update(part);
  return sha256(preimage.digest());
}

/**
 * Whether the owner of `address` signed every input of a recovery. Each input spends a 1-of-N bare multisig
 * output whose script holds the owner's key, so one signature by that key over the whole transaction is both
 * what the network requires and what shows the owner meant to spend it.
 *
 * @param scripts the scriptPubKey each input spends, in input order
 */
export function isSignedByOwner(
  transaction: ParsedRecoveryTransaction,
  scripts: readonly string[],
  address: string,
): boolean {
  const { signing, inputs } = transaction;
  if (signing.hasWitness || scripts.length !== inputs.length) return false;
  const size =
    inputs.length * BLANK_INPUT_BYTES +
    signing.outputs.length +
    signing.scriptSigs.reduce((total, scriptSig) => total + scriptSig.length, 0);
  if (size > MAX_RELAYED_BYTES) return false;

  const blankInputs = new Uint8Array(inputs.length * BLANK_INPUT_BYTES);
  inputs.forEach((_, index) => {
    blankInputs.set(signing.outpoints[index]!, index * BLANK_INPUT_BYTES);
    blankInputs.set(signing.sequences[index]!, index * BLANK_INPUT_BYTES + 37);
  });
  const ownerKeys = new Map<string, boolean>();
  const isOwnerKey = (key: string) => {
    if (!ownerKeys.has(key)) ownerKeys.set(key, p2pkhAddress(key) === address);
    return ownerKeys.get(key)!;
  };
  return scripts.every((scriptHex, index) => {
    const parsed = parseBareMultisig(scriptHex);
    const signature = wholeTransactionSignature(signing.scriptSigs[index]!);
    if (!parsed || parsed.requiredSignatures !== 1 || !signature) return false;
    const hash = signatureHash(signing, blankInputs, index, hexToBytes(scriptHex));
    return parsed.keyDataHex.some((key) => isOwnerKey(key) && verifySignature(signature, hash, key));
  });
}

function verifySignature(signature: Uint8Array, hash: Uint8Array, publicKeyHex: string): boolean {
  try {
    return secp256k1.verify(signature, hash, hexToBytes(publicKeyHex), { prehash: false, format: "der", lowS: true });
  } catch {
    return false;
  }
}
