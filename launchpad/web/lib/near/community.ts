// Creator rewards of an UniPad NEAR market (contracts/near/pad_launch/token/src/community.rs):
// the platform owner can point a market's creator share at another receiver, or at its
// community = the holders of an off-chain snapshot committed on chain as a merkle root.
//
//   leaf = sha256(0x00 || utf8("<account>:<weight decimal>"))
//   node = sha256(0x01 || min(a, b) || max(a, b))   (byte-wise compare; sorted pairs, no index)
//   an odd node at the end of a level is carried up unchanged; proof = sibling hashes bottom-up.
//
// Used by the token page (claims) and by scripts/near-community-snapshot.mjs (snapshots).
// Pure apart from the RPC reads; hashing is WebCrypto, so it runs in the browser and in Node.
import type { NearConfig } from "@/lib/chains";
import { mulDiv, type NearCall, type NearHolder, type NearTx, type U128 } from "./padNear";
import { nearView } from "./rpc";

/** NEAR attached to claim_community (the first claim per holder per epoch stores a record; the
 *  contract refunds the excess). */
export const CLAIM_DEPOSIT = 10_000_000_000_000_000_000_000n; // 0.01 NEAR
/** NEAR the owner attaches to the factory's set_community (exactly). */
export const EPOCH_DEPOSIT = 5_000_000_000_000_000_000_000n; // 0.005 NEAR
export const CLAIM_GAS = 100_000_000_000_000n;
export const MAX_PROOF = 64;
export const MAX_SNAPSHOT_REF = 256;

// ── hashing ──────────────────────────────────────────────────────────────────────────────────

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export function fromHex(h: string): Uint8Array {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error("a 32-byte hex hash is required");
  return Uint8Array.from({ length: 32 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));
}

/** Byte-wise compare (the contract's `a <= b` on [u8; 32]). */
export function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

export async function leafHash(account: string, weight: bigint): Promise<Uint8Array> {
  const text = new TextEncoder().encode(`${account}:${weight.toString()}`);
  const pre = new Uint8Array(1 + text.length);
  pre[0] = 0x00;
  pre.set(text, 1);
  return sha256(pre);
}

export async function nodeHash(a: Uint8Array, b: Uint8Array): Promise<Uint8Array> {
  const [lo, hi] = cmpBytes(a, b) <= 0 ? [a, b] : [b, a];
  const pre = new Uint8Array(65);
  pre[0] = 0x01;
  pre.set(lo, 1);
  pre.set(hi, 33);
  return sha256(pre);
}

export interface SnapshotEntry {
  account: string;
  weight: bigint;
}

export interface MerkleTree {
  root: string; // 64 lowercase hex
  totalWeight: bigint;
  proofs: Map<string, string[]>;
}

/** The tree over `entries` in the order given (callers sort; see `snapshotEntries`). */
export async function buildTree(entries: readonly SnapshotEntry[]): Promise<MerkleTree> {
  if (entries.length === 0) throw new Error("empty snapshot");
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.account)) throw new Error(`duplicate holder ${e.account}`);
    seen.add(e.account);
    if (e.weight <= 0n) throw new Error(`zero weight for ${e.account}`);
  }
  let level = await Promise.all(entries.map((e) => leafHash(e.account, e.weight)));
  // members[i] = the leaf indexes under level[i]
  let members = entries.map((_, i) => [i]);
  const proofs = entries.map(() => [] as string[]);
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    const nextMembers: number[][] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 === level.length) { next.push(level[i]); nextMembers.push(members[i]); continue; } // odd: carried up
      for (const m of members[i]) proofs[m].push(toHex(level[i + 1]));
      for (const m of members[i + 1]) proofs[m].push(toHex(level[i]));
      next.push(await nodeHash(level[i], level[i + 1]));
      nextMembers.push([...members[i], ...members[i + 1]]);
    }
    level = next;
    members = nextMembers;
  }
  return {
    root: toHex(level[0]),
    totalWeight: entries.reduce((a, e) => a + e.weight, 0n),
    proofs: new Map(entries.map((e, i) => [e.account, proofs[i]])),
  };
}

/** claim_community's check, locally. */
export async function verifyProof(account: string, weight: bigint, proof: readonly string[], root: string): Promise<boolean> {
  if (proof.length > MAX_PROOF) return false;
  let h = await leafHash(account, weight);
  for (const p of proof) h = await nodeHash(h, fromHex(p));
  return toHex(h) === toHex(fromHex(root));
}

// ── snapshot ─────────────────────────────────────────────────────────────────────────────────

/** Accounts that never count as community: the market itself, Ref (holds the pool side), the
 *  factories, wNEAR, and the all-zero implicit burn account. */
export function excludedHolders(cfg: Pick<NearConfig, "factory" | "legacyFactories" | "refExchange" | "wnear">, token: string): Set<string> {
  return new Set([token, cfg.refExchange, cfg.wnear, cfg.factory, ...(cfg.legacyFactories ?? [])].filter(Boolean));
}

export const isBurnAccount = (a: string) => /^0{64}$/.test(a);

/** Holders -> snapshot entries: non-zero balances, exclusions dropped, weight = balance,
 *  sorted by account (deterministic tree). */
export function snapshotEntries(holders: readonly NearHolder[], excluded: ReadonlySet<string>): SnapshotEntry[] {
  const out = new Map<string, bigint>();
  for (const h of holders) {
    const w = BigInt(h.balance);
    if (w <= 0n || excluded.has(h.account_id) || isBurnAccount(h.account_id)) continue;
    out.set(h.account_id, (out.get(h.account_id) ?? 0n) + w);
  }
  return [...out.entries()].map(([account, weight]) => ({ account, weight })).sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
}

export interface SnapshotFile {
  token: string;
  chain: string;
  epoch: number;
  root: string;
  total_weight: string;
  snapshot_block: number;
  snapshot_ref: string;
  holders: { account: string; weight: string; proof: string[] }[];
}

/** The static path of an epoch's proof file (served from web/public; wrap with withBase). */
export const snapshotPath = (token: string, epoch: number) => `/near-community/${token}/${epoch}.json`;

/** A proof file is usable only if it is for this token and epoch and its root and total match
 *  the chain's; each holder's proof is still verified before a claim. */
export function snapshotMatches(f: SnapshotFile, token: string, epoch: number, ep: Pick<CommunityEpoch, "root" | "total_weight">): string | null {
  if (f.token !== token || f.epoch !== epoch) return "the proof file is for another token or epoch";
  if (f.root.toLowerCase() !== ep.root.toLowerCase()) return "the proof file's root does not match the chain";
  if (f.total_weight !== ep.total_weight) return "the proof file's total weight does not match the chain";
  return null;
}

// ── views and claim ──────────────────────────────────────────────────────────────────────────

export type RewardMode = "Receiver" | "Community";

export interface CommunityEpoch {
  root: string;
  total_weight: U128;
  accrued: U128;
  claimed: U128;
  snapshot_ref: string;
  started_ms: string;
  closed_ms: string | null;
}

export interface RewardsView {
  mode: RewardMode;
  receiver: string;
  lock_beneficiary: string;
  creator: string;
  epoch: number | null;
  epochs: number;
  current: CommunityEpoch | null;
  receiver_fees: U128;
  community_owed: U128;
  /** Markets since 2026-10-16: the creator part of the token fee levy, in tokens. */
  receiver_tokens?: U128;
  community_owed_tokens?: U128;
  tax_receiver: string | null;
  /** Markets since 2026-10-17: the platform's share of every creator stream, kept at payout
   *  (receiver claims and community claims alike; <= 50%), its version, and NEAR owed to the
   *  receiver that the share no longer applies to. */
  platform_share_bps?: number;
  max_platform_share_bps?: number;
  share_version?: number;
  receiver_settled?: U128;
}

/** community_payout (markets since 2026-10-17): what claim_community pays `holder` now. */
export interface CommunityPayout {
  near_gross: U128;
  near_share: U128;
  /** NEAR paid: gross - share + unpaid (a bounced earlier payout, owed as is). */
  near_net: U128;
  unpaid: U128;
  tokens_gross: U128;
  tokens_share: U128;
  tokens_net: U128;
  registered: boolean;
  platform_share_bps: number;
}

type Target = Pick<NearConfig, "rpcUrls">;
export const readRewards = (c: Target, token: string, blockId?: number) => nearView<RewardsView>(c.rpcUrls, token, "rewards", {}, { blockId });
export const readCommunityEpoch = (c: Target, token: string, epoch: number) => nearView<CommunityEpoch | null>(c.rpcUrls, token, "community_epoch", { epoch });
export const readCommunityClaimable = async (c: Target, token: string, epoch: number, holder: string, weight: bigint) => {
  const [claimed, claimable] = await nearView<[U128, U128]>(c.rpcUrls, token, "community_claimable", { epoch, holder, weight: weight.toString() });
  return { claimed: BigInt(claimed), claimable: BigInt(claimable) };
};

/** The payout view, or null on a market built before 2026-10-17 (no such method: there the
 *  holder is paid community_claimable in full). */
export async function readCommunityPayout(c: Target, token: string, epoch: number, holder: string, weight: bigint): Promise<CommunityPayout | null> {
  try {
    return await nearView<CommunityPayout>(c.rpcUrls, token, "community_payout", { epoch, holder, weight: weight.toString() });
  } catch (e) {
    if (/MethodNotFound|MethodResolveError|CodeDoesNotExist|wasm execution failed with error: MethodNotFound/i.test(String((e as Error)?.message ?? e))) return null;
    throw e;
  }
}

/** community_claimable, locally: floor(accrued * min(weight, total) / total) - claimed, >= 0. */
export function claimableLocal(ep: Pick<CommunityEpoch, "accrued" | "total_weight">, weight: bigint, claimed: bigint): bigint {
  const total = BigInt(ep.total_weight);
  if (total === 0n) return 0n;
  const now = mulDiv(BigInt(ep.accrued), weight < total ? weight : total, total);
  return now > claimed ? now - claimed : 0n;
}

export function claimCommunityTx(token: string, epoch: number, holder: string, weight: bigint, proof: string[]): NearTx {
  const call: NearCall = {
    methodName: "claim_community",
    args: { epoch, holder, weight: weight.toString(), proof },
    gas: CLAIM_GAS,
    deposit: CLAIM_DEPOSIT,
  };
  return { receiverId: token, actions: [call] };
}

/** The factory's owner calls (for the admin script's printed commands and tests). */
export const setCommunityArgs = (token: string, root: string, totalWeight: bigint, snapshotRef: string) =>
  ({ token, root, total_weight: totalWeight.toString(), snapshot_ref: snapshotRef });
export const setFeeReceiverArgs = (token: string, receiver: string) => ({ token, receiver });

/** The on-chain snapshot_ref = the public path + `#sha256=<hex of the file bytes>` (<= 256
 *  printable bytes). The file itself carries `snapshot_ref` = the bare path (it cannot contain
 *  its own hash); the page checks the fetched bytes against the on-chain hash. */
export async function snapshotRef(token: string, epoch: number, fileBytes: Uint8Array): Promise<string> {
  const ref = `${snapshotPath(token, epoch)}#sha256=${toHex(await sha256(fileBytes))}`;
  if (ref.length > MAX_SNAPSHOT_REF || !/^[\x21-\x7e]+$/.test(ref)) throw new Error("snapshot_ref too long or not printable");
  return ref;
}

export { sha256 as sha256Bytes };

/** The `#sha256=` fragment of an on-chain snapshot_ref, if any. */
export const refHash = (ref: string) => /#sha256=([0-9a-f]{64})$/.exec(ref)?.[1] ?? null;
