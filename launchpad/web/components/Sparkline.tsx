"use client";
import { memo, useId, useMemo } from "react";

const UP = "#14f195";
const DOWN = "#ff5f6d";
const FLAT = "#828b9e";

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Catmull-Rom through the points, emitted as cubics. Both control points are clamped
 *  into their segment's y-range, so the curve is contained by its own data - a sparkline
 *  must never draw a peak that never traded. */
function curve(xs: number[], ys: number[]): string {
  const n = xs.length;
  let d = `M${xs[0]},${ys[0]}`;
  for (let i = 1; i < n; i++) {
    const x0 = xs[i - 1];
    const y0 = ys[i - 1];
    const x1 = xs[i];
    const y1 = ys[i];
    const xp = xs[i - 2] ?? x0;
    const yp = ys[i - 2] ?? y0;
    const xn = xs[i + 1] ?? x1;
    const yn = ys[i + 1] ?? y1;
    const lo = Math.min(y0, y1);
    const hi = Math.max(y0, y1);
    const c1x = x0 + (x1 - xp) / 6;
    const c1y = clamp(y0 + (y1 - yp) / 6, lo, hi);
    const c2x = x1 - (xn - x0) / 6;
    const c2y = clamp(y1 - (yn - y0) / 6, lo, hi);
    d += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${x1.toFixed(2)},${y1.toFixed(2)}`;
  }
  return d;
}

function Spark({ data, up, neutral, width = 120, height = 36 }: { data: number[]; up?: boolean; neutral?: boolean; width?: number; height?: number }) {
  // useId is ":r1:"-shaped; map each stray char rather than dropping it, so distinct ids
  // stay distinct (many of these render at once and each needs its own gradient).
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "-");
  const g = useMemo(() => {
    // one pass, no Math.min(...spread) - that allocates and blows the stack on long series
    const pts: number[] = [];
    let min = Infinity;
    let max = -Infinity;
    for (const v of data ?? []) {
      if (!Number.isFinite(v)) continue;
      pts.push(v);
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const dot = 2.2;
    const padY = 3.2;
    const x0 = 0.9;
    const x1 = width - dot - 0.9; // keep the end marker inside the box
    const flat = pts.length < 2 || max - min < Number.EPSILON;
    // A flat series has no range to map into: park it on the centre line rather than
    // letting the zero-range fallback pin it to the floor, which reads as a crash.
    const y = (v: number) => (flat ? height / 2 : height - padY - ((v - min) / (max - min)) * (height - padY * 2));
    const xs = pts.length > 1 ? pts.map((_, i) => x0 + (i / (pts.length - 1)) * (x1 - x0)) : [x0, x1];
    const ys = pts.length > 1 ? pts.map(y) : [height / 2, height / 2];
    return { line: curve(xs, ys), endX: xs[xs.length - 1], endY: ys[ys.length - 1], x0, x1, flat };
  }, [data, width, height]);

  const rising = up ?? (data && data.length > 1 ? data[data.length - 1] >= data[0] : true);
  const stroke = neutral || g.flat ? FLAT : rising ? UP : DOWN;
  const id = `sg${uid}`;

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false" shapeRendering="geometricPrecision" className="block">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${g.line} L${g.x1},${height} L${g.x0},${height} Z`} fill={`url(#${id})`} />
      <path d={g.line} fill="none" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={g.endX} cy={g.endY} r="2.2" fill={stroke} />
    </svg>
  );
}

const same = (a: number[] | undefined, b: number[] | undefined) => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

// Cards re-render on every poll with a fresh (usually identical) series. Comparing the
// numbers is far cheaper than rebuilding the paths and diffing the DOM for every card.
export const Sparkline = memo(Spark, (p, n) => p.up === n.up && p.neutral === n.neutral && p.width === n.width && p.height === n.height && same(p.data, n.data));
