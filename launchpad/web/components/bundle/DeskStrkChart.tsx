"use client";
// The bundle desk's STRK/USD side chart (owner 2026-12-12: "include starknet chart as well ... smaller side", then
// "needs to include starknet chart there .. from trading view"). Two views, a toggle remembered on this browser
// (lib/client/deskLayout.ts):
//  - TradingView: TradingView's own embeddable chart of BINANCE:STRKUSDT as an IFRAME ONLY (no third-party script on
//    this page): sandboxed, no referrer, lazy. The STARKPad pages' CSP lists only its frame host (next.config.js
//    frame-src https://s.tradingview.com); no script-src is added. If it hasn't loaded in 8 s, the Simple view shows.
//  - Simple: our own chart (lightweight-charts, as the desk chart), fed by /api/starknet/strk-chart (Binance STRKUSDT,
//    one cached read per timeframe for every viewer: 15 s for 1m, else a minute; the last good read when Binance is slow).
// Timeframes 1m to 1d on both views (owner 2026-12-12: "1m time frame up to 1d"). The price and 24 h change in the
// header are always ours (the same cached read). STRK price alerts (zones, levels, % moves) sit below the chart
// (components/bundle/StrkAlerts.tsx); their levels and zones are drawn on the Simple chart, and a click on it fills a price.
import { useEffect, useRef, useState } from "react";
import { ColorType, createChart, type IChartApi, type ISeriesApi } from "lightweight-charts";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtPct, fmtUsd } from "@/lib/format";
import { useDeskLayout } from "@/lib/client/deskLayout";
import { STRK_POLL_MS, STRK_TF_LIST, STRK_TV_INTERVAL, type StrkChart, type StrkTf } from "@/lib/strkKlines";
import { StrkAlertsPanel } from "@/components/bundle/StrkAlerts";
import { setPendingLevel, useStrkAlerts } from "@/lib/client/strkAlerts";

/** The bell: the alert form below gets the price now and its price field takes the focus. */
function alertAt(p: number | null) {
  if (!p) return;
  setPendingLevel(p);
  setTimeout(() => { const el = document.getElementById("strk-alert-price"); el?.scrollIntoView({ block: "nearest" }); (el as HTMLInputElement | null)?.focus(); }, 0);
}
import { zoneOf } from "@/lib/starknet/strkAlerts";

/** TradingView's embeddable chart (widgetembed), dark, STARKPad navy, at the picked timeframe, no drawing toolbar, no
 *  save image / publish. */
export const tvStrkSrc = (interval: string) => "https://s.tradingview.com/widgetembed/?" + new URLSearchParams({
  symbol: "BINANCE:STRKUSDT", interval, theme: "dark", style: "1", locale: "en", timezone: "Etc/UTC",
  toolbarbg: "070727", hidetoptoolbar: "0", hidesidetoolbar: "1", hidelegend: "0", withdateranges: "0",
  saveimage: "0", hideideas: "1", enablepublishing: "0", allow_symbol_change: "0", details: "0", hotlist: "0", calendar: "0",
}).toString();
export const TV_STRK_SRC = tvStrkSrc("60");
const TV_TIMEOUT_MS = 8_000;

export function DeskStrkChart({ height = 300 }: { height?: number }) {
  const [layout, setLayout] = useDeskLayout();
  const [tvFailed, setTvFailed] = useState(false);
  const [tvLoaded, setTvLoaded] = useState(false);
  const wantTv = layout.strk === "tv";
  const showTv = wantTv && !tvFailed;
  const [tf, setTf] = useState<StrkTf>("1h");
  // live: every 5 s on 1m / 5m, 15 s otherwise, from the shared cached route (owner 2026-12-12: "needs to be live")
  const q = usePoll<StrkChart>(withBase(`/api/starknet/strk-chart?tf=${tf}`), { every: STRK_POLL_MS[tf] });
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNowMs(Date.now()), 1000); return () => clearInterval(t); }, []);
  const age = q.data ? Math.max(0, Math.round((nowMs - q.data.at) / 1000)) : null;
  const live = !!q.data && !q.data.stale && age !== null && age <= STRK_POLL_MS[tf] / 1000 * 3 + 5;
  const fitted = useRef<string>("");
  const data = q.data?.tf === tf ? q.data : null;
  const [alerts] = useStrkAlerts();
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  // the iframe gets TV_TIMEOUT_MS to load once it is on screen (it is lazy: off screen it doesn't start); past it the
  // Simple view shows (the choice itself stays TradingView)
  const tvBox = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = tvBox.current;
    if (!showTv || !el || seen) return;
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setSeen(true); }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [showTv, seen]);
  useEffect(() => {
    if (!showTv || tvLoaded || !seen) return;
    const t = setTimeout(() => setTvFailed(true), TV_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [showTv, tvLoaded, seen]);
  useEffect(() => {
    if (showTv || !box.current) return;
    const c = createChart(box.current, {
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "rgba(255,255,255,0.5)", fontSize: 10 },
      grid: { vertLines: { visible: false }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      handleScroll: false, handleScale: false, autoSize: true, height: 170,
    });
    chart.current = c;
    const sr = c.addCandlestickSeries({ upColor: "#3fb68b", downColor: "#ec796b", wickUpColor: "#3fb68b", wickDownColor: "#ec796b", borderVisible: false, priceFormat: { type: "price", precision: 4, minMove: 0.0001 } });
    series.current = sr;
    // a click fills the STRK alert form's price
    c.subscribeClick((p) => { if (!p.point) return; const v = sr.coordinateToPrice(p.point.y); if (typeof v === "number" && v > 0) setPendingLevel(v); });
    return () => { c.remove(); chart.current = null; series.current = null; };
  }, [showTv]);
  useEffect(() => {
    if (showTv || !data || !series.current) return;
    series.current.setData(data.bars.map((b) => ({ ...b, time: b.time as never })));
    // fit once per timeframe; after that the last candle moves in place (the user's zoom stays)
    if (fitted.current !== data.tf) { fitted.current = data.tf; chart.current?.timeScale().fitContent(); }
  }, [data, showTv]);
  // the alerts' levels (a line) and zones (a dashed line at each edge), redrawn when they change
  useEffect(() => {
    const sr = series.current;
    if (showTv || !sr) return;
    const lines = alerts.filter((a) => a.on && !a.done).flatMap((a) => {
      const z = a.kind === "enter" || a.kind === "exit" ? zoneOf(a) : null;
      if (z) return [z[0], z[1]].map((price, i) => sr.createPriceLine({ price, color: "rgba(236,121,107,0.75)", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: i ? "zone high" : "zone low" }));
      if ((a.kind === "crossUp" || a.kind === "crossDown") && a.lo) return [sr.createPriceLine({ price: a.lo, color: "#EC796B", lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: a.kind === "crossUp" ? "up" : "down" })];
      return [];
    });
    return () => { for (const l of lines) { try { sr.removePriceLine(l); } catch { /* chart gone */ } } };
  }, [alerts, showTv, data]);
  const ch = q.data?.change24hPct ?? null;
  const chartH = Math.max(140, height - 56);
  const seg = (on: boolean) => `inline-flex min-h-11 items-center rounded-md px-2 font-semibold sm:min-h-7 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${on ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`;
  return (
    <div className="space-y-2 text-xs" data-desk-strk-chart>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-display text-sm font-bold">STRK / USD</span>
          <span className={`ml-2 inline-flex items-center gap-1 text-[10px] ${live ? "text-up" : "text-mut"}`} title={q.data ? `Last update ${age ?? "-"} s ago` : "Waiting for the first price"} data-strk-live>
            <span className={`inline-block h-1.5 w-1.5 rounded-full ${live ? "animate-pulse bg-up" : q.data?.stale ? "bg-warn" : "bg-white/30"}`} />{live ? "Live" : q.data?.stale ? "Stale" : "Waiting"}{age !== null ? ` · ${age}s ago` : ""}
          </span>
          <span className="num ml-2">{q.data?.price ? fmtUsd(q.data.price) : "-"}</span>
          <span className={`num ml-1 ${ch === null ? "text-mut" : ch >= 0 ? "text-up" : "text-down"}`} title="24 h change">{ch === null ? "-" : `${fmtPct(ch, { sign: true })} 24h`}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-0.5 rounded-lg border border-white/[0.07] p-0.5" role="radiogroup" aria-label="STRK chart view" data-desk-strk-view>
            <button type="button" role="radio" aria-checked={wantTv} onClick={() => { setTvFailed(false); setTvLoaded(false); setLayout((l) => ({ ...l, strk: "tv" })); }} className={seg(wantTv)}>TradingView</button>
            <button type="button" role="radio" aria-checked={!wantTv} onClick={() => setLayout((l) => ({ ...l, strk: "simple" }))} className={seg(!wantTv)}>Simple</button>
          </div>
          <button type="button" onClick={() => alertAt(q.data?.price ?? null)} disabled={!q.data?.price} title="Add a STRK price alert at the price now (edit it below)"
            className="inline-flex min-h-11 items-center gap-1 rounded-md border border-[#EC796B]/40 px-2 font-semibold text-[#EC796B] hover:bg-[#EC796B]/10 disabled:opacity-40 sm:min-h-7" data-strk-bell>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>
            Alert at price…
          </button>
          <div className="flex flex-wrap gap-0.5" role="radiogroup" aria-label="STRK chart timeframe" data-strk-tf>
            {STRK_TF_LIST.map((k) => (
              <button key={k} type="button" role="radio" aria-checked={tf === k} onClick={() => setTf(k)} className={seg(tf === k)}>{k}</button>
            ))}
          </div>
        </div>
      </div>
      {showTv ? (
        <div ref={tvBox} className="relative overflow-hidden rounded-lg" style={{ height: chartH }}>
          {!tvLoaded && <div className="skeleton absolute inset-0 rounded-lg" aria-hidden />}
          <iframe key={`tv-strk-${tf}`} src={tvStrkSrc(STRK_TV_INTERVAL[tf])} title="STRK / USD chart by TradingView" className="absolute inset-0 h-full w-full border-0"
            sandbox="allow-scripts allow-same-origin allow-popups" referrerPolicy="no-referrer" loading="lazy" allow=""
            onLoad={() => setTvLoaded(true)} data-desk-strk-tv />
        </div>
      ) : (
        <div className="relative" style={{ height: chartH }}>
          <div ref={box} className="absolute inset-0" />
          {!data && (
            <div className="absolute inset-0 grid place-items-center text-center text-mut" data-strk-empty>
              {q.error ? (
                <div className="space-y-2" role="status">
                  <p>STRK price unavailable, retrying</p>
                  <button type="button" onClick={() => void q.refresh()} className="min-h-11 rounded-md border border-white/10 px-3 font-semibold text-fg hover:border-acc/40 sm:min-h-8" data-strk-retry>Retry now</button>
                </div>
              ) : <span aria-live="polite">Loading STRK…</span>}
            </div>
          )}
        </div>
      )}
      <p className="text-[10px] text-mut">
        {showTv ? "TradingView, BINANCE:STRKUSDT" : `Binance STRKUSDT, ${tf} candles`}
        {wantTv && tvFailed ? " · TradingView didn't load in 8 s, showing the simple chart" : ""}
        {q.data?.stale ? ` · stale: the last good price, from ${q.data.ageSec ?? "-"} s ago, refreshing` : ""}
      </p>
      <StrkAlertsPanel price={q.data?.price ?? null} />
    </div>
  );
}
