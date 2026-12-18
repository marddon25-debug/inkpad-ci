// STARKPad bonding-curve quotes in the browser, no network: an exact port of the pad's view
// functions quote_buy_exact_in / quote_sell (cairo/starkpad_curve/src/curve_pad.cairo, the same
// in curve_pad_v2/v3) and the math they call (cairo/starkpad_curve/src/math.cairo). BigInt only,
// no imports, so the page, the server and node:test all run the same code.
//
//   math.cairo:76  buy_cost        = amount * vQ / (vT - amount) + 1            (floor, +1)
//   math.cairo:82  tokens_for_input = input * vT / (vQ + input)                 (floor)
//   math.cairo:87  sell_gross      = amount * vQ / (vT + amount)                (floor)
//   math.cairo:63  fee(x, bps)     = ceil(x * bps / 10_000), per leg
//   math.cairo:129 exact_in_input  = (quote_in - 4) * 10_000 / (10_000 + total_bps), 0 if quote_in <= 4
//   math.cairo:169 premium_bps     = launch_fee_bps * (window - elapsed) / window, 0 outside the window
//   curve_pad.cairo:1490 the launcher's own buys in the launch second pay no premium
//   curve_pad_v4.cairo _premium_bps: a v4 launch's premium-free payers pay none, but only when the payer sends its own
//   transaction (`_direct`); through a paymaster (SNIP-9), a router or another account's multicall it pays the premium
//
// The pad is the judge: the server's plan (the pad's own quote + a dry run) is what gets signed.
// This is for display between keystrokes only.

const BPS = 10_000n;

/** A launch's curve and the fee terms its quotes use (get_launch + get_curve). */
export interface CurveQuoteState {
  virtualQuoteReserves: bigint;
  virtualTokenReserves: bigint;
  realQuoteReserves: bigint;
  realTokenReserves: bigint;
  complete: boolean;
  migrated: boolean;
  protocolFeeBps: number;
  creatorFeeBps: number;
  /** anti-snipe premium at launch (bps) and the seconds it takes to fall to 0 */
  launchFeeBps: number;
  launchFeeWindow: number;
  /** launch block timestamp (seconds) */
  createdAt: number;
  /** the address that called `create` (premium-exempt in the launch second) */
  launcher: string;
  /** curve pad v4 only: the launch's premium-free payers (canonical or any-case hex); null = not read (quoted with the
   *  premium, the safe side); absent = not a v4 launch (no list exists) */
  premiumExempt?: string[] | null;
}
/** The same, as JSON (u256 as decimal strings), e.g. GET /api/starknet/curve?state=0x.. */
export interface CurveQuoteWire {
  virtualQuoteReserves: string; virtualTokenReserves: string; realQuoteReserves: string; realTokenReserves: string;
  complete: boolean; migrated: boolean;
  protocolFeeBps: number; creatorFeeBps: number; launchFeeBps: number; launchFeeWindow: number; createdAt: number; launcher: string;
  /** v4 launches only (see CurveQuoteState.premiumExempt) */
  premiumExempt?: string[] | null;
}
export const stateFromWire = (w: CurveQuoteWire): CurveQuoteState => ({
  virtualQuoteReserves: BigInt(w.virtualQuoteReserves), virtualTokenReserves: BigInt(w.virtualTokenReserves),
  realQuoteReserves: BigInt(w.realQuoteReserves), realTokenReserves: BigInt(w.realTokenReserves),
  complete: !!w.complete, migrated: !!w.migrated,
  protocolFeeBps: w.protocolFeeBps, creatorFeeBps: w.creatorFeeBps, launchFeeBps: w.launchFeeBps, launchFeeWindow: w.launchFeeWindow,
  createdAt: w.createdAt, launcher: w.launcher,
  ...(w.premiumExempt !== undefined ? { premiumExempt: Array.isArray(w.premiumExempt) ? w.premiumExempt.map(String) : null } : {}),
});

export interface BuyQuote { tokens: bigint; curveCost: bigint; protocolFee: bigint; creatorFee: bigint; premiumFee: bigint; total: bigint }
export interface SellQuote { tokens: bigint; gross: bigint; protocolFee: bigint; creatorFee: bigint; net: bigint }

// math.cairo:53
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new Error("DIV_ZERO");
  const q = a / b;
  return q * b === a ? q : q + 1n;
}
// math.cairo:63
export const fee = (amount: bigint, bps: number): bigint => ceilDiv(amount * BigInt(bps), BPS);
const minU = (a: bigint, b: bigint) => (a < b ? a : b);

// math.cairo:76
export function buyCost(vQ: bigint, vT: bigint, amount: bigint): bigint {
  if (!(amount < vT)) throw new Error("AMOUNT_GE_VTOKEN");
  return (amount * vQ) / (vT - amount) + 1n;
}
// math.cairo:82
export const tokensForInput = (vQ: bigint, vT: bigint, input: bigint): bigint => (input * vT) / (vQ + input);
// math.cairo:87
export const sellGross = (vQ: bigint, vT: bigint, amount: bigint): bigint => (amount * vQ) / (vT + amount);

// math.cairo:91
export function buyBreakdown(vQ: bigint, vT: bigint, realT: bigint, amount: bigint, protocolBps: number, creatorBps: number, premiumBps: number): BuyQuote {
  const tokens = minU(amount, realT);
  if (tokens === 0n) return { tokens: 0n, curveCost: 0n, protocolFee: 0n, creatorFee: 0n, premiumFee: 0n, total: 0n };
  const curveCost = buyCost(vQ, vT, tokens);
  const protocolFee = fee(curveCost, protocolBps);
  const creatorFee = fee(curveCost, creatorBps);
  const premiumFee = fee(curveCost, premiumBps);
  return { tokens, curveCost, protocolFee, creatorFee, premiumFee, total: curveCost + protocolFee + creatorFee + premiumFee };
}
// math.cairo:129 (total_bps is a u16 sum in Cairo: it panics above 65,535)
export function exactInInput(quoteIn: bigint, totalBps: number): bigint {
  if (totalBps > 0xffff) throw new Error("u16_add Overflow");
  if (quoteIn <= 4n) return 0n;
  return ((quoteIn - 4n) * BPS) / (BPS + BigInt(totalBps));
}
// math.cairo:136
export function buyExactInBreakdown(vQ: bigint, vT: bigint, realT: bigint, quoteIn: bigint, protocolBps: number, creatorBps: number, premiumBps: number): BuyQuote {
  const input = exactInInput(quoteIn, protocolBps + creatorBps + premiumBps);
  const tokens = tokensForInput(vQ, vT, input);
  return buyBreakdown(vQ, vT, realT, tokens, protocolBps, creatorBps, premiumBps);
}
// math.cairo:150
export function sellBreakdown(vQ: bigint, vT: bigint, realQ: bigint, amount: bigint, protocolBps: number, creatorBps: number): SellQuote {
  const gross = minU(sellGross(vQ, vT, amount), realQ);
  const protocolFee = fee(gross, protocolBps);
  const creatorFee = fee(gross, creatorBps);
  const fees = protocolFee + creatorFee;
  return { tokens: amount, gross, protocolFee, creatorFee, net: gross > fees ? gross - fees : 0n };
}
// math.cairo:169 (integer seconds, floor)
export function premiumBps(launchFeeBps: number, window: number, createdAt: number, now: number): number {
  if (launchFeeBps === 0 || window === 0 || now >= createdAt + window) return 0;
  const elapsed = now > createdAt ? now - createdAt : 0;
  return Number((BigInt(launchFeeBps) * BigInt(window - elapsed)) / BigInt(window));
}

const sameAddr = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

/** A v4 launch's premium-free list holds `buyer` (false when there is no list, or it is unread). */
export const onPremiumFreeList = (s: Pick<CurveQuoteState, "premiumExempt">, buyer?: string): boolean =>
  !!buyer && Array.isArray(s.premiumExempt) && s.premiumExempt.some((a) => sameAddr(a, buyer));

/** curve_pad.cairo:1490 _premium_bps: 0 for the launcher's own buys in the launch second; curve_pad_v4.cairo: 0 for a
 *  listed payer that sends its own transaction (`ownTx`, the default: the pad's quote views assume it too), the full
 *  decaying premium for the same payer through a paymaster / router (`ownTx` false). `now` is the chain's block
 *  timestamp (seconds); `buyer` may be omitted (no wallet: a stranger's quote). */
export function premiumFor(s: CurveQuoteState, now: number, buyer?: string, ownTx = true): number {
  if (buyer && sameAddr(buyer, s.launcher) && now === s.createdAt) return 0;
  if (ownTx && onPremiumFreeList(s, buyer)) return 0;
  return premiumBps(s.launchFeeBps, s.launchFeeWindow, s.createdAt, now);
}

/** curve_pad.cairo:1241 quote_buy_exact_in. Throws the pad's revert for a completed curve. `ownTx`: see premiumFor. */
export function quoteBuyExactIn(s: CurveQuoteState, quoteIn: bigint, now: number, buyer?: string, ownTx = true): BuyQuote {
  if (s.complete) throw new Error("BONDING_CURVE_COMPLETE");
  return buyExactInBreakdown(s.virtualQuoteReserves, s.virtualTokenReserves, s.realTokenReserves, quoteIn, s.protocolFeeBps, s.creatorFeeBps, premiumFor(s, now, buyer, ownTx));
}
/** curve_pad.cairo:1256 quote_sell. */
export function quoteSell(s: CurveQuoteState, amount: bigint): SellQuote {
  if (s.complete) throw new Error("BONDING_CURVE_COMPLETE");
  return sellBreakdown(s.virtualQuoteReserves, s.virtualTokenReserves, s.realQuoteReserves, amount, s.protocolFeeBps, s.creatorFeeBps);
}
