// Instant "You get" (owner 2026-11-11: "super fast, like instant"): a number on EVERY keystroke, marked as an estimate
// until the exact (simulated) quote for that same input confirms it. The trade itself never signs on an estimate: the
// panel's trade path simulates (or reuses a fresh exact quote) and sets min-out from that. Pure: test-pinned in
// scripts/quote-estimate.test.mjs.

const SCALE = 1_000_000n;

/** amountIn at the live USD price, no fees: tokens for a buy (paid in a USD-pegged quote), quote units for a sell. */
export function linearOut(p: { side: "buy" | "sell"; amountIn: bigint; decIn: number; decOut: number; priceUsd: number; quoteUsd?: number }): bigint | null {
  const px = p.priceUsd, qx = p.quoteUsd ?? 1;
  if (!(px > 0) || !(qx > 0) || p.amountIn <= 0n) return null;
  const ratio = p.side === "buy" ? qx / px : px / qx; // out per in, whole units
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  // ratio as a fixed-point fraction, then shift the decimals: exact bigint maths past the float ratio
  const [m, e] = toFixed(ratio);
  let out = p.amountIn * m;
  const shift = p.decOut - p.decIn - e;
  out = shift >= 0 ? out * 10n ** BigInt(shift) : out / 10n ** BigInt(-shift);
  return out > 0n ? out : null;
}

/** `ratio` ≈ m · 10^-e with ~15 significant digits. */
function toFixed(ratio: number): [bigint, number] {
  const e = Math.max(0, 15 - Math.floor(Math.log10(ratio)) - 1);
  return [BigInt(Math.round(ratio * 10 ** Math.min(e, 300))), Math.min(e, 300)];
}

/** Scale a fee-less linear number by k (the last exact/linear ratio for this side, or the known fees). */
export function scaleBy(v: bigint, k: number): bigint {
  if (!(k > 0) || !Number.isFinite(k)) return v;
  return (v * BigInt(Math.round(k * Number(SCALE)))) / SCALE;
}

export type QuoteKind = "exact" | "local" | "estimate";

/** What "You get" shows: the exact quote when it is for THIS input, else the local pool maths, else the price-feed
 *  estimate. Only "exact" may ever set a trade's min-out. */
export function pickShown(p: { exact: bigint | null; exactKey: string | null | undefined; key: string; local: bigint | null; estimate: bigint | null }): { value: bigint | null; kind: QuoteKind | null } {
  if (p.exact !== null && p.exactKey === p.key) return { value: p.exact, kind: "exact" };
  if (p.local !== null && p.local > 0n) return { value: p.local, kind: "local" };
  if (p.estimate !== null && p.estimate > 0n) return { value: p.estimate, kind: "estimate" };
  return { value: null, kind: null };
}

/** Latest-wins for overlapping async quotes: only the newest request's answer is applied (a slow answer for an older
 *  keystroke can never overwrite a newer one). */
export class LatestOnly {
  private seq = 0;
  next(): number { return ++this.seq; }
  isLatest(n: number): boolean { return n === this.seq; }
}
