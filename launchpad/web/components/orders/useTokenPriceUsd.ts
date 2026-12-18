"use client";
// Seeds the limit / conditional tickets with the token's current USD price: the SAME price the order
// watcher compares (/api/live/conditions?quote=), so "now" on the ticket is what a trigger is checked
// against, and it also covers Arc tokens from other launchpads (KyberSwap-routed), where the market
// endpoint reads 0. Only runs with the advanced-orders flag ON. undefined until known.
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useWatchedQuote } from "@/lib/client/conditions";

export function useTokenPriceUsd(chain: string, token: string): number | undefined {
  const q = useWatchedQuote(LIVE_ORDERS_ENABLED ? chain : "", token, 10_000);
  return q?.priceUsd || undefined;
}
