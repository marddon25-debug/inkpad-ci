"use client";
// The swap's Orders tab: limit / stop / TP-SL / trailing / % move / DCA on the pair already in the swap box, one tap from
// the swap itself. The order is on the pair's token (the side that isn't USDC or the chain's base asset), priced in USD by
// the same watcher as the token page. When it fires, the swap page switches back to Swap prefilled with the order's side
// and amount (EXECUTE_EVENT), and the user signs.
import { ConditionTicket } from "@/components/orders/ConditionTicket";
import { TwapTicket } from "@/components/orders/TwapTicket";

import { orderTokenOf, type SwapSideToken } from "@/lib/live/swapOrder";
export { orderTokenOf };

export function SwapOrders({ chain, sell, buy, isQuote, onPickToken }: {
  chain: string;
  sell: SwapSideToken | null;
  buy: SwapSideToken | null;
  isQuote: (a: string) => boolean;
  onPickToken: () => void;
}) {
  const pick = orderTokenOf(sell, buy, isQuote);
  if (!pick) {
    return (
      <div className="glass rounded-[22px] p-5 text-center">
        <p className="text-[13px] text-mut">Pick the token you want a limit, stop-loss or take-profit on.</p>
        <button type="button" onClick={onPickToken} className="btn-primary btn-lg mt-3 w-full">Select token</button>
      </div>
    );
  }
  return (
    <div className="glass rounded-[22px] p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="text-[13px] text-mut">Order on <span className="font-semibold text-white">${pick.token.symbol}</span></span>
        <button type="button" onClick={onPickToken} className="text-[12px] font-semibold text-acc hover:underline">Change</button>
      </div>
      {/* Keyed by token + side: a new pair starts a clean ticket on Limit, pointed the way the swap was. */}
      <ConditionTicket key={`${pick.token.address}|${pick.side}`} chain={chain} token={pick.token.address} symbol={pick.token.symbol} initialKind="limit" initialSide={pick.side} />
    </div>
  );
}

/** The swap's TWAP tab: the pair's token, the side the swap points to, sliced over time (components/orders/TwapTicket). */
export function SwapTwap({ chain, sell, buy, isQuote, onPickToken }: {
  chain: string;
  sell: SwapSideToken | null;
  buy: SwapSideToken | null;
  isQuote: (a: string) => boolean;
  onPickToken: () => void;
}) {
  const pick = orderTokenOf(sell, buy, isQuote);
  if (!pick) {
    return (
      <div className="glass rounded-[22px] p-5 text-center">
        <p className="text-[13px] text-mut">Pick the token to buy or sell in slices over time.</p>
        <button type="button" onClick={onPickToken} className="btn-primary btn-lg mt-3 w-full">Select token</button>
      </div>
    );
  }
  return (
    <div className="glass rounded-[22px] p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="text-[13px] text-mut">TWAP on <span className="font-semibold text-white">${pick.token.symbol}</span></span>
        <button type="button" onClick={onPickToken} className="text-[12px] font-semibold text-acc hover:underline">Change</button>
      </div>
      <TwapTicket key={`${pick.token.address}|${pick.side}`} chain={chain} token={pick.token.address} symbol={pick.token.symbol} initialSide={pick.side} />
    </div>
  );
}
