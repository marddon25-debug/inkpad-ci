import { after } from "next/server";
import { LruMap } from "@/lib/lruMap";
import "server-only";
import { kvLoad, kvSave } from "./kv";
import { parseAbiItem, formatUnits, getAddress } from "viem";
import { clientsFor } from "./client";
import { mapLimited, swrCache } from "./cache";
import { getToken, getTrades, listTokens, sanitizeLogo, type TokenSummary, type Trade } from "./read";
import { marketData } from "./marketdata";
import { evmHolders, holderScanChain } from "./evmHolders";
import { storedEvmRows } from "./tradeStore";
import { platformAddresses } from "./padWiring";
import { platformHolderAddresses } from "./platformHolders";
import { UNREAD_LIQUIDITY } from "@/lib/unread";
import type { Candle } from "@/components/PriceChart";
import type { TradeHistory } from "@/lib/tradeHistory";
import { GT_API, GT_NETWORK, STARKNET_GT_NETWORK, STARKNET_SELECTORS, feltHex, parseGtHolders, parseGtTrades, starknetUint } from "@/lib/terminalGt";
import { JUP_DATA_API, isSolanaAddress, jupNextPage, parseJupAsset, parseJupTrades } from "@/lib/terminalSol";
import { idRules, indexedChain, parseGtToken, tokenId, type IndexedChain } from "@/lib/terminalChains";
import { getLaunch } from "./starknet/launches";
import { externalTokens, FEATURED_TOKENS, HIDDEN_TOKENS } from "./starknet/external";
import { CORE_TOKENS, EXTRA_QUOTES, LAUNCH_QUOTES } from "../starknet/constants";
import { quoteUsd as snQuoteUsd } from "./starknet/prices";
import { tokenFirstBlock, tokenMarket, tokenMarketCached } from "./starknet/market";
import { launchMarket, launchStatus, type LaunchTrade } from "./starknet/tape";
import { deployerCached, deployerOf } from "./starknet/deployer";
import { lpLockOf } from "./starknet/lpLock";
import { chartFills, poolRows, poolSetOf, tapeFills, type PoolRow } from "../starknet/poolSet";
import { dropLegCopies, mergeTxLegs } from "../tapeLegs";
import { SN_MARKET_COOL_MS, cooldowns, logLimiter, marketWaitPlan, withinOrNull } from "../starknet/marketDeadline";
/** Tokens whose market read missed its deadline lately (lib/starknet/marketDeadline.ts). */
const snMarketCool = cooldowns();
import { scanHolders, snNotTokenProof, tokenMeta } from "./starknet/tokens";
import { isRateLimit, rpcSlot, snBgBacklogged, snCall, snInBackground, snNodeRefused, snPromote, snShared, starknetNodes } from "./starknet/rpc";
import { MOVE_TERMINAL, baseUnits, isMoveTerminalChain, moveShort, moveTokenId, moveTrader, moveTxId, type MoveTerminalChain } from "@/lib/terminalMove";

/**
 * TERMINAL - a lemon.fun-style pro view for ANY token on a served chain, not just ours.
 *
 * Our own read path (read.ts) only understands launchpad tokens: it enumerates the pad and
 * reads the curve. A terminal for an arbitrary address needs different sources, all keyless:
 *
 *   - Dexscreener  price / mcap / liquidity / per-window volume+txns+change, the main pair,
 *                  logo and socials. One call, covers every DEX on the chain.
 *   - on-chain     the pair's v3 Swap events -> live trades tape + tick candles. The public
 *                  RPC is used directly (Robinhood's blockscout eth-rpc 429s under load, and
 *                  its plain RPC serves 50k+-block filtered getLogs).
 *   - Blockscout   holder count + top holders (v2 REST). 429-prone: failures degrade to
 *                  status "unavailable", never to a fake zero - unread is not zero.
 *
 * Everything is swr-cached per (chain, token): the tape feels live at fresh=10s while a
 * burst of viewers costs one upstream sweep.
 */

export interface TerminalTrade {
  time: number; // unix seconds, ASCENDING like the house Trade shape
  side: "buy" | "sell";
  priceUsd: number;
  tokenAmount: number;
  quoteAmount: number;
  valueUsd: number;
  trader: string;
  txHash: string;
  /** Starknet: the relayer / router the trade went through ("pump.fun", "AVNU"); `trader` is the end wallet
   *  (lib/starknet/realTrader.ts) */
  via?: string;
}

export interface TerminalData {
  chain: string;
  address: string;
  /** launched on OUR pad -> the client renders the real TradePanel instead of deep links */
  ours: boolean;
  info: {
    name: string;
    symbol: string;
    decimals: number;
    totalSupply: number;
    logo: string;
    websites: string[];
    socials: { type: string; url: string }[];
  };
  pair: {
    address: string;
    dexId: string;
    label: string;
    url: string;
    quoteSymbol: string;
    quoteAddress: string;
    createdAt: number;
    /** how many pairs DS indexes for this token on this chain (we read the deepest) */
    pairCount: number;
  } | null;
  stats: {
    priceUsd: number;
    priceNative: number;
    mcapUsd: number;
    fdvUsd: number;
    liquidityUsd: number;
    vol: { m5: number; h1: number; h6: number; h24: number };
    buys: { m5: number; h1: number; h6: number; h24: number };
    sells: { m5: number; h1: number; h6: number; h24: number };
    change: { m5: number; h1: number; h6: number; h24: number };
    /** the pool's reserves did not read: the page shows liquidity as "-", not $0 */
    liquidityUnread?: boolean;
  } | null;
  holders: {
    status: "ok" | "unavailable";
    count: number;
    transfers: number;
    top: { address: string; pct: number }[];
    top10Pct: number;
    /** false when only the COUNT is known (no distribution): the page hides the top-10 row. */
    top10Known?: boolean;
    /** unix seconds the source last refreshed these figures, when it says (GeckoTerminal does). */
    asOf?: number;
    /** our own Transfer sweep is still reading the token's history (the page says so). */
    scanning?: boolean;
  };
  trades: TerminalTrade[];
  candles: Candle[];
  at: number;
  /** Nothing computed yet for this token (any chain), or Starknet's cold-server basics only:
   *  trades, chart and holders are loading. */
  partial?: boolean;
  /** How much of the tape the trade store holds (lib/tradeHistory.ts); set by the route. */
  history?: TradeHistory;
  /** The trade store is still reading this token's history. */
  syncing?: boolean;
  /** A token launched in UniPad's Starknet section (checked on chain when it was listed). */
  /** Launched on another Starknet launchpad (traded on STARKPad too). */
  /** Starknet: the token's Ekubo pools, deepest first (lib/starknet/poolSet.ts): pair, fee, liquidity, 24 h volume,
   *  which one sets the price and which hold real liquidity. Absent = not read yet. */
  pools?: PoolRow[];
  /** Starknet: the one wallet that deployed the token (lib/server/starknet/deployer.ts); absent = unknown, no label */
  deployer?: string;
  starknetLaunch?: { creator: string; startMcapUsd: number; pooledPct: number; quoteSymbol: string; txHash: string; createdAt: number; description?: string; version?: 1 | 2; allocations?: { to: string; pct: number }[]; official?: boolean; kyc?: boolean; holdersBps?: number; taxBps?: number; burnBps?: number; /** live-contract audit H-1 (lib/starknet/lockState.ts) */ lpLock?: "locked" | "not-effective" | "unknown"; /** v7 fee split as recorded (lib/starknet/feeSplit.ts); absent = unknown */ split?: unknown };
}

// Dexscreener's chain ids for the chains we serve. A chain not listed here still renders -
// DS stats just come back null and the page says so.
const DS_CHAIN: Record<string, string> = {
  robinhood: "robinhood",
  "bsc-mainnet": "bsc",
  "base-mainnet": "base",
  "monad-mainnet": "monad",
  "arc-mainnet": "arc", // listed by DS as "arc" (checked 2026-10-10)
  "zksync-mainnet": "zksync", // DS lists the ZK token under "zksync" (checked 2026-10-16)
  "base-sepolia": "", // DS does not index testnets
};

const SWAP_V3 = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
);
// Pancake v3 packs an extra two fee fields; same first four args we need. Decoded separately
// so a BSC pair's tape is not silently empty.
const SWAP_PANCAKE_V3 = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)",
);
const SWAP_V2 = parseAbiItem(
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
);

const ERC20_META = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A Uniswap v4 pool id (the PoolManager's bytes32 key): GeckoTerminal serves its trades by it. */
const V4_POOL_ID = /^0x[0-9a-fA-F]{64}$/;

/** Dexscreener metadata is third-party, creator-controlled data. Only return bounded HTTP(S)
 * URLs to the client; otherwise a crafted token listing could become a javascript:/data:
 * navigation when a user clicks its project or social link. */
function safeHttpUrl(v: unknown, max = 500): string {
  const raw = typeof v === "string" ? v.trim().slice(0, max) : "";
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString().slice(0, max) : "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Dexscreener
// ---------------------------------------------------------------------------

interface DsPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  labels?: string[];
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; name: string; symbol: string };
  priceNative: string;
  priceUsd: string;
  txns: Record<string, { buys: number; sells: number }>;
  volume: Record<string, number>;
  priceChange: Record<string, number>;
  liquidity?: { usd: number; base: number; quote: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: { imageUrl?: string; websites?: { url: string }[]; socials?: { type: string; url: string }[] };
}

async function dsLookup(chainKey: string, address: string): Promise<{ pair: DsPair | null; count: number; pools: string[] }> {
  const ds = DS_CHAIN[chainKey];
  if (!ds) return { pair: null, count: 0, pools: [] };
  const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`dexscreener ${r.status}`);
  const d = (await r.json()) as { pairs?: DsPair[] };
  // A Uniswap v4 pool is named by its 32-byte pool id, not an address: it counts too. Leaving v4
  // out made Arc's FAZE (its whole market is a v4 FAZE/USDC pool, $161K deep) read as its dead
  // $0.82 v3 pair: "Liquidity $1", no volume, no trades (measured on production 2026-10-17).
  const mine = (d.pairs ?? []).filter(
    (p) =>
      p.chainId === ds &&
      p.baseToken?.address?.toLowerCase() === address.toLowerCase() &&
      (EVM_ADDRESS.test(String(p.pairAddress ?? "")) || V4_POOL_ID.test(String(p.pairAddress ?? ""))) &&
      EVM_ADDRESS.test(String(p.quoteToken?.address ?? "")),
  );
  mine.sort((a, b) => num(b.liquidity?.usd) - num(a.liquidity?.usd));
  // ALL pool addresses, not just the deepest: every pool's LP balance must be excluded from
  // holder concentration or a token split across 2 pools reads as a whale-held 40%+.
  return { pair: mine[0] ?? null, count: mine.length, pools: mine.map((p) => p.pairAddress).filter((a) => EVM_ADDRESS.test(a)) };
}

// ---------------------------------------------------------------------------
// GeckoTerminal (indexed trades + holder distribution, keyless)
// ---------------------------------------------------------------------------

// Measured 2026-10-10: the on-chain swap scan returns NOTHING on Base (Blockscout's eth-rpc sits
// behind a Cloudflare challenge, mainnet.base.org answers "request limit reached") and BSC (both
// keyless RPCs rate-limit), and Blockscout's v2 REST answers 403 on Base and Robinhood, so the
// tape, chart and holders were empty for every token. GeckoTerminal's indexed endpoints serve the
// last 300 trades and the holder distribution in one call each, on every chain served here.
const GT_NET = GT_NETWORK;
// The keyless quota is per IP (about 30/min, shared by everything on the host): one paced lane
// per process, and a 429 is "unread", never an empty answer.
let gtNext = 0;
async function gtGet(path: string): Promise<any | null> {
  const wait = gtNext - Date.now();
  gtNext = Math.max(Date.now(), gtNext) + 2_100;
  if (wait > 0) {
    if (wait > 6_000) return null; // a queue this long means the lane is saturated: skip, do not stall the page
    await new Promise((r) => setTimeout(r, wait));
  }
  try {
    const r = await fetch(`${GT_API}${path}`, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function gtTrades(chainKey: string, pool: string, token: string): Promise<TerminalTrade[] | null> {
  const net = GT_NET[chainKey];
  if (!net) return null;
  const j = await gtGet(`/networks/${net}/pools/${pool.toLowerCase()}/trades`);
  return parseGtTrades(j?.data, token);
}

// Holder counts move slowly; GeckoTerminal itself refreshes them hourly. 10 minutes per token
// keeps the per-IP quota for the tape.
const gtHolderCache = new Map<string, { at: number; v: TerminalData["holders"] }>();
async function gtHolders(chainKey: string, address: string): Promise<TerminalData["holders"] | null> {
  const net = GT_NET[chainKey];
  if (!net) return null;
  const key = `${net}|${address.toLowerCase()}`;
  const hit = gtHolderCache.get(key);
  if (hit && Date.now() - hit.at < 600_000) return hit.v;
  const parsed = parseGtHolders(await gtGet(`/networks/${net}/tokens/${address.toLowerCase()}/info`));
  if (!parsed) return hit?.v ?? null; // unread: the last good answer, else unavailable
  const v: TerminalData["holders"] = { status: "ok", count: parsed.count, transfers: 0, top: [], top10Pct: parsed.top10Pct, asOf: parsed.asOf };
  if (gtHolderCache.size > 500) gtHolderCache.clear();
  gtHolderCache.set(key, { at: Date.now(), v });
  return v;
}

const tickCandles = (trades: TerminalTrade[]): Candle[] =>
  trades
    .filter((t) => t.priceUsd > 0)
    .map((t) => ({ time: t.time, open: t.priceUsd, high: t.priceUsd, low: t.priceUsd, close: t.priceUsd, volume: t.valueUsd }));

// ---------------------------------------------------------------------------
// Blockscout holders
// ---------------------------------------------------------------------------

async function bsHolders(
  chainKey: string,
  address: string,
  totalSupply: number,
  tokenDecimals: number,
  exclude: string[],
): Promise<TerminalData["holders"]> {
  const { cfg } = clientsFor(chainKey);
  const none: TerminalData["holders"] = { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 };
  if (!cfg.blockscout) return none;
  try {
    const base = `${cfg.blockscout}/api/v2/tokens/${address}`;
    const [counters, holders] = await Promise.all([
      fetch(`${base}/counters`, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)),
      fetch(`${base}/holders`, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (!counters && !holders) return none;
    // Concentration means WALLETS: the pool's own balance and burned supply are not holders
    // in the sense the number is read (lemon.fun and DS exclude them the same way).
    const skip = new Set(
      [...exclude, "0x000000000000000000000000000000000000dEaD", "0x0000000000000000000000000000000000000000"].map((a) => a.toLowerCase()),
    );
    const items: any[] = (holders?.items ?? []).filter(
      (h: any) => !skip.has(String(h?.address?.hash ?? h?.address ?? "").toLowerCase()),
    );
    const top = items.slice(0, 10).map((h) => ({
      address: String(h?.address?.hash ?? h?.address ?? ""),
      pct: totalSupply > 0 ? (num(formatUnits(BigInt(h?.value ?? "0"), tokenDecimals)) / totalSupply) * 100 : 0,
    }));
    return {
      status: "ok",
      count: num(counters?.token_holders_count),
      transfers: num(counters?.transfers_count),
      top,
      top10Pct: Math.min(100, top.reduce((s, t) => s + t.pct, 0)),
    };
  } catch {
    return none; // unread is not zero - status carries the difference
  }
}

// ---------------------------------------------------------------------------
// On-chain swaps -> tape + tick candles
// ---------------------------------------------------------------------------

const MAX_TRADES = 400;

async function scanSwaps(
  chainKey: string,
  pool: string,
  token: string,
  tokenDecimals: number,
  quoteDecimals: number,
  quoteUsd: number,
): Promise<{ trades: TerminalTrade[]; candles: Candle[] }> {
  // Client selection MIRRORS read.ts getEventsChunked, the proven path: try Blockscout's
  // indexed one-shot first (Base has it; Robinhood has it but 429s), and on failure fall back
  // to windows on the RIGHT client - publicClient for blockscout chains (Robinhood's public RPC
  // serves 50k-block getLogs; Base's does too), logClient for the rest (Monad's drpc archive,
  // ~899-block windows). Forcing logClient everywhere broke Robinhood (its blockscout 429s).
  const c = clientsFor(chainKey);
  const { cfg, publicClient, logClient } = c;
  const head = await publicClient.getBlockNumber();

  // token0 orients buy/sell: v3 amounts are the POOL's deltas (positive = pool received).
  const token0 = (await publicClient.readContract({
    address: pool as `0x${string}`,
    abi: ERC20_META,
    functionName: "token0",
  })) as string;
  const tokenIs0 = token0.toLowerCase() === token.toLowerCase();

  // Which Swap shape this pair emits is decided EMPIRICALLY (topic0 differs for all three, so a
  // wrong guess returns zero logs, not garbage): canonical v3, Pancake-v3's 9-field variant, v2.
  const CANDS = [[SWAP_V3, false], [SWAP_PANCAKE_V3, false], [SWAP_V2, true]] as const;
  const MAX_RANGE = 1_000_000n; // recent window - enough for a live tape, bounded so a one-shot stays sane
  const floor = head > MAX_RANGE ? head - MAX_RANGE : 0n;
  let logs: any[] = [];
  let ev: any = null;
  let isV2 = false;

  // 1) Blockscout indexed one-shot, guarded by the shared 60s circuit breaker.
  const bsOk = c.blockscout && (!c.blockscoutDownUntil || Date.now() > c.blockscoutDownUntil);
  if (bsOk) {
    try {
      for (const [e, v2] of CANDS) {
        const l = await logClient.getLogs({ address: pool as `0x${string}`, event: e as any, fromBlock: floor, toBlock: head });
        if (l.length) { ev = e; isV2 = v2; logs = l; break; }
      }
      // Blockscout's eth-rpc answers at most 1,000 logs, the OLDEST of the range: a busy pool came
      // back as its trades from two months ago (zkSync ZK/WETH, 2026-10-16) and never its newest.
      // A full page is not the tape: keep the shape, sweep newest-first below.
      if (logs.length >= 1000) logs = [];
      c.blockscoutDownUntil = undefined;
    } catch {
      c.blockscoutDownUntil = Date.now() + 60_000;
      logs = [];
    }
  }

  // 2) Windowed fallback on the client that actually serves this chain's getLogs.
  if (!logs.length) {
    const fb = c.blockscout ? publicClient : logClient;
    const step = BigInt(Math.max(10, cfg.logStep ?? 6000));
    const WINDOW_CAP = 120;
    const BUDGET_MS = 8000;
    const t0 = Date.now();
    let hi = head;
    let windows = 0;
    while (hi > floor && logs.length < MAX_TRADES && windows < WINDOW_CAP && Date.now() - t0 < BUDGET_MS) {
      windows++;
      const lo = hi > step ? hi - step : 0n;
      try {
        if (ev) {
          const l = await fb.getLogs({ address: pool as `0x${string}`, event: ev, fromBlock: lo, toBlock: hi });
          logs = [...l, ...logs];
        } else {
          for (const [e, v2] of CANDS) {
            const l = await fb.getLogs({ address: pool as `0x${string}`, event: e as any, fromBlock: lo, toBlock: hi });
            if (l.length) { ev = e; isV2 = v2; logs = [...l, ...logs]; break; }
          }
        }
      } catch {
        /* a single window the RPC refused - keep sweeping */
      }
      if (lo === 0n) break;
      hi = lo - 1n;
    }
  }
  if (!logs.length) return { trades: [], candles: [] };
  logs.sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0));
  logs = logs.slice(-MAX_TRADES);

  const tsOf = await blockClock(publicClient, logs.map((l) => BigInt(l.blockNumber)), head, chainKey);

  const trades = decodeSwaps(logs, isV2, tokenIs0, tokenDecimals, quoteDecimals, quoteUsd, tsOf);
  // (the pool's event shape, for the live head reads below)
  swapShape.set(`${chainKey}|${pool.toLowerCase()}`, { ev, isV2, tokenIs0 });

  // Tick candles, one per trade - PriceChart's own TF chips re-bucket them.
  return { trades, candles: tickCandles(trades) };
}

/**
 * Block -> unix seconds for a sweep's logs, from a few real headers instead of one per trade: exact
 * for the newest 24 distinct blocks (the live end of the chart) and for 12 anchors spread over the
 * older ones, piecewise-linear between those. One straight line from the oldest log to the head (the
 * old model) put trades HOURS off on a chain whose block time is not constant (Arc: sub-second blocks
 * under load, long gaps idle), and the chart then drew them in candles they were never in. Headers
 * are immutable: kept per chain, so a refresh only reads the blocks it has not seen.
 */
const headerTs = new Map<string, number>();
export async function blockClock(pub: { getBlock: (a: { blockNumber: bigint }) => Promise<{ timestamp: bigint }> }, blocks: bigint[], head: bigint, chainKey = ""): Promise<(bn: bigint) => number> {
  const uniq = [...new Set(blocks.map(String))].map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const newest = uniq.slice(-24);
  const older = uniq.slice(0, -24);
  const pick: bigint[] = [...newest, head];
  if (older.length) for (let i = 0; i < 12; i++) pick.push(older[Math.round((i * (older.length - 1)) / 11)]);
  const anchors = [...new Set(pick.map(String))].map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // At most 4 header reads in flight: up to 25 at once tripped the BNB RPC's burst limit (measured
  // on the Fly machine 2026-10-16: rpc-bnb.blockmachine.io answered 429 -32029 to 10-71 of a sweep's
  // calls), viem's retry ladder then held the sweep ~1.1 s and failed it, and the live trade list
  // waited for the indexer instead (~20 s late on BNB). Already-seen blocks are cached below, so a
  // steady 2 s head sweep reads only the few new ones.
  const ts = await mapLimited(anchors, 4, async (b) => {
    const k = `${chainKey}|${b}`;
    const hit = headerTs.get(k);
    if (hit !== undefined) return hit;
    const t = Number((await pub.getBlock({ blockNumber: b })).timestamp);
    if (headerTs.size > 20_000) headerTs.clear();
    headerTs.set(k, t);
    return t;
  });
  return (bn: bigint) => {
    let i = 0;
    while (i < anchors.length - 1 && anchors[i + 1] <= bn) i++;
    if (anchors[i] === bn || i === anchors.length - 1) return ts[i];
    const a = anchors[i], b = anchors[i + 1];
    return Math.round(ts[i] + ((ts[i + 1] - ts[i]) * Number(bn - a)) / Number(b - a));
  };
}

/** Swap logs -> trades, from the token's side (v3 amounts are the POOL's deltas). */
function decodeSwaps(logs: any[], isV2: boolean, tokenIs0: boolean, tokenDecimals: number, quoteDecimals: number, quoteUsd: number, tsOf: (bn: bigint) => number): TerminalTrade[] {
  const trades: TerminalTrade[] = [];
  for (const l of logs) {
    const a = l.args as any;
    let tokenDelta: number;
    let quoteDelta: number;
    if (isV2) {
      // v2: separate in/out legs; net them into the pool's perspective like v3.
      const in0 = num(formatUnits(a.amount0In ?? 0n, tokenIs0 ? tokenDecimals : quoteDecimals));
      const out0 = num(formatUnits(a.amount0Out ?? 0n, tokenIs0 ? tokenDecimals : quoteDecimals));
      const in1 = num(formatUnits(a.amount1In ?? 0n, tokenIs0 ? quoteDecimals : tokenDecimals));
      const out1 = num(formatUnits(a.amount1Out ?? 0n, tokenIs0 ? quoteDecimals : tokenDecimals));
      const d0 = in0 - out0;
      const d1 = in1 - out1;
      tokenDelta = tokenIs0 ? d0 : d1;
      quoteDelta = tokenIs0 ? d1 : d0;
    } else {
      const d0 = num(formatUnits(a.amount0 ?? 0n, tokenIs0 ? tokenDecimals : quoteDecimals));
      const d1 = num(formatUnits(a.amount1 ?? 0n, tokenIs0 ? quoteDecimals : tokenDecimals));
      tokenDelta = tokenIs0 ? d0 : d1;
      quoteDelta = tokenIs0 ? d1 : d0;
    }
    const tokenAmount = Math.abs(tokenDelta);
    const quoteAmount = Math.abs(quoteDelta);
    if (tokenAmount <= 0 || quoteAmount <= 0) continue; // dust/donation, not a trade
    const priceUsd = (quoteAmount / tokenAmount) * quoteUsd;
    trades.push({
      time: tsOf(BigInt(l.blockNumber)),
      side: tokenDelta < 0 ? "buy" : "sell", // pool paid tokens out -> someone bought
      priceUsd,
      tokenAmount,
      quoteAmount,
      valueUsd: quoteAmount * quoteUsd,
      trader: String((isV2 ? a.to : a.recipient) ?? a.sender ?? ""),
      txHash: String(l.transactionHash ?? ""),
    });
  }
  return trades;
}

// LIVE HEAD. GeckoTerminal's trades (the tape's first source) trail the chain by a minute or more, so
// a trade made seconds ago was missing from the tape and the chart until the indexer caught up. One
// getLogs over the newest blocks (the pool's own Swap events; the shape learnt once per pool) closes
// that gap on every refresh: the terminal recomputes at most every 10 s per token, whoever polls.
const swapShape = new Map<string, { ev: any; isV2: boolean; tokenIs0: boolean }>();
const noShapeUntil = new Map<string, number>();
const HEAD_BLOCKS = 600n;
async function headSwaps(chainKey: string, pool: string, token: string, tokenDecimals: number, quoteDecimals: number, quoteUsd: number): Promise<TerminalTrade[]> {
  const c = clientsFor(chainKey);
  const { publicClient } = c;
  const key = `${chainKey}|${pool.toLowerCase()}`;
  let shape = swapShape.get(key);
  // (a quiet pool whose shape is not known yet: probed at most once a minute, three getLogs each)
  if (!shape && Date.now() < (noShapeUntil.get(key) ?? 0)) return [];
  const head = await publicClient.getBlockNumber();
  const span = c.logStep > 0n && c.logStep < HEAD_BLOCKS ? c.logStep : HEAD_BLOCKS;
  const from = head > span ? head - span : 0n;
  let logs: any[] = [];
  if (!shape) {
    const token0 = (await publicClient.readContract({ address: pool as `0x${string}`, abi: ERC20_META, functionName: "token0" })) as string;
    const tokenIs0 = token0.toLowerCase() === token.toLowerCase();
    for (const [e, v2] of [[SWAP_V3, false], [SWAP_PANCAKE_V3, false], [SWAP_V2, true]] as const) {
      const l = await publicClient.getLogs({ address: pool as `0x${string}`, event: e as any, fromBlock: from, toBlock: head });
      if (l.length) {
        shape = { ev: e, isV2: v2, tokenIs0 };
        swapShape.set(key, shape);
        logs = l;
        break;
      }
    }
    if (!shape) {
      // nothing in the newest blocks: no shape to learn yet, no trade to add
      if (noShapeUntil.size > 2000) noShapeUntil.clear();
      noShapeUntil.set(key, Date.now() + 60_000);
      return [];
    }
  } else {
    logs = await publicClient.getLogs({ address: pool as `0x${string}`, event: shape.ev, fromBlock: from, toBlock: head });
  }
  if (!logs.length) return [];
  if (swapShape.size > 2000) swapShape.clear();
  const tsOf = await blockClock(publicClient, logs.map((l: any) => BigInt(l.blockNumber)), head, chainKey);
  return decodeSwaps(logs, shape.isV2, shape.tokenIs0, tokenDecimals, quoteDecimals, quoteUsd, tsOf);
}

/** The indexer's tape plus the chain's newest swaps (on-chain wins a tx both report). */
export function unionTrades(indexed: TerminalTrade[], live: TerminalTrade[]): TerminalTrade[] {
  if (!live.length) return indexed;
  const seen = new Set(live.map((t) => `${t.txHash.toLowerCase()}|${t.side}`));
  const out = [...indexed.filter((t) => !seen.has(`${t.txHash.toLowerCase()}|${t.side}`)), ...live];
  out.sort((a, b) => a.time - b.time);
  return out.length > MAX_TRADES ? out.slice(-MAX_TRADES) : out;
}

// ---------------------------------------------------------------------------
// The aggregate
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Starknet (not EVM): Dexscreener stats + GeckoTerminal pools/trades, no RPC
// ---------------------------------------------------------------------------

// Keyless Starknet JSON-RPC (2026-10-10: publicnode and ZAN serve starknet_call; Blast is
// shut, Lava discontinued, drpc lacks the method), behind STARKNET_RPC_URL when set: the same
// node choice as the rest of the Starknet section (lib/server/starknet/rpc.ts).
async function starknetCall(contract: string, selector: string): Promise<unknown[] | null> {
  for (const url of starknetNodes()) {
    try {
      const r = await rpcSlot(() => fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_call", params: { request: { contract_address: contract, entry_point_selector: selector, calldata: [] }, block_id: "latest" } }),
        signal: AbortSignal.timeout(6000),
      }));
      if (!r.ok) { if (r.status === 429) snNodeRefused(url); continue; }
      const j = await r.json();
      if (Array.isArray(j?.result)) return j.result;
      if (isRateLimit(j?.error)) { snNodeRefused(url); continue; } // busy, not an answer
      if (j?.error?.code === 21 || /not found|entry point/i.test(String(j?.error?.message ?? ""))) return null; // the contract lacks it: no use asking the next node
    } catch {
      /* next endpoint */
    }
  }
  return null;
}

/** decimals and total supply read on chain (snake_case, then camelCase for older tokens); kept a
 *  minute (a watched page computes every 3 s). */
const supplyMemo = new Map<string, { at: number; v: { decimals: number; totalSupply: number } }>();
async function starknetSupply(address: string): Promise<{ decimals: number; totalSupply: number } | null> {
  const hit = supplyMemo.get(address);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const v = await readSupply(address);
  if (v) {
    supplyMemo.set(address, { at: Date.now(), v });
    if (supplyMemo.size > 2000) supplyMemo.delete(supplyMemo.keys().next().value!);
  }
  return v ?? hit?.v ?? null;
}
async function readSupply(address: string): Promise<{ decimals: number; totalSupply: number } | null> {
  const [dec, sup] = await Promise.all([
    starknetCall(address, STARKNET_SELECTORS.decimals),
    starknetCall(address, STARKNET_SELECTORS.total_supply).then((r) => r ?? starknetCall(address, STARKNET_SELECTORS.totalSupply)),
  ]);
  const d = starknetUint(dec);
  const raw = starknetUint(sup);
  if (d === null || d > 77n || raw === null) return null;
  return { decimals: Number(d), totalSupply: num(formatUnits(raw, Number(d))) };
}

// Slow-moving GeckoTerminal reads (a token's pools, supply, market cap) cached 5 minutes per
// process: every terminal compute (10 s fresh) would otherwise spend the shared per-IP quota on
// numbers that barely move, and starve the tape.
const gtSlowCache = new Map<string, { at: number; v: any }>();
async function gtGetSlow(path: string): Promise<any | null> {
  const hit = gtSlowCache.get(path);
  if (hit && Date.now() - hit.at < 300_000) return hit.v;
  const v = await gtGet(path);
  if (v) {
    if (gtSlowCache.size > 1000) gtSlowCache.clear();
    gtSlowCache.set(path, { at: Date.now(), v });
  }
  return v ?? hit?.v ?? null; // unread: the last good answer, if any
}

// Logo and links when Dexscreener has none (its listing for a token can lack them).
const gtInfoCache = new Map<string, { at: number; v: any }>();
async function gtTokenInfo(net: string, address: string): Promise<any | null> {
  const key = `${net}|${address}`;
  const hit = gtInfoCache.get(key);
  if (hit && Date.now() - hit.at < 600_000) return hit.v;
  const j = await gtGet(`/networks/${net}/tokens/${address}/info`);
  const v = j?.data?.attributes ?? null;
  if (v) {
    if (gtInfoCache.size > 500) gtInfoCache.clear();
    gtInfoCache.set(key, { at: Date.now(), v });
  }
  return v ?? hit?.v ?? null;
}

/** Dexscreener-shaped windows computed from an UniPad launch's on-chain tape (every window the
 *  tape covers, or all of them while the tape is the token's whole history). */
function launchStats(m: { priceUsd: number; priceQuote: number; mcapUsd: number; liquidityUsd: number; trades: LaunchTrade[]; quote?: { address: string } }): NonNullable<TerminalData["stats"]> {
  const z = () => ({ m5: 0, h1: 0, h6: 0, h24: 0 });
  const out = { priceUsd: m.priceUsd, priceNative: m.priceQuote, mcapUsd: m.mcapUsd, fdvUsd: m.mcapUsd, liquidityUsd: m.liquidityUsd, vol: z(), buys: z(), sells: z(), change: z() };
  // (under 80 trades, the tape's own cap, the book is the token's whole history)
  windowStats(out, m.trades, m.priceQuote, m.quote?.address, m.trades.length < 80);
  return out;
}

/** A trade's price in its own quote token, when that is the market's quote (the tape's trades
 *  carry no pool: always the launch's quote). */
const quotePx = (t: { pool?: string; tokenAmount?: number; quoteAmount?: number }, quote: string | undefined) =>
  (t.tokenAmount ?? 0) > 0 && (t.quoteAmount ?? 0) > 0 && (!t.pool || (quote && t.pool.split(":").slice(0, 2).some((a) => /^0x[0-9a-f]+$/i.test(a) && BigInt(a) === BigInt(quote))))
    ? t.quoteAmount! / t.tokenAmount!
    : 0;

/**
 * Volume, buys, sells and change per window from the on-chain trade book. Counted for each window
 * the book fully covers (its oldest trade is older than the window), or every window when the
 * book holds the token's whole history (`whole`: a launch's tape from its first trade). The change
 * is measured from the last trade before the window. Up to 6 h it is in the quote token (a quiet
 * STRK-paired token read -18.6% over "5 minutes" with no trade in them, the STRK move since its
 * last trade 18 h before); the 24 h change stays in USD.
 */
export function windowStats(out: NonNullable<TerminalData["stats"]>, tr: { time: number; side: "buy" | "sell"; priceUsd: number; valueUsd: number; pool?: string; tokenAmount?: number; quoteAmount?: number; trader?: string; txHash?: string }[], priceQuote: number, quote: string | undefined, whole: boolean, mainPool?: string) {
  const now = Date.now() / 1000;
  // The change's reference price: a fill in the main pool (a 25%-fee side pool's fill sits 2-3x off the market).
  const onMain = (t: { pool?: string }) => !mainPool || !t.pool || t.pool === mainPool;
  const price = out.priceUsd;
  if (!tr.length || !(price > 0)) return;
  const W = { m5: 300, h1: 3600, h6: 21600, h24: 86400 } as const;
  for (const k of Object.keys(W) as (keyof typeof W)[]) {
    const from = now - W[k];
    if (!whole && tr[0].time > from) continue; // the book starts inside the window: not all of it is known
    // (a tx's per-event pool-less copies of its pool-tagged row never count twice: lib/tapeLegs.ts dropLegCopies)
    const inW = dropLegCopies(tr.filter((t) => t.time >= from).map((t) => ({ ...t, txHash: t.txHash ?? "" })));
    out.vol[k] = inW.reduce((x, t) => x + t.valueUsd, 0);
    // (each trade once: a swap split over two pools, or two quote tokens, is ONE buy, as the tape lists it: one row per
    // transaction + wallet + side, lib/tapeLegs.ts; rows without a transaction id are counted as they are)
    const once = inW.every((t) => t.txHash) ? mergeTxLegs(inW.map((t) => ({ ...t, tokenAmount: t.tokenAmount ?? 0, quoteAmount: t.quoteAmount ?? 0, trader: t.trader ?? "", txHash: t.txHash ?? "" }))) : inW;
    out.buys[k] = once.filter((t) => t.side === "buy").length;
    out.sells[k] = once.filter((t) => t.side === "sell").length;
    // Nothing traded in the window: the price did not move there. (Spot vs the last FILL read as
    // ±the pool fee on every window, and a days-old fill's USD price turned the quote token's own
    // move since then into a "-24% · 24h" on a token nobody had traded.)
    if (!inW.length) { out.change[k] = 0; continue; }
    const before = [...tr].reverse().find((t) => t.time < from && onMain(t));
    const ref = before ?? inW.find(onMain) ?? inW[0];
    const refQ = k !== "h24" && ref ? quotePx(ref, quote) : 0;
    if (refQ > 0 && priceQuote > 0) out.change[k] = (priceQuote / refQ - 1) * 100;
    else {
      const refUsd = ref?.priceUsd ?? price;
      out.change[k] = refUsd > 0 ? ((price - refUsd) / refUsd) * 100 : 0;
    }
  }
}

/**
 * Dexscreener lags Ekubo tokens by minutes (a header 50% off the chart was measured): for anything
 * but the majors, price, cap and liquidity come from the chain read, and a listed token's 24 h
 * volume and change from the same source as the board, so page, chart and board agree.
 */
function chainStats(
  ds: NonNullable<TerminalData["stats"]>,
  address: string,
  chain: { priceUsd: number; priceQuote: number; mcapUsd: number; liquidityUsd: number; quote?: { address: string }; poolId?: string } | null,
  ext: { volume24hUsd: number | null; change24hPct: number | null } | null,
  liveUsd?: number,
  trades?: { time: number; side: "buy" | "sell"; priceUsd: number; valueUsd: number; pool?: string; tokenAmount?: number; quoteAmount?: number }[],
  onChainSupply?: number,
): NonNullable<TerminalData["stats"]> {
  const out = { ...ds, vol: { ...ds.vol }, buys: { ...ds.buys }, sells: { ...ds.sells }, change: { ...ds.change } };
  const major = [...CORE_TOKENS, ...LAUNCH_QUOTES, ...EXTRA_QUOTES].some((t) => BigInt(t.address) === BigInt(address));
  if (major) {
    // A major's price from a live AVNU quote (Dexscreener's STRK read 7% under Ekubo's); its cap
    // scales with it (Dexscreener's circulating supply stays).
    if (liveUsd && liveUsd > 0 && ds.priceUsd > 0 && Math.abs(liveUsd / ds.priceUsd - 1) > 0.005) {
      const r = liveUsd / ds.priceUsd;
      out.priceUsd = liveUsd;
      out.mcapUsd = ds.mcapUsd * r;
      out.fdvUsd = ds.fdvUsd * r;
    }
    // Market cap = price x the supply on Starknet when Dexscreener's is missing or absurd (it
    // read $8 for native USDC on Starknet, 144.7M of it on chain).
    const chainCap = (onChainSupply ?? 0) * out.priceUsd;
    if (chainCap > 0 && !(out.mcapUsd >= chainCap * 0.01)) {
      out.mcapUsd = chainCap;
      out.fdvUsd = Math.max(out.fdvUsd, chainCap);
    }
    return out;
  }
  if (chain && chain.priceUsd > 0) {
    out.priceUsd = chain.priceUsd;
    out.priceNative = chain.priceQuote;
    out.mcapUsd = chain.mcapUsd;
    out.fdvUsd = Math.max(chain.mcapUsd, 0);
    // The chain's reading of the pool (never twice its quote side), even when it is 0: an indexer
    // counts a launch's unsold supply as liquidity.
    out.liquidityUsd = Math.max(0, chain.liquidityUsd);
  }
  if (ext?.volume24hUsd != null && ext.volume24hUsd > out.vol.h24) out.vol.h24 = ext.volume24hUsd;
  if (ext?.change24hPct != null) out.change.h24 = ext.change24hPct;
  // Each window the on-chain trade book fully covers is counted from the chain itself: exact, and
  // never the stale zeros an indexer shows.
  windowStats(out, trades ?? [], chain?.priceQuote ?? out.priceNative, chain?.quote?.address, false, chain?.poolId);
  return out;
}

/** A complete Transfer scan as the terminal's holder block (pool contracts included, labelled by the page). */
function scanToHolders(h: { holders: { address: string; raw: string }[]; count: number; events: number; complete: boolean }, supply: bigint): TerminalData["holders"] {
  const pct = (raw: string) => (supply > 0n ? Number((BigInt(raw) * 1_000_000n) / supply) / 10_000 : 0);
  const top = h.holders.slice(0, 20).map((x) => ({ address: x.address, pct: pct(x.raw) }));
  return { status: "ok", count: h.count, transfers: h.events, top, top10Pct: top.slice(0, 10).reduce((s, x) => s + x.pct, 0), ...(h.complete ? {} : { scanning: true }) };
}

// Holder scans replay every Transfer: cached per token for 5 minutes.
const holderCache = new LruMap<string, { at: number; v: Awaited<ReturnType<typeof scanHolders>> | null }>(1000); // bounded, LRU (2026-12-07 perf audit)
const holderRuns = new Map<string, Promise<Awaited<ReturnType<typeof scanHolders>> | null>>();
type HolderScan = Awaited<ReturnType<typeof scanHolders>>;
const noStoredHolders = new Map<string, number>();
async function storedHolders(token: string): Promise<HolderScan | null> {
  const hit = holderCache.get(token);
  if (hit?.v) return hit.v;
  // A token no server ever scanned (STRK, ETH, any non-launchpad token) was asked of the store on
  // every compute (every 10 s per page): its absence is remembered for 5 minutes.
  if (Date.now() - (noStoredHolders.get(token) ?? 0) < 300_000) return null;
  const stored = await kvLoad<{ at: number; v: HolderScan | null } | null>(`starknet:holders:v1:${token}`, null).catch(() => null);
  if (!stored?.v) {
    noStoredHolders.set(token, Date.now());
    if (noStoredHolders.size > 2000) noStoredHolders.delete(noStoredHolders.keys().next().value!);
  }
  return stored?.v ?? null;
}
const holderKey = (token: string) => `starknet:holders:v1:${token}`;
async function holdersCached(token: string, scan: () => Promise<HolderScan>, ttl = 300_000) {
  let hit = holderCache.get(token);
  if (hit && Date.now() - hit.at < ttl) return hit.v;
  // Another server instance may have scanned it: the shared store first (one scan serves all).
  if (!hit) {
    const stored = await kvLoad<{ at: number; v: HolderScan | null } | null>(holderKey(token), null).catch(() => null);
    if (stored?.v) {
      hit = stored;
      holderCache.set(token, stored);
      if (Date.now() - stored.at < ttl) return stored.v;
    }
  }
  // The scan keeps running past the page's 1.5 s budget and lands in the caches for the next read.
  // One scan per token at a time: page loads during it share it.
  let run = holderRuns.get(token);
  if (!run) {
    run = scan()
      .then(async (v) => {
        // Only what the page shows (top holders, counts): the full list can be thousands long.
        const kept = { ...v, holders: v.holders.slice(0, 50) };
        holderCache.set(token, { at: Date.now(), v: kept });
        await kvSave(holderKey(token), { at: Date.now(), v: kept }).catch(() => {});
        return kept;
      })
      .catch(() => null)
      .finally(() => holderRuns.delete(token));
    holderRuns.set(token, run);
  }
  // A serverless function is frozen once its response is sent: keep it alive until the scan
  // lands (after() exists only inside a request; a background refresh just runs on).
  try {
    after(() => run);
  } catch {
    /* not in a request */
  }
  const v = await Promise.race([run, new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
  return v ?? hit?.v ?? null;
}

/** Only the chain's own answer counts ("no such contract" / "no decimals entry point"): a busy
 *  or unreachable node is not proof, and a real token must never be told it doesn't exist. */
async function notAToken(address: string): Promise<boolean> {
  try {
    await snCall(address, "decimals");
    return false;
  } catch (e) {
    // only the chain's own proof (a missing contract, no decimals entry point): an internal error or a node behind the
    // chain is not "not a token" (2026-12-14, lib/server/starknet/tokens.ts snNotTokenProof)
    return snNotTokenProof(e) > 0;
  }
}

const WINDOWS = ["m5", "h1", "h6", "h24"] as const;
function sumPairs(pairs: DsPair[], f: (p: DsPair, w: (typeof WINDOWS)[number]) => number) {
  return Object.fromEntries(WINDOWS.map((w) => [w, pairs.reduce((s, p) => s + f(p, w), 0)])) as Record<(typeof WINDOWS)[number], number>;
}

/** Dexscreener's pairs for a Starknet token, kept 20 s (its numbers lag the chain by minutes; the
 *  live price and trades come from the chain read): a page watched every 3 s asks once per 20 s. */
const dsMemo = new Map<string, { at: number; p: Promise<DsPair[]> }>();
function dsStarknet(address: string): Promise<DsPair[]> {
  const hit = dsMemo.get(address);
  if (hit && Date.now() - hit.at < 20_000) return hit.p;
  const p = fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(4000) })
    .then(async (r) => {
      if (!r.ok) throw new Error(`dexscreener ${r.status}`);
      return ((await r.json()) as { pairs?: DsPair[] }).pairs ?? [];
    });
  dsMemo.set(address, { at: Date.now(), p });
  // A failed read is not kept (the next compute asks again); the last good one stands meanwhile.
  p.catch(() => (dsMemo.get(address)?.p === p ? (hit ? dsMemo.set(address, hit) : dsMemo.delete(address)) : null));
  if (dsMemo.size > 2000) dsMemo.delete(dsMemo.keys().next().value!);
  return p;
}

async function computeStarknet(address: string): Promise<TerminalData> {
  // An UniPad launch is read from the chain, so a Dexscreener outage must not take its page
  // down; any other token still fails (and the cache serves its last good read).
  const launchP = getLaunch(address).catch(() => null);
  // The token's deployer (the holders list's one DEV tag): resolved once per token and kept for good; this read waits
  // at most 1.5 s, beside the market read, and a slower first resolution lands on the next compute.
  const deployerP = launchP.then((l) => deployerOf(address, { launchCreator: l?.creator })).catch(() => null);
  // A Starknet token listed by another launchpad: its logo and launch time. Never waited on
  // for long: a cold list must not slow the page (it comes from cache on the next read).
  // (2.5 s at most: it runs beside the market read, which takes about that long cold anyway;
  // the market itself never waits on it.)
  const extP = Promise.race([
    externalTokens().then((l) => l.find((t) => BigInt(t.token) === BigInt(address)) ?? null).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 2500)),
  ]);
  // The token's own market from the chain (Ekubo pools): trades, price, liquidity. The quote of
  // a Launchy pool (ZEC, strkBTC...) is added to the ones STARKPad prices.
  // Launchy's own quote tokens (ZEC, strkBTC) are always priced: the market never waits on
  // (or misses for want of) the Launchy list.
  // (never longer than SN_MARKET_WAIT_MS: 2026-12-12 a market read that never settled pinned a new launch's page on its
  // quick partial copy for 25+ min; past it a launch's own read below gives its trades. lib/starknet/marketDeadline.ts)
  // A token whose read already missed that deadline is cooled for 2 min (2026-12-14: 91 tokens pending past 25 s at once,
  // quotes timing out): background work (the indexer, board builds, crawlers' pages) then takes the last landed read and
  // starts none; a user's page joins the one read in flight for 3 s at most, then shows the last landed read.
  // (and while the background RPC lane is backed up, rpc.ts BG_BACKLOG, background work starts no market read at all)
  const plan = marketWaitPlan({ cooled: snMarketCool.active(address), background: snInBackground(), backlogged: snBgBacklogged() });
  const tmP = (plan.mode === "cached"
    ? Promise.resolve<Awaited<ReturnType<typeof tokenMarket>>>(null)
    : withinOrNull(tokenMarket(address, EXTRA_QUOTES), plan.ms, () => {
        snMarketCool.mark(address);
        if (snLogOnce(`mkt:${address}`)) console.warn(`[terminal] starknet ${address} market read still pending after ${plan.ms / 1000} s: page built with its last landed read, cooled ${SN_MARKET_COOL_MS / 60_000} min`);
      })
  ).then((v) => v ?? tokenMarketCached(address));
  // A Launchy token's holders: every Transfer since its launch (cached per token), started now
  // (it needs only the launch time), not after the market read.
  // (No list in time on a cold server: the last scan any server saved, if there is one.)
  const lhExtP = extP.then((ext) => (ext ? holdersCached(address, () => tokenFirstBlock(address, ext.createdAt).then((b) => scanHolders(address, b))) : storedHolders(address)));
  const supplyP = starknetSupply(address);
  let all: DsPair[] = [];
  try {
    all = await dsStarknet(address);
  } catch (e) {
    // The chain answers for launches, Ekubo tokens and any token it can read: only an address
    // with none of those fails (and the cache serves its last good read).
    if (!(await launchP) && !(await tmP) && !(await supplyP)) throw (await notAToken(address)) ? Object.assign(new Error("not a Starknet token"), { status: 404, expose: true }) : e;
  }
  const mine = all.filter((p) => p.chainId === "starknet" && feltHex(p.baseToken?.address) === address);
  mine.sort((a, b) => num(b.liquidity?.usd) - num(a.liquidity?.usd));
  const p = mine[0] ?? null;

  // The tape comes from GeckoTerminal's deepest pool for the token (its ids are plain felts;
  // Dexscreener's Ekubo ids are composite strings no other source accepts).
  // GeckoTerminal only for tokens the chain read can't cover (not on Ekubo): it rate-limits
  // server IPs, so it is never in the way of an Ekubo token's page.
  const [tm, chainSupply] = await Promise.all([tmP, supplyP]);
  // Not a token at all (an account, 0x1...): say so instead of an empty page.
  if (!chainSupply && !p && !tm && !(await launchP) && (await notAToken(address))) throw Object.assign(new Error("not a Starknet token"), { status: 404, expose: true });
  const pools = tm ? null : await gtGetSlow(`/networks/${STARKNET_GT_NETWORK}/tokens/${address}/pools?page=1`);
  const gtPool = feltHex(pools?.data?.[0]?.attributes?.address);
  const gtTrades = !tm && gtPool ? (parseGtTrades((await gtGet(`/networks/${STARKNET_GT_NETWORK}/pools/${gtPool}/trades`))?.data, address, { felt: true }) ?? []) : [];
  // The page gets the newest 200 (the tape shows 60; the windows above count the whole book).
  // (every pool's landed trades, each once at its own price; only a dust pool's fill far off the price pool's is left
  // out: lib/starknet/poolSet.ts tapeFills. The stats below count the same trades.)
  const pset = poolSetOf(tm?.pools);
  const book = tm?.trades.length ? tapeFills(tm.trades, pset ?? { price: tm.poolId }) : [];
  const trades = (tm?.trades.length ? book : gtTrades).slice(-200);
  const nowS = Math.floor(Date.now() / 1000);
  const poolList = tm?.pools?.length ? poolRows(tm.pools, book, nowS, !!book.length && book[0].time <= nowS - 86_400) : undefined;
  const gtName = String(pools?.data?.[0]?.attributes?.name ?? "");
  const gtInfo = p?.info?.imageUrl || tm ? null : await gtTokenInfo(STARKNET_GT_NETWORK, address);

  const priceUsd = num(p?.priceUsd);
  const fdv = num(p?.fdv);
  const majorTok = [...CORE_TOKENS, ...LAUNCH_QUOTES, ...EXTRA_QUOTES].find((t) => BigInt(t.address) === BigInt(address));
  // A major's live price: its main pool's spot against a stablecoin (read on the 3 s path), else AVNU.
  const majorUsd = majorTok && !["USDC", "USDT", "USDC.e"].includes(majorTok.symbol) ? (tm && /^USD/.test(tm.quote.symbol) && tm.priceUsd > 0 ? tm.priceUsd : await snQuoteUsd(address, majorTok.decimals).catch(() => 0)) : 0;
  // An UniPad launch: the chain itself answers before any indexer has the pool.
  const [launch, ext, deployer] = await Promise.all([launchP, extP, deployerP]);
  // No indexer lists it and no launchpad names it: the token's own name() / symbol().
  const meta = !p?.baseToken?.name && !launch && !ext ? await tokenMeta(address).catch(() => null) : null;
  // (its price, cap and locked position; its own trade read only when the market read has none)
  const lpLock = launch ? await lpLockOf(launch) : null; // live-contract audit H-1
  const lm = launch ? await launchMarket(launch, tm?.trades.length ? 0 : 80).catch((e) => (console.error("[terminal] starknet launch market unread:", (e as Error)?.message), null)) : null;
  // The live numbers: the market read's (3 s), with a launch's locked-position liquidity in place of its pool's read
  // (every other real pool of the token added: lib/starknet/poolSet.ts).
  const sideLiq = tm?.pools?.length ? tm.pools.filter((x) => x.real && !x.price).reduce((a, x) => a + (x.liquidityUsd ?? 0), 0) : 0;
  const live = tm ? { ...tm, liquidityUsd: lm ? lm.liquidityUsd + sideLiq : tm.liquidityUsd } : lm ? { ...lm, quote: { address: launch!.quote } } : null;
  // A launch's holders: every Transfer since its launch, rescanned at most every 2 minutes (it ran
  // on every compute; at 20 s the rescans were ~60% of a watched launch's chain reads, and they
  // replay every transfer, so their CPU grows with the launch), one scan at a time.
  const lh = launch
    ? await holdersCached(launch.token, () => scanHolders(launch.token, launch.block), 120_000)
    : await lhExtP;
  return {
    chain: "starknet",
    address,
    ours: false,
    info: {
      name: String(p?.baseToken?.name || launch?.name || ext?.name || meta?.name || "").slice(0, 120),
      symbol: String(p?.baseToken?.symbol || launch?.symbol || ext?.symbol || meta?.symbol || "").slice(0, 32),
      // Read on chain. Dexscreener's FDV can't stand in: for STRK it read $215M beside a $721M
      // market cap, which implied a 2.2B supply against 4.0B on chain.
      decimals: chainSupply?.decimals ?? 18,
      totalSupply: chainSupply?.totalSupply ?? 0,
      // A STARKPad launch's creator-signed logo wins over indexers' (they have none at first).
      logo: launch?.profile?.image ? (launch.profile.image.startsWith("http") || launch.profile.image.startsWith("/") ? launch.profile.image : "") : (ext?.logo?.startsWith("/") ? ext.logo : safeHttpUrl(p?.info?.imageUrl || gtInfo?.image_url || ext?.logo, 1000)),
      // STARKPad's own featured token: its site is starkpad.fun (indexer profiles still carry the old 0xvault.dev link)
      websites: FEATURED_TOKENS.some((f) => BigInt(f) === BigInt(address)) ? ["https://starkpad.fun"]
        : [...new Set([launch?.profile?.website ?? "", ext?.links?.website ?? "", ...(p?.info?.websites ?? []).map((w) => safeHttpUrl(w.url)), ...((gtInfo?.websites ?? []) as unknown[]).map((w) => safeHttpUrl(w))].filter(Boolean))].slice(0, 4),
      socials: [
        ...(launch?.profile?.x ? [{ type: "twitter", url: launch.profile.x }] : []),
        ...(launch?.profile?.telegram ? [{ type: "telegram", url: launch.profile.telegram }] : []),
        // another pad's own links for its token (Qubyt's metadata; https-only, X / t.me hosts checked in qubytSource.ts)
        ...(ext?.links?.twitter ? [{ type: "twitter", url: ext.links.twitter }] : []),
        ...(ext?.links?.telegram ? [{ type: "telegram", url: ext.links.telegram }] : []),
        ...(p?.info?.socials ?? []).map((x) => ({ type: String(x?.type ?? "link").slice(0, 24), url: safeHttpUrl(x?.url) })),
      ]
        .filter((x) => x.url)
        .slice(0, 8),
    },
    pair: p
      ? {
          // GeckoTerminal's pool (the tape's source, a real felt) or nothing: Dexscreener's Ekubo
          // ids are "token0-token1-fee-tick-extension", whose first part is a TOKEN address.
          address: gtPool,
          dexId: p.dexId,
          label: gtName || (p.labels ?? []).join(" "),
          url: safeHttpUrl(p.url),
          quoteSymbol: p.quoteToken.symbol,
          quoteAddress: feltHex(p.quoteToken.address),
          createdAt: Math.floor(num(p.pairCreatedAt) / 1000),
          pairCount: mine.length,
        }
      : launch
        ? { address: "", dexId: "Ekubo", label: lpLock === "locked" ? "· STARKPad launch pool (LP locked)" : lpLock === "not-effective" ? "· STARKPad launch pool (NOT effectively locked)" : "· STARKPad launch pool", url: "", quoteSymbol: launch.quoteSymbol, quoteAddress: launch.quote, createdAt: Math.floor(launch.createdAt / 1000), pairCount: 1 }
        : tm
          ? { address: "", dexId: "Ekubo", label: `· ${(Number(tm.pool.fee) / 2 ** 128 * 100).toFixed(2).replace(/\.?0+$/, "")}% pool`, url: "", quoteSymbol: tm.quote.symbol, quoteAddress: tm.quote.address, createdAt: ext ? Math.floor(ext.createdAt / 1000) : 0, pairCount: 1 }
          : null,
    stats: p
      ? chainStats({
          priceUsd,
          priceNative: num(p.priceNative),
          mcapUsd: num(p.marketCap),
          // FDV from the on-chain supply when known, but never below the market cap: a bridged
          // token's Starknet supply is only the part living on Starknet (STRK: 4.0B of 10B), and
          // a fully diluted value under the circulating one is a contradiction, not a number.
          fdvUsd: Math.max(chainSupply && priceUsd > 0 ? chainSupply.totalSupply * priceUsd : 0, fdv, num(p.marketCap)),
          liquidityUsd: num(p.liquidity?.usd),
          // Volume and trade counts over EVERY Starknet pair of the token (ETH's deepest pair
          // alone carried 1/19th of its volume); price and liquidity stay the deepest pair's.
          vol: sumPairs(mine, (x, w) => num(x.volume?.[w])),
          buys: sumPairs(mine, (x, w) => num(x.txns?.[w]?.buys)),
          sells: sumPairs(mine, (x, w) => num(x.txns?.[w]?.sells)),
          change: { m5: num(p.priceChange?.m5), h1: num(p.priceChange?.h1), h6: num(p.priceChange?.h6), h24: num(p.priceChange?.h24) },
        }, address, live, ext, majorUsd, tm?.trades.length ? book : lm?.trades, chainSupply?.totalSupply)
      : lm
        ? launchStats({ ...live!, trades: tm?.trades.length ? book : lm.trades })
        : tm
          ? launchStats({ ...tm, trades: book })
          : null,
    // No keyless Starknet holder index (GeckoTerminal answers count: null there): unread, not zero.
    holders: lh && (launch || chainSupply) ? scanToHolders(lh, launch ? BigInt(launch.supply) : BigInt(Math.round((chainSupply?.totalSupply ?? 0) * 1e6)) * 10n ** BigInt(Math.max(0, (chainSupply?.decimals ?? 18) - 6))) : { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 },
    trades: trades.length ? trades : (lm?.trades ?? []),
    ...(poolList ? { pools: poolList } : {}),
    // The chart: the real pools' fills (each at its own pool's price after it); a dust pool never draws a candle.
    candles: tickCandles(trades.length ? (tm ? chartFills(trades, pset) ?? trades.filter((t) => !("pool" in t) || !t.pool || t.pool === tm.poolId) : trades) : (lm?.trades ?? [])),
    ...(deployer ? { deployer } : {}),
    ...(launch ? { starknetLaunch: { creator: launch.creator, startMcapUsd: launch.startMcapUsd, pooledPct: launch.pooledPct, quoteSymbol: launch.quoteSymbol, txHash: launch.txHash, createdAt: launch.createdAt, description: launch.profile?.description, version: launch.version ?? 1, allocations: launch.allocations, official: launch.official, kyc: launch.kyc?.verified ?? false, holdersBps: launch.holdersBps, taxBps: launch.taxBps ?? 0, burnBps: launch.burnBps ?? 0, lpLock: lpLock ?? "unknown", split: (launch as { split?: unknown }).split } } : {}),
    at: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Solana (not EVM): Dexscreener windows + Jupiter's data API (asset, holders, every venue's tape)
// ---------------------------------------------------------------------------

async function jupGet(path: string): Promise<unknown | null> {
  try {
    const r = await fetch(`${JUP_DATA_API}${path}`, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function computeSolana(mint: string): Promise<TerminalData> {
  const [dsRes, assetJson, page1] = await Promise.all([
    fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    jupGet(`/assets/search?query=${mint}`),
    jupGet(`/txs/${mint}?dir=desc`),
  ]);
  // Exact match: base58 is case-sensitive.
  const mine = (((dsRes as { pairs?: DsPair[] } | null)?.pairs) ?? []).filter((p) => p.chainId === "solana" && p.baseToken?.address === mint);
  mine.sort((a, b) => num(b.liquidity?.usd) - num(a.liquidity?.usd));
  const p = mine[0] ?? null;
  const asset = parseJupAsset(assetJson, mint);

  // Two pages (60 trades, the tape's length); the boundary second repeats, so de-duplicate.
  let trades = parseJupTrades(page1, mint) ?? [];
  const cursor = jupNextPage(page1);
  if (cursor) {
    const older = parseJupTrades(await jupGet(`/txs/${mint}?dir=desc&${cursor}`), mint) ?? [];
    const seen = new Set(trades.map((t) => `${t.txHash}|${t.time}|${t.tokenAmount}`));
    trades = [...older.filter((t) => !seen.has(`${t.txHash}|${t.time}|${t.tokenAmount}`)), ...trades].sort((a, b) => a.time - b.time);
  }

  const priceUsd = num(p?.priceUsd);
  return {
    chain: "solana",
    address: mint,
    ours: false,
    info: {
      name: (asset?.name || String(p?.baseToken?.name ?? "")).slice(0, 120),
      symbol: (asset?.symbol || String(p?.baseToken?.symbol ?? "")).slice(0, 32),
      decimals: asset?.decimals ?? 0,
      totalSupply: asset?.totalSupply ?? 0,
      logo: safeHttpUrl(p?.info?.imageUrl || asset?.icon, 1000),
      websites: [...new Set([...(p?.info?.websites ?? []).map((w) => safeHttpUrl(w.url)), safeHttpUrl(asset?.website)].filter(Boolean))].slice(0, 4),
      socials: [
        ...(p?.info?.socials ?? []).map((x) => ({ type: String(x?.type ?? "link").slice(0, 24), url: safeHttpUrl(x?.url) })),
        ...(asset?.twitter && !(p?.info?.socials ?? []).length ? [{ type: "twitter", url: safeHttpUrl(asset.twitter) }] : []),
      ].filter((x) => x.url).slice(0, 8),
    },
    pair: p
      ? {
          address: String(p.pairAddress ?? ""),
          dexId: p.dexId,
          label: (p.labels ?? []).join(" "),
          url: safeHttpUrl(p.url),
          quoteSymbol: p.quoteToken.symbol,
          quoteAddress: String(p.quoteToken.address ?? ""),
          createdAt: Math.floor(num(p.pairCreatedAt) / 1000),
          pairCount: mine.length,
        }
      : null,
    stats: p
      ? {
          priceUsd,
          priceNative: num(p.priceNative),
          mcapUsd: num(p.marketCap),
          fdvUsd: asset && asset.totalSupply > 0 && priceUsd > 0 ? asset.totalSupply * priceUsd : num(p.fdv),
          liquidityUsd: num(p.liquidity?.usd),
          vol: { m5: num(p.volume?.m5), h1: num(p.volume?.h1), h6: num(p.volume?.h6), h24: num(p.volume?.h24) },
          buys: { m5: num(p.txns?.m5?.buys), h1: num(p.txns?.h1?.buys), h6: num(p.txns?.h6?.buys), h24: num(p.txns?.h24?.buys) },
          sells: { m5: num(p.txns?.m5?.sells), h1: num(p.txns?.h1?.sells), h6: num(p.txns?.h6?.sells), h24: num(p.txns?.h24?.sells) },
          change: { m5: num(p.priceChange?.m5), h1: num(p.priceChange?.h1), h6: num(p.priceChange?.h6), h24: num(p.priceChange?.h24) },
        }
      : null,
    // Jupiter knows the holder COUNT, not the distribution.
    holders: asset && asset.holderCount > 0
      ? { status: "ok", count: asset.holderCount, transfers: 0, top: [], top10Pct: 0, top10Known: false }
      : { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 },
    trades,
    candles: tickCandles(trades),
    at: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Sui and Aptos mainnet (any token): Dexscreener windows, GeckoTerminal pool + tape + holders,
// supply and decimals read on chain
// ---------------------------------------------------------------------------

async function jsonPost(url: string, body: unknown): Promise<any | null> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify(body), signal: AbortSignal.timeout(6000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Sui: the public GraphQL service (Mysten's fullnodes dropped JSON-RPC, and publicnode's
 *  suix_getTotalSupply failed for DEEP on 2026-10-10 while its metadata call worked). */
async function suiSupply(coinType: string): Promise<{ decimals: number; totalSupply: number; name: string; symbol: string; icon: string } | null> {
  const j = await jsonPost("https://graphql.mainnet.sui.io/graphql", {
    query: "query($t:String!){ coinMetadata(coinType:$t){ decimals name symbol iconUrl supply } }",
    variables: { t: coinType },
  });
  const m = j?.data?.coinMetadata;
  const raw = baseUnits(m?.supply);
  const d = m?.decimals;
  if (!m || raw === null || !Number.isInteger(d) || d < 0 || d > 30) return null;
  return {
    decimals: d,
    totalSupply: num(formatUnits(raw, d)),
    name: String(m.name ?? "").slice(0, 120),
    symbol: String(m.symbol ?? "").slice(0, 32),
    icon: safeHttpUrl(m.iconUrl, 1000),
  };
}

/** Aptos: 0x1::coin views for a coin type, 0x1::fungible_asset views for an FA metadata object. */
async function aptosSupply(token: string): Promise<{ decimals: number; totalSupply: number } | null> {
  const url = "https://api.mainnet.aptoslabs.com/v1/view";
  const fa = !token.includes("::");
  const call = (fn: string) =>
    jsonPost(url, fa
      ? { function: `0x1::fungible_asset::${fn}`, type_arguments: ["0x1::fungible_asset::Metadata"], arguments: [token] }
      : { function: `0x1::coin::${fn}`, type_arguments: [token], arguments: [] });
  const [sup, dec] = await Promise.all([call("supply"), call("decimals")]);
  // supply returns Option<u128> as { vec: [] | ["n"] }; decimals a u8.
  const raw = baseUnits(Array.isArray(sup) ? sup[0]?.vec?.[0] : null);
  const d = Array.isArray(dec) ? Number(dec[0]) : NaN;
  if (raw === null || !Number.isInteger(d) || d < 0 || d > 30) return null;
  return { decimals: d, totalSupply: num(formatUnits(raw, d)) };
}

async function computeMove(chain: MoveTerminalChain, token: string): Promise<TerminalData> {
  const spec = MOVE_TERMINAL[chain];
  const enc = encodeURIComponent(moveShort(token)); // indexers key tokens by the short form
  const [dsRes, pools, onChain] = await Promise.all([
    fetch(`https://api.dexscreener.com/latest/dex/tokens/${moveShort(token)}`, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    gtGetSlow(`/networks/${spec.gt}/tokens/${enc}/pools?page=1`),
    chain === "sui-mainnet" ? suiSupply(token) : aptosSupply(token).then((x) => (x ? { ...x, name: "", symbol: "", icon: "" } : null)),
  ]);
  const mine = (((dsRes as { pairs?: DsPair[] } | null)?.pairs) ?? []).filter((p) => p.chainId === spec.ds && moveTokenId(p.baseToken?.address) === token);
  mine.sort((a, b) => num(b.liquidity?.usd) - num(a.liquidity?.usd));
  const p = mine[0] ?? null;

  // GeckoTerminal's pool (a real object id; Dexscreener's Aptos ids are synthetic, e.g. "pcs-1").
  // The tape follows the pool that TRADES most in the last hour, not GeckoTerminal's first-listed one:
  // Sui's DEEP listed its quiet DEEP/USDC book first (newest trade 12 min old) while DEEP/SUI traded
  // every few seconds, so the page's trades were twelve minutes behind the market.
  const plist = ((pools?.data ?? []) as { attributes?: { address?: string; name?: string; transactions?: { h1?: { buys?: number; sells?: number } } } }[]);
  const busy = (x: (typeof plist)[number]) => num(x.attributes?.transactions?.h1?.buys) + num(x.attributes?.transactions?.h1?.sells);
  const top = plist.reduce<(typeof plist)[number] | undefined>((b, x) => (!b || busy(x) > busy(b) ? x : b), undefined);
  const gtPool = String(top?.attributes?.address ?? "");
  const gtName = String(top?.attributes?.name ?? "");
  const ids = { token: moveTokenId, trader: moveTrader, tx: moveTxId };
  const [tradesJson, info] = await Promise.all([
    gtPool ? gtGet(`/networks/${spec.gt}/pools/${encodeURIComponent(gtPool)}/trades`) : Promise.resolve(null),
    gtTokenInfo(spec.gt, enc),
  ]);
  const trades = parseGtTrades(tradesJson?.data, token, { ids }) ?? [];
  const h = parseGtHolders({ data: { attributes: info } });

  const priceUsd = num(p?.priceUsd);
  const mcap = num(p?.marketCap);
  return {
    chain,
    address: token,
    ours: false,
    info: {
      name: (String(p?.baseToken?.name ?? "") || onChain?.name || String(info?.name ?? "")).slice(0, 120),
      symbol: (String(p?.baseToken?.symbol ?? "") || onChain?.symbol || String(info?.symbol ?? "")).slice(0, 32),
      decimals: onChain?.decimals ?? 0,
      totalSupply: onChain?.totalSupply ?? 0,
      logo: safeHttpUrl(p?.info?.imageUrl || onChain?.icon || info?.image_url, 1000),
      websites: [...new Set([...(p?.info?.websites ?? []).map((w) => safeHttpUrl(w.url)), ...((info?.websites ?? []) as unknown[]).map((w) => safeHttpUrl(w))].filter(Boolean))].slice(0, 4),
      socials: (p?.info?.socials ?? [])
        .map((x) => ({ type: String(x?.type ?? "link").slice(0, 24), url: safeHttpUrl(x?.url) }))
        .filter((x) => x.url)
        .slice(0, 8),
    },
    pair: p
      ? {
          address: gtPool,
          dexId: p.dexId,
          label: gtName || (p.labels ?? []).join(" "),
          url: safeHttpUrl(p.url),
          quoteSymbol: p.quoteToken.symbol,
          quoteAddress: moveTokenId(p.quoteToken.address),
          createdAt: Math.floor(num(p.pairCreatedAt) / 1000),
          pairCount: mine.length,
        }
      : null,
    stats: p
      ? {
          priceUsd,
          priceNative: num(p.priceNative),
          mcapUsd: mcap,
          // On-chain supply x price, never below the market cap (see computeStarknet).
          fdvUsd: Math.max(onChain && priceUsd > 0 ? onChain.totalSupply * priceUsd : 0, num(p.fdv), mcap),
          liquidityUsd: num(p.liquidity?.usd),
          vol: { m5: num(p.volume?.m5), h1: num(p.volume?.h1), h6: num(p.volume?.h6), h24: num(p.volume?.h24) },
          buys: { m5: num(p.txns?.m5?.buys), h1: num(p.txns?.h1?.buys), h6: num(p.txns?.h6?.buys), h24: num(p.txns?.h24?.buys) },
          sells: { m5: num(p.txns?.m5?.sells), h1: num(p.txns?.h1?.sells), h6: num(p.txns?.h6?.sells), h24: num(p.txns?.h24?.sells) },
          change: { m5: num(p.priceChange?.m5), h1: num(p.priceChange?.h1), h6: num(p.priceChange?.h6), h24: num(p.priceChange?.h24) },
        }
      : null,
    holders: h
      ? { status: "ok", count: h.count, transfers: 0, top: [], top10Pct: h.top10Pct, asOf: h.asOf }
      : { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 },
    trades,
    candles: tickCandles(trades),
    at: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Indexed chains (no UniPad deployment): Ethereum, Arbitrum, OP, Polygon, Avalanche, HyperEVM,
// Sonic, Berachain, ..., TON, Tron - Dexscreener windows (or GeckoTerminal's pool where
// Dexscreener does not list the chain), GeckoTerminal token/supply, tape and holders
// ---------------------------------------------------------------------------

async function computeIndexed(spec: IndexedChain, token: string): Promise<TerminalData> {
  const same = (a: unknown, b: string) => tokenId(spec.kind, a) === tokenId(spec.kind, b) && tokenId(spec.kind, b) !== "";
  const [dsRes, gtTok] = await Promise.all([
    spec.ds
      ? fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8000) })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : Promise.resolve(null),
    gtGetSlow(`/networks/${spec.gt}/tokens/${encodeURIComponent(token)}?include=top_pools`).then((j) => parseGtToken(j, spec.gt, token, same)),
  ]);
  const mine = (((dsRes as { pairs?: DsPair[] } | null)?.pairs) ?? []).filter((p) => p.chainId === spec.ds && same(p.baseToken?.address, token));
  mine.sort((a, b) => num(b.liquidity?.usd) - num(a.liquidity?.usd));
  const p = mine[0] ?? null;
  const gp = gtTok?.pools[0] ?? null;

  // The tape's pool: Dexscreener's (EVM pool ids match GeckoTerminal's), else GeckoTerminal's own.
  const pool = (spec.kind === "evm" && p && EVM_ADDRESS.test(String(p.pairAddress)) ? String(p.pairAddress) : "") || gp?.pool || String(p?.pairAddress ?? "");
  const [tradesJson, info] = await Promise.all([
    pool ? gtGet(`/networks/${spec.gt}/pools/${encodeURIComponent(pool)}/trades`) : Promise.resolve(null),
    gtTokenInfo(spec.gt, encodeURIComponent(token)),
  ]);
  const trades = parseGtTrades(tradesJson?.data, token, { ids: idRules(spec.kind) }) ?? [];
  const h = parseGtHolders({ data: { attributes: info } });

  const priceUsd = p ? num(p.priceUsd) : gp?.priceUsd ?? gtTok?.priceUsd ?? 0;
  const mcap = (p ? num(p.marketCap) : 0) || gtTok?.mcapUsd || gp?.mcapUsd || 0;
  const supply = gtTok?.totalSupply ?? 0;
  const fdv = Math.max(supply > 0 && priceUsd > 0 ? supply * priceUsd : 0, p ? num(p.fdv) : gtTok?.fdvUsd ?? 0, mcap);
  const stats: TerminalData["stats"] = p
    ? {
        priceUsd,
        priceNative: num(p.priceNative),
        mcapUsd: mcap,
        fdvUsd: fdv,
        liquidityUsd: num(p.liquidity?.usd),
        vol: { m5: num(p.volume?.m5), h1: num(p.volume?.h1), h6: num(p.volume?.h6), h24: num(p.volume?.h24) },
        buys: { m5: num(p.txns?.m5?.buys), h1: num(p.txns?.h1?.buys), h6: num(p.txns?.h6?.buys), h24: num(p.txns?.h24?.buys) },
        sells: { m5: num(p.txns?.m5?.sells), h1: num(p.txns?.h1?.sells), h6: num(p.txns?.h6?.sells), h24: num(p.txns?.h24?.sells) },
        change: { m5: num(p.priceChange?.m5), h1: num(p.priceChange?.h1), h6: num(p.priceChange?.h6), h24: num(p.priceChange?.h24) },
      }
    : gp
      ? { priceUsd, priceNative: 0, mcapUsd: mcap, fdvUsd: fdv, liquidityUsd: gp.liquidityUsd, vol: gp.vol, buys: gp.buys, sells: gp.sells, change: gp.change }
      : null;

  return {
    chain: spec.key,
    address: token,
    ours: false,
    info: {
      name: (String(p?.baseToken?.name ?? "") || gtTok?.name || String(info?.name ?? "")).slice(0, 120),
      symbol: (String(p?.baseToken?.symbol ?? "") || gtTok?.symbol || String(info?.symbol ?? "")).slice(0, 32),
      decimals: gtTok?.decimals ?? 18,
      totalSupply: supply,
      logo: safeHttpUrl(p?.info?.imageUrl || gtTok?.logo || info?.image_url, 1000),
      websites: [...new Set([...(p?.info?.websites ?? []).map((w) => safeHttpUrl(w.url)), ...((info?.websites ?? []) as unknown[]).map((w) => safeHttpUrl(w))].filter(Boolean))].slice(0, 4),
      socials: (p?.info?.socials ?? [])
        .map((x) => ({ type: String(x?.type ?? "link").slice(0, 24), url: safeHttpUrl(x?.url) }))
        .filter((x) => x.url)
        .slice(0, 8),
    },
    pair: p || gp
      ? {
          address: pool,
          dexId: p?.dexId ?? gp?.dex ?? "",
          label: p ? (p.labels ?? []).join(" ") : gp?.name ?? "",
          url: safeHttpUrl(p?.url) || (pool ? `https://www.geckoterminal.com/${spec.gt}/pools/${encodeURIComponent(pool)}` : ""),
          quoteSymbol: p?.quoteToken?.symbol ?? gp?.quoteSymbol ?? "",
          quoteAddress: String(p?.quoteToken?.address ?? gp?.quoteAddress ?? ""),
          createdAt: p ? Math.floor(num(p.pairCreatedAt) / 1000) : gp?.createdAt ?? 0,
          pairCount: p ? mine.length : gtTok?.pools.length ?? 0,
        }
      : null,
    stats,
    holders: h
      ? { status: "ok", count: h.count, transfers: 0, top: [], top10Pct: h.top10Pct, asOf: h.asOf }
      : { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 },
    trades,
    candles: tickCandles(trades),
    at: Date.now(),
  };
}

/** Is this address one of our launches? The feed's own list answers at once for every launch it
 *  holds; the single-token lookup (a pad scan on a cold server, seconds on Arc) gets a short budget
 *  and keeps running into its cache for the next compute. */
async function oursLookup(chainKey: string, address: string): Promise<TokenSummary | null> {
  const a = address.toLowerCase();
  const feed = await timeBox(listTokens(chainKey), 1_500);
  const hit = feed?.find((t) => t.address.toLowerCase() === a);
  if (hit) return hit;
  return timeBox(getToken(chainKey, address), 3_000);
}

async function compute(key: string): Promise<TerminalData> {
  const [chainKey, addrRaw] = key.split("|");
  const ix = indexedChain(chainKey);
  if (ix) return computeIndexed(ix, addrRaw);
  if (isMoveTerminalChain(chainKey)) return computeMove(chainKey, addrRaw);
  if (chainKey === "starknet") return computeStarknet(addrRaw);
  if (chainKey === "solana") return computeSolana(addrRaw);
  const address = getAddress(addrRaw);
  const { cfg, publicClient } = clientsFor(chainKey);

  const meta = { address: address as `0x${string}`, abi: ERC20_META } as const;
  const [name, symbol, decimals, supplyRaw, ds, oursTok] = await Promise.all([
    publicClient.readContract({ ...meta, functionName: "name" }).catch(() => ""),
    publicClient.readContract({ ...meta, functionName: "symbol" }).catch(() => ""),
    publicClient.readContract({ ...meta, functionName: "decimals" }).catch(() => 18),
    publicClient.readContract({ ...meta, functionName: "totalSupply" }).catch(() => 0n),
    dsLookup(cfg.key, address).catch(() => ({ pair: null as DsPair | null, count: 0, pools: [] as string[] })),
    oursLookup(cfg.key, address),
  ]);
  const totalSupply = num(formatUnits(supplyRaw as bigint, Number(decimals)));
  const p = ds.pair;
  // OUR OWN LAUNCH THAT NO INDEXER LISTS (Arc: Dexscreener has no PAD pair, GeckoTerminal knows
  // the pool but none of its trades): the pad's launch record names the pool, and the pad's own
  // tape, market read and holder sweep fill the page. A curve still on the pad keeps the page's
  // pad path (its trades are CurveTrade events, not pool swaps).
  const padPool = oursTok && /^0x[0-9a-fA-F]{40}$/.test(oursTok.pool) && !/^0x0+$/.test(oursTok.pool) ? oursTok.pool : "";
  if (!p && oursTok && padPool && (oursTok.mode !== "CURVE" || oursTok.graduated)) {
    return computeOurs(cfg.key, address, oursTok, { name: String(name), symbol: String(symbol), decimals: Number(decimals), totalSupply });
  }

  const stats: TerminalData["stats"] = p
    ? {
        priceUsd: num(p.priceUsd),
        priceNative: num(p.priceNative),
        mcapUsd: num(p.marketCap),
        fdvUsd: num(p.fdv),
        liquidityUsd: num(p.liquidity?.usd),
        vol: { m5: num(p.volume?.m5), h1: num(p.volume?.h1), h6: num(p.volume?.h6), h24: num(p.volume?.h24) },
        buys: { m5: num(p.txns?.m5?.buys), h1: num(p.txns?.h1?.buys), h6: num(p.txns?.h6?.buys), h24: num(p.txns?.h24?.buys) },
        sells: { m5: num(p.txns?.m5?.sells), h1: num(p.txns?.h1?.sells), h6: num(p.txns?.h6?.sells), h24: num(p.txns?.h24?.sells) },
        change: { m5: num(p.priceChange?.m5), h1: num(p.priceChange?.h1), h6: num(p.priceChange?.h6), h24: num(p.priceChange?.h24) },
      }
    : null;

  // USD per quote unit falls out of DS's own two prices; without DS the tape still renders
  // in quote units with valueUsd 0 (shown as "-", not a fake dollar figure).
  const quoteUsd = p && num(p.priceNative) > 0 ? num(p.priceUsd) / num(p.priceNative) : 0;

  // Swap scan and holder read are independent - run them concurrently so compute pays
  // max(scan, holders), not their sum (it runs on every 8s client poll). Exclude EVERY pool
  // from holder concentration, not just the deepest, so a 2-pool token isn't read as whale-held.
  const [scanRes, holders] = await Promise.all([
    p
      ? (async () => {
          const quoteDec = (await publicClient
            .readContract({ address: p.quoteToken.address as `0x${string}`, abi: ERC20_META, functionName: "decimals" })
            .catch(() => 18)) as number;
          // Indexed trades first (one call) plus the chain's newest blocks (the indexer lags by a
          // minute or more); the full on-chain sweep only when GeckoTerminal has none. Each on its
          // own budget: a cold Arc terminal took 17-29 s on production (2026-10-17), the indexer's
          // paced lane, then the windowed sweep on Arc's rate-limited RPC, one after the other.
          // A v4 pool (a 32-byte id) has no contract of its own to read logs from: indexer only.
          const onChain = EVM_ADDRESS.test(p.pairAddress);
          const [indexed, live] = await Promise.all([
            timeBox(gtTrades(cfg.key, p.pairAddress, address), 6_000),
            onChain ? timeBox(headSwaps(cfg.key, p.pairAddress, address, Number(decimals), Number(quoteDec), quoteUsd), 3_500).then((x) => x ?? []) : Promise.resolve([] as TerminalTrade[]),
          ]);
          if (indexed && indexed.length) {
            const all = unionTrades(indexed, live);
            return { trades: all, candles: tickCandles(all) };
          }
          // (a chain whose log RPC is rate-limited per IP - Arc - gets no deep sweep here: it spent
          // its whole budget queued behind the tapes and came back empty; the page asks the indexer
          // from the viewer's browser instead, and the newest blocks above are already in)
          const swept = onChain && !cfg.logConcurrency
            ? await scanSwaps(cfg.key, p.pairAddress, address, Number(decimals), Number(quoteDec), quoteUsd).catch(() => ({ trades: [] as TerminalTrade[], candles: [] as Candle[] }))
            : { trades: [] as TerminalTrade[], candles: [] as Candle[] };
          const all = unionTrades(swept.trades, live);
          return { trades: all, candles: tickCandles(all) };
        })()
      : Promise.resolve({ trades: [] as TerminalTrade[], candles: [] as Candle[] }),
    // Holders on a budget too (the page asks GeckoTerminal itself when this is unread; the read
    // keeps running and lands in the 10-minute holder cache for the next compute).
    timeBox(
      platformHolderAddresses(cfg.key).catch(() => [] as string[]).then((held) => bsHolders(cfg.key, address, totalSupply, Number(decimals), [...(ds.pools ?? []), ...held])).then(async (h) =>
        h.status === "ok" ? h : (await gtHolders(cfg.key, address)) ?? h,
      ),
      4_000,
    ).then((h) => h ?? ({ status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 } as TerminalData["holders"])),
  ]);
  const trades = scanRes.trades;
  const candles = scanRes.candles;

  return {
    chain: cfg.key,
    address,
    ours: !!oursTok,
    info: {
      name: (String(name) || p?.baseToken?.name || "").slice(0, 120),
      symbol: (String(symbol) || p?.baseToken?.symbol || "").slice(0, 32),
      decimals: Number(decimals),
      totalSupply,
      logo: safeHttpUrl(p?.info?.imageUrl, 1000),
      websites: [...new Set((p?.info?.websites ?? []).map((w) => safeHttpUrl(w.url)).filter(Boolean))].slice(0, 4),
      socials: (p?.info?.socials ?? [])
        .map((s) => ({ type: String(s?.type ?? "link").slice(0, 24), url: safeHttpUrl(s?.url) }))
        .filter((s) => s.url)
        .slice(0, 8),
    },
    pair: p
      ? {
          address: p.pairAddress,
          dexId: p.dexId,
          label: (p.labels ?? []).join(" "),
          url: safeHttpUrl(p.url),
          quoteSymbol: p.quoteToken.symbol,
          quoteAddress: p.quoteToken.address,
          createdAt: Math.floor(num(p.pairCreatedAt) / 1000),
          pairCount: ds.count,
        }
      : null,
    stats,
    holders,
    trades,
    candles,
    at: Date.now(),
  };
}

/** The holder block from our own Transfer sweep (lib/server/evmHolders.ts), the pad's plumbing,
 *  the pool and burns left out of the list; null when the sweep has not reached the head yet. */
async function scannedHolders(c: ReturnType<typeof clientsFor>, t: TokenSummary, decimals: number, totalSupply: number): Promise<TerminalData["holders"] | null> {
  const [scan, infra, platformHeld] = await Promise.all([evmHolders(c.cfg.key, t.address, t.pool).catch(() => null), platformAddresses(c).catch(() => [] as string[]), platformHolderAddresses(c.cfg.key).catch(() => [] as string[])]);
  if (!scan?.complete) return null;
  const skip = new Set(
    [c.addr.launchpad, c.addr.router, c.addr.locker, ...infra, ...platformHeld, t.pool, t.vault, t.address, "0x000000000000000000000000000000000000dEaD", "0x0000000000000000000000000000000000000000"]
      .filter(Boolean)
      .map((a) => a.toLowerCase()),
  );
  const real = scan.holders.filter((h) => !skip.has(h.address.toLowerCase()));
  const pct = (raw: bigint) => (totalSupply > 0 ? (num(formatUnits(raw, decimals)) / totalSupply) * 100 : 0);
  const top = real.slice(0, 20).map((h) => ({ address: h.address, pct: pct(h.raw) }));
  // (no wallet at all: there is no top-10 share to print, only the page's "no wallet holds any")
  return { status: "ok", count: real.length, transfers: scan.events, top, top10Pct: Math.min(100, top.slice(0, 10).reduce((x, h) => x + h.pct, 0)), ...(real.length ? {} : { top10Known: false }) };
}

/** The last holder block per token: a sweep refresh in flight never blanks a page that had one. */
const oursHolders = new Map<string, TerminalData["holders"]>();

async function computeOurs(
  chainKey: string,
  address: string,
  t: TokenSummary,
  meta: { name: string; symbol: string; decimals: number; totalSupply: number },
): Promise<TerminalData> {
  const c = clientsFor(chainKey);
  const budget = <T,>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);
  // The tape: the trade store's (lib/server/tradeStore.ts; `whole` once the indexer holds the
  // launch's full history), else the pad's own sweep when the store is unavailable.
  const stored = storedEvmRows<Trade>(chainKey, address);
  const [tape, md, scanned] = await Promise.all([
    stored ? Promise.resolve(stored.trades) : budget(getTrades(chainKey, address), 4_000),
    budget(marketData(chainKey, address), 4_000),
    budget(scannedHolders(c, t, meta.decimals, meta.totalSupply || 1_000_000_000), 2_000),
  ]);
  // USD per quote unit: the market read's live reference, else the summary's own ratio.
  const quoteUsd = md && md.quoteUsd > 0 ? md.quoteUsd : t.priceBase > 0 && t.priceUsd > 0 ? t.priceUsd / t.priceBase : 0;
  const trades: TerminalTrade[] = (tape ?? [])
    .filter((x) => x.tokenAmount > 0)
    .map((x) => ({
      time: x.time,
      side: x.side,
      priceUsd: x.priceBase * quoteUsd,
      tokenAmount: x.tokenAmount,
      quoteAmount: x.baseAmount,
      valueUsd: x.baseAmount * quoteUsd,
      trader: x.trader,
      txHash: x.txHash,
    }));
  const priceUsd = t.priceUsd > 0 ? t.priceUsd : t.priceBase * quoteUsd;
  const mcapUsd = t.mcapUsd > 0 ? t.mcapUsd : priceUsd * (meta.totalSupply || 1_000_000_000);
  const z = () => ({ m5: 0, h1: 0, h6: 0, h24: 0 });
  const stats: NonNullable<TerminalData["stats"]> = {
    priceUsd,
    priceNative: t.priceBase,
    mcapUsd,
    fdvUsd: mcapUsd,
    // The same reading the token page shows (marketdata.ts); unread is "-", never $0.
    liquidityUsd: md && !md.unread.includes(UNREAD_LIQUIDITY) ? md.liquidityUsd : 0,
    ...(md && !md.unread.includes(UNREAD_LIQUIDITY) ? {} : { liquidityUnread: true }),
    vol: z(),
    buys: z(),
    sells: z(),
    change: z(),
  };
  // Every window from the pad's tape, which is the launch's whole history (read from its pool's
  // deploy block): exact counts, the change measured from the last fill before each window.
  windowStats(stats, trades, t.priceBase, undefined, stored ? stored.complete : tape !== null);
  const hk = `${chainKey}|${address.toLowerCase()}`;
  if (scanned) {
    if (oursHolders.size > 500) oursHolders.clear();
    oursHolders.set(hk, scanned);
  }
  const holders = scanned ?? oursHolders.get(hk) ?? { status: "unavailable" as const, count: 0, transfers: 0, top: [], top10Pct: 0, ...(holderScanChain(chainKey) ? { scanning: true } : {}) };
  const socials = Object.entries(t.socials ?? {})
    .filter(([k]) => k !== "website")
    .map(([type, url]) => ({ type: type.slice(0, 24), url: safeHttpUrl(url) }))
    .filter((x) => x.url)
    .slice(0, 8);
  return {
    chain: chainKey,
    address,
    ours: true,
    info: {
      name: (meta.name || t.name || "").slice(0, 120),
      symbol: (meta.symbol || t.symbol || "").slice(0, 32),
      decimals: meta.decimals,
      totalSupply: meta.totalSupply,
      logo: sanitizeLogo(t.logo),
      websites: [...new Set([safeHttpUrl(t.socials?.website), safeHttpUrl(t.utilityUrl)].filter(Boolean))].slice(0, 4),
      socials,
    },
    pair: {
      address: t.pool,
      dexId: c.cfg.key === "arc-mainnet" ? "uniswap" : "pool",
      label: `· UniPad launch pool (LP ${t.lpMode === "burn" ? "burned" : "locked"})`,
      url: "",
      quoteSymbol: t.quoteSymbol,
      quoteAddress: t.quote,
      createdAt: t.createdAt || trades[0]?.time || 0,
      pairCount: 1,
    },
    stats,
    holders,
    trades: trades.slice(-MAX_TRADES),
    candles: tickCandles(trades),
    at: Date.now(),
  };
}

// Starknet pages are live (the page polls every 3.5 s; trades and the pool price come from the
// chain's fast read): one copy per token in memory, fresh for 3 s, answers every visitor polling
// it, and a poll after that starts ONE refresh. Every other chain: 10 s.
// (the refresh every poller shares: background when the indexer starts it, user priority once a user polls; rpc.ts snShared)
const snCached = swrCache<[], TerminalData>((key) => snShared(`term:${key}`, () => compute(key)), {
  fresh: 3_000,
  // As long as the shared copy below (6 h): a copy past `stale` blocks on the refresh, and a slow
  // or failing one then served the "reading the chain" placeholder for minutes while a full copy
  // sat in memory (prod 2026-10-16: STRK, ETH, USDC, a launch). Older copies are labelled on the page.
  stale: 21_600_000,
  max: 200,
  serveStaleOnError: true,
  kv: {
    key: (k) => `starknet:terminal:v2:${k.slice(9)}`,
    // The last good copy any server saved, up to 6 h old, is served at once while the refresh
    // runs (the page says how old it is): a cold server never makes a visitor wait on the scan.
    maxAgeMs: 21_600_000,
    writeEveryMs: 20_000,
    // (a major has no holder scan at all: its copy is kept as it is, so a cold server serves the
    // STRK / ETH / USDC pages at once instead of 9-14 s of chain reads)
    keep: (d) => (d as TerminalData).holders?.status !== "unavailable" || [...CORE_TOKENS, ...LAUNCH_QUOTES, ...EXTRA_QUOTES].some((t) => BigInt(t.address) === BigInt((d as TerminalData).address || "0x0")),
  },
});
const cached = swrCache<[], TerminalData>((key) => snShared(`term:${key}`, () => compute(key)), {
  fresh: 10_000,
  stale: 300_000,
  max: 200,
  serveStaleOnError: true, // a DS/RPC blip serves the last good terminal, never a 500
  // Starknet pages read the chain (seconds cold): a cold server serves the last copy any server
  // saved (under 15 min) at once and refreshes behind; a copy missing its holders never replaces one.
  kv: {
    key: (k) => (k.startsWith("starknet|") ? `starknet:terminal:v2:${k.slice(9)}` : null),
    maxAgeMs: 900_000,
    writeEveryMs: 20_000,
    keep: (d) => (d as TerminalData).holders?.status !== "unavailable",
  },
});

/** A watched Starknet page: a copy older than 3 s starts the refresh (one, shared by every poller
 *  of the token: single-flight) and waits for it briefly (the fast chain read lands in ~0.3-1.5 s),
 *  so the poller gets the new copy, not the one before it. It returns as soon as the new copy is
 *  in (no fixed wait; waiting is idle time, not CPU). */
// Tokens whose refresh outlasted the wait (STRK: every poll waited the full 1.8 s and then served
// the old copy anyway): for a minute their polls get the copy at once while the refresh runs on.
const slowRefresh = new Map<string, number>();
async function liveStarknet(k: string): Promise<TerminalData> {
  // No copy anywhere (cold server, token nobody opened in 6 h): the full read takes 10-25 s cold
  // (the trade scan). Answer within ~1 s with the on-chain basics (`partial`) while it runs on;
  // the page polls again quickly and the full copy replaces this one.
  const full = snCached(k);
  snPromote(`term:${k}`); // a user polling: the indexer's refresh of this token (if any) goes at user priority
  const first = await Promise.race([full, new Promise<null>((r) => setTimeout(() => r(null), QUICK_WAIT_MS))]);
  if (!first) {
    // (a full read that fails is logged, once per token per 10 min: it was silent, and the page stayed partial for good)
    const keep = full.catch((e) => (snLogOnce(`term:${k}`) && console.warn(`[terminal] starknet ${k.slice(9)} full read failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`), null));
    try { after(() => keep); } catch { /* not in a request */ }
    return quickStarknet(k.slice(9));
  }
  const v = first;
  if (Date.now() - v.at <= 3_000) return v;
  const slowAt = slowRefresh.get(k);
  if (slowAt && Date.now() - slowAt < 60_000) return v; // (snCached above already started the refresh)
  const until = Date.now() + 1_800;
  let w = v;
  while (w.at <= v.at && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 120));
    w = await snCached(k);
  }
  if (w.at <= v.at) {
    slowRefresh.set(k, Date.now());
    if (slowRefresh.size > 500) slowRefresh.delete(slowRefresh.keys().next().value!);
  } else slowRefresh.delete(k);
  return w;
}

const QUICK_WAIT_MS = 450;
const snLogOnce = logLimiter();
const timeBox = <T,>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/** A Starknet token page's first answer on a cold server: name, supply, logo, the launch record and
 *  the pool's mid price, each time-boxed (well under a second in all). No trades, chart or holders
 *  yet: `partial` tells the page to show them as loading, never as "none". */
export async function quickStarknet(address: string): Promise<TerminalData> {
  // Everything at once, each read boxed: the launch record then its pool status, the supply, the
  // name, the price (worst case ~0.9 s on top of the wait above; ~0.1 s once the reads are warm).
  const major = [...CORE_TOKENS, ...LAUNCH_QUOTES, ...EXTRA_QUOTES].find((t) => BigInt(t.address) === BigInt(address));
  const launchP = timeBox(getLaunch(address), 400);
  const statusP = launchP.then((l) => (l ? timeBox(launchStatus(l), 450) : null));
  const lockP = launchP.then((l) => (l ? timeBox(lpLockOf(l), 450) : null));
  const [launch, ext, supply, meta, st, usd, lpLock] = await Promise.all([
    launchP,
    timeBox(externalTokens().then((l) => l.find((t) => BigInt(t.token) === BigInt(address)) ?? null), 250),
    timeBox(starknetSupply(address), 500),
    timeBox(tokenMeta(address), 450),
    statusP,
    major && /^USD/.test(major.symbol) ? Promise.resolve(1) : timeBox(snQuoteUsd(address, major?.decimals ?? 18), 500),
    lockP,
  ]);
  const decimals = supply?.decimals ?? meta?.decimals ?? 18;
  const priceUsd = launch ? st?.priceUsd ?? 0 : usd ?? 0;
  const liquidityUsd = launch ? st?.liquidityUsd ?? 0 : 0;
  const z = () => ({ m5: 0, h1: 0, h6: 0, h24: 0 });
  const total = supply?.totalSupply ?? (launch ? Number(BigInt(launch.supply)) / 1e18 : 0);
  const mcap = priceUsd * total || ext?.mcapUsd || 0;
  return {
    chain: "starknet",
    address,
    ours: false,
    partial: true,
    info: {
      name: String(launch?.name || ext?.name || meta?.name || "").slice(0, 120),
      symbol: String(launch?.symbol || ext?.symbol || meta?.symbol || "").slice(0, 32),
      decimals,
      totalSupply: total,
      logo: launch?.profile?.image ? (launch.profile.image.startsWith("http") || launch.profile.image.startsWith("/") ? launch.profile.image : "") : ext?.logo?.startsWith("/") ? ext.logo : safeHttpUrl(ext?.logo, 1000),
      websites: launch?.profile?.website ? [launch.profile.website] : ext?.links?.website ? [ext.links.website] : [],
      socials: [...(launch?.profile?.x ? [{ type: "twitter", url: launch.profile.x }] : ext?.links?.twitter ? [{ type: "twitter", url: ext.links.twitter }] : []), ...(launch?.profile?.telegram ? [{ type: "telegram", url: launch.profile.telegram }] : ext?.links?.telegram ? [{ type: "telegram", url: ext.links.telegram }] : [])],
    },
    pair: launch ? { address: "", dexId: "Ekubo", label: lpLock === "locked" ? "· STARKPad launch pool (LP locked)" : lpLock === "not-effective" ? "· STARKPad launch pool (NOT effectively locked)" : "· STARKPad launch pool", url: "", quoteSymbol: launch.quoteSymbol, quoteAddress: launch.quote, createdAt: Math.floor(launch.createdAt / 1000), pairCount: 1 } : null,
    stats: priceUsd > 0 || mcap > 0 ? { priceUsd: priceUsd || (total ? mcap / total : 0), priceNative: 0, mcapUsd: mcap, fdvUsd: mcap, liquidityUsd, vol: z(), buys: z(), sells: z(), change: z() } : null,
    holders: { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 },
    trades: [],
    candles: [],
    ...((launch?.creator || deployerCached(address)) ? { deployer: launch?.creator || deployerCached(address) } : {}),
    ...(launch ? { starknetLaunch: { creator: launch.creator, startMcapUsd: launch.startMcapUsd, pooledPct: launch.pooledPct, quoteSymbol: launch.quoteSymbol, txHash: launch.txHash, createdAt: launch.createdAt, description: launch.profile?.description, version: launch.version ?? 1, allocations: launch.allocations, official: launch.official, kyc: launch.kyc?.verified ?? false, holdersBps: launch.holdersBps, taxBps: launch.taxBps ?? 0, burnBps: launch.burnBps ?? 0, lpLock: lpLock ?? "unknown", split: (launch as { split?: unknown }).split } } : {}),
    // Older than any real read: the page keeps a full copy it already shows over this one.
    at: 1,
  };
}

/**
 * THE TRADE LIST'S LIVE POLL (lib/client/liveTrades, every 3 s while the page is looked at): only the
 * trades at or after `since`. The cached terminal answer (Starknet: fresh 3 s; other chains: 10 s,
 * its tape from GeckoTerminal, which trails the chain) plus, on an app EVM chain, the pool's own Swap
 * events in the newest blocks, so a trade made seconds ago is in the list without waiting for the
 * indexer.
 *
 * NEVER HELD ON A SLOW READ. Measured on production 2026-10-16 this answered in ~11 s on BNB and
 * ~7.5 s on Arc (one poll 27.6 s): every poller awaited the head sweep (blockNumber + getLogs + up to
 * 25 header reads) through viem's 429 retry ladder, and a terminal copy past its 5-minute `stale`
 * made the poll wait on the whole terminal compute. Now ONE sweep per pool runs at a time (started
 * at most every 2 s), a poll waits for it at most HEAD_WAIT_MS and otherwise gets the last sweep
 * that completed (the next poll picks the new one up), and a terminal copy that is not ready within
 * LIVE_WAIT_MS answers `pending` (nothing read yet - never "no trades") while it is computed behind.
 */
type HeadLive = { startedAt: number; inflight: Promise<TerminalTrade[]> | null; last: TerminalTrade[] };
const liveHead = new Map<string, HeadLive>();
const quoteDecs = new LruMap<string, number>(2000); // bounded, LRU (2026-12-07 perf audit)
const LIVE_WAIT_MS = 1_200;
const HEAD_WAIT_MS = 700;
const HEAD_EVERY_MS = 2_000;
function settleWithin<T>(p: Promise<T>, ms: number): Promise<{ ok: true; v: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then((v) => ({ ok: true as const, v })),
    new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}
function keepRunning(p: Promise<unknown>): void {
  const keep = p.catch(() => {});
  try { after(() => keep); } catch { /* not in a request */ }
}
export async function terminalLive(chainKey: string, address: string, since: number, o?: { desk?: boolean }): Promise<{ trades: TerminalTrade[]; at: number; pending?: boolean }> {
  const full = terminalFor(chainKey, address, o);
  let d: TerminalData;
  if (chainKey === "starknet") {
    d = await full; // liveStarknet bounds its own wait (~1-2 s) and serves its quick partial copy
  } else {
    const got = await settleWithin(full, LIVE_WAIT_MS); // a rejection (bad / hidden token) still throws
    if (!got) {
      keepRunning(full);
      return { trades: [], at: Date.now(), pending: true };
    }
    d = got.v;
  }
  let trades = d.trades;
  const evmApp = chainKey !== "starknet" && chainKey !== "solana" && !isMoveTerminalChain(chainKey) && !indexedChain(chainKey);
  if (evmApp && d.pair?.address && EVM_ADDRESS.test(d.pair.address) && d.stats && d.stats.priceNative > 0) {
    const key = `${chainKey}|${d.pair.address.toLowerCase()}`;
    let h = liveHead.get(key);
    if (!h) {
      if (liveHead.size > 500) liveHead.clear();
      h = { startedAt: 0, inflight: null, last: [] };
      liveHead.set(key, h);
    }
    if (!h.inflight && Date.now() - h.startedAt > HEAD_EVERY_MS) {
      const { publicClient } = clientsFor(chainKey);
      const qa = d.pair.quoteAddress;
      const pair = d.pair.address;
      const token = d.address;
      const tokenDecimals = d.info.decimals;
      const quoteUsd = d.stats.priceUsd / d.stats.priceNative;
      const entry = h;
      entry.startedAt = Date.now();
      const p = (async () => {
        let qd = quoteDecs.get(qa.toLowerCase());
        if (qd === undefined) {
          qd = Number(await publicClient.readContract({ address: qa as `0x${string}`, abi: ERC20_META, functionName: "decimals" }).catch(() => 18));
          quoteDecs.set(qa.toLowerCase(), qd);
        }
        return headSwaps(chainKey, pair, token, tokenDecimals, qd, quoteUsd);
      })();
      entry.inflight = p;
      // A failed sweep keeps the last good one: swaps are append-only and `since` filters them.
      p.then((v) => { entry.last = v; }, () => {}).finally(() => { if (entry.inflight === p) entry.inflight = null; });
      keepRunning(p);
    }
    const got = h.inflight ? await settleWithin(h.inflight.catch(() => h!.last), HEAD_WAIT_MS) : null;
    trades = unionTrades(trades, got ? got.v : h.last);
  }
  return { trades: trades.filter((t) => t.time >= since), at: Date.now() };
}

/** `desk`: the bundle desk and the trade store read a hidden token too (owner 2026-12-19: "i need to have access in the
 *  bundle"); the hide is a LISTING rule, enforced where a public page asks (the terminal route without ?desk=1). */
export function terminalFor(chainKey: string, address: string, o?: { desk?: boolean }): Promise<TerminalData> {
  if (chainKey === "starknet") {
    const a = feltHex(address);
    if (!a) throw new Error("bad starknet address");
    if (!o?.desk && HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(a))) throw Object.assign(new Error("This token is no longer listed on STARKPad."), { status: 404, expose: true });
    return liveStarknet(`starknet|${a}`);
  }
  if (chainKey === "solana") {
    if (!isSolanaAddress(address)) throw new Error("bad solana address");
    return cached(`solana|${address.trim()}`); // base58: case kept
  }
  if (isMoveTerminalChain(chainKey)) {
    const t = moveTokenId(address);
    if (!t) throw new Error("bad move token");
    return cached(`${chainKey}|${t}`);
  }
  const ix = indexedChain(chainKey);
  if (ix) {
    const t = tokenId(ix.kind, address);
    if (!t) throw new Error(`bad ${ix.label} address`);
    return cached(`${ix.key}|${t}`);
  }
  const { cfg } = clientsFor(chainKey); // STRICT - unknown chain throws here
  return cached(`${cfg.key}|${address.toLowerCase()}`);
}
