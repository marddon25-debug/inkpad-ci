"use client";
// Price chart of a Stellar market's curve trades (from /api/stellar/trades, the durable index): each
// trade at its exact time and post-trade curve price v_n / v_t, in USD when XLM's price answered
// (else in XLM), through the app's PriceChart (every timeframe, buy / sell markers, the creator's own
// trades marked).
import { useMemo } from "react";
import { useChartRate } from "@/lib/client/useChartRate";
import dynamic from "next/dynamic";
import { fromStellarTrades } from "@/lib/chartAdapters";
import type { TradesState } from "./StellarMarket";

const PriceChart = dynamic(() => import("@/components/PriceChart").then((m) => m.PriceChart), { ssr: false, loading: () => <div className="h-64" /> });

export function StellarChart({ trades, symbol, xlmUsd = 0, creator }: { trades: TradesState | null; symbol: string; xlmUsd?: number; creator?: string }) {
  const rate = useChartRate(xlmUsd, "xlm");
  const chartTrades = useMemo(() => (trades?.trades.length ? fromStellarTrades(trades.trades, rate > 0 ? rate : 1, rate) : []), [trades, rate]);
  const devs = useMemo(() => new Set(creator ? [creator.toLowerCase()] : []), [creator]);
  return (
    <section className="glass space-y-2 p-4" aria-labelledby="stl-chart" data-testid="stl-chart" data-candles={chartTrades.length}>
      <h2 id="stl-chart" className="font-medium">{symbol} / {xlmUsd > 0 ? "USD" : "XLM"}</h2>
      {chartTrades.length > 0 ? <PriceChart trades={chartTrades} dev={devs} usd={xlmUsd > 0} quote={rate > 0 ? { symbol: "XLM", usd: rate } : null} /> : (
        <p className="text-sm text-mut">{!trades ? "Reading trades…" : trades.error ? `Couldn't read the chart's trades (${trades.error}).` : "No curve trades yet."}</p>
      )}
    </section>
  );
}
