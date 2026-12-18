"use client";
// /stocks/arc - Uni stocks on Arc (owner's redesign 2026-10-31: a trading terminal, no explainer text). Left: every
// listed stock with its live price and day move. Center: the selected stock's ticking price, chart and backing
// (reserve on its home chain vs supply on Arc, read live: the proof of backing). Right: the trade panel.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { formatUnits } from "viem";
import { MIRROR_CATEGORY_LABEL, mirrorDeployments, type MirrorCategory, type MirrorStock } from "@/lib/mirrors";
import { MirrorLogo, fmtUnits, fmtUsd, useMirrorBoard } from "@/components/mirrors/MirrorBits";
import { ChangePill, PriceChart, TickPrice, TickerTape, fmtPx, useDayQuotes } from "@/components/mirrors/MirrorMarket";
import { MirrorTrade } from "@/components/mirrors/MirrorTrade";
import { MoveToElysium } from "@/components/mirrors/MoveToElysium";
import { Activity, AddToWalletButton, Holdings } from "@/components/mirrors/MirrorPortfolio";
import { MirrorStake } from "@/components/mirrors/MirrorStake";

const ARC_SCAN = "https://arc.etherscan.io";

function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "ok" | "warn" }) {
  return (
    <div className="rounded-2xl border border-white/[0.06] bg-white/[0.02] px-4 py-3">
      <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-mut">{label}</div>
      <div className={clsx("mt-1 font-mono text-[15px] font-semibold tabular-nums", tone === "ok" ? "text-emerald-300" : tone === "warn" ? "text-amber-200" : "text-white")}>{value}</div>
      {sub && <div className="mt-0.5 truncate font-mono text-[11px] text-mut">{sub}</div>}
    </div>
  );
}

export default function ArcMirrorsPage() {
  const dep = mirrorDeployments()[0] ?? null;
  const { byToken } = useMirrorBoard(dep?.chainId ?? null);
  const stocks = useMemo(() => dep?.stocks ?? [], [dep]);
  const quote = useDayQuotes(stocks.map((s) => s.symbol));
  const [selected, setSelected] = useState<MirrorStock | null>(stocks[0] ?? null);
  const [search, setSearch] = useState("");
  const [cat, setCat] = useState<MirrorCategory | "all">("all");
  const [hover, setHover] = useState<{ t: number; c: number } | null>(null);
  // /stocks/arc?a=TSLA opens on that asset (links from each stock's own page)
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get("a")?.toUpperCase();
    const hit = want ? stocks.find((x) => x.symbol.toUpperCase() === want || x.mirrorSymbol.toUpperCase() === want) : null;
    if (hit) setSelected(hit);
  }, [stocks]);

  const rowOf = (s: MirrorStock) => byToken.get(s.token.toLowerCase());
  const cats = useMemo(() => [...new Set(stocks.map((s) => s.category))], [stocks]);
  const list = useMemo(() => {
    const t = search.trim().toLowerCase();
    return stocks.filter((s) => (cat === "all" || s.category === cat) && (!t || s.symbol.toLowerCase().includes(t) || s.mirrorSymbol.toLowerCase().includes(t) || s.name.toLowerCase().includes(t)));
  }, [stocks, search, cat]);

  function pick(s: MirrorStock) {
    setSelected(s);
    const u = new URL(window.location.href);
    u.searchParams.set("a", s.symbol);
    window.history.replaceState(null, "", u);
  }

  if (!dep || !selected) {
    return <div className="mx-auto max-w-[1320px] py-20 text-center text-mut">Uni stocks are not live on this network yet.</div>;
  }

  const row = rowOf(selected);
  const dq = quote(selected.symbol);
  const px = row?.priceUsd ?? dq?.last ?? null;
  const reserve = row?.reserve != null ? Number(formatUnits(BigInt(row.reserve), selected.decimals)) : null;
  const supply = row?.supply != null ? Number(formatUnits(BigInt(row.supply), selected.decimals)) : null;
  const backed = reserve != null && supply != null ? reserve >= supply : null;

  return (
    <div className="mx-auto w-full max-w-[1320px]">
      <div className="-mx-3 mb-5 overflow-hidden sm:mx-0 sm:rounded-xl">
        <TickerTape items={stocks.map((s) => ({ sym: s.mirrorSymbol, px: rowOf(s)?.priceUsd ?? quote(s.symbol)?.last, pct: quote(s.symbol)?.changePct, onClick: () => pick(s) }))} />
      </div>

      {/* Phone order (owner 2026-11-02, "as good as the normal tokens"): price + chart, then the trade card, then the
          stats / staking / holdings, then the list. Desktop: list | stock | trade, as before. */}
      <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)_380px]">
        {/* stock list */}
        <aside className="order-4 lg:order-none lg:col-start-1 lg:row-span-2 lg:row-start-1">
          <div className="glass flex max-h-[calc(100vh-140px)] flex-col overflow-hidden p-2 lg:sticky lg:top-4">
            <div className="relative px-1 pt-1">
              <svg className="pointer-events-none absolute left-4 top-1/2 mt-0.5 -translate-y-1/2 text-mut" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${stocks.length} stocks`} aria-label="Search stocks"
                className="w-full rounded-xl border border-white/[0.07] bg-white/[0.03] py-2 pl-8 pr-3 text-[13px] text-white outline-none placeholder:text-mut focus:border-white/20" />
            </div>
            {cats.length > 1 && (
              <div className="flex gap-1 px-1 pt-2">
                {(["all", ...cats] as const).map((c) => (
                  <button key={c} type="button" onClick={() => setCat(c)}
                    className={clsx("rounded-lg px-2.5 py-1 text-[11px] font-semibold transition [@media(pointer:coarse)]:min-h-9 [@media(pointer:coarse)]:px-3", cat === c ? "bg-white/10 text-white" : "text-mut hover:text-white")}>
                    {c === "all" ? "All" : MIRROR_CATEGORY_LABEL[c]}
                  </button>
                ))}
              </div>
            )}
            <ul className="mt-2 min-h-0 flex-1 overflow-y-auto pr-0.5">
              {list.map((s) => {
                const q = quote(s.symbol);
                const on = s.token === selected.token;
                return (
                  <li key={s.token}>
                    <button type="button" onClick={() => pick(s)}
                      className={clsx("group flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition",
                        on ? "bg-white/[0.07] ring-1 ring-white/10" : "hover:bg-white/[0.035]")}>
                      <MirrorLogo a={s} size={34} brand />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13px] font-semibold text-white">{s.mirrorSymbol}</span>
                        <span className="block truncate text-[11px] text-mut">{s.name}</span>
                      </span>
                      <span className="flex flex-col items-end gap-1">
                        <TickPrice value={rowOf(s)?.priceUsd ?? q?.last} className="text-[13px] text-white" prefix="" />
                        <ChangePill pct={q?.changePct} />
                      </span>
                    </button>
                  </li>
                );
              })}
              {!list.length && <li className="px-3 py-6 text-center text-[12px] text-mut">No match</li>}
            </ul>
          </div>
        </aside>

        {/* selected stock: price + chart */}
        <section className="order-1 min-w-0 lg:order-none lg:col-start-2 lg:row-start-1" aria-label={`${selected.mirrorSymbol} price`}>
          <div className="glass relative overflow-hidden p-5 sm:p-6">
            <div aria-hidden className={clsx("pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full blur-3xl", (dq?.changePct ?? 0) >= 0 ? "bg-emerald-400/[0.07]" : "bg-rose-400/[0.07]")} />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-center gap-3.5">
                <span className="rounded-2xl bg-white p-1.5 shadow-[0_8px_30px_-8px_rgba(255,255,255,0.25)]"><MirrorLogo a={selected} size={44} badge={false} brand /></span>
                <div>
                  <div className="flex items-center gap-2">
                    <h1 className="font-display text-[22px] font-semibold tracking-tight text-white">{selected.mirrorSymbol}</h1>
                    <span className="rounded-md border border-white/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-mut">{MIRROR_CATEGORY_LABEL[selected.category]}</span>
                    <AddToWalletButton stock={selected} />
                  </div>
                  <div className="text-[13px] text-mut">{selected.name}</div>
                </div>
              </div>
              <div className="text-right">
                <TickPrice value={hover?.c ?? px} className="font-display text-[34px] font-semibold leading-none tracking-tight text-white sm:text-[40px]" />
                <div className="mt-2 flex items-center justify-end gap-2">
                  {hover ? <span className="text-[12px] text-mut">{new Date(hover.t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span> : (
                    <>
                      {dq && <span className={clsx("font-mono text-[12px] tabular-nums", dq.change >= 0 ? "text-emerald-300" : "text-rose-300")}>{dq.change >= 0 ? "+" : "-"}${fmtPx(Math.abs(dq.change))}</span>}
                      <ChangePill pct={dq?.changePct} size="lg" />
                    </>
                  )}
                </div>
              </div>
            </div>
            <div className="relative mt-5">
              <PriceChart key={selected.symbol} ticker={selected.symbol} onHover={setHover} />
            </div>
          </div>
        </section>

        {/* stats, staking, holdings */}
        <section className="order-3 min-w-0 lg:order-none lg:col-start-2 lg:row-start-2" aria-label={`${selected.mirrorSymbol} details`}>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Market cap" value={supply != null && px ? fmtUsd(supply * px) : "-"} sub={supply != null ? `${fmtUnits(row!.supply, selected.decimals, 4)} on Arc` : undefined} />
            <Stat label="Backing" value={reserve != null ? `${fmtUnits(row!.reserve, selected.decimals, 4)} ${selected.symbol}` : "-"} sub={reserve != null && px ? fmtUsd(reserve * px) : undefined} />
            <Stat label="Backed 1:1" value={backed == null ? "-" : backed ? "Yes" : "In flight"} tone={backed ? "ok" : backed === false ? "warn" : undefined} sub={reserve != null && supply != null ? `${supply > 0 ? Math.min(999, (reserve / supply) * 100).toFixed(0) : "100"}%` : undefined} />
            <Stat label="Prev close" value={dq?.prevClose != null ? `$${fmtPx(dq.prevClose)}` : "-"} sub={dq?.ext ? `After hours $${fmtPx(dq.ext)}` : undefined} />
          </div>


          <div className="mt-4">
            <MirrorStake dep={dep} selected={selected} priceOf={(s) => rowOf(s)?.priceUsd ?? quote(s.symbol)?.last} divYield={dq?.divYield} buyHref="#mirror-trade" />
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-2">
            <Holdings dep={dep} priceOf={(s) => rowOf(s)?.priceUsd ?? quote(s.symbol)?.last} onPick={pick} />
            <Activity />
          </div>

          <details className="glass mt-4 p-4 text-[13px]">
            <summary className="cursor-pointer font-semibold text-white">About {selected.mirrorSymbol}</summary>
            <dl className="mt-3 grid gap-2 text-[12px]">
              <div className="flex justify-between gap-3"><dt className="text-mut">Tracks</dt><dd className="text-right text-white">{selected.name} ({selected.symbol})</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-mut">Backing</dt><dd className="text-right text-white">1:1 by the real stock token, held on its home chain (shown live above)</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-mut">Contract</dt><dd><a href={`${ARC_SCAN}/token/${selected.token}`} target="_blank" rel="noreferrer" className="font-mono text-white hover:underline">{selected.token.slice(0, 6)}…{selected.token.slice(-4)} ↗</a></dd></div>
              <div className="flex justify-between gap-3"><dt className="text-mut">Network</dt><dd className="text-white">Arc</dd></div>
            </dl>
          </details>
        </section>

        {/* trade */}
        <div id="mirror-trade" className="order-2 scroll-mt-20 lg:order-none lg:col-start-3 lg:row-span-2 lg:row-start-1 lg:sticky lg:top-4 lg:self-start">
          <MirrorTrade dep={dep} selected={selected} onSelect={pick} />
          {/* shown only once the owner's Arc -> HyperEVM -> Elysium route for this stock is live */}
          <div className="mt-4"><MoveToElysium stock={selected} /></div>
        </div>
      </div>
    </div>
  );
}
