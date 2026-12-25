"use client";
// The page of a token on Ink that was not launched here: its price, chart and trades, and INK's trade box. The same page as
// for a token of our own (InkTokenPage) as far as the same is known about it; what only its launch site knows (its creator,
// its tax) is not made up.
//
// Before its Buy button works the token was bought AND sold again on the chain by simulation (useInkTrials). A token that
// cannot be sold is said to be one, and buying it is off.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { useChartRate } from "@/lib/client/useChartRate";
import { fromPadTrades } from "@/lib/inkpad/chartRows";
import { Skeleton } from "@/components/ui";
import { ArrowRight, ExternalLink, Globe, Info, Telegram, XLogo } from "@/components/icons";
import { fmtCompact, fmtDate, fmtUsd, fmtUsdCompact } from "@/lib/format";
import { inkAddr } from "@/lib/inkpad/address";
import { withBase } from "@/lib/basePath";
import { inkNow } from "@/lib/inkpad/board";
import { noteTraded } from "@/lib/inkpad/held";
import { isPicture, pictureAt, type MarketRow } from "@/lib/inkpad/market";
import { inkLinkOk } from "@/lib/inkpad/links";
import { INKPAD } from "@/lib/inkpad/site";
import { routeId, WETH, type Route } from "@/lib/inkpad/swap/route";
import { ownRow, rowsIn, widestJump } from "@/lib/inkpad/swap/rows";
import { inPool } from "@/lib/inkpad/swap/sim";
import { withoutBait, worthUsing, type Trial } from "@/lib/inkpad/swap/tried";
import { DEAR, fair } from "@/lib/inkpad/swap/works";
import type { Traded } from "@/lib/inkpad/swap/client";
import { ageOf, anyWindows, mainPriced } from "@/lib/inkpad/terminal";
import { part } from "@/lib/inkpad/parts";
import { inkAddressUrl, inkChain, inkTxUrl } from "./inkChain";
import { setInkpadTitle } from "./InkpadTheme";
import { InkChange, InkChip } from "./inkBits";
import { InkTape, InkWindows } from "./InkTape";
import { InkSheetTop, InkTradeDock } from "./InkTradeDock";
import { AddToWallet, Back, CopyAddress, Fact, Figure, ICON_BTN, Notice, Price, useStays, Who, type InkKnown } from "./tokenParts";
import { useInkBead } from "./useInkBead";
import { useDexSaid, useInkPast, useInkSenders, useInkTokenMarket, useInkTrials } from "./useInkMarket";

const TokenChart = dynamic(() => part(() => import("@/components/TokenChart")).then((m) => m.TokenChart), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full !rounded-[30px]" /> });
const InkTradeBox = dynamic(() => part(() => import("./InkTradeBox")).then((m) => m.InkTradeBox), { ssr: false, loading: () => <Skeleton className="h-[420px] w-full !rounded-[30px]" /> });

const TAPE = 60, DAY = 86_400;

/** What the page has read, for the list beside it: the two never say different things. */
export interface InkSeen { address: string; price: number; change: number | null; cap: number | null; volume: number | null }

/** Why it cannot be bought. "" = it can, or it is not known yet. `main`: where it is really traded. */
function whyNot(trials: readonly Trial[] | null, ways: number, main: { pool: string; at?: string; place: string } | null): { off: string; none: string } {
  if (!trials || trials.some(fair)) return { off: "", none: "" };
  if (!ways) return { off: "", none: "No exchange that this page trades on has a pool for it." };
  if (trials.length && trials.every((t) => t.no === "elsewhere")) return { off: "", none: "Its pool only takes trades from its own launch site." };
  // Nothing stands in any pool that this page can use: it is traded somewhere else, or somebody has taken the money out
  if (trials.length && trials.every((t) => !t.buys && t.no === "empty")) return main && !trials.some((t) => inPool(t.route, main)) ? { off: "", none: `It is traded on ${main.place}, which this page cannot reach.` } : { off: "Its pool is empty, so it cannot be bought here right now.", none: "" };
  // It buys and sells, and more than half of the money is gone after that: a pool that keeps most of every trade. Anybody can open one
  // for any token, and that is where a buy from here would end
  const left = Math.max(-1, ...trials.map((t) => (t.buys && t.back !== null ? t.back : -1)));
  if (left >= 0) return { off: `A test buy and the sale right after it lost ${left < 0.005 ? "more than 99" : Math.round((1 - left) * 100)}% of the money, so buying is off here.${main && !trials.some((t) => inPool(t.route, main)) ? ` It is traded on ${main.place}, which this page cannot reach.` : ""}`, none: "" };
  if (trials.some((t) => t.buys)) return { off: "A test sale of this token was refused, so it cannot be bought here.", none: "" };
  return { off: "A test buy of this token was refused, so it cannot be bought here right now.", none: "" };
}

function Warn({ children }: { children: React.ReactNode }) {
  return <p className="ink-told !mt-0" role="note" data-ink-warn><Info size={14} aria-hidden className="mt-0.5 shrink-0" /><span className="min-w-0 flex-1">{children}</span></p>;
}

/** `row`: what a list has about it already. `embedded`: inside the terminal; `onOpen` then opens another token there. */
export function InkAnyToken({ address, embedded = false, row, onOpen, onSeen }: { address: string; embedded?: boolean; row?: MarketRow | null; onOpen?: (address: string) => void; onSeen?: (s: InkSeen) => void }) {
  const { address: me } = useAccount();
  const cfg = inkChain(), a = address.toLowerCase(), plain = a === WETH.toLowerCase(), of = cfg && !plain ? a : null;
  const { market, error } = useInkTokenMarket(of);
  const trials = useInkTrials(market), said = useDexSaid(of);
  const past = useInkPast(market), { add } = past;
  const t = market?.row ?? row ?? null, symbol = t?.symbol ?? "", decimals = market?.decimals ?? 18, supply = market?.supply ?? 0;
  const main = market?.markets[0] ?? null, eth = market?.eth ?? 0;

  // "now" for the look-back windows: set after mount, then every 30 s
  const [clock, setClock] = useState(0);
  useEffect(() => { const on = () => setClock(Math.floor(Date.now() / 1000)); on(); const id = setInterval(on, 30_000); return () => clearInterval(id); }, []);
  const rows = past.rows, now = inkNow(clock, rows);
  const level = useMemo(() => mainPriced(rows, main?.pool), [rows, main?.pool]);

  // the price: as the server read the pools, or what a trade after that has left it at. (Trades in the token's other pools
  // do not say what it costs: its main pool does.)
  const last = useMemo(() => { for (let i = rows.length - 1; i >= 0; i--) if (!rows[i].pool || rows[i].pool === main?.pool) return rows[i]; return null; }, [rows, main?.pool]);
  const read = t?.price ?? null, newer = last && last.priceBase > 0 && eth > 0 && last.time > (market?.at ?? Infinity) ? last.priceBase * eth : null;
  const price = newer ?? read, moved = newer && read ? newer / read : 1;
  const change = t?.change === null || t?.change === undefined ? null : ((1 + t.change / 100) * moved - 1) * 100;
  // (the server gives a price and no market cap where the pools could never pay it: then the page and its chart have none either)
  const vast = !!t && t.cap === null && t.price !== null, cap = price !== null && !vast && supply > 0 ? price * supply : t?.cap ?? null;

  // the last day: counted out of the trades where they go back that far, else as DexScreener has it
  const day = useMemo(() => { const from = now - DAY; let n = 0, base = 0; for (const r of rows) if (r.time >= from) { n++; base += r.baseAmount; } return { n, usd: base * eth, whole: past.since > 0 && now > 0 && past.since <= from + 60 }; }, [rows, now, eth, past.since]);
  const told = said || (t?.volume ?? null) !== null ? Math.max(said?.volume?.h24 ?? 0, t?.volume ?? 0) : null, volume = day.whole ? Math.max(day.usd, told ?? 0) : told === null && !day.n ? null : Math.max(day.usd, told ?? 0);
  const h24 = said?.txns?.h24, many = h24 ? (h24.buys ?? 0) + (h24.sells ?? 0) : null, count = day.whole ? Math.max(day.n, many ?? 0) : many === null ? null : Math.max(day.n, many);
  const depth = said?.liquidity?.usd ?? t?.depth ?? null;
  const windows = useMemo(() => (now > 0 && (past.since > 0 || said) ? anyWindows(level, { now, since: past.since, said, day: change }) : null), [level, now, past.since, said, change]);
  const stir = useMemo(() => widestJump(level, now - 60, me), [level, now, me]);

  const seen = useRef(onSeen);
  seen.current = onSeen;
  useEffect(() => { if (price !== null && market) seen.current?.({ address: a, price, change, cap, volume }); }, [a, price, change, cap, volume, market]);

  // the chart in dollars, at one rate for ETH that stands still while the page is open. (What was traded for another coin was
  // turned into ETH at the present rate: it goes back at the same one, so a dollar pair's prices are its own to the cent.)
  const rate = useChartRate(eth, `any:${a}`);
  const chartTrades = useMemo(() => {
    const k = rate > 0 ? eth / rate : 1, others = new Set((market?.markets ?? []).filter((m) => m.rate).map((m) => m.pool));
    const flat = k === 1 || !others.size ? rows : rows.map((r) => (others.has(r.pool ?? main?.pool ?? "") ? { ...r, priceBase: r.priceBase * k, baseAmount: r.baseAmount * k } : r));
    return fromPadTrades(mainPriced(flat, main?.pool), rate || 1, rate);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the rows change whenever one of the rates does
  }, [rows, rate, main?.pool]);

  const { markets } = past, [tick, setTick] = useState(0);
  const onTraded = useCallback((x: Traded | null) => {
    setTick((n) => n + 1);
    if (x) noteTraded(a);
    if (!x || !markets) return;
    const read = rowsIn({ hash: x.hash, from: x.who, time: x.time, logs: x.receipt.logs as never }, a, markets, new Set([(x.receipt.to ?? "").toLowerCase()]));
    add(read.length ? read : ownRow(x, decimals));
  }, [a, decimals, markets, add]);

  useEffect(() => { if (symbol) setInkpadTitle(`$${symbol} on ${INKPAD.chainLabel}`); return () => setInkpadTitle(""); }, [symbol]);

  const [tab, setTab] = useState<"trades" | "yours">("trades"), bead = useInkBead(), setSide = useStays();
  const mine = useMemo(() => (me ? rows.filter((r) => r.trader === me.toLowerCase()) : []), [rows, me]);
  const shown = useMemo(() => [...(tab === "yours" ? mine : rows)].reverse().slice(0, TAPE), [tab, mine, rows]);
  const senders = useInkSenders(shown);
  const opened = useRef(0);
  if (!opened.current && rows.length) opened.current = rows[rows.length - 1].time;

  // (which pools they are counts, not the answer that says so again)
  const beside = market?.ways.map((w) => (w.via === "uni" && w.slight ? routeId(w) : "")).join("|") ?? "";
  // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  const tried = useMemo(() => trials && withoutBait(trials, market?.ways ?? [], main), [trials, main?.pool, beside]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  const offered = useMemo(() => { if (!trials || !tried) return null; const good = worthUsing(tried, main); return good.length ? good : trials.map((x) => x.route); }, [trials, tried, main?.pool]);
  const backOf = useCallback((way: Route) => trials?.find((x) => routeId(x.route) === routeId(way))?.back ?? null, [trials]);
  const no = whyNot(tried, market?.ways.length ?? 0, main), back = tried ? Math.max(-1, ...tried.map((x) => x.back ?? -1)) : -1;

  // What a trade is charged in its main pool, as the test paid it: half of what the buy and the sale right after it lost, without this
  // site's own part. Many pools state 0% here, and their own program takes 2 or 3% all the same, or the token does.
  const straight = main ? trials?.find((x) => x.back !== null && x.back > 0 && (x.route.via !== "uni" || x.route.hops.length === 1) && inPool(x.route, main)) : undefined;
  const paid = straight ? 1 - Math.sqrt(straight.back!) - 0.003 : 0, stated = !main || main.fee === null || main.fee >= 8_388_608 ? 0 : main.kind === "v2" ? 0.003 : main.fee / 1e6;

  if (!cfg) return null;
  if (plain) return <Notice title="ETH">This is what you pay with here. Look for the token you want in the terminal.</Notice>;
  if (!t) {
    if (/no token|not an address/i.test(error)) return <Notice title="There is no token at this address.">Check the address, or look for the token by its name in the terminal.</Notice>;
    return (
      <div className="space-y-4" aria-busy="true">
        {embedded ? null : <Back />}
        {error ? <p role="alert" className="text-[12.5px] text-mut">Could not read this token from {INKPAD.chainLabel} just now. Retrying.</p> : null}
        <Skeleton className="h-[72px] w-full !rounded-[34px]" />
        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_312px]"><Skeleton className="h-[460px] !rounded-[34px]" /><Skeleton className="h-[460px] !rounded-[34px]" /></div>
      </div>
    );
  }

  const pair = main ? { quote: main.symbol === "ETH" ? WETH : main.base, quoteSymbol: main.symbol } : { quote: "", quoteSymbol: "" };
  const head: InkKnown = { address: t.address, name: t.name, symbol, logo: t.image ?? undefined, ...pair } as InkKnown;
  const priceText = price === null ? "-" : fmtUsd(price), explorer = inkAddressUrl(cfg, t.address), chart = said?.url && /^https:\/\/dexscreener\.com\//.test(said.url) ? said.url : `https://dexscreener.com/ink/${main?.pool ?? t.address}`;
  const site = said?.info?.websites?.[0]?.url, links = ([["website", site], ["twitter", said?.info?.socials?.find((s) => s.type === "twitter")?.url], ["telegram", said?.info?.socials?.find((s) => s.type === "telegram")?.url]] as const).filter((l): l is readonly ["website" | "twitter" | "telegram", string] => typeof l[1] === "string" && inkLinkOk(l[0], l[1]));
  const linkName = { website: "Website", twitter: "X", telegram: "Telegram" } as const;
  const worth = (base: number) => (eth > 0 ? (base * eth < 0.01 ? "<$0.01" : fmtUsdCompact(base * eth)) : "-");
  const tabs: [typeof tab, string, string][] = [["trades", "Trades", past.since ? `${fmtCompact(rows.length)}${day.whole ? "" : "+"}` : "-"], ...(me ? [["yours", "Yours", past.since ? fmtCompact(mine.length) : "-"] as [typeof tab, string, string]] : [])];
  const twin = market?.twin ?? null;
  const box = !no.none;

  return (
    <div className="space-y-4" data-ink-token={t.address} data-ink-any>
      {embedded ? null : <Back />}

      <header key="head" className="lq-card lq-tk" data-wet="0">
        <div className="lq-tk-in">
          <Who t={head} inside={embedded}><InkChip title={`Launched on another site, not through ${INKPAD.name}`}>Launched elsewhere</InkChip></Who>
          <div className="shrink-0 text-right [grid-area:price]">
            <Price text={priceText} value={price ?? 0} />
            {change !== null ? <div className="mt-2 flex items-center justify-end gap-1.5 text-[12px] text-mut"><InkChange pct={change} className="lq-change" /> 24h</div> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2 sm:gap-x-1.5 [grid-area:acts]" data-ink-actions>
            <CopyAddress address={t.address} />
            {explorer && <a href={explorer} target="_blank" rel="noopener noreferrer" className={ICON_BTN} aria-label="View on the explorer" title="Explorer"><ExternalLink size={14} /></a>}
            <AddToWallet address={t.address} symbol={symbol} decimals={decimals} image={t.image ? (isPicture(t.image) ? pictureAt(t.image, 256) : t.image) : undefined} />
            {links.map(([k, url]) => (
              <a key={k} href={url} target="_blank" rel="noopener noreferrer nofollow ugc" className={ICON_BTN} aria-label={linkName[k]} title={`${linkName[k]} (as listed on DexScreener)`}>
                {k === "website" ? <Globe size={14} /> : k === "twitter" ? <XLogo size={13} /> : <Telegram size={14} />}
              </a>
            ))}
          </div>
          <div className="lq-figs [grid-area:figs]" data-ink-figures>
            <Figure k="Market cap" v={cap === null ? "-" : fmtUsdCompact(cap)} />
            <Figure k="Liquidity" v={depth === null ? "-" : fmtUsdCompact(depth)} />
            <Figure k="Volume 24h" v={volume === null ? "-" : fmtUsdCompact(volume)} />
            <Figure k="Trades 24h" v={count === null ? "-" : fmtCompact(count)} />
            <Figure k="Age" v={t.born && now > 0 ? ageOf(now - t.born) : "-"} title={t.born ? `First pool ${fmtDate(t.born, { time: true })}` : undefined} />
          </div>
        </div>
      </header>

      {twin ? (
        <Warn>
          Another token is called ${twin.symbol} too, with {fmtUsdCompact(twin.depth)} of liquidity ({inkAddr(twin.address)}).{" "}
          {onOpen ? <button type="button" className="tap whitespace-nowrap font-semibold underline underline-offset-2" onClick={() => onOpen(twin.address)}>Open that one</button>
            : <Link href={`${INKPAD.home}/token/${twin.address}`} prefetch={false} className="tap whitespace-nowrap font-semibold underline underline-offset-2">Open that one</Link>}
        </Warn>
      ) : null}

      <div className={clsx("flex flex-col gap-4 md:grid md:grid-cols-[minmax(0,1fr)_312px]", embedded ? "xl:grid-cols-[minmax(0,1fr)_360px]" : "lg:grid-cols-[minmax(0,1fr)_380px]")}>
        <div className="contents md:block md:min-w-0 md:space-y-4">
          <section className="card order-1 overflow-hidden p-2 sm:p-3" aria-label="Price chart">
            <TokenChart trades={chartTrades} usd={rate > 0} chainId={cfg.chainId} pool={main?.pool ?? said?.pairAddress ?? ""} token={t.address} hasPool={!!market}
              spotUsd={price ?? 0} spotBase={price !== null && eth > 0 ? price / eth : 0} supply={(!vast && supply) || undefined} quote={rate > 0 && main?.symbol === "ETH" ? { symbol: "ETH", usd: rate } : null} padCandles={null} slim pulse={tick} />
          </section>
          <InkWindows windows={windows} />
          <section className="card order-4 p-4 sm:p-5" aria-labelledby="ink-tape">
            <h2 id="ink-tape" className="sr-only">Trades</h2>
            <div ref={bead} className="lq-pick lq-pick-tabs !min-w-0 w-fit" role="group" aria-label="Show" style={{ "--n": tabs.length, "--at": Math.max(0, tabs.findIndex(([k]) => k === tab)) } as React.CSSProperties}>
              {tabs.map(([k, label, n]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)} data-ink-tape-tab={k} className="!px-4">{label} <span className="num ml-1 text-[12px] font-medium opacity-[0.82]">{n}</span></button>)}
            </div>
            {!past.since ? <div className="mt-4 space-y-2">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[46px] !rounded-full" />)}</div>
              : !shown.length ? <p className="mt-4 text-[13px] text-mut">{tab === "yours" ? "This wallet has no recent trade in this token." : day.whole ? "No trade in the last 24 hours." : "No trade has landed yet."}</p>
              : <InkTape symbol={symbol} worth={worth} me={me} since={opened.current} txUrl={(h) => inkTxUrl(cfg, h)} whoUrl={(w) => inkAddressUrl(cfg, w)}
                  rows={shown.map((x) => ({ key: `${x.txHash}|${x.side}|${x.tokenAmount}`, time: x.time, side: x.side, tokens: x.tokenAmount, base: x.baseAmount, trader: x.trader || senders.get(x.txHash), txHash: x.txHash }))} />}
          </section>
        </div>

        <aside ref={setSide} className="ink-side contents [&>*]:order-3 md:block md:min-w-0 md:space-y-4">
          {box ? (
            <div className="!order-2"><div id="ink-trade" className="trade-panel">
              <InkSheetTop address={t.address} symbol={symbol} logo={t.image ?? undefined} price={priceText} change={change} />
              <InkTradeBox key={t.address} token={t.address as Address} symbol={symbol} decimals={decimals} supply={supply} price={price !== null && eth > 0 ? price / eth : 0} ethUsd={eth} ways={offered} closed={no.off} stirBps={stir} main={main ?? undefined} back={backOf} onDone={onTraded} />
            </div></div>
          ) : (
            <section className="card !order-2 space-y-3.5 p-5" aria-label="Trade" data-ink-no-trade>
              <h2 className="text-[15px] font-semibold text-fg">${symbol} cannot be traded here</h2>
              <p className="text-[13px] leading-relaxed text-mut">{no.none}</p>
              <a href={chart} target="_blank" rel="noopener noreferrer" className="btn-ghost inline-flex min-h-[44px] items-center gap-2 px-4 text-[13px]">See where it trades <ArrowRight size={15} aria-hidden /></a>
            </section>
          )}
          {box && back > 0 && back < DEAR && !no.off ? <div className="!order-2"><Warn>A test trade lost {Math.round((1 - back) * 100)}%: that is what a buy and a sale right after it cost here.</Warn></div> : null}

          <section className="card !order-5 space-y-3.5 p-5" aria-label="Market">
            <dl className="space-y-2.5">
              <Fact k="Trades on">{main ? main.place.replace(/^a /, "A ") : "-"}</Fact>
              {paid > stated + 0.005 ? <Fact k="Fees per trade" title="What a small test trade was charged beside this site's 0.3%: by the pool, by its own program, or by the token">About {Number((paid * 100).toFixed(1))}%</Fact>
              : main && main.fee !== null ? <Fact k="Pool fee" title={main.kind === "v4" && main.fee >= 8_388_608 ? "This pool's own program sets the fee of each trade" : undefined}>{main.kind === "v2" ? "0.3%" : main.fee >= 8_388_608 ? "Varies" : `${Number((main.fee / 10_000).toFixed(4))}%`}</Fact> : null}
              {main?.loose ? <Fact k="Pool program" title="This pool runs on a program of its own, and whoever controls it can replace it at any time: its fees can rise, and sales can be stopped">Can be replaced</Fact> : null}
              <Fact k="Test trade" title="A small buy and the sale of what it brought, played through on the chain. Nothing was sent">{!trials ? "Testing" : back > 0 ? `${(back * 100).toFixed(back > 0.995 ? 0 : 1)}% came back` : no.off || no.none ? "Refused" : "-"}</Fact>
              <Fact k="Supply">{supply > 0 ? fmtCompact(supply) : "-"}</Fact>
              <Fact k="Trading since">{t.born ? fmtDate(t.born, { time: true }) : "-"}</Fact>
              <Fact k="More figures"><a href={chart} target="_blank" rel="noopener noreferrer" className="tap hover:text-acc">DexScreener</a></Fact>
            </dl>
          </section>
        </aside>
      </div>
      {box ? <InkTradeDock symbol={symbol} price={priceText} change={change} landed={tick} /> : null}
    </div>
  );
}
