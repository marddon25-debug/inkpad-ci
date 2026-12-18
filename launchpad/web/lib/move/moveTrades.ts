/** Sui/Aptos trade rows (exact integers from each chain's `Trade` event) in the feed's Trade shape.
 *
 * `baseAmount` is what the trader paid (buy, fee included) or received (sell, fee taken).
 * `priceBase` is the spot price the trade left behind: the ratio of the market's reserves right
 * after it (both events carry them), which is exactly what the page header shows for the latest
 * trade, and what the EVM tape does. An average fill price would sit visibly off the header on a
 * steep curve. The two events count the fee on different sides:
 *   - Sui `sui_amount`: a buy's entered the curve (the buyer paid it plus the fee); a sell's left the
 *     reserves (the seller got it minus the fee).
 *   - Aptos `native_amount`: a buy's is the gross paid, fee included; a sell's is the net received.
 */
import type { AptosTradeRow } from "./aptosLaunchpad";
import type { SuiTradeRow } from "./suiLaunchpad";

export interface MoveTrade {
  time: number; // unix seconds
  side: "buy" | "sell";
  priceBase: number;
  baseAmount: number;
  tokenAmount: number;
  trader: string;
  txHash: string;
  venue: "curve" | "pool";
}

const units = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;
/** Native per whole token at the given raw reserves; 0 when either side is empty. */
const spot = (vN: bigint, vT: bigint, decimals: number, nativeDecimals: number) =>
  vN > 0n && vT > 0n ? units(vN, nativeDecimals) / units(vT, decimals) : 0;

export function suiTradeToTrade(t: SuiTradeRow, decimals: number, nativeDecimals: number): MoveTrade | null {
  if (t.tokenAmount <= 0n) return null;
  const tokens = units(t.tokenAmount, decimals);
  return {
    time: Math.floor(t.timeMs / 1000),
    side: t.isBuy ? "buy" : "sell",
    priceBase: spot(t.vN, t.vT, decimals, nativeDecimals) || units(t.suiAmount, nativeDecimals) / tokens,
    baseAmount: units(t.isBuy ? t.suiAmount + t.fee : t.suiAmount - t.fee, nativeDecimals),
    tokenAmount: tokens,
    trader: t.trader,
    txHash: t.digest,
    venue: t.inPool ? "pool" : "curve",
  };
}

export function aptosTradeToTrade(t: AptosTradeRow, decimals: number, nativeDecimals: number): MoveTrade | null {
  if (t.tokenAmount <= 0n) return null;
  const tokens = units(t.tokenAmount, decimals);
  return {
    time: Math.floor(t.timeMs / 1000),
    side: t.isBuy ? "buy" : "sell",
    priceBase: spot(t.vN, t.vT, decimals, nativeDecimals) || units(t.isBuy ? t.nativeAmount - t.fee : t.nativeAmount + t.fee, nativeDecimals) / tokens,
    baseAmount: units(t.nativeAmount, nativeDecimals),
    tokenAmount: tokens,
    trader: t.trader,
    txHash: t.hash,
    venue: t.phase === 1 ? "pool" : "curve",
  };
}
