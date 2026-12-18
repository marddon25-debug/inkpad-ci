"use client";
// The /stocks/arc market view: live day quotes (CNBC via /api/mirror/market), a ticking price that flashes per
// digit, a change pill, a scrolling tape and an area chart with a crosshair. Display only: trades price off the
// on-chain board (lib/server/mirrors.ts), never off these numbers.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { baseTicker } from "@/lib/stockLogo";

/** divYield: the real stock's trailing dividend yield (fraction); Uni tokens pass it on through the multiplier. */
export interface DayQuote { last: number; change: number; changePct: number; prevClose: number | null; ext: number | null; divYield?: number | null }
export type Range = "1D" | "5D" | "1M" | "1Y";

/** Day quotes for these tickers (TSLA, not UniTSLA), polled every 10 s. */
export function useDayQuotes(symbols: string[]) {
  const key = [...new Set(symbols.map(baseTicker))].sort().join(",");
  const q = usePoll<{ quotes: Record<string, DayQuote | null> }>(key ? withBase(`/api/mirror/market?symbols=${key}`) : null, { every: 10_000 });
  return (sym: string): DayQuote | null => q.data?.quotes?.[baseTicker(sym)] ?? null;
}

export function fmtPx(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 4 : 2 });
}

/** +1.24% / -0.87% in a soft pill. */
export function ChangePill({ pct, size = "sm" }: { pct: number | null | undefined; size?: "sm" | "lg" }) {
  if (pct == null || !Number.isFinite(pct)) return <span className="font-mono text-[11px] text-mut">-</span>;
  const up = pct >= 0;
  return (
    <span className={clsx("inline-flex items-center gap-0.5 rounded-md font-mono font-semibold tabular-nums",
      size === "lg" ? "px-2 py-1 text-[13px]" : "px-1.5 py-0.5 text-[11px]",
      up ? "bg-emerald-400/10 text-emerald-300" : "bg-rose-400/10 text-rose-300")}>
      <svg width={size === "lg" ? 9 : 7} height={size === "lg" ? 9 : 7} viewBox="0 0 10 10" aria-hidden className={up ? "" : "rotate-180"}><path d="M5 1 9.5 8.5H.5z" fill="currentColor" /></svg>
      {Math.abs(pct).toFixed(2)}%
    </span>
  );
}

/** A price whose changed digits flash green/red and roll in when it moves. */
export function TickPrice({ value, className, prefix = "$" }: { value: number | null | undefined; className?: string; prefix?: string }) {
  const text = value == null || !Number.isFinite(value) ? "-" : fmtPx(value);
  const prev = useRef({ text, value });
  const [flash, setFlash] = useState<{ dir: "up" | "down"; from: number; n: number } | null>(null);
  useEffect(() => {
    const p = prev.current;
    prev.current = { text, value };
    if (p.value == null || value == null || p.value === value) return;
    let i = 0;
    while (i < text.length && text[i] === p.text[i]) i++;
    setFlash((f) => ({ dir: value > p.value! ? "up" : "down", from: i, n: (f?.n ?? 0) + 1 }));
    const t = setTimeout(() => setFlash(null), 1200);
    return () => clearTimeout(t);
  }, [text, value]);
  return (
    <span className={clsx("inline-flex font-mono tabular-nums", className)} aria-live="polite">
      {text !== "-" && <span className="opacity-60">{prefix}</span>}
      <span>{flash ? text.slice(0, flash.from) : text}</span>
      {flash && (
        <span key={flash.n} className={clsx("uni-tick", flash.dir === "up" ? "uni-tick-up" : "uni-tick-down")}>{text.slice(flash.from)}</span>
      )}
      <style>{`
        .uni-tick{display:inline-block;animation:uniTick 1.2s ease-out}
        .uni-tick-up{--tc:#34d399;--ty:6px}.uni-tick-down{--tc:#fb7185;--ty:-6px}
        @keyframes uniTick{0%{color:var(--tc);transform:translateY(var(--ty));opacity:.2;text-shadow:0 0 18px var(--tc)}25%{opacity:1;transform:none}60%{color:var(--tc)}100%{color:inherit;text-shadow:none}}
        @media (prefers-reduced-motion:reduce){.uni-tick{animation:none}}
      `}</style>
    </span>
  );
}

/** A slow scrolling tape of every listed stock: symbol, price, day move. Pauses on hover. */
export function TickerTape({ items }: { items: { sym: string; px: number | null | undefined; pct: number | null | undefined; onClick?: () => void }[] }) {
  if (!items.length) return null;
  const row = items.map((it, i) => (
    <button key={i} type="button" onClick={it.onClick} className="inline-flex min-h-9 items-center gap-2 px-4 text-[12px] hover:text-white">
      <span className="font-semibold text-white/90">{it.sym}</span>
      <span className="font-mono tabular-nums text-white/70">{fmtPx(it.px)}</span>
      <span className={clsx("font-mono tabular-nums", (it.pct ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300")}>{it.pct == null ? "" : `${it.pct >= 0 ? "+" : ""}${it.pct.toFixed(2)}%`}</span>
    </button>
  ));
  return (
    <div className="uni-tape group relative overflow-hidden border-y border-white/[0.06] bg-white/[0.015] py-0.5 [mask-image:linear-gradient(90deg,transparent,#000_6%,#000_94%,transparent)]">
      <div className="flex w-max animate-[uniTape_60s_linear_infinite] group-hover:[animation-play-state:paused]">
        <div className="flex">{row}</div>
        <div className="flex" aria-hidden>{row}</div>
      </div>
      <style>{`@keyframes uniTape{from{transform:translateX(0)}to{transform:translateX(-50%)}}@media (prefers-reduced-motion:reduce){.uni-tape *{animation:none!important}}`}</style>
    </div>
  );
}

const RANGE_LABEL: Record<Range, string> = { "1D": "1D", "5D": "1W", "1M": "1M", "1Y": "1Y" };

/** Area chart of the real share price over `range`, with a crosshair readout. */
export function PriceChart({ ticker, onHover }: { ticker: string; onHover?: (p: { t: number; c: number } | null) => void }) {
  const [range, setRange] = useState<Range>("1D");
  const q = usePoll<{ bars: { t: number; c: number }[] }>(withBase(`/api/mirror/market?chart=${baseTicker(ticker)}&range=${range}`), { every: range === "1D" ? 60_000 : 600_000 });
  const bars = q.data?.bars ?? [];
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const W = 640, H = 240, PAD = 8;
  const geo = useMemo(() => {
    if (bars.length < 2) return null;
    const cs = bars.map((b) => b.c);
    const lo = Math.min(...cs), hi = Math.max(...cs), span = hi - lo || hi * 0.01 || 1;
    const x = (i: number) => (i / (bars.length - 1)) * W;
    const y = (c: number) => PAD + (1 - (c - lo) / span) * (H - PAD * 2);
    const line = bars.map((b, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(b.c).toFixed(1)}`).join("");
    return { x, y, line, area: `${line}L${W},${H}L0,${H}Z`, up: cs[cs.length - 1] >= cs[0], lo, hi };
  }, [bars]);
  useEffect(() => { onHover?.(hover != null && bars[hover] ? bars[hover] : null); }, [hover, bars, onHover]);
  const col = geo?.up === false ? "#fb7185" : "#34d399";
  const gid = `uniArea-${baseTicker(ticker)}`;
  const move = (e: React.PointerEvent) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || bars.length < 2) return;
    setHover(Math.max(0, Math.min(bars.length - 1, Math.round(((e.clientX - r.left) / r.width) * (bars.length - 1)))));
  };
  const hb = hover != null ? bars[hover] : null;
  return (
    <div>
      <div ref={box} className="relative h-[220px] w-full touch-none select-none sm:h-[260px]" onPointerMove={move} onPointerLeave={() => setHover(null)}>
        {geo ? (
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible">
            <defs>
              <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={col} stopOpacity="0.28" />
                <stop offset="100%" stopColor={col} stopOpacity="0" />
              </linearGradient>
            </defs>
            {[0.25, 0.5, 0.75].map((f) => <line key={f} x1="0" x2={W} y1={H * f} y2={H * f} stroke="white" strokeOpacity="0.04" vectorEffect="non-scaling-stroke" />)}
            <path d={geo.area} fill={`url(#${gid})`} />
            <path d={geo.line} fill="none" stroke={col} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" style={{ filter: `drop-shadow(0 0 6px ${col}66)` }} />
            {hb && (
              <>
                <line x1={geo.x(hover!)} x2={geo.x(hover!)} y1="0" y2={H} stroke="white" strokeOpacity="0.25" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
                <circle cx={geo.x(hover!)} cy={geo.y(hb.c)} r="4" fill={col} stroke="#0b0b10" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              </>
            )}
          </svg>
        ) : (
          <div className={clsx("absolute inset-0 rounded-xl bg-white/[0.02]", q.loading && "animate-pulse")} />
        )}
        {hb && (
          <div className="pointer-events-none absolute top-1 rounded-lg border border-white/10 bg-[#0b0b10]/90 px-2 py-1 text-[11px] backdrop-blur"
            style={{ left: `clamp(0px, calc(${(hover! / Math.max(1, bars.length - 1)) * 100}% - 60px), calc(100% - 120px))` }}>
            <div className="font-mono font-semibold text-white">${fmtPx(hb.c)}</div>
            <div className="text-mut">{new Date(hb.t).toLocaleString(undefined, range === "1D" ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", year: range === "1Y" ? "2-digit" : undefined })}</div>
          </div>
        )}
      </div>
      <div className="mt-3 flex gap-1">
        {(Object.keys(RANGE_LABEL) as Range[]).map((r) => (
          <button key={r} type="button" onClick={() => setRange(r)}
            className={clsx("rounded-lg px-3 py-1 text-[12px] font-semibold transition [@media(pointer:coarse)]:min-h-9 [@media(pointer:coarse)]:min-w-11", range === r ? "bg-white/10 text-white" : "text-mut hover:bg-white/[0.04] hover:text-white")}>
            {RANGE_LABEL[r]}
          </button>
        ))}
      </div>
    </div>
  );
}
