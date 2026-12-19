"use client";
// STARKPad Stocks tab, route B (launchpad/docs/STOCK_ROUTE_B_DESIGN.md): S- tokens on Starknet, each one a real
// Robinhood Chain stock token locked in its collateral router. Shown only when ./gate.ts is on (the build flag
// NEXT_PUBLIC_STARKNET_STOCKS_B=1 AND a filled lib/starknet/stockRouteB.json); otherwise the tab stays "Stocks SOON".
// Trading itself also waits for the server's health answer (flag, deployment, keeper), so a half-set release shows
// the list and the proof but never a buy button that can't work.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { useT } from "@/lib/i18n/client";
import { STOCK_BALANCES_EVERY_MS, stocksAccessUrl, stocksBalancesUrl, stockBalancesStamp, stocksHealthUrl, type StocksAccess, type StocksHealth } from "@/lib/client/stocksApi";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { usMarketOpen } from "@/lib/starknet/stockRouteBSafety";
import { stocksBConfig, sStocks } from "./gate";
import { STOCKS_LP_ON } from "../stockLiquidity/gate";
import { StockRail, StockStrip, type Market } from "./StockList";
import { StockChart } from "./StockChart";
import { Positions } from "./Positions";
import { TradeBox } from "./TradeBox";
import { FastLaneSlot } from "./fast/FastLaneSlot";
import { StocksRoadmap } from "./StocksRoadmap";
import { StarkStockMark } from "./StarkStockMark";
import { FEATURED_EXTRA } from "@/lib/starknet/featuredTokens";

/** $STARKSTOCK, the stocks side's own token (lib/starknet/featuredTokens.ts): the hero links to where it trades. */
const STARKSTOCK_TOKEN = FEATURED_EXTRA.find((f) => f.symbol === "STARKSTOCK")?.token ?? "";

const ACK_KEY = "starkpad:s-stocks-ack:v1";

interface StocksFeed { stocks: { chain: string; address: string; market: Market | null }[] }

/** `closed`: the server's reason this visitor can't trade (the page decided it from the request's country, web audit
 *  M8). The API decides again on every quote and order; this only says so up front. */
/** "Signing: 4 of 4 validators are up to date." -> "4/4"; anything else (held, unknown) stays in words. */
const laneShort = (s?: string) => { const m = s?.match(/(\d+) of (\d+) /); return m ? `${m[1]}/${m[2]}` : "-"; };
/** The paused line (owner 2026-12-15: "Trading isn't open right now" on every visit during a release). A keeper that
 *  is only restarting (an update) reads as a short pause; a held lane keeps its own reason; the first answer still on
 *  its way shows nothing at all (it was "Checking the stock route..."). */
export function pausedText(h: { enabled?: boolean; deployed?: boolean; keeper?: boolean | null } | null | undefined, held: string | null): string {
  if (held && held !== "-") return held;
  if (h && h.enabled === true && h.deployed === true && h.keeper === false) return "Trading is updating: back in a few minutes. Open orders are safe and finish on their own.";
  return "Trading isn't open right now. The list and the live backing proof are open.";
}
/** Owner 2026-12-15 ("showing validators status"): the bridge's validators in plain words. `behind` = a lane the
 *  server reports as not up to date (new orders that way wait until it is); unknown is never shown as a problem. */
export function validatorStatus(lanes?: { rhsn?: string; snrh?: string }, ok?: { rhsn?: boolean | null; snrh?: boolean | null }) {
  const inS = laneShort(lanes?.rhsn), outS = laneShort(lanes?.snrh);
  const buys = ok?.rhsn === false, sales = ok?.snrh === false || buys; // a sale needs both ways
  const behind = buys || sales;
  const what = buys ? "Buys and sales" : "Sales";
  return { in: inS, out: outS, behind, known: ok?.rhsn != null || ok?.snrh != null,
    note: behind ? `${what} wait while the bridge validators catch up (usually a few minutes). Nothing is sent until they have.` : "" };
}

export function StocksBTab({ closed = null }: { closed?: string | null } = {}) {
  const { t } = useT();
  const { address } = useStarknetWallet();
  const config = stocksBConfig();
  const stocks = useMemo(() => sStocks(config), [config]);
  const [picked, setPick] = useState<string | null>(null);
  // a stock has its own link (?stock=NVDA): read once on load, kept in step without a navigation
  useEffect(() => { try { const q = new URLSearchParams(location.search).get("stock"); if (q) setPick(q.toUpperCase()); } catch { /* ignore */ } }, []);
  const setPicked = (ticker: string) => {
    setPick(ticker);
    try { const u = new URL(location.href); u.searchParams.set("stock", ticker); history.replaceState(history.state, "", u); } catch { /* ignore */ }
  };
  const [ack, setAck] = useState(false);
  useEffect(() => { try { setAck(localStorage.getItem(ACK_KEY) === "1"); } catch { /* private window */ } }, []);
  const confirm = (v: boolean) => { setAck(v); try { if (v) localStorage.setItem(ACK_KEY, "1"); else localStorage.removeItem(ACK_KEY); } catch { /* ignore */ } };

  const feed = usePoll<StocksFeed>(withBase("/api/stocks"), { every: 30_000 });
  const markets = useMemo(() => {
    const m = new Map<string, Market>();
    for (const s of feed.data?.stocks ?? []) if (s.chain === "robinhood" && s.market) m.set(s.address.toLowerCase(), s.market);
    return m;
  }, [feed.data]);
  // 15 s: the validator status on this page should follow the bridge, not lag it by a minute
  const health = usePoll<StocksHealth>(stocksHealthUrl(), { every: 15_000 });
  // the server's answer for this visitor and wallet: region, and the access stage (owner / holders / public)
  const access = usePoll<StocksAccess>(stocksAccessUrl(address), { every: 60_000 });
  // the wallet's balances start loading with the page (the trade box joins this same poll: one URL for every S- stock)
  usePoll(address ? stocksBalancesUrl(address) : null, { every: STOCK_BALANCES_EVERY_MS, enabled: !!address, stamp: stockBalancesStamp });
  const blocked = closed ?? (access.data && access.data.ok === false ? access.data.reason ?? "Stock trading isn't open to you on STARKPad." : null);
  const held = health.data?.ordersHeld ?? null;
  const lanes = health.data?.lanes;
  const vals = validatorStatus(lanes, health.data?.lanesOk);
  const live = !!health.data && health.data.enabled === true && health.data.deployed === true && health.data.keeper !== false && !blocked && !held;

  // owner 2026-12-15 saw "The US stock market is closed" only after asking for a price: say it up front, with the wait.
  // Display only: the server still decides (it may allow extended hours), so this never disables the order box.
  const [clock, setClock] = useState(0);
  useEffect(() => { setClock(Date.now()); const id = setInterval(() => setClock(Date.now()), 30_000); return () => clearInterval(id); }, []);
  const market = useMemo(() => {
    if (!clock) return { open: true, opensIn: "" };
    if (usMarketOpen(clock)) return { open: true, opensIn: "" };
    let t = clock;
    for (let i = 0; i < 12 * 24 * 10 && !usMarketOpen(t); i++) t += 300_000; // 5-minute steps, at most 10 days
    while (usMarketOpen(t - 60_000)) t -= 60_000; // back to the opening minute
    const mins = Math.max(1, Math.round((t - clock) / 60_000)), d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
    return { open: false, opensIn: d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m` };
  }, [clock]);
  const hours = health.data?.hours ?? "regular", green = live && (market.open || hours !== "regular");
  // today's three strongest (the hero's "Top today"): only stocks with a known change, best first
  const movers = useMemo(() => stocks
    .map((s) => ({ ticker: s.ticker, change: markets.get(s.token.toLowerCase())?.change24h }))
    .filter((m): m is { ticker: string; change: number } => typeof m.change === "number" && Number.isFinite(m.change))
    .sort((a, b) => b.change - a.change).slice(0, 3), [stocks, markets]);
  const stock = stocks.find((s) => s.ticker === picked) ?? stocks[0] ?? null;
  if (!config || !stock) return null;

  return (
    <div className="space-y-3" data-testid="sn-stocks-b">
      {/* owner 2026-12-16: "show roadmap on the upper side": the very top of the page */}
      <StocksRoadmap />
      {/* owner 2026-12-14: "modern, bullish": one hero card (what this is, whether it is open, today's movers) */}
      <header className="relative overflow-hidden rounded-3xl border border-white/[0.08] bg-gradient-to-br from-emerald-400/[0.13] via-white/[0.02] to-transparent px-4 py-3.5 sm:px-6 sm:py-4">
        <span aria-hidden className="pointer-events-none absolute -right-16 -top-24 h-64 w-64 rounded-full bg-emerald-400/20 blur-3xl" />
        <span aria-hidden className="pointer-events-none absolute -bottom-28 left-1/3 h-56 w-56 rounded-full bg-[#EC796B]/10 blur-3xl" />
        <div className="relative flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
          <div className="flex min-w-0 items-start gap-3 sm:gap-4">
          {/* owner 2026-12-19: the STARKStock logo on the stocks side */}
          <StarkStockMark tile size={52} label="STARKStock" className="mt-0.5 hidden sm:grid" />
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10.5px] font-semibold uppercase tracking-[0.18em] text-emerald-300/90" data-testid="sn-stocks-b-brand">
              <StarkStockMark tile size={18} className="sm:hidden" />
              <span className="normal-case tracking-normal text-[12px] font-bold text-fg">STARK<span className="text-[#EC796B]">Stock</span></span>
              <span aria-hidden className="text-mut">·</span>Tokenized stocks · 1:1 backed
            </p>
            <h2 className="mt-0.5 text-[24px] font-extrabold leading-tight tracking-tight sm:text-[30px]">{t("Stocks")} <span className="bg-gradient-to-r from-emerald-300 to-emerald-500 bg-clip-text text-transparent">on Starknet</span></h2>
            <p className="mt-1 text-[12.5px] text-mut">Real tokenized stocks in your own wallet. Buy with USDC, sell back to USDC, one signature.</p>
            {/* owner 2026-12-19: "give the logo of starkstock .. and link to buy it" */}
            {STARKSTOCK_TOKEN && (
              <Link href={`/terminal/${STARKSTOCK_TOKEN}?chain=starknet`} className="mt-2 inline-flex min-h-[36px] items-center gap-2 rounded-full border border-[#EC796B]/55 bg-[#EC796B]/[0.14] py-1 pl-1.5 pr-3.5 text-[12.5px] font-bold text-fg shadow-[0_0_18px_-8px_rgba(236,121,107,0.8)] transition hover:border-[#EC796B] hover:bg-[#EC796B]/[0.24] [@media(pointer:coarse)]:min-h-[44px]" data-testid="sn-stocks-b-buy-token">
                <StarkStockMark tile size={24} />Buy $STARKSTOCK<span aria-hidden className="text-[#EC796B]">&rarr;</span>
              </Link>
            )}
            {/* the liquidity page (its own flag, components/starknet/stockLiquidity/gate.ts): no link while it is dark */}
            {STOCKS_LP_ON && <Link href="/starknet/stocks/liquidity" className="mt-1.5 inline-block text-[12px] font-semibold text-emerald-300 hover:underline" data-testid="sn-stocks-b-lp-link">Earn swap fees: add liquidity</Link>}
          </div>
          </div>
          <div className="flex min-w-0 flex-col items-start gap-2 lg:shrink-0 lg:items-end">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 lg:justify-end">
              <span className={green ? "inline-flex items-center gap-2 rounded-full border border-emerald-400/35 bg-emerald-400/[0.10] px-3 py-1 text-[12px] font-semibold text-emerald-200" : "inline-flex items-center gap-2 rounded-full border border-amber-400/30 bg-amber-400/[0.08] px-3 py-1 text-[12px] font-semibold text-amber-200"} data-testid="sn-stocks-b-status">
                <span className="relative flex h-2 w-2" aria-hidden>
                  {green && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />}
                  <span className={green ? "relative inline-flex h-2 w-2 rounded-full bg-emerald-400" : "relative inline-flex h-2 w-2 rounded-full bg-amber-400"} />
                </span>
                {!live ? "Trading paused" : market.open ? "Trading open" : hours === "always" ? "Trading open · 24/7" : hours === "extended" ? "Trading open · extended hours" : `Market closed · opens in ${market.opensIn}`}
              </span>
              <span data-testid="sn-stocks-b-lanes" data-behind={vals.behind ? "1" : "0"} title={`To Starknet: ${lanes?.rhsn ?? "-"}\nFrom Starknet: ${lanes?.snrh ?? "-"}`}
                className={vals.behind ? "inline-flex items-center gap-1.5 rounded-full border border-amber-400/30 bg-amber-400/[0.08] px-2.5 py-1 text-[11px] font-medium text-amber-200" : "inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-mut"}>
                <span aria-hidden className={vals.behind ? "h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" : vals.known ? "h-1.5 w-1.5 rounded-full bg-emerald-400" : "h-1.5 w-1.5 rounded-full bg-white/25"} />
                {vals.behind ? "Validators catching up" : vals.known ? "Validators up to date" : "Validators"}
                <span className="num hidden text-fg/70 sm:inline">in {vals.in} · out {vals.out}</span>
              </span>
            </div>
            {live && !market.open && <p className="text-[10.5px] text-mut lg:text-right">{hours === "always" ? "US market closed: trading at the live on-chain price." : hours === "extended" ? "US market closed: orders fill while extended-hours prices print." : "Orders fill 09:30 to 16:00 New York time, Monday to Friday."}</p>}
            {movers.length > 0 && (
              <div className="hidden flex-wrap items-center gap-1.5 sm:flex" data-testid="sn-stocks-b-movers">
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-mut">Top today</span>
                {movers.map((m) => (
                  <button key={m.ticker} type="button" onClick={() => setPicked(m.ticker)}
                    className={m.change >= 0 ? "num rounded-full border border-up/30 bg-up/10 px-2.5 py-1 text-[11.5px] font-semibold text-up transition hover:brightness-125" : "num rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11.5px] font-semibold text-fg/80 transition hover:brightness-125"}>
                    {m.ticker} {m.change >= 0 ? "+" : ""}{m.change.toFixed(2)}%
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* the terms: open until confirmed, then one line that reopens them (the checkbox stays the gate for trading) */}
      <details open={!ack} className={ack ? "group rounded-xl border border-white/[0.06] bg-white/[0.015] px-3 py-1.5 text-[11.5px]" : "group rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px]"} data-testid="sn-stocks-b-disclosure">
        <summary className={ack ? "cursor-pointer list-none text-mut hover:text-fg" : "cursor-pointer list-none font-semibold text-amber-200"}>
          {ack ? "Terms confirmed: not a US person, not in a restricted country. Read again" : "Read before trading"}
        </summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-mut">
          <li>An S- token is a real tokenized stock, held 1:1 and delivered to your Starknet wallet. It is not a share: no voting rights, and the issuer&apos;s terms apply.</li>
          <li>The issuer bars US persons and residents of sanctioned or restricted countries. If that is you, do not buy.</li>
          <li>The pool price can differ from the market price, especially when the market is closed.</li>
          <li>STARKPad does not hold your tokens and is not a broker. Not investment advice.</li>
        </ul>
        <label className="mt-1.5 flex items-start gap-2 text-fg/90">
          <input type="checkbox" checked={ack} onChange={(e) => confirm(e.target.checked)} className="mt-0.5" data-testid="sn-stocks-b-ack" />
          <span>I am not a US person, and not resident in a country where the issuer forbids holding these tokens.</span>
        </label>
      </details>

      {blocked && (
        <p className="rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px] text-amber-200" data-testid="sn-stocks-b-blocked">{blocked}</p>
      )}
      {live && vals.behind && (
        <p className="flex items-center gap-2 rounded-xl border border-amber-400/20 bg-amber-400/[0.04] px-3 py-2 text-[12px] text-amber-100/90" data-testid="sn-stocks-b-validators">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
          {vals.note}
        </p>
      )}
      {!live && !blocked && (health.data || health.error) && (
        <p className="flex items-center gap-2 rounded-xl border border-amber-400/20 bg-amber-400/[0.04] px-3 py-2 text-[12px] text-amber-100/90" data-testid="sn-stocks-b-paused">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
          {pausedText(health.data, held)}
        </p>
      )}

      {/* owner 2026-12-14, astock.fi style: stock rail | chart | trade box; positions and orders underneath. On a phone:
          chart, then the trade box (thumb reach), then the rail. */}
      <StockStrip stocks={stocks} markets={markets} picked={stock.ticker} onPick={setPicked} className="xl:hidden" />
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px] xl:grid-cols-[272px_minmax(0,1fr)_380px] min-[1500px]:grid-cols-[300px_minmax(0,1fr)_420px] min-[1900px]:grid-cols-[340px_minmax(0,1fr)_460px]">
        {/* the rail takes the row's height (set by the chart and the trade column), never the other way round */}
        <div className="order-3 min-w-0 lg:col-span-2 xl:relative xl:order-1 xl:col-span-1 xl:min-h-[620px]">
          <StockRail stocks={stocks} markets={markets} picked={stock.ticker} onPick={setPicked} className="max-h-[360px] xl:absolute xl:inset-0 xl:max-h-none" />
        </div>
        <div className="order-1 flex min-w-0 flex-col gap-3 xl:order-2">
          <StockChart key={stock.ticker} stock={stock} market={markets.get(stock.token.toLowerCase())} />
          <div className="hidden lg:block"><Positions stocks={stocks} markets={markets} onPick={setPicked} /></div>
        </div>
        <div className="order-2 min-w-0 xl:order-3">
          {/* fast lane (design S v2) integration point: returns the box unchanged unless NEXT_PUBLIC_STARKNET_STOCKS_FAST=1 */}
          <FastLaneSlot stock={stock} config={config} ack={ack} live={live}>
            <TradeBox key={stock.ticker} stock={stock} config={config} ack={ack} live={live} buyMax={health.data?.buyMax} priceUsd={markets.get(stock.token.toLowerCase())?.priceUsd ?? null} />
          </FastLaneSlot>
          {/* what happens after the signature, in three steps (fills the column beside the chart, no route detail) */}
          <ol className="mt-3 grid gap-1.5 rounded-3xl border border-white/[0.06] bg-white/[0.015] p-3 text-[12px] sm:grid-cols-3 lg:grid-cols-1" data-testid="sn-stocks-b-steps">
            {[["Sign once", "Pay in USDC from your Starknet wallet."], ["We fill it", `The real tokenized ${stock.ticker} share is bought and locked 1:1.`], ["It lands", `${stock.symbol} arrives in your wallet. Sell back to USDC any time trading is open.`]].map(([k, v], i) => (
              <li key={k} className="flex items-start gap-2.5 rounded-2xl bg-white/[0.02] px-2.5 py-2">
                <span className="num grid h-6 w-6 shrink-0 place-items-center rounded-full bg-emerald-400/15 text-[11px] font-bold text-emerald-300">{i + 1}</span>
                <span className="min-w-0"><span className="block font-semibold text-fg/90">{k}</span><span className="block text-[11.5px] text-mut">{v}</span></span>
              </li>
            ))}
          </ol>
        </div>
      </div>

      <div className="lg:hidden"><Positions stocks={stocks} markets={markets} onPick={setPicked} /></div>
    </div>
  );
}

export default StocksBTab;
