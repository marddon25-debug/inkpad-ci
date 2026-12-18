"use client";
// The stocks page chart card (owner 2026-12-14: "learn from astock.fi"): logo, S- symbol, live price and change, a
// 1D / 1M / 3M / 1Y price line of the underlying share, high and low marks, and a crosshair readout. History comes
// from /api/starknet/stock-history (cached server-side); no history = no line, never a made-up one.
import { useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { DASH, fmtPct, fmtUsd, known } from "@/lib/format";
import { BackedBadge, SLogo, type Market } from "./StockList";
import type { SStock } from "./gate";

export const CHART_RANGES = ["1D", "1M", "3M", "1Y"] as const;
type Range = (typeof CHART_RANGES)[number];
interface History { t: number[]; c: number[]; prevClose: number | null; price: number | null }

const W = 600, H = 240, PAD_T = 14, PAD_B = 10;
const UP = "#14f195", DOWN = "#ff5f6d";

const stamp = (s: number, range: Range) => {
  const d = new Date(s * 1000);
  return range === "1D" ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric", ...(range === "1Y" ? { year: "2-digit" } : {}) });
};

export function StockChart({ stock, market }: { stock: SStock; market: Market | undefined }) {
  const [range, setRange] = useState<Range>("1D");
  const h = usePoll<History>(withBase(`/api/starknet/stock-history?ticker=${stock.ticker}&range=${range}`), { every: range === "1D" ? 15_000 : 600_000 });
  // switching range keeps the previous line (dimmed) until the new one lands: no blank flash
  // today's line ends at the live price (the same answer's `price`), so the chart, its header and its last dot agree
  const fresh = useMemo(() => {
    const d = h.data && h.data.c?.length > 1 ? h.data : null;
    if (!d || range !== "1D" || !known(d.price)) return d;
    const lastT = d.t[d.t.length - 1], nowS = Math.floor(Date.now() / 1000);
    if (nowS - lastT > 900) return d; // the market is shut: nothing newer to draw
    return { ...d, t: [...d.t, Math.max(lastT + 1, nowS)], c: [...d.c, d.price!] };
  }, [h.data, range]);
  const kept = useRef<History | null>(null);
  if (fresh) kept.current = fresh;
  const data = fresh ?? kept.current;
  const stale = !fresh && !!data;
  const [hover, setHover] = useState<number | null>(null);

  const g = useMemo(() => {
    if (!data) return null;
    const lo = Math.min(...data.c), hi = Math.max(...data.c), span = hi - lo || hi * 0.01 || 1;
    const x = (i: number) => (i / (data.c.length - 1)) * W;
    const y = (v: number) => PAD_T + (1 - (v - lo) / span) * (H - PAD_T - PAD_B);
    const pts = data.c.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    return { lo, hi, x, y, line: `M${pts.join("L")}`, area: `M0,${H}L${pts.join("L")}L${W},${H}Z`, hiI: data.c.indexOf(hi), loI: data.c.indexOf(lo) };
  }, [data]);

  // price: the live feed's, else the last close; change: 1D against the previous close, else against the range's start
  const last = data?.c[data.c.length - 1] ?? null;
  // the chart's own answer is the freshest price (15 s); the list's feed is the fallback
  const price = known(data?.price) ? data!.price! : known(market?.priceUsd) ? market!.priceUsd! : last;
  const base = range === "1D" ? data?.prevClose ?? data?.c[0] ?? null : data?.c[0] ?? null;
  const change = price !== null && base ? ((price - base) / base) * 100 : range === "1D" && known(market?.change24h) ? market!.change24h! : null;
  const up = (change ?? 0) >= 0, color = up ? UP : DOWN;
  const hv = hover !== null && data ? { v: data.c[hover], t: data.t[hover] } : null;

  return (
    <div className="glass relative flex min-w-0 flex-col overflow-hidden rounded-3xl p-4 sm:p-5" data-testid="sn-stocks-b-chart">
      <span aria-hidden className="pointer-events-none absolute -top-24 left-1/4 h-48 w-2/3 rounded-full blur-3xl" style={{ background: color, opacity: 0.07 }} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <SLogo ticker={stock.ticker} size={44} />
          <div className="min-w-0">
            <p className="flex items-center gap-2 truncate text-[15px] font-bold">{stock.symbol}<span className="truncate text-[11.5px] font-normal text-mut">{stock.name}</span></p>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <p className="num text-[30px] font-extrabold leading-none tracking-tight sm:text-[34px]" data-testid="sn-stocks-b-chart-price">{hv ? fmtUsd(hv.v) : fmtUsd(price)}</p>
              {hv ? <span className="num text-[12px] text-mut">{stamp(hv.t, range)}</span>
                : change === null ? <span className="num text-[12px] text-mut">{DASH}</span>
                : <span className={clsx("num inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] font-semibold", up ? "border-up/30 bg-up/10 text-up" : "border-down/30 bg-down/10 text-down")}>
                    <span aria-hidden>{up ? "▲" : "▼"}</span>{fmtPct(change, { sign: true, dp: 2 })}
                    {price !== null && base ? <span className="font-normal opacity-80">({price - base >= 0 ? "+" : "-"}{fmtUsd(Math.abs(price - base))})</span> : null}
                  </span>}
              {!hv && <span className="text-[11.5px] text-mut">{range === "1D" ? "today" : `past ${range}`}</span>}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <BackedBadge />
          <div className="flex rounded-xl border border-white/[0.07] bg-white/[0.02] p-0.5" role="tablist" aria-label="Chart range">
            {CHART_RANGES.map((r) => (
              <button key={r} type="button" role="tab" aria-selected={range === r} onClick={() => { setRange(r); setHover(null); }}
                className={clsx("rounded-lg px-2.5 py-1 text-[11.5px] font-semibold transition", range === r ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>{r}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="relative mt-4 min-h-[220px] flex-1 sm:min-h-[300px] lg:max-h-[440px] lg:min-h-[340px]">
        {g && data ? (
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={clsx("absolute inset-0 h-full w-full touch-none transition-opacity", stale && "opacity-40")}
            onPointerMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); const i = Math.round(((e.clientX - b.left) / b.width) * (data.c.length - 1)); setHover(Math.max(0, Math.min(data.c.length - 1, i))); }}
            onPointerLeave={() => setHover(null)}>
            <defs>
              <linearGradient id={`sg-${stock.ticker}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.34" />
                <stop offset="55%" stopColor={color} stopOpacity="0.08" />
                <stop offset="100%" stopColor={color} stopOpacity="0" />
              </linearGradient>
            </defs>
            {[0.25, 0.5, 0.75].map((f) => <line key={f} x1="0" x2={W} y1={PAD_T + f * (H - PAD_T - PAD_B)} y2={PAD_T + f * (H - PAD_T - PAD_B)} stroke="white" strokeOpacity="0.05" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />)}
            <path d={g.area} fill={`url(#sg-${stock.ticker})`} />
            {/* the previous close (1D): where "today" started */}
            {range === "1D" && data.prevClose !== null && data.prevClose >= g.lo && data.prevClose <= g.hi &&
              <line x1="0" x2={W} y1={g.y(data.prevClose)} y2={g.y(data.prevClose)} stroke="white" strokeOpacity="0.22" strokeDasharray="2 5" vectorEffect="non-scaling-stroke" />}
            <path d={g.line} fill="none" stroke={color} strokeWidth="2.2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" style={{ filter: `drop-shadow(0 0 6px ${color}88)` }} />
            {hover !== null && <>
              <line x1={g.x(hover)} x2={g.x(hover)} y1="0" y2={H} stroke="white" strokeOpacity="0.25" vectorEffect="non-scaling-stroke" />
              <circle cx={g.x(hover)} cy={g.y(data.c[hover])} r="3.5" fill={color} vectorEffect="non-scaling-stroke" />
            </>}
          </svg>
        ) : (
          <div className="absolute inset-0 grid place-items-center rounded-2xl border border-dashed border-white/[0.07] text-[12px] text-mut">
            {h.error ? "Price history is unavailable right now." : <span className="h-full min-h-[200px] w-full animate-pulse rounded-2xl bg-white/[0.03]" aria-label="Loading the chart" />}
          </div>
        )}
        {/* the live point: a soft pulse at the last price */}
        {g && data && !stale && hover === null && (
          <span aria-hidden className="pointer-events-none absolute right-0 flex h-2.5 w-2.5 -translate-y-1/2 translate-x-1/2" style={{ top: `${(g.y(data.c[data.c.length - 1]) / H) * 100}%` }}>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60" style={{ background: color }} />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full" style={{ background: color }} />
          </span>
        )}
        {g && <>
          <span className="num pointer-events-none absolute right-1 top-0 rounded bg-black/40 px-1 text-[10.5px] text-mut">{fmtUsd(g.hi)}</span>
          <span className="num pointer-events-none absolute bottom-0 right-1 rounded bg-black/40 px-1 text-[10.5px] text-mut">{fmtUsd(g.lo)}</span>
        </>}
      </div>
      {data && (
        <div className="mt-2 flex justify-between text-[10.5px] text-mut">
          <span>{stamp(data.t[0], range)}</span><span>{stamp(data.t[Math.floor(data.t.length / 2)], range)}</span><span>{stamp(data.t[data.t.length - 1], range)}</span>
        </div>
      )}
      {g && data && (
        <dl className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-4" data-testid="sn-stocks-b-chart-stats">
          {[
            { k: range === "1D" ? "Open" : "Start", v: fmtUsd(data.c[0]) },
            { k: "High", v: fmtUsd(g.hi) },
            { k: "Low", v: fmtUsd(g.lo) },
            { k: range === "1D" ? "Prev close" : "Now", v: fmtUsd(range === "1D" ? data.prevClose : price) },
          ].map((x) => (
            <div key={x.k} className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
              <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-mut">{x.k}</dt>
              <dd className="num mt-0.5 text-[13px] font-semibold">{x.v}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
