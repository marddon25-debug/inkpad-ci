// Private-deal allowlists: a merkle root on chain, the list itself off chain (content-addressed by
// that root, so anyone can check it). Sorted-pair keccak, the OpenZeppelin MerkleProof scheme both
// escrows verify:
//   EVM    leaf = keccak256(bytes.concat(keccak256(abi.encode(address))))   (StandardMerkleTree)
//   Solana leaf = keccak256(keccak256(pubkey bytes))
import { encodeAbiParameters, getAddress, keccak256, concat, type Hex } from "viem";
import { b58decode } from "./b58";

export type Family = "evm" | "solana";

export function leafOf(family: Family, who: string): Hex {
  const inner = family === "evm" ? keccak256(encodeAbiParameters([{ type: "address" }], [getAddress(who)])) : keccak256(b58decode(who));
  return keccak256(inner);
}

const pair = (a: Hex, b: Hex): Hex => (a.toLowerCase() <= b.toLowerCase() ? keccak256(concat([a, b])) : keccak256(concat([b, a])));

/** Tree layers bottom-up over sorted, de-duplicated leaves. */
function layers(leaves: Hex[]): Hex[][] {
  const out: Hex[][] = [[...new Set(leaves.map((l) => l.toLowerCase() as Hex))].sort()];
  while (out[out.length - 1].length > 1) {
    const cur = out[out.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? pair(cur[i], cur[i + 1]) : cur[i]);
    out.push(next);
  }
  return out;
}

export const ZERO_ROOT = ("0x" + "0".repeat(64)) as Hex;

export function merkleRoot(family: Family, members: string[]): Hex {
  if (!members.length) return ZERO_ROOT;
  const l = layers(members.map((m) => leafOf(family, m)));
  return l[l.length - 1][0];
}

/** The proof for `who`, or null when `who` is not on the list. */
export function merkleProof(family: Family, members: string[], who: string): Hex[] | null {
  const l = layers(members.map((m) => leafOf(family, m)));
  let idx = l[0].indexOf(leafOf(family, who).toLowerCase() as Hex);
  if (idx < 0) return null;
  const proof: Hex[] = [];
  for (let d = 0; d < l.length - 1; d++) {
    const sib = idx ^ 1;
    if (sib < l[d].length) proof.push(l[d][sib]);
    idx >>= 1;
  }
  return proof;
}

export function verifyProof(family: Family, root: Hex, who: string, proof: Hex[]): boolean {
  let h = leafOf(family, who);
  for (const p of proof) h = pair(h, p);
  return h.toLowerCase() === root.toLowerCase();
}
