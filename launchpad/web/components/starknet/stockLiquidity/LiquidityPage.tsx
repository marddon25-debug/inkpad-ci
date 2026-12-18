"use client";
// /starknet/stocks/liquidity (launchpad/docs/STOCK_LIQUIDITY_DESIGN.md): pair an S- stock with USDC in a public Starknet
// pool and earn its swap fee. The page builds the calls itself from lib/starknet/stockLiquidity.ts (pure, tested) and
// the user's own wallet signs them: the server only reads. Nothing is minted here: a pool holds S- tokens that already
// exist, each one backed 1:1. "USDC only" sends the stock half through the normal stock buy first, then the pair.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { STOCK_BALANCES_EVERY_MS, stocksAccessUrl, stocksBalancesUrl, stockBalancesStamp, stocksHealthUrl, type StocksAccess, type StocksHealth } from "@/lib/client/stocksApi";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { usMarketOpen } from "@/lib/starknet/stockRouteBSafety";
import { fmtPct, fmtUsd, known } from "@/lib/format";
import { USDC } from "@/lib/starknet/constants";
import {
  LP_FEE_PCT, MAX_PRICE_GAP_BPS, RANGES, RESET_SLIPPAGE_BPS, addLiquidityCalls, collectFeesCalls, dailyFeesUsd, daysToEarnBack, depositProblem, divergence, exitMinimums,
  arbBandPct, buyLink, needsPriceReset, openingTick, pairPlan, parseSaved, positionsParam, priceResetCall, priceStatus, rangeBounds, rawPriceOfUsd, removeLiquidityCalls, savedKey, shareOfPool, stockCosts, stockPoolKey, volumeForApr, withSaved, zapPlan,
  type PairPlan, type PoolNow, type RangeId, type SavedPosition,
} from "@/lib/starknet/stockLiquidity";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { stocksBConfig, sStocks } from "@/components/starknet/stocks/gate";
import { SLogo, type Market } from "@/components/starknet/stocks/StockList";
import { lpPageShown, type StocksLpMode } from "./gate";

const API = "/api/starknet/stock-liquidity";
const ACK_KEY = "starkpad:s-stocks-ack:v1"; // the stocks page's own notice (not a US person): confirmed there, read here
const RISK_KEY = "starkpad:s-stock-lp-risk:v1";
interface PoolWire { ticker: string; initialized: boolean; priceUsd: number | null; tick: number | null; liquidity: string | null }
interface PositionWire { id: string; ticker: string; lower: number; upper: number; mine: boolean | null; priceUsd: number | null; liquidity: string; stockRaw: string; usdcRaw: string; feesStockRaw: string; feesUsdcRaw: string }
interface StocksFeed { stocks: { chain: string; address: string; market: Market | null }[] }
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
const num = (raw: string | bigint, dp: number) => Number(rawToDecimal(raw, dp));

/** Owner mode: `children` (STARKPad's home) for everyone, the page only for a wallet the server lets trade stocks. */
export function StockLiquidityGate({ mode, closed = null, children }: { mode: StocksLpMode; closed?: string | null; children: ReactNode }) {
  const { address } = useStarknetWallet();
  const access = usePoll<StocksAccess>(address ? stocksAccessUrl(address) : null, { every: 60_000 });
  if (!lpPageShown(mode, address, access.data)) return <>{children}</>;
  return (
    <div className="mx-auto w-full max-w-[1080px] space-y-3">
      <nav className="text-[12px] text-mut"><Link href="/starknet" className="hover:text-fg">STARKPad</Link> / <Link href="/starknet/stocks" className="hover:text-fg">Stocks</Link> / Liquidity</nav>
      {mode === "owner" && <p className="text-[12px] text-warn">Owner preview: not public. Only allowlisted accounts see this page.</p>}
      <StockLiquidity closed={closed ?? (access.data && access.data.ok === false ? access.data.reason ?? "Stock trading isn't open to you on STARKPad." : null)} />
    </div>
  );
}

export function StockLiquidity({ closed = null }: { closed?: string | null }) {
  const { conn, address } = useStarknetWallet();
  const config = stocksBConfig();
  const stocks = useMemo(() => sStocks(config), [config]);
  // the stock buy's and sale's costs come from the route's own config (never a copy kept here)
  const costs = useMemo(() => (config ? stockCosts(config) : null), [config]);
  const band = costs ? arbBandPct(costs) : null;
  const [ticker, setTicker] = useState("");
  const stock = stocks.find((s) => s.ticker === ticker) ?? stocks[0] ?? null;
  const [mode, setMode] = useState<"pair" | "usdc">("pair");
  const [range, setRange] = useState<RangeId>("wide");
  const [text, setText] = useState("");
  const [ack, setAck] = useState(false), [risk, setRisk] = useState(false);
  const [busy, setBusy] = useState(""), [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<SavedPosition[]>([]);
  const [clock, setClock] = useState(0);
  useEffect(() => { setClock(Date.now()); const id = setInterval(() => setClock(Date.now()), 60_000); return () => clearInterval(id); }, []);
  useEffect(() => { try { setAck(localStorage.getItem(ACK_KEY) === "1"); setRisk(localStorage.getItem(RISK_KEY) === "1"); } catch { /* private window */ } }, []);
  useEffect(() => { try { setSaved(address ? parseSaved(localStorage.getItem(savedKey(address))) : []); } catch { setSaved([]); } }, [address]);
  const keep = (list: SavedPosition[]) => { setSaved(list); try { if (address) localStorage.setItem(savedKey(address), JSON.stringify(list)); } catch { /* ignore */ } };

  const feed = usePoll<StocksFeed>(withBase("/api/stocks"), { every: 30_000 });
  const marketUsd = useMemo(() => {
    const m = feed.data?.stocks.find((s) => s.chain === "robinhood" && stock && s.address.toLowerCase() === stock.token.toLowerCase())?.market?.priceUsd;
    return known(m) && m > 0 ? m : null;
  }, [feed.data, stock]);
  const health = usePoll<StocksHealth>(stocksHealthUrl(), { every: 30_000 });
  const q = address ? `?user=${address}` : null;
  const poolPoll = usePoll<PoolWire>(q && stock ? withBase(`${API}${q}&pool=${stock.ticker}`) : null, { every: 10_000, enabled: !!q && !closed });
  const posPoll = usePoll<{ positions: PositionWire[]; listed?: boolean }>(q ? withBase(`${API}${q}&positions=${encodeURIComponent(positionsParam(saved))}`) : null, { every: 20_000, enabled: !!q && !closed });
  const bal = usePoll<{ holdings: { address: string; raw: string }[]; unknown?: string[] }>(address ? stocksBalancesUrl(address) : null, { every: STOCK_BALANCES_EVERY_MS, enabled: !!address, stamp: stockBalancesStamp });
  const balOf = (token: string): bigint | null => {
    const h = bal.data?.holdings.find((x) => same(x.address, token));
    return !h || bal.data?.unknown?.some((u) => same(u, token)) ? null : BigInt(h.raw);
  };

  const pool: PoolNow | null = stock && poolPoll.data && poolPoll.data.ticker === stock.ticker ? { initialized: poolPoll.data.initialized, priceUsd: poolPoll.data.priceUsd, liquidity: poolPoll.data.liquidity === null ? null : BigInt(poolPoll.data.liquidity) } : null;
  // an empty pool left at a wrong price is set to the market price by the deposit itself (it holds nothing to move)
  const reset = needsPriceReset(pool, marketUsd);
  // a pool that is open is priced by the pool (the chain decides the ratio); a new or reset one starts at the market price
  const priceUsd = pool?.initialized && !reset ? pool.priceUsd : marketUsd;
  // asked of the chain only in that case: does moving the pool to the market price trade anything? (no = it is truly empty)
  const freePoll = usePoll<{ free: boolean | null }>(stock && reset && q && marketUsd ? withBase(`${API}${q}&reset=${stock.ticker}&to=${marketUsd.toFixed(2)}`) : null, { every: 10_000, enabled: reset && !closed });
  const resetFree = reset ? freePoll.data?.free ?? null : null;
  if (!stock) return null;
  const status = priceStatus(pool, marketUsd), marketOpen = !clock || usMarketOpen(clock);
  const stockBal = balOf(stock.sToken), usdcBal = balOf(USDC.address);
  let bounds: ReturnType<typeof rangeBounds> | null = null, plan: PairPlan | null = null, planErr = "";
  const usdcIn = decimalToRawExact(text, USDC.decimals);
  try {
    if (priceUsd) {
      bounds = rangeBounds(priceUsd, range, stock);
      if (mode === "pair" && usdcIn && usdcIn > 0n) plan = pairPlan({ stock, priceUsd, bounds, usdcRaw: usdcIn, ...(reset ? { slippageBps: RESET_SLIPPAGE_BPS } : {}) });
    }
  } catch (e) { planErr = e instanceof Error ? e.message : "Couldn't work out the pair."; }
  const unit = priceUsd && bounds ? (() => { try { return pairPlan({ stock, priceUsd, bounds, usdcRaw: 1_000_000_000n }); } catch { return null; } })() : null;
  const zap = mode === "usdc" && unit && costs && Number(text) > 0 ? (() => { try { return zapPlan({ totalUsd: Number(text), stockShare: unit.stockShare, minBuyUsd: health.data?.limits?.buy?.min ?? null, costs: costs! }); } catch { return null; } })() : null;
  const problem = closed ?? (!address ? "Connect a wallet." : !ack ? "Confirm the notice on the Stocks page first (not a US person, not in a restricted country)." : !risk ? "Tick the risk box below first." : planErr || depositProblem({ pool, marketUsd, plan, stockBal, usdcBal, resetFree }));
  const share = plan && pool ? (pool.initialized ? shareOfPool(plan.liquidity, pool.liquidity) : 1) : null;
  const depositUsd = plan ? num(plan.usdcRaw, USDC.decimals) + num(plan.stockRaw, stock.decimals) * (priceUsd ?? 0) : mode === "usdc" && zap ? zap.keepUsd + zap.stockUsd : 0;

  const send = async (label: string, calls: ReturnType<typeof addLiquidityCalls>, after?: (tx: string) => Promise<void>) => {
    if (!conn || busy) return;
    setBusy(label); setNote(null);
    try {
      const tx = await executeStarknet(conn, calls);
      const r = await waitStarknetTx(tx);
      if (r.state !== "succeeded") throw new Error(r.state === "reverted" ? `The transaction was reverted and nothing moved. ${r.reason ?? ""}`.trim() : "The transaction hasn't confirmed yet. Check your wallet before trying again.");
      if (after) await after(tx);
      setNote({ ok: true, text: `${label}: done.` });
      void poolPoll.refresh(); void posPoll.refresh(); void bal.refresh();
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error ? e.message : "That didn't go through. Nothing was sent." });
    } finally { setBusy(""); }
  };
  const add = () => {
    if (!plan || !bounds || problem || !priceUsd || !pool) return;
    const b = { lower: bounds.lower, upper: bounds.upper };
    const key = stockPoolKey(stock.sToken);
    const calls = addLiquidityCalls({ key, bounds: b, plan, openAtTick: pool.initialized ? null : openingTick(priceUsd, stock),
      reset: reset && pool.priceUsd ? priceResetCall({ key, fromRaw: rawPriceOfUsd(pool.priceUsd, stock), toRaw: rawPriceOfUsd(priceUsd, stock) }) : null });
    void send("Add liquidity", calls, async (tx) => {
      // the position's number comes from the transaction itself; asked a few times while the node catches up
      for (let i = 0; i < 6; i++) {
        const r = await fetch(withBase(`${API}${q}&minted=${tx}`), { cache: "no-store" }).then((x) => x.json() as Promise<{ id?: string | null }>).catch(() => null);
        if (r?.id) { keep(withSaved(saved, { id: r.id, ticker: stock.ticker, ...b })); setText(""); return; }
        await new Promise((res) => setTimeout(res, 2_000));
      }
      throw new Error("Your liquidity was added, but its position number couldn't be read yet. It is in your wallet: reload in a minute, or add it below by number.");
    });
  };
  const rows = (posPoll.data?.positions ?? []).map((p) => ({ p, s: stocks.find((x) => x.ticker === p.ticker) })).filter((r) => r.s);

  return (
    <div className="space-y-3" data-testid="sn-stock-lp">
      <header className="glass rounded-3xl px-4 py-3.5 sm:px-6 sm:py-4">
        <p className="text-[10.5px] font-semibold uppercase tracking-[0.18em] text-emerald-300/90">Stock liquidity · earn swap fees</p>
        <h1 className="mt-0.5 text-[24px] font-extrabold leading-tight tracking-tight sm:text-[28px]">Add liquidity to S- stocks</h1>
        <p className="mt-1 text-[12.5px] text-mut">Pair an S- stock with USDC in a public pool on Starknet. Traders swap against it at once and you earn the {LP_FEE_PCT}% fee on every swap, by your share of the pool. Your position is an NFT in your own wallet: only you can take it out, any time.</p>
      </header>

      {closed && <p className="rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px] text-amber-200" data-testid="sn-stock-lp-blocked">{closed}</p>}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className="glass min-w-0 space-y-3 rounded-3xl p-3 sm:p-4">
          <div className="flex flex-wrap items-center gap-2">
            <SLogo ticker={stock.ticker} size={28} />
            <select value={stock.ticker} onChange={(e) => { setTicker(e.target.value); setText(""); setNote(null); }} className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-[13px] font-semibold" data-testid="sn-stock-lp-pick">
              {stocks.map((s) => <option key={s.ticker} value={s.ticker}>{s.symbol} / USDC</option>)}
            </select>
          </div>
          {/* the pool's price against the real stock's: always on screen, and the reason a deposit waits when they differ */}
          <div className="grid grid-cols-3 gap-1.5" data-testid="sn-stock-lp-prices" data-level={status.level}>
            <Tile k="Market price" v={fmtUsd(marketUsd)} sub={marketOpen ? "US market open" : "US market closed: last price"} />
            <Tile k="Pool price" v={pool ? (pool.initialized ? fmtUsd(pool.priceUsd) : "Not opened") : "-"} sub={pool?.initialized ? (pool.liquidity === 0n ? "Empty pool" : "Live, every 10 s") : ""} />
            <Tile k="Gap" v={status.signedPct === null ? "-" : `${status.signedPct >= 0 ? "+" : ""}${status.signedPct.toFixed(2)}%`} sub={status.level === "inline" ? "In line" : status.level === "off" ? "Off the market price" : ""} tone={status.level === "inline" ? "good" : status.level === "off" ? "warn" : undefined} />
          </div>
          <p className={clsx("text-[12px]", status.level === "off" && !reset ? "rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-amber-200" : "text-mut")} data-testid="sn-stock-lp-status">
            {reset ? (resetFree === false ? "This pool sits at a wrong price and holds liquidity away from it. It has to be traded back to the market price before deposits open." : "This pool is empty and was left at a wrong price. Your deposit sets it to the market price first, in the same transaction.")
              : status.level === "off" ? `The pool is ${status.text} Deposits wait until it is within ${(MAX_PRICE_GAP_BPS / 100).toFixed(1)}%.`
              : status.level === "new" ? `Nobody has added liquidity for ${stock.symbol} yet. The first deposit opens the pool at the market price.` : status.text}
            {!marketOpen && status.level !== "unknown" ? " While the US market is closed the pool can drift from the last price." : ""}
          </p>

          <div className="flex rounded-xl border border-white/[0.07] bg-white/[0.02] p-0.5" role="tablist">
            {([["pair", "Stock + USDC"], ["usdc", "USDC only"]] as const).map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => { setMode(k); setNote(null); }} className={clsx("flex-1 rounded-lg px-3 py-1.5 text-[12px] font-semibold transition", mode === k ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>{label}</button>
            ))}
          </div>

          <div>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-mut">Price range</p>
            <div className="grid grid-cols-3 gap-1.5">
              {(Object.keys(RANGES) as RangeId[]).map((k) => (
                <button key={k} type="button" onClick={() => setRange(k)} className={clsx("rounded-xl border px-2 py-2 text-[12px] font-semibold transition", range === k ? "border-emerald-400/40 bg-emerald-400/[0.08] text-fg" : "border-white/[0.07] bg-white/[0.02] text-mut hover:text-fg")}>{RANGES[k].label}</button>
              ))}
            </div>
            <p className="num mt-1 text-[11.5px] text-mut">{bounds ? (bounds.lowUsd === null ? "Earns at every price." : `Earns while ${stock.ticker} is between ${fmtUsd(bounds.lowUsd)} and ${fmtUsd(bounds.highUsd)}. Outside it the position stops earning until the price returns.`) : "-"}</p>
          </div>

          <label className="block">
            <span className="mb-1 flex justify-between text-[11px] font-semibold uppercase tracking-[0.12em] text-mut"><span>{mode === "pair" ? "USDC side" : "USDC to put in"}</span><span className="num normal-case tracking-normal">You hold {usdcBal === null ? "-" : fmtUnits(usdcBal, USDC.decimals, 2)} USDC</span></span>
            <input inputMode="decimal" value={text} onChange={(e) => setText(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0.00" disabled={!!busy} className="num w-full rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5 text-[16px]" data-testid="sn-stock-lp-amount" />
          </label>

          {mode === "pair" ? (
            <>
              <dl className="num space-y-1 rounded-2xl border border-white/[0.06] bg-white/[0.015] p-3 text-[12.5px]" data-testid="sn-stock-lp-plan">
                <Row k={`${stock.symbol} side`} v={plan ? `${fmtUnits(plan.stockRaw, stock.decimals, 6)} (you hold ${stockBal === null ? "-" : fmtUnits(stockBal, stock.decimals, 6)})` : "-"} />
                <Row k="USDC side" v={plan ? fmtUnits(plan.usdcRaw, USDC.decimals, 2) : "-"} />
                <Row k="Total value" v={plan ? fmtUsd(depositUsd) : "-"} />
                <Row k="Your share of the pool" v={share === null ? "-" : fmtPct(share * 100, { dp: 2 })} />
                <Row k="Swap fee you earn" v={`${LP_FEE_PCT}% of each swap, by your share`} />
              </dl>
              {!conn ? <StarknetConnect /> : (
                <button type="button" disabled={!!problem || !!busy} onClick={add} className="w-full rounded-2xl bg-emerald-400 px-4 py-3 text-[14px] font-bold text-black transition enabled:hover:brightness-110 disabled:opacity-40" data-testid="sn-stock-lp-add">
                  {busy || "Add liquidity"}
                </button>
              )}
              {problem && text && <p className="text-[12px] text-amber-200" data-testid="sn-stock-lp-problem">{problem}</p>}
            </>
          ) : (
            <div className="space-y-2 rounded-2xl border border-white/[0.06] bg-white/[0.015] p-3 text-[12.5px]" data-testid="sn-stock-lp-zap">
              <p className="text-mut">Two steps, because a real share has to be bought and locked before its S- token exists. That takes a few minutes.</p>
              <ol className="list-decimal space-y-1.5 pl-5">
                <li>Buy <span className="num font-semibold">{zap ? fmtUsd(zap.buyUsd) : "-"}</span> of {stock.symbol} on the <Link href={buyLink(stock.ticker, zap?.buyUsd ?? 0)} className="text-acc hover:underline">Stocks page</Link> (the amount is filled in for you). About <span className="num">{zap ? fmtUsd(zap.stockUsd) : "-"}</span> of stock arrives after the buy&apos;s fees.</li>
                <li>Come back here, choose Stock + USDC, and add it with the <span className="num font-semibold">{zap ? fmtUsd(zap.keepUsd) : "-"}</span> of USDC you kept.</li>
              </ol>
              {zap && <p className="text-mut">The buy costs about <span className="num text-fg">{fmtUsd(zap.costUsd)}</span> ({zap.costPct.toFixed(2)}% of the whole amount). Swap fees have to earn that back before this is ahead of just holding.</p>}
              {zap?.underMin && <p className="text-amber-200">The stock half is under the smallest stock order ({fmtUsd(health.data?.limits?.buy?.min)}). Put in more, or buy the stock first.</p>}
            </div>
          )}

          <label className="flex items-start gap-2 text-[12px] text-fg/90">
            <input type="checkbox" checked={risk} onChange={(e) => { setRisk(e.target.checked); try { if (e.target.checked) localStorage.setItem(RISK_KEY, "1"); else localStorage.removeItem(RISK_KEY); } catch { /* ignore */ } }} className="mt-0.5" data-testid="sn-stock-lp-risk" />
            <span>I understand that when the stock moves, my position can be worth less than if I had simply held the stock and the USDC, and that fees may not cover it.</span>
          </label>
          {note && <p className={clsx("rounded-xl border px-3 py-2 text-[12px]", note.ok ? "border-emerald-400/25 bg-emerald-400/[0.05] text-emerald-200" : "border-amber-400/25 bg-amber-400/[0.05] text-amber-200")} data-testid="sn-stock-lp-note">{note.text}</p>}
        </section>

        <aside className="min-w-0 space-y-3">
          <section className="glass rounded-3xl p-3 text-[12.5px] sm:p-4" data-testid="sn-stock-lp-earn">
            <h2 className="text-[14px] font-semibold">What it earns</h2>
            <p className="mt-1 text-mut">Only swap fees. No rewards are added, and nothing is promised. A new pool has no volume, so it earns nothing until people trade in it.</p>
            <table className="num mt-2 w-full text-[12px]">
              <thead><tr className="text-left text-[10px] uppercase tracking-[0.12em] text-mut"><th className="py-1">Pool volume a day</th><th className="py-1 text-right">Your fees a day</th><th className="py-1 text-right">A year</th></tr></thead>
              <tbody>
                {[1_000, 10_000, 100_000].map((v) => { const d = share === null ? null : dailyFeesUsd(v, share); return (
                  <tr key={v} className="border-t border-white/[0.05]"><td className="py-1">{fmtUsd(v)}</td><td className="py-1 text-right">{fmtUsd(d)}</td><td className="py-1 text-right">{d === null || !depositUsd ? "-" : `${fmtUsd(d * 365)} (${((d * 365 * 100) / depositUsd).toFixed(1)}%)`}</td></tr>
                ); })}
              </tbody>
            </table>
            <p className="mt-2 text-mut">For 10% a year from fees, a pool holding $10,000 needs about <span className="num text-fg">{fmtUsd(volumeForApr(10_000, 10))}</span> of swaps every day.{zap && share !== null ? ` At $10,000 a day here, the buy fee above is earned back in about ${(() => { const d = daysToEarnBack(zap.costUsd, dailyFeesUsd(10_000, share)); return d === null ? "-" : Math.ceil(d); })()} days.` : ""}</p>
          </section>

          <section className="glass rounded-3xl p-3 text-[12.5px] sm:p-4" data-testid="sn-stock-lp-loss">
            <h2 className="text-[14px] font-semibold">What a price move costs</h2>
            <p className="mt-1 text-mut">The pool sells your stock as it rises and buys more as it falls. Compared with holding the same stock and USDC, before fees:</p>
            <table className="num mt-2 w-full text-[12px]">
              <tbody>
                {priceUsd && bounds ? [-50, -25, 25, 50, 100].map((m) => { const d = divergence({ stock, bounds: bounds!, startUsd: priceUsd, nowUsd: priceUsd * (1 + m / 100) }); return (
                  <tr key={m} className="border-t border-white/[0.05]"><td className="py-1">{stock.ticker} {m > 0 ? "+" : ""}{m}%</td><td className="py-1 text-right">{d.lossPct.toFixed(2)}%</td></tr>
                ); }) : <tr><td className="py-1 text-mut">-</td></tr>}
              </tbody>
            </table>
          </section>
        </aside>
      </div>

      <section className="glass rounded-3xl p-3 sm:p-4" data-testid="sn-stock-lp-positions">
        <h2 className="text-[14px] font-semibold">Your liquidity</h2>
        {!address ? <p className="mt-1 text-[12px] text-mut">Connect a wallet to see your positions.</p> : !rows.length ? <p className="mt-1 text-[12px] text-mut">{!posPoll.data && !posPoll.error ? "Reading your positions..." : "No positions yet."}</p> : (
          <ul className="mt-2 space-y-2">
            {rows.map(({ p, s }) => {
              const key = stockPoolKey(s!.sToken), b = { lower: p.lower, upper: p.upper }, id = BigInt(p.id), s0 = same(key.token0, s!.sToken);
              const stockRaw = BigInt(p.stockRaw), usdcRaw = BigInt(p.usdcRaw), liq = BigInt(p.liquidity);
              const value = p.priceUsd === null ? null : num(stockRaw, s!.decimals) * p.priceUsd + num(usdcRaw, USDC.decimals);
              const fees = p.priceUsd === null ? null : num(p.feesStockRaw, s!.decimals) * p.priceUsd + num(p.feesUsdcRaw, USDC.decimals);
              const mins = exitMinimums(s0 ? stockRaw : usdcRaw, s0 ? usdcRaw : stockRaw);
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[12.5px]" data-testid="sn-stock-lp-row">
                  <span className="flex items-center gap-2 font-semibold"><SLogo ticker={s!.ticker} size={24} />{s!.symbol} / USDC <span className="num text-[11px] font-normal text-mut">#{p.id}</span></span>
                  <span className="num text-mut">{fmtUnits(stockRaw, s!.decimals, 6)} {s!.symbol} + {fmtUnits(usdcRaw, USDC.decimals, 2)} USDC · <span className="text-fg">{fmtUsd(value)}</span></span>
                  <span className="num text-mut">Fees earned <span className="text-emerald-300">{fmtUsd(fees)}</span></span>
                  {p.mine === false ? <span className="text-amber-200">Not held by this wallet.</span> : (
                    <span className="ml-auto flex gap-1.5">
                      <button type="button" disabled={!!busy || !!closed} onClick={() => void send("Collect fees", collectFeesCalls({ id, key, bounds: b }))} className="rounded-xl border border-white/[0.08] px-3 py-1.5 text-[12px] font-semibold transition enabled:hover:border-white/25 disabled:opacity-40">Collect fees</button>
                      <button type="button" disabled={!!busy || liq <= 0n} onClick={() => void send("Remove liquidity", removeLiquidityCalls({ id, key, bounds: b, liquidity: liq, ...mins }))} className="rounded-xl border border-white/[0.08] px-3 py-1.5 text-[12px] font-semibold transition enabled:hover:border-white/25 disabled:opacity-40">{liq > 0n ? "Remove all" : "Empty"}</button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {address && posPoll.data?.listed === false && <p className="mt-2 text-[11.5px] text-mut">The full list couldn&apos;t be read just now, so only positions made in this browser are shown. Nothing is lost: they are in your wallet.</p>}
      </section>

      <section className="glass space-y-2 rounded-3xl p-4 text-[13px] sm:p-5" data-testid="sn-stock-lp-tracking">
        <h2 className="text-[15px] font-semibold">How the pool follows the real stock price</h2>
        <ul className="list-disc space-y-1 pl-5 text-mut">
          <li><span className="text-fg">Trading pulls it back.</span> An S- token can always be bought or sold at the real price on the Stocks page. When the pool is dearer than that, people buy there and sell here; when it is cheaper, they buy here and sell there. Each such trade moves the pool toward the real price and pays you the fee.</li>
          <li><span className="text-fg">It follows within a band, not to the cent.</span> Nobody is paid to correct a small gap. Expect the pool between about {band ? band.below.toFixed(1) : "-"}% under and {band ? band.above.toFixed(1) : "-"}% over the market price, tighter when there is more liquidity and more trading.</li>
          <li><span className="text-fg">When it can stray.</span> While the US market is closed there is no fresh price to follow. A pool with very little in it moves a lot on one trade. And if stock orders are paused, nothing pulls it back until they resume.</li>
          <li><span className="text-fg">What this page does about it.</span> It shows the market price, the pool price and the gap, and it will not add your liquidity while the gap is over {(MAX_PRICE_GAP_BPS / 100).toFixed(1)}%.</li>
        </ul>
      </section>

      <section className="glass space-y-2 rounded-3xl p-4 text-[13px] sm:p-5" data-testid="sn-stock-lp-risks">
        <h2 className="text-[15px] font-semibold">Before you add</h2>
        <ul className="list-disc space-y-1 pl-5 text-mut">
          <li><span className="text-fg">Nothing is created here.</span> A pool only holds S- tokens that already exist, and each one has its real share locked 1:1. Adding liquidity never makes new stock; the only way a new S- token appears is a real share being bought and locked.</li>
          <li><span className="text-fg">Price moves cost you.</span> If the stock rises you end with less stock and more USDC than you put in; if it falls, more stock and less USDC. Either way you can end below simply holding. Fees may or may not cover it.</li>
          <li><span className="text-fg">The pool trades all day, the stock market does not.</span> Nights and weekends the pool&apos;s price can drift from the last market price, and it snaps back when the market opens. That snap is paid by the liquidity.</li>
          <li><span className="text-fg">Fees depend on volume.</span> No volume, no fees. Nothing is promised and no rewards are added on top.</li>
          <li><span className="text-fg">Taking it out.</span> You can remove your liquidity at any time in one transaction. You get back stock and USDC at the pool&apos;s ratio then, not the amounts you put in. The pool&apos;s contract may keep a small exit fee, up to the pool&apos;s {LP_FEE_PCT}% rate.</li>
          <li><span className="text-fg">What you trust.</span> The pool&apos;s contracts are a public Starknet exchange&apos;s, not STARKPad&apos;s. STARKPad never holds your position and cannot move it. Everything on the Stocks page about the tokens themselves still applies.</li>
        </ul>
      </section>
    </div>
  );
}

function Tile({ k, v, sub, tone }: { k: string; v: string; sub?: string; tone?: "good" | "warn" }) {
  return (
    <div className={clsx("min-w-0 rounded-2xl border px-2.5 py-2", tone === "good" ? "border-emerald-400/30 bg-emerald-400/[0.06]" : tone === "warn" ? "border-amber-400/30 bg-amber-400/[0.06]" : "border-white/[0.06] bg-white/[0.02]")}>
      <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-mut">{k}</p>
      <p className="num truncate text-[15px] font-semibold">{v}</p>
      <p className="truncate text-[10.5px] text-mut">{sub || "\u00a0"}</p>
    </div>
  );
}
function Row({ k, v }: { k: string; v: string }) {
  return <div className="flex justify-between gap-3"><dt className="text-mut">{k}</dt><dd className="text-right">{v}</dd></div>;
}
