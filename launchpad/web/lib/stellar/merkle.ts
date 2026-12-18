// Community-mode snapshot merkle tree, identical to pad/src/lib.rs (leaf, merkle_root) and the
// admin tool contracts/stellar/pad_launch/scripts/community-snapshot.mjs:
//   leaf = sha256("pad-leaf" ‖ xdr(ScVal::Address(holder)) ‖ weight as 16-byte big-endian two's complement)
//   node = sha256(min ‖ max) by byte order; an odd node is carried up unchanged.
import { Address, hash } from "@stellar/stellar-sdk";

const enc = new TextEncoder();
const sha = (b: Uint8Array): Uint8Array => new Uint8Array(hash(b as never));

export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(h: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/i.test(h)) throw new Error("bad hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** i128 as 16 bytes big-endian two's complement. */
export function be16(v: bigint): Uint8Array {
  const b = new Uint8Array(16);
  let x = BigInt.asUintN(128, v);
  for (let i = 15; i >= 0; i--) { b[i] = Number(x & 0xffn); x >>= 8n; }
  return b;
}

export function leafHash(holder: string, weight: bigint): Uint8Array {
  const addr = new Uint8Array(new Address(holder).toScVal().toXDR() as unknown as ArrayLike<number>);
  return sha(concat(enc.encode("pad-leaf"), addr, be16(weight)));
}

function less(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i];
  return a.length < b.length;
}
export const nodeHash = (x: Uint8Array, y: Uint8Array) => (less(x, y) ? sha(concat(x, y)) : sha(concat(y, x)));

/** The root a proof leads to (what the contract compares with the epoch's root). */
export function rootFromProof(leaf: Uint8Array, proof: Uint8Array[]): Uint8Array {
  return proof.reduce((node, p) => nodeHash(node, p), leaf);
}

/** Root of a whole snapshot, leaves in the given order (the tool sorts holders by address). */
export function merkleRoot(entries: { holder: string; weight: bigint }[]): Uint8Array {
  if (!entries.length) throw new Error("empty snapshot");
  let level = entries.map((e) => leafHash(e.holder, e.weight));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

// ── proof files (web/public/stellar-proofs/<network>/<token>/epoch-<n>.json) ──────────────────
export interface ProofFile {
  network: string; pad: string; token: string; epoch: number; root: string; totalWeight: string;
  complete: boolean; takenAt: string; latestLedger: number; excluded: string[];
  holders: { holder: string; weight: string; proof: string[] }[];
}

export const proofPath = (network: string, token: string, epoch: number) => `/stellar-proofs/${network}/${token}/epoch-${epoch}.json`;

/** Checks a proof file against what the chain says (root, total weight) and that its own
 *  proofs lead to that root. Returns the first problem, or "" when it can be trusted. */
export function proofFileProblem(f: ProofFile, expect: { token: string; epoch: number; root: string; totalWeight: bigint }): string {
  if (f.token !== expect.token || Number(f.epoch) !== expect.epoch) return "the proof file is for another token or epoch";
  if (f.root.toLowerCase() !== expect.root.toLowerCase()) return "the proof file's root differs from the one on chain";
  if (BigInt(f.totalWeight) !== expect.totalWeight) return "the proof file's total weight differs from the one on chain";
  let sum = 0n;
  for (const h of f.holders) sum += BigInt(h.weight);
  if (sum !== expect.totalWeight) return "the proof file's weights do not add up to the total";
  return "";
}

/** The connected holder's entry, its proof verified locally first. */
export function entryFor(f: ProofFile, holder: string): { weight: bigint; proof: Uint8Array[] } | null {
  const h = f.holders.find((x) => x.holder === holder);
  if (!h) return null;
  const weight = BigInt(h.weight);
  const proof = h.proof.map(fromHex);
  if (toHex(rootFromProof(leafHash(holder, weight), proof)) !== f.root.toLowerCase()) return null;
  return { weight, proof };
}
