import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Transaction } from "@scure/btc-signer";
import { signECDSA } from "@scure/btc-signer/utils.js";
import { p2pkhAddress } from "#api/recovery/classifier";

/** btc-signer cannot decode a script whose data keys are off the curve, so wallets reach its hash directly. */
interface LegacySighash {
  preimageLegacy(index: number, script: Uint8Array, sighash: number): Uint8Array;
}

const ownerKey = new Uint8Array(32).fill(7);
const ownerPublicKey = bytesToHex(secp256k1.getPublicKey(ownerKey));
export const ownerAddress = p2pkhAddress(ownerPublicKey)!;
/** A 1-of-2 output holding the owner's key and one key of message data. */
export const bareMultisigScript = `5121${ownerPublicKey}21${"02".padEnd(66, "f")}52ae`;

interface SigningOptions {
  key?: Uint8Array;
  sighash?: number;
  /** Rewrites a finished signature, sighash byte excluded. */
  alter?: (signature: Uint8Array) => Uint8Array;
}

/** A recovery built by the same library and steps as the wallet: every input finalized as `OP_0 <signature>`. */
export function signedRecovery(
  inputs: { txid: string; vout: number }[],
  outputs: { valueSats: number; scriptHex: string }[],
  { key = ownerKey, sighash = 1, alter = (signature) => signature }: SigningOptions = {},
): string {
  const transaction = new Transaction({
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  for (const input of inputs)
    transaction.addInput({ txid: hexToBytes(input.txid), index: input.vout, sequence: 0xfffffffd });
  for (const output of outputs)
    transaction.addOutput({ script: hexToBytes(output.scriptHex), amount: BigInt(output.valueSats) });
  const legacy = transaction as unknown as LegacySighash;
  const script = hexToBytes(bareMultisigScript);
  const scriptSigs = inputs.map((_, index) => {
    const signature = alter(signECDSA(legacy.preimageLegacy(index, script, sighash), key, true));
    return Uint8Array.of(0, signature.length + 1, ...signature, sighash);
  });
  scriptSigs.forEach((finalScriptSig, index) => transaction.updateInput(index, { finalScriptSig }, true));
  return transaction.hex;
}
