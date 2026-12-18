// Which token an order placed from the swap box is about (pure; components/swap/SwapOrders.tsx and both swap pages).
// The pair's non-quote side: buying the token = a buy order, selling it = a sell order. null = both sides are quote assets.
import type { OrderSide } from "@/lib/live/orders";

export interface SwapSideToken { address: string; symbol: string }

export function orderTokenOf(sell: SwapSideToken | null, buy: SwapSideToken | null, isQuote: (a: string) => boolean): { token: SwapSideToken; side: OrderSide } | null {
  if (buy && !isQuote(buy.address)) return { token: buy, side: "buy" };
  if (sell && !isQuote(sell.address)) return { token: sell, side: "sell" };
  return null;
}
