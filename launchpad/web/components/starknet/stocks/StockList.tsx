"use client";
// The S- stocks list: logo, S- symbol and name, live price, 24h change and the "1:1 backed" badge. Prices are the real
// Robinhood Chain token's (an S- token is that token, held on Starknet; design §6), from the site's /api/stocks feed.
// Unknown = "-". Sort with the terminal's SpSelect.
import { useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { RemoteImgChain } from "@/components/TokenAvatar";
import { SpSelect } from "@/components/SpSelect";
import { ShieldCheck } from "@/components/icons";
import { stockLogoUrls } from "@/lib/stockLogo";
import { DASH, fmtPct, fmtUsd, fmtUsdCompact, known } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { SStock } from "./gate";

export interface Market { priceUsd: number | null; change24h: number | null; volume24hUsd?: number | null }

/** Tickers with a file in public/logos/stocks (svg + png). */
export const LOCAL_LOGOS = new Set(["AAPL", "COIN", "COST", "CRCL", "GOOGL", "META", "MSFT", "MSTR", "MU", "NVDA", "PLTR", "QQQ", "SGOV", "SPY", "TSLA", "TSM"]);

export function SLogo({ ticker, size = 32 }: { ticker: string; size?: number }) {
  const letters = ticker.slice(0, 4);
  const fallback = (
    <span className="grid shrink-0 place-items-center rounded-full bg-white/[0.06] font-bold text-white/80 ring-1 ring-white/10" style={{ width: size, height: size, fontSize: Math.max(8, size / (letters.length + 1.2)) }}>
      {letters}
    </span>
  );
  // our own file first (public/logos/stocks: one square vector set, each on its brand tile, so no mark vanishes on the
  // dark page and nothing waits on another site); the remote marks stay only as the fallback for a ticker without one
  const t = ticker.toUpperCase();
  const srcs = LOCAL_LOGOS.has(t) ? [`${process.env.NEXT_PUBLIC_BASE_PATH || ""}/logos/stocks/${t}.svg`, ...stockLogoUrls(ticker, null, true, true)] : stockLogoUrls(ticker, null, true, true);
  return <RemoteImgChain srcs={srcs} alt={`S-${ticker}`} size={size} className="shrink-0 rounded-full bg-white/[0.06] ring-1 ring-white/15" fallback={fallback} />;
}

/** "1:1 backed": each S- token has its real stock token locked on Robinhood Chain; the badge opens the proof. */
export function BackedBadge({ className }: { className?: string }) {
  const { t } = useT();
  return (
    <Link href="/starknet/stocks/backed" title="Each S- token has its real stock token locked on the stock chain. Open the live proof."
      className={clsx("inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-400/[0.07] px-2 py-0.5 text-[10.5px] font-semibold text-emerald-200 hover:border-emerald-300/60", className)}
      data-testid="sn-stocks-b-badge">
      <ShieldCheck size={11} aria-hidden />{t("1:1 backed")}
    </Link>
  );
}

const Change = ({ v }: { v: number | null | undefined }) =>
  known(v) ? <span className={v >= 0 ? "text-up" : "text-down"}>{fmtPct(v, { sign: true, dp: 2 })}</span> : <span className="text-mut" title="No 24h price to compare with">{DASH}</span>;

type Sort = "az" | "change" | "price";
const SORTS = [
  { v: "az" as const, label: "Name" },
  { v: "change" as const, label: "24h change" },
  { v: "price" as const, label: "Price" },
];

/** The rail's views (owner 2026-12-15: "add top volume, gainers and losers in stocks side"): A-Z, 24h volume (highest
 *  first), gainers (highest 24h change first) and losers (lowest first). A stock without the number goes last. */
export type RailView = "az" | "volume" | "gainers" | "losers";
export const RAIL_VIEWS: { id: RailView; label: string }[] = [{ id: "az", label: "A-Z" }, { id: "volume", label: "Volume" }, { id: "gainers", label: "Gainers" }, { id: "losers", label: "Losers" }];
export function railRows<T extends { token: string }>(rows: readonly T[], markets: Map<string, Market>, view: RailView): T[] {
  if (view === "az") return [...rows];
  const val = (s: T): number | null => {
    const m = markets.get(s.token.toLowerCase());
    const v = view === "volume" ? m?.volume24hUsd : m?.change24h;
    return known(v) ? v : null;
  };
  const dir = view === "losers" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x === null || y === null) return x === null ? (y === null ? 0 : 1) : -1;
    return dir * (x - y);
  });
}

/** The side rail (owner 2026-12-14, astock.fi style): search, then one tight row per stock with price and 24h change
 *  stacked on the right; scrolls inside its own column so the chart and the trade box stay in view. */
export function StockRail({ stocks, markets, picked, onPick, className }: { stocks: SStock[]; markets: Map<string, Market>; picked: string | null; onPick: (ticker: string) => void; className?: string }) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const [view, setView] = useState<RailView>("az");
  const found = stocks.filter((s) => !needle || s.ticker.toLowerCase().includes(needle) || s.name.toLowerCase().includes(needle) || s.symbol.toLowerCase().includes(needle));
  const rows = railRows(found, markets, view);
  return (
    <div className={clsx("glass flex min-h-0 flex-col rounded-3xl p-2.5", className)} data-testid="sn-stocks-b-list">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-1.5 pt-1">
        <p className="text-[12px] font-bold uppercase tracking-[0.14em] text-fg/80">Markets</p>
        <div className="flex max-w-full rounded-lg border border-white/[0.07] bg-white/[0.02] p-0.5 text-[10.5px] font-semibold">
          {RAIL_VIEWS.map((v) => (
            <button key={v.id} type="button" aria-pressed={view === v.id} onClick={() => setView(v.id)} data-testid={`sn-stocks-b-view-${v.id}`}
              className={clsx("whitespace-nowrap rounded-md px-1.5 py-0.5 transition", view === v.id ? (v.id === "gainers" ? "bg-up/15 text-up" : v.id === "losers" ? "bg-down/15 text-down" : "bg-white/[0.09] text-fg") : "text-mut hover:text-fg")}>{v.label}</button>
          ))}
        </div>
      </div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${stocks.length} stocks`} aria-label="Search S- stocks" className="input mb-2 w-full text-[13px]" />
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
        {rows.map((s) => {
          const mk = markets.get(s.token.toLowerCase());
          const on = picked === s.ticker;
          return (
            <li key={s.ticker}>
              <button type="button" onClick={() => onPick(s.ticker)} aria-pressed={on} data-testid="sn-stocks-b-row"
                className={clsx("relative flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition", on ? "bg-gradient-to-r from-emerald-400/[0.14] to-white/[0.03] ring-1 ring-inset ring-emerald-400/25" : "hover:bg-white/[0.045]")}>
                {on && <span aria-hidden className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-emerald-400" />}
                <SLogo ticker={s.ticker} size={30} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-semibold">{s.symbol}</span>
                  <span className="block truncate text-[11px] text-mut">{view === "volume" ? `Vol ${known(mk?.volume24hUsd) ? fmtUsdCompact(mk!.volume24hUsd) : DASH}` : s.name}</span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="num block text-[12.5px] font-semibold">{fmtUsd(mk?.priceUsd)}</span>
                  <span className={clsx("num mt-0.5 inline-block rounded-md px-1.5 py-px text-[10.5px] font-semibold", !known(mk?.change24h) ? "" : mk!.change24h! >= 0 ? "bg-up/10" : "bg-down/10")}><Change v={mk?.change24h} /></span>
                </span>
              </button>
            </li>
          );
        })}
        {!rows.length && <li className="px-2 py-6 text-center text-[12px] text-mut">No stock matches.</li>}
      </ul>
    </div>
  );
}

/** Phones and tablets: every stock one thumb-swipe away, above the chart (the full searchable list is further down). */
export function StockStrip({ stocks, markets, picked, onPick, className }: { stocks: SStock[]; markets: Map<string, Market>; picked: string | null; onPick: (ticker: string) => void; className?: string }) {
  return (
    <div className={clsx("-mx-1 flex snap-x gap-1.5 overflow-x-auto px-1 pb-1 [scrollbar-width:none]", className)} data-testid="sn-stocks-b-strip">
      {stocks.map((s) => {
        const mk = markets.get(s.token.toLowerCase());
        const on = picked === s.ticker;
        return (
          <button key={s.ticker} type="button" onClick={() => onPick(s.ticker)} aria-pressed={on}
            className={clsx("flex shrink-0 snap-start items-center gap-2 rounded-2xl border px-2.5 py-1.5 text-left transition", on ? "border-white/25 bg-white/[0.08]" : "border-white/[0.07] bg-white/[0.02]")}>
            <SLogo ticker={s.ticker} size={22} />
            <span>
              <span className="block text-[12px] font-semibold leading-tight">{s.ticker}</span>
              <span className="num block text-[10.5px] leading-tight"><Change v={mk?.change24h} /></span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function StockList({ stocks, markets, picked, onPick }: { stocks: SStock[]; markets: Map<string, Market>; picked: string | null; onPick: (ticker: string) => void }) {
  const { t } = useT();
  const [sort, setSort] = useState<Sort>("az");
  const [q, setQ] = useState("");
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = stocks.filter((s) => !needle || s.ticker.toLowerCase().includes(needle) || s.name.toLowerCase().includes(needle) || s.symbol.toLowerCase().includes(needle));
    const m = (s: SStock) => markets.get(s.token.toLowerCase());
    const by = (v: number | null | undefined) => (known(v) ? v : -Infinity);
    if (sort === "change") return [...list].sort((a, b) => by(m(b)?.change24h) - by(m(a)?.change24h));
    if (sort === "price") return [...list].sort((a, b) => by(m(b)?.priceUsd) - by(m(a)?.priceUsd));
    return list;
  }, [stocks, markets, sort, q]);

  return (
    <div className="space-y-2" data-testid="sn-stocks-b-list">
      <div className="flex items-center gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${stocks.length} S- stocks`} aria-label="Search S- stocks"
          className="input min-w-0 flex-1 text-[13px]" />
        <SpSelect label="Sort" prefix="Sort:" value={sort} options={SORTS} onChange={setSort} />
      </div>
      <div className="overflow-hidden rounded-2xl border border-white/[0.07]">
        <div className="hidden grid-cols-[minmax(0,1fr)_96px_80px_96px] gap-2 border-b border-white/[0.06] px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-mut sm:grid">
          <span>{t("Token")}</span><span className="text-right">{t("Price")}</span><span className="text-right">24h</span><span className="text-right">Backing</span>
        </div>
        <ul>
          {rows.map((s) => {
            const mk = markets.get(s.token.toLowerCase());
            const on = picked === s.ticker;
            return (
              <li key={s.ticker} className="border-b border-white/[0.04] last:border-0">
                <button type="button" onClick={() => onPick(s.ticker)} aria-pressed={on} data-testid="sn-stocks-b-row"
                  className={clsx("grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2.5 text-left transition sm:grid-cols-[minmax(0,1fr)_96px_80px_96px]", on ? "bg-[#EC796B]/10" : "hover:bg-white/[0.03]")}>
                  <span className="flex min-w-0 items-center gap-2.5">
                    <SLogo ticker={s.ticker} size={30} />
                    <span className="min-w-0">
                      <span className="block truncate text-[13.5px] font-semibold">{s.symbol}</span>
                      <span className="block truncate text-[11px] text-mut">{s.name}</span>
                    </span>
                  </span>
                  <span className="text-right sm:hidden">
                    <span className="num block text-[13px]">{fmtUsd(mk?.priceUsd)}</span>
                    <span className="num block text-[11px]"><Change v={mk?.change24h} /></span>
                  </span>
                  <span className="num hidden text-right text-[13px] sm:block">{fmtUsd(mk?.priceUsd)}</span>
                  <span className="num hidden text-right text-[12px] sm:block"><Change v={mk?.change24h} /></span>
                  <span className="hidden justify-end sm:flex"><span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-400/[0.07] px-2 py-0.5 text-[10.5px] font-semibold text-emerald-200"><ShieldCheck size={11} aria-hidden />{t("1:1 backed")}</span></span>
                </button>
              </li>
            );
          })}
          {!rows.length && <li className="px-3 py-6 text-center text-[12px] text-mut">No S- stock matches.</li>}
        </ul>
      </div>
    </div>
  );
}
