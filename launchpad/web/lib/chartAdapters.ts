/**
 * Every chain's trade records -> the chart's ChartTrade (lib/chartTrades), in one place so each token
 * page draws its trades the same way and the tests can drive each chain's real shape. Pure.
 *
 * `k` is the chart's unit per quote unit: the quote's USD price on a USD chart, 1 on a quote chart.
 * `usdRate` is the quote's USD price when it was READ (0 = unknown): it only sizes the markers.
 */
import type { ChartTrade } from "./chartTrades";
import { afterOrFill } from "./chartOutliers";
import { tradeNearGross, tradePrice, type NearTrade } from "./near/events";

/** The house Trade (EVM pads, Arc v4, Sui/Aptos markets): /api/token/<a>/trades. */
export interface PadTradeLike { time: number; side: "buy" | "sell"; priceBase: number; baseAmount: number; tokenAmount: number; trader: string; txHash: string }
export function fromPadTrades(trades: readonly PadTradeLike[], k: number, usdRate: number): ChartTrade[] {
  return trades.map((t) => ({ time: t.time, side: t.side, price: t.priceBase * k, value: t.baseAmount * k, valueUsd: usdRate > 0 ? t.baseAmount * usdRate : 0, tokenAmount: t.tokenAmount, trader: t.trader, txHash: t.txHash }));
}

/** The terminal's tape (GeckoTerminal / on-chain swaps / Ekubo fills / Jupiter): already in USD. */
export interface TerminalTradeLike { time: number; side: "buy" | "sell"; priceUsd: number; valueUsd: number; tokenAmount: number; trader: string; txHash: string; /** Starknet: the pool price after the trade, which candles are drawn from (GT/DexScreener's rule) */ priceAfterUsd?: number }
export function fromTerminalTrades(trades: readonly TerminalTradeLike[]): ChartTrade[] {
  return trades.map((t) => ({ time: t.time, side: t.side, price: afterOrFill(t.priceUsd, t.priceAfterUsd), value: t.valueUsd, valueUsd: t.valueUsd, tokenAmount: t.tokenAmount, trader: t.trader, txHash: t.txHash }));
}

/** STARKPad's curve pad events (/api/starknet/curve?token=): STRK in wei, tokens 6 dp. */
export interface CurveTradeLike { tx: string; time: number; user: string; recipient: string; isBuy: boolean; quote: string; tokens: string; priceQuote: number }
export function fromCurveTrades(trades: readonly CurveTradeLike[], k: number, usdRate: number): ChartTrade[] {
  return trades.map((t) => {
    const strk = Number(t.quote) / 1e18;
    return { time: t.time, side: t.isBuy ? "buy" : "sell", price: t.priceQuote * k, value: strk * k, valueUsd: usdRate > 0 ? strk * usdRate : 0, tokenAmount: Number(t.tokens) / 1e6, trader: t.isBuy ? t.recipient : t.user, txHash: t.tx };
  });
}

/** A NEAR market's trades (seq-ordered; price = v_n / v_t after the trade). */
export function fromNearTrades(trades: readonly NearTrade[], k: number, usdRate: number): ChartTrade[] {
  return [...trades].sort((a, b) => a.seq - b.seq).map((t) => {
    const near = Number(tradeNearGross(t)) / 1e24;
    return { time: Math.floor(t.tsMs / 1000), side: t.isBuy ? "buy" : "sell", price: tradePrice(t) * k, value: near * k, valueUsd: usdRate > 0 ? near * usdRate : 0, tokenAmount: Number(t.tokens) / 1e6, trader: t.trader, txHash: t.txHash };
  });
}

/** A Stellar market's curve trades (/api/stellar/trades): stroops, price = v_n / v_t. */
export interface StellarTradeLike { ts: number; tx: string; trader: string; isBuy: boolean; xlm: string; tokens: string; vN: string; vT: string }
export function fromStellarTrades(trades: readonly StellarTradeLike[], k: number, usdRate: number): ChartTrade[] {
  return trades.map((t) => {
    const xlm = Number(BigInt(t.xlm)) / 1e7;
    return { time: t.ts, side: t.isBuy ? "buy" : "sell", price: (Number(BigInt(t.vN)) / Number(BigInt(t.vT))) * k, value: xlm * k, valueUsd: usdRate > 0 ? xlm * usdRate : 0, tokenAmount: Number(BigInt(t.tokens)) / 1e7, trader: t.trader, txHash: t.tx };
  });
}

/** A Tron market's CurveTrade events (sun, wei). */
export interface TronTradeLike { trader: string; isBuy: boolean; baseAmount: bigint; tokenAmount: bigint; timestamp: number; txid: string; priceTrx: number }
export function fromTronTrades(trades: readonly TronTradeLike[], k: number, usdRate: number): ChartTrade[] {
  return trades.map((t) => {
    const trx = Number(t.baseAmount) / 1e6;
    return { time: t.timestamp, side: t.isBuy ? "buy" : "sell", price: t.priceTrx * k, value: trx * k, valueUsd: usdRate > 0 ? trx * usdRate : 0, tokenAmount: Number(t.tokenAmount) / 1e18, trader: t.trader, txHash: t.txid };
  });
}
