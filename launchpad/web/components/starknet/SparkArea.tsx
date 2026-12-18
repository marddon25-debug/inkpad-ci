// A small price line with a soft fill, for the market cards and rows (pure SVG, no library, no animation).
// It draws recorded prices only: fewer than two usable points is a dashed hairline, never an invented shape
// (rules: lib/starknet/sparkPath.ts). The line stretches to its box (preserveAspectRatio none), so the box sets the
// size and nothing reflows.
import { memo, useId } from "react";
import clsx from "clsx";
import { SPARK_H as H, SPARK_W as W, sparkPath, sparkPoints, type SparkPt, type SparkTone } from "@/lib/starknet/sparkPath";

const TONE: Record<SparkTone, string> = { up: "text-up", down: "text-down", flat: "text-fg/45", brand: "text-[#EC796B]" };

/** Memoised: a card re-renders on every trade flash on the page, its line only when its points (same array) change. */
export const SparkArea = memo(function SparkArea({ pts, tone = "flat", className, fill = true }: { pts: readonly SparkPt[] | null | undefined; tone?: SparkTone; className?: string; /** the soft fill under the line */ fill?: boolean }) {
  const id = useId();
  const use = sparkPoints(pts);
  if (!use) {
    return (
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden className={clsx("block w-full text-fg/20", className)} data-spark="none">
        <path d={`M0,${H / 2}L${W},${H / 2}`} fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
      </svg>
    );
  }
  const { line, area } = sparkPath(use);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden className={clsx("block w-full", TONE[tone], className)} data-spark={tone}>
      {fill && (<>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${id})`} stroke="none" />
      </>)}
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" opacity="0.9" />
    </svg>
  );
});
