// One bad print can never flatten a chart (owner 2026-12-07: a ~$17K token's 15m chart scaled to $60M by one candle).
// Pure, shared by the server's Starknet candles, the terminal's trade folding and PriceChart. scripts/chart-outliers.test.mjs.
//
// Root cause of that spike: candles are drawn from each trade's "price after" (the pool's sqrt price once the swap
// ended). A swap that runs through a thin range ends at the next initialized tick or at its price limit, which can sit
// thousands of times away from where it actually filled; the fill price itself was sane, so the tape's guard kept it.

/** A trade's pool price after it, only when it is within `band`x of the trade's own fill price (else the fill price). */
export const AFTER_BAND = 4;
export function afterOrFill(priceUsd: number, priceAfterUsd?: number | null, band = AFTER_BAND): number {
  if (!(priceAfterUsd && priceAfterUsd > 0 && Number.isFinite(priceAfterUsd))) return priceUsd;
  if (!(priceUsd > 0)) return priceAfterUsd;
  const r = priceAfterUsd / priceUsd;
  return r <= band && r >= 1 / band ? priceAfterUsd : priceUsd;
}

export const OUTLIER_X = 20;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
/** Up to `w` priced values on one side of `i` (dir -1: before it, 1: after it). */
function side(vals: readonly number[], i: number, w: number, dir: 1 | -1): number[] {
  const out: number[] = [];
  for (let k = i + dir, n = 0; k >= 0 && k < vals.length && n < w; k += dir) if (vals[k] > 0) (out.push(vals[k]), n++);
  return out;
}
/** `p` (at `i`) is more than `x` times off its neighbourhood: off the median of the values before it AND of those after
 *  it (a real move has values after it at the new level, so it is never one); at an edge, off the one side it has. Too
 *  few neighbours to judge (under 2 on each side and under 4 on one): never. */
function offAt(vals: readonly number[], i: number, p: number, x: number, w: number): boolean {
  if (!(p > 0)) return false;
  const off = (xs: number[]) => { const m = median(xs); return p > m * x || p < m / x; };
  const b = side(vals, i, w, -1), a = side(vals, i, w, 1);
  if (b.length >= 2 && a.length >= 2) return off(b) && off(a);
  if (b.length >= 4) return off(b);
  if (a.length >= 4) return off(a);
  return false;
}

/** INK Launcher's build (lib/inkpad/site.ts INKPAD_SITE; asked here again because this file stays import-free: its test loads
 *  it directly). There the candles are made of the token's own landed trades, so a far-off one is the crash or the take-off
 *  itself and is drawn. Only a single candle between two that agree is taken for a stray print, and only a wick a thousand
 *  times off for a swap that ran out of a thin range. */
const INK = (process.env.NEXT_PUBLIC_CHAINS ?? "").trim() === "ink-mainnet";
const INK_WICK_X = 1_000;
function strayAt(vals: readonly number[], i: number, p: number, x: number): boolean {
  const b = side(vals, i, 1, -1)[0] ?? 0, a = side(vals, i, 1, 1)[0] ?? 0;
  if (!(a > 0 && b > 0 && p > 0) || a > b * 1.5 || b > a * 1.5) return false;
  return p > Math.max(a, b) * x || p < Math.min(a, b) / x;
}

/** Which prices sit more than `x` times off the prices around them (time order). */
export function outlierFlags(prices: readonly number[], x = OUTLIER_X, w = 10): boolean[] {
  return prices.map((p, i) => offAt(prices, i, p, x, w));
}

export interface OCandle { time: number; open: number; high: number; low: number; close: number; volume: number }
/** Candles with no print more than `x` times off their neighbourhood: a wick that far is clipped to the body; a candle
 *  whose close is that far becomes flat at the previous good close (no gap); every candle after a fix opens at the
 *  previous close. Same length and times as the input; the input is never changed (unchanged input is returned as is). */
export function clampOutlierCandles<C extends OCandle>(cs: readonly C[], x = OUTLIER_X, w = 8): C[] {
  if (cs.length < 5) return cs as C[];
  const closes = cs.map((c) => c.close);
  let changed = false;
  const out = cs.map((c) => ({ ...c }));
  let prev = 0;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    const off = (p: number) => (INK ? strayAt(closes, i, p, INK_WICK_X) : offAt(closes, i, p, x, w));
    if (INK ? strayAt(closes, i, c.close, x) : off(c.close)) {
      const b = side(closes, i, w, -1);
      const p = prev > 0 ? prev : b.length ? median(b) : median(side(closes, i, w, 1));
      Object.assign(c, { open: p, high: p, low: p, close: p });
      changed = true;
    } else {
      if (prev > 0 && off(c.open)) { c.open = prev; changed = true; }
      if (off(c.high)) { c.high = Math.max(c.open, c.close); changed = true; }
      if (off(c.low)) { c.low = Math.min(c.open, c.close); changed = true; }
    }
    if (changed && prev > 0 && i > 0) {
      c.open = prev;
      c.high = Math.max(c.high, c.open, c.close);
      c.low = Math.min(c.low, c.open, c.close);
    }
    prev = c.close;
  }
  return changed ? out : (cs as C[]);
}
