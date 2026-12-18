// "Auto" slippage (owner 2026-11-09: "add auto, but it needs to be anti mev, sandwiches and frontrunning bots").
//
// The tolerance IS the sandwich budget: a bot that wraps a trade can take at most (quote - minOut). So Auto sets it as
// tight as the trade can safely land with, from what the quote itself says, and never more than a hard ceiling:
//   buffer      a small fixed margin for a block of drift between the quote and inclusion
//   volatility  how much this same quote moved between the last two re-quotes (the pool's recent movement)
//   impact      a share of the trade's own price impact (a big trade into a thin pool re-prices more between blocks)
//   tax         a token's transfer tax when the quote does NOT already net it out (a fee-on-transfer token lands short)
// Pure: test-pinned in scripts/auto-slippage.test.mjs.

export const AUTO_MIN_BPS = 30; // 0.30%: the floor (below it, ordinary block-to-block drift fails trades)
export const AUTO_BUFFER_BPS = 20; // 0.20%
export const AUTO_CEILING_BPS = 300; // 3%: never more for an untaxed token
export const AUTO_TAXED_CEILING_BPS = 2_500; // 25%: the most a KNOWN taxed token may add on top
const IMPACT_SHARE = 0.25;

export interface AutoSlippageInput {
  /** the trade's price impact, bps (null when unknown: then it adds nothing and the reason says so) */
  impactBps: number | null;
  /** how far the same quote moved between the two most recent re-quotes, bps (0 / null when there's no history) */
  volatilityBps?: number | null;
  /** the output token's transfer tax, bps */
  taxBps?: number;
  /** true when the quoted amount is already net of that tax (then it's not added again) */
  taxInQuote?: boolean;
}

export interface AutoSlippage {
  bps: number;
  /** "Auto 0.6%": what the control shows */
  label: string;
  /** why, in words: shown under the control */
  reason: string;
  /** the ceiling bit (the computed value was higher) */
  capped: boolean;
}

export function autoSlippage(i: AutoSlippageInput): AutoSlippage {
  const impact = i.impactBps != null && Number.isFinite(i.impactBps) ? Math.max(0, i.impactBps) : 0;
  const vol = i.volatilityBps != null && Number.isFinite(i.volatilityBps) ? Math.max(0, i.volatilityBps) : 0;
  const tax = i.taxInQuote ? 0 : Math.max(0, i.taxBps ?? 0);
  const market = Math.max(AUTO_MIN_BPS, Math.ceil(AUTO_BUFFER_BPS + vol + impact * IMPACT_SHARE));
  // the ceiling applies to the MARKET part; a known transfer tax is added on top (it is certain, not a sandwich budget),
  // itself capped so a bogus tax reading can't open the floor wide
  const marketCapped = Math.min(market, AUTO_CEILING_BPS);
  const taxPart = Math.min(tax, AUTO_TAXED_CEILING_BPS);
  const bps = marketCapped + taxPart;
  const why: string[] = [];
  if (vol > 0) why.push(`pool moved ${(vol / 100).toFixed(2)}% between quotes`);
  if (impact > 0) why.push(`${(impact / 100).toFixed(2)}% price impact`);
  if (taxPart > 0) why.push(`${(taxPart / 100).toFixed(2)}% token tax`);
  if (i.impactBps == null) why.push("price impact unknown");
  const capped = market > AUTO_CEILING_BPS;
  const reason = `${capped ? `Capped at ${AUTO_CEILING_BPS / 100}%` : "As tight as is safe"}${why.length ? `: ${why.join(", ")}` : ": a deep, steady pool"}. A sandwich bot can take at most this much.`;
  return { bps, label: `Auto ${fmtPct(bps)}`, reason, capped };
}

/** How far a fresh quote moved from the previous one for the SAME input, bps (the volatility input). */
export function quoteMoveBps(prev: bigint | null | undefined, next: bigint | null | undefined): number {
  if (!prev || !next || prev <= 0n || next <= 0n) return 0;
  const d = prev > next ? prev - next : next - prev;
  return Number((d * 10_000n) / prev);
}

const fmtPct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** The swap deadline (owner: short, ~60 s): a trade a bot holds back past this simply fails. */
export const SWAP_DEADLINE_S = 60;
