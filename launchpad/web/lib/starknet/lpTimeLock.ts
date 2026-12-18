// STARKPad LP lock (cairo/lp_lock, StarkPadLpLock): anyone adds liquidity to a STARKPad token's Ekubo pool, locks the
// position for a time they choose, claims its trading fees while it is locked, and takes it back after the unlock.
// Pure and client-safe: the address, the duration rules, the call builders and the decoders. No network.
//
// The contract has no owner and no admin: only the account that locked a position can claim its fees (any time),
// extend it (later only) or withdraw it (after the unlock). Off until NEXT_PUBLIC_STARKPAD_LP_LOCK holds the
// deployed address (see cairo/lp_lock/DEPLOY.md).
import { EKUBO } from "./constants";
import { maxAlignedTick, poolKeyFelts, type PoolKey } from "./ekubo";
import { hexFelt, i129, snAddress, u256, type SnCall } from "./encode";

/** The deployed StarkPadLpLock, or "" (the feature is hidden). */
export const LP_TIME_LOCK: string = snAddress(process.env.NEXT_PUBLIC_STARKPAD_LP_LOCK ?? "");
export const lpTimeLockOn = (): boolean => !!LP_TIME_LOCK;

const DAY = 86_400;
/** The contract's cap (MAX_LOCK_SECONDS): 10 years from the block's time. */
export const MAX_LOCK_DAYS = 3650;
/** Slack kept under the cap and over "now" for the time between signing and the block (1 hour). */
const SLACK_S = 3_600;

export const LOCK_PRESETS = [
  { key: "30d", label: "30d", days: 30 },
  { key: "90d", label: "90d", days: 90 },
  { key: "180d", label: "180d", days: 180 },
  { key: "1y", label: "1y", days: 365 },
] as const;
export type LockChoice = { days: number } | { date: string };

/** Unix seconds the lock ends for a preset (`days` from now) or a custom calendar date ("YYYY-MM-DD", 00:00 UTC).
 *  `from` (an extend): days count from the later of now and the current unlock. null = not allowed (in the past,
 *  under an hour away, over 10 years out, or not a date). */
export function unlockAtFor(c: LockChoice, nowS: number, from = 0): number | null {
  let t: number;
  if ("days" in c) {
    if (!(Number.isFinite(c.days) && c.days > 0)) return null;
    t = Math.max(nowS, from) + Math.round(c.days * DAY);
  } else {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(c.date.trim());
    if (!m) return null;
    t = Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000;
    if (!Number.isFinite(t)) return null;
  }
  if (t <= nowS + SLACK_S || t <= from) return null;
  if (t - nowS > MAX_LOCK_DAYS * DAY - SLACK_S) return null;
  return t;
}

/** Only pools with no extension take outside liquidity: a taxed launch (tax-pool extension) and a fee-locker launch
 *  (the locker is the extension) refuse every position but the launch's own. */
export const poolTakesLiquidity = (extension: string): boolean => {
  try {
    return BigInt(extension || "0x0") === 0n;
  } catch {
    return false;
  }
};

/** The full price range for a tick spacing: a position that holds both tokens at any price. */
export const fullRange = (tickSpacing: number) => ({ lower: -maxAlignedTick(tickSpacing), upper: maxAlignedTick(tickSpacing) });
const boundsFelts = (b: { lower: number; upper: number }) => [...i129(b.lower), ...i129(b.upper)];

/**
 * A full-range deposit at the pool's price: given the amount of ONE side (raw), the other side's amount and the
 * liquidity it buys. Ekubo: amount0 = L (1/sp - 1/su), amount1 = L (sp - sl), sqrt prices in token1/token0 raw.
 * `minLiquidity` keeps `slippageBps` under it (a price moved in between gives less: the deposit then reverts).
 */
export function fullRangeDeposit(a: { sqrtRatioX128: bigint; tickSpacing: number; side: 0 | 1; amountRaw: bigint; slippageBps?: number }): { amount0: bigint; amount1: bigint; minLiquidity: bigint } | null {
  const sp = Number(a.sqrtRatioX128) / 2 ** 128;
  if (!(sp > 0) || !Number.isFinite(sp) || a.amountRaw <= 0n) return null;
  const r = fullRange(a.tickSpacing);
  const sl = Math.sqrt(1.000001 ** r.lower), su = Math.sqrt(1.000001 ** r.upper);
  const per0 = 1 / sp - 1 / su, per1 = sp - sl; // amount per unit of liquidity
  if (!(per0 > 0 && per1 > 0)) return null;
  const L = a.side === 0 ? Number(a.amountRaw) / per0 : Number(a.amountRaw) / per1;
  const other = BigInt(Math.ceil(L * (a.side === 0 ? per1 : per0)));
  const amount0 = a.side === 0 ? a.amountRaw : other, amount1 = a.side === 1 ? a.amountRaw : other;
  const minLiquidity = BigInt(Math.floor(L * (1 - (a.slippageBps ?? 200) / 10_000)));
  if (amount0 <= 0n || amount1 <= 0n || minLiquidity <= 0n) return null;
  return { amount0, amount1, minLiquidity };
}

/** Add liquidity and lock it, ONE transaction: both tokens to Ekubo Positions, the lock mints the position into
 *  itself for the caller, and Positions hands back whatever the deposit did not use. */
export function addAndLockCalls(a: { lock?: string; key: PoolKey; bounds: { lower: number; upper: number }; amount0: bigint; amount1: bigint; minLiquidity: bigint; unlockAt: number }): SnCall[] {
  const lock = a.lock || LP_TIME_LOCK;
  if (!lock) throw new Error("the LP lock is not deployed yet");
  if (!poolTakesLiquidity(a.key.extension)) throw new Error("this pool takes no outside liquidity");
  if (a.amount0 <= 0n && a.amount1 <= 0n) throw new Error("nothing to add");
  const pay = (t: string, v: bigint): SnCall[] => (v > 0n ? [{ contract_address: t, entry_point: "transfer", calldata: [EKUBO.positions, ...u256(v)] }] : []);
  const clear = (t: string): SnCall => ({ contract_address: EKUBO.positions, entry_point: "clear", calldata: [hexFelt(BigInt(t))] });
  return [
    ...pay(a.key.token0, a.amount0),
    ...pay(a.key.token1, a.amount1),
    { contract_address: lock, entry_point: "mint_and_lock", calldata: [...poolKeyFelts(a.key), ...boundsFelts(a.bounds), hexFelt(a.minLiquidity), hexFelt(a.unlockAt)] },
    ...(a.amount0 > 0n ? [clear(a.key.token0)] : []),
    ...(a.amount1 > 0n ? [clear(a.key.token1)] : []),
  ];
}

/** Lock a position NFT the wallet already holds: approve the lock for it, then lock (one transaction). */
export function lockExistingCalls(a: { lock?: string; id: bigint; key: PoolKey; bounds: { lower: number; upper: number }; unlockAt: number }): SnCall[] {
  const lock = a.lock || LP_TIME_LOCK;
  if (!lock) throw new Error("the LP lock is not deployed yet");
  return [
    { contract_address: EKUBO.positionsNft, entry_point: "approve", calldata: [lock, ...u256(a.id)] },
    { contract_address: lock, entry_point: "lock", calldata: [hexFelt(a.id), ...poolKeyFelts(a.key), ...boundsFelts(a.bounds), hexFelt(a.unlockAt)] },
  ];
}

const one = (entry: string, args: (bigint | number)[], lock = LP_TIME_LOCK): SnCall => {
  if (!lock) throw new Error("the LP lock is not deployed yet");
  return { contract_address: lock, entry_point: entry, calldata: args.map((v) => hexFelt(v)) };
};
export const claimFeesCall = (id: bigint, lock?: string) => one("claim_fees", [id], lock);
export const withdrawCall = (id: bigint, lock?: string) => one("withdraw", [id], lock);
export const extendCall = (id: bigint, unlockAt: number, lock?: string) => one("extend", [id, unlockAt], lock);

export interface LpLockRecord {
  owner: string;
  key: PoolKey;
  bounds: { lower: number; upper: number };
  unlockAt: number;
  lockedAt: number;
}
const i129Of = (mag: string, sign: string) => Number(BigInt(mag)) * (BigInt(sign) ? -1 : 1);
/** get_lock's 12 felts: owner, PoolKey (5), Bounds (2 x i129), unlock_at, locked_at. null = no lock / short. */
export function decodeLock(f: string[]): LpLockRecord | null {
  if (f.length < 12 || BigInt(f[0]) === 0n) return null;
  return {
    owner: snAddress(f[0]),
    key: { token0: snAddress(f[1]), token1: snAddress(f[2]), fee: BigInt(f[3]), tickSpacing: Number(BigInt(f[4])), extension: hexFelt(BigInt(f[5])) },
    bounds: { lower: i129Of(f[6], f[7]), upper: i129Of(f[8], f[9]) },
    unlockAt: Number(BigInt(f[10])),
    lockedAt: Number(BigInt(f[11])),
  };
}
/** locks_of's Array<u64>: [length, ...ids]. */
export const decodeIds = (f: string[]): bigint[] => {
  const n = Number(BigInt(f[0] ?? "0x0"));
  return f.slice(1, 1 + n).map((x) => BigInt(x));
};
/** Positions.get_token_info: sqrt_ratio (u256), tick (i129), liquidity, amount0, amount1, fees0, fees1. */
export function decodeTokenInfo(f: string[]): { liquidity: bigint; amount0: bigint; amount1: bigint; fees0: bigint; fees1: bigint } | null {
  if (f.length < 9) return null;
  const [liquidity, amount0, amount1, fees0, fees1] = f.slice(4, 9).map((x) => BigInt(x));
  return { liquidity, amount0, amount1, fees0, fees1 };
}

/** "locked" until the unlock time, then "unlocked" (withdraw opens). */
export const lockPhase = (unlockAt: number, nowS: number): "locked" | "unlocked" => (nowS >= unlockAt ? "unlocked" : "locked");
