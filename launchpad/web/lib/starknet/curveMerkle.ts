// Community snapshots of a STARKPad curve token: the merkle tree the pad's `claim` verifies.
//   leaf = poseidon(TAG, token, epoch, holder, weight)    (src/curve_pad.cairo community_leaf)
//   node = poseidon(min(a, b), max(a, b))                 (sorted pairs, merkle_root_of)
// Server-side only in practice (starknet.js hashing); kept out of curvePad.ts so the browser bundle
// never pulls it in.
import { hash } from "starknet";
import { LEAF_TAG } from "./curvePad";
import { hexFelt } from "./encode";

const node = (a: string, b: string) => (BigInt(a) < BigInt(b) ? hash.computePoseidonHashOnElements([a, b]) : hash.computePoseidonHashOnElements([b, a]));

export const communityLeaf = (token: string, epoch: number, holder: string, weight: bigint) =>
  hexFelt(BigInt(hash.computePoseidonHashOnElements([LEAF_TAG, hexFelt(BigInt(token)), hexFelt(epoch), hexFelt(BigInt(holder)), hexFelt(weight)])));

/** A merkle tree over leaves (sorted pairs, an odd node promoted): the root and each leaf's proof. */
export function merkle(leaves: string[]): { root: string; proofs: string[][] } {
  if (!leaves.length) return { root: "0x0", proofs: [] };
  const proofs: string[][] = leaves.map(() => []);
  let level = leaves.map((l, i) => ({ h: l, idx: [i] }));
  while (level.length > 1) {
    const next: { h: string; idx: number[] }[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i], b = level[i + 1];
      if (!b) { next.push(a); continue; }
      for (const k of a.idx) proofs[k].push(b.h);
      for (const k of b.idx) proofs[k].push(a.h);
      next.push({ h: hexFelt(BigInt(node(a.h, b.h))), idx: [...a.idx, ...b.idx] });
    }
    level = next;
  }
  return { root: level[0].h, proofs };
}

/** What the contract computes for a leaf and its proof. */
export const rootOf = (leaf: string, proof: string[]) => proof.reduce((h, p) => hexFelt(BigInt(node(h, p))), leaf);
