/**
 * Folds on-chain fills into candles: the one rule the server's chart and the token page both use,
 * so the chart and the trades list can never disagree. A bucket with fills closes at its last fill
 * and takes its wicks from the fills (and its body), not from an indexer's range; a bucket the
 * history lacks comes from the fills alone. Every candle opens where the previous one closed. (Dust
 * side-pool fills are already dropped from the trade list itself: lib/server/starknet/market.ts.)
 */
export interface MergeCandle { time: number; open: number; high: number; low: number; close: number; volume: number }
export interface MergeFill { time: number; priceUsd: number; valueUsd: number; pool?: string; /** the pool price after the trade (Starknet): candles use it */ priceAfterUsd?: number }

/** Fills that trade against the chart's own quote (a fill in another pair is priced through that
 *  pair's quote and would not line up). Pools are "token0:token1:fee:spacing:ext". */
export function fillsForQuote<T extends MergeFill>(fills: T[], quote: string | undefined): T[] {
  if (!quote) return fills.filter((x) => x.priceUsd > 0);
  const q = BigInt(quote);
  return fills.filter((x) => x.priceUsd > 0 && (!x.pool || x.pool.split(":").slice(0, 2).some((a) => /^0x[0-9a-f]+$/i.test(a) && BigInt(a) === q)));
}

/** lib/chartOutliers.ts AFTER_BAND (this module stays import-free: tests load it directly). */
const AFTER_BAND = 4;
export function mergeFills(candles: MergeCandle[], fills: MergeFill[], interval: number): MergeCandle[] {
  if (!fills.length) return candles;
  const out = candles.map((c) => ({ ...c }));
  const byT = new Map(out.map((c) => [c.time, c]));
  const filled = new Set<number>();
  const sorted = [...fills].sort((a, b) => a.time - b.time);
  // Volume: every bucket the fills fully cover (after the one holding the oldest fill) is the sum
  // of its fills, exact. Ekubo's history gives only sum(token x quote) per swap, whose sqrt(k x p)
  // reads a bucket of six trades at about half its volume; it stays for older buckets, and the
  // first, partly covered one keeps the larger of the two.
  const first = Math.floor(sorted[0].time / interval) * interval;
  const sums = new Map<number, number>();
  for (const f of sorted) {
    const t = Math.floor(f.time / interval) * interval;
    sums.set(t, (sums.get(t) ?? 0) + f.valueUsd);
  }
  for (const c of out) if (c.time > first) c.volume = sums.get(c.time) ?? 0;
  for (const f0 of sorted) {
    // Candles from the pool's price after each trade, as GeckoTerminal / DexScreener draw them.
    // (only when within 4x of the fill itself: a swap through a thin range ends thousands of times away, lib/chartOutliers)
    const r = f0.priceAfterUsd && f0.priceAfterUsd > 0 && f0.priceUsd > 0 ? f0.priceAfterUsd / f0.priceUsd : 0;
    const f = r >= 1 / AFTER_BAND && r <= AFTER_BAND ? { ...f0, priceUsd: f0.priceAfterUsd! } : f0;
    const time = Math.floor(f.time / interval) * interval;
    const c = byT.get(time);
    if (c && !filled.has(time)) {
      filled.add(time);
      c.high = Math.max(c.open, f.priceUsd);
      c.low = Math.min(c.open, f.priceUsd);
      c.close = f.priceUsd;
    } else if (c) {
      c.high = Math.max(c.high, f.priceUsd);
      c.low = Math.min(c.low, f.priceUsd);
      c.close = f.priceUsd;
    } else {
      const n = { time, open: f.priceUsd, high: f.priceUsd, low: f.priceUsd, close: f.priceUsd, volume: sums.get(time) ?? f.valueUsd };
      byT.set(time, n);
      filled.add(time);
    }
  }
  const fc = byT.get(first);
  if (fc) fc.volume = Math.max(fc.volume, sums.get(first) ?? 0);
  const merged = [...byT.values()].sort((x, y) => x.time - y.time);
  for (let i = 1; i < merged.length; i++) {
    const c = merged[i];
    c.open = merged[i - 1].close;
    c.high = Math.max(c.high, c.open, c.close);
    c.low = Math.min(c.low, c.open, c.close);
  }
  return merged;
}

/** Buckets after the oldest fill that hold no fill of the chart's own pools are flat at the previous close (owner
 *  2026-12-19, $CUIT 15m: a bucket in which only a 25%-fee CUIT/USDC side pool traded closed at Ekubo's all-pool VWAP,
 *  2.4x the market, and drew a spike to $500K in a $200K chart). The fills reach back to the oldest one, so such a
 *  bucket had no trade in any pool the chart draws: Ekubo's price there is another pool's. Older buckets are untouched;
 *  every candle after a flattened one opens at the previous close. Input is never changed. */
export function flatUnfilled<C extends MergeCandle>(candles: readonly C[], fills: readonly MergeFill[], interval: number): C[] {
  const ok = fills.filter((f) => f.priceUsd > 0 && Number.isFinite(f.time));
  if (!ok.length || !(interval > 0)) return candles as C[];
  const first = Math.floor(Math.min(...ok.map((f) => f.time)) / interval) * interval;
  // each filled bucket's fill range (with fills, its wicks come from them and its body: mergeFills' rule)
  const range = new Map<number, [number, number]>();
  for (const f of ok) {
    const t = Math.floor(f.time / interval) * interval, r = range.get(t);
    range.set(t, r ? [Math.max(r[0], f.priceUsd), Math.min(r[1], f.priceUsd)] : [f.priceUsd, f.priceUsd]);
  }
  const had = new Set(range.keys());
  const out = candles.map((c) => ({ ...c }));
  let changed = false;
  for (let i = 1; i < out.length; i++) {
    const c = out[i], prev = out[i - 1].close;
    if (c.time > first && !had.has(c.time) && prev > 0) {
      if (c.open !== prev || c.high !== prev || c.low !== prev || c.close !== prev) changed = true;
      Object.assign(c, { open: prev, high: prev, low: prev, close: prev });
    } else if (changed && prev > 0 && c.open !== prev) {
      // (its old open was the spike: a filled bucket's wicks are redrawn from its fills, an older one keeps its own)
      const r = range.get(c.time);
      c.open = prev;
      c.high = r ? Math.max(r[0], c.open, c.close) : Math.max(c.high, c.open, c.close);
      c.low = r ? Math.min(r[1], c.open, c.close) : Math.min(c.low, c.open, c.close);
    }
  }
  return changed ? out : (candles as C[]);
}

/** The chart is one pair's chart, as DexScreener / GeckoTerminal draw it: only the fills of the pool
 *  most of the money trades in (by USD volume). A side pool's fill can sit 2-3x off that market
 *  (measured on $STARKPAD 2026-12-06: a 0.5% pool fill at 1.56e-5 against 3.6e-5 drew a false low
 *  wick) and still pass the tape's outlier guard. Fills without a pool id are kept. */
export function mainPoolFills<T extends MergeFill>(fills: T[], mainPool?: string): T[] {
  // The token's main pool when the market read named it: a 25%-fee side pool's fills (their price includes the fee, 2-3x
  // the market: $STARKPAD/USDC 2026-12-06) never join the chart, however much volume a burst puts through them.
  if (mainPool && fills.some((f) => f.pool === mainPool)) return fills.filter((f) => !f.pool || f.pool === mainPool);
  const vol = new Map<string, number>();
  for (const f of fills) if (f.pool) vol.set(f.pool, (vol.get(f.pool) ?? 0) + (f.valueUsd || 0));
  if (vol.size < 2) return fills;
  let main = "", best = -1;
  for (const [p, v] of vol) if (v > best) (best = v), (main = p);
  return fills.filter((f) => !f.pool || f.pool === main);
}

/** GeckoTerminal's candles of the main pool win for every bucket they cover (GT draws exactly the pool the page names,
 *  with real wicks from every swap; ours are Ekubo's all-pool VWAP and the recent fills). GT's newest bucket is skipped
 *  (stored mid-bucket, refreshed every 30 min): ours draw it and everything after. The first candle of ours after GT's
 *  span opens at GT's last close, so the series never jumps at the seam. */
export function gtWins<C extends MergeCandle>(ours: C[], gt: MergeCandle[], step: number): C[] {
  const g = gt.filter((c) => c.close > 0 && c.time % step === 0).sort((a, b) => a.time - b.time);
  if (g.length < 2) return ours;
  const edge = g[g.length - 1].time;
  const fromGt = g.slice(0, -1);
  const after = ours.filter((c) => c.time >= edge).map((c) => ({ ...c }));
  // (ours inside GT's span are dropped even where GT has no candle: no main-pool trade there, and Ekubo's bucket would
  // be a side pool's price; ours older than GT's first candle stay)
  const out = [...ours.filter((c) => c.time < g[0].time), ...(fromGt as C[]), ...after];
  if (after.length) {
    const prev = fromGt[fromGt.length - 1].close;
    const c = after[0];
    c.open = prev;
    c.high = Math.max(c.high, c.open, c.close);
    c.low = Math.min(c.low, c.open, c.close);
  }
  return out;
}

/** The tape's side-pool guard (Starknet): a fill outside the main pool is kept only when it is worth at least $1 and
 *  priced within 1.5x of the main pool's fills around it (median of the 10 nearest). A 25%-fee or dust side pool fills
 *  2-5x off the market (measured on $STARKPAD 2026-12-06: 4.4e-4 to 7.5e-4 against 1.7e-4, some worth $0.11) and passed
 *  the 3x outlier guard; listed, they read as real trades at 3x the price. Main-pool fills, fills without a pool id, and
 *  side fills with too few main-pool neighbours to judge stay. `mainPool` unknown: the pool with the most USD volume. */
export function inBandWithMain<T extends MergeFill>(fills: T[], mainPool?: string, band = 1.5): T[] {
  let main = mainPool;
  if (!main || !fills.some((f) => f.pool === main)) {
    const vol = new Map<string, number>();
    for (const f of fills) if (f.pool) vol.set(f.pool, (vol.get(f.pool) ?? 0) + (f.valueUsd > 0 ? f.valueUsd : 0));
    main = [...vol.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  }
  if (!main) return fills;
  const idx: number[] = [];
  fills.forEach((f, i) => { if (f.pool === main && f.priceUsd > 0) idx.push(i); });
  return fills.filter((f, i) => {
    if (!f.pool || f.pool === main) return true;
    if (!(f.valueUsd >= 1)) return false;
    const near = idx.map((j) => [Math.abs(j - i), fills[j].priceUsd] as const).sort((a, b) => a[0] - b[0]).slice(0, 10).map((x) => x[1]).sort((a, b) => a - b);
    if (near.length < 3) return true;
    const med = near[Math.floor(near.length / 2)];
    return f.priceUsd <= med * band && f.priceUsd >= med / band;
  });
}
