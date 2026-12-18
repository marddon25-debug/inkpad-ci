// The one line under a bridge quote about what it costs (owner 2026-12-10: 0.30 USDC sent Starknet -> Solana, 0.14
// arrived, because Layerswap's fee is mostly a fixed ~$0.17 and nothing on screen said so; and "no alerts unless
// something is wrong"). Pure: every bridge quote (the Bridge page both ways, a token page's pay from / sell to another
// network) passes the route's own fee lines; components/starknet/FeeBreakdown.tsx CostNote shows the result.
//
// Two cases, never both:
//  - "impact": the swap on the way loses 5% or more of the amount and is the larger part of the cost. That is a thin
//    market's price impact, which grows with size: a plain warning, and the advice is a SMALLER amount or another coin.
//  - "fees": everything the route itemises (the same total as its "Fee breakdown": what is taken from the amount plus
//    the network gas) is 20% or more of the amount sent. Those costs are mostly fixed (the bridge's own fee, Circle's
//    delivery, gas), so a calm note says a LARGER amount costs a smaller share, with the size where it falls to about
//    5%: the lines that scale with the amount (swaps, fees quoted as a percentage) against the fixed rest, rounded up
//    to a round dollar figure.
// Below both, or when the fees or the amount sent are unknown: nothing.
import { fmtInt, fmtPct, known } from "../format";

export interface FeeShareLine { label: string; usd: number; kind: "fee" | "gas" | "swap" | "convert" }
export interface CostNoteText { kind: "fees" | "impact"; text: string }

/** At this share of the amount sent the fee note shows. */
export const FEE_SHARE_NOTE_AT = 0.2;
/** A swap losing this share of the amount (and more than the fixed costs) is a thin market's price impact. */
export const IMPACT_NOTE_AT = 0.05;
/** "a much smaller share": the size quoted is where the fees fall to about this share. */
const SMALL_SHARE = 0.05;

/** 1, 2, 5, 10, 20, 50, ... dollars: the first at or above `n`. */
function roundUp(n: number): number {
  let step = 1;
  for (;;) {
    for (const m of [1, 2, 5]) if (m * step >= n) return m * step;
    step *= 10;
  }
}

/** The cost share of a quote, 0..∞, or null when the fees or the amount sent are unknown. */
export function feeShare(inputUsd: number | null | undefined, lines: readonly FeeShareLine[] | null | undefined): { share: number; fixedUsd: number; rate: number; swapShare: number } | null {
  if (!known(inputUsd) || inputUsd <= 0 || !lines?.length) return null;
  const costs = lines.filter((l) => l.kind !== "convert");
  if (!costs.length || costs.some((l) => !known(l.usd) || l.usd < 0)) return null;
  const total = costs.reduce((a, l) => a + l.usd, 0);
  if (total <= 0) return null;
  const scales = (l: FeeShareLine) => l.kind === "swap" || (l.kind === "fee" && /\d%\)/.test(l.label));
  const prop = costs.filter(scales).reduce((a, l) => a + l.usd, 0);
  const swaps = costs.filter((l) => l.kind === "swap").reduce((a, l) => a + l.usd, 0);
  return { share: total / inputUsd, fixedUsd: total - prop, rate: prop / inputUsd, swapShare: swaps / inputUsd };
}

const pctOf = (share: number) => fmtPct(Math.round(share * 100), { dp: 0 });

/** The line to show under a quote, or null (nothing unusual, or unknown). */
export function bridgeCostNote(inputUsd: number | null | undefined, lines: readonly FeeShareLine[] | null | undefined): CostNoteText | null {
  const s = feeShare(inputUsd, lines);
  if (!s) return null;
  if (s.swapShare >= IMPACT_NOTE_AT && s.swapShare * inputUsd! >= s.fixedUsd)
    return { kind: "impact", text: `About ${pctOf(s.swapShare)} of this amount is lost to price impact in a thin market. A smaller amount or another coin loses less.` };
  if (s.share < FEE_SHARE_NOTE_AT) return null;
  // Mostly fixed costs: a larger amount spreads them (no figure when the costs that scale are already 5% or more).
  const at = s.fixedUsd > 0 && s.rate < SMALL_SHARE ? roundUp(s.fixedUsd / (SMALL_SHARE - s.rate)) : null;
  const size = at !== null && at <= 1_000_000 ? `$${fmtInt(at)}` : "";
  return { kind: "fees", text: `Fees are ${pctOf(s.share)} of this amount.${size ? ` Bridging ${size} or more costs a much smaller share.` : ""}` };
}

/** Just the fee note's text ("" when none): "Fees are 55% of this amount. Bridging $5 or more costs a much smaller share." */
export function feeShareNote(inputUsd: number | null | undefined, lines: readonly FeeShareLine[] | null | undefined): string {
  const n = bridgeCostNote(inputUsd, lines);
  return n?.kind === "fees" ? n.text : "";
}
