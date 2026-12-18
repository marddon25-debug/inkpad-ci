// $STARKPAD migration v3 (StarkpadMigrationV3, cairo/starkpad_migration/src/migration_v3.cairo): the wallet calls,
// the contract's views decoded, the claim window's facts and which single state the claim panel is in. Pure and
// client-safe (no SDK, plain bigints), shared by the page, the API and scripts/starkpad-migration-site.test.mjs.
//
// The one claim entry point (u256 = (low, high); Span<felt252> = length, then the items):
//   migrate(amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress) -> u256
// The caller must be the snapshot holder (leaf = poseidon('STARKPAD_MIG_V3', old token, snapshot block, holder,
// entitled.low, entitled.high)) and must have approved `amount` old tokens, so the wallet sends ONE multicall:
// [oldToken.approve(migration, amount), migration.migrate(amount, entitled, proof, recipient)]. Claims are cumulative
// (partial claims are fine) and never pass the leaf. There is no supplement tree and no late claim in v3.
import { fromU256, hexFelt, snAddress, u256, type SnCall } from "../encode";

/** Longer proofs are refused (a 2^64-leaf tree; the real one is about 11 deep). */
export const MAX_PROOF = 64;
export const DAY = 86_400;
/** The contract's constants (migration_v3.cairo): extend step, extension cap, pause credit, sweep grace. */
export const MAX_EXTEND_STEP = 30 * DAY;
export const MAX_CLAIM_WINDOW = 90 * DAY;
export const MAX_PAUSE_CREDIT = 30 * DAY;
export const SWEEP_GRACE = 30 * DAY;

const posU256 = (v: bigint, what: string) => {
  if (typeof v !== "bigint" || v <= 0n || v >> 256n) throw new Error(`${what} must be a positive amount`);
  return u256(v);
};
const addr = (a: string, what: string) => {
  const c = snAddress(a);
  if (!c) throw new Error(`${what} is not a Starknet address`);
  return c;
};

/** ERC-20 approve(spender, amount). */
export function approveCall(token: string, spender: string, amount: bigint): SnCall {
  return { contract_address: addr(token, "token"), entry_point: "approve", calldata: [hexFelt(BigInt(addr(spender, "spender"))), ...posU256(amount, "approve amount")] };
}

/** Calldata of migrate: amount (u256), entitled (u256), proof (Span: length, then items), recipient. */
export function migrateCalldata(amount: bigint, entitled: bigint, proof: string[], recipient: string): string[] {
  const a = posU256(amount, "amount");
  const e = posU256(entitled, "snapshot amount");
  if (amount > entitled) throw new Error("amount is above the snapshot amount");
  if (!Array.isArray(proof) || proof.length > MAX_PROOF) throw new Error("bad proof");
  const p = proof.map((x) => hexFelt(BigInt(x)));
  return [...a, ...e, hexFelt(p.length), ...p, hexFelt(BigInt(addr(recipient, "recipient")))];
}

/** The one multicall: approve exactly `amount` of the old token to the migration contract, then migrate it. */
export function migrateCalls(p: { oldToken: string; migration: string; recipient: string; amount: bigint; entitled: bigint; proof: string[] }): SnCall[] {
  const migration = addr(p.migration, "migration contract");
  const data = migrateCalldata(p.amount, p.entitled, p.proof, p.recipient);
  return [approveCall(p.oldToken, migration, p.amount), { contract_address: migration, entry_point: "migrate", calldata: data }];
}

/** What is left of a snapshot amount: entitled - claimed, never below 0. */
export const leftOf = (entitled: bigint, claimed: bigint) => (entitled > claimed ? entitled - claimed : 0n);
/** What can be migrated now: what is left, but no more than the old tokens this wallet holds. */
export const migratable = (left: bigint, balance: bigint) => (balance <= 0n || left <= 0n ? 0n : left < balance ? left : balance);
/** Old tokens in the wallet beyond what its snapshot amount still covers (bought after the snapshot, or already
 *  covered): these cannot be converted. */
export const uncovered = (left: bigint, balance: bigint) => (balance > left ? balance - (left > 0n ? left : 0n) : 0n);

// ---- views ---------------------------------------------------------------------------------------

/** TotalsV3 (14 felts). */
export interface MigrationTotals { migrated: string; oldSold: string; strkOut: string; strkToBids: string; liquidityAdded: string; dustToRewards: string; rewardsRecycled: string; sweeps: number }
/** WindowsV3 (12 felts): unix seconds. claimUntil == start + claimSecs + extendedBy + pauseCredit, always. */
export interface MigrationWindows {
  start: number; claimUntil: number; paused: boolean; pausedAt: number; pausedTotal: number; sweptAt: number; sweptBlock: number;
  claimSecs: number; extendedBy: number; pauseCredit: number; extendCap: number; sweepFreeAt: number;
}
/** SetupV3 (12 felts). `pauser` / `owner` are "" when 0 (no pause key / nobody can extend). */
export interface MigrationSetup {
  oldToken: string; newToken: string; quote: string; core: string; locker: string; launchId: number;
  root: string; snapshotBlock: number; mainTotal: string; pauser: string; owner: string;
}

const need = (r: string[], n: number, what: string) => {
  if (!Array.isArray(r) || r.length !== n) throw new Error(`${what}: ${Array.isArray(r) ? r.length : 0} felts, want ${n}`);
};
const num = (f: string) => {
  const v = BigInt(f);
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("u64 above the safe range");
  return Number(v);
};
const bool = (f: string) => {
  const v = BigInt(f);
  if (v !== 0n && v !== 1n) throw new Error("not a bool");
  return v === 1n;
};
const felt = (f: string) => hexFelt(BigInt(f));
const ca = (f: string) => "0x" + BigInt(f).toString(16).padStart(64, "0");
/** A key that may be 0 (none): "" for 0. */
const key = (f: string) => (BigInt(f) === 0n ? "" : ca(f));

/** totals() -> { migrated, old_sold, strk_out, strk_to_bids: u256; liquidity_added: u128; dust_to_rewards, rewards_recycled: u256; sweeps: u64 }. */
export function decodeTotals(r: string[]): MigrationTotals {
  need(r, 14, "totals");
  const w = (i: number) => String(fromU256(r[i], r[i + 1]));
  return { migrated: w(0), oldSold: w(2), strkOut: w(4), strkToBids: w(6), liquidityAdded: String(BigInt(r[8])), dustToRewards: w(9), rewardsRecycled: w(11), sweeps: num(r[13]) };
}

/** windows() -> { start, claim_until: u64; paused: bool; paused_at, paused_total, swept_at, swept_block, claim_secs,
 *  extended_by, pause_credit, extend_cap, sweep_free_at: u64 } (the same order as the kit's windowsOf). */
export function decodeWindows(r: string[]): MigrationWindows {
  need(r, 12, "windows");
  return {
    start: num(r[0]), claimUntil: num(r[1]), paused: bool(r[2]), pausedAt: num(r[3]), pausedTotal: num(r[4]), sweptAt: num(r[5]), sweptBlock: num(r[6]),
    claimSecs: num(r[7]), extendedBy: num(r[8]), pauseCredit: num(r[9]), extendCap: num(r[10]), sweepFreeAt: num(r[11]),
  };
}

/** setup() -> { old_token, new_token, quote, core, locker, launch_id: u64, root, snapshot_block: u64, main_total: u256, pauser, owner }. */
export function decodeSetup(r: string[]): MigrationSetup {
  need(r, 12, "setup");
  return {
    oldToken: ca(r[0]), newToken: ca(r[1]), quote: ca(r[2]), core: ca(r[3]), locker: ca(r[4]), launchId: num(r[5]),
    root: felt(r[6]), snapshotBlock: num(r[7]), mainTotal: String(fromU256(r[8], r[9])), pauser: key(r[10]), owner: key(r[11]),
  };
}

/** A u256 view (claimed, pending_old, reserve_left). */
export function decodeU256(r: string[]): string {
  need(r, 2, "u256");
  return String(fromU256(r[0], r[1]));
}

// ---- the claim window ----------------------------------------------------------------------------

/** The window's facts for display, all read from `windows()` (never a hard-coded date) and `setup()` (pauser,
 *  owner). Re-audit L-2: never from `phase()` alone. Times are unix seconds; null = does not apply.
 *  - `end`: the current end (claim_until). It moves with an extension or with paused time given back.
 *  - `latestEnd`: the latest the end can still become: the 90-day extension cap (only with a window owner) plus the
 *    pause credit not used yet (only with a pause key). Equal to `end` once the window can no longer move.
 *  - `salePausedFrom`: when the sale becomes possible even while paused (sweep_free_at); only with a pause key. Not
 *    the earliest sale: unpaused, the sale is possible from `end`. */
export function windowFacts(w: MigrationWindows, s: { pauser: string; owner: string } | null, now: number) {
  const hasPauser = !!s?.pauser, hasOwner = !!s?.owner;
  const swept = w.sweptAt !== 0;
  // a window paused before its end may still resume (L-1); a closed, unpaused one never moves again
  const canMove = !swept && (now < w.claimUntil || (w.paused && w.pausedAt < w.claimUntil));
  const credit = hasPauser ? Math.max(0, MAX_PAUSE_CREDIT - w.pauseCredit) : 0;
  const base = hasOwner && w.extendCap > w.claimUntil ? w.extendCap : w.claimUntil;
  return {
    start: w.start,
    end: w.claimUntil,
    days: w.claimSecs > 0 ? Math.round(w.claimSecs / DAY) : null,
    extendedDays: w.extendedBy / DAY,
    latestEnd: canMove ? base + credit : w.claimUntil,
    salePausedFrom: hasPauser && !swept ? w.sweepFreeAt : null,
    swept,
  };
}

// ---- claim panel state ---------------------------------------------------------------------------

export type MigrateState =
  | "not-open" // not deployed, or the snapshot is not published / not wired: "not open yet"
  | "mismatch" // the contract on chain is not wired to this page's snapshot or tokens: no button
  | "unknown" // a read failed: show "-", offer nothing
  | "not-in-snapshot" // no leaf, holds no old tokens
  | "bought-after" // no leaf, but holds old tokens now: bought after the snapshot, cannot convert
  | "closed" // swept, or the window has ended and cannot resume
  | "paused" // a pause key exists and has paused claims
  | "claimed" // the whole snapshot amount is migrated
  | "no-balance" // something is left, but this wallet holds no old tokens now
  | "ready";

/** Which single state the claim panel shows. `checksOk`: the chain's setup matches this page's snapshot and tokens
 *  (null = not read). `entitled` 0n = not in the snapshot, null = unknown. */
export function migrateState(i: {
  live: boolean; checksOk: boolean | null; windows: MigrationWindows | null; now: number;
  entitled: bigint | null; claimed: bigint | null; balance: bigint | null;
}): MigrateState {
  if (!i.live) return "not-open";
  if (i.checksOk === false) return "mismatch";
  if (i.checksOk === null || !i.windows) return "unknown";
  const w = i.windows;
  if (w.sweptAt !== 0) return "closed";
  // paused before the end: claims refused now, the window may resume when the pause is lifted (re-audit L-1)
  if (w.paused && (w.pausedAt < w.claimUntil || i.now < w.claimUntil)) return "paused";
  if (i.now >= w.claimUntil) return "closed";
  if (i.entitled === null) return "unknown";
  if (i.entitled === 0n) {
    if (i.balance === null) return "not-in-snapshot";
    return i.balance > 0n ? "bought-after" : "not-in-snapshot";
  }
  if (i.claimed === null) return "unknown";
  if (leftOf(i.entitled, i.claimed) === 0n) return "claimed";
  if (i.balance === null) return "unknown";
  if (i.balance <= 0n) return "no-balance";
  return "ready";
}

/** part / whole as a percentage (two decimals, exact integer math), or null when the whole is 0 or unknown. */
export function pctOf(part: string | bigint | null | undefined, whole: string | bigint | null | undefined): number | null {
  try {
    if (part == null || whole == null) return null;
    const p = BigInt(part), w = BigInt(whole);
    if (w <= 0n || p < 0n) return null;
    return Number((p * 10_000n) / w) / 100;
  } catch {
    return null;
  }
}

/** The last 6 hex digits of an address: what people compare when they check the new token. */
export const tail6 = (a: string) => (snAddress(a) ? snAddress(a).slice(-6) : "");
