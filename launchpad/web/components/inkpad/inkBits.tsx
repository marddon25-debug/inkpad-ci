import clsx from "clsx";
import { timeAgo } from "@/lib/format";
import { inkSparkPath } from "@/lib/inkpad/board";

/** How long ago something landed on the chain. A visitor whose clock runs slow would else read "in 1m" beside a new trade. */
export const inkAgo = (unixSec: number): string => (unixSec > 0 ? timeAgo(Math.min(unixSec, Date.now() / 1000)) : "") || "-";

/** Section title. */
export const INK_TITLE = "font-display text-[18px] font-semibold leading-tight md:text-[20px]";
export const INK_GRID_GAP = "gap-4 lg:gap-5";

/** A label over a value. `value` is already text: the caller prints "-" for an unknown, never a zero. */
export function InkStat({ k, v, title, big = false, className }: { k: string; v: React.ReactNode; title?: string; big?: boolean; className?: string }) {
  return (
    <span className={clsx("flex min-w-0 flex-col", className)} title={title}>
      <span className="text-[11px] leading-4 text-mut">{k}</span>
      <span className={clsx("num mt-0.5 truncate font-semibold leading-5 text-fg", big ? "text-[15px]" : "text-[14px]")}>{v}</span>
    </span>
  );
}

/** A headline figure on the hero strip. */
export function InkFigure({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <div className="ink-figure min-w-0 rounded-2xl border px-4 py-4" title={title}>
      <div className="text-[11.5px] font-medium uppercase leading-4 tracking-[0.08em] text-fg/60">{k}</div>
      <div className="ink-figure-v num mt-1.5 truncate font-display font-bold leading-tight tracking-tight text-fg">{v}</div>
    </div>
  );
}

/** The card's price line: the token's recorded prices, oldest first. With fewer than two points it is a flat rule
 *  (nothing recorded yet), never an invented line. */
export function InkSpark({ pts, className }: { pts: readonly number[] | null | undefined; className?: string }) {
  const W = 240;
  const H = 36;
  const path = inkSparkPath(pts, W, H);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" className={clsx("block w-full", className)} data-ink-spark={path ? "line" : "flat"}>
      {path ? (
        <>
          <path d={path.area} fill={path.up ? "rgb(61 166 103 / 0.10)" : "rgb(236 109 109 / 0.10)"} />
          <path d={path.line} fill="none" stroke={path.up ? "#62e09e" : "#ff9090"} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </>
      ) : (
        <line x1="0" x2={W} y1={H / 2} y2={H / 2} stroke="rgb(255 255 255 / 0.12)" strokeWidth="1" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />
      )}
    </svg>
  );
}

/** A small chip. */
export function InkChip({ children, tone = "mut", title }: { children: React.ReactNode; tone?: "mut" | "acc" | "up" | "warn"; title?: string }) {
  return (
    <span title={title} className={clsx("inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold leading-4",
      tone === "acc" ? "bg-acc/15 text-acc" : tone === "up" ? "bg-up/10 text-up" : tone === "warn" ? "bg-warn/[0.14] text-warn" : "bg-white/[0.06] text-mut")}>
      {children}
    </span>
  );
}

/** Curve progress: the pad's own figure, as a bar with its percent. */
export function InkProgress({ pct, label, symbol }: { pct: number; label: string; symbol: string }) {
  return (
    <span className="block">
      <span className="flex items-baseline justify-between gap-2 text-[11.5px] leading-[18px] text-mut">
        <span>Bonding curve</span>
        <span className="num font-medium text-fg/80">{label}</span>
      </span>
      <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-white/[0.07]" role="progressbar" aria-label={`${symbol} bonding curve progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span className="block h-full rounded-full bg-acc/85" style={{ width: `${Math.max(2, pct)}%` }} />
      </span>
    </span>
  );
}

/** A percent move as a small chip: green up, red down. Not known: nothing, or "-" where a column stands open for it (`dash`). */
export function InkChange({ pct, title, className, dash }: { pct: number | null; title?: string; className?: string; dash?: boolean }) {
  if (pct === null || !Number.isFinite(pct)) return dash ? <span title={title} className="num text-mut">-</span> : null;
  const flat = Math.abs(pct) < 0.05;
  const up = pct >= 0;
  const text = `${up ? "+" : "-"}${Math.abs(pct) >= 1000 ? Math.round(Math.abs(pct)).toLocaleString("en-US") : Math.abs(pct).toFixed(Math.abs(pct) >= 100 ? 0 : 1)}%`;
  return <span title={title} className={clsx("num inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11.5px] font-semibold leading-4", flat ? "bg-white/[0.06] text-mut" : up ? "bg-up/10 text-up" : "bg-down/10 text-down", className)}>{flat ? "0%" : text}</span>;
}
