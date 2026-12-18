// Opt-in COMMUNITY TREASURY for Arc launches (contracts/src/arc/community, see COMMUNITY_TREASURY.md).
// Instead of putting the bundle in creator-derived burner wallets, the creator sends that share to a
// per-launch CommunityTreasury clone: the tokens (and the USDC they are sold for) leave only through a
// proposal holders pass (vote-escrow, snapshot after a voting delay, quorum, timelock, fixed payee).
// Pure helpers here (offline-tested in scripts/community-treasury.test.mjs); chain calls live in
// lib/client/communityTreasury.ts.
//
// Behind a flag: off unless NEXT_PUBLIC_ARC_COMMUNITY_TREASURY is exactly "1" AND a factory address is
// configured (literal refs so Next inlines them). NOT deployed on mainnet until audited.
import { getAddress, isAddress, type Address } from "viem";

export const CT_FLAG = process.env.NEXT_PUBLIC_ARC_COMMUNITY_TREASURY === "1";
const RAW_FACTORY = process.env.NEXT_PUBLIC_ARC_CT_FACTORY ?? "";
export const CT_FACTORY: Address | null = isAddress(RAW_FACTORY) ? getAddress(RAW_FACTORY) : null;
export const CT_ON = CT_FLAG && CT_FACTORY !== null;

export const CT_KIND = ["Sell tokens", "Send tokens", "Send USDC"] as const;
export const CT_STATE = ["Pending", "Active", "Defeated", "Queued", "Executable", "Executed", "Canceled", "Expired"] as const;
export type CtKind = 0 | 1 | 2;
export type CtStateName = (typeof CT_STATE)[number];

export interface CtConfig {
  votingDelay: number;
  votingPeriod: number;
  timelock: number;
  executionWindow: number;
  quorumBps: number;
  proposalThresholdBps: number;
  maxSpendBps: number;
}

export interface CtDisclosure { creatorName: string; creatorRole: string; bundleNote: string; uri: string }

/** The contract's bounds (CommunityTreasury.MIN_/MAX_*), mirrored for form validation; the contract re-checks. */
export const CT_BOUNDS = {
  votingDelay: [3_600, 7 * 86_400],
  votingPeriod: [86_400, 14 * 86_400],
  timelock: [86_400, 14 * 86_400],
  executionWindow: [86_400, 30 * 86_400],
  quorumBps: [100, 2_000],
  proposalThresholdBps: [0, 500],
  maxSpendBps: [500, 10_000],
} as const satisfies Record<keyof CtConfig, readonly [number, number]>;

/** Defaults the create form submits: 1 d delay, 3 d vote, 2 d timelock, 7 d to execute, 3% quorum,
 *  0.5% to propose, at most 25% of the treasury per proposal. */
export const CT_DEFAULT_CONFIG: CtConfig = {
  votingDelay: 86_400,
  votingPeriod: 3 * 86_400,
  timelock: 2 * 86_400,
  executionWindow: 7 * 86_400,
  quorumBps: 300,
  proposalThresholdBps: 50,
  maxSpendBps: 2_500,
};

const MAX_TEXT = 280;
const MAX_URI = 512;
const bytes = (s: string) => new TextEncoder().encode(s).length;

export function ctConfigError(c: CtConfig): string | null {
  for (const k of Object.keys(CT_BOUNDS) as (keyof CtConfig)[]) {
    const [lo, hi] = CT_BOUNDS[k];
    const v = c[k];
    if (!Number.isInteger(v) || v < lo || v > hi) return `${k} must be between ${lo} and ${hi}.`;
  }
  return null;
}

/** Disclosure is optional, but what is given must fit the contract (280 bytes per field, 512 for the link). */
export function ctDisclosureError(d: CtDisclosure): string | null {
  if (bytes(d.creatorName) > MAX_TEXT) return "Name / initials: at most 280 bytes.";
  if (bytes(d.creatorRole) > MAX_TEXT) return "Role: at most 280 bytes.";
  if (bytes(d.bundleNote) > MAX_TEXT) return "Bundle note: at most 280 bytes.";
  if (bytes(d.uri) > MAX_URI) return "Link: at most 512 bytes.";
  if (d.uri && !/^(https:\/\/|ipfs:\/\/|ar:\/\/)/.test(d.uri)) return "Link must start with https://, ipfs:// or ar://.";
  return null;
}

export const ctDisclosureTrim = (d: CtDisclosure): CtDisclosure => ({
  creatorName: d.creatorName.trim(),
  creatorRole: d.creatorRole.trim(),
  bundleNote: d.bundleNote.trim(),
  uri: d.uri.trim(),
});

/** Parse a whole USDC amount (6 dp) for the treasury's share of the opening bundle. */
export function ctUsdcUnits(v: string): bigint {
  if (!/^(?:0|[1-9]\d{0,15})(?:\.\d{1,6})?$/.test(v.trim())) throw new Error("Treasury share must be a USDC amount with at most 6 decimals.");
  const [w, f = ""] = v.trim().split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}

/** The atomic launchAndBundle recipient list with the treasury in it. The treasury goes FIRST (so the
 *  launcher's last-recipient dust lands on a burner, not on governed funds) and is never also a burner. */
export function ctBundleRecipients(
  legs: { to: Address; usdc: bigint }[],
  treasury: Address,
  treasuryUsdc: bigint,
): { recipients: Address[]; usdcAmounts: bigint[] } {
  if (treasuryUsdc <= 0n) throw new Error("The treasury share must be above zero.");
  const t = getAddress(treasury);
  if (legs.some((l) => getAddress(l.to) === t)) throw new Error("The treasury cannot also be a bundle wallet.");
  return { recipients: [t, ...legs.map((l) => l.to)], usdcAmounts: [treasuryUsdc, ...legs.map((l) => l.usdc)] };
}

/** Insiders barred from voting: every bundle wallet (the creator is always added by the contract). */
export function ctInsiders(legs: { to: Address }[], creator: Address): Address[] {
  const c = getAddress(creator);
  return [...new Set(legs.map((l) => getAddress(l.to)))].filter((a) => a !== c);
}

export interface CtProposal {
  id: number;
  kind: CtKind;
  executed: boolean;
  canceled: boolean;
  proposer: Address;
  payee: Address;
  snapshot: number;
  voteEnd: number;
  eta: number;
  expiresAt: number;
  amount: bigint;
  minUsdcOut: bigint;
  quorumVotes: bigint;
  forVotes: bigint;
  againstVotes: bigint;
}

/** The contract's `state()` recomputed off-chain (for countdowns between reads); the chain value wins. */
export function ctState(p: CtProposal, nowSec: number): CtStateName {
  if (p.executed) return "Executed";
  if (p.canceled) return "Canceled";
  if (nowSec <= p.snapshot) return "Pending";
  if (nowSec <= p.voteEnd) return "Active";
  if (p.forVotes <= p.againstVotes || p.forVotes < p.quorumVotes) return "Defeated";
  if (nowSec < p.eta) return "Queued";
  if (nowSec <= p.expiresAt) return "Executable";
  return "Expired";
}

/** The next deadline a viewer cares about, as a label + unix time (null when final). */
export function ctNextDeadline(p: CtProposal, nowSec: number): { label: string; at: number } | null {
  switch (ctState(p, nowSec)) {
    case "Pending": return { label: "Voting opens", at: p.snapshot + 1 };
    case "Active": return { label: "Voting closes", at: p.voteEnd };
    case "Queued": return { label: "Executable from", at: p.eta };
    case "Executable": return { label: "Expires", at: p.expiresAt };
    default: return null;
  }
}

/** Quorum progress in [0,1] and whether FOR is currently ahead. */
export function ctTally(p: CtProposal): { quorum: number; forPct: number; passing: boolean } {
  const total = p.forVotes + p.againstVotes;
  const q = p.quorumVotes === 0n ? 1 : Math.min(1, Number((p.forVotes * 10_000n) / p.quorumVotes) / 10_000);
  const forPct = total === 0n ? 0 : Number((p.forVotes * 10_000n) / total) / 100;
  return { quorum: q, forPct, passing: p.forVotes > p.againstVotes && p.forVotes >= p.quorumVotes };
}

/** Human duration for config rows ("1 d", "6 h"). */
export function ctDuration(sec: number): string {
  if (sec % 86_400 === 0) return `${sec / 86_400} d`;
  if (sec % 3_600 === 0) return `${sec / 3_600} h`;
  return `${Math.round(sec / 60)} min`;
}

/** Plain-language summary of a proposal, as the vote UI shows it. Payee == creator is called out. */
export function ctDescribe(p: Pick<CtProposal, "kind" | "amount" | "minUsdcOut" | "payee">, symbol: string, creator: Address | null, fmtTok: (v: bigint) => string, fmtUsdc: (v: bigint) => string): string {
  const who = creator && getAddress(p.payee) === getAddress(creator) ? `${p.payee} (the creator)` : p.payee;
  if (p.kind === 0) return `Sell ${fmtTok(p.amount)} ${symbol} for at least ${fmtUsdc(p.minUsdcOut)} USDC, proceeds to ${who}`;
  if (p.kind === 1) return `Send ${fmtTok(p.amount)} ${symbol} to ${who}`;
  return `Send ${fmtUsdc(p.amount)} USDC to ${who}`;
}

/** Largest m in [lo, ∞) with ok(m) true, to ~0.1% (ok must be monotone: true up to the live payout, false above).
 *  Throws when ok(lo) is false (the voted floor no longer clears). At most ~60 probes. */
export async function ctBisectMax(ok: (m: bigint) => Promise<boolean>, lo: bigint): Promise<bigint> {
  if (lo < 1n) lo = 1n;
  if (!(await ok(lo))) throw new Error("The live price is below the voted floor; the sale cannot execute now.");
  let hi = lo * 2n;
  for (let i = 0; i < 40 && (await ok(hi)); i++) { lo = hi; hi *= 2n; }
  while (hi - lo > lo / 1000n + 1n) {
    const mid = (lo + hi) / 2n;
    if (await ok(mid)) lo = mid; else hi = mid;
  }
  return lo;
}

/** The executor's floor: live quote minus slippage, never below the floor holders voted for. */
export function ctSaleFloor(live: bigint, voted: bigint, slippageBps: number): bigint {
  const m = (live * BigInt(10_000 - slippageBps)) / 10_000n;
  return m > voted ? m : voted;
}
