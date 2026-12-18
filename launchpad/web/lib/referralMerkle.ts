// The off-chain half of ReferralPool (contracts/src/ReferralPool.sol). Builds the Merkle tree of
// referrers' CUMULATIVE entitlements the owner publishes as `root`, and the per-referrer proof a
// referrer submits to `claim`. Pure (viem only): the server builds the tree + serves proofs, the
// node test checks a proof folds back to the root, and the browser never needs it.
//
// It is byte-for-byte compatible with the contract's verification:
//   • leaf  = keccak256( bytes.concat( keccak256( abi.encode(address, uint256) ) ) )  ← OZ's
//     "double-hashed leaf", exactly what the contract computes for msg.sender.
//   • internal nodes use SORTED-PAIR hashing (keccak256 of the two 32-byte children, smaller
//     first), which is what OpenZeppelin's MerkleProof.verify folds a proof with — so pair order
//     never matters and the proof the server hands out verifies on-chain unchanged.
// Leaves are sorted by their hash so the tree (and thus the root) is deterministic for a given set
// of (referrer, amount) pairs, no matter what order they arrive in.
import { keccak256, encodeAbiParameters, type Hex } from "viem";

export interface MerkleLeaf { address: string; cumulative: bigint }
export interface MerkleEntry { address: string; cumulative: bigint; proof: Hex[] }
export interface MerkleTree { root: Hex; entries: Record<string, MerkleEntry> }

const HEX40 = /^0x[0-9a-fA-F]{40}$/;

/** keccak256(bytes.concat(keccak256(abi.encode(address, uint256)))) — the contract's exact leaf. */
export function leafHash(address: string, cumulative: bigint): Hex {
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [address as Hex, cumulative]));
  return keccak256(inner);
}

/** keccak256 of the two 32-byte nodes concatenated, smaller-first (commutative — matches OZ). */
function hashPair(a: Hex, b: Hex): Hex {
  const [lo, hi] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a];
  return keccak256(("0x" + lo.slice(2) + hi.slice(2)) as Hex);
}

/**
 * Build the tree. Returns the root and, per referrer (lowercased address), their cumulative amount
 * and Merkle proof. Amounts ≤ 0 and malformed addresses are dropped; a duplicate address keeps the
 * LAST one (the ledger yields one row per referrer anyway). An empty set yields a zero root.
 */
export function buildReferralTree(leaves: MerkleLeaf[]): MerkleTree {
  // De-dupe by address (last wins), drop invalid, and skip non-positive amounts.
  const byAddr = new Map<string, bigint>();
  for (const l of leaves) {
    const a = String(l.address || "");
    if (!HEX40.test(a) || l.cumulative <= 0n) continue;
    byAddr.set(a.toLowerCase(), l.cumulative);
  }
  const items = [...byAddr.entries()].map(([address, cumulative]) => ({ address, cumulative, hash: leafHash(address, cumulative) }));
  if (items.length === 0) return { root: ("0x" + "00".repeat(32)) as Hex, entries: {} };

  // Sort by leaf hash for a deterministic tree; remember each item's position.
  items.sort((x, y) => (x.hash.toLowerCase() < y.hash.toLowerCase() ? -1 : 1));

  // Build layers bottom-up; an odd node at a level is promoted unchanged (it has no sibling).
  const layers: Hex[][] = [items.map((i) => i.hash)];
  while (layers[layers.length - 1].length > 1) {
    const cur = layers[layers.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      next.push(i + 1 < cur.length ? hashPair(cur[i], cur[i + 1]) : cur[i]);
    }
    layers.push(next);
  }
  const root = layers[layers.length - 1][0];

  // A proof is the sibling at each level from the leaf up; a promoted (odd, sibling-less) node
  // contributes nothing at that level.
  const entries: Record<string, MerkleEntry> = {};
  items.forEach((item, startIdx) => {
    const proof: Hex[] = [];
    let idx = startIdx;
    for (let lv = 0; lv < layers.length - 1; lv++) {
      const layer = layers[lv];
      const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
      if (sib < layer.length) proof.push(layer[sib]);
      idx = Math.floor(idx / 2);
    }
    entries[item.address] = { address: item.address, cumulative: item.cumulative, proof };
  });

  return { root, entries };
}

/** Fold a proof the way the contract does — for the node test and a server-side sanity check. */
export function verifyReferralProof(root: Hex, address: string, cumulative: bigint, proof: Hex[]): boolean {
  let node = leafHash(address, cumulative);
  for (const p of proof) node = hashPair(node, p);
  return node.toLowerCase() === root.toLowerCase();
}
