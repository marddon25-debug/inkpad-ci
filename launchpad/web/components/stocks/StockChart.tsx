"use client";
// A stock's price chart: GeckoTerminal's candles of its deepest pool (fetched from the viewer's
// browser, see useGtOhlcv), drawn by the app's own PriceChart. With no pool known yet, a flat
// line at the live price - never an invented history.
import dynamic from "next/dynamic";
import { useMemo } from "react";
import { useGtOhlcv } from "@/lib/client/chartData";
import type { Candle } from "@/components/PriceChart";
import type { Stock } from "@/lib/stocks";

const PriceChart = dynamic(() => import("@/components/PriceChart").then((m) => m.PriceChart), { ssr: false });

export function StockChart({ stock, pool, priceUsd }: { stock: Stock; pool?: string; priceUsd: number | null }) {
  // GeckoTerminal keys EVM pools in lower case; Solana addresses are case-sensitive.
  const evm = stock.chain === "robinhood";
  const gt = useGtOhlcv(pool ? stock.chain : "", pool ? (evm ? pool.toLowerCase() : pool) : "", evm ? stock.address.toLowerCase() : stock.address);
  const hasGt = Object.values(gt.data).some((b) => b && b.length > 0);
  const ohlcv = useMemo(() => (gt.key ? { data: gt.data, onTf: gt.onTf, initial: "15m" as const } : undefined), [gt.key, gt.data, gt.onTf]);
  const flat: Candle[] = useMemo(() => {
    if (hasGt || !(priceUsd && priceUsd > 0)) return [];
    const now = Math.floor(Date.now() / 1000);
    return [now - 3600, now].map((time) => ({ time, open: priceUsd, high: priceUsd, low: priceUsd, close: priceUsd, volume: 0 }));
  }, [hasGt, priceUsd]);
  return <PriceChart candles={flat} usd prefer={pool ? "candle" : undefined} ohlcv={ohlcv} />;
}
