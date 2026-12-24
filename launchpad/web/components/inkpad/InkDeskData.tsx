"use client";
// The token on INK Launcher's desk, beside the wallets that trade it (components/bundle/MultiChainBundle.tsx, `only`): its figures,
// the chart with their trades marked, every trade there was, and everybody who has the token or had it. All of it is what the site
// reads anyway: the market and the whole list of trades (lib/client/bundle/deskFeed.ts, one record with the desk's own sums) and
// the balances (app/api/ink-token/[address]/holders). What a wallet made is worked out from those here (lib/inkpad/holderBook.ts).
// A figure that did not read is "-".
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useAccount } from "wagmi";
import { Close } from "@/components/icons";
import { Skeleton } from "@/components/ui";
import { withBase } from "@/lib/basePath";
import { deskFeed } from "@/lib/client/bundle/deskFeed";
import { useChartRate } from "@/lib/client/useChartRate";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { fmtAmount, fmtCompact, fmtPct, fmtUsdCompact } from "@/lib/format";
import { inkAddr } from "@/lib/inkpad/address";
import { INK_DAY_S, inkNow, inkSpan, inkSpot } from "@/lib/inkpad/board";
import { fromPadTrades } from "@/lib/inkpad/chartRows";
import { INK_SUPPLY, inkBooks, inkCrowd, inkFor, inkHas, inkHolder, inkHoldersCsv, inkRanked, inkSpread, inkSums, type InkHeld, type InkRank } from "@/lib/inkpad/holderBook";
import { part } from "@/lib/inkpad/parts";
import { INKPAD } from "@/lib/inkpad/site";
import type { MarketData } from "@/lib/server/marketdata";
import type { Trade } from "@/lib/server/read";
import { isUnread, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES } from "@/lib/unread";
import { readUsd } from "@/lib/usd";
import { inkAddressUrl, inkChain, inkTxUrl } from "./inkChain";
import { inkAgo, InkChange } from "./inkBits";
import { DeskCells, deskEth, DeskFig, DeskHead, DeskLook, deskPlus, deskTone, deskUsd, DeskWho } from "./InkDeskWallets";
import { InkTape } from "./InkTape";
import { useInkBead } from "./useInkBead";

const TokenChart = dynamic(() => part(() => import("@/components/TokenChart")).then((m) => m.TokenChart), { ssr: false, loading: () => <Skeleton className="h-[460px] w-full !rounded-[28px]" /> });

/** As many rows stand there at first, and as many more come with a press. */
const ROWS = 20, MORE = 50;
/** The balances are read again after this long while somebody looks at them; after a refusal sooner. */
const HELD_MS = 60_000, AGAIN_MS = 12_000;
const NONE: readonly Trade[] = [];
type Whose = "all" | "mine" | "others";
const WHOSE: readonly (readonly [Whose, string])[] = [["all", "All"], ["mine", "Mine"], ["others", "Others"]];
const RANKS: readonly (readonly [InkRank, string])[] = [["largest", "Largest"], ["winners", "In profit"], ["losers", "At a loss"], ["newest", "Newest"], ["longest", "Longest"], ["left", "Sold out"]];
const HEAD = [["who", "Wallet"], ["tok", "Tokens"], ["time", "Held for"], ["buy", "Bought"], ["sell", "Sold"], ["entry", "Entry"], ["pl", "P&L"]] as const;

type Held = InkHeld & { creator?: string };
/** Who holds the token: read once when the desk opens, and again and again while the list is looked at. */
function useHeld(token: string, looked: boolean): { held: Held | null; off: boolean } {
  const [held, setHeld] = useState<Held | null>(null), [off, setOff] = useState(false), next = useRef(0), here = useRef(true);
  const due = useCallback(() => {
    if (Date.now() < next.current) return;
    next.current = Date.now() + HELD_MS - 1_000;
    void fetch(withBase(`/api/ink-token/${token}/holders`), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((d: Held | null) => {
      if (!here.current) return;
      const ok = Array.isArray(d?.rows);
      setOff(!ok);
      if (ok) setHeld(d); else next.current = Date.now() + AGAIN_MS - 1_000;
    });
  }, [token]);
  useEffect(() => { here.current = true; due(); return () => { here.current = false; }; }, [due]);
  useEffect(() => { if (!looked) return; due(); return visiblePoll(due, AGAIN_MS); }, [looked, due]);
  return { held, off };
}

/** Choices beside each other, of which one holds. */
function Picks<K extends string>({ name, all, on, onPick, of }: { name: string; all: readonly (readonly [K, string])[]; on: K | null; onPick: (k: K) => void; of?: string }) {
  return <div className="ink-dk-picks" role="group" aria-label={name}>{all.map(([k, text]) => <button key={k} type="button" className="ink-pick px-3.5" aria-pressed={on === k} onClick={() => onPick(k)} {...(of ? { [of]: k } : {})}>{text}</button>)}</div>;
}

/** `wallets`: the desk's, in its order (W1, W2). `look`: the one whose trades are shown. */
export function InkDeskData({ token, symbol, wallets, look, onLook }: { token: string; symbol: string; wallets: readonly string[]; look: string | null; onLook: (address: string | null) => void }) {
  const cfg = inkChain(), me = useAccount().address?.toLowerCase();
  const [market, setMarket] = useState<MarketData | null>(null), [trades, setTrades] = useState<readonly Trade[] | null>(null), [late, setLate] = useState(false);
  useEffect(() => deskFeed(INKPAD.chainKey, token, 6_000, (said) => {
    if (said.market) setMarket(said.market as MarketData);
    if (said.trades) setTrades(said.trades as Trade[]);
  }).stop, [token]);
  useEffect(() => { if (trades) return; const t = setTimeout(() => setLate(true), AGAIN_MS); return () => clearTimeout(t); }, [trades]);
  const [tab, setTab] = useState<"trades" | "holders">("trades"), { held, off } = useHeld(token, tab === "holders"), creator = held?.creator;
  const [clock, setClock] = useState(0);
  useEffect(() => { const tick = () => setClock(Math.floor(Date.now() / 1000)); tick(); const id = setInterval(tick, 30_000); return () => clearInterval(id); }, []);

  // the desk's wallets by their numbers, and with the connected one all that are mine
  const list = wallets.join().toLowerCase();
  const { desk, own, names } = useMemo(() => {
    const all = list ? list.split(",") : [];
    return { desk: new Set(all), own: new Set(me ? [...all, me] : all), names: new Map(all.map((a, i) => [a, `W${i + 1}`])) };
  }, [list, me]);
  const nameOf = (a: string) => names.get(a) ?? (a === me ? "You" : a === creator ? "Creator" : ""), called = (a: string) => [names.get(a.toLowerCase()), inkAddr(a)].filter(Boolean).join(" ");

  const tape = trades ?? NONE, now = inkNow(clock, tape), spot = useMemo(() => inkSpot(market?.priceBase, tape, now), [market, tape, now]);
  const qUsd = market && !isUnread(market, UNREAD_QUOTE_USD) && market.quoteUsd > 0 ? market.quoteUsd : 0;
  const books = useMemo(() => inkBooks(tape, desk), [tape, desk]), crowd = useMemo(() => (held && trades ? inkCrowd(held, trades, books, spot) : null), [held, trades, books, spot]);

  // ── the figures
  const day = useMemo(() => (trades && now > 0 ? inkSpan(trades, now - INK_DAY_S, now + 60) : null), [trades, now]) ?? (market && !isUnread(market, UNREAD_TRADES) ? { buys: market.buys24h, sells: market.sells24h, volumeBase: 0, changePct: market.priceChange24hPct } : null);
  const usd = (base: number, more?: { kind?: "price"; source?: string }) => readUsd({ data: market, usd: base * (market?.quoteUsd ?? 0), base, quoteSymbol: "ETH", rate: market?.quoteUsd, pendingText: "-", ...more });
  const cap = usd(spot * INK_SUPPLY), price = usd(spot, { kind: "price" }), pool = usd(market?.liquidityBase ?? 0, { source: UNREAD_LIQUIDITY }), turned = usd(Math.max(day?.volumeBase ?? 0, market?.volume24hBase ?? 0), { source: trades ? undefined : UNREAD_TRADES });
  const whole = useMemo(() => (crowd && held ? inkSpread(crowd, held, now) : null), [crowd, held, now]), counted = market && !isUnread(market, UNREAD_HOLDERS) ? market : null;
  const holders = whole?.holders ?? counted?.holders ?? null, top10 = whole?.top10 ?? counted?.topHolders?.slice(0, 10).reduce((a, h) => a + h.pct, 0) ?? null;

  // ── the chart
  const rate = useChartRate(qUsd, `${INKPAD.chainKey}:${token}`), inUsd = rate > 0;
  const drawn = useMemo(() => fromPadTrades(tape, inUsd ? rate : 1, rate), [tape, inUsd, rate]);
  const traded = useMemo(() => tape.some((t) => own.has((t.trader ?? "").toLowerCase())), [tape, own]);

  // ── the lists: whose, and of those which
  const [whose, setWhose] = useState<Whose>("all"), [side, setSide] = useState<"buy" | "sell" | null>(null), [rank, setRank] = useState<InkRank>("largest"), [rows, setRows] = useState(ROWS);
  const isOf = useCallback((a?: string | null) => whose === "all" || own.has((a ?? "").toLowerCase()) === (whose === "mine"), [whose, own]);
  const lists = useRef<HTMLElement | null>(null), bead = useInkBead(), at = look?.toLowerCase() ?? null;
  const turn = (to: () => void) => { to(); setRows(ROWS); };
  // (a wallet was pressed, here or in the desk's own list: its trades come into view)
  useEffect(() => {
    if (!look) return;
    setTab("trades"); setSide(null); setRows(ROWS);
    lists.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }, [look]);
  const shown = useMemo(() => [...tape].reverse().filter((t) => (at ? (t.trader ?? "").toLowerCase() === at : isOf(t.trader)) && (!side || t.side === side)), [tape, at, isOf, side]);
  const group = useMemo(() => crowd?.filter((h) => isOf(h.address)) ?? null, [crowd, isOf]);
  const sums = useMemo(() => group && inkSums(group, now), [group, now]);
  // (a list that has only the largest wallets still says how many there are; mine are not among the others)
  const spread = useMemo(() => group && crowd && held && inkSpread(group, whose === "all" ? held : { ...held, count: whose === "mine" ? 0 : held.count - crowd.filter((h) => inkHas(h) && own.has(h.address)).length }, now), [group, crowd, held, whose, own, now]);
  const ranked = useMemo(() => group && inkRanked(group, rank), [group, rank]);
  const one = at ? crowd?.find((h) => h.address === at) ?? (books.has(at) ? inkHolder(at, null, books.get(at)!, spot) : null) : null;
  // (when this page was opened: a trade that lands from then on pours into the list)
  const first = useRef(0);
  if (!first.current && trades) first.current = trades[trades.length - 1]?.time ?? 1;
  const save = () => {
    const file = URL.createObjectURL(new Blob([inkHoldersCsv(ranked ?? [], "ETH", nameOf)], { type: "text/csv" })), a = document.createElement("a");
    a.href = file; a.download = `holders-${symbol.toLowerCase().replace(/[^\w-]+/g, "") || "token"}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(file), 60_000);
  };

  const url = (a: string) => inkAddressUrl(cfg, a), money = (n: number | null | undefined) => (n === null || n === undefined ? "-" : qUsd > 0 ? deskUsd(n * qUsd) : `${deskEth(n)} ETH`), eth = (n?: number | null) => (n === null || n === undefined || !(qUsd > 0) ? null : `${deskEth(n)} ETH`);
  const gain = (n?: number | null) => (n === null || n === undefined ? "-" : deskPlus(n, money(n))), known = sums && sums.known > 0 ? sums : null, share = (n?: number | null) => (n === null || n === undefined ? "-" : fmtPct(n));
  const left = (tab === "trades" ? shown.length : ranked?.length ?? 0) - rows;
  return (
    <div className="space-y-4" data-ink-desk-data={token}>
      <section className="card ink-dk p-2.5 sm:p-3" aria-label="Market">
        <dl className="ink-dk-figs" data-of="market">
          <DeskFig k="Market cap" v={spot > 0 ? cap.text : "-"} title={cap.title || undefined} />
          <DeskFig k="24h" v={<InkChange pct={day?.changePct ?? null} dash />} />
          <DeskFig k="Price" v={spot > 0 ? price.text : "-"} title={price.title || undefined} />
          <DeskFig k="Liquidity" v={pool.text} title={pool.title || undefined} />
          <DeskFig k="Volume 24h" v={turned.text} title={turned.title || undefined} />
          <DeskFig k="Holders" v={holders === null ? "-" : fmtCompact(holders)} />
          <DeskFig k="Top 10" v={share(top10)} />
          <DeskFig k="Trades 24h" title="Buys / sells" v={day ? <><span className="text-up">{fmtCompact(day.buys)}<span className="sr-only"> buys</span></span> / <span className="text-down">{fmtCompact(day.sells)}<span className="sr-only"> sells</span></span></> : "-"} />
        </dl>
      </section>

      <section id="ink-desk-chart" className="card ink-dk-part overflow-hidden p-2 sm:p-3" aria-label="Price chart">
        <TokenChart trades={drawn} usd={inUsd} chainId={cfg?.chainId ?? INKPAD.chainId} pool="" token={token} hasPool={false} spotUsd={inUsd ? spot * rate : 0} spotBase={spot} creator={creator} supply={INK_SUPPLY}
          quote={inUsd ? { symbol: "ETH", usd: rate } : null} padCandles={{ chain: INKPAD.chainKey, k: inUsd ? rate : 1 }} dev={own} slim />
        {traded ? <p className="ink-dk-marks"><i data-side="buy" aria-hidden />Your buys<i data-side="sell" aria-hidden />Your sells</p> : null}
      </section>

      <section ref={lists} className="card ink-dk ink-dk-part p-3.5 sm:p-5" aria-label="Trades and holders" data-desk-lists={tab}>
        <div ref={bead} className="lq-pick lq-pick-tabs" role="group" aria-label="Show" style={{ "--n": 2, "--at": tab === "trades" ? 0 : 1 } as React.CSSProperties}>
          {([["trades", "Trades", trades?.length], ["holders", "Holders", holders]] as const).map(([k, text, n]) => (
            <button key={k} type="button" aria-pressed={tab === k} onClick={() => turn(() => setTab(k))} data-desk-tab={k}>{text} <span className="num ml-1 text-[12px] font-medium opacity-[0.82]">{n === null || n === undefined ? "-" : fmtCompact(n)}</span></button>
          ))}
        </div>
        <div className="ink-dk-filters">
          {tab === "trades" && look ? <button type="button" className="ink-pick ink-dk-one px-3.5" aria-pressed="true" aria-label={`${called(look)}: show all trades again`} onClick={() => turn(() => onLook(null))} data-desk-all><span className="num">{called(look)}</span><Close size={14} /></button> : <Picks name="Whose" all={WHOSE} on={whose} onPick={(k) => turn(() => setWhose(k))} of="data-desk-whose" />}
          {tab === "holders" ? <button type="button" className="ink-pick ink-dk-save px-4" disabled={!ranked?.length} onClick={save} data-desk-save>Download</button> : null}
          {tab === "trades" ? <Picks name="Side" all={[["buy", "Buys"], ["sell", "Sells"]]} on={side} onPick={(k) => turn(() => setSide(side === k ? null : k))} of="data-desk-side" /> : <Picks name="Which" all={RANKS} on={rank} onPick={(k) => turn(() => setRank(k))} of="data-desk-rank" />}
        </div>

        {tab === "trades" ? (<>
          {one ? (
            <div className="ink-dk-row mt-3" data-desk-look-at={one.address}>
              <DeskWho name={names.get(one.address)} address={one.address} url={url(one.address)} h={one} tag={one.address === me ? "You" : one.address === creator ? "Creator" : undefined} />
              <DeskCells h={one} symbol={symbol} usd={qUsd} read time={{ k: "Held", v: inkHas(one) && one.book?.since ? inkFor(now - one.book.since) : "-" }} />
            </div>
          ) : null}
          {!trades ? (late ? <p role="alert" className="mt-4 text-[13px] text-mut">The trades could not be read just now. Retrying.</p> : <div className="mt-4 space-y-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[46px] !rounded-full" />)}</div>)
            : !shown.length ? <p className="mt-4 text-[13px] text-mut" data-desk-none>{!tape.length ? "No trade has landed yet." : side ? `No ${side === "buy" ? "buys" : "sells"} yet.` : look ? "This wallet has not traded yet." : whose === "mine" ? "Your wallets have not traded yet." : "Nobody else has traded yet."}</p>
            : <InkTape symbol={symbol} rows={shown.slice(0, rows).map((t) => ({ key: `${t.txHash}:${t.trader}:${t.side}:${t.tokenAmount}`, time: t.time, side: t.side, tokens: t.tokenAmount, base: t.baseAmount, trader: t.trader, txHash: t.txHash, cap: t.priceBase > 0 && qUsd > 0 ? fmtUsdCompact(t.priceBase * INK_SUPPLY * qUsd) : "-" }))}
                worth={(n) => (qUsd > 0 ? deskUsd(n * qUsd) : "-")} coin={(n) => fmtAmount(n)} me={me} creator={creator} names={names} since={first.current} txUrl={(h) => inkTxUrl(cfg, h)} whoUrl={url} />}
        </>) : !ranked || !spread || !sums ? (
          off || late ? <p role="alert" className="mt-4 text-[13px] text-mut">The holders could not be read just now. Retrying.</p> : <div className="mt-4 space-y-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[46px] !rounded-full" />)}</div>
        ) : (<>
          <dl className="ink-dk-figs mt-3" data-of="holders" data-desk-group={whose}>
            <DeskFig k="Holders" v={fmtCompact(spread.holders)} />
            <DeskFig k="New in 24h" v={fmtCompact(spread.fresh)} />
            <DeskFig k="Sold out" v={fmtCompact(spread.left)} />
            <DeskFig k="Came back" v={fmtCompact(spread.back)} />
            <DeskFig k="Top 10" v={share(spread.top10)} />
            <DeskFig k="Top 50" v={share(spread.top50)} />
            <DeskFig k="Invested" v={money(sums.paid)} sub={eth(sums.paid)} />
            <DeskFig k="Realized" tone={deskTone(known?.made ?? null)} v={gain(known?.made)} sub={eth(known?.made)} />
            <DeskFig k="Unrealized" tone={deskTone(known?.open ?? null)} v={gain(known?.open)} sub={eth(known?.open)} />
            <DeskFig k="Total P&L" tone={deskTone(known?.total ?? null)} v={gain(known?.total)} sub={known?.pct === null || known?.pct === undefined ? null : fmtPct(known.pct, { sign: true })} />
            <DeskFig k="In profit" v={known ? `${known.up} of ${known.known}` : "-"} />
            <DeskFig k="Median hold" v={inkFor(sums.since)} />
          </dl>
          {ranked.length ? <div className="mt-3">
            <DeskHead of={rank === "left" ? HEAD.map(([c, text]) => [c, c === "time" ? "Left" : text]) : HEAD} />
            <ol className="ink-dk-rows" data-desk-holders={rank}>
              {ranked.slice(0, rows).map((h, i) => (
                <li key={h.address} className="ink-dk-row" data-own={own.has(h.address) ? "" : undefined}>
                  <span data-c="lead" className="num">{i + 1}</span>
                  <DeskWho name={names.get(h.address)} address={h.address} url={url(h.address)} h={h} tag={h.address === me ? "You" : h.address === creator ? "Creator" : undefined} />
                  <DeskCells h={h} symbol={symbol} usd={qUsd} read time={rank === "left" ? { k: "Left", v: inkAgo(h.book!.last) } : { k: "Held", v: inkHas(h) && h.book?.since ? inkFor(now - h.book.since) : "-" }} />
                  {/* (a press here always shows them, also those that are open behind the other tab) */}
                  <DeskLook address={h.address} of={called(h.address)} look={null} onLook={(a) => { setTab("trades"); setRows(ROWS); onLook(a); }} />
                </li>
              ))}
            </ol>
          </div> : <p className="mt-4 text-[13px] text-mut" data-desk-none>No wallet is on this list yet.</p>}
          {held?.cut && left <= 0 ? <p className="mt-3 text-[12.5px] text-mut">The largest {fmtCompact(held.rows.length)} of {fmtCompact(held.count)} are listed.</p> : null}
        </>)}
        {left > 0 && (tab === "holders" || trades) ? <button type="button" className="ink-pick mt-3 w-full" onClick={() => setRows(rows + MORE)} data-desk-more={left}>Load more <span className="num opacity-[0.82]">{fmtCompact(left)}</span></button> : null}
      </section>
    </div>
  );
}
