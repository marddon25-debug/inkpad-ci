"use client";
// The Elysium market on /chain/elysium-mainnet: every token from every Elysium launchpad (Boxa, Kleos, Elys Pump,
// RonsPad, Stockium, Uniswap forks, …), from the ElysPad indexer, and trading of any of them through UniElysiumRouter.
// UniPad's own Elysium launches (pad v3.2) are shown by the chain page itself; this is the rest of the chain.
// `?token=0x…` opens a token; without it the explore list shows.
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams, usePathname } from "next/navigation";
import clsx from "clsx";
import Link from "next/link";
import dynamic from "next/dynamic";
import { ElyspadMark } from "@/components/ElyspadSite";
import { isElyspadHost } from "@/lib/site";
import { PairRiskBadge, PairRiskNote } from "@/components/elysium/PairRiskNote";
import { NO_SELL_ROUTE, sellPreflight } from "@/lib/elysium/sellPreflight";
import { runConnectedSwap, wrapperOf } from "@/lib/elysium/connectedSwap";
import { amountProblem, amountUnits, cleanAmountInput, explainElysiumTradeError, partOf, poolFeeLabel } from "@/lib/elysium/tradeBox";
import { erc20Abi, formatUnits, type Address, type Hex } from "viem";
import { getAccount, getBalance, getPublicClient, readContract, sendTransaction } from "wagmi/actions";
import { useAccount } from "wagmi";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Stat } from "@/components/ui";
import { PriceChart, type Candle, type ChartTf, type ExternalOhlcv } from "@/components/PriceChart";
import type { ChartTrade } from "@/lib/chartTrades";
import { TradeFilterBar } from "@/components/trades/TradeFilterBar";
import { filterTrades, isBigTrade, NO_FILTER, type TradeFilter } from "@/lib/bigTrades";
import { fmtAmount, fmtCompact, fmtPct, fmtPrice, fmtUsd, fmtUsdCompact, shortAddr, timeAgo, unitsToInput, DASH } from "@/lib/format";
import {
  ELYSIUM_ID, LAUNCHPADS, LAUNCHPAD_RISK, HOOK_FEE_BPS, poolFeeOf, localQuote, loadRouterPlan, routerAddress, appFeeBps, launchpadLogo, market, quote, swapCall, tokenLogo,
  elysiumTapeKey, elysiumTxUrl, foldLive, pickElysiumTrades, isElyspadToken, ELYSPAD_TOKEN, UNIPAD_ELYSIUM_TOKEN, UNIPAD_VOLTA_TOKEN, ownToken, type OwnBrand, mergeTape,
  type ElysiumCandle, type ElysiumDetail, type ElysiumList, type ElysiumTapeTrade, type ElysiumToken, type Tf,
} from "@/lib/elysium/market";
import { useLiveTrades } from "@/lib/client/liveTrades";
import { useOlderTrades } from "@/lib/elysium/useOlderTrades";
import { withBase } from "@/lib/basePath";
import { prepareElysiumConfirm, waitElysiumLanded } from "@/lib/client/elysiumConfirm";
import { autoSlippage, quoteMoveBps, SWAP_DEADLINE_S } from "@/lib/autoSlippage";
import { mevRouteFor } from "@/lib/mevRoute";
import { CHART_TF_SEC, candlesPath, initialChartTf, spliceTail } from "@/lib/elysium/chartPages";

// Off the panel's first load (page budget, 2026-11-11: chart + trade box first, the rest once the page is idle): the
// creator-fees card (a chain read for a connected creator) and the biggest-trades card.
const CreatorFeesCard = dynamic(() => import("@/components/elysium/CreatorFeesCard").then((m) => m.CreatorFeesCard), { ssr: false });
// (cast back to the component's own type: dynamic() drops its generic row type)
const BiggestTrades = dynamic(() => import("@/components/trades/BiggestTrades").then((m) => m.BiggestTrades), { ssr: false }) as unknown as typeof import("@/components/trades/BiggestTrades").BiggestTrades;
/** True once the browser is idle after mount (or 2 s at the latest). */
function useIdle(): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) { const id = w.requestIdleCallback(() => setIdle(true), { timeout: 2_000 }); return () => w.cancelIdleCallback?.(id); }
    const id = setTimeout(() => setIdle(true), 1_200);
    return () => clearTimeout(id);
  }, []);
  return idle;
}


const SORTS = [["trending", "Trending"], ["new", "New"], ["top", "Top"], ["gainers", "Gainers"], ["volume", "Volume"]] as const;
const TFS: Tf[] = ["5m", "1h", "6h", "24h"];
const CHART_TF: Partial<Record<ChartTf, number>> = CHART_TF_SEC; // 1m to 1d

const Pct = ({ v }: { v: number }) => <span className={clsx(v > 0 ? "text-up" : v < 0 ? "text-down" : "text-mut")}>{Math.abs(v) >= 10_000 ? `>${v > 0 ? "+" : "-"}10,000%` : fmtPct(v, { sign: true, dp: Math.abs(v) >= 100 ? 0 : 1 })}</span>;

/** Token logo from its launchpad (or the token contract), over gradient initials that show when there is none. */
/** "Platform token" chip for $ELYSPAD. */
export function PlatformTokenBadge({ className, brand = "elyspad" }: { className?: string; brand?: OwnBrand }) {
  // "Platform token" on its own brand's site; elsewhere it says whose it is (two brands, one backend).
  const chip = "inline-flex items-center rounded-full border border-acc/40 bg-acc/10 px-1.5 text-[10px] font-semibold uppercase tracking-wide text-acc";
  const home = brand === "elyspad" ? "only-elyspad" : "not-elyspad", away = brand === "elyspad" ? "not-elyspad" : "only-elyspad";
  return <><span className={clsx(home, chip, className)}>Platform token</span><span className={clsx(away, chip, className)}>{brand === "elyspad" ? "ElysPad" : "UniPad"} token</span></>;
}

export function TokenMark({ t, size = 28 }: { t: Pick<ElysiumToken, "address" | "symbol" | "img">; size?: number }) {
  const [ok, setOk] = useState(true);
  if (isElyspadToken(t.address)) return <ElyspadMark tile size={size} className="shrink-0 rounded-lg" />;
  // eslint-disable-next-line @next/next/no-img-element
  if (ownToken(t.address)?.brand === "unipad") return <img src={tokenLogo(t.address)} alt="" width={size} height={size} className="shrink-0 rounded-lg" style={{ width: size, height: size }} />;
  let h = 0;
  for (const c of t.address) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const h1 = h % 360, h2 = (h1 + 40 + ((h >> 9) % 80)) % 360;
  return (
    <span className="relative inline-grid shrink-0 place-items-center overflow-hidden rounded-lg text-[10px] font-bold text-white" style={{ width: size, height: size, background: `linear-gradient(135deg,hsl(${h1} 80% 58%),hsl(${h2} 75% 42%))` }}>
      {(t.symbol || "?").slice(0, 3).toUpperCase()}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {ok && <img src={tokenLogo(t.address)} alt="" loading="lazy" onError={() => setOk(false)} className="absolute inset-0 h-full w-full object-cover" />}
    </span>
  );
}

/** The token's launchpad. None for $ELYSPAD: it is the platform's own token (owner: no Boxa anywhere on it). */
function LaunchpadTag({ lp, name, token }: { lp: string; name: string; token?: string }) {
  if (token && ownToken(token)) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] text-mut">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={launchpadLogo(lp)} alt="" className="h-3.5 w-3.5 rounded" />{name}
    </span>
  );
}

function Spark({ vals }: { vals: number[] }) {
  if (!vals || vals.length < 2) return null;
  const w = 80, h = 24, mn = Math.min(...vals), mx = Math.max(...vals), r = mx - mn || mx || 1;
  const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * w).toFixed(1)},${(h - 2 - ((v - mn) / r) * (h - 4)).toFixed(1)}`).join(" ");
  return <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden><polyline fill="none" stroke={vals[vals.length - 1] >= vals[0] ? "#14f195" : "#ff5f6d"} strokeWidth="1.5" points={pts} /></svg>;
}

// ─── explore ─────────────────────────────────────────────────────────────────────

export function ElysiumExplore({ onOpen }: { onOpen: (address: string) => void }) {
  const [sort, setSort] = useState<(typeof SORTS)[number][0]>("trending");
  const [tf, setTf] = useState<Tf>("24h");
  const [lp, setLp] = useState("all");
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(50);
  const [data, setData] = useState<ElysiumList | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    const load = () => market<ElysiumList>(`tokens?${new URLSearchParams({ sort, tf, lp, q, limit: String(limit) })}`)
      .then((d) => { if (live) { setData(d); setErr(""); } }).catch((e) => live && setErr(e.message));
    load();
    const iv = setInterval(load, 6000);
    return () => { live = false; clearInterval(iv); };
  }, [sort, tf, lp, q, limit]);

  if (err && !data) return <div className="glass p-4 text-sm text-mut">{err}</div>;
  // a table-shaped skeleton (the list's own rows, not a line of text), so the page doesn't jump when it lands
  if (!data) return (
    <section className="space-y-3" aria-busy="true" aria-label="Loading every token on Elysium">
      <div className="skeleton h-6 w-56 rounded-md" />
      <div className="glass divide-y divide-line p-0">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="flex items-center gap-3 px-3 py-2.5">
            <div className="skeleton h-8 w-8 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-1.5"><div className="skeleton h-3 w-32 rounded" /><div className="skeleton h-2.5 w-16 rounded" /></div>
            <div className="skeleton hidden h-3 w-20 rounded sm:block" /><div className="skeleton h-3 w-16 rounded" />
          </div>
        ))}
      </div>
    </section>
  );
  if (!data.ready) return <div className="glass p-4 text-sm text-mut">The Elysium index is catching up. Try again in a minute.</div>;
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Every token on Elysium</h2>
          <p className="text-xs text-mut">{data.counts.all.toLocaleString("en-US")} tokens from every launchpad · {fmtUsdCompact(data.volume24hUsd)} 24h volume · HYPE {fmtPrice(data.hypeUsd)}</p>
        </div>
        <input className="input w-full text-sm sm:w-64" placeholder="Search name, symbol or address" value={q} onChange={(e) => { setQ(e.target.value.trim()); setLimit(50); }} />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <div className="flex rounded-lg border border-line p-0.5">
          {SORTS.map(([k, label]) => <button key={k} type="button" onClick={() => { setSort(k); setLimit(50); }} className={clsx("rounded-md px-2.5 py-1", sort === k ? "bg-white/10 text-fg" : "text-mut hover:text-fg")}>{label}</button>)}
        </div>
        <div className="flex rounded-lg border border-line p-0.5">
          {TFS.map((k) => <button key={k} type="button" onClick={() => setTf(k)} className={clsx("rounded-md px-2.5 py-1", tf === k ? "bg-white/10 text-fg" : "text-mut hover:text-fg")}>{k}</button>)}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {["all", ...Object.keys(LAUNCHPADS)].filter((k) => k === "all" || data.counts[k]).map((k) => (
            <button key={k} type="button" onClick={() => { setLp(k); setLimit(50); }} className={clsx("inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs", lp === k ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {k !== "all" && <img src={launchpadLogo(k)} alt="" className="h-3.5 w-3.5 rounded" />}
              {k === "all" ? "All launchpads" : LAUNCHPADS[k].name}<span className="text-mut">{(data.counts[k] ?? 0).toLocaleString("en-US")}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="glass overflow-x-auto p-0">
        <table className="w-full text-sm">
          <thead className="text-[11px] uppercase tracking-wide text-mut">
            <tr className="border-b border-line">
              <th className="px-3 py-2 text-left">Token</th><th className="hidden px-3 py-2 text-left md:table-cell">Launchpad</th><th className="px-3 py-2 text-right">Age</th>
              <th className="px-3 py-2 text-right">{tf}</th><th className="hidden px-3 py-2 text-right md:table-cell">Txns</th><th className="px-3 py-2 text-right">Volume</th>
              <th className="hidden px-3 py-2 text-right md:table-cell">Liquidity</th><th className="px-3 py-2 text-right">Mcap</th><th className="hidden px-3 py-2 lg:table-cell" />
            </tr>
          </thead>
          <tbody>
            {data.tokens.map((t) => (
              <tr key={t.address} onClick={() => onOpen(t.address)} className="cursor-pointer border-b border-line/50 hover:bg-white/5">
                <td className="px-3 py-2"><div className="flex items-center gap-2"><TokenMark t={t} /><div className="min-w-0"><div className="truncate font-medium">{t.name}</div><div className="flex items-center gap-1.5 text-xs text-mut">{t.symbol}{ownToken(t.address) && <PlatformTokenBadge brand={ownToken(t.address)!.brand} />}<PairRiskBadge token={t.address} pool={t.pool} /></div></div></div></td>
                <td className="hidden px-3 py-2 md:table-cell"><LaunchpadTag lp={t.launchpad} name={t.launchpadName} token={t.address} /></td>
                <td className="px-3 py-2 text-right text-mut">{timeAgo(t.created)}</td>
                <td className="px-3 py-2 text-right font-mono"><Pct v={t.w[tf].change} /></td>
                <td className="hidden px-3 py-2 text-right font-mono md:table-cell"><span className="text-up">{t.w[tf].buys}</span>/<span className="text-down">{t.w[tf].sells}</span></td>
                <td className="px-3 py-2 text-right font-mono">{fmtUsdCompact(t.w[tf].vol * data.hypeUsd)}</td>
                <td className="hidden px-3 py-2 text-right font-mono md:table-cell">{fmtUsdCompact(t.liqUsd)}</td>
                <td className="px-3 py-2 text-right font-mono">{fmtUsdCompact(t.mcapUsd)}</td>
                <td className="hidden px-3 py-2 lg:table-cell"><Spark vals={t.spark} /></td>
              </tr>
            ))}
            {!data.tokens.length && <tr><td colSpan={9} className="p-6 text-center text-mut">No tokens match.</td></tr>}
          </tbody>
        </table>
      </div>
      {data.tokens.length < data.total && <div className="text-center"><button type="button" className="btn" onClick={() => setLimit((l) => l + 50)}>Show more</button></div>}
    </section>
  );
}

// ─── token ──────────────────────────────────────────────────────────────────────

/** The chart / tape / trade column's place before hydration, at their measured heights (2026-11-11, BOXA: chart card 418 px
 *  on a phone and 518 px from lg, swap box 436 px, tape 664 / 574 px), so nothing moves when they mount. */
function TokenPanelSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading the chart and trading" className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-3 lg:grid-rows-[auto_1fr] lg:items-start">
      <div className="glass skeleton min-w-0 h-[418px] lg:col-span-2 lg:col-start-1 lg:row-start-1 lg:h-[518px]" />
      <div className="glass skeleton min-w-0 h-[664px] lg:col-span-2 lg:col-start-1 lg:row-start-2 lg:h-[574px]" />
      <div className="glass skeleton min-w-0 h-[436px] max-lg:row-start-2 lg:col-start-3 lg:row-span-2 lg:row-start-1" />
    </div>
  );
}

/** The candle page of the opening timeframe, read by the server with the token (`candlesPath`): the chart draws at once. */
export type ElysiumCandleSeed = { tf: ChartTf; page: { upto?: number; more?: boolean; candles: ElysiumCandle[] } };

/** SERVER-RENDERED (2026-11-11 page speed, owner "make things work instantly"): the header, the price and the four
 *  stat tiles render from `initial` on the server; the chart (canvas), the tape (times like "5s ago") and the trade
 *  column (wallet state) mount after hydration behind a fixed-height skeleton, so the first client render is exactly the
 *  server's. `initialAt`: when `initial` was read (ms); a read older than 5 s is revalidated at once (stats only). */
export function ElysiumTokenPanel({ address, onBack, initial, initialAt, initialCandles }: { address: string; onBack?: () => void; initial?: ElysiumDetail; initialAt?: number; initialCandles?: ElysiumCandleSeed }) {
  const [t, setT] = useState<ElysiumDetail | null>(initial ?? null);
  const [tAt, setTAt] = useState(() => (initial ? initialAt ?? Date.now() : 0)); // when `t`'s price was read (the chart's live price)
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const [err, setErr] = useState("");
  // Per timeframe: a page of elyspad-api's candles (every bucket, flat where nothing traded, up to the indexed head),
  // `upto` = the newest block they hold (the live fold adds only later trades), `more` = older pages exist.
  const [ohlcv, setOhlcv] = useState<Partial<Record<ChartTf, Candle[]>>>({});
  const [ohlcvUpto, setOhlcvUpto] = useState<Partial<Record<ChartTf, number>>>({});
  const [ohlcvMore, setOhlcvMore] = useState<Partial<Record<ChartTf, boolean>>>({});
  const idle = useIdle();
  const ohlcvRef = useRef(ohlcv);
  useEffect(() => { ohlcvRef.current = ohlcv; }, [ohlcv]);
  useEffect(() => {
    let live = true, n = 0;
    // The numbers every 10 s, the 200-trade tape with them once a minute only (new trades come from the live poll
    // below; the tape was 64 KB of every 66 KB answer, 2026-11-11). The first read (none handed over) takes the tape.
    const load = (tape: boolean) => market<ElysiumDetail>(`token/${address}${tape ? "" : "?trades=0"}`)
      .then((d) => { if (!live) return; setT((p) => (d.recent ? d : { ...d, recent: p?.address === d.address ? p.recent : [] })); setTAt(Date.now()); })
      .catch((e) => live && setErr(e.message));
    if (!initial || initial.address.toLowerCase() !== address) load(true); // the token page hands over its own read
    else if (initial.recentPartial) load(true); // the seed carried the newest 50 trades only: the 200 right after hydration
    else if (initialAt && Date.now() - initialAt > 5_000) load(false); // a server read that is no longer fresh: its numbers now
    const iv = setInterval(() => { if (!document.hidden) load(++n % 6 === 0); }, 10_000); // nothing while the tab is hidden
    return () => { live = false; clearInterval(iv); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `initial` only seeds the first paint
  }, [address]);
  // The chart's timeframes, each read once when first shown (the newest 1,500 buckets: 1m ~25 h, 5m ~5 days, 15m and up
  // all of Elysium's history), then only its last buckets once a minute while on screen; older pages when the chart
  // scrolls back. (It re-read the whole history every 20 s: BOXA 5m 463 KB, 1m 1.27 MB.)
  // (kept in HYPE: the chart converts everything at one HYPE price, so pages read minutes apart still join)
  type Page = { upto?: number; more?: boolean; candles: ElysiumCandle[] };
  const toBars = (d: Page): Candle[] => d.candles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.vol }));
  // keyed by token: the chart asks for its timeframe (its own effect) before this panel's effects see a new address
  const loaded = useRef(new Set<string>());
  const busyOlder = useRef(new Set<string>());
  const shownTf = useRef<ChartTf | null>(null);
  const addrRef = useRef(address);
  const seedFor = useRef(initialCandles ? address : ""); // the server's candle page, used once for this token
  useEffect(() => {
    if (addrRef.current === address) return;
    addrRef.current = address;
    setOhlcv({}); setOhlcvUpto({}); setOhlcvMore({}); setOpenTf(null);
  }, [address]);
  const loadTf = useCallback((tf: ChartTf) => {
    const sec = CHART_TF[tf];
    if (!sec) return;
    shownTf.current = tf;
    const key = `${address}|${tf}`;
    if (loaded.current.has(key)) return;
    loaded.current.add(key);
    const seed = initialCandles && initialCandles.tf === tf && seedFor.current === address ? initialCandles.page : null;
    seedFor.current = "";
    (seed ? Promise.resolve(seed) : market<Page>(candlesPath(address, tf))).then((d) => {
      if (addrRef.current !== address) return;
      setOhlcv((o) => ({ ...o, [tf]: toBars(d) }));
      setOhlcvUpto((u) => ({ ...u, [tf]: typeof d.upto === "number" ? d.upto : -1 }));
      setOhlcvMore((m) => ({ ...m, [tf]: !!d.more }));
    }).catch(() => loaded.current.delete(key));
  }, [address]); // eslint-disable-line react-hooks/exhaustive-deps -- `initialCandles` only seeds the first read
  // the timeframe on screen: its last buckets once a minute (the live fold keeps it moving in between)
  useEffect(() => {
    const iv = setInterval(() => {
      const tf = shownTf.current, sec = tf && CHART_TF[tf];
      if (!tf || !sec || !loaded.current.has(`${address}|${tf}`) || document.hidden) return;
      // enough buckets to meet the loaded page (a tab hidden for an hour at 1m); past a whole page, a fresh page
      const lastT = ohlcvRef.current[tf]?.at(-1)?.time ?? 0;
      const need = lastT > 0 ? Math.ceil((Date.now() / 1000 - lastT) / sec) + 5 : 1500;
      market<Page>(candlesPath(address, tf, { limit: Math.min(1500, Math.max(30, need)) })).then((d) => {
        if (addrRef.current !== address) return;
        const fresh = toBars(d);
        setOhlcv((o) => (o[tf] && need <= 1500 ? { ...o, [tf]: spliceTail(o[tf]!, fresh) } : { ...o, [tf]: fresh }));
        setOhlcvUpto((u) => ({ ...u, [tf]: typeof d.upto === "number" ? d.upto : u[tf] ?? -1 }));
        if (need > 1500) setOhlcvMore((m) => ({ ...m, [tf]: !!d.more }));
      }).catch(() => {});
    }, 60_000);
    return () => clearInterval(iv);
  }, [address]);
  const loadOlder = useCallback((tf: ChartTf) => {
    const sec = CHART_TF[tf], have = ohlcv[tf], key = `${address}|${tf}`;
    if (!sec || !have?.length || !ohlcvMore[tf] || busyOlder.current.has(key)) return;
    busyOlder.current.add(key);
    market<Page>(candlesPath(address, tf, { before: have[0].time })).then((d) => {
      if (addrRef.current !== address) return;
      setOhlcv((o) => { const cur = o[tf] ?? []; const older = toBars(d).filter((c) => !cur.length || c.time < cur[0].time); return { ...o, [tf]: [...older, ...cur] }; });
      setOhlcvMore((m) => ({ ...m, [tf]: !!d.more }));
    }).catch(() => {}).finally(() => busyOlder.current.delete(key));
  }, [address, ohlcv, ohlcvMore]);
  // Live tape: only trades newer than the newest seen, every 1.5 s (the same feed as the bundler's), each with its trader.
  const base = useMemo(() => pickElysiumTrades({ trades: t?.recent ?? [] }) ?? [], [t?.recent]);
  const liveUrl = useMemo(() => (since: number) => withBase(`/api/elysium/market/trades/${address}?since=${since}`), [address]);
  const live = useLiveTrades<ElysiumTapeTrade>({ url: liveUrl, base, key: elysiumTapeKey, time: (x) => x.time, every: 1_500, pick: pickElysiumTrades, optimisticToken: address });
  // Full history: snapshot + live + older pages on demand (back to the first trade), filterable.
  const hist = useOlderTrades(address, true, live.trades.length ? Math.min(...live.trades.map((x) => x.time)) : null);
  const allTape = useMemo(() => mergeTape(live.trades, hist.older), [live.trades, hist.older]);
  const { address: me } = useAccount();
  // Big trades (lib/bigTrades.ts): USD at the live HYPE price, unknown (never "big") until that price is read.
  const hypeK = t?.hypeUsd ?? 0;
  const usdOfRow = useCallback((r: { baseAmount: number }) => (hypeK > 0 ? r.baseAmount * hypeK : null), [hypeK]);
  // "updating…" instead of a tape that silently stops (2026-11-09): the feed says its indexer is behind, or no live
  // read has come back for 6 s (each read gives up after 8 s, lib/client/liveTrades.ts, so a stall always recovers)
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => { const iv = setInterval(() => setNowTick(Date.now()), 2_000); return () => clearInterval(iv); }, []);
  const tapeBehind = live.stale || (live.liveAt > 0 && nowTick - live.liveAt > 6_000);
  const [filter, setFilter] = useState<TradeFilter>(NO_FILTER);
  const [shown, setShown] = useState(200);
  const filteredTape = useMemo(() => filterTrades(allTape, filter, usdOfRow), [allTape, filter, usdOfRow]);
  // the tape on the chart too: buy/sell markers, $500+ trades labelled with their value (every chain does this)
  // markers only for trades on the token's PRICE pool (its deepest; owner 2026-11-09 "lots of wicks": a thin pool's
  // trades sit up to 17x off the real price and stretched the chart); every trade stays on the tape below
  const pricePool = t?.pool?.key?.toLowerCase();
  const chartTrades = useMemo<ChartTrade[]>(() => (hypeK > 0 ? allTape.filter((r) => !pricePool || !r.pool || r.pool.toLowerCase() === pricePool).map((r) => ({ time: r.time, side: r.side, price: r.priceBase * hypeK, value: r.baseAmount * hypeK, valueUsd: r.baseAmount * hypeK, tokenAmount: r.tokenAmount, trader: r.trader, txHash: r.txHash })) : []), [allTape, hypeK, pricePool]);
  const tape = useMemo(() => filteredTape.slice(0, shown), [filteredTape, shown]);
  const moreTape = () => { if (shown < filteredTape.length) setShown((n) => n + 200); else void hist.loadMore().then(() => setShown((n) => n + 200)); };
  const hypeUsd = t?.hypeUsd ?? 0;
  const chartData = useMemo(() => {
    const o: Partial<Record<ChartTf, Candle[]>> = {};
    if (!(hypeUsd > 0)) return o;
    const k = hypeUsd;
    for (const [tf, cs] of Object.entries(ohlcv) as [ChartTf, Candle[]][]) {
      const usd = cs.map((c) => ({ time: c.time, open: c.open * k, high: c.high * k, low: c.low * k, close: c.close * k, volume: c.volume * k }));
      o[tf] = foldLive(usd, CHART_TF[tf] ?? 300, allTape, k, { upto: ohlcvUpto[tf], pool: pricePool });
    }
    return o;
  }, [ohlcv, ohlcvUpto, allTape, hypeUsd, pricePool]);
  // The timeframe it opens on, from the token's activity, picked once: BOXA 5m, a brand-new token 1m, a token quiet for a
  // week 4h (at 5m it opened on a flat line, its trades 2,000 buckets back).
  // (the server's seeded page names it: the same timeframe on both sides, never a second read)
  const [openTf, setOpenTf] = useState<ChartTf | null>(() => initialCandles?.tf ?? (initial ? initialChartTf(initial.recent.map((r) => r[0]), initial.created, Date.now() / 1000) : null));
  useEffect(() => { if (t && t.address.toLowerCase() === address && !openTf) setOpenTf(initialChartTf(t.recent.map((r) => r[0]), t.created, Date.now() / 1000)); }, [t, openTf, address]);
  // `folded`: these candles already hold the tape (foldLive: block dedupe, price pool, net volume), so the chart uses the
  // trades for its markers only; `more` / `onOlder`: page back as the chart scrolls to its first bucket.
  const chartOhlcv = useMemo<ExternalOhlcv & { folded: boolean; more: Partial<Record<ChartTf, boolean>>; onOlder: (tf: ChartTf) => void }>(
    () => ({ data: chartData, onTf: loadTf, initial: openTf ?? "5m", folded: true, more: ohlcvMore, onOlder: loadOlder }),
    [chartData, loadTf, openTf, ohlcvMore, loadOlder],
  );
  const chartLive = useMemo(() => (t && t.priceUsd > 0 && tAt > 0 ? { price: t.priceUsd, at: tAt } : undefined), [t, tAt]);

  if (err && !t) return <div className="glass p-4 text-sm text-mut">{err}</div>;
  if (!t) return <div className="glass p-4 text-sm text-mut">Loading token…</div>;
  const ch24 = t.w["24h"].change;
  // The shared token-page layout (app/(site)/token/[address]/page.tsx): name and chips on the left, the price with its
  // 24h move on the right, then four stat tiles (components/ui.tsx Stat).
  const kpis: [string, React.ReactNode, React.ReactNode?][] = [
    ["Market cap", fmtUsdCompact(t.mcapUsd)],
    ["Liquidity", <span key="l" title={t.reserves ? `The pools hold ${fmtAmount(t.reserves.hype, "HYPE")} and ${fmtAmount(t.reserves.tokens, t.symbol)}. Liquidity counts both sides at the pool price, up to twice the HYPE side (a token side with no HYPE behind it can't be sold into).` : undefined}>{fmtUsdCompact(t.liqUsd)}</span>],
    // Below lg the counts take two fixed lines: on one line, "5,247 buys · 5,274 sells" wrapped in the fallback font and
    // fit in DM Sans at 360 px, so the tile row lost 21 px when the font landed (~4 s on slow 4G) and the chart moved up
    // (CLS 0.052, 2026-11-11). From lg a tile is 214+ px wide: one line fits 6-digit counts in either font.
    ["Volume 24h", fmtUsdCompact(t.w["24h"].vol * t.hypeUsd), <span key="bs"><span className="block whitespace-nowrap lg:inline"><span className="text-up">{t.w["24h"].buys.toLocaleString("en-US")}</span> buys</span><span className="hidden lg:inline"> · </span><span className="block whitespace-nowrap lg:inline"><span className="text-down">{t.w["24h"].sells.toLocaleString("en-US")}</span> sells</span></span>],
    ["Change 1h", <Pct key="h" v={t.w["1h"].change} />],
  ];
  return (
    <section className="space-y-3">
      {onBack && <button type="button" className="text-sm text-mut hover:text-fg" onClick={onBack}>← Every token on Elysium</button>}
      <header className="flex flex-wrap items-start gap-3">
        <TokenMark t={t} size={44} />
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-center gap-2 text-xl font-semibold">{t.name} <span className="text-base text-mut">{t.symbol}</span>{ownToken(t.address) && <PlatformTokenBadge brand={ownToken(t.address)!.brand} />}</h2>
          <PairRiskNote token={t.address} pool={t.pool} className="mt-1" />
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-mut">
            <CopyAddr a={t.address} />
            <LaunchpadTag lp={t.launchpad} name={t.launchpadName} token={t.address} /><span>{t.pool.v.toUpperCase()} pool · {poolFeeLabel(t.pool, t.pool.hooks ? HOOK_FEE_BPS[t.pool.hooks.toLowerCase()] ?? null : null)}</span>
            {ownToken(t.address) && ([["X", ownToken(t.address)!.links.x], ["Telegram", ownToken(t.address)!.links.telegram]] as [string, string | null][]).filter(([, u]) => !!u).map(([k, u]) => <a key={k} href={u!} target="_blank" rel="noreferrer" className="hover:text-acc">{k} ↗</a>)}
          </div>
        </div>
        <div className="w-full text-left sm:ml-auto sm:w-auto sm:text-right">
          <div className="font-mono text-[28px] font-bold leading-none tracking-[-0.04em] text-white tabular-nums sm:text-3xl">${fmtPrice(t.priceUsd)}</div>
          <div className="mt-1.5 flex items-center gap-2 text-[13px] text-mut sm:justify-end">
            <span className={clsx("rounded-md px-1.5 py-0.5 font-mono text-[12px] font-semibold", ch24 > 0 ? "bg-up/10 text-up" : ch24 < 0 ? "bg-down/10 text-down" : "bg-white/[0.06] text-mut")}><Pct v={ch24} /> 24h</span>
            <span className="num">{fmtPrice(t.priceHype)} HYPE</span>
          </div>
        </div>
      </header>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 sm:gap-2 max-sm:[&>*]:px-3 max-sm:[&>*]:py-2">
        {kpis.map(([k, v, sub]) => <Stat key={k} label={k} value={v} sub={sub} />)}
      </div>
      {/* Phone order: chart, trade box, tape (the box sat under the 32rem tape, 1,550 px down at 375 px wide);
          desktop: chart over tape on the left, the trade column on the right spanning both rows. */}
      {/* (after hydration: canvas, "5s ago" times and wallet state differ from the server's render) */}
      {!mounted ? <TokenPanelSkeleton /> : (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-3 lg:grid-rows-[auto_1fr] lg:items-start">
        <div className="glass min-w-0 p-2 lg:col-span-2 lg:col-start-1 lg:row-start-1">{openTf ? <PriceChart usd supply={t.supply} trades={chartTrades} ohlcv={chartOhlcv} live={chartLive} /> : <div className="min-h-[300px]" aria-busy="true" />}</div>
        <div className="min-w-0 space-y-3 lg:col-span-2 lg:col-start-1 lg:row-start-2">
          <div className="space-y-1">
            <TradeFilterBar value={filter} onChange={(f) => { setFilter(f); setShown(200); }} count={filteredTape.length} mineLabel={me ? { address: me } : null} />
            <div className="text-right text-[11px] text-mut">
              {live.liveAt > 0 && (tapeBehind
                ? <span className="mr-2 text-warn" role="status">updating…</span>
                : <span className="mr-2 text-up" title="New trades arrive as they land">● live</span>)}
              {allTape.length.toLocaleString("en-US")} trades loaded{hist.more ? "" : " · full history"}
            </div>
          </div>
          <div className="glass max-h-[32rem] overflow-auto p-0">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-[rgb(var(--panel-rgb,18_16_43))] text-mut"><tr><th className="px-3 py-1.5 text-left">Time</th><th className="px-3 py-1.5 text-left">Side</th><th className="px-3 py-1.5 text-right">HYPE</th><th className="px-3 py-1.5 text-right">Value</th><th className="px-3 py-1.5 text-right">{t.symbol}</th><th className="px-3 py-1.5 text-right">Price</th><th className="hidden px-3 py-1.5 text-right sm:table-cell">MCap</th><th className="px-3 py-1.5 text-left">Wallet</th></tr></thead>
              <tbody>
                {tape.map((r) => {
                  const yours = !!me && !!r.trader && r.trader === me.toLowerCase();
                  return (
                    <tr key={elysiumTapeKey(r)} data-big={isBigTrade(usdOfRow(r)) ? r.side : undefined} className={clsx("border-t border-line/40", yours ? "bg-acc/[0.06]" : isBigTrade(usdOfRow(r)) && (r.side === "buy" ? "bg-up/[0.07]" : "bg-down/[0.07]"))}>
                      <td className="px-3 py-1 text-mut">{timeAgo(r.time)}</td><td className={clsx("px-3 py-1", r.side === "buy" ? "text-up" : "text-down")}>{r.side === "buy" ? "Buy" : "Sell"}</td>
                      <td className="px-3 py-1 text-right font-mono">{fmtAmount(r.baseAmount)}</td>
                      {/* its $ value: HYPE x the live HYPE price (owner 2026-11-09 "add dolar value"); unknown price: "-" */}
                      <td className="px-3 py-1 text-right font-mono">{(() => { const v = usdOfRow(r); return v != null && v > 0 ? fmtUsd(v) : DASH; })()}</td>
                      <td className="px-3 py-1 text-right font-mono">{fmtCompact(r.tokenAmount)}</td><td className="px-3 py-1 text-right font-mono">${fmtPrice(r.priceBase * t.hypeUsd)}</td>
                      <td className="hidden px-3 py-1 text-right font-mono sm:table-cell">{t.supply > 0 ? fmtUsdCompact(r.priceBase * t.hypeUsd * t.supply) : DASH}</td>
                      <td className="px-3 py-1 font-mono text-mut">
                        <a href={elysiumTxUrl(r.txHash)} target="_blank" rel="noreferrer" className="hover:text-acc" title="View transaction">{r.trader ? shortAddr(r.trader) : "tx"}</a>
                        {yours && <span className="ml-1.5 rounded-full bg-acc/15 px-1.5 text-[10px] text-acc">yours</span>}
                      </td>
                    </tr>
                  );
                })}
                {!tape.length && <tr><td colSpan={8} className="p-4 text-center text-mut">{allTape.length ? "No trades match these filters." : "No trades yet."}</td></tr>}
              </tbody>
            </table>
            {(shown < filteredTape.length || hist.more) && (
              <div className="border-t border-line/40 p-2 text-center">
                <button type="button" className="btn-ghost btn-sm" disabled={hist.loading} onClick={moreTape}>{hist.loading ? "Loading older trades…" : shown < filteredTape.length ? "Show more" : "Load older trades"}</button>
                {hist.err && <div className="mt-1 text-xs text-down">{hist.err}</div>}
              </div>
            )}
          </div>
        </div>
        <div className="min-w-0 space-y-3 max-lg:row-start-2 lg:col-start-3 lg:row-span-2 lg:row-start-1">
          <ElysiumSwap t={t} />
          {/* Same bundle card as UniPad's Arc token pages: many wallets, parallel buys/sells, sweep (routes through
              UniElysiumRouter for any launchpad's token; ElysPad pad launches go through the pad) */}
          {idle && <CreatorFeesCard t={t} />}
          <div className="glass space-y-2 p-3">
            <div className="text-sm font-semibold">Bundle {t.symbol}</div>
            <p className="text-xs text-mut">Buy and sell {t.symbol} from up to 300 wallets at once, then sweep everything back to your wallet.</p>
            <Link href={`/bundle?chain=elysium-mainnet&token=${t.address}`} className="btn btn-ghost w-full">Open the bundler</Link>
          </div>
          {/* biggest buys / sells, 24 h and 6 h (known USD only) */}
          {idle && allTape.length > 0 && <BiggestTrades trades={allTape} usdOf={usdOfRow} symbol={t.symbol} txUrl={(h) => elysiumTxUrl(h)} />}
        </div>
      </div>
      )}
      {LAUNCHPAD_RISK[t.launchpad] && <p role="alert" className="rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">{LAUNCHPAD_RISK[t.launchpad]}</p>}
      {poolFeeOf(t.pool) > 100 && <p className="text-xs text-warn">This pool takes {(poolFeeOf(t.pool) / 100).toLocaleString("en-US")}% of every trade on top of the platform fee.</p>}
      <p className="text-xs text-mut">Market data is read from Elysium swaps; it is not a safety check. Launchpad hooks can tax, limit or block trades.</p>
    </section>
  );
}

// ─── swap ───────────────────────────────────────────────────────────────────────

const SIM_FROM = "0x000000000000000000000000000000000000e1e5" as Address;
type SwapStatus = { tone: "mut" | "up" | "down"; text: string; hash?: Hex };
type ExactQuote = { key: string; out: bigint };

function ElysiumSwap({ t }: { t: ElysiumDetail }) {
  const { address: account, isConnected } = useAccount();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  // A percent / Max button's EXACT amount (the box shows it rounded down): sell-all sells the whole balance to the wei.
  const [pick, setPick] = useState<{ text: string; pct: bigint; wei: bigint } | null>(null);
  // slippage in bps: null = Auto (the default, lib/autoSlippage.ts), a number = the user's own pick
  const [slipManual, setSlipManual] = useState<number | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [other, setOther] = useState<bigint | null>(null); // the other side's balance, shown after a trade lands
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [status, setStatus] = useState<SwapStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [exact, setExact] = useState<ExactQuote | null>(null);
  const [, setPlanTick] = useState(0);
  useEffect(() => { loadRouterPlan().then(() => setPlanTick((n) => n + 1)); }, []);
  const buy = side === "buy";
  const dec = buy ? 18 : t.decimals;
  const outDec = buy ? t.decimals : 18;
  const wrapped = !!wrapperOf(t);
  const refresh = useCallback(async () => {
    if (!account) { setBal(null); setOther(null); setAllowance(null); return; }
    const hype = () => getBalance(wagmiConfig, { address: account, chainId: ELYSIUM_ID }).then((b) => b.value);
    const tok = () => readContract(wagmiConfig, { address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [account], chainId: ELYSIUM_ID });
    const [a, b, al] = await Promise.all([
      (buy ? hype() : tok()).catch(() => null),
      (buy ? tok() : hype()).catch(() => null),
      buy ? Promise.resolve(null) : readContract(wagmiConfig, { address: t.address, abi: erc20Abi, functionName: "allowance", args: [account, routerAddress()], chainId: ELYSIUM_ID }).catch(() => null),
    ]);
    setBal(a); setOther(b); setAllowance(al);
  }, [account, buy, t.address]);
  useEffect(() => { refresh(); const iv = setInterval(() => { if (!document.hidden) void refresh(); }, 15_000); return () => clearInterval(iv); }, [refresh]);

  const amountIn = pick && pick.text === amt ? pick.wei : amountUnits(amt, dec);
  const problem = amountProblem(amountIn, bal, buy, t.symbol);
  // Instant: the pool's live state after fees (≈); a hook's own tax isn't in the state, so the router's simulation
  // for this wallet replaces it (fork 2026-11-07: the spot estimate read 5.0% high on UNIPAD, 6.1% on ELYSPAD).
  const local = amountIn > 0n ? localQuote(t, buy, amountIn) : null;
  const spotOut = amountIn > 0n ? quote(t, buy, Number(formatUnits(amountIn, dec)), 0).out : 0;
  const qKey = `${t.address}:${side}:${amountIn}:${account ?? ""}:${allowance ?? ""}:${t.pool.sqrtP ?? t.pool.r0 ?? ""}`;
  useEffect(() => {
    if (amountIn <= 0n) return;
    // a sell simulates only once the router may take the amount; a wrapped-HYPE buy only after the wrap (at swap time)
    const canSim = buy ? !wrapped : !!account && allowance !== null && allowance >= amountIn && bal !== null && bal >= amountIn;
    if (!canSim) return;
    let dead = false;
    const id = setTimeout(async () => {
      const pub = getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID as never });
      if (!pub) return;
      const from = (buy ? account ?? SIM_FROM : account!) as Address;
      try {
        const r = await pub.call({
          account: from, to: routerAddress(), value: buy ? amountIn : 0n, data: swapCall(t, buy, amountIn, 0n, from, undefined, undefined, wrapped),
          ...(buy ? { stateOverride: [{ address: from, balance: amountIn * 2n + 10n ** 18n }] } : {}),
        });
        const out = r.data && r.data.length >= 66 ? BigInt(r.data.slice(0, 66)) : 0n;
        if (!dead && out > 0n) setExact({ key: qKey, out });
      } catch { /* the instant quote stays, marked ≈; the swap re-simulates for its floor anyway */ }
    }, 250);
    return () => { dead = true; clearTimeout(id); };
  }, [qKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const exactOut = exact && exact.key === qKey ? exact.out : null;
  const outWei = exactOut ?? local;
  const outNum = outWei !== null ? Number(formatUnits(outWei, outDec)) : spotOut;
  // AUTO SLIPPAGE (owner 2026-11-09, anti-MEV pass): the trade's impact against the pool price, plus how far the SAME
  // input's exact simulation moved between reads (the pool's own movement). The simulation includes a hook's tax, so no
  // tax is added; the swap is floored on a fresh simulation when signed, valid 60 s.
  const impactBps = amountIn > 0n && spotOut > 0 && outWei !== null ? Math.max(0, Math.round((1 - outNum / spotOut) * 10_000)) : null;
  const lastExact = useRef<{ key: string; out: bigint } | null>(null);
  const [volBps, setVolBps] = useState(0);
  const inputKey = `${t.address}:${side}:${amountIn}`;
  useEffect(() => {
    if (exactOut === null) return;
    const prev = lastExact.current;
    if (prev && prev.key === inputKey) { if (prev.out !== exactOut) setVolBps(quoteMoveBps(prev.out, exactOut)); }
    else setVolBps(0);
    lastExact.current = { key: inputKey, out: exactOut };
  }, [exactOut, inputKey]);
  const auto = autoSlippage({ impactBps, volatilityBps: volBps, taxInQuote: true });
  const slipBps = slipManual ?? auto.bps;
  const mev = mevRouteFor(ELYSIUM_ID);
  const minNum = outNum * (1 - slipBps / 10_000);

  function setPart(pct: bigint) {
    if (bal === null) return;
    const wei = partOf(bal, pct, buy);
    if (wei <= 0n) { setAmt(""); setPick(null); return; }
    const text = unitsToInput(wei, dec, 10);
    setAmt(text); setPick({ text, pct, wei });
  }

  async function send(me: Address, to: Address, data: Hex, value: bigint, label: string, step: string) {
    setStatus({ tone: "mut", text: `${step}Confirm "${label}" in your wallet…` });
    prepareElysiumConfirm();
    const hash = await sendTransaction(wagmiConfig, { account: me, chainId: ELYSIUM_ID as number, to, data, value });
    const t0 = Date.now();
    const tick = () => setStatus({ tone: "mut", text: `${step}${label}: landing on Elysium… ${Math.round((Date.now() - t0) / 1000)} s (usually 1 to 3 s)`, hash });
    tick();
    const iv = setInterval(tick, 1000);
    try {
      const r = await waitElysiumLanded(hash); // the relay's landing push / its own receipts (lib/client/elysiumConfirm.ts)
      if (r.status !== "success") throw new Error(`${label} reverted on Elysium (${shortAddr(hash)}). Nothing was traded; refresh and try again.`);
    } finally { clearInterval(iv); }
    return hash;
  }

  async function go() {
    const me = getAccount(wagmiConfig).address;
    if (!me || amountIn <= 0n || problem) return;
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== ELYSIUM_ID) await ensureElysiumNetwork();
      const pub = getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID as never });
      if (!pub) throw new Error("Elysium is unreachable right now. Try again shortly.");
      // Max / percent re-read the balance now (a tax or reflection token's balance moves): sell-all sells exactly all.
      let amount = amountIn;
      if (pick && pick.text === amt) {
        const fresh = buy ? (await getBalance(wagmiConfig, { address: me, chainId: ELYSIUM_ID })).value
          : await readContract(wagmiConfig, { address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [me], chainId: ELYSIUM_ID });
        amount = partOf(fresh, pick.pct, buy);
        if (amount <= 0n) throw new Error(`Your ${buy ? "HYPE" : t.symbol} balance is empty now.`);
      }
      if (buy && !wrapped) {
        // a test sale of what this buys, in one simulation (lib/elysium/pairRisk.ts): a failed sell leg stops the buy
        const pf = await sellPreflight(pub as never, { router: routerAddress(), token: t.address, amountIn: amount, buyCall: (rcp) => swapCall(t, true, amount, 0n, rcp), sellCall: (a, rcp) => swapCall(t, false, a, 0n, rcp) });
        if (!pf.ok && pf.leg === "sell") throw new Error(NO_SELL_ROUTE);
      }
      // How many wallet steps this takes, so each prompt says "Step 1 of 2".
      const steps = (!buy && (allowance === null || allowance < amount) ? 1 : 0) + (buy && wrapped ? 2 : 0) + 1 + (!buy && wrapped ? 1 : 0);
      let n = 0;
      const before = other;
      // exact approve (sell), wrap/unwrap for a wrapped-HYPE v4 pool, and the floor from the router's own simulation for
      // this wallet (a hook-fee token pays less than the price says): lib/elysium/connectedSwap.ts
      const hash = await runConnectedSwap(pub as never, t, buy, amount, me, slipBps, t.symbol, (s) => { n++; return send(me, s.to, s.data, s.value, s.label, steps > 1 ? `Step ${Math.min(n, steps)} of ${steps}: ` : ""); }, SWAP_DEADLINE_S);
      setAmt(""); setPick(null); setExact(null);
      // Balances after landing: now, and again shortly (the node can answer from just before the swap's block).
      await refresh();
      setTimeout(refresh, 3000);
      const got = await (buy
        ? readContract(wagmiConfig, { address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [me], chainId: ELYSIUM_ID })
        : getBalance(wagmiConfig, { address: me, chainId: ELYSIUM_ID }).then((b) => b.value)).catch(() => null);
      const delta = got !== null && before !== null && got > before ? fmtAmount(Number(formatUnits(got - before, outDec))) : null;
      setStatus({ tone: "up", text: buy ? `Bought${delta ? ` ${delta}` : ""} ${t.symbol}.` : `Sold ${t.symbol}${delta ? ` for ${delta} HYPE (after gas)` : ""}.`, hash });
    } catch (e) {
      setStatus({ tone: "down", text: explainElysiumTradeError(e) });
    } finally { setBusy(false); }
  }

  const symIn = buy ? "HYPE" : t.symbol, symOut = buy ? t.symbol : "HYPE";
  const balNum = bal === null ? null : Number(formatUnits(bal, dec));
  const label = busy ? "Working…" : amountIn <= 0n ? "Enter an amount" : problem ?? `${buy ? "Buy" : "Sell"} ${t.symbol}`;
  return (
    <div className="glass space-y-3 p-3">
      <div className="grid grid-cols-2 gap-1.5">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" disabled={busy} onClick={() => { setSide(s); setAmt(""); setPick(null); setStatus(null); }}
            className={clsx("rounded-lg border py-2 text-sm font-semibold", side === s ? (s === "buy" ? "border-up/50 bg-up/10 text-up" : "border-down/50 bg-down/10 text-down") : "border-line text-mut")}>{s === "buy" ? "Buy" : "Sell"}</button>
        ))}
      </div>
      <label className="block">
        <div className="mb-1 flex justify-between gap-2 text-xs text-mut"><span>You pay ({symIn})</span><span className="truncate">{balNum === null ? "" : `Balance ${fmtAmount(balNum, symIn)}`}</span></div>
        <input className="input w-full font-mono text-lg" inputMode="decimal" placeholder="0.0" value={amt} disabled={busy} aria-label={`Amount of ${symIn} to pay`}
          onChange={(e) => { setAmt(cleanAmountInput(e.target.value, dec)); setPick(null); }} />
      </label>
      <div className="grid grid-cols-4 gap-1.5 text-xs">
        {buy
          ? [...(["0.1", "0.5", "1"] as const).map((v) => (
              <button key={v} type="button" disabled={busy} className="rounded-md border border-line py-1 text-mut hover:text-fg" onClick={() => { setAmt(v); setPick(null); }}>{v}</button>
            )), <button key="max" type="button" disabled={busy || !bal} className="rounded-md border border-line py-1 text-mut hover:text-fg disabled:opacity-40" title="Your HYPE less a little for gas" onClick={() => setPart(100n)}>Max</button>]
          : ([25n, 50n, 75n, 100n] as const).map((v) => (
              <button key={String(v)} type="button" disabled={busy || !bal} className="rounded-md border border-line py-1 text-mut hover:text-fg disabled:opacity-40" onClick={() => setPart(v)}>{v === 100n ? "Max" : `${v}%`}</button>
            ))}
      </div>
      <div className="space-y-1 text-xs text-mut">
        <div className="flex justify-between gap-2"><span>You get {exactOut !== null ? "" : "(est.)"}</span><span className="font-mono text-fg">{amountIn > 0n && outNum > 0 ? `${exactOut !== null ? "" : "≈ "}${fmtAmount(outNum, symOut)}` : DASH}</span></div>
        <div className="flex justify-between gap-2"><span>Minimum received</span><span className="font-mono">{amountIn > 0n && outNum > 0 ? fmtAmount(minNum, symOut) : DASH}</span></div>
        <div className="flex justify-between"><span>Slippage</span>
          <select className="bg-transparent text-fg" value={slipManual === null ? "auto" : String(slipManual)} disabled={busy} aria-label="Max slippage" title={slipManual === null ? auto.reason : undefined}
            onChange={(e) => setSlipManual(e.target.value === "auto" ? null : Number(e.target.value))}>
            <option value="auto">{auto.label}</option>
            {[100, 300, 500, 1000, 2000].map((b) => <option key={b} value={b}>{b / 100}%</option>)}
          </select>
        </div>
        {slipManual === null && amountIn > 0n && <p className="text-[11px]">{auto.reason}</p>}
        <div className="flex justify-between gap-2"><span>Order flow</span><span className="text-fg" title={mev.note}>{mev.label}</span></div>
        <div className="flex justify-between"><span>Platform fee</span><span className="text-fg">{(appFeeBps() / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%</span></div>
        {amountIn > 0n && exactOut === null && (!buy && account ? <p className="text-[11px]">Estimate from the pool price; the exact amount shows once {t.symbol} is approved, and the trade is floored on it either way.</p>
          : buy && wrapped ? <p className="text-[11px]">This pool trades in wrapped HYPE: the buy wraps first (3 wallet steps) and is floored on the exact amount then.</p> : null)}
      </div>
      {isConnected ? (
        <button type="button" disabled={busy || amountIn <= 0n || !!problem} onClick={go} className="btn btn-primary w-full">{label}</button>
      ) : <ConnectWallet fullWidth />}
      {status && (
        <p role={status.tone === "down" ? "alert" : "status"} className={clsx("break-words text-xs", status.tone === "up" ? "text-up" : status.tone === "down" ? "text-down" : "text-mut")}>
          {status.text}
          {status.hash && <> <a href={elysiumTxUrl(status.hash)} target="_blank" rel="noreferrer" className="underline hover:text-acc">View transaction</a></>}
        </p>
      )}
      <p className="text-[11px] text-mut">Elysium has no public sequencer: your signed transaction is delivered through its HyperEVM inbox and usually lands in 5 to 20 s.</p>
    </div>
  );
}


/** Contract address with a copy button that says it copied. */
function CopyAddr({ a }: { a: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="inline-flex items-center gap-1 font-mono hover:text-fg" title="Copy contract address"
      onClick={() => { navigator.clipboard?.writeText(a); setDone(true); setTimeout(() => setDone(false), 1500); }}>
      {shortAddr(a)}<span className="text-[10px]">{done ? "Copied" : "Copy"}</span>
    </button>
  );
}

// ─── platform token ─────────────────────────────────────────────────────────────

/** Our platform tokens on the Elysium home, as UniPad features a token: the same "Featured" rail card as
 *  components/TrendingRail.tsx FeaturedCard (glass card, 300 px, mark + name/$TICKER + chip, price + 24h chip, Mcap /
 *  24h vol / Liquidity), each with its own logo, a "Platform token" chip on its own site, two CTAs to the token page and
 *  its links. Each host shows its own token first: $UNIPAD on unipad.club, $ELYSPAD on elysium.unipad.club (owner
 *  2026-11-06). No launchpad label (they are ours). */
function FeaturedTokenCard({ address }: { address: string }) {
  const [t, setT] = useState<(ElysiumToken & { hypeUsd: number }) | null>(null);
  const own = ownToken(address)!;
  useEffect(() => {
    let live = true;
    // Its row from the cached token list (~2 KB), not the token detail (~64 KB: 200 trades and every pool) every 10 s.
    const load = () => market<ElysiumList>(`tokens?q=${address}&limit=5`).then((d) => {
      const row = d.tokens.find((x) => x.address.toLowerCase() === address);
      if (live && row) setT({ ...row, hypeUsd: d.hypeUsd });
    }).catch(() => {});
    load();
    const iv = setInterval(() => { if (!document.hidden) load(); }, 30_000); // a featured card, not a ticker: 30 s
    return () => { live = false; clearInterval(iv); };
  }, [address]);
  if (!t) return null;
  const href = `/token/${address}?chain=elysium-mainnet`;
  const ch = t.w["24h"].change;
  const metric = (label: string, v: string) => (
    <div className="min-w-0"><div className="label text-[9px]">{label}</div><div className="truncate font-mono text-xs font-semibold tabular-nums">{v}</div></div>
  );
  return (
    <div className="w-full sm:w-[300px]">
      <div className="glass h-full border-acc/20 p-4 transition-all duration-200 hover:border-acc/40 hover:shadow-glow">
        <Link href={href} className="flex items-start gap-3">
          {own.brand === "elyspad" ? <ElyspadMark tile size={38} className="shrink-0 rounded-2xl" /> : <TokenMark t={t} size={38} />}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-display text-sm font-bold">{t.name}</span>
              <span className="font-mono text-[11px] text-mut">${t.symbol}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1"><PlatformTokenBadge brand={own.brand} /></div>
          </div>
        </Link>
        <div className="mt-3 flex items-center justify-between gap-2">
          <span className="truncate font-mono text-base font-bold tabular-nums">${fmtPrice(t.priceUsd)}</span>
          {Math.abs(ch) < 0.05
            ? <span className="chip border-white/10 bg-white/[0.03] text-mut">flat</span>
            : <span className={clsx("chip", ch > 0 ? "border-up/30 bg-up/10 text-up" : "border-down/30 bg-down/10 text-down")}>{ch > 0 ? "▲" : "▼"} {Math.abs(ch).toFixed(1)}%</span>}
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2">
          {metric("Mcap", fmtUsdCompact(t.mcapUsd))}
          {metric("24h vol", fmtUsdCompact(t.w["24h"].vol * t.hypeUsd))}
          {metric("Liquidity", fmtUsdCompact(t.liqUsd))}
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <Link href={href} className="btn-primary btn-sm justify-center">Buy ${t.symbol}</Link>
          <Link href={href} className="btn-ghost btn-sm justify-center">Chart &amp; trades</Link>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-mut">
          <CopyAddr a={t.address} />
          {([["X", own.links.x], ["Telegram", own.links.telegram]] as [string, string | null][]).filter(([, u]) => !!u).map(([k, u]) => <a key={k} href={u!} target="_blank" rel="noreferrer" className="hover:text-acc">{k} ↗</a>)}
        </div>
      </div>
    </div>
  );
}

/** The Featured row (CSS picks it by brand, so the first paint is right): ElysPad's site shows $ELYSPAD then $UNIPAD;
 *  unipad.club shows ONLY $UNIPAD (owner 2026-11-06: "add this to the unipad instead … remove all other ones"). */
// Only this host's cards are mounted (the CSS-hidden set polled too: 3 token reads every 10 s on unipad.club for 1 card).
// The cards fill in from a client read anyway, so picking the host after mount shows nothing wrong first.
export function ElyspadFeatured() {
  return <Suspense fallback={null}><FeaturedRow /></Suspense>;
}
function FeaturedRow() {
  const [cards, setCards] = useState<string[]>([]);
  // a token open below (?token=): the row is not what the viewer came for, and its two reads joined the token's first load
  const tokenOpen = !!useSearchParams().get("token");
  useEffect(() => { setCards(isElyspadHost(window.location.hostname) ? [ELYSPAD_TOKEN, UNIPAD_ELYSIUM_TOKEN] : [UNIPAD_ELYSIUM_TOKEN, UNIPAD_VOLTA_TOKEN]); }, []);
  if (tokenOpen) return null;
  return (
    <section aria-label="Platform tokens" className="mb-4">
      <div className="label mb-2">Featured</div>
      <div className="flex min-h-[1px] flex-col gap-3 sm:flex-row">
        {cards.map((a) => <FeaturedTokenCard key={a} address={a} />)}
      </div>
    </section>
  );
}

// ─── mount point ─────────────────────────────────────────────────────────────────

function MarketInner() {
  const sp = useSearchParams();
  const router = useRouter();
  const path = usePathname();
  const token = sp.get("token");
  const open = (a: string) => router.push(`${path}?token=${a}`, { scroll: true });
  const back = () => router.push(path, { scroll: false });
  return token && /^0x[0-9a-fA-F]{40}$/.test(token) ? <ElysiumTokenPanel address={token.toLowerCase()} onBack={back} /> : <ElysiumExplore onOpen={open} />;
}

/** Everything the chain page needs: the all-launchpad list, and a token's chart + trading at `?token=0x…`. No props. */
export function ElysiumMarket() {
  return <Suspense fallback={<div className="glass p-4 text-sm text-mut">Loading the Elysium market…</div>}><MarketInner /></Suspense>;
}
