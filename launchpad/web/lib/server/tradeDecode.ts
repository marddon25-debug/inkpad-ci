import { decodeEventLog, getAddress, parseAbiItem, toEventSelector } from "viem";

/**
 * TRADE LOGS -> TRADES, for the trade indexer (lib/server/tradeIndexer.ts). Pure: no network, so
 * the decoding is pinned by scripts/trade-store.test.mjs. One row shape for every venue: the pad's
 * CurveTrade, Uniswap-v2 pairs, v3 pools (and Pancake v3's 9-field Swap), v4 / Pancake Infinity
 * pool managers (Swap by pool id).
 */

/** One trade as an EVM stream stores it; the pad tape and the terminal tape are both views of it. */
export interface RawTrade {
  time: number;
  block: number;
  li: number;
  tx: string;
  side: "buy" | "sell";
  tokenAmount: number;
  quoteAmount: number;
  /** quote per token */
  priceQuote: number;
  trader: string;
  venue: "curve" | "pool";
}
export interface Leg {
  kind: "curve" | "pool" | "v4";
  /** pad, pool, or pool manager */
  addr: string;
  /** v4 pool id */
  id?: string;
  /** the token is the pool's token0 / currency0 */
  t0: boolean;
  tdec: number;
  qdec: number;
  /** Arc launch pool: history from the holder sweep */
  sweep?: boolean;
}
// ── events ──────────────────────────────────────────────────────────────────────────────────
const EV_CURVE = parseAbiItem("event CurveTrade(address indexed token, address indexed trader, bool isBuy, uint256 baseAmount, uint256 tokenAmount, uint256 virtualBase, uint256 virtualToken, uint256 tokensSold, uint64 timestamp)");
const EV_V2 = parseAbiItem("event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)");
const EV_V3 = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
const EV_V3P = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)");
export const EV_V4 = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");
export const EV_V4P = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee, uint16 protocolFee)");
export const SEL = {
  curve: toEventSelector(EV_CURVE), v2: toEventSelector(EV_V2), v3: toEventSelector(EV_V3), v3p: toEventSelector(EV_V3P),
  v4: toEventSelector(EV_V4), v4p: toEventSelector(EV_V4P),
};
export const POOL_TOPICS = [SEL.curve, SEL.v2, SEL.v3, SEL.v3p];
export const V4_TOPICS = [SEL.v4, SEL.v4p];

export interface RawLog { address: string; topics: `0x${string}`[]; data: `0x${string}`; blockNumber: string; transactionHash: string; logIndex: string; blockTimestamp?: string }

export function sqrtPrice(sqrtP: bigint, tokenIs0: boolean, tdec: number, qdec: number): number {
  if (sqrtP === 0n) return 0;
  const sp = Number(sqrtP) / 2 ** 96;
  const pRaw = sp * sp; // token1 per token0, raw units
  if (!isFinite(pRaw) || pRaw === 0) return 0;
  // raw quote per raw token, then to human units
  return (tokenIs0 ? pRaw : 1 / pRaw) * 10 ** (tdec - qdec);
}

export interface Decoded<S> { raw: RawTrade; st: S; needFrom: boolean }
export type Route<S> = { st: S; leg: Leg };
export function routeKey(addr: string, idOrToken: string): string {
  return `${addr.toLowerCase()}|${idOrToken.toLowerCase()}`;
}
export function decodeLogs<S>(logs: RawLog[], routes: Map<string, Route<S>[]>): Decoded<S>[] {
  const out: Decoded<S>[] = [];
  const num = (b: bigint, d: number) => Number(b) / 10 ** d;
  for (const l of logs) {
    const t0 = l.topics[0];
    let key = "";
    if (t0 === SEL.curve) key = routeKey(l.address, `0x${(l.topics[1] ?? "").slice(26)}`);
    else if (t0 === SEL.v4 || t0 === SEL.v4p) key = routeKey(l.address, l.topics[1] ?? "");
    else key = routeKey(l.address, "");
    const rs = routes.get(key);
    if (!rs) continue;
    for (const { st, leg } of rs) {
      try {
        const base = { block: Number(BigInt(l.blockNumber)), li: Number(BigInt(l.logIndex)), tx: l.transactionHash.toLowerCase(), time: 0 };
        if (t0 === SEL.curve) {
          const a = decodeEventLog({ abi: [EV_CURVE], data: l.data, topics: l.topics as [`0x${string}`, ...`0x${string}`[]] }).args as unknown as { trader: string; isBuy: boolean; baseAmount: bigint; tokenAmount: bigint; virtualBase: bigint; virtualToken: bigint; timestamp: bigint };
          const price = a.virtualToken > 0n ? Number((a.virtualBase * 10n ** 18n) / a.virtualToken) / 10 ** leg.qdec : 0;
          // needFrom: the pad names its caller, which is the fee router or the bundler for a trade sent through one; the
          // indexer swaps in the signer only for such a row (padActors.ts)
          out.push({ st, needFrom: true, raw: { ...base, time: Number(a.timestamp), side: a.isBuy ? "buy" : "sell", priceQuote: price, quoteAmount: num(a.baseAmount, leg.qdec), tokenAmount: num(a.tokenAmount, 18), trader: getAddress(a.trader), venue: "curve" } });
        } else if (t0 === SEL.v2) {
          const a = decodeEventLog({ abi: [EV_V2], data: l.data, topics: l.topics as [`0x${string}`, ...`0x${string}`[]] }).args as unknown as { amount0In: bigint; amount1In: bigint; amount0Out: bigint; amount1Out: bigint; to: string };
          const tIn = leg.t0 ? a.amount0In : a.amount1In, tOut = leg.t0 ? a.amount0Out : a.amount1Out;
          const qIn = leg.t0 ? a.amount1In : a.amount0In, qOut = leg.t0 ? a.amount1Out : a.amount0Out;
          const buy = tOut > 0n;
          const tokenAmount = num(buy ? tOut : tIn, leg.tdec), quoteAmount = num(buy ? qIn : qOut, leg.qdec);
          if (!(tokenAmount > 0) || !(quoteAmount > 0)) continue;
          out.push({ st, needFrom: !buy, raw: { ...base, side: buy ? "buy" : "sell", tokenAmount, quoteAmount, priceQuote: quoteAmount / tokenAmount, trader: getAddress(a.to), venue: "pool" } });
        } else if (t0 === SEL.v3 || t0 === SEL.v3p) {
          const a = decodeEventLog({ abi: [t0 === SEL.v3 ? EV_V3 : EV_V3P], data: l.data, topics: l.topics as [`0x${string}`, ...`0x${string}`[]] }).args as unknown as { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; recipient: string };
          const td = leg.t0 ? a.amount0 : a.amount1, qd = leg.t0 ? a.amount1 : a.amount0;
          const tokenAmount = Math.abs(num(td, leg.tdec)), quoteAmount = Math.abs(num(qd, leg.qdec));
          if (!(tokenAmount > 0) || !(quoteAmount > 0)) continue;
          const buy = td < 0n; // the pool paid the token out
          out.push({ st, needFrom: !buy, raw: { ...base, side: buy ? "buy" : "sell", tokenAmount, quoteAmount, priceQuote: sqrtPrice(a.sqrtPriceX96, leg.t0, leg.tdec, leg.qdec) || quoteAmount / tokenAmount, trader: getAddress(a.recipient), venue: "pool" } });
        } else if (t0 === SEL.v4 || t0 === SEL.v4p) {
          const a = decodeEventLog({ abi: [t0 === SEL.v4 ? EV_V4 : EV_V4P], data: l.data, topics: l.topics as [`0x${string}`, ...`0x${string}`[]] }).args as unknown as { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; sender: string };
          const td = leg.t0 ? a.amount0 : a.amount1, qd = leg.t0 ? a.amount1 : a.amount0;
          const tokenAmount = Math.abs(num(td, leg.tdec)), quoteAmount = Math.abs(num(qd, leg.qdec));
          if (!(tokenAmount > 0) || !(quoteAmount > 0)) continue;
          const buy = td > 0n; // v4 deltas are the swapper's: it received the token
          out.push({ st, needFrom: true, raw: { ...base, side: buy ? "buy" : "sell", tokenAmount, quoteAmount, priceQuote: sqrtPrice(a.sqrtPriceX96, leg.t0, leg.tdec, leg.qdec) || quoteAmount / tokenAmount, trader: getAddress(a.sender), venue: "pool" } });
        }
      } catch { /* a log that does not decode is not a trade */ }
    }
  }
  return out;
}

