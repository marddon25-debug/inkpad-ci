"use client";
// The viewer's own fill on a multi-chain token's remote market (a Robinhood hook, a Starknet extension): on the HOME
// token's tape and chart the moment its transaction confirms, as the row the server merge shows a few seconds later
// (lib/multichain/fillMerge.ts: the fill's gross home amounts, its chain, its tx, the viewer as trader). That row
// carries the same tx, so it replaces this one (lib/client/liveTrades.ts).
import { decodeEventLog, parseAbi, type Log } from "viem";
import { fillHomeAmounts, starknetFillHome } from "@/lib/multichain/fillMerge";
import { kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";

const HOOK_FILL = parseAbi(["event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 homeFee, uint64 mirrored, bool homeZeroForOne, int256 homeAmountSpecified, uint256 homeAmountOther)"]);
const QUOTE_DECIMALS = 6; // the home quote (Arc USDC)

function post(homeToken: string, chainId: number, tx: string, trader: string, f: { isBuy: boolean; tokenRaw: bigint; quoteRaw: bigint }, tokenDecimals: number): void {
  const tok = Number(f.tokenRaw) / 10 ** tokenDecimals, q = Number(f.quoteRaw) / 10 ** QUOTE_DECIMALS;
  if (!(tok > 0)) return;
  postOptimisticTrades(homeToken, [{ time: Math.floor(Date.now() / 1000), side: f.isBuy ? "buy" : "sell", priceBase: q / tok, baseAmount: q, tokenAmount: tok, trader, txHash: tx, venue: "pool", fromChain: chainId }]);
  kickTrades();
}

/** an EVM hook fill, from its confirmed receipt's logs */
export function postHookFill(homeToken: string, chainId: number, hook: string, logs: readonly Log[], trader: string, tx: string, tokenDecimals: number): void {
  for (const l of logs) {
    if (l.address.toLowerCase() !== hook.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: HOOK_FILL, data: l.data, topics: l.topics });
      return post(homeToken, chainId, tx, trader, { isBuy: e.args.isBuy, ...fillHomeAmounts(e.args) }, tokenDecimals);
    } catch { /* another event */ }
  }
}

/** a Starknet extension fill, from its confirmed receipt's events */
export function postStarknetFill(homeToken: string, chainId: number, pool: string, events: readonly { from_address: string; keys: string[]; data: string[] }[], fillSelector: string, trader: string, tx: string, tokenDecimals: number): void {
  const n = (h: string) => BigInt(h);
  const e = events.find((x) => n(x.from_address) === n(pool) && x.keys[0] && n(x.keys[0]) === n(fillSelector));
  if (e) post(homeToken, chainId, tx, trader, starknetFillHome(e.data), tokenDecimals);
}
