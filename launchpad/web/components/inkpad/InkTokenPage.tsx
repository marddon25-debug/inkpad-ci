"use client";
// A token's page: header, the figures, the chart, the trade box, the landed trades and the launch's own terms. (A token that
// was not launched here has a page of its own, InkAnyToken: the switch between the two is InkTokenPage below.)
//
// Every number is one the app's own readers took from Ink: the token summary (/api/token/<a>), its landed
// trades (/api/token/<a>/trades: the pad's curve events and the pool's swaps) and its market figures
// (/api/token/<a>/market). A figure that did not read prints as "-". Between two of those readings the page asks the
// chain itself for the trades of the last seconds (useInkLive), and the visitor's own is listed out of its receipt.
// Nothing is shown before it landed.
// Trading is INK's own box (InkTradeBox); a token paired with a coin that ETH does not reach gets the shared TradePanel.
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { useChartRate } from "@/lib/client/useChartRate";
import { fromPadTrades } from "@/lib/inkpad/chartRows";
import { Skeleton } from "@/components/ui";
import { ArrowRight, ExternalLink, Globe, Telegram, XLogo } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import type { Trade } from "@/lib/server/read";
import type { MarketData } from "@/lib/server/marketdata";
import { isUnread, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES, type WithUnread } from "@/lib/unread";
import { readUsd } from "@/lib/usd";
import { fmtAmount, fmtBps, fmtCompact, fmtDate } from "@/lib/format";
import { inkAddr } from "@/lib/inkpad/address";
import { quotesFor, v2DexName } from "@/lib/chains";
import { inkPoolVenue } from "@/lib/inkpad/venue";
import { useInkPadFacts } from "./useInkPad";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { withBase } from "@/lib/basePath";
import { inkCoinName } from "@/lib/inkpad/coins";
import type { MarketRow } from "@/lib/inkpad/market";
import { hasVault } from "@/lib/inkpad/deployer";
import { inkLinkOk } from "@/lib/inkpad/links";
import { INKPAD } from "@/lib/inkpad/site";
import { INK_TAPE_ROWS, inkNow, inkProgressPct, inkSpot, inkTapeVolume24h, inkWindows } from "@/lib/inkpad/board";
import { inkLend } from "@/lib/inkpad/lent";
import { inkPrices } from "@/lib/inkpad/portfolio";
import { marketOf, rowsIn, together, widestJump } from "@/lib/inkpad/swap/rows";
import type { Traded } from "@/lib/inkpad/swap/client";
import { part } from "@/lib/inkpad/parts";
import { inkAddressUrl, inkApi, inkChain, inkTxUrl } from "./inkChain";
import { setInkpadTitle } from "./InkpadTheme";
import { InkChange, InkChip, InkProgress } from "./inkBits";
import { InkScene } from "./InkStage";
import { InkMaker, useInkStop } from "./InkDeployer";
import { InkTape, InkWindows } from "./InkTape";
import { InkSheetTop, InkTradeDock } from "./InkTradeDock";
import { useInkLive, useInkWays } from "./useInkLive";
import { AddToWallet, Back, CopyAddress, Fact, Figure, ICON_BTN, Notice, Price, useStays, Who, type InkKnown } from "./tokenParts";
import type { InkSeen } from "./InkAnyToken";
import { useInkBead } from "./useInkBead";

const TokenChart = dynamic(() => part(() => import("@/components/TokenChart")).then((m) => m.TokenChart), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full !rounded-[30px]" /> });
const TokenOrdersPanel = dynamic(() => part(() => import("@/components/account/MyOrders")).then((m) => m.TokenOrdersPanel), { ssr: false });
const InkBurnPanel = dynamic(() => part(() => import("./InkBurnPanel")).then((m) => m.InkBurnPanel), { ssr: false });
const InkCreatorTax = dynamic(() => part(() => import("./InkCreatorTax")).then((m) => m.InkCreatorTax), { ssr: false });
const RewardsPanel = dynamic(() => part(() => import("@/components/RewardsPanel")).then((m) => m.RewardsPanel), { ssr: false });
const InkAnyToken = dynamic(() => part(() => import("./InkAnyToken")).then((m) => m.InkAnyToken), { ssr: false, loading: () => <div className="space-y-4" aria-busy="true"><Skeleton className="h-[72px] w-full !rounded-[34px]" /><Skeleton className="h-[460px] w-full !rounded-[34px]" /></div> });
const InkTradeBox = dynamic(() => part(() => import("./InkTradeBox")).then((m) => m.InkTradeBox), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full !rounded-[30px]" /> });
const TradePanel = dynamic(() => part(() => import("@/components/TradePanel")).then((m) => m.TradePanel), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full !rounded-[30px]" /> });

export type { InkKnown } from "./tokenParts";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const TAPE = 60;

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
    const ro = new ResizeObserver(see); // (its first call comes by itself, after the layout)
    ro.observe(el);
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

/** An amount is typed, or a trade is on its way: not the moment to put another page in its place. */
const inHand = () => !!(document.getElementById("trade-amount") as HTMLInputElement | null)?.value || !!document.querySelector("#trade-panel .ink-told, #trade-panel [data-ink-stop]");

/** Any token on Ink. One that was launched here gets its own page, with what its launch says about it; every other one the
 *  page of its pools (InkAnyToken). `embedded`: shown inside the terminal, beside its token list, so the page leaves out its
 *  own way back. `known`: what the server or the list has about it already. `elsewhere`: the lists say it was not launched
 *  here. `onOpen`, `onSeen`: the terminal's. */
export function InkTokenPage({ address, embedded = false, known, elsewhere = false, row, onOpen, onSeen }: { address: string; embedded?: boolean; known?: InkKnown | null; elsewhere?: boolean; row?: MarketRow | null; onOpen?: (address: string) => void; onSeen?: (s: InkSeen) => void }) {
  const on = !!inkChain() && ADDR.test(address), [left, setLeft] = useState(elsewhere);
  const { data, error } = usePoll<{ token: TokenSummary }>(on && !elsewhere ? inkApi.token(address) : null, { every: 30_000, persist: true });
  const ours = !!data?.token, gone = on && (elsewhere || (!ours && error === "not found"));
  // (nobody has said yet whose it is: both answers are asked for at once)
  usePoll(on && !ours && !elsewhere && !known ? withBase(`/api/ink-market/${address.toLowerCase()}`) : null, { every: 30_000, persist: true });
  useEffect(() => {
    if (gone) return setLeft(true);
    if (!left || !ours) return;
    // launched here a moment ago, and the site knows it now
    if (!inHand()) return setLeft(false);
    const id = setInterval(() => { if (!inHand()) setLeft(false); }, 1_000);
    return () => clearInterval(id);
  }, [gone, left, ours]);
  return on && (left || gone) ? <InkAnyToken address={address} embedded={embedded} row={row} onOpen={onOpen} onSeen={onSeen} /> : <InkOwnToken address={address} embedded={embedded} known={known} />;
}

function InkOwnToken({ address, embedded, known }: { address: string; embedded: boolean; known?: InkKnown | null }) {
  const { address: me } = useAccount();
  const cfg = inkChain();
  const { facts } = useInkPadFacts();
  const ok = ADDR.test(address);
  const on = !!cfg && ok;
  const tq = usePoll<{ token: TokenSummary }>(on ? inkApi.token(address) : null, { every: 30_000, persist: true });
  const token = tq.data?.token ?? null;
  useInkStop(!!token && !embedded);
  const [syncing, setSyncing] = useState(false);
  const trq = usePoll<{ trades: Trade[]; syncing?: boolean; total?: number; /** the nodes have been away: true as of `asOf`, unix seconds */ stale?: boolean; asOf?: number }>(on ? inkApi.trades(address) : null, { every: syncing ? 4_000 : 30_000, persist: true });
  const mq = usePoll<{ market: MarketData | null }>(on ? inkApi.market(address) : null, { every: 30_000, persist: true });
  const market = mq.data?.market ?? null;
  useEffect(() => { setSyncing(trq.data?.syncing === true); }, [trq.data?.syncing]);

  // how it is traded, and from that where its trades are written down
  const { ways, again: rewire } = useInkWays(on ? address : null, token?.graduated);
  const markets = useMemo(() => {
    const coins = new Map((cfg ? quotesFor(cfg) : []).map((q) => [q.address.toLowerCase(), q.decimals]));
    return ways && ways.map((w) => marketOf(w, 18, (c) => coins.get(c) ?? 18));
  }, [ways, cfg]);
  // landed trades only, in the chain's own order: the site's list, and what the chain wrote down since that was made
  const { rows: live, add: addLive } = useInkLive(on ? address : null, markets);
  const { tradesAsc, total } = useMemo(() => {
    const keys = new Set<string>(), list = (trq.data?.trades ?? []).filter((t) => { const k = tradeKey(t); return !t.pending && !keys.has(k) && !!keys.add(k); }), all = together<Trade>(list, live as Trade[]);
    return { tradesAsc: all, total: Math.max(all.length, (trq.data?.total ?? 0) + all.length - list.length) };
  }, [trq.data?.trades, trq.data?.total, live]);
  const newest = useMemo(() => [...tradesAsc].reverse().slice(0, TAPE), [tradesAsc]);

  // USD: the quote asset's USD price as the payload that carries it read it; unread = figures stay in the quote asset
  const qUsd = market?.quoteUsd ?? (token && token.priceBase > 0 ? token.priceUsd / token.priceBase : 0);
  const usdRef: WithUnread | null = market ?? token;
  const qUsdRead = qUsd > 0 && !isUnread(usdRef, UNREAD_QUOTE_USD);
  // dollars for one ETH, which every trade here is paid in: the pair coin's own price where that is ETH
  const inEth = !token || /^W?ETH$/.test(token.quoteSymbol ?? "");
  const board = usePoll<{ tokens: TokenSummary[] }>(on && !inEth ? inkApi.tokens() : null, { every: 60_000, persist: true });
  const ethUsd = inEth ? (qUsdRead ? qUsd : 0) : inkPrices(board.data?.tokens ?? [], UNREAD_QUOTE_USD).ethUsd ?? 0;
  const chartQUsd = useChartRate(qUsdRead ? qUsd : 0, `${INKPAD.chainKey}:${address}`);
  const chartUsd = chartQUsd > 0;
  const chartTrades = useMemo(() => fromPadTrades(tradesAsc, chartUsd ? chartQUsd : 1, chartQUsd), [tradesAsc, chartUsd, chartQUsd]);

  const { refresh: refreshToken } = tq;
  const { refresh: refreshTrades } = trq;
  const { refresh: refreshMarket } = mq;
  const refreshAll = useCallback(() => { refreshToken(); refreshTrades(); refreshMarket(); }, [refreshToken, refreshTrades, refreshMarket]);
  // somebody's trade landed: what it moved (the curve, the holders, the liquidity) is read soon after, not with the next poll
  const due = useRef<ReturnType<typeof setTimeout> | null>(null), asked = useRef(0), landed = live.length;
  useEffect(() => {
    if (!landed || due.current) return;
    due.current = setTimeout(() => { due.current = null; asked.current = Date.now(); refreshToken(); refreshMarket(); }, Math.max(1_500, asked.current + 10_000 - Date.now()));
  }, [landed, refreshToken, refreshMarket]);
  useEffect(() => () => { if (due.current) clearTimeout(due.current); }, []);
  // the viewer's own trade landed (the trade box calls this after its receipt): it is listed out of that receipt at once, and
  // the figures around it are read again now and shortly after. One that was paid from another chain comes with the feed above.
  const [tradeTick, setTradeTick] = useState(0);
  const onTraded = useCallback((t?: Traded | null) => {
    setTradeTick((n) => n + 1);
    if (t && markets) addLive(rowsIn({ hash: t.hash, from: t.who, time: t.time, logs: t.receipt.logs as never }, address, markets, new Set([t.receipt.to ?? ""].map((a) => a.toLowerCase()))));
    refreshAll();
    setTimeout(refreshAll, 1_500);
    setTimeout(refreshAll, 4_000);
    setTimeout(refreshAll, 10_000);
  }, [refreshAll, address, markets, addLive]);

  const symbol = token?.symbol ?? "";
  useEffect(() => {
    if (symbol) setInkpadTitle(`$${symbol} on ${INKPAD.name}`);
    return () => setInkpadTitle("");
  }, [symbol]);

  // "now" for the look-back windows: set after mount, then every 30 s
  const [clock, setClock] = useState(0);
  useEffect(() => {
    setClock(Math.floor(Date.now() / 1000));
    const id = setInterval(() => setClock(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);
  const now = inkNow(clock, tradesAsc);
  const day = market && !isUnread(market, UNREAD_TRADES) ? market : null;
  // (a list of 2,000 trades does not always hold the whole day: the day itself is then as the server counted it)
  const windows = useMemo(() => (now > 0 && trq.data ? inkWindows(tradesAsc, now, day && { buys: day.buys24h, sells: day.sells24h, changePct: day.priceChange24hPct }) : null), [tradesAsc, now, trq.data, day]);
  // the price shown: the token's own read, or the newest landed trade's when that is the later news (lib/inkpad/board.ts)
  const spot = useMemo(() => inkSpot(token?.priceBase, tradesAsc, now), [token?.priceBase, tradesAsc, now]);

  // how restless the price has been in the last minute, for the trade box's Auto slippage
  const stir = useMemo(() => widestJump(tradesAsc, now - 60, me), [tradesAsc, now, me]);

  // what this page has read goes to the lists around it too, so they never show an older figure beside it
  const change24 = windows?.find((w) => w.k === "24H")?.changePct ?? null;
  const tapeVol = inkTapeVolume24h(tradesAsc, now);
  // the trades read lists every trade of the last 24 h (up to 2,000): once it is in, a day without one is a read $0
  const tapeRead = !!trq.data && !syncing && now > 0 && tradesAsc.length < INK_TAPE_ROWS;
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
  const setSide = useStays();
  const shown = token?.address ?? known?.address ?? address;
  const copyBtn = <CopyAddress key="copy" address={shown} />;

  if (!cfg) return null;
  if (!ok) return <Notice title="That is not a token address.">A {INKPAD.chainLabel} token address is 0x followed by 40 characters.</Notice>;
  if (!token) {
    return (
      <div className="space-y-4" aria-busy="true">
        {embedded ? null : <Back />}
        {tq.error ? <p role="alert" className="text-[12.5px] text-mut">Could not read this token from {INKPAD.chainLabel} just now. Retrying.</p> : null}
        {known ? (
          <header key="head" className="lq-card lq-tk" data-wet="0" data-ink-known>
            <div className="lq-tk-in">
              <Who t={known} inside={embedded} />
              <div className="lq-num shrink-0 text-right text-[22px] leading-none [grid-area:price] sm:text-[40px]" aria-hidden>-</div>
              <div className="flex flex-wrap items-center gap-x-1 gap-y-2 sm:gap-x-1.5 [grid-area:acts]">{copyBtn}</div>
              <div className="lq-figs [grid-area:figs]">{["Market cap", "Liquidity", "Volume 24h", "Holders", "Trades"].map((k) => <Figure key={k} k={k} v="-" />)}</div>
            </div>
          </header>
        ) : <Skeleton className="h-[72px] w-full !rounded-[34px]" />}
        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_312px]"><Skeleton className="h-[460px] !rounded-[34px]" /><Skeleton className="h-[460px] !rounded-[34px]" /></div>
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
  const launched = !!me && me.toLowerCase() === (token.creator ?? "").toLowerCase();
  const coinDecimals = quotesFor(cfg).find((q) => q.address.toLowerCase() === (token.quote ?? "").toLowerCase())?.decimals ?? 18;
  const links = (["website", "twitter", "telegram"] as const).map((k) => ({ k, url: token.socials?.[k] })).filter((l): l is { k: "website" | "twitter" | "telegram"; url: string } => typeof l.url === "string" && inkLinkOk(l.k, l.url));
  const linkName = { website: "Website", twitter: "X", telegram: "Telegram" } as const;
  // 24 h price move: from the landed trades, the same source as the windows below; nothing when none landed in 24 h
  const tabs: [typeof tab, string, string][] = [["trades", "Trades", trq.data ? fmtCompact(total) : "-"], ...(me ? [["yours", "Yours", trq.data ? fmtCompact(mine.length) : "-"] as [typeof tab, string, string]] : []), ["holders", "Holders", holders]];

  return (
    <div className="space-y-4" data-ink-token={token.address}>
      {embedded ? null : <Back />}

      <header key="head" className="lq-card lq-tk" data-wet="0">
        <div className="lq-tk-in">
          <Who t={token} inside={embedded}>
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
            <AddToWallet address={token.address} symbol={token.symbol} image={typeof window !== "undefined" ? `${window.location.origin}${withBase(`/api/ink-token/${token.address}/logo`)}` : undefined} />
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
          <InkWindows windows={windows} />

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
              {syncing || (!trq.data && newest.length > 0) ? <span className="text-[12px] text-mut">Reading history</span> : trq.data?.stale && trq.data.asOf ? <span role="status" className="text-[12.5px] text-warn" data-ink-late>As of {fmtDate(trq.data.asOf, { time: true })}. Reading again</span> : null}
            </div>
            {tab === "holders" ? (
              !market || isUnread(market, UNREAD_HOLDERS) ? <p className="mt-4 text-[13px] text-mut">The holders could not be read just now. Retrying.</p>
              : market.topHolders.length === 0 ? <p className="mt-4 text-[13px] text-mut">No wallet holds this token yet.</p> : (<>
                <InkScene className="lq-bubbles" eager make={(e) => e.holdScene(() => shares.current)}>
                  {market.topHolders.slice(0, 12).map((h, i) => <b key={i} data-pin={`h${i}`} className="lq-num text-[17px]">{i + 1}</b>)}
                </InkScene>
                <ol className="mt-3 grid gap-[5px]" data-ink-holders>
                  {market.topHolders.map((h, i) => {
                    const url = inkAddressUrl(cfg, h.address);
                    const tag = me && h.address.toLowerCase() === me.toLowerCase() ? "You" : h.address.toLowerCase() === (token.creator ?? "").toLowerCase() ? "Creator" : "";
                    return (
                      <li key={h.address} className="ink-holder" style={{ "--pour": `${Math.min(100, Math.max(0, h.pct))}%` } as CSSProperties}>
                        <span className="num ink-holder-n">{i + 1}</span>
                        {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="num text-fg/90 hover:text-acc">{inkAddr(h.address)}</a> : <span className="num text-fg/90">{inkAddr(h.address)}</span>}
                        {tag ? <InkChip tone="acc">{tag}</InkChip> : null}
                        <span className="num ml-auto shrink-0 text-right font-semibold text-fg">{h.pct >= 0.01 ? `${h.pct.toFixed(2)}%` : h.pct > 0 ? "<0.01%" : "0%"}</span>
                      </li>
                    );
                  })}
                </ol>
              </>)
            ) : !trq.data && !(tab === "yours" ? mine : newest).length ? (
              trq.error ? <p role="alert" className="mt-4 text-[13px] text-mut">The trade history could not be read just now. Retrying.</p> : <div className="mt-4 space-y-2">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[46px] !rounded-full" />)}</div>
            ) : (tab === "yours" ? mine : newest).length === 0 ? (
              <p className="mt-4 text-[13px] text-mut">{tab === "yours" ? "This wallet has no recent trade in this token." : "No trade has landed yet."}</p>
            ) : (
              <InkTape symbol={token.symbol} worth={tradeValue} me={me} creator={token.creator} since={firstRead.current} txUrl={(h) => inkTxUrl(cfg, h)} whoUrl={(w) => inkAddressUrl(cfg, w)}
                rows={(tab === "yours" ? mine : newest).map((x) => ({ key: tradeKey(x), time: x.time, side: x.side, tokens: x.tokenAmount, base: x.baseAmount, trader: x.trader, txHash: x.txHash }))} />
            )}
          </section>
        </div>

        <aside ref={setSide} className="ink-side contents [&>*]:order-3 md:block md:min-w-0 md:space-y-4">
          <div className="!order-2"><div id="ink-trade" className="trade-panel">
            <InkSheetTop address={token.address} symbol={token.symbol} logo={token.logo} price={price.text} change={change24} />
            {ways && !ways.length ? <TradePanel token={token.address} symbol={token.symbol} quoteSymbol={token.quoteSymbol} priceBase={spot} taxBps={token.taxBps} onDone={onTraded} quick={false} antiSnipe={token.antiSnipeQuote} quoteUsd={qUsdRead ? qUsd : 0} />
              : <InkTradeBox key={token.address} token={token.address as Address} symbol={token.symbol} supply={1_000_000_000} price={ethUsd > 0 ? (spot * (qUsdRead ? qUsd : 0)) / ethUsd : 0} ethUsd={ethUsd} ways={ways} own taxBps={token.taxBps} antiSnipe={token.antiSnipeQuote} stirBps={stir} onDone={onTraded} onGone={rewire} />}
          </div></div>
          {launched ? <InkMaker t={token} /> : <Link href={`${INKPAD.home}/bundle?token=${token.address}`} prefetch={false} className="ink-card !order-2 flex min-h-[48px] items-center justify-between gap-3 !rounded-full px-5 py-2.5 text-[13px]" data-ink-bundle-link>
            <span><span className="font-semibold text-fg">Bundle ${token.symbol}</span><span className="block text-[11.5px] text-mut">Buy and sell from many of your wallets at once</span></span>
            <ArrowRight aria-hidden size={18} className="shrink-0 text-mut" />
          </Link>}

          {/* this wallet's resting orders on the token (stop-loss, take-profit, limit): armed in the trade box, signed
              by the wallet when they trigger; the alert itself comes from the layout's OrderAlerts */}
          {LIVE_ORDERS_ENABLED && me ? <div data-ink-orders><TokenOrdersPanel maker={me} token={token.address} symbol={token.symbol} /></div> : null}

          {/* a launch that shares its creator tax has a rewards contract: holders claim here, anyone can share out what is pending */}
          {hasVault(token) && (
            <div id="creator-tax" className="scroll-mt-24" data-ink-rewards><RewardsPanel vault={token.vault} quoteSymbol={inkCoinName(token.quoteSymbol)} quoteDecimals={coinDecimals} onDone={refreshAll} /></div>
          )}
          {/* the tax of buys that the pool still keeps for a creator (or for this wallet, where it is another's) */}
          {token.taxBps > 0 && (
            <div {...(hasVault(token) ? {} : { id: "creator-tax" })} className="scroll-mt-24 empty:hidden"><InkCreatorTax token={token.address} symbol={token.symbol} quoteSymbol={inkCoinName(token.quoteSymbol)} quoteDecimals={coinDecimals} tick={tradeTick} own={launched && !hasVault(token)} onDone={refreshAll} /></div>
          )}
          {hasVault(token) && (
            <div id="buyback" className="scroll-mt-24 empty:hidden"><InkBurnPanel token={token.address} vault={token.vault} symbol={token.symbol} quoteSymbol={inkCoinName(token.quoteSymbol)} quoteDecimals={coinDecimals} priceBase={spot} onDone={refreshAll} /></div>
          )}

          <section className="card !order-5 space-y-3.5 p-5" aria-label="Market">
            {pct !== null
              ? <InkProgress pct={pct} label={`${pct}%`} symbol={token.symbol} />
              : <p className="text-[13px] text-fg/90">Trading on {venue}.</p>}
            <dl className="space-y-2.5">
              <Fact k="Creator tax">{fmtBps(token.taxBps)}</Fact>
              <Fact k="Creator">{creatorUrl ? <a href={creatorUrl} target="_blank" rel="noopener noreferrer" className="tap hover:text-acc">{inkAddr(token.creator)}</a> : inkAddr(token.creator) || "-"}</Fact>
              <Fact k="Launched"><span data-ink-launched>{token.createdAt > 0 ? fmtDate(token.createdAt, { time: true }) : "-"}</span></Fact>
            </dl>
          </section>
        </aside>
      </div>
      <InkTradeDock symbol={token.symbol} price={price.text} change={change24} landed={tradeTick} />
    </div>
  );
}
