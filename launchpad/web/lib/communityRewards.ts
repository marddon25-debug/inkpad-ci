/**
 * COMMUNITY REWARDS (pad v3.1 platform receiver powers, 2026-10-15).
 *
 * The platform owner can hand a launch's creator rewards (the creator's share of its locked LP
 * fees) and its creator tax to the token's COMMUNITY: the holders in a snapshot taken at that
 * moment, committed on chain as a merkle root (`TimelockLocker.setCommunity`). Each holder then
 * claims their pro-rata share from the launch's CommunityPool, epoch by epoch.
 *
 * Leaves are OpenZeppelin's standard double hash, `keccak256(bytes.concat(keccak256(abi.encode(
 * holder, weight))))`, and pairs are hashed sorted (commutative), exactly what
 * `MerkleProof.verifyCalldata` in contracts/src/CommunityPool.sol checks.
 *
 * Proof files are static JSON served by the app: /community/<chainKey>/<token>/epoch-<n>.json
 * (written by contracts/ops/pad-v3.1-2026-10-09/community-snapshot.mjs).
 */
import { encodeAbiParameters, keccak256, concat, getAddress, type Hex } from "viem";

export type CommunityHolder = { address: string; weight: string };

export type CommunityProofFile = {
  version: 1;
  chainId: number;
  chainKey: string;
  token: string;
  locker: string;
  epoch: number;
  root: Hex;
  total: string;
  snapshotBlock: number;
  snapshotRef: string;
  excluded: string[];
  holders: Record<string, { weight: string; proof: Hex[] }>;
};

/** The disclosure the create page shows before signing on a pad that has these powers. */
export const RECEIVER_POWERS_DISCLOSURE =
  "The platform can reassign this token's creator rewards and tax receiver (e.g. to the community).";

export function communityLeaf(holder: string, weight: bigint): Hex {
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [getAddress(holder), weight]));
  return keccak256(inner);
}

function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

/** Build the tree. Holders with weight 0 are dropped; duplicate addresses are refused. */
export function buildCommunityTree(holders: CommunityHolder[]): { root: Hex; total: bigint; proofs: Record<string, { weight: string; proof: Hex[] }> } {
  const seen = new Set<string>();
  const rows = holders
    .map((h) => ({ address: getAddress(h.address), weight: BigInt(h.weight) }))
    .filter((h) => h.weight > 0n);
  for (const r of rows) {
    if (seen.has(r.address)) throw new Error(`duplicate holder ${r.address}`);
    seen.add(r.address);
  }
  if (!rows.length) throw new Error("an empty snapshot cannot be committed");
  const leaves = rows.map((r) => communityLeaf(r.address, r.weight));
  const levels: Hex[][] = [leaves];
  while (levels[levels.length - 1].length > 1) {
    const cur = levels[levels.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? hashPair(cur[i], cur[i + 1]) : cur[i]);
    levels.push(next);
  }
  const proofs: Record<string, { weight: string; proof: Hex[] }> = {};
  rows.forEach((r, idx) => {
    const proof: Hex[] = [];
    let i = idx;
    for (let l = 0; l < levels.length - 1; l++) {
      const sib = i ^ 1;
      if (sib < levels[l].length) proof.push(levels[l][sib]);
      i = Math.floor(i / 2);
    }
    proofs[r.address.toLowerCase()] = { weight: r.weight.toString(), proof };
  });
  return { root: levels[levels.length - 1][0], total: rows.reduce((s, r) => s + r.weight, 0n), proofs };
}

/** Recompute the root from a leaf and its proof (what the pool's `claim` does on chain). */
export function verifyCommunityProof(root: Hex, holder: string, weight: bigint, proof: Hex[]): boolean {
  let h = communityLeaf(holder, weight);
  for (const p of proof) h = hashPair(h, p);
  return h.toLowerCase() === root.toLowerCase();
}

export function communityProofPath(chainKey: string, token: string, epoch: number): string {
  return `/community/${chainKey}/${token.toLowerCase()}/epoch-${epoch}.json`;
}

/** TimelockLocker.ReceiverMode */
export const RECEIVER_MODES = ["creator", "reassigned", "community"] as const;
export type ReceiverModeName = (typeof RECEIVER_MODES)[number];

export const receiverPowersAbi = [
  {
    type: "function", name: "receiverOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }],
    outputs: [
      { name: "creatorRewards", type: "address" }, { name: "creatorMode", type: "uint8" },
      { name: "taxReceiver", type: "address" }, { name: "taxMode", type: "uint8" }, { name: "pool", type: "address" },
    ],
  },
  { type: "function", name: "communityImpl", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const communityPoolAbi = [
  { type: "function", name: "epoch", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "open", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  {
    type: "function", name: "claimable", stateMutability: "view",
    inputs: [{ name: "e", type: "uint256" }, { name: "holder", type: "address" }, { name: "weight", type: "uint256" }],
    outputs: [{ name: "t", type: "uint256" }, { name: "q", type: "uint256" }],
  },
  {
    type: "function", name: "claim", stateMutability: "nonpayable",
    inputs: [{ name: "e", type: "uint256" }, { name: "holder", type: "address" }, { name: "weight", type: "uint256" }, { name: "proof", type: "bytes32[]" }],
    outputs: [{ name: "t", type: "uint256" }, { name: "q", type: "uint256" }],
  },
] as const;
