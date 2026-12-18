"use client";
// Small shared pieces of the /stocks pages: the logo, the chain tag and number formats.
import { RemoteImgChain } from "@/components/TokenAvatar";
import { stockLogoUrls } from "@/lib/stockLogo";
import { ChainLogo } from "@/components/ChainLogo";
import { STOCK_CHAINS, type Stock } from "@/lib/stocks";
import type { StockMarket } from "@/lib/server/stocks";
import { DASH, fmtPct, fmtUsd, fmtUsdCompact } from "@/lib/format";

export type StockRow = Stock & { market: StockMarket | null };

export function StockLogo({ s, size = 32 }: { s: Stock; size?: number }) {
  const letters = s.symbol.replace(/x$|on$/, "").slice(0, 4);
  const fallback = (
    <span
      className="grid shrink-0 place-items-center rounded-full bg-white/[0.06] font-bold text-white/80 ring-1 ring-white/10"
      style={{ width: size, height: size, fontSize: Math.max(8, size / (letters.length + 1.2)) }}
    >
      {letters}
    </span>
  );
  return <RemoteImgChain srcs={stockLogoUrls(s.symbol, s.icon)} alt={s.symbol} size={size} className="shrink-0 rounded-full" fallback={fallback} />;
}

export function ChainTag({ chain }: { chain: Stock["chain"] }) {
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-mut">
      <ChainLogo chainKey={chain} size={12} />
      {STOCK_CHAINS[chain].label}
    </span>
  );
}

// One shared formatter for every figure (lib/format.ts): "-" for unknown, $0.0₅109 for tiny
// prices, $1.2M for magnitudes - the same marks the rest of UniPad prints.
export function usd(n: number | null | undefined): string {
  return fmtUsd(n);
}

export function compact(n: number | null | undefined): string {
  return fmtUsdCompact(n);
}

export function Change({ v }: { v: number | null | undefined }) {
  if (v == null || !Number.isFinite(v)) return <span className="text-mut" title="No 24h price to compare with">{DASH}</span>;
  return <span className={v >= 0 ? "text-up" : "text-down"}>{fmtPct(v, { sign: true, dp: 2 })}</span>;
}
