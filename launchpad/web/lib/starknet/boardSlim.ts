// The board's polled answer, slimmed (2026-12-07 perf audit): 630 other-pad tokens each carried a ~1.4 KB price
// history (`spark`), 92% of a 435 KB answer polled every 30 s per viewer. The first SPARK_KEEP tokens (the served
// order: featured, then 24h volume) keep their whole spark. The rest keep EVERY row (search, sort and counts see all
// tokens) with the spark cut to its last point (the row's price) and the 5m / 1h / 6h changes worked out here from the
// full history, the same numbers boardRows would compute (lib/starknet/boardRows.ts uses given ch* first). Their full
// sparks come on demand: GET /api/starknet/launches?sparks=<token,...> (sparksFor). Pure: scripts/boardSlim.test.mjs.
import { changeOver } from "./boardRows";

export const SPARK_KEEP = 100;
/** Most tokens one ?sparks= request may name. */
export const SPARKS_MAX = 200;

type Pt = [number, number];
export interface SlimmableExt { token: string; spark: Pt[]; ch5m?: number | null; ch1h?: number | null; ch6h?: number | null; sparkCut?: boolean }

export function slimExternal<T extends SlimmableExt>(ext: readonly T[], keep = SPARK_KEEP, nowSec = Math.floor(Date.now() / 1000)): T[] {
  return ext.map((t, i) => {
    if (i < keep || !Array.isArray(t.spark) || t.spark.length < 2) return t;
    const h = t.spark;
    return {
      ...t,
      ch5m: t.ch5m !== undefined ? t.ch5m : changeOver(h, 300, nowSec),
      ch1h: t.ch1h !== undefined ? t.ch1h : changeOver(h, 3600, nowSec),
      ch6h: t.ch6h !== undefined ? t.ch6h : changeOver(h, 21600, nowSec),
      spark: [h[h.length - 1]],
      sparkCut: true,
    };
  });
}

const key = (a: string) => { try { return BigInt(a).toString(16); } catch { return a.toLowerCase(); } };

/** The full sparks of the asked tokens (at most SPARKS_MAX; unknown ones are left out). */
export function sparksFor(ext: readonly SlimmableExt[], asked: readonly string[]): Record<string, Pt[]> {
  const want = new Set(asked.slice(0, SPARKS_MAX).map(key));
  const out: Record<string, Pt[]> = {};
  for (const t of ext) if (want.has(key(t.token))) out[t.token] = t.spark;
  return out;
}
