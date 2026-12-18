// Minimal, dependency-free reading of a serialized Solana transaction (legacy or v0) so the
// server can CHECK what a wallet is about to sign: who pays (the fee payer = the signer) and
// which SPL token transfers it makes. Not a full decoder: lookup-table accounts are not
// resolved, so checks only rely on the static account keys.
import { getBase58Decoder } from "@solana/kit";

const b58 = getBase58Decoder();

function compactU16(b: Uint8Array, at: number): [number, number] {
  let v = 0, shift = 0, i = at;
  for (;;) {
    const x = b[i++];
    v |= (x & 0x7f) << shift;
    if (!(x & 0x80)) break;
    shift += 7;
    if (shift > 14) throw new Error("bad compact-u16");
  }
  return [v, i];
}

export interface ParsedSolTx {
  feePayer: string;
  keys: string[];
  instructions: { program: string; accounts: number[]; data: Uint8Array }[];
}

export function parseSolanaTx(base64: string): ParsedSolTx {
  const b = Uint8Array.from(Buffer.from(base64, "base64"));
  let [nSig, i] = compactU16(b, 0);
  i += nSig * 64;
  if (b[i] & 0x80) i += 1; // versioned message prefix
  i += 3; // header
  let nKeys: number;
  [nKeys, i] = compactU16(b, i);
  const keys: string[] = [];
  for (let k = 0; k < nKeys; k++, i += 32) keys.push(b58.decode(b.subarray(i, i + 32)));
  i += 32; // recent blockhash
  let nIx: number;
  [nIx, i] = compactU16(b, i);
  const instructions: ParsedSolTx["instructions"] = [];
  for (let k = 0; k < nIx; k++) {
    const prog = b[i++];
    let nAcc: number;
    [nAcc, i] = compactU16(b, i);
    const accounts = Array.from(b.subarray(i, i + nAcc));
    i += nAcc;
    let nData: number;
    [nData, i] = compactU16(b, i);
    instructions.push({ program: keys[prog] ?? "", accounts, data: b.subarray(i, i + nData) });
    i += nData;
  }
  if (!keys.length) throw new Error("no accounts");
  return { feePayer: keys[0], keys, instructions };
}

const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);

/** Sum of SPL token amounts moved by transfer (3) / transferChecked (12) instructions. */
export function splTransferTotal(tx: ParsedSolTx): bigint {
  let total = 0n;
  for (const ix of tx.instructions) {
    if (!TOKEN_PROGRAMS.has(ix.program) || ix.data.length < 9 || (ix.data[0] !== 3 && ix.data[0] !== 12)) continue;
    let v = 0n;
    for (let k = 8; k >= 1; k--) v = (v << 8n) | BigInt(ix.data[k]);
    total += v;
  }
  return total;
}

function compactU16Bytes(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    let b = n & 0x7f;
    n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
    if (!n) return out;
  }
}

/**
 * A serialized transaction in the standard UNSIGNED wire form: one (zeroed) 64-byte signature
 * slot per required signer, then the message. Some APIs (Layerswap's Solana deposit) return the
 * message with NO signature slots, which nodes refuse ("failed to sanitize accounts offsets")
 * and wallets may too. Existing slots are kept as they are.
 */
export function normalizeSolanaTx(base64: string): string {
  const b = Uint8Array.from(Buffer.from(base64, "base64"));
  const [nSig, at] = compactU16(b, 0);
  const msgStart = at + nSig * 64;
  const msg = b.subarray(msgStart);
  const versioned = (msg[0] & 0x80) !== 0;
  const required = versioned ? msg[1] : msg[0];
  if (!(required > 0) || nSig >= required) return base64;
  const out = new Uint8Array([...compactU16Bytes(required), ...new Uint8Array(required * 64), ...msg]);
  return Buffer.from(out).toString("base64");
}
