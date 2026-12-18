// Fees on an Arc launch accrue in the token and in its pool's QUOTE: Arc USDC (6 dp) for most launches, a Uni stock
// (18 dp, e.g. UniTSLA) for a Uni-stock pair (ArcV4LauncherPair). Pair fees stay in the stock (owner 2026-11-02: "better
// to leave in unistock"); every amount is read with the quote's own decimals and labelled with its symbol. Pure module.
import { mirrorByAddress } from "./mirrors";

export const ARC_USDC_ADDR = "0x3600000000000000000000000000000000000000";

export interface QuoteMeta { symbol: string; decimals: number; isUsdc: boolean }

/** The quote's symbol and decimals: USDC 6 dp, a Uni stock its own (18), anything else 18 labelled "quote". */
export function quoteMeta(quote: string | null | undefined): QuoteMeta {
  if (!quote || quote.toLowerCase() === ARC_USDC_ADDR) return { symbol: "USDC", decimals: 6, isUsdc: true };
  const m = mirrorByAddress(quote);
  return { symbol: m?.mirrorSymbol ?? "quote", decimals: m?.decimals ?? 18, isUsdc: false };
}

/** Raw quote units -> whole units of that quote. */
export function quoteAmount(raw: bigint | string, decimals: number): number {
  const v = BigInt(raw);
  // an 18-dp amount overflows a double's exact range: scale to 12 dp in bigint first
  return decimals > 12 ? Number(v / 10n ** BigInt(decimals - 12)) / 1e12 : Number(v) / 10 ** decimals;
}

/** USD of a quote amount plus a token amount (18 dp) at `tokenUsd`. `quoteUsd` = USD per whole quote (1 for USDC). */
export function feeSideUsd(quoteRaw: bigint, quoteDecimals: number, quoteUsd: number, tokenRaw: bigint, tokenUsd: number): number {
  return quoteAmount(quoteRaw, quoteDecimals) * quoteUsd + (Number(tokenRaw / 10n ** 12n) / 1e6) * tokenUsd;
}
