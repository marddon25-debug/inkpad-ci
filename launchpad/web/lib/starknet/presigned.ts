// PRE-SIGNED TRIGGER ORDERS ON STARKNET (pure: browser, server and node tests). OFF unless the flag is set.
//
// Today a fired order waits for a tap in an open tab. With this, the user signs ONCE when placing: a SNIP-9 outside
// execution (lib/starknet/paymaster.ts builds and checks the exact message) that approves and sells a FIXED amount
// with a signed minimum out, executable only by the fee service's forwarder, only inside the order's own window, one
// use. The server stores it with the order and, when the trigger crosses, hands it to the fee service. The user's
// account pays the network fee inside that same transaction: STARKPad holds no relayer wallet and no key.
//
// What follows from "signed once", and is said in the UI before signing (snWorstFill):
//   - the amount is the one signed, not re-read when it fires. A leg that no longer fits the balance reverts
//     (nothing is sold) and asks for a new signature (snNeedsResign);
//   - the minimum out is a signed floor. A market that gaps below a stop-loss floor does NOT fill it;
//   - a stop-loss under a take-profit ladder is signed once per state ("after 0 take-profits", "after 1", ...), so
//     it still sells exactly what is left after each fill (snStopVariants / snPickVariant);
//   - cancelling removes the stored signature from STARKPad's server. Only a transaction can void it on chain.
// Trailing stops and recurring orders are not pre-signed (a trail's floor would have to move with the peak).
import type { SnOrder } from "./orderOps";

export const SN_PRESIGNED_ENABLED = process.env.NEXT_PUBLIC_STARKNET_ORDERS_PRESIGNED === "1";

/** The longest window one signature may cover (seconds): the longest order expiry, 7 days. */
export const PRESIGN_MAX_WINDOW_S = 7 * 86_400;
/** A signature with less than this left is not sent (the fee service needs time to land it). */
export const PRESIGN_MIN_LEFT_S = 30;

/** What is kept with an order. Bearer authority for ONE sale: never returned by an API, never logged. */
export interface SnPresign {
  /** The fee service's typed data, verified at signing to hash to our own message (paymaster.verifyPrepared). */
  typedData: unknown;
  signature: string[];
  /** The fee service's execution parameters for that message (fee mode, token, time bounds). */
  parameters: unknown;
  /** The token the fee is paid in and the most this one transaction may take of it (raw), as signed. */
  gasToken: string;
  feeRaw: string;
  /** Fixed at signing: what is sold (raw, of `sell`) and the least that must come back (raw, of `buy`). */
  amountRaw: string;
  minOutRaw: string;
  /** Unix seconds: usable from / until. */
  after: number;
  before: number;
  /** A stop-loss under a ladder: usable when exactly this many take-profits of its group have filled. */
  afterTps?: number;
}
/** What a list / stream response may say about it: that it exists, and its public terms. */
export interface SnPresignPublic { amountRaw: string; minOutRaw: string; feeRaw: string; gasToken: string; before: number; afterTps?: number }
export type SnPresignedOrder = SnOrder & { presign?: SnPresign[] };

/** Which orders can be pre-signed at all. */
export function snPresignable(o: Pick<SnOrder, "kind" | "side" | "basis">): { ok: true } | { ok: false; why: string } {
  if (o.kind === "trailing") return { ok: false, why: "A trailing stop follows the peak, so it can't be signed ahead. It needs this tab open." };
  if (o.kind === "dca") return { ok: false, why: "Recurring and TWAP orders are sent slice by slice. They need this tab open." };
  if (o.kind === "bracket") return { ok: false, why: "Place the take-profit and the stop-loss as separate legs to sign them ahead." };
  return { ok: true };
}

/** The trigger as a USD price per token, whatever the order compares (price, market cap, % move). 0 = unknown. */
export function snTriggerPriceUsd(
  o: Pick<SnOrder, "kind" | "basis" | "limitPrice" | "movePct" | "refValue">,
  now: { priceUsd: number; mcapUsd: number } | null | undefined,
): number {
  const mcap = o.basis === "mcap";
  // a market-cap figure becomes a price through the token's own price / market cap now (its supply)
  const perCap = mcap ? (now && now.priceUsd > 0 && now.mcapUsd > 0 ? now.priceUsd / now.mcapUsd : 0) : 1;
  if (!(perCap > 0)) return 0;
  if (o.kind === "move") {
    const ref = Number(o.refValue) || 0, pct = Number(o.movePct) || 0;
    return ref > 0 && pct ? ref * (1 + pct / 100) * perCap : 0;
  }
  const v = Number(o.limitPrice);
  return v > 0 ? v * perCap : 0;
}

const POW = (d: number) => 10n ** BigInt(d);
/** A positive finite number as a raw integer with `decimals`, rounded DOWN (never through a float product). */
export function toRawDown(x: number, decimals: number): bigint {
  if (!(x > 0) || !Number.isFinite(x)) return 0n;
  const s = x.toFixed(Math.min(decimals, 18));
  const [i, f = ""] = s.split(".");
  return BigInt(i) * POW(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/**
 * The signed floor. A sell of `amountRaw` tokens must bring back at least: amount x trigger price / STRK price, less
 * the slippage. A buy of `amountRaw` STRK must bring back at least: STRK x STRK price / trigger price, less the
 * slippage. Rounded down. 0 = a price is missing: nothing can be signed.
 */
export function snFloorRaw(p: { side: "buy" | "sell"; amountRaw: bigint; tokenDecimals: number; triggerUsd: number; strkUsd: number; slippageBps: number }): bigint {
  if (p.amountRaw <= 0n || !(p.triggerUsd > 0) || !(p.strkUsd > 0)) return 0n;
  const bps = BigInt(Math.min(9_999, Math.max(0, Math.round(p.slippageBps))));
  // the price ratio as a 1e18 fixed-point integer, so the amount itself never passes through a float
  const E = POW(18);
  const ratio = p.side === "sell" ? toRawDown(p.triggerUsd / p.strkUsd, 18) : toRawDown(p.strkUsd / p.triggerUsd, 18);
  if (ratio <= 0n) return 0n;
  const scaled = p.side === "sell"
    ? (p.amountRaw * ratio * POW(18)) / (E * POW(p.tokenDecimals)) // tokens -> STRK (18 decimals)
    : (p.amountRaw * ratio * POW(p.tokenDecimals)) / (E * POW(18)); // STRK -> tokens
  return (scaled * (10_000n - bps)) / 10_000n;
}

const fmtRaw = (raw: bigint, decimals: number): string => {
  const unit = POW(decimals);
  const frac = ((raw % unit) * 1_000_000n) / unit;
  const s = `${raw / unit}.${frac.toString().padStart(6, "0")}`.replace(/\.?0+$/, "");
  return raw > 0n && s === "0" ? "<0.000001" : s;
};

/** The plain sentence shown before signing: what is sold, the least it returns, and what happens below that. */
export function snWorstFill(p: { side: "buy" | "sell"; role?: "tp" | "sl"; amountRaw: bigint; minOutRaw: bigint; tokenDecimals: number; symbol: string; strkUsd: number }): string {
  if (p.amountRaw <= 0n || p.minOutRaw <= 0n) return "Worst fill: -";
  if (p.side === "buy") return `Spends ${fmtRaw(p.amountRaw, 18)} STRK for at least ${fmtRaw(p.minOutRaw, p.tokenDecimals)} $${p.symbol}. If the price is worse than that when it fires, nothing is bought.`;
  const usd = p.strkUsd > 0 ? ` (about $${((Number(p.minOutRaw) / 1e18) * p.strkUsd).toFixed(2)} at today's STRK price)` : "";
  const tail = p.role === "sl"
    ? "If the market falls through that floor before it is sent, the stop-loss does not sell."
    : "If the price is worse than that when it fires, nothing is sold.";
  return `Sells ${fmtRaw(p.amountRaw, p.tokenDecimals)} $${p.symbol} for at least ${fmtRaw(p.minOutRaw, 18)} STRK${usd}. ${tail}`;
}

/** A share of a position, raw, rounded down (2 decimals of a percent). */
export const shareRaw = (positionRaw: bigint, pct: number): bigint => (positionRaw <= 0n || !(pct > 0) ? 0n : (positionRaw * BigInt(Math.round(Math.min(100, pct) * 100))) / 10_000n);

/**
 * The amounts to sign for a ladder on a position of `positionRaw`. Each take-profit sells its share of the position
 * as it is NOW. The stop-loss is signed once per state: after k take-profits (in price order) it sells its share of
 * the position, but never more than what those take-profits left. States that would sell nothing are left out.
 */
export function snStopVariants(positionRaw: bigint, tpPcts: readonly number[], slPct: number): { tps: bigint[]; sl: { afterTps: number; amountRaw: bigint }[] } {
  const tps = tpPcts.map((p) => shareRaw(positionRaw, p));
  const sl: { afterTps: number; amountRaw: bigint }[] = [];
  const want = shareRaw(positionRaw, slPct);
  let leftRaw = positionRaw;
  for (let k = 0; k <= tps.length; k++) {
    if (k > 0) leftRaw -= tps[k - 1];
    const amt = want < leftRaw ? want : leftRaw;
    if (amt > 0n) sl.push({ afterTps: k, amountRaw: amt });
  }
  return { tps, sl };
}

/** The stored signature that fits now: the one signed for exactly `tpsFilled` filled take-profits (a lone leg has
 *  one, with no state), still inside its window. null = none usable: the order falls back to the tap. */
export function snPickVariant(presign: readonly SnPresign[] | undefined, tpsFilled: number, nowSec: number): SnPresign | null {
  if (!presign?.length) return null;
  const fit = presign.find((p) => (p.afterTps === undefined || p.afterTps === tpsFilled) && nowSec >= p.after && p.before - nowSec >= PRESIGN_MIN_LEFT_S);
  return fit ?? null;
}

/** Why a stored signature can no longer be sent as it is (the UI asks for a new one), or null when it still fits. */
export function snNeedsResign(p: Pick<SnPresign, "amountRaw" | "before">, heldRaw: bigint | null, nowSec: number): string | null {
  if (p.before - nowSec < PRESIGN_MIN_LEFT_S) return "The signature has expired. Sign again to keep it running with the tab closed.";
  if (heldRaw !== null && BigInt(p.amountRaw) > heldRaw) return "You hold less than this order was signed for, so it would fail and sell nothing. Sign again for the new size.";
  return null;
}

/** The window a signature asks for: from a minute ago until the order's own deadline, at most 7 days. */
export function snPresignWindow(expiresAtMs: number, nowMs: number): { after: number; before: number } | null {
  const now = Math.floor(nowMs / 1000);
  const before = Math.min(Math.floor(expiresAtMs / 1000), now + PRESIGN_MAX_WINDOW_S);
  return before - now < 120 ? null : { after: now - 60, before };
}

const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const UINT = /^\d{1,78}$/;
/** A stored signature as the server accepts it from the page: shapes and bounds only (what it authorizes was fixed
 *  by the user's own signature; the fee service and the account check that). Returns the cleaned record or null. */
export function snParsePresign(x: unknown, nowSec: number, expiresAtMs: number): SnPresign | null {
  const p = x as Partial<SnPresign> | null;
  if (!p || typeof p !== "object") return null;
  if (!Array.isArray(p.signature) || p.signature.length < 2 || p.signature.length > 16 || !p.signature.every((s) => typeof s === "string" && FELT.test(s))) return null;
  if (!p.typedData || typeof p.typedData !== "object" || !p.parameters || typeof p.parameters !== "object") return null;
  if (typeof p.gasToken !== "string" || !FELT.test(p.gasToken)) return null;
  for (const k of ["feeRaw", "amountRaw", "minOutRaw"] as const) if (typeof p[k] !== "string" || !UINT.test(p[k] as string) || BigInt(p[k] as string) <= 0n) return null;
  const after = Number(p.after), before = Number(p.before);
  if (!Number.isInteger(after) || !Number.isInteger(before) || after > nowSec || before <= nowSec + PRESIGN_MIN_LEFT_S) return null;
  if (before > Math.floor(expiresAtMs / 1000) + 30 || before > nowSec + PRESIGN_MAX_WINDOW_S + 30) return null;
  const afterTps = p.afterTps === undefined ? undefined : Number(p.afterTps);
  if (afterTps !== undefined && (!Number.isInteger(afterTps) || afterTps < 0 || afterTps > 10)) return null;
  // (bounded: one order's blob must stay small)
  if (JSON.stringify(p.typedData).length > 12_000 || JSON.stringify(p.parameters).length > 2_000) return null;
  return { typedData: p.typedData, signature: p.signature, parameters: p.parameters, gasToken: p.gasToken, feeRaw: p.feeRaw!, amountRaw: p.amountRaw!, minOutRaw: p.minOutRaw!, after, before, ...(afterTps !== undefined ? { afterTps } : {}) };
}

/** An order as an API response or a stream event may carry it: the signature, typed data and parameters removed. */
export function snRedact<T extends { presign?: SnPresign[] }>(o: T): Omit<T, "presign"> & { presigned?: SnPresignPublic[] } {
  const { presign, ...rest } = o;
  if (!presign?.length) return rest;
  return { ...rest, presigned: presign.map((p) => ({ amountRaw: p.amountRaw, minOutRaw: p.minOutRaw, feeRaw: p.feeRaw, gasToken: p.gasToken, before: p.before, ...(p.afterTps !== undefined ? { afterTps: p.afterTps } : {}) })) };
}

/** The label a person reads on an order row. */
export function snPresignLabel(o: { presigned?: SnPresignPublic[] }, nowSec: number): "Runs with the tab closed" | "Needs this tab open" | "Signature expired: needs this tab open" {
  if (!o.presigned?.length) return "Needs this tab open";
  return o.presigned.some((p) => p.before - nowSec >= PRESIGN_MIN_LEFT_S) ? "Runs with the tab closed" : "Signature expired: needs this tab open";
}

/** What Cancel says for a pre-signed order: the truth about what a server-side removal is. */
export const SN_PRESIGN_CANCEL_NOTE = "Cancelled here: the signed order was removed from STARKPad's server and will not be sent. It is not voided on chain: the signature stays valid for that one sale until its deadline, and STARKPad no longer holds it.";

// ── the calls that are signed ─────────────────────────────────────────────────────────────────────────────
export interface SnPlanCall { contract_address: string; entry_point: string; calldata: string[] }
const eqFelt = (a: unknown, b: unknown) => { try { return BigInt(a as string) === BigInt(b as string); } catch { return false; } };
const u256Felts = (v: bigint): [string, string] => ["0x" + (v & ((1n << 128n) - 1n)).toString(16), "0x" + (v >> 128n).toString(16)];
/** Where each known trade call keeps its minimum out (the index of the u256's low felt). */
const FLOOR_AT: Record<string, number> = { sell: 3, buy_exact_in: 3, clear_minimum_to_recipient: 1 };
/**
 * A planned trade's calls with the minimum out replaced by the signed floor. Only a plan with exactly ONE call that
 * carries a minimum, of a shape known here (the pad's sell / buy_exact_in, the pool router's
 * clear_minimum_to_recipient paying `tokenOut` to `taker`), is accepted: anything else returns null and the order
 * keeps the tap-to-send flow. Nothing else in the plan is touched.
 */
export function snRefloorCalls(calls: readonly SnPlanCall[], p: { tokenOut: string; taker: string; minOutRaw: bigint }): SnPlanCall[] | null {
  if (p.minOutRaw <= 0n || p.minOutRaw >= 1n << 256n) return null;
  const hits = calls.map((c, i) => ({ c, i })).filter(({ c }) => c.entry_point in FLOOR_AT);
  if (hits.length !== 1) return null;
  const { c, i } = hits[0];
  const at = FLOOR_AT[c.entry_point];
  if (!Array.isArray(c.calldata) || c.calldata.length < at + 2) return null;
  if (c.entry_point === "clear_minimum_to_recipient" && (c.calldata.length !== 4 || !eqFelt(c.calldata[0], p.tokenOut) || !eqFelt(c.calldata[3], p.taker))) return null;
  if (c.entry_point === "buy_exact_in" && (c.calldata.length !== 6 || !eqFelt(c.calldata[5], p.taker))) return null;
  if (c.entry_point === "sell" && c.calldata.length !== 5) return null;
  const cd = [...c.calldata];
  [cd[at], cd[at + 1]] = u256Felts(p.minOutRaw);
  return calls.map((x, k) => (k === i ? { ...x, calldata: cd } : { ...x, calldata: [...x.calldata] }));
}

/** The most one pre-signed order may pay for its network fee, in STRK (raw). Shown before signing. */
export const PRESIGN_FEE_STRK_RAW = 3n * 10n ** 18n;
export const STRK_TOKEN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** The fee service's execution parameters for a message signed here (the same window as the message). */
export const snPresignParameters = (w: { after: number; before: number }) => ({ version: "0x1" as const, feeMode: { mode: "default" as const, gasToken: STRK_TOKEN }, timeBounds: { executeAfter: w.after, executeBefore: w.before } });

/** A stored message read back before it is sent: only the forwarder may run it, its window is the stored one, and its
 *  last call is the fee transfer to the forwarder of at most the cap. Anything else is not sent. */
export function snCheckMessage(p: Pick<SnPresign, "typedData" | "after" | "before" | "gasToken" | "feeRaw">, forwarder: string): boolean {
  try {
    const m = (p.typedData as { message?: Record<string, unknown> }).message!;
    const calls = m.Calls as { To: string; Calldata: string[] }[];
    const last = calls[calls.length - 1];
    return calls.length >= 2 && calls.length <= 12 && eqFelt(m.Caller, forwarder) && eqFelt(m["Execute After"], p.after) && eqFelt(m["Execute Before"], p.before)
      && eqFelt(last.To, p.gasToken) && eqFelt(last.Calldata[0], forwarder) && eqFelt(last.Calldata[1], p.feeRaw) && eqFelt(last.Calldata[2], 0)
      && BigInt(p.feeRaw) <= PRESIGN_FEE_STRK_RAW && eqFelt(p.gasToken, STRK_TOKEN);
  } catch { return false; }
}

// ── the fee service did not answer: tried again from the watcher's tick, never two sends at once ───────────────
/** The row's text while the server keeps trying. The order can also be sent by a tap from an open tab meanwhile. */
export const SN_PRESIGN_DELAY_NOTE = "Sending delayed: fee service not answering";
/** Wait before try number `attempt` (1 = the first retry): 2 s, 5 s, 15 s, then every 30 s until the deadline. */
export const snRetryDelayMs = (attempt: number): number => [2_000, 5_000, 15_000][Math.max(1, attempt) - 1] ?? 30_000;
/** The fee one swap costs now, as measured on mainnet (0.39 to 0.81 STRK, 2026-12-08): shown beside the cap. */
export const PRESIGN_FEE_ESTIMATE_STRK_RAW = 8n * 10n ** 17n;
