/** COMMUNITY REWARDS SNAPSHOTS for the UniPad Move launchpads (Sui `pad_launch`, Aptos
 * `pad_launch_v3`): the merkle tree both contracts verify in `claim_community`.
 *
 *   leaf = sha3_256(0x00 || holder (32 bytes) || weight (u64, 8 bytes little-endian))
 *   node = sha3_256(0x01 || min(a, b) || max(a, b))      min/max = lexicographic byte order
 *
 * The 0x00/0x01 prefixes keep a leaf from ever passing as an inner node. Pairs are sorted, so a
 * proof is just the sibling hashes from leaf to root; a level with an odd node carries it up
 * unchanged. One holder: root = leaf, proof = []. Weights are token base units at the snapshot.
 * Pure: no Next imports (the ops snapshot tool and node tests import it).
 */
import { sha3_256 } from "@noble/hashes/sha3";

export interface CommunityHolder { holder: string; weight: bigint }
export interface CommunityProofEntry { holder: string; weight: string; proof: string[] }
/** The per-epoch proof file the app serves and the claim button reads. */
export interface CommunityProofFile {
  chain: string; // chain key, e.g. "sui-mainnet"
  market: string; // Sui Market object id / Aptos token address (0x + 64 hex)
  epoch: number;
  root: string; // 0x + 64 hex
  totalWeight: string; // u64, decimal
  snapshotRef: string;
  takenAt: string;
  excluded: string[];
  holders: CommunityProofEntry[];
}

const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
export function fromHex(h: string): Uint8Array {
  const s = h.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(s) || s.length % 2) throw new Error("bad hex");
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
}
/** 0x + 64 lowercase hex: the one form every comparison and leaf uses. */
export const moveAddr = (a: string) => `0x${a.trim().toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;

function cmp(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

export function leafHash(holder: string, weight: bigint): Uint8Array {
  if (weight <= 0n || weight >= 2n ** 64n) throw new Error("weight must be a positive u64");
  const buf = new Uint8Array(1 + 32 + 8);
  buf[0] = 0;
  buf.set(fromHex(moveAddr(holder)), 1);
  let w = weight;
  for (let i = 0; i < 8; i++) { buf[33 + i] = Number(w & 0xffn); w >>= 8n; }
  return sha3_256(buf);
}

export function nodeHash(a: Uint8Array, b: Uint8Array): Uint8Array {
  const [lo, hi] = cmp(a, b) <= 0 ? [a, b] : [b, a];
  const buf = new Uint8Array(1 + lo.length + hi.length);
  buf[0] = 1;
  buf.set(lo, 1);
  buf.set(hi, 1 + lo.length);
  return sha3_256(buf);
}

/** Root + every holder's proof. Holders must be unique (a duplicate would be two claims). */
export function buildCommunityTree(holders: CommunityHolder[]): { root: string; totalWeight: bigint; entries: CommunityProofEntry[] } {
  if (!holders.length) throw new Error("a snapshot needs at least one holder");
  const seen = new Set<string>();
  const items = holders.map((h) => {
    const holder = moveAddr(h.holder);
    if (seen.has(holder)) throw new Error(`duplicate holder ${holder}`);
    seen.add(holder);
    return { holder, weight: h.weight, leaf: leafHash(holder, h.weight) };
  });
  const totalWeight = items.reduce((s, x) => s + x.weight, 0n);
  if (totalWeight >= 2n ** 64n) throw new Error("total weight exceeds u64");
  const proofs: Uint8Array[][] = items.map(() => []);
  let level = items.map((x, i) => ({ h: x.leaf, members: [i] }));
  while (level.length > 1) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i], b = level[i + 1];
      if (!b) { next.push(a); continue; }
      for (const m of a.members) proofs[m].push(b.h);
      for (const m of b.members) proofs[m].push(a.h);
      next.push({ h: nodeHash(a.h, b.h), members: [...a.members, ...b.members] });
    }
    level = next;
  }
  return {
    root: hex(level[0].h),
    totalWeight,
    entries: items.map((x, i) => ({ holder: x.holder, weight: x.weight.toString(), proof: proofs[i].map(hex) })),
  };
}

/** What the contracts compute: fold the proof from the leaf and compare with the root. */
export function verifyCommunityProof(root: string, holder: string, weight: bigint, proof: string[]): boolean {
  let h = leafHash(holder, weight);
  for (const p of proof) h = nodeHash(h, fromHex(p));
  return hex(h) === root.toLowerCase();
}

/** The share a holder may still claim: floor(accrued * weight / total) - claimed, never more than
 *  the epoch has left (the contracts cap it the same way). */
export function communityClaimable(accrued: bigint, paid: bigint, total: bigint, weight: bigint, claimed: bigint): bigint {
  if (total <= 0n) return 0n;
  const owed = (accrued * weight) / total - claimed;
  const left = accrued - paid;
  return owed <= 0n ? 0n : owed < left ? owed : left;
}
