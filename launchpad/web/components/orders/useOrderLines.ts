"use client";
// Gathers the connected wallet's OPEN order trigger prices for one token, as USD price lines for the
// chart (limit / stop / TP / SL / trailing). Scoped to chains where these orders exist (Kyber LO
// chains incl. Arc) and only when a wallet is connected, so it adds no polling elsewhere. Conditions
// are read through the cached session capability — it never prompts a signature from the chart.
import { useMemo } from "react";
import { useAccount } from "wagmi";
import { useLiveLimits } from "@/lib/client/limitOrders";
import { useConditions } from "@/lib/client/conditions";
import { orderChartLines, type OrderLineTone } from "@/lib/live/orders";
import { LO_USDC_BY_CHAINID } from "@/lib/live/kyberCheck";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";

export interface MarkerLine { price: number; color: string; title: string }
const TONE_COLOR: Record<OrderLineTone, string> = { buy: "#34d399", sell: "#f87171", tp: "#34d399", sl: "#f87171", trail: "#fbbf24" };

export function useOrderLines(chainId: number, token: string): MarkerLine[] {
  const { address } = useAccount();
  const supported = LIVE_ORDERS_ENABLED && chainId in LO_USDC_BY_CHAINID;
  const maker = supported && address ? address : undefined;
  const limits = useLiveLimits(maker, 20000);
  const conds = useConditions(maker, 15000);
  return useMemo(() => {
    if (!maker) return [];
    const t = token.toLowerCase();
    const out: MarkerLine[] = [];
    for (const o of limits.data?.open || []) {
      if (o.token.toLowerCase() !== t || !o.limitPriceUsd || o.limitPriceUsd <= 0) continue;
      out.push({ price: o.limitPriceUsd, color: o.side === "buy" ? TONE_COLOR.buy : TONE_COLOR.sell, title: (o.side === "buy" ? "Buy" : "Sell") + " limit" });
    }
    for (const o of conds.data?.open || []) {
      if (o.token.toLowerCase() !== t) continue;
      for (const l of orderChartLines(o)) out.push({ price: l.price, color: TONE_COLOR[l.tone], title: l.title });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [maker, token, limits.data, conds.data]);
}
