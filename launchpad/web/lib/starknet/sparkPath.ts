// The market cards' small price line: the pure part (components/starknet/SparkArea.tsx draws it).
// Recorded prices only: fewer than two usable points is "no line" (the card shows a dashed hairline), never a guess.
export type SparkPt = readonly [number, number];
export type SparkTone = "up" | "down" | "flat" | "brand";
export const SPARK_W = 100, SPARK_H = 32;
const W = SPARK_W, H = SPARK_H, PAD = 2;
/** most points one line draws (longer histories are thinned evenly, the last point kept) */
export const SPARK_MAX_PTS = 48;

/** The points a line draws: finite, positive, in time order, thinned to SPARK_MAX_PTS. Fewer than two = null. */
export function sparkPoints(pts: readonly SparkPt[] | null | undefined): SparkPt[] | null {
  if (!Array.isArray(pts)) return null;
  const ok = pts.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0);
  if (ok.length < 2) return null;
  const sorted = [...ok].sort((a, b) => a[0] - b[0]);
  if (sorted.length <= SPARK_MAX_PTS) return sorted;
  const out: SparkPt[] = [];
  const step = (sorted.length - 1) / (SPARK_MAX_PTS - 1);
  for (let k = 0; k < SPARK_MAX_PTS; k++) out.push(sorted[Math.round(k * step)]);
  return out;
}

/** The SVG path of the line (and of its filled area) in a 100 x 32 box. A flat history is a level line. */
export function sparkPath(pts: readonly SparkPt[]): { line: string; area: string } {
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  let lo = Infinity, hi = -Infinity;
  for (const p of pts) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
  const span = hi - lo;
  const xy = pts.map((p, k) => {
    const x = t1 > t0 ? ((p[0] - t0) / (t1 - t0)) * W : (k / (pts.length - 1)) * W;
    const y = span > 0 ? PAD + (1 - (p[1] - lo) / span) * (H - 2 * PAD) : H / 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = `M${xy.join("L")}`;
  return { line, area: `${line}L${W},${H}L0,${H}Z` };
}

/** The line's tone from the 24 h change shown beside it (so the two never disagree); unknown or flat = neutral. */
export const sparkTone = (ch24h: number | null): SparkTone => (ch24h === null || Math.abs(ch24h) < 0.05 ? "flat" : ch24h > 0 ? "up" : "down");
