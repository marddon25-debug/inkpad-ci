// $STARKPAD migration snapshot: the merkle tree StarkpadMigration (v1) and StarkpadMigrationV3 verify
// (cairo/starkpad_migration). The snapshot builder (scripts/starkpad-migration-snapshot.mjs) builds its tree with
// this module, so the site, the builder and the contract share one leaf encoding.
//   leaf = poseidon(TAG, old_token, snapshot_block, holder, amount.low, amount.high)   (migration.cairo `leaf_of`)
//   node = poseidon(min(a, b), max(a, b))                                              (sorted pairs, as curveMerkle)
// TAG is MAIN_TAG for the snapshot root and SUP_TAG for the optional supplemental root, so a proof for one
// tree never verifies against the other. Server-side only (starknet.js hashing).
import { hash, shortString } from "starknet";
import { merkle, rootOf } from "../curveMerkle";
import { hexFelt } from "../encode";

export const MAIN_TAG = shortString.encodeShortString("STARKPAD_MIG_V1");
export const SUP_TAG = shortString.encodeShortString("STARKPAD_MIG_SUP_V1");
/** v3 (migration_v3.cairo MAIN_TAG = 'STARKPAD_MIG_V3'): the only root of the v3 contract (no supplement, no late). */
export const V3_TAG_TEXT = "STARKPAD_MIG_V3";
export const V3_TAG = shortString.encodeShortString(V3_TAG_TEXT);
const MASK128 = (1n << 128n) - 1n;

export const migrationLeaf = (tag: string, oldToken: string, block: number, holder: string, amount: bigint) =>
  hexFelt(BigInt(hash.computePoseidonHashOnElements([tag, hexFelt(BigInt(oldToken)), hexFelt(block), hexFelt(BigInt(holder)), hexFelt(amount & MASK128), hexFelt(amount >> 128n)])));

export interface MigrationEntry { holder: string; amount: bigint }

/** The tree over `entries` (sorted by holder address, so the root depends only on the set): root + proof per holder. */
export function migrationTree(tag: string, oldToken: string, block: number, entries: MigrationEntry[]) {
  const sorted = [...entries].sort((a, b) => (BigInt(a.holder) < BigInt(b.holder) ? -1 : 1));
  for (let i = 1; i < sorted.length; i++) if (BigInt(sorted[i].holder) === BigInt(sorted[i - 1].holder)) throw new Error(`duplicate holder ${sorted[i].holder}`);
  const leaves = sorted.map((e) => migrationLeaf(tag, oldToken, block, e.holder, e.amount));
  const { root, proofs } = merkle(leaves);
  return { root, rows: sorted.map((e, i) => ({ holder: e.holder, amount: e.amount, leaf: leaves[i], proof: proofs[i] })) };
}

/** What the contract checks: the proof leads from (holder, amount)'s leaf to `root`. */
export const verifyMigration = (tag: string, oldToken: string, block: number, holder: string, amount: bigint, proof: string[], root: string) =>
  BigInt(rootOf(migrationLeaf(tag, oldToken, block, holder, amount), proof)) === BigInt(root);
