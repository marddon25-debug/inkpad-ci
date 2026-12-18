// Supply kept aside at an Arc launch (contracts/src/arc/ArcV3Launcher.sol `launchWithAllocations`
// + ArcAllocationVault). Shared by the create page, the permit route and the token page, so the
// client, the server and the contract apply ONE set of rules. Pure: no React, no server imports.
//
// The passkey gates who can CREATE allocations. Disclosure is never gated: every allocation is
// emitted on chain and shown on the create summary, the token page and the holder list.
import { recipientBlockReason } from "@/lib/recipientSafety";

export const ARC_ALLOC_MAX = 20;
export const ARC_ALLOC_DEFAULT_CAP_BPS = 2_000; // non-owner launches (owner-settable up to the hard cap)
export const ARC_ALLOC_HARD_CAP_BPS = 3_000;
export const ARC_ALLOC_MAX_LOCK_SECONDS = 10 * 365 * 86_400;
export const ARC_ALLOC_PERMIT_MAX_TTL_SECONDS = 30 * 60;
export const ARC_ALLOC_CHAIN_ID = 5042;
export const ARC_TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;

export type ArcAllocLock = 0 | 1 | 2; // NONE, CLIFF, LINEAR
export const ARC_ALLOC_LOCK_NAMES = ["unlocked", "cliff", "vesting"] as const;

export interface ArcAllocation {
  recipient: `0x${string}`;
  bps: number;
  lock: ArcAllocLock;
  cliff: bigint; // unix seconds; 0 for unlocked
  duration: bigint; // seconds; LINEAR only
}

export interface ArcAllocationPermit {
  salt: `0x${string}`;
  nonce: bigint;
  deadline: bigint;
  signature: `0x${string}`;
}

/** What the creator types. Percent of supply with up to 2 decimals (= whole bps). */
export interface ArcAllocationDraft {
  recipient: string;
  pct: string;
  lock: "none" | "cliff" | "linear";
  cliffDate: string; // yyyy-mm-dd (UTC midnight); for linear, when vesting starts (blank = at launch)
  durationDays: string; // linear only
}

export const ARC_ALLOC_PERMIT_TYPES = {
  AllocationPermit: [
    { name: "creator", type: "address" },
    { name: "allocations", type: "Allocation[]" },
    { name: "salt", type: "bytes32" },
    { name: "name", type: "string" },
    { name: "symbol", type: "string" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
  Allocation: [
    { name: "recipient", type: "address" },
    { name: "bps", type: "uint16" },
    { name: "lock", type: "uint8" },
    { name: "cliff", type: "uint64" },
    { name: "duration", type: "uint64" },
  ],
} as const;

/** EIP-712 domain of the launcher that verifies the permit. ArcV4Launcher (Uniswap v4, LP locked
 *  forever, on-chain platform fee) is the one to deploy; ArcV3Launcher is superseded. */
export const ARC_ALLOC_DOMAIN_NAME = "ArcV4Launcher";
/** The anti-snipe launcher's own EIP-712 name (ArcV4LauncherAS: EIP712("ArcV4LauncherAS", "1")). */
export const ARC_ALLOC_DOMAIN_NAME_AS = "ArcV4LauncherAS";
/** The live dyn-fee launcher signs under its own contract name (eip712Domain() on 0x99c0… returns
 *  "ArcV4LauncherDyn", read 2026-10-24) - a permit under the base name is rejected there. */
export const ARC_ALLOC_DOMAIN_NAME_DYN = "ArcV4LauncherDyn";
export const ARC_DYN_LAUNCHER_MAINNET = "0x99c09120d75a822b5dcdf1341d2400bc3ea5db34";
export function arcAllocDomain(launcher: `0x${string}`, chainId = ARC_ALLOC_CHAIN_ID, name: string = ARC_ALLOC_DOMAIN_NAME) {
  return { name, version: "1", chainId, verifyingContract: launcher } as const;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";
/** Hardhat / Anvil default accounts 0-9: their keys are public, and sweeper bots drain them within a block
 *  (a 2% $UNIPAD allocation was lost this way, 2026-11-02). */

/** Contract-identical checks (see ArcV3Launcher._checkAllocations). `excluded` = launcher, vault,
 *  locker, router, fee recipient, USDC when known. Returns "" when the list would be accepted. */
export function arcAllocationError(list: readonly ArcAllocation[], nowSec: bigint, capBps: number, excluded: readonly string[] = []): string {
  if (list.length === 0) return "";
  if (list.length > ARC_ALLOC_MAX) return `At most ${ARC_ALLOC_MAX} allocation wallets.`;
  const seen = new Set<string>();
  const banned = new Set([ZERO, DEAD, ...excluded.map((a) => a.toLowerCase())]);
  const horizon = nowSec + BigInt(ARC_ALLOC_MAX_LOCK_SECONDS);
  let sum = 0;
  for (const [i, a] of list.entries()) {
    const n = `Allocation ${i + 1}`;
    if (typeof a.recipient !== "string" || !ADDR.test(a.recipient)) return `${n}: enter a 0x… wallet address.`;
    const r = a.recipient.toLowerCase();
    if (banned.has(r)) return `${n}: that address can't hold an allocation (zero, burn or platform contract).`;
    // every published-key wallet (dev mnemonics, keys 1..1000), burn address and known sweeper: lib/recipientSafety.ts
    const blocked = recipientBlockReason(r);
    if (blocked) return `${n}: ${blocked}`;
    if (seen.has(r)) return `${n}: each wallet once.`;
    seen.add(r);
    if (!Number.isInteger(a.bps) || a.bps <= 0 || a.bps > ARC_ALLOC_HARD_CAP_BPS) return `${n}: a share like 1 or 2.5 (% of supply).`;
    if (a.lock === 0) {
      if (a.cliff !== 0n || a.duration !== 0n) return `${n}: an unlocked allocation has no dates.`;
    } else if (a.lock === 1) {
      if (a.duration !== 0n) return `${n}: a cliff has no vesting duration.`;
      if (a.cliff <= nowSec) return `${n}: the unlock date must be in the future.`;
      if (a.cliff > horizon) return `${n}: the unlock date is more than 10 years away.`;
    } else if (a.lock === 2) {
      if (a.duration <= 0n || a.duration > BigInt(ARC_ALLOC_MAX_LOCK_SECONDS)) return `${n}: vesting lasts 1 day to 10 years.`;
      if (a.cliff > horizon) return `${n}: vesting starts more than 10 years away.`;
    } else return `${n}: unknown lock.`;
    sum += a.bps;
  }
  if (sum > capBps) return `Allocations add up to ${(sum / 100).toFixed(2)}% of supply; the limit is ${(capBps / 100).toFixed(0)}%.`;
  return "";
}

/** Draft rows -> contract allocations. Throws a readable message on the first bad row. */
export function arcAllocationsFromDrafts(drafts: readonly ArcAllocationDraft[]): ArcAllocation[] {
  return drafts.map((d, i) => {
    const n = `Allocation ${i + 1}`;
    const pct = d.pct.trim();
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(pct)) throw new Error(`${n}: a share like 1 or 2.5 (% of supply, 2 decimals).`);
    const bps = Math.round(Number(pct) * 100);
    const recipient = d.recipient.trim() as `0x${string}`;
    if (d.lock === "none") return { recipient, bps, lock: 0, cliff: 0n, duration: 0n };
    const date = d.cliffDate.trim();
    let cliff = 0n;
    if (date) {
      const ms = Date.parse(`${date}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(ms)) throw new Error(`${n}: pick a date.`);
      cliff = BigInt(Math.floor(ms / 1000));
    } else if (d.lock === "cliff") throw new Error(`${n}: pick the unlock date.`);
    if (d.lock === "cliff") return { recipient, bps, lock: 1, cliff, duration: 0n };
    const days = d.durationDays.trim();
    if (!/^\d{1,4}$/.test(days) || Number(days) < 1) throw new Error(`${n}: vesting length in days (1 or more).`);
    return { recipient, bps, lock: 2, cliff, duration: BigInt(Number(days) * 86_400) };
  });
}

export const arcAllocTotalBps = (list: readonly { bps: number }[]) => list.reduce((s, a) => s + a.bps, 0);
export const fmtAllocPct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
const day = (sec: bigint | number) => new Date(Number(sec) * 1000).toISOString().slice(0, 10);

/** One line per allocation, for the create summary shown before signing. */
export function describeArcLock(a: { lock: number; cliff: bigint; duration: bigint }, nowSec: bigint): string {
  if (a.lock === 0) return "Unlocked at launch";
  if (a.lock === 1) return `Locked until ${day(a.cliff)}, then all at once`;
  const days = Number(a.duration / 86_400n);
  if (a.cliff <= nowSec) return `Vests linearly over ${days} day${days === 1 ? "" : "s"} from launch`;
  return `Vests linearly ${day(a.cliff)} → ${day(a.cliff + a.duration)}`;
}

/** The vault's on-chain grant, as `statusOf` returns it. */
export interface ArcGrantView {
  beneficiary: string;
  lock: number;
  bps: number;
  start: bigint;
  duration: bigint;
  amount: bigint;
  claimed: bigint;
  vested: bigint;
}

export function grantUnlockText(g: ArcGrantView, nowSec: bigint): string {
  if (g.lock === 0) return "Unlocked at launch";
  if (g.lock === 1) return nowSec >= g.start ? `Unlocked ${day(g.start)}` : `Unlocks ${day(g.start)}`;
  const end = g.start + g.duration;
  if (nowSec >= end) return `Fully vested ${day(end)}`;
  return nowSec < g.start ? `Vests ${day(g.start)} → ${day(end)}` : `Vesting until ${day(end)}`;
}

export function parsePermitJson(j: unknown): ArcAllocationPermit {
  const o = j as Record<string, unknown> | null;
  if (!o || typeof o.salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.salt) || typeof o.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(o.signature)
    || typeof o.nonce !== "string" || !/^\d{1,78}$/.test(o.nonce) || typeof o.deadline !== "string" || !/^\d{1,20}$/.test(o.deadline)) {
    throw new Error("The allocation permit came back malformed.");
  }
  return { salt: o.salt as `0x${string}`, nonce: BigInt(o.nonce), deadline: BigInt(o.deadline), signature: o.signature as `0x${string}` };
}
