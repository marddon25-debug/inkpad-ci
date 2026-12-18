// THE ONE FEE LINE every trade and buy panel shows: "Fees 4.3%", the SUM of every percentage fee
// the trader pays on this trade (creator tax, app fee, on-chain platform fee, pool fee where
// known), with the parts listed in a breakdown behind a small (i).
//
// Pure and dependency-free (the node tests load it as-is). The panels pass the SAME numbers their
// quote uses, never retyped constants: the app fee comes from lib/appFee.ts's live rate or from the
// quote itself, the on-chain parts from what the quote read.
//
// A part whose read failed is carried as `bps: null` and makes the whole line "Unread": a total
// that silently drops a part it could not read would understate what the trade costs.

import { bpsLabel } from "./appFee";

export interface FeePart {
  /** "Creator tax", "App fee", "Platform fee", "Pool fee"… */
  label: string;
  /** The rate in bps. null = the read failed ("Unread"); the total then reads "Unread" too. */
  bps: number | null;
  /** Optional amount on this trade, already formatted ("0.003 USDC"). Breakdown only. */
  amount?: string;
}

/** A fixed cost that is not a percentage of the trade (a solver or bridge fee in USD). It is
 *  listed in the breakdown and appended to the line ("Fees 4.3% + $0.12"), never folded into
 *  the percentage. */
export interface FeeExtra {
  label: string;
  /** Already formatted ("$0.12"). null = the read failed. */
  text: string | null;
}

export interface FeeTotal {
  /** Sum of every read part, in bps (parts that are Unread are not in it). */
  bps: number;
  /** True when ANY part (or extra) is unread. */
  unread: boolean;
  /** "4.3%", or "Unread" when any part is unread. */
  label: string;
}

/** A rate that is a finite, non-negative number of bps; anything else is unread. */
function readBps(b: number | null | undefined): number | null {
  return typeof b === "number" && Number.isFinite(b) && b >= 0 ? b : null;
}

/** Sum the parts into the one line. Never throws. */
export function sumFees(parts: readonly FeePart[], extras: readonly FeeExtra[] = []): FeeTotal {
  let bps = 0;
  let unread = false;
  for (const p of parts) {
    const b = readBps(p.bps);
    if (b === null) unread = true;
    else bps += b;
  }
  for (const e of extras) if (e.text === null) unread = true;
  return { bps, unread, label: unread ? "Unread" : bpsLabel(bps) };
}

/** The part's own rate as shown in the breakdown: "4%", "0%", or "Unread". */
export function partLabel(p: FeePart): string {
  const b = readBps(p.bps);
  return b === null ? "Unread" : bpsLabel(b);
}

/** The whole line's text: "4.3%", "4.3% + $0.12", or "Unread". */
export function feeLineText(parts: readonly FeePart[], extras: readonly FeeExtra[] = []): string {
  const t = sumFees(parts, extras);
  if (t.unread) return "Unread";
  const add = extras.map((e) => e.text).filter((x): x is string => !!x);
  return add.length ? `${t.label} + ${add.join(" + ")}` : t.label;
}

/** Display a slippage tolerance in bps as "2%", "0.5%". */
export function slippageLabel(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

/** What the "You get" line says in each state, so it is never blank: the amount once quoted, a
 *  shimmer while quoting, "No quote" when the quote failed (the reason prints under it), and a
 *  prompt before any amount is typed. */
export function receiveText(s: { receive: string | null; loading?: boolean; error?: string | null }): { kind: "amount" | "loading" | "error" | "empty"; text: string } {
  if (s.receive) return { kind: "amount", text: `≈ ${s.receive}` };
  if (s.loading) return { kind: "loading", text: "Getting a quote" };
  if (s.error) return { kind: "error", text: "No quote" };
  return { kind: "empty", text: "Enter an amount" };
}

/** A limit order's "You get at your price", before the exact order is built: a buy of `amount`
 *  USDC at `priceUsd` per token gets amount / price tokens; a sell of `amount` tokens gets
 *  amount x price USDC. null when either number is missing (the line then prompts). */
export function limitReceive(side: "buy" | "sell", amount: number, priceUsd: number): number | null {
  if (!(amount > 0) || !(priceUsd > 0) || !Number.isFinite(amount) || !Number.isFinite(priceUsd)) return null;
  return side === "buy" ? amount / priceUsd : amount * priceUsd;
}
