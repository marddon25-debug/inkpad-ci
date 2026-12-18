// Airdrop lists as UniAirdrop checks them: OpenZeppelin StandardMerkleTree leaves, commutative (sorted) pair
// hashing like MerkleProof; an odd node moves up unpaired. Pure (viem only), so it is tested in node.
import { concat, encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";

export interface Drop { account: Address; amount: bigint }
export const leafOf = (index: number, d: Drop) => keccak256(keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [BigInt(index), d.account, d.amount])));
const pair = (a: Hex, b: Hex) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));
/** Every level of the tree, leaves first (an odd node moves up unpaired). */
function levels(list: readonly Drop[]): Hex[][] {
  if (!list.length) throw new Error("The list is empty.");
  const out: Hex[][] = [list.map((d, i) => leafOf(i, d))];
  while (out[out.length - 1].length > 1) {
    const prev = out[out.length - 1], next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? pair(prev[i], prev[i + 1]) : prev[i]);
    out.push(next);
  }
  return out;
}
export const merkleRoot = (list: readonly Drop[]) => { const l = levels(list); return l[l.length - 1][0]; };
export function merkleProof(list: readonly Drop[], index: number): Hex[] {
  const proof: Hex[] = [];
  let i = index;
  for (const level of levels(list).slice(0, -1)) { const sib = i ^ 1; if (sib < level.length) proof.push(level[sib]); i >>= 1; }
  return proof;
}
/** 20-byte address + 16-byte amount per entry, in index order (what publish() logs). */
export const packList = (list: readonly Drop[]) => concat(list.map((d) => concat([d.account, toHex(d.amount, { size: 16 })])));
export function unpackList(packed: Hex): Drop[] {
  const b = packed.slice(2), out: Drop[] = [];
  for (let i = 0; i + 72 <= b.length; i += 72) out.push({ account: `0x${b.slice(i, i + 40)}` as Address, amount: BigInt(`0x${b.slice(i + 40, i + 72)}`) });
  return out;
}

