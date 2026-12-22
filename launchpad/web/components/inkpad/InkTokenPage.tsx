"use client";
// An INK Launcher token page: header, the figures, the chart, the trade box, the landed trades and the launch's own terms.
//
// Every number is one the app's own readers took from Ink: the token summary (/api/token/<a>), its landed
// trades (/api/token/<a>/trades: the pad's curve events and the pool's swaps) and its market figures
// (/api/token/<a>/market). A figure that did not read prints as "-". A trade appears in the chart and the tape only
// once it is in that on-chain history; the trade box shows the viewer's own trade as a status until then.
// Trading itself is the shared TradePanel (the same one every EVM token page of this app uses), fixed to Ink
// by the ChainScope the INK Launcher layout provides.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { useChartRate } from "@/lib/client/useChartRate";
import { fromPadTrades } from "@/lib/chartAdapters";
import { useToast } from "@/components/Toast";
import { Skeleton } from "@/components/ui";
import { ArrowLeft, ArrowRight, Check, Copy, ExternalLink, Globe, Telegram, XLogo } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import type { Trade } from "@/lib/server/read";
import type { MarketData } from "@/lib/server/marketdata";
import { isUnread, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES, type WithUnread } from "@/lib/unread";
import { readUsd } from "@/lib/usd";
import { fmtAmount, fmtBps, fmtCompact, fmtDate, shortAddr } from "@/lib/format";
import { quotesFor, v2DexName } from "@/lib/chains";
import { inkPoolVenue } from "@/lib/inkpad/venue";
import { useInkPadFacts } from "./useInkPad";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useAccount, useWalletClient } from "wagmi";
import { withBase } from "@/lib/basePath";
import { InkUnwrap } from "@/components/inkpad/InkUnwrap";
import { inkCoinName } from "@/lib/inkpad/coins";
import { inkCopy } from "@/lib/inkpad/copy";
import { INKPAD } from "@/lib/inkpad/site";
import { inkProgressPct, inkSpot, inkTapeVolume24h, inkWindows } from "@/lib/inkpad/board";
import { inkLend } from "@/lib/inkpad/lent";
import { inkAddressUrl, inkApi, inkChain, inkTxUrl } from "./inkChain";
import { setInkpadTitle } from "./InkpadTheme";
import { inkAgo, InkChange, InkChip, InkProgress } from "./inkBits";
import { InkCoin } from "./InkCoin";
import { InkScene } from "./InkStage";
import { InkSpin } from "./InkToken";
import { InkSheetTop, InkTradeDock } from "./InkTradeDock";
import { useInkBead } from "./useInkBead";

const TokenChart = dynamic(() => import("@/components/TokenChart").then((m) => m.TokenChart), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full rounded-2xl" /> });
const TokenOrdersPanel = dynamic(() => import("@/components/account/MyOrders").then((m) => m.TokenOrdersPanel), { ssr: false });
const InkBurnPanel = dynamic(() => import("./InkBurnPanel").then((m) => m.InkBurnPanel), { ssr: false });
const RewardsPanel = dynamic(() => import("@/components/RewardsPanel").then((m) => m.RewardsPanel), { ssr: false });
const TradePanel = dynamic(() => import("@/components/TradePanel").then((m) => m.TradePanel), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full rounded-2xl" /> });

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const TAPE = 60;

function Figure({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <span className="lq-fig" title={title}>
      <span className="text-[12.5px] text-mut">{k}</span>{" "}
      <span key={String(v)} className="lq-num lq-roll">{v}</span>
    </span>
  );
}

// (36 px to look at and 44 px to touch, so a token with links still keeps its buttons in one row on a phone)
const ICON_BTN = "relative inline-flex h-10 min-w-9 items-center justify-center gap-1.5 rounded-full bg-white/[0.06] px-2.5 max-[389px]:gap-1 max-[389px]:px-2 text-[12px] font-semibold text-mut ring-1 ring-inset ring-white/[0.08] transition-colors before:absolute before:-inset-1 before:content-[''] hover:bg-acc2/40 hover:text-fg sm:h-9 sm:px-3 sm:text-[12.5px]";

/** The price in big figures. A change drops into place, green when it rose and red when it fell, then turns white. */
function Price({ text, title, value }: { text: string; title?: string; value: number }) {
  const [last, setLast] = useState<{ v: number; dir?: "up" | "down" }>({ v: 0 });
  if (value > 0 && value !== last.v) setLast({ v: value, dir: last.v > 0 ? (value > last.v ? "up" : "down") : undefined });
  return <div key={text} data-dir={last.dir} className="lq-num lq-roll text-[22px] leading-none sm:text-[40px]" title={title || "Price"} data-ink-price>{text}</div>;
}

/** What never changes about a token. The server writes it into the page (and the terminal's list has it), so its name and
 *  logo are there from the first paint, long before a phone has loaded the scripts and read the figures. */
export type InkKnown = Pick<TokenSummary, "address" | "name" | "symbol" | "logo" | "quote" | "quoteSymbol">;

/** The coin, the name, the ticker and the pair: the first half of the token's header, with whatever chips follow. */
function Who({ t, children }: { t: InkKnown; children?: React.ReactNode }) {
  return (<>
    <div className="[grid-area:coin]"><InkSpin address={t.address} symbol={t.symbol} logo={t.logo} size={84} className="lq-tk-coin" /></div>
    <div className="min-w-0 [grid-area:name]">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <h1 className="lq-h3 line-clamp-2 max-w-full pb-0.5 !text-[19px] [overflow-wrap:anywhere] max-[374px]:!text-[17px] sm:!text-[28px]">{t.name || "-"}</h1>
        {/* (what has no room beside a long ticker goes under it: the pair, then the chips) */}
        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-mut max-[374px]:text-[12px]" data-ink-pairline>
          <bdi dir="ltr" className="num min-w-0 truncate">${t.symbol || "-"}</bdi>
          {t.quoteSymbol ? <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">/ <InkCoin address={t.quote} symbol={t.quoteSymbol} size={14} /> {inkCoinName(t.quoteSymbol)}</span> : null}
          {children}
        </span>
      </div>
    </div>
  </>);
}

function Fact({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[13px]">
      <dt className="shrink-0 text-mut">{k}</dt>
      {/* wraps, never cuts: the liquidity line is a disclosure and must be readable in full */}
      <dd className="num min-w-0 break-words text-right font-medium text-fg">{children}</dd>
    </div>
  );
}

function Back() {
  return <Link href={INKPAD.home} prefetch={false} className="tap inline-flex items-center gap-1.5 text-[13px] font-semibold text-mut hover:text-fg max-sm:-mb-2 max-sm:-mt-3"><ArrowLeft size={14} /> All tokens</Link>;
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-4">
      <Back />
      <div className="card mx-auto max-w-xl p-6 text-center" role="status">
        <p className="text-[15px] font-semibold text-fg">{title}</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">{children}</p>
      </div>
    </div>
  );
}


const tradeKey = (t: { txHash: string; side: string; tokenAmount: number }) => `${t.txHash.toLowerCase()}|${t.side}|${t.tokenAmount}`;

/** The creator's own words. Beside a chart: three lines, under it, so that the trade column stays short enough to be held
 *  in view, and the rest on a tap. On phones: all of them, at the end of the page. */
function About({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const [more, setMore] = useState(false);
  const words = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const el = words.current;
    if (!el || all || typeof ResizeObserver === "undefined") return;
    const see = () => setMore(el.scrollHeight > el.clientHeight + 2);
    const ro = new ResizeObserver(see);
    ro.observe(el); see();
    return () => ro.disconnect();
  }, [text, all]);
  return (
    <section className="card order-6 flex flex-wrap items-baseline gap-x-4 gap-y-2 p-4 sm:p-5" aria-label="About" data-ink-about>
      <h2 className="text-[15px] font-semibold text-fg">About</h2>
      <p ref={words} className={clsx("w-full whitespace-pre-line text-[13px] leading-relaxed text-fg/90 [overflow-wrap:anywhere] md:order-2", !all && "md:line-clamp-3")}>{text}</p>
      <p className="text-[11.5px] leading-relaxed text-mut md:order-1 md:ml-auto">Written by the token&apos;s creator, like the links above. {INKPAD.name} does not check it.</p>
      {more ? <button type="button" className="tap text-[12.5px] font-semibold text-acc md:order-3" aria-expanded={all} onClick={() => setAll((v) => !v)}>{all ? "Less" : "More"}</button> : null}
    </section>
  );
}

/** `embedded`: shown inside the terminal, beside its token list, so the page leaves out its own way back. */
export function InkTokenPage({ address, embedded = false, known }: { address: string; embedded?: boolean; known?: InkKnown | null }) {
  const { address: me } = useAccount();
  const { data: wallet } = useWalletClient();
  const [watch, setWatch] = useState<"" | "asked" | "added" | "failed">("");
  const cfg = inkChain();
  const { facts } = useInkPadFacts();
  const ok = ADDR.test(address);
  const on = !!cfg && ok;
  // the pad keeps no launch time: the time of the first block the token exists in (never changes)
  const launchedQ = usePoll<{ launchedAt: number | null }>(on ? withBase(`/api/ink-token/${address}/launched`) : null, { every: 600_000, persist: true });
  const tq = usePoll<{ token: TokenSummary }>(on ? inkApi.token(address) : null, { every: 10_000, persist: true });
  const token = tq.data?.token ?? null;
  const [syncing, setSyncing] = useState(false);
  const trq = usePoll<{ trades: Trade[]; syncing?: boolean; total?: number }>(on ? inkApi.trades(address) : null, { every: syncing ? 4_000 : 6_000, persist: true });
  const mq = usePoll<{ market: MarketData | null }>(on ? inkApi.market(address) : null, { every: 10_000, persist: true });
  const market = mq.data?.market ?? null;
  useEffect(() => { setSyncing(trq.data?.syncing === true); }, [trq.data?.syncing]);

  // landed trades only, oldest first for the chart, newest first for the tape (a fixed order inside one block)
  // `landedNow`: trades read straight from the chain right after the viewer's own trade (see onTraded), merged with the
  // polled list until that list has them too. Still landed trades only: nothing is listed before its receipt.
  const [landedNow, setLandedNow] = useState<Trade[]>([]);
  const tradesAsc = useMemo(() => {
    const seen = new Set<string>();
    const out: Trade[] = [];
    for (const t of [...(trq.data?.trades ?? []), ...landedNow]) {
      if (t.pending) continue;
      const k = tradeKey(t);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    return out.sort((a, b) => a.time - b.time);
  }, [trq.data?.trades, landedNow]);
  const tradesRef = useRef<Trade[]>([]);
  tradesRef.current = tradesAsc;
  const newest = useMemo(() => [...tradesAsc].sort((a, b) => b.time - a.time || a.txHash.localeCompare(b.txHash)).slice(0, TAPE), [tradesAsc]);
  const total = Math.max(trq.data?.total ?? 0, tradesAsc.length);

  // USD: the quote asset's USD price as the payload that carries it read it; unread = figures stay in the quote asset
  const qUsd = market?.quoteUsd ?? (token && token.priceBase > 0 ? token.priceUsd / token.priceBase : 0);
  const usdRef: WithUnread | null = market ?? token;
  const qUsdRead = qUsd > 0 && !isUnread(usdRef, UNREAD_QUOTE_USD);
  const chartQUsd = useChartRate(qUsdRead ? qUsd : 0, `${INKPAD.chainKey}:${address}`);
  const chartUsd = chartQUsd > 0;
  const chartTrades = useMemo(() => fromPadTrades(tradesAsc, chartUsd ? chartQUsd : 1, chartQUsd), [tradesAsc, chartUsd, chartQUsd]);

  const { refresh: refreshToken } = tq;
  const { refresh: refreshTrades } = trq;
  const { refresh: refreshMarket } = mq;
  const refreshAll = useCallback(() => { refreshToken(); refreshTrades(); refreshMarket(); }, [refreshToken, refreshTrades, refreshMarket]);
  // the viewer's own trade landed (the trade box calls this after its receipt): read again now and shortly after
  // The polled list comes through the CDN, which may hand back its copy from before the trade for a while. So the
  // tape is also read straight from the chain until it shows a trade the page does not have yet (at most 20 s), and that
  // row is listed at once. The first tries follow each other quickly: the node that serves the trades is often only a
  // fraction of a second behind the one that gave the receipt.
  const burst = useRef(0);
  const [tradeTick, setTradeTick] = useState(0);
  const onTraded = useCallback(() => {
    setTradeTick((n) => n + 1);
    refreshAll();
    setTimeout(refreshAll, 1_500);
    setTimeout(refreshAll, 4_000);
    const run = ++burst.current;
    const known = new Set(tradesRef.current.map(tradeKey));
    const since = (tradesRef.current[tradesRef.current.length - 1]?.time ?? Math.floor(Date.now() / 1000)) - 5;
    const t0 = Date.now();
    const step = async (n: number) => {
      if (burst.current !== run || n >= 22) return;
      try {
        const r = await fetch(inkApi.tradesSince(address, since), { cache: "no-store" });
        const j = (await r.json()) as { trades?: Trade[]; pending?: boolean };
        const fresh = (j.trades ?? []).filter((t) => !t.pending && !known.has(tradeKey(t)));
        // a short trace of the reads, for the browser test to print when a row is slow to show
        if (typeof window !== "undefined") ((window as unknown as { __inkTapeReads?: unknown[] }).__inkTapeReads ??= []).push({ try: n, ms: Date.now() - t0, status: r.status, got: j.trades?.length ?? -1, fresh: fresh.length, pending: !!j.pending, newest: Math.max(0, ...(j.trades ?? []).map((t) => t.time)), since });
        if (fresh.length) {
          setLandedNow((prev) => [...prev, ...fresh].slice(-200));
          if (typeof document !== "undefined") document.documentElement.setAttribute("data-ink-tape-lag-ms", String(Date.now() - t0));
          refreshAll();
          return;
        }
      } catch { /* the next try, and the regular poll, still run */ }
      setTimeout(() => void step(n + 1), [250, 350, 500, 750][n] ?? 1_000);
    };
    void step(0);
  }, [refreshAll, address]);

  const symbol = token?.symbol ?? "";
  useEffect(() => {
    if (symbol) setInkpadTitle(`$${symbol} on ${INKPAD.name}`);
    return () => setInkpadTitle("");
  }, [symbol]);

  // "now" for the look-back windows: set after mount, then every 30 s
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000));
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);
  const windows = useMemo(() => (now > 0 && trq.data ? inkWindows(tradesAsc, now) : null), [tradesAsc, now, trq.data]);
  // the price shown: the token's own read, or the newest landed trade's when that is the later news (lib/inkpad/board.ts)
  const spot = useMemo(() => inkSpot(token?.priceBase, tradesAsc, now), [token?.priceBase, tradesAsc, now]);

  // what this page has read goes to the lists around it too, so they never show an older figure beside it
  const change24 = windows?.find((w) => w.k === "24H")?.changePct ?? null;
  const tapeVol = inkTapeVolume24h(tradesAsc, now);
  // the trades read lists every trade of the last 24 h (up to 2,000): once it is in, a day without one is a read $0
  const tapeRead = !!trq.data && !syncing && now > 0 && tradesAsc.length < 2_000;
  const vol24 = market && qUsdRead && (tapeVol > 0 || tapeRead || !isUnread(market, UNREAD_TRADES)) ? Math.max(market.volume24hUsd, tapeVol * market.quoteUsd) : null;
  const read = !tq.stale && !trq.stale && !!trq.data && !!token;
  const capBase = token && token.priceBase > 0 ? token.mcapBase * (spot / token.priceBase) : (token?.mcapBase ?? 0);
  useEffect(() => {
    if (read && on) inkLend(address, { price: spot, cap: capBase, quoteUsd: qUsdRead ? qUsd : 0, changePct: change24, volume24hUsd: vol24 });
  }, [read, on, address, spot, capBase, qUsdRead, qUsd, change24, vol24, tq.updatedAt, trq.updatedAt]);

  // the list under the chart: every landed trade, this wallet's own, or the largest holders
  const [tab, setTab] = useState<"trades" | "yours" | "holders">("trades");
  const bead = useInkBead();
  // the largest wallets as drops of ink, each as large as its share
  const shares = useRef<number[]>([]);
  shares.current = (market?.topHolders ?? []).slice(0, 12).map((h) => Math.max(h.pct, 1e-6));
  // a trade that lands while the page is open pours into the list; those already there when it opened just stand
  const firstRead = useRef(0);
  if (!firstRead.current && trq.data) firstRead.current = tradesAsc[tradesAsc.length - 1]?.time ?? 1;
  const mine = useMemo(() => (me ? [...tradesAsc].reverse().filter((t) => (t.trader ?? "").toLowerCase() === me.toLowerCase()).slice(0, TAPE) : []), [tradesAsc, me]);
  // beside the chart, the trade column stays in view while the trades scroll by, on every screen that all of it fits
  const [side, setSide] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!side || typeof ResizeObserver === "undefined") return;
    const fits = () => side.offsetHeight > 0 && side.offsetHeight + 96 <= window.innerHeight;
    const set = () => { side.dataset.stays = fits() ? "on" : "off"; };
    // (held at the top of the screen while a quote makes the box taller: it must not jump out of view mid-trade)
    const ro = new ResizeObserver(() => { if (side.dataset.stays !== "on" || fits() || Math.abs(side.getBoundingClientRect().top - 84) > 2) set(); });
    ro.observe(side); window.addEventListener("resize", set); set();
    return () => { ro.disconnect(); window.removeEventListener("resize", set); };
  }, [side]);
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  const shown = token?.address ?? known?.address ?? address;
  const copy = async () => {
    if (!(await inkCopy(shown))) return toast({ kind: "info", text: shown });
    setCopied(true);
    setTimeout(() => setCopied(false), 1_500);
  };
  const copyBtn = (
    <button key="copy" type="button" onClick={() => void copy()} className={ICON_BTN} aria-label="Copy the token address">
      {copied ? <Check size={14} /> : <Copy size={14} />}<span className="num">{copied ? "Copied" : <><span className="min-[390px]:hidden">{`${shown.slice(0, 4)}…${shown.slice(-4)}`}</span><span className="max-[389px]:hidden">{shortAddr(shown)}</span></>}</span>
    </button>
  );

  if (!cfg) return null;
  if (!ok) return <Notice title="That is not a token address.">A {INKPAD.chainLabel} token address is 0x followed by 40 characters.</Notice>;
  if (!token) {
    if (tq.error === "not found") return <Notice title={`This token was not launched on ${INKPAD.name}.`}>{INKPAD.name} lists the tokens launched through its own pad on {INKPAD.chainLabel}. Check the address, or look for the token on the Discover page.</Notice>;
    return (
      <div className="space-y-4" aria-busy="true">
        {embedded ? null : <Back />}
        {tq.error ? <p role="alert" className="text-[12.5px] text-mut">Could not read this token from {INKPAD.chainLabel} just now. Retrying.</p> : null}
        {known ? (
          <header key="head" className="lq-card lq-tk" data-wet="0" data-ink-known>
            <div className="lq-tk-in">
              <Who t={known} />
              <div className="lq-num shrink-0 text-right text-[22px] leading-none [grid-area:price] sm:text-[40px]" aria-hidden>-</div>
              <div className="flex flex-wrap items-center gap-x-1 gap-y-2 sm:gap-x-1.5 [grid-area:acts]">{copyBtn}</div>
              <div className="lq-figs [grid-area:figs]">{["Market cap", "Liquidity", "Volume 24h", "Holders", "Trades"].map((k) => <Figure key={k} k={k} v="-" />)}</div>
            </div>
          </header>
        ) : <Skeleton className="h-[72px] w-full rounded-2xl" />}
        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_312px]"><Skeleton className="h-[460px] rounded-2xl" /><Skeleton className="h-[460px] rounded-2xl" /></div>
      </div>
    );
  }

  const onCurve = token.mode === "CURVE" && !token.graduated;
  const curveVenue = inkPoolVenue(facts.v4Venue, v2DexName(cfg));
  const venue = token.mode === "CURVE" || facts.v4Venue === true ? curveVenue : "Uniswap v3";
  const pct = inkProgressPct(token);
  const usdArgs = { data: usdRef, quoteSymbol: inkCoinName(token.quoteSymbol), rate: qUsd, pendingText: "-" };
  const price = readUsd({ ...usdArgs, usd: spot * qUsd, base: spot, kind: "price" });
  const cap = readUsd({ ...usdArgs, usd: capBase * qUsd, base: capBase });
  const liq = market ? readUsd({ data: market, usd: market.liquidityUsd, base: market.liquidityBase, quoteSymbol: inkCoinName(token.quoteSymbol), rate: market.quoteUsd, source: UNREAD_LIQUIDITY, pendingText: "-" }) : null;
  // (the larger of the market read and the landed trades on this page: the market read is cached and can lag a trade)
  const volBase = market ? Math.max(market.volume24hBase, tapeVol) : 0;
  // (the page's own landed trades are a read too: when they hold a 24 h volume, it is shown even while the market read
  // of the history is marked unread; with neither, "-")
  const vol = market ? readUsd({ data: market, usd: volBase > market.volume24hBase ? volBase * market.quoteUsd : market.volume24hUsd, base: volBase, quoteSymbol: inkCoinName(token.quoteSymbol), rate: market.quoteUsd, source: tapeVol > 0 || tapeRead ? undefined : UNREAD_TRADES, pendingText: "-" }) : null;
  const holders = market && !isUnread(market, UNREAD_HOLDERS) ? fmtCompact(market.holders) : "-";
  const tradeValue = (base: number) => readUsd({ ...usdArgs, usd: base * qUsd, base }).text;
  const explorer = inkAddressUrl(cfg, token.address);
  const creatorUrl = inkAddressUrl(cfg, token.creator);
  const links = (["website", "twitter", "telegram"] as const).map((k) => ({ k, url: token.socials?.[k] })).filter((l): l is { k: "website" | "twitter" | "telegram"; url: string } => typeof l.url === "string" && /^https?:\/\//i.test(l.url));
  const linkName = { website: "Website", twitter: "X", telegram: "Telegram" } as const;
  // 24 h price move: from the landed trades, the same source as the windows below; nothing when none landed in 24 h
  const tabs: [typeof tab, string, string][] = [["trades", "Trades", trq.data ? fmtCompact(total) : "-"], ...(me ? [["yours", "Yours", trq.data ? fmtCompact(mine.length) : "-"] as [typeof tab, string, string]] : []), ["holders", "Holders", holders]];

  return (
    <div className="space-y-4" data-ink-token={token.address}>
      {embedded ? null : <Back />}

      <header key="head" className="lq-card lq-tk" data-wet="0">
        <div className="lq-tk-in">
          <Who t={token}>
            {onCurve && <InkChip tone="acc">Curve</InkChip>}
            {token.currentTaxBps > 0 && <InkChip tone={token.currentTaxBps > token.taxBps ? "warn" : "mut"} title="The token's own tax on a trade right now, read from the token">Tax {fmtBps(token.currentTaxBps)}</InkChip>}
          </Who>
          <div className="shrink-0 text-right [grid-area:price]">
            <Price text={price.text} title={price.title} value={spot * (qUsd || 1)} />
            {change24 !== null ? <div className="mt-2 flex items-center justify-end gap-1.5 text-[12px] text-mut"><InkChange pct={change24} className="lq-change" /> 24h</div> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2 sm:gap-x-1.5 [grid-area:acts]" data-ink-actions>
            {copyBtn}
            {explorer && <a href={explorer} target="_blank" rel="noopener noreferrer" className={ICON_BTN} aria-label="View on the explorer" title="Explorer"><ExternalLink size={14} /></a>}
            {me && wallet ? (
              <button type="button" className={ICON_BTN} data-ink-add-wallet title="A wallet does not list a new token by itself. This asks your wallet to show it" onClick={() => {
                setWatch("asked");
                const image = typeof window !== "undefined" ? `${window.location.origin}${withBase(`/api/ink-token/${token.address}/logo`)}` : undefined;
                wallet.watchAsset({ type: "ERC20", options: { address: token.address, symbol: token.symbol.slice(0, 11), decimals: 18, image } })
                  .then((ok) => setWatch(ok ? "added" : "failed"), () => setWatch("failed"));
              }}>
                <span>{watch === "added" ? "Added to your wallet" : watch === "asked" ? "Confirm in your wallet" : watch === "failed" ? "Not added. Try again" : <><span className="lq-w-short sm:hidden" aria-hidden>+ Wallet</span><span className="lq-w-long max-sm:sr-only">Add to wallet</span></>}</span>
              </button>
            ) : null}
            {links.map((l) => (
              <a key={l.k} href={l.url} target="_blank" rel="noopener noreferrer nofollow ugc" className={ICON_BTN} aria-label={linkName[l.k]} title={`${linkName[l.k]} (set by the token's creator)`}>
                {l.k === "website" ? <Globe size={14} /> : l.k === "twitter" ? <XLogo size={13} /> : <Telegram size={14} />}
              </a>
            ))}
          </div>
          <div className="lq-figs [grid-area:figs]" data-ink-figures>
            <Figure k="Market cap" v={cap.text} title={cap.title} />
            <Figure k="Liquidity" v={liq ? liq.text : "-"} title={liq?.title} />
            <Figure k="Volume 24h" v={vol ? vol.text : "-"} title={vol?.title} />
            <Figure k="Holders" v={holders} />
            <Figure k="Trades" v={trq.data ? fmtCompact(total) : "-"} title="Landed trades in this token's history" />
          </div>
        </div>
      </header>

      {/* Phones: one column in trading order (chart, trade box and its panels, trades, facts): the two columns' children
          are laid out as one list (display: contents) and ordered. From a tablet up: two columns as written. */}
      <div className={clsx("flex flex-col gap-4 md:grid md:grid-cols-[minmax(0,1fr)_312px]", embedded ? "xl:grid-cols-[minmax(0,1fr)_360px]" : "lg:grid-cols-[minmax(0,1fr)_380px]")}>
        <div className="contents md:block md:min-w-0 md:space-y-4">
          <section className="card order-1 overflow-hidden p-2 sm:p-3" aria-label="Price chart">
            <TokenChart trades={chartTrades} usd={chartUsd} chainId={cfg.chainId} pool={token.pool} token={token.address} hasPool={!onCurve}
              spotUsd={chartUsd ? spot * chartQUsd : 0} spotBase={spot} creator={token.creator} supply={1_000_000_000}
              quote={chartUsd && token.quoteSymbol ? { symbol: inkCoinName(token.quoteSymbol), usd: chartQUsd } : null}
              padCandles={{ chain: INKPAD.chainKey, k: chartUsd ? chartQUsd : 1 }} slim pulse={tradeTick} />
          </section>

          {/* buys against sells among the landed trades, per look-back window */}
          <div className="order-4 grid grid-cols-4 gap-1.5 sm:gap-2.5" data-ink-windows>
            {(windows ?? ["5M", "1H", "6H", "24H"].map((k) => ({ k, buys: 0, sells: 0, changePct: null as number | null }))).map((w) => {
              const { buys, sells } = w;
              const n = buys + sells;
              return (
                <div key={w.k} className="ink-card min-w-0 rounded-xl px-2 py-2 sm:px-3 sm:py-2.5">
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-mut">
                    <span>{w.k}</span>
                    {w.changePct !== null ? <InkChange pct={w.changePct} className="!bg-transparent !px-0 !py-0" /> : <span className="num">-</span>}
                  </div>
                  <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-white/[0.07]" aria-hidden>
                    {n > 0 && <><span className="h-full bg-up transition-[width] duration-700" style={{ width: `${(buys / n) * 100}%` }} /><span className="h-full bg-down transition-[width] duration-700" style={{ width: `${(sells / n) * 100}%` }} /></>}
                  </div>
                  <div className="num mt-1.5 flex flex-wrap items-center justify-between gap-x-2 text-[11px] leading-4"><span className="text-up">{windows ? buys : "-"} {buys === 1 ? "buy" : "buys"}</span><span className="text-down">{windows ? sells : "-"} {sells === 1 ? "sell" : "sells"}</span></div>
                </div>
              );
            })}
          </div>

          {token.description ? <About text={token.description} /> : null}

          <section className="card order-4 p-4 sm:p-5" aria-labelledby="ink-tape">
            <h2 id="ink-tape" className="sr-only">Trades and holders</h2>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div ref={bead} className="lq-pick lq-pick-tabs" role="group" aria-label="Show" style={{ "--n": tabs.length, "--at": Math.max(0, tabs.findIndex(([k]) => k === tab)) } as React.CSSProperties}>
                {tabs.map(([k, label, n]) => (
                  <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)} data-ink-tape-tab={k}>
                    {label} <span className="num ml-1 text-[12px] font-medium opacity-[0.82]">{n}</span>
                  </button>
                ))}
              </div>
              {syncing ? <span className="text-[12px] text-mut">Reading history</span> : null}
            </div>
            {tab === "holders" ? (
              !market || isUnread(market, UNREAD_HOLDERS) ? <p className="mt-4 text-[13px] text-mut">The holders could not be read just now. Retrying.</p>
              : market.topHolders.length === 0 ? <p className="mt-4 text-[13px] text-mut">No wallet holds this token yet.</p> : (<>
                <InkScene className="lq-bubbles" eager make={(e) => e.holdScene(() => shares.current)}>
                  {market.topHolders.slice(0, 12).map((h, i) => <b key={i} data-pin={`h${i}`} className="lq-num text-[17px]">{i + 1}</b>)}
                </InkScene>
                <ol className="mt-3" data-ink-holders>
                  {market.topHolders.map((h, i) => {
                    const url = inkAddressUrl(cfg, h.address);
                    const tag = me && h.address.toLowerCase() === me.toLowerCase() ? "You" : h.address.toLowerCase() === (token.creator ?? "").toLowerCase() ? "Creator" : "";
                    return (
                      <li key={h.address} className="flex min-h-[46px] items-center gap-3 border-t border-white/[0.06] text-[13.5px] first:border-t-0">
                        <span className="num w-4 shrink-0 text-center text-[11.5px] text-mut">{i + 1}</span>
                        {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="num text-fg/90 hover:text-acc">{shortAddr(h.address)}</a> : <span className="num text-fg/90">{shortAddr(h.address)}</span>}
                        {tag ? <InkChip tone="acc">{tag}</InkChip> : null}
                        <span className="ml-auto hidden h-2 w-32 overflow-hidden rounded-full bg-white/[0.07] sm:block" aria-hidden><span className="lq-pour block h-full rounded-full" style={{ width: `${Math.min(100, Math.max(1, h.pct))}%` }} /></span>
                        <span className="num ml-auto w-16 shrink-0 text-right font-semibold text-fg sm:ml-0">{h.pct >= 0.01 ? `${h.pct.toFixed(2)}%` : h.pct > 0 ? "<0.01%" : "0%"}</span>
                      </li>
                    );
                  })}
                </ol>
              </>)
            ) : !trq.data ? (
              trq.error ? <p role="alert" className="mt-4 text-[13px] text-mut">The trade history could not be read just now. Retrying.</p> : <div className="mt-4 space-y-2">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-9 rounded-lg" />)}</div>
            ) : (tab === "yours" ? mine : newest).length === 0 ? (
              <p className="mt-4 text-[13px] text-mut">{tab === "yours" ? "This wallet has no recent trade in this token." : "No trade has landed yet."}</p>
            ) : (
              <div className="ink-tape mt-3 overflow-x-auto">
                {/* with little room (phones, a tablet's narrow column) the time sits under the side: no sideways scroll */}
                <table className="w-full text-[12.5px]">
                  <thead className="text-left text-[11px] text-mut"><tr><th className="ink-tape-wide py-1.5 font-medium">Time</th><th className="font-medium">Side</th><th className="font-medium">{token.symbol}</th><th className="font-medium">Value</th><th className="font-medium">Wallet</th><th className="text-right font-medium">Tx</th></tr></thead>
                  <tbody>
                    {(tab === "yours" ? mine : newest).map((t, i) => {
                      const tx = inkTxUrl(cfg, t.txHash);
                      const who = inkAddressUrl(cfg, t.trader);
                      return (
                        <tr key={tradeKey(t)} className={clsx("border-t border-white/[0.06]", t.time > firstRead.current && (t.side === "buy" ? "lq-new-up" : "lq-new-down"))}>
                          <td className="ink-tape-wide num py-2 text-mut">{inkAgo(t.time)}</td>
                          <td className={clsx("py-1.5 font-semibold", t.side === "buy" ? "text-up" : "text-down")}>{t.side === "buy" ? "Buy" : "Sell"}<span className="ink-tape-slim num text-[11px] font-normal leading-4 text-mut">{inkAgo(t.time)}</span></td>
                          <td className="num text-fg/90">{fmtAmount(t.tokenAmount)}</td>
                          <td className="num text-fg/90">{tradeValue(t.baseAmount)}</td>
                          <td className="num">{who ? <a href={who} target="_blank" rel="noopener noreferrer" className="tap text-mut hover:text-acc">{shortAddr(t.trader)}</a> : <span className="text-mut">{shortAddr(t.trader) || "-"}</span>}</td>
                          <td className="text-right">{tx ? <a href={tx} target="_blank" rel="noopener noreferrer" aria-label="View the transaction" className="tap inline-flex text-mut hover:text-acc"><ExternalLink size={13} /></a> : "-"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        <aside ref={setSide} className="ink-side contents [&>*]:order-3 md:block md:min-w-0 md:space-y-4">
          <div className="!order-2"><div id="ink-trade" className="trade-panel">
            <InkSheetTop address={token.address} symbol={token.symbol} logo={token.logo} price={price.text} change={change24} />
            <TradePanel token={token.address} symbol={token.symbol} quoteSymbol={token.quoteSymbol} priceBase={spot} taxBps={token.taxBps} onDone={onTraded} quick={false} antiSnipe={token.antiSnipeQuote}
              quoteUsd={qUsdRead ? qUsd : 0} sellPays={token.mode !== "CURVE" && facts.v4Venue === true && (token.quote ?? "").toLowerCase() === String(cfg.contracts.weth ?? "").toLowerCase() ? cfg.nativeSymbol : undefined} />
          </div></div>
          <Link href={`${INKPAD.home}/bundle?token=${token.address}`} prefetch={false} className="ink-card !order-2 flex min-h-[48px] items-center justify-between gap-3 !rounded-full px-5 py-2.5 text-[13px]" data-ink-bundle-link>
            <span><span className="font-semibold text-fg">Bundle ${token.symbol}</span><span className="block text-[11.5px] text-mut">Buy and sell from many of your wallets at once</span></span>
            <ArrowRight aria-hidden size={18} className="shrink-0 text-mut" />
          </Link>
          {/^0x[0-9a-fA-F]{40}$/.test(String(cfg.contracts.weth ?? "")) && cfg.baseIsWrappedNative !== false ? (
            <InkUnwrap chainId={cfg.chainId} weth={cfg.contracts.weth as `0x${string}`} owner={me} tradeTick={tradeTick} />
          ) : null}

          {/* this wallet's resting orders on the token (stop-loss, take-profit, limit): armed in the trade box, signed
              by the wallet when they trigger; the alert itself comes from the layout's OrderAlerts */}
          {LIVE_ORDERS_ENABLED && me ? <div data-ink-orders><TokenOrdersPanel maker={me} token={token.address} symbol={token.symbol} /></div> : null}

          {/* a launch that shares its creator tax has a rewards contract: holders claim here, anyone can share out what is pending */}
          {/^0x[0-9a-fA-F]{40}$/.test(token.vault ?? "") && !/^0x0{40}$/.test(token.vault) && (
            <div data-ink-rewards><RewardsPanel vault={token.vault} quoteSymbol={token.quoteSymbol} quoteDecimals={quotesFor(cfg).find((q) => q.address.toLowerCase() === (token.quote ?? "").toLowerCase())?.decimals ?? 18} onDone={refreshAll} /></div>
          )}
          {/^0x[0-9a-fA-F]{40}$/.test(token.vault ?? "") && !/^0x0{40}$/.test(token.vault) && (
            <InkBurnPanel token={token.address} vault={token.vault} symbol={token.symbol} quoteSymbol={token.quoteSymbol} quoteDecimals={quotesFor(cfg).find((q) => q.address.toLowerCase() === (token.quote ?? "").toLowerCase())?.decimals ?? 18} priceBase={spot} onDone={refreshAll} />
          )}

          <section className="card !order-5 space-y-3.5 p-5" aria-label="Market">
            {pct !== null
              ? <InkProgress pct={pct} label={`${pct}%`} symbol={token.symbol} />
              : <p className="text-[13px] text-fg/90">Trading on {venue}.</p>}
            <dl className="space-y-2.5">
              <Fact k="Creator tax">{fmtBps(token.taxBps)}</Fact>
              <Fact k="Creator">{creatorUrl ? <a href={creatorUrl} target="_blank" rel="noopener noreferrer" className="hover:text-acc">{shortAddr(token.creator)}</a> : shortAddr(token.creator) || "-"}</Fact>
              <Fact k="Launched"><span data-ink-launched>{token.createdAt > 0 ? fmtDate(token.createdAt, { time: true }) : launchedQ.data?.launchedAt ? fmtDate(launchedQ.data.launchedAt, { time: true }) : "-"}</span></Fact>
            </dl>
          </section>
        </aside>
      </div>
      <InkTradeDock symbol={token.symbol} price={price.text} change={change24} landed={tradeTick} />
    </div>
  );
}
