// STARKPad stocks fast lane, INSTANT MODE (launchpad/docs/STOCKS_DESIGN_S_BUILD_NOTES.md section 8): the rules both the
// browser and the server use. A user's trade is ONE Starknet transaction (approve + swap_buy / swap_sell) against the
// inventory the inventory solver keeps in the escrow, at a price STARKPad's quote key signed. It completes whole or
// reverts whole: nothing is ever held for a user on this path.
// Pure: no fetch, no env, no server imports. Contract shapes: ./stockFastAbi.ts only.
import { ec } from "starknet";
import { FAST, bandProblem, feeOf, type FastSide, type FastStock, type RefPrice } from "./stockFast";
import { ECDSA_HASH_BOUND, INSTANT_LIMITS, SIDE_BUY, SIDE_SELL, quoteHash, type InstantQuote } from "./stockFastAbi";

const USD = 1_000_000n;
/** Instant mode's launch values. One object; nothing else carries a second copy. */
export const INSTANT = {
  /** Quote lifetime by the block clock. The contract allows 60 s; short keeps the user's free option small. */
  quoteTtlS: 12,
  /** The browser refuses a quote with less than this left (the wallet prompt needs time). */
  minLeftS: 4,
  minUsd6: 5n * USD,
  /** The solver's spread on top of the route's price, per side (inventory risk and the restock's cost). */
  spreadBps: { buy: 30, sell: 30 },
  /** The quoted price itself (not only the route's) must sit this close to the reference, on the side that hurts the solver. */
  priceBandBps: 50,
  /** The browser accepts the quote's output down to its own route output less the spread and this. */
  browserTolBps: 20,
  /** Per account: quotes a minute / an hour, and live (unexpired) quotes at once. */
  perAccount: { perMinute: 12, perHour: 240, live: 2 },
  /** All accounts together: quotes a minute, live quotes at once, and the dollars all live quotes may move at once. */
  global: { perMinute: 300, live: 60, liveUsd6: 20_000n * USD },
  perIpMinute: 30,
  /** Inventory targets the inventory solver keeps (restock below `low`, withdraw above `high`), in dollars. */
  /** The on-chain price band the band job keeps (audit-fix ABI): half width around the reference, refresh cadence,
   *  re-centre when the reference is within this share of the half width from an edge, the age the band may reach. */
  band: { halfWidthBps: 150, refreshS: 60, edgeShare: 3, maxAgeS: 300, maxStepBps: 500 },
  /** valid_from is signed this many seconds before Starknet's latest block time (clock skew between nodes). */
  validFromBackS: 2,
  inventory: { tokenTarget6: 2_000n * USD, tokenLow6: 800n * USD, tokenHigh6: 4_000n * USD, usdcTarget6: 2_000n * USD, usdcLow6: 800n * USD, usdcHigh6: 4_000n * USD, restockMax6: 1_000n * USD },
} as const;

export type InstantLane = "instant";
/** What the quote endpoint answers for instant mode. Amounts are decimal strings of raw units. */
export interface InstantWire {
  quoteId: string; side: FastSide; ticker: string; escrow: string; usdc: string;
  quote: { user: string; token: string; amountIn: string; amountOut: string; maxFeeBps: number; validFrom: number; expiry: number; epoch: string };
  sig: [string, string];
  /** what the page shows: the fee at the user's current rate, the net a seller receives, the price per share */
  feeBps: number; fee6: string; net6: string | null; priceUsd6: string; refUsd: number | null;
  issuedAt: number; expiresAt: number;
}
export const instantOf = (w: InstantWire): InstantQuote => ({
  side: w.side === "buy" ? SIDE_BUY : SIDE_SELL, user: w.quote.user, token: w.quote.token, amountIn: BigInt(w.quote.amountIn), amountOut: BigInt(w.quote.amountOut),
  maxFeeBps: w.quote.maxFeeBps, validFrom: BigInt(w.quote.validFrom), expiry: BigInt(w.quote.expiry), epoch: BigInt(w.quote.epoch), quoteId: w.quoteId,
});

// ───────────────────────────── arithmetic (the escrow's own formulas) ─────────────────────────────

/** Buy: the fee the escrow keeps and the USDC that reaches the inventory. */
export const instantBuyFee = (amountIn6: bigint, feeBps: number) => feeOf(amountIn6, feeBps);
/** Sell: gross (signed amount_out), the fee on it, and what the user receives. */
export function instantSellNet(gross6: bigint, feeBps: number): { fee6: bigint; net6: bigint } { const fee6 = feeOf(gross6, feeBps); return { fee6, net6: gross6 - fee6 }; }
/** The user's own min_out, computed in the browser from what it DISPLAYS: the exact output (the price is fixed by the
 *  quote, so no slippage is needed). Buy: the shares quoted. Sell: gross less the fee at the signed maximum rate, which
 *  is the least the escrow can pay (the applied rate is never above it). */
export function instantMinOut(q: InstantQuote): bigint {
  return q.side === SIDE_BUY ? q.amountOut : q.amountOut - feeOf(q.amountOut, q.maxFeeBps);
}
const bps = (v: bigint, b: number) => (v * BigInt(b)) / 10_000n;
/** Server: price a buy of `amountIn6` USDC from the route's output for the spend (amount less fee), less the spread. */
export function priceBuy(amountIn6: bigint, feeBps: number, routeOut: bigint): { spend6: bigint; fee6: bigint; out: bigint } {
  const fee6 = instantBuyFee(amountIn6, feeBps), spend6 = amountIn6 - fee6;
  return { spend6, fee6, out: routeOut - bps(routeOut, INSTANT.spreadBps.buy) };
}
/** Server: price a sell of `tokens` from the route's USDG output, less the spread. */
export function priceSell(routeOut6: bigint, feeBps: number): { gross6: bigint; fee6: bigint; net6: bigint } {
  const gross6 = routeOut6 - bps(routeOut6, INSTANT.spreadBps.sell);
  return { gross6, ...instantSellNet(gross6, feeBps) };
}
/** Dollars per whole share (6 dp) of a quote. */
export function quotePrice6(side: FastSide, usd6: bigint, tokens: bigint, decimals: number): bigint {
  return tokens > 0n ? (usd6 * 10n ** BigInt(decimals)) / tokens : 0n;
}
/** The quoted price against the reference, on the side that costs the solver: a buy must not sell shares below the
 *  reference by more than the band, a sell must not buy them above it. Reference problems (missing, stale, one source,
 *  sources apart) are refusals: a stale feed means no quotes (fail closed). */
export function instantPriceProblem(p: { side: FastSide; usd6: bigint; tokens: bigint; decimals: number; ref: RefPrice | null; now: number }): string | null {
  const route = bandProblem({ side: p.side, usdg6: p.usd6, tokens: p.tokens, decimals: p.decimals, ref: p.ref, now: p.now });
  if (route === "reference_unavailable" || route === "reference_stale" || route === "sources_disagree") return route;
  const r = p.ref!;
  const px = Number(quotePrice6(p.side, p.usd6, p.tokens, p.decimals)) / 1e6;
  const diff = (px / r.usd - 1) * 10_000;
  if (!Number.isFinite(diff)) return "price_out_of_band";
  // buy: px is what the user pays per share; below the reference costs the solver. sell: px is paid per share; above costs it.
  if (p.side === "buy" ? diff < -INSTANT.priceBandBps : diff > INSTANT.priceBandBps) return "price_out_of_band";
  return null;
}

// ───────────────────────────── signature ─────────────────────────────

/** Does [r, s] verify for `hash` under the stark key `key` (x coordinate only, either y; what Cairo's
 *  check_ecdsa_signature accepts)? */
export function verifyQuoteSig(hashFelt: string, sig: readonly [string, string], key: string): boolean {
  try {
    const h = BigInt(hashFelt), x = BigInt(key);
    if (h >= ECDSA_HASH_BOUND || x <= 0n) return false;
    const pub = x.toString(16).padStart(64, "0");
    const s = new ec.starkCurve.Signature(BigInt(sig[0]), BigInt(sig[1]));
    return ["02", "03"].some((p) => { try { return ec.starkCurve.verify(s, "0x" + h.toString(16), p + pub); } catch { return false; } });
  } catch { return false; }
}

// ───────────────────────────── the browser's own check ─────────────────────────────

const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
/** The page's check before the wallet opens. Any line returned = nothing is signed (a one-tap re-quote is offered). */
export function instantProblems(w: InstantWire, mine: {
  side: FastSide; stock: Pick<FastStock, "ticker" | "escrow" | "sToken">; usdc: string; user: string; amountIn: bigint; quoteKey: string; nowS: number;
  /** the fee the page showed for this wallet */ feeBps: number;
  /** this browser's own route output for the same trade (shares for the buy's spend; USDG for the sell); null = unpriced */ ownRouteOut: bigint | null;
}): string[] {
  const out: string[] = [];
  let q: InstantQuote | null = null;
  try { q = instantOf(w); } catch { return ["The price is unreadable."]; }
  if (w.side !== mine.side || w.ticker !== mine.stock.ticker) out.push("The price is for a different trade.");
  if (!same(w.escrow, mine.stock.escrow)) out.push("The price names a contract that isn't STARKPad's escrow for this stock.");
  if (!same(w.usdc, mine.usdc)) out.push("The price names a dollar token that isn't Starknet USDC.");
  if (!same(q.token, mine.stock.sToken)) out.push("The price names a different stock token.");
  if (!same(q.user, mine.user)) out.push("The price is for a different wallet.");
  if (q.amountIn !== mine.amountIn) out.push("The price's amount isn't the amount you entered.");
  if (q.amountOut <= 0n) out.push("The price has no output.");
  if (!Number.isInteger(q.maxFeeBps) || q.maxFeeBps < 0 || q.maxFeeBps > 100 || q.maxFeeBps !== mine.feeBps) out.push("The price's STARKPad fee isn't the fee shown.");
  const left = Number(q.expiry) - mine.nowS;
  if (left < INSTANT.minLeftS) out.push("The price has expired.");
  else if (q.expiry - q.validFrom > BigInt(INSTANT_LIMITS.maxQuoteTtlS) || q.validFrom > q.expiry) out.push("The price's life is outside what the escrow allows.");
  else if (Number(q.validFrom) > mine.nowS + 30) out.push("The price isn't valid yet.");
  if (!verifyQuoteSig(quoteHash(w.escrow, q), w.sig, mine.quoteKey)) out.push("The price isn't signed by STARKPad's quote key.");
  if (mine.ownRouteOut === null || mine.ownRouteOut <= 0n) out.push("This browser couldn't price the trade itself, so the price can't be checked.");
  else {
    const spread = mine.side === "buy" ? INSTANT.spreadBps.buy : INSTANT.spreadBps.sell;
    const floor = mine.ownRouteOut - bps(mine.ownRouteOut, spread + INSTANT.browserTolBps);
    if (q.amountOut < floor) out.push("The price is worse than this browser's own price check allows.");
  }
  return out;
}

/** Why instant can't take an order, in plain words. `order`: the fast order path may (the page asks it next). */
export const INSTANT_REASON: Record<string, { text: string; order: boolean }> = {
  instant_off: { text: "Instant trades are not open.", order: true },
  key: { text: "Instant trades are switched off while STARKPad's quote key changes.", order: true },
  paused: { text: "Trading in the stock escrow is paused for a safety check.", order: false },
  token_off: { text: "This stock isn't open for instant trades.", order: true },
  inventory: { text: "Instant can't fill this size right now.", order: true },
  size: { text: "This amount is outside instant's per-trade limit.", order: true },
  hourly: { text: "Instant has reached its limit for this hour.", order: true },
  busy: { text: "Instant is busy right now: the fast order path can take it.", order: true },
  reference_unavailable: { text: "STARKPad couldn't read a market price to check this trade against.", order: false },
  reference_stale: { text: "The market price STARKPad checks against is too old right now.", order: false },
  sources_disagree: { text: "The market price sources disagree right now.", order: false },
  price_out_of_band: { text: "The pool's price is too far from the market price right now.", order: false },
  no_route: { text: "No price for this stock right now.", order: false },
  rate: { text: "Too many price requests: try again shortly.", order: false },
  live_quotes: { text: "You already have a live price: use it or let it expire.", order: false },
  min: { text: "Instant trades start at $5.", order: false },
  band: { text: "The market moved outside instant's price band: it updates within a minute.", order: true },
};
export const instantReasonText = (r: string | null | undefined) => (r && INSTANT_REASON[r]?.text) || "Instant trades aren't available right now.";
/** Seconds a quote has left, never negative. */
export const instantLeftS = (w: Pick<InstantWire, "quote">, nowS: number) => Math.max(0, w.quote.expiry - nowS);
/** Build notes 9.8: with a stolen quote key alone every swap is in band, so while the true price is inside the band the
 *  solver side loses at most V x w / (1 + w), w = (max - min) / min, V = the value the USDC bucket lets through:
 *  `hourlyUsdc6` at once, 2 x in any 60 minutes. Returns the bound for `windows` buckets (1 = at once, 2 = any hour). */
export function stolenKeyBound6(p: { hourlyUsdc6: bigint; minPx: bigint; maxPx: bigint; windows?: number }): bigint {
  const v = p.hourlyUsdc6 * BigInt(p.windows ?? 2);
  return (v * (p.maxPx - p.minPx) + p.maxPx - 1n) / p.maxPx; // V * w/(1+w) = V * (max-min)/max, rounded up
}
export { FAST };
