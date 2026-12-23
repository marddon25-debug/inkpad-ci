"use client";
import { SpSelect } from "@/components/SpSelect";
import { canonical } from "@/lib/devWallets";
import { useEffect, useMemo, useRef, useState } from "react";
import { axisLabel, compactSig, sigFor } from "@/lib/chartFormat";
import { clampOutlierCandles } from "@/lib/chartOutliers";
import {
  ColorType,
  CrosshairMode,
  LastPriceAnimationMode,
  LineStyle,
  LineType,
  PriceScaleMode,
  createChart,
  type AutoscaleInfo,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { fmtCompact, fmtUsdCompact, shortAddr } from "@/lib/format";
import { isBigTrade } from "@/lib/bigTrades";
import { MOUSE_REACH_PX, chartGestures, type LineGuard, type LinePos } from "@/lib/chartLineRules";
import { OrderLineTools, type LineMeta, type OrderLineToolsApi } from "@/components/chart/OrderLineTools";
import type { ChartLineTool } from "@/lib/client/chartLines";
import { INK_CHART, InkOverlay, inkCandles, inkChartFont, inkVolume, type InkMark } from "@/lib/inkpad/chart";
import { alignCandles, appendTail, fillFlat, markerGroups, markerSize, mergeTrades, normalizeTrades, tradesToTicks, type ChartTrade, type MarkerGroup } from "@/lib/chartTrades";

export type { ChartTrade } from "@/lib/chartTrades";

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const UP = "#62e09e"; // Ink's own success green (inkonchain.com --ink-status-success), lighter: it stands on black ink
const DOWN = "#ff9090"; // Ink's own error red (--ink-status-error), lighter for the same reason
// Trade markers: the dev's own buys in amber, the dev's sells in a hotter red than anyone else's.
const DEV_BUY = "#f5b941";
const DEV_SELL = "#ff2d55";
// The viewer's own wallets (a page passes them, e.g. the bundle desk's): a quiet slate marker, never over a DEV / linked one.
const MINE = "#cdbcff";
const MARKS_KEY = "chart:marks";
const TF_KEY = "chart:tf";

// The API returns ONE bar per trade (see getCandles), so every timeframe below is
// aggregated here on the client. A timeframe is only offered once the trade history
// can actually fill it - see `fits()`.
const TFS = [
  { k: "1m", s: 60 },
  { k: "5m", s: 300 },
  { k: "15m", s: 900 },
  { k: "1h", s: 3600 },
  { k: "4h", s: 14400 },
  { k: "1d", s: 86400 },
] as const;
/** The price axis never spans less than this share of the price (see autoscaleInfoProvider). */
const MIN_SPAN = 0.1;
const TF_NAME: Record<string, string> = { "1m": "1-minute", "5m": "5-minute", "15m": "15-minute", "1h": "1-hour", "4h": "4-hour", "1d": "Daily" };
/** The slim (terminal) chart's always-visible timeframes. */
const SLIM_TFS: readonly string[] = ["1m", "5m", "15m", "1h", "1d"];
type Tf = "tick" | (typeof TFS)[number]["k"];
export type ChartTf = (typeof TFS)[number]["k"];

/** Ready-made OHLCV per timeframe from an indexer (the terminal's GeckoTerminal candles). With
 *  it every timeframe is offered, the picked one is requested through `onTf`, and the trade
 *  ticks only fill in while that timeframe's candles are loading. */
export interface ExternalOhlcv {
  data: Partial<Record<ChartTf, Candle[]>>;
  onTf: (tf: ChartTf) => void;
  /** The timeframe shown before the viewer picks one. */
  initial?: ChartTf;
  /** The candles already hold the token's trades (the source folds its own tape: Elysium's foldLive, with block dedupe,
   *  price-pool-only wicks and per-transaction net volume). The trades then draw the markers only: merging them again
   *  set every bucket after the oldest loaded trade to the price pool's GROSS trade volume. */
  folded?: boolean;
  /** Older buckets exist before the first one loaded, per timeframe: `onOlder(tf)` is asked as the view nears the first
   *  bar, and the bars it prepends keep the view where it was. */
  more?: Partial<Record<ChartTf, boolean>>;
  onOlder?: (tf: ChartTf) => void;
  /** Per timeframe: the candles already hold every trade BEFORE this time (unix s; the house /candles route). Only
   *  trades at or after it are merged in, so no trade is counted twice; older trades draw markers only. */
  asOf?: Partial<Record<ChartTf, number>>;
}

/** Roll per-trade bars up into `sec` OHLCV buckets. Input must be time-ascending. */
export function bucket(ticks: Candle[], sec: number): Candle[] {
  const out: Candle[] = [];
  for (const t of ticks) {
    const time = Math.floor(t.time / sec) * sec;
    const cur = out[out.length - 1];
    if (cur && cur.time === time) {
      if (t.high > cur.high) cur.high = t.high;
      if (t.low < cur.low) cur.low = t.low;
      cur.close = t.close;
      cur.volume += t.volume;
    } else {
      out.push({ time, open: t.open, high: t.high, low: t.low, close: t.close, volume: t.volume });
    }
  }
  return out;
}

/** How many bars `sec` would produce - counted without allocating the array. */
function countBars(ticks: Candle[], sec: number): number {
  let n = 0;
  let last = NaN;
  for (const t of ticks) {
    const b = Math.floor(t.time / sec) * sec;
    if (b !== last) {
      n++;
      last = b;
    }
  }
  return n;
}

/** Drop anything the chart can't draw, then force strictly-ascending unique seconds
 *  (lightweight-charts throws on duplicate or out-of-order timestamps). */
function sanitize(cs: Candle[]): Candle[] {
  const ok: Candle[] = [];
  for (const c of cs) {
    if (!Number.isFinite(c.time) || c.time <= 0) continue;
    if (!(c.open > 0) || !(c.high > 0) || !(c.low > 0) || !(c.close > 0)) continue;
    ok.push({ ...c, volume: Number.isFinite(c.volume) ? Math.max(0, c.volume) : 0 });
  }
  for (let i = 1; i < ok.length; i++) {
    if (ok[i].time <= ok[i - 1].time) {
      ok.sort((a, b) => a.time - b.time);
      break;
    }
  }
  return bucket(ok, 1); // merges same-second trades, guarantees a valid series
}

// Canvas can't resolve CSS custom properties, so the mono stack is spelled out here.

// Labels (axis, crosshair, last-price tag, tooltip) never in exponent notation: lib/chartFormat.ts.
export { compactSig };

/** Park the crosshair readout next to the cursor, clamped inside the plot. */
function place(el: HTMLElement, host: HTMLElement, px: number, py: number) {
  const tw = el.offsetWidth;
  const th = el.offsetHeight;
  let x = px + 14;
  if (x + tw > host.clientWidth - 6) x = px - tw - 14;
  x = Math.max(6, Math.min(x, host.clientWidth - tw - 6));
  let y = py - th - 14;
  if (y < 6) y = py + 18;
  y = Math.max(6, Math.min(y, host.clientHeight - th - 6));
  el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

const chipCls = (on: boolean, dim?: boolean) =>
  `chart-chip rounded-md px-1.5 py-1 text-[10px] font-semibold tabular-nums transition sm:px-2 sm:text-[11px] ${
    on ? "bg-acc/15 text-acc" : dim ? "text-mut/40" : "text-mut hover:bg-white/[0.06] hover:text-fg"
  }`;

const Candles = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <path d="M5 2v3M5 11v3M11 3v2M11 10v3" />
    <rect x="3" y="5" width="4" height="6" rx="1" />
    <rect x="9" y="5" width="4" height="5" rx="1" />
  </svg>
);
const AreaIcon = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 11l3.5-4 3 2.5L14 4" />
    <path d="M2 11l3.5-4 3 2.5L14 4v9H2z" fill="currentColor" fillOpacity="0.18" stroke="none" />
  </svg>
);
const MarksIcon = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.4 7.2c1.5 1.8 2.7 3.2 2.7 4.7a2.7 2.7 0 0 1-5.4 0c0-1.5 1.2-2.9 2.7-4.7z" fill={UP} />
    <path d="M11.6 8.8c-1.5-1.8-2.7-3.2-2.7-4.7a2.7 2.7 0 0 1 5.4 0c0 1.5-1.2 2.9-2.7 4.7z" fill={DOWN} />
  </svg>
);
const Fit = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4" />
  </svg>
);

/** `supply` (whole tokens) enables a market-cap view (every bar x supply), the default when
 *  `defaultMode` is "mcap": a memecoin reads in market cap, not in 0.0000x prices. */
/** A live chart (TradingView-style): the newest price (spot, when newer than the last trade), the
 *  current candle opened on the clock, a countdown to its close. `at` is ms epoch. */
export interface LivePrice { price: number; at: number }

/** The token's own trades (lib/chartTrades): folded into indexer candles that lag, the candles when
 *  there is no indexer, and the buy/sell markers. `dev` = canonical dev wallets (lib/devWallets),
 *  `quote` = the quote asset's USD price, which offers a USD / quote toggle on a USD chart. */
export function PriceChart({ slim = false, pulse = 0, candles = [], usd = false, prefer, ohlcv, supply, defaultMode = "price", live, trades, dev, mine, creator, quote, markerLines, marksDefault = true, onLineMove, onLineCancel, lineTools, onLineAdd, height }: { /** The terminal's simpler, taller chart: 1m 5m 15m 1h 1d shown (the rest in a menu), USD / quote and MC / Price in
 * one toggle group, markers / type / log / zoom behind "More". */ slim?: boolean; /** Bumped by the page when a buy lands (lib/tapeFlash.ts): a brief ring at the newest bar. */ pulse?: number; candles?: Candle[]; usd?: boolean; prefer?: "candle" | "area"; ohlcv?: ExternalOhlcv; supply?: number; defaultMode?: "price" | "mcap"; live?: LivePrice; trades?: ChartTrade[]; dev?: ReadonlySet<string> | null; /** The viewer's own wallets (canonical, lib/devWallets): their trades get a subtle marker. Client-side only. */ mine?: ReadonlySet<string> | null; /** The launch creator: tagged DEV; the other dev-set wallets (funded by the creator in the launch tx) are tagged BUNDLE. */ creator?: string | null; quote?: { symbol: string; usd: number } | null; /** Horizontal order-trigger lines, prices in USD (drawn only while the chart's base unit is USD). */ markerLines?: { price: number; color: string; title: string; id?: string; drag?: boolean; cancel?: boolean; /** sl below / tp above the current price, checked before a move is offered for saving */ guard?: LineGuard; /** a drop only OFFERS the move (Save / Cancel on the chart); onLineMove runs on Save */ confirm?: boolean; /** the position it closes: the drag readout's estimated profit or loss */ pos?: LinePos }[]; /** Trade markers before the viewer picks (their pick is remembered and wins). */ marksDefault?: boolean; /** A `drag` line was dragged and dropped at `priceUsd` (USD per token, whatever unit the chart shows). */ onLineMove?: (id: string, priceUsd: number) => void | boolean | Promise<void | boolean>; /** A `cancel` line's × was clicked, or it was dragged off the chart. */ onLineCancel?: (id: string) => void; /** Buttons on the chart that add a line ("+ SL", "+ TP"); a press calls onLineAdd with the key. */ lineTools?: ChartLineTool[]; onLineAdd?: (key: string) => void; /** A fixed height in px (the bundle desk's resizable chart card); unset = the chart's own height. */ height?: number }) {
  // The creator's own trades say DEV; wallets it funded in the launch transaction say BUNDLE (both are insiders).
  const creatorKey = creator ? canonical(creator) : "";
  const isCreator = (a?: string | null) => !!a && !!creatorKey && canonical(a) === creatorKey;
  const isCreatorGroup = (g: { trades: ChartTrade[] }) => g.trades.some((t) => isCreator(t.trader));
  const hostRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const lastLenRef = useRef(0); // bars on the chart (the zoom buttons anchor to the newest one)
  const priceRef = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Area"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const fitKeyRef = useRef("");
  // The visitor has scrolled, zoomed or dragged this chart since it was last framed: until then every change of its
  // bars frames it again (as the first paint did); after, the view is theirs.
  const userMovedRef = useRef(false);
  const ptRef = useRef<{ x: number; y: number } | null>(null);
  const keepRef = useRef<{ at: number; data: Candle[] }>({ at: 0, data: [] });
  // What the series holds right now (the clock's flat candle included), so a poll or a clock tick
  // only update()s the bars that changed: setData redraws the lot and is kept for real changes.
  const shownRef = useRef<{ key: string; bars: Candle[] }>({ key: "", bars: [] });
  const inkRef = useRef<InkOverlay | null>(null); // the drops and the round tags (lib/inkpad/chart.ts)
  const secondsRef = useRef(false);
  const scaleKeyRef = useRef("");
  const pulseRef = useRef<HTMLDivElement>(null); // the landed-buy ring at the newest bar
  const [extra, setExtra] = useState(false); // slim: the rarely used controls
  const showExtra = !slim || extra;
  const syncRef = useRef<() => void>(() => {});
  const marksSeries = useRef<unknown>(null);
  const orderLinesRef = useRef<ReturnType<ISeriesApi<"Candlestick">["createPriceLine"]>[]>([]);
  const lineMetaRef = useRef<LineMeta[]>([]);
  const lineToolsRef = useRef<OrderLineToolsApi>(null);
  // touch-first devices (phones, tablets): the chart leaves the wheel / page scroll alone (lib/chartLineRules.ts)
  const coarseRef = useRef(false);
  const freeChart = (on: boolean) => chartRef.current?.applyOptions(on ? chartGestures(coarseRef.current) : { handleScroll: false, handleScale: false });
  const nowRef = useRef<() => number>(() => 0);
  const onLineMoveRef = useRef(onLineMove);
  onLineMoveRef.current = onLineMove;
  const onLineCancelRef = useRef(onLineCancel);
  onLineCancelRef.current = onLineCancel;
  const multRef = useRef(1);

  // The viewer's last timeframe, kept per browser (a pick the current token can't draw falls back to the automatic one).
  const [tfPick, setTfPickState] = useState<Tf | null>(null);
  // read after mount (the server render has no storage: reading it in the initializer would not match the hydrated HTML)
  useEffect(() => {
    try { const v = localStorage.getItem(TF_KEY); if (v === "tick" || TFS.some((t) => t.k === v)) setTfPickState(v as Tf); } catch { /* private window */ }
  }, []);
  // a click on THIS chart always sticks; the stored pick (from another token) only where it can show this token's trades
  const [tfClicked, setTfClicked] = useState(false);
  useEffect(() => { setTfClicked(false); }, [creator]); // another token (same component reused): the stored rule again
  const setTfPick = (v: Tf) => { setTfPickState(v); setTfClicked(true); try { localStorage.setItem(TF_KEY, v); } catch { /* private window */ } };
  const [modePick, setModePick] = useState<"price" | "mcap" | null>(null);
  const canMcap = !!supply && supply > 0 && usd;
  const mode = canMcap ? modePick ?? defaultMode : "price";
  // USD by default; the quote asset on request (at its current USD price: one factor for the
  // whole chart, so the candles keep their shape).
  const canQuote = usd && !!quote && quote.usd > 0 && !!quote.symbol;
  const [denomPick, setDenomPick] = useState<"usd" | "quote">("usd");
  const denom = canQuote ? denomPick : "usd";
  const dk = denom === "quote" ? 1 / quote!.usd : 1;
  const mult = (mode === "mcap" ? supply! : 1) * dk;
  const scale = (c: Candle[]) => (mult === 1 ? c : c.map((b) => ({ ...b, open: b.open * mult, high: b.high * mult, low: b.low * mult, close: b.close * mult, volume: b.volume * dk })));
  const [marksPick, setMarksPick] = useState<boolean | null>(null);
  useEffect(() => {
    try {
      const v = localStorage.getItem(MARKS_KEY);
      if (v === "0" || v === "1") setMarksPick(v === "1");
    } catch {
      /* storage blocked: the page's default */
    }
  }, []);
  const showMarks = marksPick ?? marksDefault;
  const toggleMarks = () => {
    const next = !showMarks;
    setMarksPick(next);
    try {
      localStorage.setItem(MARKS_KEY, next ? "1" : "0");
    } catch {
      /* not remembered */
    }
  };
  const [typePick, setTypePick] = useState<"candle" | "area" | null>(null);
  // Log price axis (owner 2026-12-06, "like dexscreener"): a token that moved 10x reads as moves, not a cliff.
  const [logScale, setLogScale] = useState(false);
  const logRef = useRef(false);
  useEffect(() => { logRef.current = logScale; chartRef.current?.priceScale("right").applyOptions({ mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal }); }, [logScale]);
  const [tip, setTip] = useState<{ t: number; o: number; h: number; l: number; c: number; v: number; ohlc: boolean; hover: string } | null>(null);
  const tipKey = useRef("");

  // The trades in the chart's unit (market cap / quote asset applied), oldest first.
  const fills = useMemo<ChartTrade[]>(() => {
    if (!trades?.length) return [];
    return normalizeTrades(trades).map((t) => ({ ...t, price: t.price * mult, value: (t.value || 0) * dk }));
  }, [trades, mult, dk]);
  const ticks = useMemo(() => {
    // The caller's per-trade bars, or (none given) the trades themselves at their exact seconds.
    const src = candles.length ? candles : trades?.length ? tradesToTicks(trades) : [];
    const s = scale(sanitize(src));
    if (s.length) {
      keepRef.current = { at: Date.now(), data: s };
      return s;
    }
    // A failed read serves `candles: []`, and trades can't vanish on-chain - so bridge the
    // gap with the last good series instead of blinking the empty state at every RPC
    // hiccup. Bounded, so a token that genuinely has no trades settles within two polls.
    return Date.now() - keepRef.current.at < 15_000 ? keepRef.current.data : [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candles, trades, mult]);
  const extBars = useMemo(() => {
    const out: Partial<Record<ChartTf, Candle[]>> = {};
    for (const t of TFS) {
      const raw = ohlcv?.data[t.k];
      if (raw?.length) out[t.k] = scale(sanitize(raw));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ohlcv?.data, mult]);
  const hasExt = Object.values(extBars).some((a) => a && a.length > 0);
  const hasData = ticks.length > 0 || hasExt;

  // The input's own resolution. The API sends one bar per trade, but a caller is free to
  // hand over bars it already aggregated - in which case offering a finer bucket would
  // just relabel the same data and lie about it.
  // (bars built here from the trades themselves are per-trade: every timeframe is honest)
  const fromTrades = !candles.length && !!trades?.length;
  const nativeStep = useMemo(() => {
    if (fromTrades) return 1;
    let m = Infinity;
    for (let i = 1; i < ticks.length; i++) {
      const g = ticks[i].time - ticks[i - 1].time;
      if (g > 0 && g < m) m = g;
    }
    return Number.isFinite(m) ? m : 1;
  }, [ticks, fromTrades]);
  const showTick = nativeStep < 60; // below a minute the raw series is worth its own view
  const tfList = useMemo(() => (ohlcv ? [...TFS] : TFS.filter((t) => t.s >= nativeStep)), [nativeStep, ohlcv]);

  // Which timeframes the history can honestly fill: at least 3 bars, over a span of at
  // least two buckets. Everything else is shown dimmed so it's clear what unlocks later.
  const { avail, auto } = useMemo(() => {
    if (ohlcv) {
      // An indexer serves every timeframe; the count is what has loaded so far.
      const avail = new Map<Tf, number>(TFS.map((t) => [t.k, extBars[t.k]?.length ?? 0]));
      return { avail, auto: (ohlcv.initial ?? "15m") as Tf };
    }
    const span = ticks.length > 1 ? ticks[ticks.length - 1].time - ticks[0].time : 0;
    const avail = new Map<Tf, number>();
    for (const t of TFS) {
      if (t.s < nativeStep) continue;
      const n = countBars(ticks, t.s);
      if (n >= 3 && span >= t.s * 2) avail.set(t.k, n);
    }
    // The automatic timeframe: the finest one whose CONTINUOUS series (every bucket drawn, fillFlat) spans the whole history
    // in at most ~200 bars. Counting only the buckets that hold a trade picked 1m for a token whose 55 trades are spread over
    // four days - 4,000 mostly flat candles once the gaps are drawn.
    let auto: Tf = "tick";
    for (const t of TFS) {
      if (!avail.has(t.k)) continue;
      auto = t.k;
      if (span / t.s + 1 <= 200) break;
    }
    return { avail, auto };
  }, [ticks, nativeStep, ohlcv, extBars]);

  // A pick only sticks while it stays fillable (the page reuses this component across
  // tokens, so a 4h pick must not survive onto a token with ten minutes of history).
  // Every timeframe the input's resolution allows is offered (a thin history draws few candles, it
  // does not hide the timeframe); `avail` only steers the automatic pick.
  // A STORED pick finer than the automatic one is skipped (owner via ElysPad 2026-11-11: a 5m pick from a busy token opened
  // a 2-trade token on a flat line, its trades 2,000 buckets back); a coarser one still fits the whole history.
  const fits = (k: Tf) => tfClicked || (TFS.find((t) => t.k === k)?.s ?? 0) >= (TFS.find((t) => t.k === auto)?.s ?? 0);
  const tf: Tf = tfPick && (tfPick === "tick" ? showTick : tfList.some((t) => t.k === tfPick)) && fits(tfPick) ? tfPick : auto;
  const tfSec = TFS.find((t) => t.k === tf)?.s ?? 0;
  const extForTf = tf !== "tick" ? extBars[tf] : undefined;
  // An indexer's candles lag the chain: the token's own trades are folded in (each inside its
  // candle, the newest candles from the trades alone). Without an indexer the trades ARE the bars.
  // ...then made continuous: every empty bucket a flat candle at the previous close, run on to the current bucket
  // (lib/chartTrades.ts fillFlat - bounded, so a quiet token's chart keeps its candles in view).
  const bars = useMemo(() => {
    const cut = tf !== "tick" ? ohlcv?.asOf?.[tf] ?? 0 : 0;
    const tail = cut > 0 ? fills.filter((t) => t.time >= cut) : fills;
    const raw = extForTf?.length ? (ohlcv?.folded ? sanitize(alignCandles(extForTf, tfSec)) : sanitize(cut > 0 ? appendTail(extForTf, tail, tfSec) : mergeTrades(extForTf, tail, tfSec))) : tfSec ? bucket(ticks, tfSec) : ticks;
    return tfSec ? fillFlat(raw, tfSec, Math.floor(Date.now() / 1000)) : raw;
  }, [extForTf, fills, ticks, tfSec, tf, ohlcv?.folded, ohlcv?.asOf]);
  const groups = useMemo<MarkerGroup[]>(() => (fills.length ? markerGroups(fills, bars, tfSec, dev) : []), [fills, bars, tfSec, dev]);
  const groupsAt = useMemo(() => {
    const m = new Map<number, MarkerGroup[]>();
    for (const g of groups) m.set(g.time, [...(m.get(g.time) ?? []), g]);
    return m;
  }, [groups]);
  // Ask the source for the timeframe on screen (it fetches lazily, per timeframe).
  const onTf = ohlcv?.onTf;
  useEffect(() => {
    if (onTf && tf !== "tick") onTf(tf);
  }, [onTf, tf]);
  // Candles by default on every token (owner 2026-11-02: "make sure the default on chart is the candles"); the line
  // view is one tap away and holds only for this visit.
  const type = typePick ?? prefer ?? "candle";
  const showVol = useMemo(() => bars.some((b) => b.volume > 0), [bars]);
  const thin = !ohlcv && avail.size === 0 && hasData;
  const digits = useMemo(() => {
    let lo = Infinity;
    let hi = 0;
    for (const b of bars) {
      if (b.low < lo) lo = b.low;
      if (b.high > hi) hi = b.high;
    }
    return sigFor(lo, hi);
  }, [bars]);

  // The formatter is baked into the series at creation, so it can't close over the props
  // directly without forcing a rebuild. Read them through a ref and just repaint.
  const qSym = denom === "quote" ? quote!.symbol : "";
  const view = useRef({ usd, digits, mcap: false, sym: "" });
  view.current = { usd: usd && denom === "usd", digits, mcap: mode === "mcap", sym: qSym };

  // Build the chart ONCE. Recreating it on every 8s poll threw away the user's pan/zoom
  // mid-gesture and churned a canvas + its listeners; data goes through setData below.
  useEffect(() => {
    if (!hasData || !boxRef.current) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const chart = createChart(boxRef.current, {
      // (the library's name stands under the chart as text, with its link: see below)
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: INK_CHART.text, fontFamily: inkChartFont(boxRef.current), fontSize: 11.5, attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: INK_CHART.grid } },
      rightPriceScale: { borderVisible: false, minimumWidth: 66, scaleMargins: { top: 0.08, bottom: 0.26 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 3, minBarSpacing: 1.5, shiftVisibleRangeOnNewBar: false },
      crosshair: {
        mode: CrosshairMode.Normal,
        // (the tags at the ends of these lines are INK's own round ones: lib/inkpad/chart.ts)
        vertLine: { color: INK_CHART.cross, width: 1, style: LineStyle.Dashed, labelVisible: false },
        horzLine: { color: INK_CHART.cross, width: 1, style: LineStyle.Dashed, labelVisible: false },
      },
      // vertTouchDrag off = a vertical finger drag scrolls the PAGE, not the chart; on a phone or tablet the wheel is the
      // page's too (review 2026-12-08 row 14: the chart swallowed every scroll over it and trapped the visitor).
      ...chartGestures((coarseRef.current = window.matchMedia?.("(pointer: coarse)").matches ?? false)),
      kineticScroll: { touch: !reduce, mouse: false },
      height: 300,
      autoSize: true,
    });
    chartRef.current = chart;
    {
      const box = boxRef.current;
      const moved = () => { userMovedRef.current = true; };
      for (const ev of ["wheel", "pointerdown", "touchstart", "keydown"]) box.addEventListener(ev, moved, { passive: true });
    }
    if (logRef.current) chart.priceScale("right").applyOptions({ mode: PriceScaleMode.Logarithmic }); // (a rebuilt chart keeps the log axis)
    // (development builds only: lets the browser checks read the visible range)
    if (process.env.NODE_ENV !== "production") (window as unknown as { __lwc?: IChartApi }).__lwc = chart;

    // Crosshair readout. Content is state (changes at most once per bar crossed), the
    // position is written straight to the node so mousemove never re-renders React.
    chart.subscribeCrosshairMove((p: MouseEventParams) => {
      const el = tipRef.current;
      const host = hostRef.current;
      const s = priceRef.current;
      if (!el || !host) return;
      const d = s ? (p.seriesData.get(s) as CandlestickData | LineData | undefined) : undefined;
      if (!p.point || typeof p.time !== "number" || !d) {
        el.style.opacity = "0";
        ptRef.current = null;
        if (inkRef.current) inkRef.current.cross = null;
        return;
      }
      const ohlc = "close" in d;
      const c = ohlc ? (d as CandlestickData).close : (d as LineData).value;
      const at = ohlc ? c : s!.coordinateToPrice(p.point.y); // (on candles the line sticks to the close, on a line it follows the pointer)
      if (inkRef.current) inkRef.current.cross = at === null ? null : { price: Number(at), time: p.time };
      const o = ohlc ? (d as CandlestickData).open : c;
      const v = volRef.current ? ((p.seriesData.get(volRef.current) as HistogramData | undefined)?.value ?? 0) : 0;
      const hover = typeof p.hoveredObjectId === "string" ? p.hoveredObjectId : "";
      const key = `${p.time}|${c}|${o}|${v}|${hover}`;
      if (key !== tipKey.current) {
        tipKey.current = key;
        setTip({
          t: p.time,
          o,
          h: ohlc ? (d as CandlestickData).high : c,
          l: ohlc ? (d as CandlestickData).low : c,
          c,
          v,
          ohlc,
          hover,
        });
      }
      ptRef.current = { x: p.point.x, y: p.point.y };
      el.style.opacity = "1";
      place(el, host, p.point.x, p.point.y);
    });

    fitKeyRef.current = "";
    shownRef.current = { key: "", bars: [] };
    return () => {
      chart.remove();
      chartRef.current = null;
      priceRef.current = null;
      volRef.current = null;
    };
  }, [hasData]);

  // Paging back (ohlcv.more / onOlder): the view within 20 bars of the first one asks for the page before it.
  const olderRef = useRef<() => void>(() => {});
  // (not while the chart frames new data itself: a timeframe switch's setData reports the view at bar 0 for a moment,
  // which asked for an older page nobody scrolled to)
  const olderQuiet = useRef(0);
  olderRef.current = () => { if (tf !== "tick" && ohlcv?.onOlder && ohlcv.more?.[tf]) ohlcv.onOlder(tf); };
  useEffect(() => {
    const ts = chartRef.current?.timeScale();
    if (!ts) return;
    const near = (r: { from: number; to: number } | null) => { if (r && r.from < 20 && Date.now() > olderQuiet.current) olderRef.current(); };
    ts.subscribeVisibleLogicalRangeChange(near);
    return () => { try { ts.unsubscribeVisibleLogicalRangeChange(near); } catch { /* chart gone */ } };
  }, [hasData]);

  // Series live/die with the chart type and with whether there is any volume to draw.
  // MIN AXIS SPAN (owner 2026-11-02: a buy then a sell looked like a pump and a dump): autoscale fitted the axis to the
  // data alone, so a 0.2% round trip on a quiet launch filled the whole chart. The axis now spans at least
  // MIN_SPAN of the price around the data; a real move bigger than that still fills it.
  // Declared before the data effect so the series always exists when setData runs.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const fmt = { type: "custom" as const, formatter: (p: number) => axisLabel(p, view.current), minMove: 1e-15 };
    const autoscaleInfoProvider = (base: () => AutoscaleInfo | null): AutoscaleInfo | null => {
      const a = base();
      if (!a?.priceRange) return a;
      const { minValue, maxValue } = a.priceRange;
      const mid = (minValue + maxValue) / 2;
      const half = Math.max((maxValue - minValue) / 2, (Math.abs(mid) * MIN_SPAN) / 2);
      return { ...a, priceRange: { minValue: Math.max(0, mid - half), maxValue: mid + half } };
    };
    const price =
      type === "candle"
        ? (chart.addCustomSeries(inkCandles(), {
            priceFormat: fmt,
            lastValueVisible: false,
            priceLineStyle: LineStyle.Dashed,
            priceLineWidth: 1,
            priceLineColor: INK_CHART.nowLine,
            autoscaleInfoProvider,
          }) as unknown as ISeriesApi<"Candlestick">) // (the same bars go in and come out; only the drawing is INK's)
        : chart.addAreaSeries({
            lineWidth: 3,
            lineColor: INK_CHART.line,
            topColor: "rgba(139,92,255,0.50)",
            bottomColor: "rgba(113,50,245,0)",
            crosshairMarkerBorderColor: "#fff",
            crosshairMarkerBackgroundColor: INK_CHART.tag,
            crosshairMarkerRadius: 6,
            lastValueVisible: false,
            priceLineColor: INK_CHART.nowLine,
            lastPriceAnimation: LastPriceAnimationMode.OnDataUpdate,
            // A pool's price holds until the next trade moves it: steps, not a diagonal that reads as a slow bleed
            // between two trades an hour apart.
            lineType: LineType.WithSteps,
            autoscaleInfoProvider,
            priceFormat: fmt,
            priceLineStyle: LineStyle.Dashed,
            priceLineWidth: 1,
            crosshairMarkerBorderWidth: 2,
          });
    priceRef.current = price;
    const ink = new InkOverlay({ font: inkChartFont(boxRef.current), price: (p) => axisLabel(p, view.current), seconds: () => secondsRef.current });
    price.attachPrimitive(ink);
    inkRef.current = ink;
    chart.applyOptions({ crosshair: { mode: type === "candle" ? CrosshairMode.Magnet : CrosshairMode.Normal } });
    let vol: ISeriesApi<"Histogram"> | null = null;
    if (showVol) {
      vol = chart.addCustomSeries(inkVolume(), { priceFormat: { type: "volume" }, priceScaleId: "", lastValueVisible: false, priceLineVisible: false }) as unknown as ISeriesApi<"Histogram">;
      // pin the histogram to the bottom quarter, under the price
      vol.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    }
    volRef.current = vol;
    shownRef.current = { key: "", bars: [] }; // fresh series - the next sync paints all of it
    return () => {
      priceRef.current = null;
      volRef.current = null;
      inkRef.current = null;
      // React tears effects down in declaration order, so when BOTH re-run the chart is
      // already disposed by the time we get here - removing a series then throws.
      if (chartRef.current !== chart) return;
      chart.removeSeries(price);
      if (vol) chart.removeSeries(vol);
    };
  }, [hasData, type, showVol]);

  // Order-trigger lines (limit / stop / TP / SL / trailing), prices in USD. Drawn only while the
  // chart's base unit is USD (usd===true), scaled by the SAME `mult` the candles use so they line up
  // in price, market-cap and quote-asset views alike. Redrawn when the lines or the scale change,
  // and reapplied when the series is recreated.
  useEffect(() => {
    const series = priceRef.current;
    for (const l of orderLinesRef.current) { try { series?.removePriceLine(l); } catch { /* series gone */ } }
    orderLinesRef.current = [];
    lineMetaRef.current = [];
    multRef.current = mult;
    if (!series || !usd || !markerLines?.length) return;
    for (const m of markerLines) {
      if (!(m.price > 0)) continue;
      try {
        const line = series.createPriceLine({ price: m.price * mult, color: m.color, lineWidth: m.drag ? 2 : 1, lineStyle: m.drag ? LineStyle.Solid : LineStyle.Dashed, axisLabelVisible: true, title: m.drag ? `${m.title} ⇕` : m.title });
        orderLinesRef.current.push(line);
        if ((m.drag || m.cancel) && m.id) lineMetaRef.current.push({ id: m.id, title: m.title, line, drag: !!m.drag, cancel: !!m.cancel && !!onLineCancelRef.current, confirm: !!m.confirm, guard: m.guard, pos: m.pos, color: m.color });
      } catch { /* a line out of range just doesn't draw */ }
    }
    return () => { for (const l of orderLinesRef.current) { try { series.removePriceLine(l); } catch { /* series gone */ } } orderLinesRef.current = []; lineMetaRef.current = []; };
  }, [markerLines, mult, usd, hasData, type, showVol]);

  // Dragging an order line (pump.fun / TradingView style): press within 7 px of a draggable line, move, release.
  // The chart's own pan/zoom is switched off for the drag (its mousedown comes after this pointerdown) and back on
  // after; the drop price goes back to the form that owns the line, in USD per token.
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !hasData) return;
    let drag: { id: string; line: LineMeta["line"]; pid: number; cancel: boolean; from: number } | null = null;
    const yOf = (e: PointerEvent) => e.clientY - el.getBoundingClientRect().top;
    const near = (y: number) => {
      const s = priceRef.current;
      let best: (typeof lineMetaRef.current)[number] | null = null, bd = MOUSE_REACH_PX;
      for (const m of s ? lineMetaRef.current : []) {
        if (!m.drag) continue;
        const c = s!.priceToCoordinate(m.line.options().price);
        if (c == null) continue;
        const d = Math.abs(c - y);
        if (d < bd) { bd = d; best = m; }
      }
      return best;
    };
    const free = freeChart;
    const down = (e: PointerEvent) => {
      // A finger or a pen moves a line by its handle (components/chart/OrderLineTools.tsx: 44 px, touch-action none).
      // A touch on the plot itself stays the page's scroll and the chart's pan, and can never move an order by accident.
      if (e.button !== 0 || e.pointerType !== "mouse") return;
      const m = near(yOf(e));
      if (!m) return;
      drag = { id: m.id, line: m.line, pid: e.pointerId, cancel: m.cancel, from: Number(m.line.options().price) };
      free(false);
      try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
      e.preventDefault();
      e.stopPropagation();
    };
    const move = (e: PointerEvent) => {
      const y = yOf(e);
      if (!drag) { el.style.cursor = near(y) ? "ns-resize" : ""; return; }
      e.preventDefault();
      e.stopPropagation();
      const p = priceRef.current?.coordinateToPrice(y);
      if (p != null && Number(p) > 0) { drag.line.applyOptions({ price: Number(p) }); lineToolsRef.current?.readout(drag.id, Number(p)); }
    };
    const up = (e: PointerEvent) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      try { el.releasePointerCapture(d.pid); } catch { /* released */ }
      free(true);
      el.style.cursor = "";
      lineToolsRef.current?.endReadout();
      // the browser took the gesture back: nothing moved
      if (e.type === "pointercancel") { d.line.applyOptions({ price: d.from }); return; }
      // dropped off the chart (above / below it, or out the side): a cancellable line cancels, anything else snaps back
      const r = el.getBoundingClientRect();
      if (e.type === "pointerup" && (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right)) {
        d.line.applyOptions({ price: d.from });
        // (a line that confirms asks "Remove?" first: nothing is cancelled by the drag alone)
        if (d.cancel && lineToolsRef.current?.offerRemove(d.id)) return;
        if (d.cancel) onLineCancelRef.current?.(d.id);
        return;
      }
      const p = Number(d.line.options().price);
      // a line that confirms: the drop only offers the price (Save / Cancel on the chart); nothing is stored yet
      if (p > 0 && lineToolsRef.current?.offer(d.id, p, d.from)) return;
      if (p > 0 && multRef.current > 0) onLineMoveRef.current?.(d.id, p / multRef.current);
    };
    el.addEventListener("pointerdown", down, true);
    el.addEventListener("pointermove", move, true);
    el.addEventListener("pointerup", up, true);
    el.addEventListener("pointercancel", up, true);
    return () => {
      el.removeEventListener("pointerdown", down, true);
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", up, true);
      el.removeEventListener("pointercancel", up, true);
    };
  }, [hasData]);

  // Data-only update: no teardown, so pan/zoom and the crosshair survive every poll. Live like
  // TradingView: the current candle moves in place (series.update), a new one opens when the clock
  // crosses the timeframe (flat at the last price until something trades), and a view on the
  // newest bars follows them (shiftVisibleRangeOnNewBar) while one scrolled back stays put.
  const liveRef = useRef(live);
  liveRef.current = live;
  const lastTradeSec = ticks.length ? ticks[ticks.length - 1].time : 0;
  useEffect(() => {
    const sync = () => {
      const price = priceRef.current;
      if (!price || !bars.length) return;
      const now = Date.now() / 1000;
      let list = clampOutlierCandles(bars);
      if (tfSec && liveRef.current) {
        list = list.slice();
        const last = list[list.length - 1];
        // The newest price: the server's spot when it is newer than the last trade (and sane:
        // within 20% of the last close, so another pricing source never draws a fake wick).
        const lv = liveRef.current;
        const spot = lv.price > 0 && lv.at / 1000 > lastTradeSec && Math.abs((lv.price * mult) / last.close - 1) < 0.2 ? lv.price * mult : 0;
        const cur = Math.floor(now / tfSec) * tfSec;
        if (last.time < cur) list.push({ time: cur, open: last.close, high: last.close, low: last.close, close: last.close, volume: 0 });
        if (spot) {
          const c = list[list.length - 1];
          list[list.length - 1] = { ...c, close: spot, high: Math.max(c.high, spot), low: Math.min(c.low, spot) };
        }
      }
      const key = `${mode}|${tf}|${type}|${showVol}|${extForTf?.length ? "ext" : "ticks"}`;
      const sh = shownRef.current;
      // A rolling history window (the newest N bars) drops its oldest bar as a new one opens: keep
      // the ones already on screen, so the series only grows at its end (no setData, no jump).
      if (key === sh.key && sh.bars.length && list.length && sh.bars[0].time < list[0].time && sh.bars.length < 3000) {
        const older = sh.bars.filter((x) => x.time < list[0].time);
        list = [...older, ...list];
      }
      const asPrice = (b: Candle) => (type === "candle" ? { time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close } : { time: b.time as UTCTimestamp, value: b.close });
      const asVol = (b: Candle): HistogramData => ({ time: b.time as UTCTimestamp, value: b.volume, color: b.close >= b.open ? INK_CHART.volUp : INK_CHART.volDown });
      const same = (x: Candle, y: Candle) => x.time === y.time && x.open === y.open && x.high === y.high && x.low === y.low && x.close === y.close && x.volume === y.volume;
      let i = 0;
      if (key === sh.key) while (i < list.length && i < sh.bars.length && same(list[i], sh.bars[i])) i++;
      if (key === sh.key && i === list.length && list.length === sh.bars.length) return; // nothing new
      // (update() only takes the newest bar or a newer one: a changed bar must keep its time)
      const inPlace = key === sh.key && sh.bars.length > 0 && i >= sh.bars.length - 1 && list.length >= sh.bars.length && (i >= sh.bars.length || list[i].time === sh.bars[i].time);
      // On the newest bars: follow them as new ones open (TradingView's auto-scroll). Scrolled back
      // in time: stay exactly there. (The chart's own shift-on-new-bar moved a scrolled-back view too.)
      const ts = chartRef.current?.timeScale();
      const was = key === sh.key ? ts?.getVisibleLogicalRange() ?? null : null;
      const atLatest = !!was && was.to >= sh.bars.length - 1.5;
      const added = key === sh.key ? list.length - sh.bars.length : 0;
      // older bars prepended (a page of history): the same bars stay on screen, their indexes moved by that many
      let front = 0;
      if (key === sh.key && sh.bars.length && list.length && list[0].time < sh.bars[0].time) { const t0 = sh.bars[0].time; while (front < list.length && list[front].time < t0) front++; }
      if (inPlace) {
        // Only the newest bar moved and/or newer ones arrived: update them in place.
        for (let k = i; k < list.length; k++) {
          (price as ISeriesApi<"Candlestick">).update(asPrice(list[k]) as CandlestickData);
          volRef.current?.update(asVol(list[k]));
        }
      } else {
        // A new timeframe/type/mode, or older bars revised (a late trade into a closed candle):
        // the whole series. The view stays where it is unless the geometry changed (below).
        olderQuiet.current = Date.now() + 800;
        (price as ISeriesApi<"Candlestick">).setData(list.map(asPrice) as CandlestickData[]);
        volRef.current?.setData(list.map(asVol));
      }
      const shift = front + (atLatest && added - front > 0 ? added - front : 0);
      // A view that showed the series from its FIRST bar to its newest (a framed short history) is framed again when bars
      // join it, never slid along: sliding kept its width, so a token whose trades were hours old opened on the flat
      // candles run on to now, its real candles off screen to the left (measured on Ink 2026-12-19: 15m view at bars
      // 32-39 of 37, every trade at 0-2). A view scrolled back, or a long history opened on its recent part, is kept.
      // (and any view the visitor has not moved since it was framed, whenever its bars change: measured live, a 15m chart
      // framed on its first few bars was slid to bars 35-42 of 40 when the flat run to now joined it)
      const reframe = (!!was && atLatest && was.from <= 0.5 && list.length > sh.bars.length) || (!!was && !userMovedRef.current && (list.length !== sh.bars.length || !inPlace));
      if (was && ts && !reframe) ts.setVisibleLogicalRange(shift ? { from: was.from + shift, to: was.to + shift } : was);
      shownRef.current = { key, bars: list };
      const lastBar = list[list.length - 1];
      if (inkRef.current) { inkRef.current.now = { price: lastBar.close, left: inkRef.current.now?.left ?? "" }; inkRef.current.redraw(); }
      // (for the latency check: when the newest candle last moved on screen)
      const host = hostRef.current;
      if (host) {
        host.dataset.lastTime = String(lastBar.time);
        host.dataset.lastClose = String(lastBar.close);
        host.dataset.paintedAt = String(Date.now());
      }
      lastLenRef.current = list.length;
      // Frame the data when the geometry changes (new timeframe / type / first paint) but
      // never on a poll - that would yank a chart the user has scrolled back in time.
      // Re-fit when the real candles replace the trade-built fallback, too (else the view stays on
      // the fallback's few hours and the history sits off screen).
      const scaleKey = `${mode}|${mult}|${tf}`;
      if (scaleKey !== scaleKeyRef.current) {
        scaleKeyRef.current = scaleKey;
        chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
      }
      const fitKey = `${tf}|${type}|${extForTf?.length ? "ext" : "ticks"}`;
      if (fitKey !== fitKeyRef.current || reframe) {
        if (fitKey !== fitKeyRef.current) userMovedRef.current = false; // a new timeframe or type is framed afresh
        fitKeyRef.current = fitKey;
        // A long history opens on its recent part (readable candles); Fit shows all of it.
        const ts = chartRef.current?.timeScale();
        // (owner 2026-12-06: the last day on 5m, about a day and a half on 15m, ~120 candles elsewhere;
        // the price axis then fits the candles in view)
        const span = tf === "5m" ? 288 : tf === "15m" ? 144 : 0;
        const frame = () => {
          const t = chartRef.current?.timeScale();
          const n = shownRef.current?.bars.length ?? list.length;
          if (span && n > span + 30) t?.setVisibleLogicalRange({ from: n - span, to: n + 3 });
          else if (n > 150) t?.setVisibleLogicalRange({ from: n - 120, to: n + 3 });
          else t?.fitContent();
        };
        frame();
        // The first paint can come before the chart has its width (it sizes itself after layout): a fit then keeps
        // the last few bars on screen once it widens (measured live: a 15m chart opened on bars 41-48 of 46, its trades
        // at 0-2, while switching timeframes later framed it right). So frame again after layout, unless the visitor
        // has moved it or another timeframe has been framed since.
        const fk = fitKey;
        for (const ms of [0, 250, 1000]) setTimeout(() => { if (fitKeyRef.current === fk && !userMovedRef.current && chartRef.current) frame(); }, ms);
      }
    };
    syncRef.current = sync;
    sync();
  }, [bars, tf, tfSec, type, mode, mult, showVol, extForTf?.length, lastTradeSec, live?.price, live?.at]);

  // Buy / sell markers on the bars that hold them: green under the bar for buys, red over it for
  // sells, sized by USD value; the dev's own trades in amber (buys) and hot red (sells, "DEV SELL").
  const marksKey = useRef("");
  useEffect(() => {
    const price = priceRef.current;
    const host = hostRef.current;
    if (!price) return;
    const list: SeriesMarker<Time>[] = [];
    if (showMarks && groups.length) {
      // (the newest 400 groups: thousands of markers would bury the candles and the frame rate)
      const shown = groups.length > 400 ? groups.slice(-400) : groups;
      const maxV = shown.reduce((m, g) => Math.max(m, g.value), 0);
      // Name a dev/bundle marker once per run, not on every arrow: a burst of insider sells
      // printed "BUNDLE SELL" eight times over itself. Colour and arrow already say which side;
      // the word is only needed where a run starts (six bars of quiet on that side).
      const lastLabel = { buy: -Infinity, sell: -Infinity };
      // A big trade's value is printed only where no other value was printed in the 8 bars before it
      // (owner 2026-12-06: "$650, $1.7K, ..." labels stacked over the candles when zoomed out).
      let lastValue = -Infinity;
      for (const g of shown) {
        const buy = g.side === "buy";
        const named = g.dev && g.time - lastLabel[g.side] > 6 * (tfSec || 60);
        if (named) lastLabel[g.side] = g.time;
        // A single trade of BIG_TRADE_USD or more (known USD only): its value printed on a larger arrow.
        const big = isBigTrade(g.maxUsd);
        const who = named && isCreatorGroup(g) ? `DEV${buy ? "" : " SELL"}` : "";
        const say = big && g.time - lastValue > 8 * (tfSec || 60);
        if (say) lastValue = g.time;
        const text = [who, say ? fmtUsdCompact(g.maxUsd) : ""].filter(Boolean).join(" ");
        list.push({
          time: g.time as UTCTimestamp,
          position: buy ? "belowBar" : "aboveBar",
          shape: buy ? "arrowUp" : "arrowDown",
          color: g.dev ? (buy ? DEV_BUY : DEV_SELL) : mine?.size && g.trades.some((t) => !!t.trader && mine.has(canonical(t.trader))) ? MINE : buy ? UP : DOWN,
          size: big ? Math.max(2, markerSize(g.valueUsd, g.value, maxV)) : markerSize(g.valueUsd, g.value, maxV),
          id: g.id,
          ...(text ? { text } : {}),
        });
      }
    }
    const last = bars[bars.length - 1]; // (the newest bar grows under its drops)
    const key = `${type}|${showVol}|${bars.length}|${last ? `${last.time}:${last.high}:${last.low}` : ""}|${list.length}|${list.map((m) => `${m.id}:${(m.size ?? 0).toFixed(2)}:${m.text ?? ""}:${m.color}`).join(",")}`;
    if (key !== marksKey.current || price !== marksSeries.current) {
      marksKey.current = key;
      marksSeries.current = price;
      // drops of ink for the trades (lib/inkpad/chart.ts): each hangs from its own bar
      const at = new Map(bars.map((b) => [b.time, b] as const));
      inkRef.current?.setMarks(list.flatMap((m): InkMark[] => { const b = at.get(m.time as number); return b ? [{ id: String(m.id), time: m.time, buy: m.position === "belowBar", color: m.color, size: m.size ?? 1, high: b.high, low: b.low, text: m.text }] : []; }));
    }
    if (host) {
      host.dataset.markers = String(list.length);
      // (read by the browser check: what the chart holds, in the chart's unit)
      (host as HTMLDivElement & { __chart?: unknown }).__chart = { tf, interval: tfSec, bars, trades: fills, markers: list, groups: groups.length, denom, mode };
    }
  }, [groups, showMarks, type, showVol, hasData, bars, fills, tf, tfSec, denom, mode, mine]);

  // The clock: once a second while the tab is visible, open the next candle on the boundary and
  // move the countdown to the current candle's close (under the price label, as TradingView does).
  useEffect(() => {
    if (!hasData) return;
    const tick = () => {
      if (document.hidden) return;
      if (tfSec && live) syncRef.current();
      const ink = inkRef.current;
      const sh = shownRef.current.bars;
      if (!ink || !sh.length) return;
      const last = sh[sh.length - 1];
      const left = Math.max(0, Math.ceil(last.time + tfSec - Date.now() / 1000));
      const hh = Math.floor(left / 3600), mm = Math.floor((left % 3600) / 60), ss = left % 60;
      const say = tfSec && live ? `${hh ? `${hh}:` : ""}${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : "";
      if (ink.now?.left === say && ink.now.price === last.close) return;
      ink.now = { price: last.close, left: say };
      ink.redraw();
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [hasData, tfSec, !!live]); // eslint-disable-line react-hooks/exhaustive-deps

  // A buy landed (the page bumps `pulse`): one ring at the newest bar, restarted by toggling its class (CSS tp-ring).
  useEffect(() => {
    const el = pulseRef.current, chart = chartRef.current, price = priceRef.current;
    const sh = shownRef.current.bars;
    if (!pulse || !el || !chart || !price || !sh.length) return;
    const last = sh[sh.length - 1];
    const x = chart.timeScale().timeToCoordinate(last.time as never);
    const y = price.priceToCoordinate(last.close);
    if (x === null || y === null) return;
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
    el.classList.remove("tp-ring");
    void el.offsetWidth; // restart the animation
    el.classList.add("tp-ring");
  }, [pulse]);

  // Seconds only matter in tick view, where trades can land seconds apart; hiding them
  // elsewhere stops the axis printing the same label twice.
  useEffect(() => {
    secondsRef.current = tf === "tick";
    chartRef.current?.applyOptions({ timeScale: { secondsVisible: tf === "tick" } });
  }, [tf]);

  // Denomination or precision changed: only how existing prices are printed, so repaint
  // the axis labels rather than rebuilding the series.
  useEffect(() => {
    priceRef.current?.applyOptions({ priceFormat: { type: "custom", formatter: (p: number) => axisLabel(p, view.current), minMove: 1e-15 } });
  }, [usd, digits, mode, denom]);

  // The readout is measured to be clamped inside the plot, so re-place it once the new
  // content has actually laid out (the very first hover has nothing to measure yet).
  useEffect(() => {
    const el = tipRef.current;
    const host = hostRef.current;
    const pt = ptRef.current;
    if (el && host && pt) place(el, host, pt.x, pt.y);
  }, [tip]);

  const f = (p: number) => axisLabel(p, view.current);
  nowRef.current = () => { const b = shownRef.current.bars; return b.length ? b[b.length - 1].close : 0; };
  const chg = tip && tip.o > 0 ? ((tip.c - tip.o) / tip.o) * 100 : 0;
  // The trades in the hovered bar (the hovered marker's first), newest first.
  const tipTrades = useMemo(() => {
    if (!tip || !showMarks) return [] as { t: ChartTrade; dev: boolean }[];
    const gs = [...(groupsAt.get(tip.t) ?? [])].sort((a, b) => Number(b.id === tip.hover) - Number(a.id === tip.hover));
    const out: { t: ChartTrade; dev: boolean }[] = [];
    for (const g of gs) for (const t of g.trades) out.push({ t, dev: g.dev });
    return out;
  }, [tip, groupsAt, showMarks]);
  const money = (v: number) => (denom === "quote" ? `${fmtCompact(v)} ${qSym}` : usd ? `$${fmtCompact(v)}` : fmtCompact(v));

  return (
    <div className={slim ? "flex h-[460px] flex-col sm:h-[600px]" : "flex h-[400px] flex-col sm:h-[500px]"} style={height ? { height } : undefined}>
      {/* Wraps to a second row on a phone (it ran 110 px off a 375 px screen and widened the page). */}
      <div className="ink-chart-bar mb-2 flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        {hasData && (
          <>
            <div className={`max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-0.5 ${showTick || tfList.length ? "flex" : "hidden"}`}>
              {showTick && !slim && (
                <button onClick={() => setTfPick("tick")} className={chipCls(tf === "tick")} title="One bar per trade" aria-pressed={tf === "tick"}>
                  tick
                </button>
              )}
              {tfList.filter((t) => !slim || SLIM_TFS.includes(t.k)).map((t) => {
                return (
                  <button
                    key={t.k}
                    onClick={() => setTfPick(t.k)}
                    aria-pressed={tf === t.k}
                    className={chipCls(tf === t.k)}
                    title={`${TF_NAME[t.k] ?? t.k} candles`}
                  >
                    {t.k}
                  </button>
                );
              })}
              {slim && (() => {
                const rest = [...(showTick ? ["tick" as Tf] : []), ...tfList.filter((t) => !SLIM_TFS.includes(t.k)).map((t) => t.k as Tf)];
                if (!rest.length) return null;
                const on = rest.includes(tf);
                return (
                  <SpSelect compact label="More timeframes" title="More timeframes" value={on ? tf : ("" as Tf)} onChange={(v) => { if (v) setTfPick(v); }}
                    options={[...(on ? [] : [{ v: "" as Tf, label: "more" }]), ...rest.map((k) => ({ v: k, label: k, hint: TF_NAME[k] }))]} className={on ? "border-acc/50 text-acc" : undefined} />
                );
              })()}
            </div>
            {/* wraps instead of pushing past a phone's edge (it was 409 px wide on a 375 px screen) */}
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
              {thin && (
                <span className="hidden text-[10px] text-mut/70 sm:inline" title="Too few trades to fill a timeframe - showing every trade">
                  thin history
                </span>
              )}
              {showExtra && fills.length > 0 && (
                <button
                  onClick={toggleMarks}
                  className={`${chipCls(showMarks)} border border-white/[0.07] bg-black/20`}
                  aria-pressed={showMarks}
                  aria-label="Trade markers"
                  title={showMarks ? "Hide the buy / sell markers" : "Show every buy / sell on the chart"}
                >
                  <MarksIcon />
                </button>
              )}
              {(canQuote || canMcap) && slim && (
                <div className="flex items-center gap-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-0.5" data-chart-units>
                  {canQuote && (["usd", "quote"] as const).map((dn) => (
                    <button key={dn} onClick={() => setDenomPick(dn)} className={chipCls(denom === dn)} aria-pressed={denom === dn} title={dn === "usd" ? "Prices in US dollars" : `Prices in ${quote!.symbol}`}>{dn === "usd" ? "USD" : quote!.symbol}</button>
                  ))}
                  {canQuote && canMcap && <span aria-hidden className="mx-0.5 h-3 w-px bg-white/10" />}
                  {canMcap && (["mcap", "price"] as const).map((m) => (
                    <button key={m} onClick={() => setModePick(m)} className={chipCls(mode === m)} aria-pressed={mode === m} title={m === "mcap" ? "Market cap" : "Price per token"}>{m === "mcap" ? "MC" : "Price"}</button>
                  ))}
                </div>
              )}
              {canQuote && !slim && (
                <div className="flex items-center gap-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-0.5">
                  {(["usd", "quote"] as const).map((dn) => (
                    <button key={dn} onClick={() => setDenomPick(dn)} className={chipCls(denom === dn)} aria-pressed={denom === dn} title={dn === "usd" ? "Prices in US dollars" : `Prices in ${quote!.symbol} (at its current USD price)`}>
                      {dn === "usd" ? "USD" : quote!.symbol}
                    </button>
                  ))}
                </div>
              )}
              {canMcap && !slim && (
                <div className="flex items-center gap-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-0.5">
                  {(["price", "mcap"] as const).map((m) => (
                    <button key={m} onClick={() => setModePick(m)} className={chipCls(mode === m)} aria-pressed={mode === m} title={m === "mcap" ? "Market cap" : "Price per token"}>
                      {m === "mcap" ? "MC" : "Price"}
                    </button>
                  ))}
                </div>
              )}
              {showExtra && <div className="flex items-center gap-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-0.5">
                <button onClick={() => setTypePick("candle")} className={chipCls(type === "candle")} aria-label="Candles" aria-pressed={type === "candle"} title="Candles">
                  <Candles />
                </button>
                <button onClick={() => setTypePick("area")} className={chipCls(type === "area")} aria-label="Area" aria-pressed={type === "area"} title="Area">
                  <AreaIcon />
                </button>
                <button onClick={() => setLogScale((v) => !v)} className={chipCls(logScale)} aria-label="Log scale" aria-pressed={logScale} title="Logarithmic price axis">
                  <span className="px-0.5 text-[10px] font-semibold">log</span>
                </button>
              </div>}
              {/* Zoom around the middle of what's on screen (scroll / pinch / drag also work; phones pinch). */}
              {showExtra && <div className="hidden items-center gap-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-0.5 sm:flex">
                {([["−", 1.6, "Zoom out"], ["+", 0.6, "Zoom in"]] as const).map(([g, f, t]) => (
                  <button key={g} onClick={() => {
                    const ts = chartRef.current?.timeScale();
                    const r = ts?.getVisibleLogicalRange();
                    if (!ts || !r) return;
                    const w = Math.max(4, (r.to - r.from) * f);
                    // Looking at the latest bars: keep them in view (zoom toward the right edge, like
                    // any trading chart); scrolled back in time: zoom around the middle.
                    const last = (lastLenRef.current ?? 0) - 1;
                    if (r.to >= last - 1) ts.setVisibleLogicalRange({ from: r.to - w, to: r.to });
                    else {
                      const c = (r.from + r.to) / 2;
                      ts.setVisibleLogicalRange({ from: c - w / 2, to: c + w / 2 });
                    }
                  }} className={`${chipCls(false)} w-6 font-bold`} aria-label={t} title={`${t} (or scroll / pinch on the chart)`}>
                    {g}
                  </button>
                ))}
              </div>}
              {slim && (
                <button type="button" onClick={() => setExtra((v) => !v)} aria-expanded={extra} aria-label="More chart tools" title="Markers, candles / area, log, zoom"
                  className={`${chipCls(extra)} border border-white/[0.07] bg-black/20 px-1.5 font-bold tracking-widest`}>···</button>
              )}
              <button onClick={() => chartRef.current?.timeScale().fitContent()} className={`${chipCls(false)} border border-white/[0.07] bg-black/20`} aria-label="Fit chart" title="Fit everything">
                <Fit />
              </button>
            </div>
          </>
        )}
      </div>

      <div ref={hostRef} dir="ltr" data-price-chart="" className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-panel2/40">
        {hasData ? (
          <>
            <div ref={boxRef} className="h-full w-full" />
            <LineCancelLayer chartRef={chartRef} priceRef={priceRef} metaRef={lineMetaRef} onCancel={(id) => onLineCancelRef.current?.(id)} />
            {usd && <OrderLineTools ref={lineToolsRef} chartRef={chartRef} priceRef={priceRef} boxRef={boxRef} metaRef={lineMetaRef} multRef={multRef} nowRef={nowRef} label={f} unit={mode === "mcap" ? "market cap" : denom === "quote" ? `price in ${qSym}` : "price ($)"} free={freeChart}
              onMove={(id, p) => onLineMoveRef.current?.(id, p)} onCancel={(id) => onLineCancelRef.current?.(id)} tools={lineTools} onAdd={onLineAdd} />}
            {/* the chart library's credit, as its licence asks (its own logo is switched off above) */}
            <a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer" className="ink-chart-by" title="Charts by TradingView (Lightweight Charts, TradingView, Inc.)" aria-label="Charts by TradingView">TradingView</a>
            <div ref={pulseRef} aria-hidden data-chart-pulse className="pointer-events-none absolute left-0 top-0 z-[4] h-4 w-4 rounded-full border-2 border-up opacity-0" />
            <div ref={tipRef} className="pointer-events-none absolute left-0 top-0 z-10 opacity-0 will-change-transform">
              {tip && (
                <div className="ink-tip glass rounded-lg px-2.5 py-1.5 text-[11px] leading-tight shadow-xl">
                  <div className="mb-1 flex items-center gap-2 font-mono text-[10px] text-mut">
                    <span>
                      {new Date(tip.t * 1000).toLocaleString("en-US", {
                        month: "short",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                        ...(tf === "tick" ? { second: "2-digit" as const } : {}),
                      })}
                    </span>
                    {tip.ohlc && Math.abs(chg) >= 0.01 && (
                      <span className={`ml-auto font-semibold ${chg >= 0 ? "text-up" : "text-down"}`}>
                        {chg >= 0 ? "+" : ""}
                        {chg.toFixed(2)}%
                      </span>
                    )}
                  </div>
                  {tip.ohlc ? (
                    <div className="grid grid-cols-[auto_1fr_auto_1fr] items-baseline gap-x-1.5 gap-y-0.5 font-mono tabular-nums">
                      <span className="text-mut">O</span>
                      <span>{f(tip.o)}</span>
                      <span className="pl-1.5 text-mut">H</span>
                      <span className="text-up">{f(tip.h)}</span>
                      <span className="text-mut">L</span>
                      <span className="text-down">{f(tip.l)}</span>
                      <span className="pl-1.5 text-mut">C</span>
                      <span className="font-semibold">{f(tip.c)}</span>
                    </div>
                  ) : (
                    <div className="font-mono text-xs font-semibold tabular-nums">{f(tip.c)}</div>
                  )}
                  {tip.v > 0 && <div className="mt-1 border-t border-white/[0.06] pt-1 font-mono text-[10px] text-mut">Vol {money(tip.v)}</div>}
                  {tipTrades.length > 0 && (
                    <ul className="mt-1 space-y-0.5 border-t border-white/[0.06] pt-1 font-mono text-[10px] tabular-nums" aria-label="Trades in this candle">
                      {tipTrades.slice(0, 5).map(({ t, dev: isDevTrade }, i) => (
                        <li key={`${t.txHash ?? ""}:${t.time}:${i}`} className="flex items-center gap-1.5 whitespace-nowrap">
                          <span className={t.side === "buy" ? "text-up" : "text-down"}><i className="ink-tip-drop" data-side={t.side} aria-hidden />{t.side === "buy" ? "Buy" : "Sell"}</span>
                          <span className="font-semibold text-fg">{money(t.value)}</span>
                          {t.tokenAmount ? <span className="text-mut">{fmtCompact(t.tokenAmount)}</span> : null}
                          {t.trader ? <span className="text-mut">{shortAddr(t.trader)}</span> : null}
                          {isDevTrade && (!isCreator(t.trader) ? <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-white/35" title="Linked to the launch: received tokens in the launch transaction (an allocation or airdrop), or was funded by the creator" aria-label="Linked wallet" /> : <span className={`rounded px-1 text-[9px] font-bold ${t.side === "sell" ? "bg-down/20 text-down" : "bg-warn/20 text-warn"}`}>DEV{t.side === "sell" ? " SELL" : ""}</span>)}
                          <span className="ml-auto pl-1 text-mut">{new Date(t.time * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                        </li>
                      ))}
                      {tipTrades.length > 5 && <li className="text-mut">+{tipTrades.length - 5} more</li>}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="grid h-full place-items-center text-sm text-mut">No trades yet</div>
        )}
      </div>
    </div>
  );
}

/** The small × on each cancellable order line (left of the price axis), following pans, zooms and rescales. Its own
 *  component with its own 150 ms position loop, so the chart itself never re-renders for it. */
function LineCancelLayer({ chartRef, priceRef, metaRef, onCancel }: {
  chartRef: React.MutableRefObject<IChartApi | null>;
  priceRef: React.MutableRefObject<ISeriesApi<"Candlestick"> | ISeriesApi<"Area"> | null>;
  metaRef: React.MutableRefObject<{ id: string; title: string; line: ReturnType<ISeriesApi<"Candlestick">["createPriceLine"]>; cancel: boolean }[]>;
  onCancel: (id: string) => void;
}) {
  const [xs, setXs] = useState<{ id: string; title: string; y: number; right: number }[]>([]);
  useEffect(() => {
    const read = () => {
      const s = priceRef.current, c = chartRef.current;
      const next: { id: string; title: string; y: number; right: number }[] = [];
      if (s && c) {
        let axis = 56;
        try { axis = c.priceScale("right").width(); } catch { /* default */ }
        for (const m of metaRef.current) {
          if (!m.cancel) continue;
          const y = s.priceToCoordinate(m.line.options().price);
          if (y != null && y >= 0) next.push({ id: m.id, title: m.title, y: Math.round(y), right: axis + 6 });
        }
      }
      setXs((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    read();
    const t = setInterval(read, 150);
    return () => clearInterval(t);
  }, [chartRef, priceRef, metaRef]);
  return (
    <>
      {xs.map((x) => (
        <button key={x.id} type="button" onClick={() => onCancel(x.id)} aria-label={`Cancel ${x.title}`} title={`Cancel ${x.title} (or drag the line off the chart)`} data-line-cancel={x.id}
          className="absolute z-[6] grid h-4 w-4 place-items-center rounded-full border border-white/30 bg-black/70 text-[10px] leading-none text-white after:absolute after:-inset-1.5 after:content-[''] hover:border-danger hover:bg-danger [@media(pointer:coarse)]:after:-inset-3.5"
          style={{ top: x.y - 8, right: x.right }}>×</button>
      ))}
    </>
  );
}
