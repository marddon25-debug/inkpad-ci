// Pure decode of an Arc v4 PoolManager Swap log into the launcher token's price (no I/O; unit-tested
// in scripts/order-book.test.mjs). lib/server/live/arcFeed.ts feeds it the logs.
import { arcV4ClampSqrt, arcV4Price } from "../arcV4Math";
import { ARC_V4_SWAP_TOPIC } from "../server/arcV4Events";

export interface FeedPrice {
  chain: "arc-mainnet";
  token: string;
  priceUsd: number;
  mcapUsd: number;
  priceBase: number;
  block: number;
  logIndex: number;
  /** ms epoch the log reached this process */
  seenAt: number;
  src: string;
  /** Pool state after the swap (raw, as strings), for instant local quotes in the page (lib/arcV4Quote.ts). */
  sqrtPriceX96?: string;
  liquidity?: string;
}
/** A watched pool: its token, the seeded clamp range and which side the token is (as arcLauncherPrice reads it). */
export interface FeedPool { token: string; lower: number; upper: number; t0: boolean }
const SUPPLY = 1_000_000_000;

export interface RawLog { address?: string; topics?: string[]; data?: string; blockNumber?: string; logIndex?: string; transactionHash?: string; removed?: boolean }

/** Decode one PoolManager Swap log into a price for a pool we watch (null = not ours / malformed). */
export function priceFromSwapLog(l: RawLog, pools: ReadonlyMap<string, FeedPool>, src: string, at = Date.now()): FeedPrice | null {
  if (l.removed || !l.topics || l.topics[0]?.toLowerCase() !== ARC_V4_SWAP_TOPIC.toLowerCase()) return null;
  const pool = pools.get(String(l.topics[1] || "").toLowerCase());
  if (!pool || typeof l.data !== "string" || l.data.length < 2 + 64 * 6) return null;
  // data: amount0, amount1, sqrtPriceX96, liquidity, tick, fee
  const sqrt = BigInt("0x" + l.data.slice(2 + 128, 2 + 192)) & ((1n << 160n) - 1n);
  const liquidity = BigInt("0x" + l.data.slice(2 + 192, 2 + 256)) & ((1n << 128n) - 1n);
  if (sqrt === 0n) return null;
  const priceBase = arcV4Price(arcV4ClampSqrt(sqrt, pool.lower, pool.upper), pool.t0);
  if (!(priceBase > 0)) return null;
  // USDC-quoted pools (the launcher only opens USDC pools): 1 USDC = $1, as quoteUsdInfo pegs it.
  return { chain: "arc-mainnet", token: pool.token, priceUsd: priceBase, mcapUsd: priceBase * SUPPLY, priceBase, block: Number(BigInt(l.blockNumber || "0x0")), logIndex: Number(BigInt(l.logIndex || "0x0")), seenAt: at, src, sqrtPriceX96: sqrt.toString(), liquidity: liquidity.toString() };
}

