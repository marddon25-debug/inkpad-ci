/**
 * A READ THAT DID NOT COME BACK, CARRIED INSTEAD OF GUESSED.
 *
 * `lib/server/scanner.ts` already has this doctrine and states it well: a check that could
 * not run is never a check that came back clean, so the reads that failed are NAMED
 * (`AuthorityReport.unread`) and every row resting on one is forced to `unknown` however its
 * own branch was written. The doctrine stopped at that file's own function calls.
 *
 * Everything `lib/server/read.ts` fetches is turned into a NUMBER before any consumer sees
 * it, and a number cannot say "I am a default". So the same defect kept reappearing one
 * layer down: `currentTaxBps` fell back to the base rate when the live rate did not read, a
 * launch charging 30% published 2%, and /scan scored it a free point with
 * `authorities.unread` empty - the scanner never learned there was anything to guard.
 *
 * This module is the vocabulary both sides share. It lives outside `lib/server` on purpose:
 * `read.ts` is `server-only` and the surfaces that must not print a default - `SafetyPanel`,
 * `TokenCard` - are client components that cannot import it. A constant nobody can import is
 * a constant that gets retyped as a string literal and drifts.
 *
 * THE ENTRIES ARE THE PROSE A SURFACE PRINTS, which is the rule `scanner.ts` arrived at:
 * with a key-to-label table there are two things to keep in step and one of them rots.
 */

/** `LaunchToken.antiSnipe()` - the live tax rate and both decay axes. */
export const UNREAD_ANTISNIPE = "the token's antiSnipe()";
/** The quote asset's USD reference (CoinGecko). Not a chain read, the same shape: a failed
 *  fetch is served as a fixed constant, and `priceUsd` cannot say which one it got.
 *
 *  IT TRAVELS ON BOTH PAYLOADS, and for a while it travelled on only one. `TokenSummary`
 *  carried it; `MarketData` imported the blind `quoteUsd` getter instead and carried nothing,
 *  so with CoinGecko refused the six-stat header printed Market cap / Liquidity / Volume off
 *  ./server/prices' fixed anchor and the candle chart's y-axis rode the same number.
 *
 *  IT IS NOT SET FOR AN ASSET WITH NO REFERENCE AT ALL (`quoteUsd == 0`). That is an honest
 *  absence, not a failure, and the surfaces answer it by showing the figure in quote units.
 *  Reaching for a FOURTH constant to mean "this chain has no USD reference" was the other
 *  repair considered for the WBNB defect, and it was the wrong one: BNB has a continuously
 *  quoted USD market, so the honest fix was to read it (see ./server/prices), which leaves
 *  this constant covering the only thing that can still go wrong - the read failing. */
export const UNREAD_QUOTE_USD = "the quote asset's USD price";
/** The platform's KYC attestation registry. A failed read makes a verified creator
 *  indistinguishable from an anonymous one, which is a claim about a person. */
export const UNREAD_KYC = "the KYC attestation registry";

/* ── The same disease one layer out, in `lib/server/marketdata.ts` ─────────────────────
 *
 * Everything below is a MARKET number, and every one of them is served as `0` when its
 * source does not answer. Zero is a legal value for all three, which is what makes it the
 * wrong sentinel: "Holders 0" is a sentence about a token nobody owns, and it was printed
 * for every launch on BNB Chain, where `lib/chains.ts` configures no Blockscout at all and
 * says so in as many words. The panel three inches below it renders "-" off the same field,
 * so one page gave two answers to one question.                                            */

/** The chain's holder index (Blockscout): the holder count, the sampled wallet ages and the
 *  concentration split. Absent entirely on a chain with no Blockscout instance. */
export const UNREAD_HOLDERS = "the chain's holder index";
/** The venue's reserves. A pool whose balances could not be read publishes $0 liquidity, and
 *  "$0 liquidity" beside a live chart is the single loudest rug signal a page can emit. */
export const UNREAD_LIQUIDITY = "the pool's reserves";
/** The decoded trade history (archive `getLogs`). Everything 24h - volume, txns, buys/sells,
 *  the price change - is derived from it, so a sweep that did not come back publishes a
 *  quiet, fully-formed "nothing traded today". */
export const UNREAD_TRADES = "this token's trade history";

/** Anything carrying the list. Structural, so a client component can accept a summary it
 *  received as JSON without importing the server type. */
export type WithUnread = { unread?: readonly string[] | null };

/** Did ANY of these reads fail? Reads are the constants above - never a string literal. */
export function isUnread(t: WithUnread | null | undefined, ...reads: string[]): boolean {
  const u = t?.unread;
  if (!u || u.length === 0) return false;
  return reads.some((r) => u.includes(r));
}

/** Which of `reads` did not answer, in the order given, for a surface that prints why. */
export function missingReads(t: WithUnread | null | undefined, reads: readonly string[]): string[] {
  const u = t?.unread;
  if (!u || u.length === 0) return [];
  return reads.filter((r) => u.includes(r));
}
