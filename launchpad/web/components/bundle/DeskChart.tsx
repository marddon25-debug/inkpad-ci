"use client";
// THE BUNDLE DESK'S CHART (owner 2026-12-12: "include chart in the bundle"). The same live chart the STARKPad terminal
// draws for a Starknet token (app/(site)/terminal/[address]/page.tsx), from the same reads: the terminal route's
// snapshot + its live tail (/api/terminal/<a>?chain=starknet, useLiveTrades), STARKPad's own candles per timeframe
// (/api/starknet/chart), the dev set (useDevSet) and the landed-price stream (useSnLivePrices). Trades reach the chart
// only after their success receipt, as on the terminal. No other data path: nothing here polls the trade index.
// Under it, full width (owner 2026-12-12: "we have plenty of space"), the Holder book (components/bundle/DeskHolders.tsx:
// every holder, from /api/starknet/holder-book) and the Trade history (components/bundle/DeskTrades.tsx: the same live
// trades and the terminal's Load more path). Clicking a holder or a wallet filters the trade history to it.
// Collapsible: open on desktop, collapsed on a phone; while collapsed nothing loads. The desk's own wallets are passed
// in as addresses only (never keys) and stay in this tab: their trades get a subtle marker, seen only by this user.
import { useStrkAlertRunner } from "@/components/bundle/StrkAlerts";
import { resolveMix } from "@/lib/starknet/deskLayout";

// wide = 1280 px and up (the chart card shows the token and STRK side by side when its mix is "auto")
const WIDE_Q = "(min-width: 1280px)";
const wideSub = (f: () => void) => { const mq = window.matchMedia(WIDE_Q); mq.addEventListener("change", f); return () => mq.removeEventListener("change", f); };
function useWide(): boolean { return useSyncExternalStore(wideSub, () => window.matchMedia(WIDE_Q).matches, () => true); }
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { DeskSection, ColumnChooser, InlineError } from "@/components/bundle/DeskSection";
import { updateLayout, useDeskLayout } from "@/lib/client/deskLayout";
import { useAlertRules } from "@/lib/client/deskAlerts";
import { useStrkAlerts } from "@/lib/client/strkAlerts";
import { DeskAlertsPanel, useHolderAlerts, type AlertItem } from "@/components/bundle/DeskAlerts";
import { HOLDER_COLUMNS, HOLDER_COLUMN_NAMES, TRADE_COLUMNS, TRADE_COLUMN_NAMES, toggleClosed, toggleColumn, type SectionId } from "@/lib/starknet/deskLayout";
import dynamic from "next/dynamic";
import { Skeleton } from "@/components/ui";
import type { Candle } from "@/components/PriceChart";
import type { TerminalData, TerminalTrade } from "@/lib/server/terminal";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { useLiveTrades } from "@/lib/client/liveTrades";
import { tapeKey } from "@/lib/bundleDesk";
import { fillsForQuote, mainPoolFills } from "@/lib/starknet/chartMerge";
import { chartFills } from "@/lib/starknet/poolSet";
import { outlierFlags } from "@/lib/chartOutliers";
import { fromTerminalTrades } from "@/lib/chartAdapters";
import { useDevSet } from "@/lib/client/chartData";
import { useSnLivePrices } from "@/lib/client/snLivePrices";
import { liveFigures } from "@/lib/starknet/liveApply";
import { canonical } from "@/lib/devWallets";
import { CORE_TOKENS, STRK } from "@/lib/starknet/constants";
import { GT_OHLCV_TF, type OhlcvTf } from "@/lib/terminalChains";

const PriceChart = dynamic(() => import("@/components/PriceChart").then((m) => m.PriceChart), {
  ssr: false,
  loading: () => <Skeleton className="h-[460px] rounded-xl sm:h-[600px]" />,
});

const NO_TERM: TerminalTrade[] = [];
const tradeKey = (t: { txHash: string; trader: string; side: string; tokenAmount: number }) => `${t.txHash}:${t.trader}:${t.side}:${t.tokenAmount}`;
const sameFelt = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

const DeskHolders = dynamic(() => import("@/components/bundle/DeskHolders").then((m) => m.DeskHolders), {
  ssr: false,
  loading: () => <Skeleton className="h-64 rounded-xl" />,
});
// STRK/USD, small, beside the token chart (owner 2026-12-12: "include starknet chart as well ... smaller side")
const DeskStrkChart = dynamic(() => import("@/components/bundle/DeskStrkChart").then((m) => m.DeskStrkChart), {
  ssr: false,
  loading: () => <Skeleton className="h-[220px] rounded-xl" />,
});
const DeskTrades = dynamic(() => import("@/components/bundle/DeskTrades").then((m) => m.DeskTrades), {
  ssr: false,
  loading: () => <Skeleton className="h-48 rounded-xl" />,
});

type Open = { chart: boolean; holders: boolean; trades: boolean; strk: boolean; alerts: boolean };

/** The market sections: chart, STRK / USD, Holder alerts, Holder book and Trade history, each a section of its own
 *  (lib/starknet/deskLayout.ts: collapsible, resizable, movable to any place, remembered on this browser; on a phone they
 *  start collapsed). The desk places them: `children` gets a function that draws one market section by id (null for a
 *  wallet section) and returns the whole desk grid (components/bundle/DeskGrid.tsx), so the market's reads are shared by
 *  its sections wherever they sit. While the chart, holders and trades are all closed nothing loads (the STRK card reads
 *  only its own cached chart). */
export type MarketRender = (id: SectionId) => ReactNode;
export function DeskChart({ token, symbol, wallets, children }: { token: string; symbol: string; wallets: readonly string[]; children: (market: MarketRender) => ReactNode }) {
  const [l] = useDeskLayout();
  // a Holder alert rule that is on keeps the live trades loaded (alerts run while this tab is open, cards collapsed or not)
  const [rules] = useAlertRules(token);
  const o: Open = { chart: !l.closed.includes("chart"), holders: !l.closed.includes("holders"), trades: !l.closed.includes("trades"), strk: !l.closed.includes("strk"), alerts: rules.some((r) => r.on) };
  if (!o.chart && !o.holders && !o.trades && !o.alerts) {
    return <MarketColumn token={token} symbol={symbol} m={null} mine={NO_MINE} wallet={null} pickWallet={noop}>{children}</MarketColumn>;
  }
  return <DeskMarket key={token} token={token} symbol={symbol} wallets={wallets}>{children}</DeskMarket>;
}
const NO_MINE: ReadonlySet<string> = new Set();
const NO_FEED: AlertItem[] = [];
const noop = () => {};

/** The terminal's Starknet reads for one token, once for both cards. */
function useDeskData(token: string) {
  // an alert on for this token (or a STRK price alert): its feeds keep reading while the tab is hidden (owner 2026-12-13:
  // "alerts sounded even if I'm not in that tab")
  const [alertRules] = useAlertRules(token);
  const [strkAlerts] = useStrkAlerts();
  const bg = alertRules.some((r) => r.on) || strkAlerts.some((a) => a.on && !a.done);
  // the terminal's Starknet snapshot and its live tail (same URL, same cadence, same receipt rule)
  // desk=1: the desk reads a token the owner hid from the public lists too (app/api/terminal route)
  const termUrl = withBase(`/api/terminal/${token}?chain=starknet&desk=1`);
  const [partialPoll, setPartialPoll] = useState(false);
  const q = usePoll<TerminalData>(termUrl, { every: partialPoll ? 1500 : 5000, persist: true, stamp: (x: TerminalData) => x?.at ?? 0, background: bg });
  const d = q.data?.address ? q.data : null;
  const partial = !!d?.partial;
  useEffect(() => setPartialPoll(partial), [partial]);
  const haveD = !!d;
  const liveUrl = useMemo(() => (haveD ? (since: number, fresh: boolean) => `${termUrl}&live=1&since=${since}${fresh ? "&fresh=1" : ""}` : null), [haveD, termUrl]);
  const live = useLiveTrades<TerminalTrade>({ url: liveUrl, base: d?.trades ?? NO_TERM, key: tapeKey, time: (t) => t.time, every: 1_500, background: bg,
    optimisticToken: token, optimisticMap: (o) => ({ time: o.time, side: o.side, priceUsd: o.priceBase, tokenAmount: o.tokenAmount, quoteAmount: o.baseAmount, valueUsd: o.baseAmount, trader: o.trader, txHash: o.txHash }) });
  const allTrades = useMemo(() => {
    const src = live.trades;
    for (let i = 1; i < src.length; i++) if (src[i].time < src[i - 1].time) return [...src].sort((a, b) => a.time - b.time);
    return src;
  }, [live.trades]);

  // the landed price over the polled stats (the chart's live candle and quote, the holders' value now)
  const snLive = useSnLivePrices(d?.address ? [d.address, STRK.address] : null);
  const s = useMemo(() => {
    if (!d?.stats) return null;
    const lf = liveFigures({ priceUsd: d.stats.priceUsd, mcapUsd: d.stats.mcapUsd }, d.trades.length ? d.trades[d.trades.length - 1].time : 0, snLive(d.address));
    if (!lf.live || (lf.priceUsd === d.stats.priceUsd && lf.mcapUsd === d.stats.mcapUsd)) return d.stats;
    const r = d.stats.priceUsd > 0 ? lf.priceUsd / d.stats.priceUsd : 1;
    return { ...d.stats, priceUsd: lf.priceUsd, mcapUsd: lf.mcapUsd, priceNative: d.stats.priceNative * r };
  }, [d, snLive]);
  const quoteSym = d?.pair?.quoteSymbol || d?.starknetLaunch?.quoteSymbol || "";
  // STRK's USD price: the stream's, else the pool's own rate when the pair is quoted in STRK; 0 = unknown
  const strkUsd = snLive(STRK.address)?.p || (quoteSym === "STRK" && s && s.priceNative > 0 && s.priceUsd > 0 ? s.priceUsd / s.priceNative : 0);
  const devs = useDevSet(d?.starknetLaunch ? "starknet" : null, d?.address, [d?.starknetLaunch?.creator]);
  return { q, d, partial, allTrades, snLive, s, quoteSym, strkUsd, devs, supply: d?.info.totalSupply || 0, termUrl };
}
type DeskData = ReturnType<typeof useDeskData>;

function DeskMarket({ token, symbol, wallets, children }: { token: string; symbol: string; wallets: readonly string[]; children: (market: MarketRender) => ReactNode }) {
  const m = useDeskData(token);
  const mineKey = wallets.map((a) => canonical(a)).filter(Boolean).sort().join(",");
  const mine = useMemo<ReadonlySet<string>>(() => new Set(mineKey ? mineKey.split(",") : []), [mineKey]);
  // one wallet the trade history is narrowed to (a holder row or a wallet clicked); null = every wallet
  const [wallet, setWallet] = useState<string | null>(null);
  const pickWallet = useCallback((a: string | null) => { setWallet(a); if (a) updateLayout((x) => toggleClosed(x, "trades", true)); }, []);
  const alerts = useHolderAlerts({ token, trades: m.allTrades, devs: m.devs, mine, priceUsd: m.s?.priceUsd ?? 0, strkUsd: m.strkUsd, quoteSym: m.quoteSym });
  return <MarketColumn token={token} symbol={symbol} m={m} mine={mine} wallet={wallet} pickWallet={pickWallet} alerts={alerts}>{children}</MarketColumn>;
}

function MarketColumn({ token, symbol, m, mine, wallet, pickWallet, alerts, children }: {
  token: string; symbol: string; m: DeskData | null; mine: ReadonlySet<string>; wallet: string | null; pickWallet: (a: string | null) => void;
  alerts?: { feed: AlertItem[]; clear: () => void; bookReady: boolean }; children: (market: MarketRender) => ReactNode;
}) {
  const [rules] = useAlertRules(token);
  // STRK price alerts run while the desk is open (components/bundle/StrkAlerts.tsx), STRK card open or not
  useStrkAlertRunner();
  const [l, set] = useDeskLayout();
  const [holderCount, setHolderCount] = useState<string | null>(null);
  // the token chart card can hold STRK / USD too: Token | STRK / USD | Both (auto: both when wide, tabs when narrow)
  const wide = useWide();
  const mix = resolveMix(l.mix, wide);
  const strkInside = mix !== "token" && !l.closed.includes("chart") && !!m;
  const mixBtn = (v: "token" | "strk" | "both", label: string) => (
    <button key={v} type="button" role="radio" aria-checked={mix === v} onClick={() => set((x) => ({ ...x, mix: v }))}
      className={`inline-flex min-h-11 items-center rounded-md px-2 text-[11px] font-semibold sm:min-h-7 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${mix === v ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>{label}</button>
  );
  const mixPicker = (
    <div className="flex gap-0.5 rounded-lg border border-white/[0.07] p-0.5" role="radiogroup" aria-label="What the chart card shows" data-desk-chart-mix>
      {mixBtn("token", "Token")}{mixBtn("strk", "STRK/USD")}{mixBtn("both", "Both")}
    </div>
  );
  const section: MarketRender = (id) => {
    switch (id) {
      case "chart":
        return (
          <DeskSection key={id} id="chart" title={`$${symbol || "-"} chart`} resizable actions={mixPicker}>
            {(h) => (!m ? null : <FitChart mix={l.mix} viewportWide={wide} h={h}>
              {(fit, height) => fit === "token" ? <ChartBody token={token} m={m} mine={mine} height={height} />
                : fit === "strk" ? <DeskStrkChart height={height} />
                  : (
                    <BothCharts height={height} left={(hh) => <ChartBody token={token} m={m} mine={mine} height={hh} />} right={<DeskStrkChart height={height} />} />
                  )}
            </FitChart>)}
          </DeskSection>
        );
      case "strk":
        return (
          <DeskSection key={id} id="strk" title="STRK / USD" meta="1m to 1d · price alerts" resizable>
            {(h) => (strkInside
              ? <p className="py-3 text-center text-mut" data-desk-strk-inside>STRK / USD is showing inside the ${symbol || "token"} chart card. Pick &quot;Token&quot; there to show it here instead.</p>
              : <DeskStrkChart height={h} />)}
          </DeskSection>
        );
      case "alerts":
        return (
          <DeskSection key={id} id="alerts" title="Holder alerts" count={`${rules.filter((r) => r.on).length} on${alerts?.feed.length ? ` · ${alerts.feed.length} fired` : ""}`} resizable>
            <DeskAlertsPanel token={token} feed={alerts?.feed ?? NO_FEED} clear={alerts?.clear ?? noop} onWallet={pickWallet} bookReady={alerts?.bookReady ?? false} />
          </DeskSection>
        );
      case "holders":
        return (
          <DeskSection key={id} id="holders" title="Holders and investors" count={holderCount} resizable
            actions={<ColumnChooser label="Holder book columns" all={HOLDER_COLUMNS} names={HOLDER_COLUMN_NAMES} hidden={l.hide.holders} onToggle={(c) => set((x) => toggleColumn(x, "holders", c))} />}>
            {m ? <DeskHolders token={token} d={m.d} partial={m.partial} trades={m.allTrades} priceUsd={m.s?.priceUsd ?? 0} strkUsd={m.strkUsd} devs={m.devs} mine={mine} wallet={wallet} onWallet={pickWallet} onCount={setHolderCount} /> : null}
          </DeskSection>
        );
      case "trades":
        return (
          <DeskSection key={id} id="trades" title="Trade history" count={m ? `${m.allTrades.length.toLocaleString("en-US")} loaded` : null} resizable
            actions={<ColumnChooser label="Trade history columns" all={TRADE_COLUMNS} names={TRADE_COLUMN_NAMES} hidden={l.hide.trades} onToggle={(c) => set((x) => toggleColumn(x, "trades", c))} />}>
            {m ? <DeskTrades termUrl={m.termUrl} trades={m.allTrades} supply={m.supply} quoteSym={m.quoteSym} devs={m.devs} creator={m.d?.starknetLaunch?.creator ?? ""} mine={mine} wallet={wallet} onWallet={pickWallet} /> : null}
          </DeskSection>
        );
      default:
        return null;
    }
  };
  return <>{children(section)}</>;
}

/** The chart card's body sized to the CARD, not the window (owner 2026-12-13: "this chart needs to fit that window"):
 *  "Both" (token + STRK side by side) only when the card itself is at least BOTH_MIN_W wide; a narrower card (the desk's
 *  side column, a split screen) shows the token chart alone (STRK stays one tap away in the picker) instead of stacking
 *  two charts and leaving an empty block. The chart takes the card's full height. */
const BOTH_MIN_W = 980;
function FitChart({ mix, viewportWide, h, children }: { mix: Parameters<typeof resolveMix>[0]; viewportWide: boolean; h: number; children: (fit: "token" | "strk" | "both", height: number) => ReactNode }) {
  const [w, setW] = useState<number | null>(null);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((es) => setW(Math.round(es[0]?.contentRect.width ?? 0)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  const cardWide = w === null ? viewportWide : w >= BOTH_MIN_W;
  let fit = resolveMix(mix, cardWide);
  if (fit === "both" && !cardWide) fit = "token"; // an explicit "Both" in a narrow card: never two stacked charts
  return <div ref={setEl} className="min-w-0" data-desk-chart-fit={fit}>{children(fit, h)}</div>;
}

/** "Both": the token chart beside STRK/USD. The STRK column also holds its price alerts, so it runs taller than the
 *  section's height; the token chart grows to that column's height (owner 2026-12-13: "fix the size there": the
 *  token chart sat short with an empty block under it). Measured from the STRK column only, so it never feeds back. */
function BothCharts({ height, left, right }: { height: number; left: (h: number) => ReactNode; right: ReactNode }) {
  const [rh, setRh] = useState(0);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((es) => setRh(Math.round(es[0]?.contentRect.height ?? 0)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  const hh = Math.max(height, Math.min(rh, height * 3));
  return (
    <div className="grid grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] items-start gap-3" data-desk-chart-both>
      <div className="min-w-0" data-desk-chart-left-h={hh}>{left(hh)}</div>
      <div ref={setEl} className="min-w-0 border-l border-white/[0.06] pl-3">{right}</div>
    </div>
  );
}

function ChartBody({ token, m, mine, height }: { token: string; m: DeskData; mine: ReadonlySet<string>; height?: number }) {
  const { q, d, partial, allTrades, snLive, s, supply, devs, quoteSym } = m;

  // ── STARKPad's candles per timeframe (/api/starknet/chart), filed under the timeframe each answer is for ──
  const [tf, setTf] = useState<OhlcvTf>("15m");
  const [cache, setCache] = useState<Partial<Record<OhlcvTf, Candle[]>>>({});
  const ohlcvQ = usePoll<unknown>(withBase(`/api/starknet/chart?token=${token}&tf=${tf}`), { every: 30000 });
  const sn = ohlcvQ.data as { tf?: string; candles?: Candle[]; quote?: string | null; pool?: string | null; pools?: string[] | null } | undefined;
  useEffect(() => {
    const bars = sn?.tf === tf ? sn.candles ?? null : null;
    if (bars?.length) setCache((c) => ({ ...c, [tf]: bars }));
  }, [sn, tf]);
  const onTf = useCallback((t: OhlcvTf) => { if (t in GT_OHLCV_TF) setTf(t); }, []);
  const ohlcv = useMemo(() => ({ data: cache, onTf, initial: "15m" as const }), [cache, onTf]);
  const hasOhlcv = Object.values(cache).some((b) => b && b.length > 0);

  // ── the chart's trades: the real pools' fills, outliers left out (the terminal's rule) ──
  const outliers = useMemo(() => {
    const f = outlierFlags(allTrades.map((t) => t.priceUsd));
    return new Set(allTrades.filter((_, i) => f[i]).map(tradeKey));
  }, [allTrades]);
  const chartTrades = useMemo(
    () => fromTerminalTrades((chartFills(allTrades as (TerminalTrade & { pool?: string; poolAfterUsd?: number })[], sn?.pools?.length ? { price: sn.pool ?? undefined, real: sn.pools } : null)
      ?? mainPoolFills(fillsForQuote(allTrades as (TerminalTrade & { pool?: string })[], sn?.quote ?? undefined), sn?.pool ?? undefined)).filter((t) => !outliers.has(tradeKey(t)))),
    [allTrades, sn?.quote, sn?.pool, sn?.pools, outliers],
  );
  // a STARKPad launch nobody has traded yet: its opening candle, so the chart opens at the launch price
  const startPx = !partial && d?.starknetLaunch && !d.trades.length && supply > 0 ? d.starknetLaunch.startMcapUsd / supply : 0;
  const openAt = d?.starknetLaunch ? Math.floor(d.starknetLaunch.createdAt / 1000) : 0;
  const candles = useMemo<Candle[]>(() => (startPx > 0 ? [{ time: openAt, open: startPx, high: startPx, low: startPx, close: startPx, volume: 0 }] : []), [startPx, openAt]);


  if (!d || !(candles.length || chartTrades.length || hasOhlcv)) {
    return (
      <div className="flex h-[460px] items-center justify-center text-sm text-mut sm:h-[600px]" style={height ? { height } : undefined}>
        {q.error && !d ? <InlineError text="The chart didn't load." onRetry={() => void q.refresh()} /> : d && !partial ? "No trades yet: the chart starts with the first landed trade." : <span className="animate-pulse">Reading the chart from the chain…</span>}
      </div>
    );
  }
  const ls = snLive(d.address);
  return (
    <PriceChart slim height={height} marksDefault={mine.size > 0} candles={candles} trades={chartTrades} dev={devs} mine={mine}
      quote={s && s.priceNative > 0 && s.priceUsd > 0 && quoteSym ? { symbol: quoteSym, usd: s.priceUsd / s.priceNative } : null}
      usd prefer="candle" ohlcv={ohlcv} supply={supply || undefined}
      defaultMode={!CORE_TOKENS.some((t) => sameFelt(t.address, d.address)) ? "mcap" : "price"}
      live={s?.priceUsd && !partial ? { price: s.priceUsd, at: Math.max(d.at, ls?.p === s.priceUsd ? (ls.at + 1) * 1000 : 0) } : undefined} />
  );
}
