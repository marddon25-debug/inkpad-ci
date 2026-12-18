// Copying coins NOT priced in SOL (a pump curve or PumpSwap pool quoted in USDC, wXRP, …) from a
// copy wallet that holds only SOL: each copy is ONE transaction with a Jupiter leg for the
// SOL⇄quote conversion and our own pump leg for the coin (lib/client/copytrade/jupiter.ts).
//   buy : SOL → quote (Jupiter, exact in) → coin (pump leg spends exactly Jupiter's minimum out)
//   sell: coin → quote (pump leg, minimum out) → SOL (Jupiter, exact in = that minimum)
// Measured 2026-10-27: a copied trader bought a wXRP-quoted PumpSwap coin through SOL→USDC→wXRP,
// and copying only his first leg had left the copy wallet holding USDC. Pure math here.
import { lessSlippage, quoteBuy, quoteSell } from "./sizing";

export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** PumpSwap's USDC/SOL pool: a trader's own SOL→USDC leg on it is a conversion, never a copy. */
export const USDC_SOL_POOL = "Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v";
/** Slippage on the Jupiter SOL⇄quote leg: deep routes, so it only absorbs drift until we land. */
export const ROUTE_SLIPPAGE_BPS = 300;

/** A quote token's price in SOL: `lamports` per `units` raw quote (from a Jupiter quote). */
export interface QuoteRate { lamports: bigint; units: bigint; at: number }
export const toLamports = (q: bigint, r: QuoteRate): bigint => (r.units > 0n ? (q * r.lamports) / r.units : 0n);

/** A quote-token trade restated in SOL, so sizing, filters and market cap work unchanged. */
export function inSol<T extends { solAmount: bigint; reservesAfter: { quote: bigint; base: bigint }; quoteMint: string | null }>(t: T, r: QuoteRate): T {
  return { ...t, quoteMint: WSOL, solAmount: toLamports(t.solAmount, r), reservesAfter: { quote: toLamports(t.reservesAfter.quote, r), base: t.reservesAfter.base } };
}
/** Buy: the coin leg spends `quoteIn` (Jupiter's minimum out); at least `minTokens` back. */
export function planRoutedBuy(quoteIn: bigint, coin: { quote: bigint; base: bigint }, coinFeeBps: number, slippageBps: number) {
  const tokens = quoteBuy(coin, quoteIn, coinFeeBps);
  const min = lessSlippage(tokens, slippageBps);
  return { minTokens: min > 0n ? min : 1n, expectedTokens: tokens };
}
/** Sell: at least `minQuote` of the quote token, which the Jupiter leg then swaps to SOL. */
export function planRoutedSell(tokens: bigint, coin: { quote: bigint; base: bigint }, coinFeeBps: number, slippageBps: number) {
  const out = quoteSell(coin, tokens, coinFeeBps);
  return { minQuote: lessSlippage(out, slippageBps), expectedQuote: out };
}
