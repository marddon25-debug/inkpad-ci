"use client";
// The token chart's first paint WITHOUT its JS (owner 2026-11-11 via the speed session: price at ~1 s on a throttled
// phone, the canvas at 5.6-8.5 s behind TokenChart -> PriceChart -> lightweight-charts). The page's server seed already
// holds the opening timeframe's candles (/api/token/<a>/candles, lib/client/chartData.ts usePadCandles); this draws them
// as a plain SVG in the live chart's exact box, colours and framing, rendered in the server HTML. TokenChart's and
// PriceChart's next/dynamic `loading` show it until the canvas mounts, so the swap is a repaint, not a jump.
//
// Deliberately light: no chart library, no PriceChart import (that would pull lightweight-charts into the page chunk).
// The framing rules live in lib/chartBoot.ts (pinned to PriceChart by scripts/chart-boot.test.mjs).
import { createContext, useContext, type ReactNode } from "react";
import { withBase } from "@/lib/basePath";
import { usePollSeed } from "@/lib/client/poll";
import { BOOT, BOOT_DOWN, BOOT_TF_SEC as PAD_TF_SEC, BOOT_UP, bootCandles, bootFrame, bootLabel, bootTicks, type BootAnswer as PadCandleAnswer, type BootTf as OhlcvTf } from "@/lib/chartBoot";

export interface BootView {
  chain: string;
  token: string;
  /** chart unit per quote unit (the same k the live chart applies) */
  k: number;
  /** the chart opens in USD (else the quote asset) */
  usd: boolean;
  /** whole-token supply when the chart opens in market cap (PriceChart's default on a USD chart) */
  supply?: number;
  /** the live chart shows its USD / quote toggle (a USD chart with a quote asset): its toolbar wraps one row deeper on a phone */
  quote?: boolean;
}

const Ctx = createContext<BootView | null>(null);
export function ChartBootProvider({ value, children }: { value: BootView; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** next/dynamic `loading` for TokenChart / PriceChart: the seeded candles as an SVG, else the box's empty frame. */
export function ChartBootPlaceholder() {
  const v = useContext(Ctx);
  const url = (tf: OhlcvTf) => (v ? withBase(`/api/token/${encodeURIComponent(v.token)}/candles?chain=${encodeURIComponent(v.chain)}&tf=${PAD_TF_SEC[tf]}&limit=1500`) : null);
  const seed1h = usePollSeed<PadCandleAnswer>(url("1h"));
  const init = seed1h?.initial && seed1h.initial in PAD_TF_SEC ? (seed1h.initial as OhlcvTf) : null;
  const seedInit = usePollSeed<PadCandleAnswer>(init && init !== "1h" ? url(init) : null);
  const boot = v && v.k > 0 ? bootCandles(seed1h, seedInit) : null;
  const mult = v ? v.k * (v.usd && v.supply ? v.supply : 1) : 1;
  // the seed's own clock (asOf), not Date.now(): the server and the first client render draw the same SVG
  const now = Math.max(seed1h?.asOf ?? 0, seedInit?.asOf ?? 0);
  const f = boot && now > 0 ? bootFrame(boot.candles, PAD_TF_SEC[boot.tf], mult, now) : null;
  const tk = f ? bootTicks(f.lo, f.hi) : [];
  const yPct = (p: number) => (f ? 100 * (BOOT.top + (1 - BOOT.top - BOOT.bottom) * (1 - (p - f.lo) / (f.hi - f.lo || 1))) : 0);
  return (
    <div className="flex h-[400px] flex-col sm:h-[500px]" data-chart-boot={f ? boot!.tf : "empty"} aria-hidden>
      {/* the live toolbar's height (measured on v445): one 31 px row; on a phone the timeframes, then the controls, which
          wrap to a second row of their own when the USD / quote toggle is there (90 px, 130 px with 42 px touch chips) */}
      <div className={`mb-2 flex h-[31px] shrink-0 flex-wrap content-start items-center justify-between gap-x-2 gap-y-1.5 overflow-hidden ${v?.quote ? "max-sm:h-[105px] max-sm:[@media(pointer:coarse)]:h-[130px]" : "max-sm:h-[68px] max-sm:[@media(pointer:coarse)]:h-[90px]"}`}>
        <span className="skeleton h-[31px] w-[236px] rounded-lg [@media(pointer:coarse)]:h-[42px]" />
        <span className={`skeleton h-[31px] rounded-lg [@media(pointer:coarse)]:h-[42px] ${v?.quote ? "w-[379px]" : "w-[200px]"}`} />
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-panel2/40">
        {f ? (
          <div className="absolute inset-0 flex flex-col">
            <div className="relative flex min-h-0 flex-1">
              <svg className="h-full min-w-0 flex-1" viewBox="0 0 1000 1000" preserveAspectRatio="none">
                {tk.map((t) => <line key={t} x1="0" x2="1000" y1={10 * yPct(t)} y2={10 * yPct(t)} stroke="rgba(255,255,255,0.045)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
                {[1, 2, 3, 4].map((i) => <line key={`v${i}`} x1={200 * i} x2={200 * i} y1="0" y2="1000" stroke="rgba(255,255,255,0.035)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
                {f.bars.map((b, i) => {
                  const w = 1000 / f.slots;
                  const x = w * i + w / 2;
                  const yOf = (p: number) => 1000 * (BOOT.top + (1 - BOOT.top - BOOT.bottom) * (1 - (p - f.lo) / (f.hi - f.lo || 1)));
                  const up = b.close >= b.open;
                  const c = up ? BOOT_UP : BOOT_DOWN;
                  const top = yOf(Math.max(b.open, b.close));
                  const body = Math.max(2, yOf(Math.min(b.open, b.close)) - top);
                  const vh = f.vmax > 0 ? (1000 * (1 - BOOT.volTop) * (b.volume || 0)) / f.vmax : 0;
                  return (
                    <g key={b.time}>
                      {vh > 0 && <rect x={x - w * 0.4} y={1000 - vh} width={w * 0.8} height={vh} fill={`${c}44`} />}
                      <line x1={x} x2={x} y1={yOf(b.high)} y2={yOf(b.low)} stroke={c} strokeWidth="1" vectorEffect="non-scaling-stroke" />
                      <rect x={x - w * 0.35} y={top} width={w * 0.7} height={body} fill={c} />
                    </g>
                  );
                })}
              </svg>
              <div className="relative shrink-0 border-l border-line font-mono text-[#828b9e]" style={{ width: BOOT.priceAxis, fontSize: 11 }}>
                {tk.filter((t) => yPct(t) > 2 && yPct(t) < 98).map((t) => (
                  <span key={t} className="absolute left-2 -translate-y-1/2 whitespace-nowrap" style={{ top: `${yPct(t)}%` }}>{bootLabel(t, !!v?.usd)}</span>
                ))}
              </div>
            </div>
            <div className="shrink-0 border-t border-line" style={{ height: BOOT.timeAxis }} />
          </div>
        ) : (
          <div className="skeleton absolute inset-3 rounded-lg" />
        )}
      </div>
    </div>
  );
}
