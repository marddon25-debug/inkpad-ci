// The pure half of components/ChartBoot.tsx (the chart's no-JS first paint): which seeded candles, and how PriceChart frames
// them. The constants mirror components/PriceChart.tsx; scripts/chart-boot.test.mjs pins them to it.
import { fillFlat, type ChartCandle } from "./chartTrades";

export type BootTf = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
/** (lib/client/chartData.ts PAD_TF_SEC, repeated so the page chunk does not pull that module and its GeckoTerminal imports) */
export const BOOT_TF_SEC: Record<BootTf, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
export interface BootAnswer { candles: ChartCandle[]; more?: boolean; asOf?: number; initial?: string }

export const BOOT_UP = "#62e09e";
export const BOOT_DOWN = "#ff9090";
/** PriceChart: price scale margins (top 8 %, bottom 26 %), the volume pane in the bottom 18 %, the time axis, the right
 *  price axis, 120 newest bars + 3 bars of right offset when there are more than 150 (else all of them). */
export const BOOT = { top: 0.08, bottom: 0.26, volTop: 0.82, timeAxis: 28, priceAxis: 66, recent: 120, offset: 3, fitBelow: 150, minSpan: 0.1 };

/** The candles the live chart will open on, from the seed: the initial timeframe when its page is seeded, else 1h. */
export function bootCandles(seed1h: BootAnswer | undefined, seedInit: BootAnswer | undefined): { tf: BootTf; candles: ChartCandle[] } | null {
  const init = seed1h?.initial;
  if (seedInit && init && init !== "1h" && init in BOOT_TF_SEC && Array.isArray(seedInit.candles) && seedInit.candles.length) return { tf: init as BootTf, candles: seedInit.candles };
  if (seed1h && Array.isArray(seed1h.candles) && seed1h.candles.length && init !== "tick") return { tf: "1h", candles: seed1h.candles };
  return null;
}

/** The bars in view, scaled to the chart's unit, and the axis ranges: what PriceChart frames on first paint. */
export function bootFrame(candles: readonly ChartCandle[], tfSec: number, mult: number, nowSec: number) {
  const all = fillFlat(candles.map((c) => ({ ...c, open: c.open * mult, high: c.high * mult, low: c.low * mult, close: c.close * mult })), tfSec, nowSec);
  const fit = all.length <= BOOT.fitBelow;
  const shown = fit ? all : all.slice(all.length - BOOT.recent);
  const slots = shown.length + (fit ? 0 : BOOT.offset);
  let lo = Infinity, hi = -Infinity, vmax = 0;
  for (const b of shown) { lo = Math.min(lo, b.low); hi = Math.max(hi, b.high); vmax = Math.max(vmax, b.volume || 0); }
  // the live chart's minimum axis span (10 % of the price): a flat quiet launch is not drawn as a pump
  const mid = (lo + hi) / 2;
  const half = Math.max((hi - lo) / 2, (Math.abs(mid) * BOOT.minSpan) / 2);
  return { bars: shown, slots: Math.max(1, slots), lo: Math.max(0, mid - half), hi: mid + half, vmax };
}


/** ~n round axis ticks between lo and hi (the live chart labels about one per 55 px). */
export function bootTicks(lo: number, hi: number, n = 8): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** An axis label as the live chart prints a round tick: "$160K", "$1.5M", "$25", never "$150.00K". */
export function bootLabel(p: number, usd: boolean): string {
  const a = Math.abs(p);
  const [d, u]: [number, string] = a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e3 ? [1e3, "K"] : [1, ""];
  const n = p / d;
  const s = u || a >= 1 ? String(Number(n.toPrecision(4))) : String(Number(n.toPrecision(3)));
  return `${usd ? "$" : ""}${s}${u}`;
}
