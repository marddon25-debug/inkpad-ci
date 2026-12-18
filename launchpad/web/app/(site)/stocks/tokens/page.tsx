"use client";
// /stocks/tokens - tokenized stocks on Robinhood Chain and Solana, bought and sold from your own wallet
// (/stocks itself is UniPad's own Uni-stocks exchange on Arc).
//
// The list is lib/generated/stocks.json (every token read on chain before it is listed) with live
// prices from /api/stocks. A price that could not be read shows a dash: nothing here is estimated.
import { useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { ISSUERS, type StockChain, type StockIssuer } from "@/lib/stocks";
import { StockLogo, ChainTag, Change, usd, compact, type StockRow } from "@/components/stocks/StockBits";
import { BetaNote, BetaTag } from "@/components/ui";

type Sort = "liq" | "vol" | "chg" | "sym";
const CHAIN_TABS: { k: StockChain | "all"; label: string }[] = [
  { k: "all", label: "All" },
  { k: "robinhood", label: "Robinhood Chain" },
  { k: "solana", label: "Solana" },
];

export default function StocksPage() {
  const q = usePoll<{ verifiedAt: string; pricedAt: number; stocks: StockRow[] }>(withBase("/api/stocks"), { every: 60_000, persist: true });
  const [search, setSearch] = useState("");
  const [chain, setChain] = useState<StockChain | "all">("all");
  const [issuer, setIssuer] = useState<StockIssuer | "all">("all");
  const [sort, setSort] = useState<Sort>("liq");
  const all = useMemo(() => q.data?.stocks ?? [], [q.data]);

  const shown = useMemo(() => {
    const t = search.trim().toLowerCase();
    const rows = all.filter((s) =>
      (chain === "all" || s.chain === chain) &&
      (issuer === "all" || s.issuer === issuer) &&
      (!t || s.symbol.toLowerCase().includes(t) || s.name.toLowerCase().includes(t) || s.address.toLowerCase() === t));
    const v = (s: StockRow) => sort === "liq" ? s.market?.liquidityUsd : sort === "vol" ? s.market?.volume24hUsd : s.market?.change24h;
    return rows.sort((a, b) => sort === "sym" ? a.symbol.localeCompare(b.symbol) : (v(b) ?? -Infinity) - (v(a) ?? -Infinity));
  }, [all, search, chain, issuer, sort]);

  const issuers = useMemo(() => [...new Set(all.filter((s) => chain === "all" || s.chain === chain).map((s) => s.issuer))], [all, chain]);

  return (
    <div className="mx-auto w-full max-w-[1100px]">
      <header className="mb-6">
        <h1 className="flex items-center gap-2 font-display text-3xl font-semibold tracking-[-0.03em] text-white sm:text-4xl">Stock tokens <BetaTag /></h1>
        <Link href="/stocks" className="mt-2 inline-flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-[13px] text-white hover:bg-white/[0.06]">
          Buy and sell Uni stocks on UniPad&apos;s exchange (Arc, USDC, backed 1:1) →
        </Link>
        <p className="mt-2 max-w-[64ch] text-[14px] leading-relaxed text-mut">
          Tokenized stocks on Robinhood Chain and Solana, traded from your own wallet.{" "}
          <Link href="/stocks/arc" className="text-acc hover:underline">Trade them on Arc with USDC →</Link>
        </p>
      </header>

      <BetaNote className="mb-5">
        Not for US persons (some issuers exclude other countries too). A token tracks a share, is not the share, and its issuer can freeze it.
      </BetaNote>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex gap-1" role="tablist" aria-label="Chain">
          {CHAIN_TABS.map((t) => (
            <button key={t.k} type="button" role="tab" aria-selected={chain === t.k} onClick={() => { setChain(t.k); setIssuer("all"); }}
              className={clsx("chip", chain === t.k ? "chip-ok" : "chip-mut")}>{t.label}</button>
          ))}
        </div>
        <select value={issuer} onChange={(e) => setIssuer(e.target.value as StockIssuer | "all")} aria-label="Issuer" className="input !w-auto !py-1.5 text-xs">
          <option value="all">All issuers</option>
          {issuers.map((i) => <option key={i} value={i}>{ISSUERS[i].label}</option>)}
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort" className="input !w-auto !py-1.5 text-xs">
          <option value="liq">Deepest liquidity</option>
          <option value="vol">24h volume</option>
          <option value="chg">24h change</option>
          <option value="sym">Ticker A-Z</option>
        </select>
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search ticker, name or address…" aria-label="Search stocks"
          className="input ml-auto w-full !py-1.5 text-xs sm:max-w-[260px]" />
      </div>

      {q.loading && !all.length ? (
        <div className="glass overflow-hidden" role="status" aria-label="Reading prices">
          {Array.from({ length: 10 }, (_, i) => (
            <div key={i} className="flex h-[56px] items-center gap-3 border-b border-white/[0.04] px-4">
              <span className="skeleton h-[30px] w-[30px] shrink-0 rounded-full" />
              <span className="skeleton h-3.5 w-40 rounded" />
              <span className="skeleton ml-auto h-3.5 w-16 rounded" />
            </div>
          ))}
        </div>
      ) : q.error && !all.length ? (
        <div className="glass p-6 text-[13px] text-warn">Couldn&apos;t load the list: {q.error}</div>
      ) : shown.length === 0 ? (
        <div className="glass p-6 text-[13px] text-mut">Nothing matches “{search.trim()}”.</div>
      ) : (
        <div className="glass overflow-hidden">
          <div className="hidden grid-cols-[minmax(0,2.2fr)_1fr_0.8fr_1fr_1fr] gap-3 border-b border-white/[0.06] px-4 py-2 text-[10px] uppercase tracking-wider text-mut sm:grid">
            <span>Stock</span><span className="text-right">Price</span><span className="text-right">24h</span><span className="text-right">Liquidity</span><span className="text-right">Volume 24h</span>
          </div>
          <ul>
            {shown.map((s) => (
              <li key={s.chain + s.address} className="[content-visibility:auto] [contain-intrinsic-size:auto_56px]">
                <Link href={`/stocks/${s.chain}/${s.address}`}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-white/[0.04] px-4 py-2.5 transition hover:bg-white/[0.03] sm:grid-cols-[minmax(0,2.2fr)_1fr_0.8fr_1fr_1fr]">
                  <span className="flex min-w-0 items-center gap-3">
                    <StockLogo s={s} size={30} />
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-semibold text-white">{s.symbol} <span className="font-normal text-mut">{s.name}</span></span>
                      <span className="flex flex-wrap items-center gap-x-2"><ChainTag chain={s.chain} /><span className="text-[11px] text-mut">· {ISSUERS[s.issuer].label}</span></span>
                    </span>
                  </span>
                  <span className="text-right font-mono text-[13px] text-white">
                    {usd(s.market?.priceUsd)}
                    <span className="block text-[11px] sm:hidden"><Change v={s.market?.change24h} /></span>
                  </span>
                  <span className="hidden text-right font-mono text-[12px] sm:block"><Change v={s.market?.change24h} /></span>
                  <span className="hidden text-right font-mono text-[12px] text-mut sm:block">{compact(s.market?.liquidityUsd)}</span>
                  <span className="hidden text-right font-mono text-[12px] text-mut sm:block">{compact(s.market?.volume24hUsd)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="mt-4 text-[11px] leading-relaxed text-mut">
        Not affiliated with Robinhood, Backed, Backpack or Ondo.{" "}
        <Link href="/rh" className="text-white/80 underline underline-offset-2 hover:text-white">Pair a launch with a stock</Link>
      </p>
    </div>
  );
}
