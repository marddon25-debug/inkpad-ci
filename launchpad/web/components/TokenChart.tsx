"use client";
import dynamic from "next/dynamic";
import { part } from "@/lib/inkpad/parts";
import { useMemo, useState } from "react";
import { geckoTerminalNetwork } from "@/lib/chains";
import { useGtOhlcv, usePadCandles } from "@/lib/client/chartData";
import type { ChartTrade } from "@/lib/chartTrades";
import type { Candle } from "./PriceChart";
import type { MarkerLine } from "./orders/useOrderLines";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { ChartBootPlaceholder } from "./ChartBoot";

// Our own lightweight-charts view. Kept as the single chart surface - no third-party embed,
// no external branding or venue labels on the page - just fed real candles from whichever
// source can supply them.
const PriceChart = dynamic(() => part(() => import("./PriceChart")).then((m) => m.PriceChart), { ssr: false, loading: () => <ChartBootPlaceholder /> });

/**
 * THE PRICE CHART of a launchpad token page, and only the chart - the trade tape is its own section.
 *
 * The token's own trades (the pad's curve events and its pool's Swap events, read on chain) are the
 * chart: candles on every timeframe, and the buy/sell markers. On a chain GeckoTerminal indexes, a
 * pool's longer history comes from its OHLCV (per timeframe, polled while shown) with the trades
 * folded in, because the indexer lags the chain by minutes and a token that traded seconds ago must
 * show that trade in its candle (lib/chartTrades). BNB Chain's keyless RPC caps eth_getLogs at ten
 * blocks, so there the indexer carries the history the trades can't.
 *
 * (It used to draw GeckoTerminal ALONE once it answered, fetched once per page view: trades made
 * after the page opened never reached the chart, and every trade newer than the indexer was missing.)
 */

const OrderLines = dynamic(() => part(() => import("@/components/inkpad/InkOrderLines")).then((m) => m.InkOrderLines), { ssr: false });
const NO_LINES: MarkerLine[] = [];

const ZERO = "0x0000000000000000000000000000000000000000";
/** A pair, a v3 pool, or a v4 pool's own number (GeckoTerminal files those under it). */
const isPool = (a?: string) => !!a && /^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(a) && a.toLowerCase() !== ZERO;

// A token can have a known price but no trade history yet (a fresh launch, or a pool that was
// seeded and never traded). Rather than a bare "No trades yet", draw a flat baseline at the
// current price so the chart always shows what the token is worth right now. Two identical
// points render as a flat line the moment the first real trade replaces them.
function baseline(v: number): Candle[] {
  if (!(v > 0)) return [];
  const now = Math.floor(Date.now() / 1000);
  return [
    { time: now - 3600, open: v, high: v, low: v, close: v, volume: 0 },
    { time: now, open: v, high: v, low: v, close: v, volume: 0 },
  ];
}

export function TokenChart({
  trades,
  usd,
  chainId,
  pool,
  token,
  hasPool,
  spotUsd = 0,
  spotBase = 0,
  dev,
  creator,
  quote,
  supply,
  padCandles,
  slim,
  pulse,
}: {
  /** The terminal's slimmer toolbar (PriceChart `slim`). */
  slim?: boolean;
  /** Bumped by the page when a trade of the viewer's lands: a brief ring at the newest bar (PriceChart `pulse`). */
  pulse?: number;
  /** The token's trades in the chart's unit (USD when `usd`, else the quote asset). */
  trades: ChartTrade[];
  usd: boolean;
  chainId: number;
  pool: string;
  token: string;
  hasPool: boolean;
  /** current price in USD / quote units - drawn as a flat baseline when there is no history */
  spotUsd?: number;
  spotBase?: number;
  dev?: ReadonlySet<string> | null;
  creator?: string | null;
  /** The quote asset and its USD price (a USD chart offers a toggle to it). */
  quote?: { symbol: string; usd: number } | null;
  /** Whole-token supply: enables the Price / MC (market cap) switch on a USD chart. */
  supply?: number;
  /** The house candles (/api/token/<a>/candles): the chart's history then comes from the server, folded from the same
   *  tape, and `trades` only needs the recent tail (the live edge and the markers). `k` = chart unit per quote unit, the
   *  same factor the page's fromPadTrades used. Without it the chart builds everything from `trades` as before. */
  padCandles?: { chain: string; k: number } | null;
}) {
  // The connected wallet's open order triggers for this token, drawn as horizontal lines (USD).
  const [orderLines, setOrderLines] = useState(NO_LINES);
  const net = geckoTerminalNetwork(chainId);
  // GeckoTerminal's candles are in USD: drawn only on a USD chart (with the quote's USD price unread
  // the trades stay in the quote asset, and the two would not line up).
  // (INK: its pools live inside one Uniswap contract, so the address asked for here is the pad's hook, which has no chart
  // of its own there. The house candles are this token's own trades from the first one on.)
  const useGt = !!net && hasPool && isPool(pool) && usd && padCandles?.chain !== "ink-mainnet";
  const gt = useGtOhlcv(useGt ? net! : "", useGt ? pool.toLowerCase() : "", useGt ? token.toLowerCase() : "");
  const pad = usePadCandles(padCandles?.chain ?? "", token, padCandles?.k ?? 1, !useGt && !!padCandles && padCandles.k > 0);
  const hasGt = Object.values(gt.data).some((b) => b && b.length > 0) || Object.values(pad.data).some((b) => b && b.length > 0);
  const ohlcv = useMemo(() => {
    if (gt.key) return { data: gt.data, onTf: gt.onTf, initial: "15m" as const };
    // the server's candles once it has answered with a timeframe pick ("tick": a history too short for candles, drawn
    // from the trades as before)
    if (pad.key && pad.initial && pad.initial !== "tick") return { data: pad.data, onTf: pad.onTf, initial: pad.initial, asOf: pad.asOf, more: pad.more, onOlder: pad.onOlder };
    return undefined;
  }, [gt.key, gt.data, gt.onTf, pad.key, pad.initial, pad.data, pad.onTf, pad.asOf, pad.more, pad.onOlder]);
  // No trade and no indexer history: a flat line at the current price, so a priced token never renders blank.
  // (built once per price: a fresh `now` on every render slid the flat line along on each poll)
  const flatAt = !trades.length && !hasGt ? (usd ? spotUsd : spotBase) : 0;
  const flat = useMemo(() => baseline(flatAt), [flatAt]);
  const chart = <PriceChart slim={slim} pulse={pulse} candles={flat} trades={trades} usd={usd} prefer={useGt ? "candle" : undefined} ohlcv={ohlcv} dev={dev} creator={creator} quote={quote} markerLines={orderLines} supply={supply} defaultMode={supply ? "mcap" : "price"} />;
  return LIVE_ORDERS_ENABLED ? <><OrderLines chainId={chainId} token={token} onLines={setOrderLines} />{chart}</> : chart;
}
