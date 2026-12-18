// Framework-free core of the LIVE server-watched conditional orders (stop / TP-SL / trailing / DCA).
// There is NO keyless, non-custodial stop/TP-SL/trailing/recurring protocol on Arc, so these orders
// are watched server-side against the observed market price and, when their trigger crosses, surface
// a one-tap "Execute now" that opens the trade ticket prefilled with a fresh quote the user signs.
// Nothing here (or the server) executes on its own — it only ARMS and FLAGS. The validation and the
// trigger evaluation are ported from the terminal's demo engine (paperpump lib/limit-orders.ts:
// placeLimit per-kind checks + settleLimits fill logic) so the launchpad fires on the same rules.
// Pure logic, no I/O, no server-only — unit-tested in scripts/conditions.test.mjs.
import { validateTwap } from "./twapRules";
import type { TwapFields } from "./twap";
import { DCA_INTERVALS, ORDER_EXPIRIES, EXIT_ONLY_KINDS, orderDirection, type OrderSide } from "./orders";

// Wallet-ownership proof for the conditional-order API. These orders carry no on-chain signature of
// their own (they only arm/flag), so to stop one wallet touching another's orders the API requires a
// short-lived signed capability: the user signs this message ONCE per ~30-min session, and the
// browser reuses the signature on every list / place / cancel / consume call (no repeated popups).
// The server recovers the signer and checks it equals the `maker` the request acts on.
export const CONDITION_AUTH_TTL_MS = 30 * 60 * 1000; // how long a session signature is reused
export const CONDITION_AUTH_MAX_TTL_MS = 45 * 60 * 1000; // the server rejects an expiry further out
export function conditionAuthMessage(maker: string, expMs: number): string {
  return `UniPad — manage advanced orders\nWallet: ${maker.toLowerCase()}\nValid until: ${new Date(expMs).toISOString()}\n\nSigning is free and off-chain. It authorizes this browser to place, view and cancel your conditional orders. It never moves funds.`;
}

// 'limit' is the WATCHED limit (buy at/below, sell at/above, then a one-tap market trade), not the
// on-chain Kyber limit order in lib/live/orders.ts - Kyber does not route the v4 launcher pools.
// 'move' fires on a % move from the value seen when the order was armed (+ up, - down).
export type ConditionKind = "stop" | "limit" | "bracket" | "trailing" | "move" | "dca";
export const CONDITION_KINDS: ConditionKind[] = ["stop", "limit", "bracket", "trailing", "move", "dca"];
/** What a price-shaped trigger compares against. Launcher tokens have a fixed supply, so a market
 *  cap threshold is a price threshold times that supply; it is stored as typed (USD market cap). */
export type ConditionBasis = "price" | "mcap";
/** The fixed supply of every UniPad launch (human units) - converts a market-cap line to a price. */
export const LAUNCH_SUPPLY = 1_000_000_000;
export const MOVE_MIN_PCT = 1;
export const MOVE_MAX_UP_PCT = 10_000;
export const MOVE_MAX_DOWN_PCT = 95;
export type ConditionStatus = "armed" | "triggered" | "done" | "cancelled" | "expired";

export interface ConditionOrder {
  id: string;
  maker: string; // lowercased wallet address
  chain: string; // launchpad chain key
  token: string; // lowercased token address
  symbol: string;
  side: OrderSide;
  kind: ConditionKind;
  /** Input amount for the market execute: the quote asset (USDC) on a buy, the token on a sell. */
  amount: string;
  slippageBps: number;
  trigger?: "above" | "below"; // stop: derived from side when absent (sell→below, buy→above)
  /** stop / limit / bracket / move compare against this; absent = price (orders placed before it existed). */
  basis?: ConditionBasis;
  limitPrice?: number; // stop / limit trigger (USD price, or USD market cap when basis = mcap)
  tpPrice?: number; // bracket take-profit (sell ≥)
  slPrice?: number; // bracket stop-loss (sell ≤)
  trail?: number; // trailing: % below the running peak
  peak?: number; // trailing: highest price seen since arming
  movePct?: number; // move: signed % from refValue
  refValue?: number; // move: the price / market cap seen when armed (same unit as basis)
  /** DCA / TWAP schedule. The TwapFields (price limit, jitter, pause, fills…) are absent on a plain DCA order. */
  dca?: { everyMs: number; rounds: number; done: number; nextAt: number } & TwapFields;
  status: ConditionStatus;
  reason?: string; // why it fired / a note
  lastPriceUsd?: number; // last observed price (display)
  lastMcapUsd?: number; // last observed market cap (display)
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  triggeredAt?: number;
  /** Which page trades it: our launches open /token, other Arc tokens (KyberSwap-routed) /terminal. */
  page?: "token" | "terminal";
}

export interface ConditionInput {
  maker: string;
  chain: string;
  token: string;
  symbol: string;
  side: OrderSide;
  kind: ConditionKind;
  amount: string;
  slippageBps: number;
  trigger?: "above" | "below";
  basis?: ConditionBasis;
  limitPrice?: number;
  tpPrice?: number;
  slPrice?: number;
  trail?: number;
  movePct?: number;
  /** `twap`: any interval 1 min..7 d (not only the DCA presets), with the optional per-slice limit and jitter. */
  dca?: { everyMs: number; rounds: number; twap?: boolean; limitPrice?: number; jitterPct?: number };
  durationMs?: number; // expiry for the non-dca kinds
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const num = (x: unknown): number => (typeof x === "number" ? x : Number(x));

/** Validate a conditional order request. Returns an error message, or null when it is placeable.
 *  Mirrors the terminal's placeLimit() per-kind checks so a valid-looking ticket actually places. */
export function validateCondition(input: ConditionInput): string | null {
  if (!ADDR.test(String(input.maker || ""))) return "Connect a wallet first.";
  if (!ADDR.test(String(input.token || ""))) return "Choose an ERC-20 token.";
  if (input.side !== "buy" && input.side !== "sell") return "Side: buy or sell.";
  if (!CONDITION_KINDS.includes(input.kind)) return "Unknown order type.";
  if (EXIT_ONLY_KINDS.has(input.kind) && input.side !== "sell") return "A take-profit / stop-loss or trailing stop exits a position, so it is a sell.";
  const amt = num(input.amount);
  if (!(amt > 0) || !Number.isFinite(amt)) return "Enter an amount.";
  if (!Number.isFinite(input.slippageBps) || input.slippageBps < 1 || input.slippageBps > 5000) return "Slippage tolerance is out of range.";
  if (input.basis != null && input.basis !== "price" && input.basis !== "mcap") return "Trigger on price or market cap.";
  const cap = input.basis === "mcap" ? 1e15 : 1e12;
  if (input.kind === "stop" || input.kind === "limit") {
    if (!(num(input.limitPrice) > 0) || num(input.limitPrice) > cap) return input.basis === "mcap" ? "Enter a valid market cap." : "Enter a valid trigger price.";
  } else if (input.kind === "move") {
    const p = num(input.movePct);
    if (!Number.isFinite(p) || Math.abs(p) < MOVE_MIN_PCT) return `Enter a move of at least ${MOVE_MIN_PCT}% up or down.`;
    if (p > MOVE_MAX_UP_PCT || p < -MOVE_MAX_DOWN_PCT) return `A move runs from -${MOVE_MAX_DOWN_PCT}% to +${MOVE_MAX_UP_PCT}%.`;
  } else if (input.kind === "bracket") {
    const tp = num(input.tpPrice), sl = num(input.slPrice);
    if (!(tp > 0) || !(sl > 0)) return "Set both a take-profit and a stop-loss price.";
    if (tp <= sl) return "Take-profit must be above the stop-loss.";
    if (tp > cap || sl > cap) return "Take-profit / stop-loss is out of range.";
  } else if (input.kind === "trailing") {
    const t = num(input.trail);
    if (!(t >= 0.5 && t <= 50)) return "Trailing distance must be between 0.5% and 50%.";
  } else if (input.kind === "dca" && input.dca?.twap) {
    const e = validateTwap(num(input.dca.everyMs), num(input.dca.rounds), input.dca.jitterPct == null ? 0 : num(input.dca.jitterPct), input.dca.limitPrice == null ? undefined : num(input.dca.limitPrice));
    if (e) return e;
  } else if (input.kind === "dca") {
    if (!input.dca || !DCA_INTERVALS.includes(input.dca.everyMs as (typeof DCA_INTERVALS)[number])) return "Choose a recurring interval of 1 hour, 6 hours, 1 day, or 1 week.";
    if (!Number.isInteger(input.dca.rounds) || input.dca.rounds < 2 || input.dca.rounds > 100) return "A recurring order runs 2 to 100 rounds.";
  }
  if (input.kind !== "dca" && input.durationMs != null && !ORDER_EXPIRIES.includes(input.durationMs as (typeof ORDER_EXPIRIES)[number])) return "Choose an expiry of 1 hour, 24 hours, or 7 days.";
  return null;
}

/** Build the stored order from a validated input (price seeds the trailing peak, price / market cap
 *  seeds a move's reference). `now` is injectable. */
export function newCondition(input: ConditionInput, now = Date.now(), seedPrice = 0, seedMcap = 0): ConditionOrder {
  const base = {
    id: input.maker.toLowerCase() + ":" + (globalThis.crypto?.randomUUID?.() ?? String(now) + Math.random().toString(16).slice(2)),
    maker: input.maker.toLowerCase(),
    chain: input.chain,
    token: input.token.toLowerCase(),
    symbol: input.symbol,
    side: input.side,
    kind: input.kind,
    amount: String(input.amount),
    slippageBps: input.slippageBps,
    status: "armed" as ConditionStatus,
    createdAt: now,
    updatedAt: now,
    ...(input.kind !== "trailing" && input.kind !== "dca" && input.basis === "mcap" ? { basis: "mcap" as ConditionBasis } : {}),
  };
  if (input.kind === "limit") {
    // Limit semantics: a buy fills at/below (buy the dip), a sell at/above (take profit).
    return { ...base, trigger: input.side === "buy" ? "below" : "above", limitPrice: num(input.limitPrice), expiresAt: now + (input.durationMs ?? 86400000) };
  }
  if (input.kind === "move") {
    const ref = input.basis === "mcap" ? seedMcap : seedPrice;
    return { ...base, movePct: num(input.movePct), refValue: ref > 0 ? ref : 0, expiresAt: now + (input.durationMs ?? 86400000) };
  }
  if (input.kind === "stop") {
    // Stop semantics (NOT the limit default): a sell is a stop-loss (fires below), a buy a breakout (fires above).
    return { ...base, trigger: input.trigger || (input.side === "sell" ? "below" : "above"), limitPrice: num(input.limitPrice), expiresAt: now + (input.durationMs ?? 86400000) };
  }
  if (input.kind === "bracket") {
    return { ...base, tpPrice: num(input.tpPrice), slPrice: num(input.slPrice), expiresAt: now + (input.durationMs ?? 86400000) };
  }
  if (input.kind === "trailing") {
    return { ...base, trail: num(input.trail), peak: seedPrice > 0 ? seedPrice : 0, expiresAt: now + (input.durationMs ?? 86400000) };
  }
  // dca
  const d = input.dca!;
  if (d.twap) {
    const jitter = d.jitterPct ? num(d.jitterPct) : 0;
    const dca = { everyMs: num(d.everyMs), rounds: num(d.rounds), done: 0, nextAt: now,
      ...(d.limitPrice ? { limitPrice: num(d.limitPrice) } : {}), ...(jitter ? { jitterPct: jitter } : {}),
      ...(seedPrice > 0 ? { startPrice: seedPrice } : {}), skipped: 0, fills: [] };
    return { ...base, dca, expiresAt: now + Math.ceil(dca.everyMs * dca.rounds * (1 + jitter / 100)) + 3600000 };
  }
  return { ...base, dca: { everyMs: d.everyMs, rounds: d.rounds, done: 0, nextAt: now }, expiresAt: now + d.everyMs * d.rounds + 3600000 };
}

export interface Evaluation {
  /** A price trigger crossed (stop/bracket/trailing) → the order should move to 'triggered'. */
  fire: boolean;
  /** A DCA round is due now. */
  dueRound: boolean;
  reason?: string;
  /** New trailing peak to persist (undefined = unchanged). */
  peak?: number;
}

/** Evaluate an armed order against the observed market price. PURE: the caller persists the result
 *  and the client surfaces the one-tap execute. Mirrors the terminal's settleLimits trigger logic;
 *  stop/bracket/trailing fire on the OBSERVED price touching the trigger (not a modeled quote). */
export function evaluateCondition(o: ConditionOrder, priceUsd: number, now = Date.now(), mcapUsd = priceUsd * LAUNCH_SUPPLY): Evaluation {
  if (o.status !== "armed") return { fire: false, dueRound: false };
  if (now >= o.expiresAt) return { fire: false, dueRound: false, reason: "expired" };
  if (o.kind === "dca") {
    const d = o.dca;
    if (!d || d.paused || now < d.nextAt) return { fire: false, dueRound: false };
    return { fire: false, dueRound: true };
  }
  if (!(priceUsd > 0)) return { fire: false, dueRound: false };
  if (o.kind === "trailing") {
    const peak = Math.max(o.peak || 0, priceUsd);
    const newPeak = !(o.peak! > 0) || priceUsd > (o.peak || 0) * 1.001 ? peak : undefined;
    if (priceUsd <= (peak || priceUsd) * (1 - o.trail! / 100)) return { fire: true, dueRound: false, reason: "Trailing stop hit.", peak: newPeak };
    return { fire: false, dueRound: false, peak: newPeak };
  }
  // Everything below compares the order's basis: the price, or the market cap.
  const mcap = o.basis === "mcap";
  const v = mcap ? mcapUsd : priceUsd;
  if (!(v > 0)) return { fire: false, dueRound: false };
  const what = mcap ? "Market cap" : "Price";
  if (o.kind === "bracket") {
    if (v >= o.tpPrice!) return { fire: true, dueRound: false, reason: "Take-profit hit." };
    if (v <= o.slPrice!) return { fire: true, dueRound: false, reason: "Stop-loss hit." };
    return { fire: false, dueRound: false };
  }
  if (o.kind === "move") {
    const ref = o.refValue || 0;
    const pct = o.movePct || 0;
    if (!(ref > 0) || !pct) return { fire: false, dueRound: false };
    const target = ref * (1 + pct / 100);
    const hit = pct > 0 ? v >= target : v <= target;
    return { fire: hit, dueRound: false, reason: hit ? `${what} moved ${pct > 0 ? "+" : ""}${pct}% since armed.` : undefined };
  }
  if (o.kind === "limit") {
    const hit = o.side === "buy" ? v <= o.limitPrice! : v >= o.limitPrice!;
    return { fire: hit, dueRound: false, reason: hit ? `${what} reached your ${o.side} limit.` : undefined };
  }
  // stop: the observed value touching the trigger arms a market order (not a price-improvement check).
  const dir = o.trigger || orderDirection({ side: o.side });
  const hit = dir === "below" ? v <= o.limitPrice! : v >= o.limitPrice!;
  return { fire: hit, dueRound: false, reason: hit ? (o.side === "sell" ? "Stop-loss hit." : "Breakout hit.") : undefined };
}
