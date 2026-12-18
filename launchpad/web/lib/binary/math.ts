// Payout and round-state math of the Up / Down markets. Integer math that matches
// BinaryRounds.sol unit for unit (scripts/binary-markets.test.mjs pins it against the contract's
// own numbers). No imports: the browser and the node tests load it as is.

export const BPS = 10_000n;

/** Round statuses, as BinaryRounds.Status. */
export const STATUS = { None: 0, Open: 1, Up: 2, Down: 3, Refunded: 4 } as const;

export interface RoundLike {
  status: number;
  feeBps: number;
  betCloseTime: bigint | number;
  strikeTime: bigint | number;
  expiry: bigint | number;
  resolveDeadline: bigint | number;
  strikePublishTime: bigint | number;
  upPool: bigint;
  downPool: bigint;
  fee: bigint;
  minBet: bigint;
  maxWalletStake: bigint;
  maxPool: bigint;
}

export interface PositionLike {
  up: bigint;
  down: bigint;
  claimed: boolean;
}

/**
 * What a NEW stake of `amount` on one side receives if that side wins and nobody bets after it.
 * BinaryRounds.quotePayout: fee = floor(total * feeBps / 10000); payout = floor(amount * (total - fee) / side).
 */
export function impliedPayout(upPool: bigint, downPool: bigint, feeBps: number, up: boolean, amount: bigint): bigint {
  if (amount <= 0n) return 0n;
  const total = upPool + downPool + amount;
  const side = (up ? upPool : downPool) + amount;
  const fee = (total * BigInt(feeBps)) / BPS;
  return (amount * (total - fee)) / side;
}

/**
 * Payout per 1 staked on a side with the pools as they stand (no new stake), or null when that
 * side is empty (the first bet on an empty side would take the whole other pool minus the fee,
 * which no fixed multiple describes) or when the other side is empty (a one-sided round refunds).
 */
export function sideMultiple(upPool: bigint, downPool: bigint, feeBps: number, up: boolean): number | null {
  const side = up ? upPool : downPool;
  const other = up ? downPool : upPool;
  if (side === 0n || other === 0n) return null;
  const total = upPool + downPool;
  const net = total - (total * BigInt(feeBps)) / BPS;
  return Number((net * 10_000n) / side) / 10_000;
}

/** payout / stake as a number with 4 decimals, null for a zero stake. */
export function multipleOf(payout: bigint, stake: bigint): number | null {
  if (stake <= 0n) return null;
  return Number((payout * 10_000n) / stake) / 10_000;
}

export type Phase = "betting" | "closed" | "awaiting-strike" | "live" | "settling" | "overdue" | "up" | "down" | "refunded";

/** Where a round is at chain time `now` (seconds). */
export function roundPhase(r: RoundLike, now: number): Phase {
  if (r.status === STATUS.Up) return "up";
  if (r.status === STATUS.Down) return "down";
  if (r.status === STATUS.Refunded) return "refunded";
  if (now < Number(r.betCloseTime)) return "betting";
  if (now < Number(r.strikeTime)) return "closed";
  if (now > Number(r.resolveDeadline)) return "overdue"; // anyone can call cancel(): full refund
  if (now >= Number(r.expiry)) return "settling";
  return Number(r.strikePublishTime) === 0 ? "awaiting-strike" : "live";
}

/** What claim() pays for a FINAL round (BinaryRounds.claimable); 0 for an open round or a claimed position. */
export function claimableOf(r: RoundLike, p: PositionLike): bigint {
  if (p.claimed) return 0n;
  if (r.status === STATUS.Refunded) return p.up + p.down;
  if (r.status !== STATUS.Up && r.status !== STATUS.Down) return 0n;
  const stake = r.status === STATUS.Up ? p.up : p.down;
  const pool = r.status === STATUS.Up ? r.upPool : r.downPool;
  if (stake === 0n || pool === 0n) return 0n;
  return (stake * (r.upPool + r.downPool - r.fee)) / pool;
}

/**
 * What an open position would receive if its side won with the pools as they stand now. A wallet
 * with stakes on both sides gets the estimate for each side.
 */
export function estimateIfWins(r: RoundLike, p: PositionLike): { up: bigint; down: bigint } {
  const total = r.upPool + r.downPool;
  const net = total - (total * BigInt(r.feeBps)) / BPS;
  return {
    up: p.up > 0n && r.upPool > 0n ? (p.up * net) / r.upPool : 0n,
    down: p.down > 0n && r.downPool > 0n ? (p.down * net) / r.downPool : 0n,
  };
}

/** "12.5" -> 12500000n for 6 decimals. null for anything that is not a plain positive decimal. */
export function parseAmount(text: string, decimals: number): bigint | null {
  const t = text.trim().replace(/,/g, "");
  const m = /^(\d*)(?:\.(\d*))?$/.exec(t);
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null; // never round a user's amount for them
  const v = BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return v > 0n ? v : null;
}

export type TicketProblem = "closed" | "below-min" | "above-wallet-limit" | "above-pool-limit" | "balance";

/** Why the contract would refuse this bet, or null. Mirrors the checks in BinaryRounds.bet. */
export function ticketProblem(r: RoundLike, p: PositionLike | null, amount: bigint, balance: bigint | null, now: number): TicketProblem | null {
  if (r.status !== STATUS.Open || now >= Number(r.betCloseTime)) return "closed";
  if (amount < r.minBet) return "below-min";
  if ((p ? p.up + p.down : 0n) + amount > r.maxWalletStake) return "above-wallet-limit";
  if (r.upPool + r.downPool + amount > r.maxPool) return "above-pool-limit";
  if (balance !== null && amount > balance) return "balance";
  return null;
}

/** 125 -> "02:05", 3725 -> "1:02:05", negative -> "00:00". */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

/** 300 -> "5 min", 3600 -> "1 hour", 19800 -> "5 h 30 min". */
export function durationLabel(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  if (m === 0) return h === 1 ? "1 hour" : `${h} hours`;
  return `${h} h ${m} min`;
}

/** Oracle fixed point (mantissa * 10^expo) -> number, null when not recorded. */
export function oraclePrice(mantissa: bigint, expo: number, publishTime: bigint | number): number | null {
  if (Number(publishTime) === 0) return null;
  return Number(mantissa) * 10 ** expo;
}
