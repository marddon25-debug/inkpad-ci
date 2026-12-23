// The site's trades as the chart takes them. (The shared lib/chartAdapters.ts does it for every chain there is and brings
// their event readers along.) `k`: the chart's unit for one coin of the pair, `usdRate`: that coin's dollar price when it was
// read, 0 = unknown.
import type { ChartTrade } from "@/lib/chartTrades";

interface Row { time: number; side: "buy" | "sell"; priceBase: number; baseAmount: number; tokenAmount: number; trader: string; txHash: string }
export const fromPadTrades = (trades: readonly Row[], k: number, usdRate: number): ChartTrade[] =>
  trades.map((t) => ({ time: t.time, side: t.side, price: t.priceBase * k, value: t.baseAmount * k, valueUsd: usdRate > 0 ? t.baseAmount * usdRate : 0, tokenAmount: t.tokenAmount, trader: t.trader, txHash: t.txHash }));
