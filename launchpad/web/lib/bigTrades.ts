// Big trades (owner 2026-11-09: "highlight buys over 500 usd in value and sells as well .. everywhere, also, can be
// filtered and so on, and show biggest buys in 24 hours and biggest buys in 6 hours").
//
// One rule for the chart, the tape and the "Biggest" panel: a trade is BIG when its own USD value is KNOWN and at least
// BIG_TRADE_USD. A trade whose USD value is unknown (no quote price yet) is never big and never passes a $ filter: an
// unread price must not read as a whale. Only landed trades reach these helpers (callers pass their indexed tape).

export const BIG_TRADE_USD = 500;

/** The fields every tape here can provide. `usd` null/0 = unknown. */
export interface SizedTrade {
  time: number; // unix seconds
  side: "buy" | "sell";
  usd: number | null;
  tokenAmount: number;
  trader?: string;
  txHash?: string;
}

/** A known, positive USD value, else null. */
export function knownUsd(usd: number | null | undefined): number | null {
  return typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? usd : null;
}

export function isBigTrade(usd: number | null | undefined, min = BIG_TRADE_USD): boolean {
  const u = knownUsd(usd);
  return u !== null && u >= min;
}

export type SideFilter = "all" | "buy" | "sell";
export interface TradeFilter {
  side: SideFilter;
  /** 0 = any size (unknown USD included); above 0, only trades with a KNOWN USD value at or above it. */
  minUsd: number;
  /** Lowercase address substring; "" = any wallet. */
  wallet: string;
}
export const NO_FILTER: TradeFilter = { side: "all", minUsd: 0, wallet: "" };

export function filterTrades<T extends Omit<SizedTrade, "usd">>(rows: readonly T[], f: TradeFilter, usdOf: (t: T) => number | null): T[] {
  const w = f.wallet.trim().toLowerCase();
  return rows.filter((t) =>
    (f.side === "all" || t.side === f.side)
    && (!(f.minUsd > 0) || isBigTrade(usdOf(t), f.minUsd))
    && (!w || (t.trader ?? "").toLowerCase().includes(w)));
}

/** The `n` largest trades of `side` in the last `windowSec` (by known USD value, largest first). */
export function biggestTrades<T extends Omit<SizedTrade, "usd">>(rows: readonly T[], side: "buy" | "sell", windowSec: number, nowSec: number, usdOf: (t: T) => number | null, n = 10): { t: T; usd: number }[] {
  const from = nowSec - windowSec;
  const out: { t: T; usd: number }[] = [];
  for (const t of rows) {
    if (t.side !== side || t.time < from || t.time > nowSec + 60) continue;
    const u = knownUsd(usdOf(t));
    if (u !== null) out.push({ t, usd: u });
  }
  return out.sort((a, b) => b.usd - a.usd || b.t.time - a.t.time).slice(0, n);
}
