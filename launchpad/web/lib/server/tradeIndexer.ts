import "server-only";
import { isV4Hook, v4Price, v4VenueOf } from "./padV4Venue";
import { createPublicClient, decodeEventLog, encodeAbiParameters, getAddress, http, pad, parseAbiItem, toEventSelector, type Address, type PublicClient } from "viem";
import { CHAINS } from "../chains";
import { buyRecipients, padContractSet, shownBuyer, shownTrader } from "./padActors";
import { pagedLogs } from "../inkpad/logPages";
import { clientsFor, type ChainClients } from "./client";
import { mapLimited } from "./cache";
import { isRateLimitError, logGate, rateLimitBackoffMs, sharedLimiter } from "./logSweep";
import { getTokenLookup, getTrades, launchedTokens, type Trade, type TokenSummary } from "./read";
import { blockClock, terminalFor, type TerminalData, type TerminalTrade } from "./terminal";
import { holderScanChain, launchSwaps } from "./evmHolders";
import { arcLauncherNewTrades, isArcLauncherToken, arcBundleSplitTxs } from "./arcLauncherRead";
import { isMoveChain, moveTrades } from "./moveRead";
import { isMoveTerminalChain } from "@/lib/terminalMove";
import { tradesToCandles } from "@/lib/client/candles";
import type { Candle } from "@/components/PriceChart";
import { indexedChain } from "@/lib/terminalChains";
import { homePoolOf } from "@/lib/multichain/oraclePools";
import { feltHex } from "@/lib/terminalGt";
import { coreTxsIn, landedTradesOf, marketKnown, sane as snSane, type LandedReceipt } from "./starknet/market";
import { chartFills, poolSetOf, tapeFills, type PoolSet } from "../starknet/poolSet";
import { LruMap } from "@/lib/lruMap";
import { tapeLag } from "./tapeHealth";
import { startLoopLag } from "./loopLag";
import { snBackground, snRpcEachNode } from "./starknet/rpc";
import { pendingVerdict, settleRound } from "./starknet/pendingVerdict";
import { startSwapWatch, swapWatchStats, type SwapBatch } from "./starknet/swapWatch";
import { tapeRpc, tapeRpcMany, tapeRpcStats } from "./starknet/tapeRpc";
import { needsCatchUp, tapeLagS, curveScanPlan, curveNextHi } from "@/lib/starknet/tapeLive";
import { HOLE_LOOKBACK_S, holeDone, holeNext, holeStep, tapeHole, type HoleRow } from "@/lib/starknet/tapeHole";
import { fillFigures } from "@/lib/starknet/liveApply";
import { priceKey, publishBigBuy, publishPrice, publishTrade, type TradeEvent } from "@/lib/starknet/priceBus";
import { tradeEventsOf } from "@/lib/starknet/tradeFlash";
import { BIG_BUY_MAX_AGE_S, bigBuysOf } from "@/lib/starknet/bigBuys";
import { isLeader } from "./leader";
import { decodeLogs as decodeLogsSync, routeKey, sqrtPrice, EV_V4, EV_V4P, POOL_TOPICS, SEL, V4_TOPICS, type Decoded as DecodedOf, type Leg, type RawLog, type RawTrade, type Route as RouteOf } from "./tradeDecode";
import { multiWalletTxs, dedupeTape } from "@/lib/bundleDesk";
import { oneRowPerSwap, type TapeLeg } from "@/lib/tapeLegs";
import { realTradersNow } from "./starknet/traderFix";
import {
  allStreams, appendTrades, dropTxRowsExcept, ensureStream, getStream, historyOf, MAX_ROWS_PER_STREAM, metaGet, metaPut, pruneStreams, putStream,
  pendingTxs, readTrades, readTradesBefore, settlePendingTx, snapGet, snapPut, storeInfo, storeReady, streamId, streamVersion, type History, type StoreRow, type StreamKind, type StreamState,
} from "./tradeStore";
import { indexesChain } from "./deployScope";

/**
 * THE TRADE INDEXER: reads trades off the chains in the background, into the trade store
 * (lib/server/tradeStore.ts), so the trade routes answer from disk and never wait on a chain.
 *
 *   FOLLOW   one getLogs per EVM chain per tick (Arc every 2 s, others 2.5 s) over EVERY followed
 *            token at once: our launches (always) and any token someone looked at in the last 30
 *            minutes. Curve trades (the pad's CurveTrade), v2/v3 pool Swaps and v4 / Pancake
 *            Infinity pool-manager Swaps (by pool id) are decoded into one row shape. The chain's
 *            cursor is kept in the store: a restart resumes from the last block read.
 *   BACKFILL each EVM stream's history from its launch / pool creation to the block the follower
 *            picked it up at, newest windows first, one stream per chain at a time, through the
 *            chain's log gate (Arc's per-IP limit). Progress is checkpointed per window; a refused
 *            window is retried, never skipped. Arc launches take their history from the holder
 *            sweep (lib/server/evmHolders.ts), which reads the same windows already.
 *   REFRESH  sources without logs we can follow (Starknet, Solana, Move, indexed chains, the
 *            Starknet curve pad's events) re-read on a cadence while someone is looking, and the
 *            new trades are appended. Their coverage is "recent" unless the source reads it all.
 *   SNAPSHOT the terminal's non-trade parts (name, stats, holders) computed here, stored, served.
 *
 * MEMORY / LOAD: at most MAX_JOBS jobs at once (2 per chain, 1 backfill per chain), each window
 * bounded, caches capped. Nothing here is awaited by a request.
 */

// ── shapes ──────────────────────────────────────────────────────────────────────────────────
interface EvmSrc {
  mode: "logs" | "snapshot" | "arcv4" | "none";
  legs: Leg[];
  at: number;
  ours: boolean;
  /** a curve launch not graduated yet: re-resolved often (a pool leg appears at graduation) */
  open?: boolean;
  /** the pre-index read has been stored once */
  seeded?: boolean;
  why?: string;
}

// ── tunables ────────────────────────────────────────────────────────────────────────────────
const TICK_MS = 250;
const DEBUG = process.env.TRADE_DEBUG === "1";
const MAX_JOBS = 6;
const PER_CHAIN = 2;
const HOT_MS = 90_000; // a page polls every few seconds: viewed within this = being looked at
const WARM_MS = 30 * 60_000; // followed this long after the last view
const FOLLOW_MS: Record<string, number> = { "arc-mainnet": 1_000 }; // trades on the chart within ~1-2 s (owner, 2026-10-26)
const FOLLOW_DEFAULT_MS = 2_500;
const REREAD = 3n; // blocks re-read behind the cursor each tick (load-balanced nodes, late logs)
const BACKFILL_SLICE_MS = 6_000;
const TERM_HOT_MS = (chain: string) => (chain === "starknet" ? 3_000 : 8_000);
const SEED_EVERY_MS = 10 * 60_000;
const PRUNE_IDLE_MS = 7 * 24 * 3_600_000;
/**
 * WHERE EACH CHAIN'S LOGS ARE READ, in order of preference (measured from a residential IP and the
 * code's own notes, 2026-10-17). `span` = the widest getLogs range the node serves; `depth` = how
 * far behind the head it keeps logs (0 = all history). The follower reads the head on the first
 * one; a backfill window goes to the first one whose depth covers it, the next on a refusal.
 *   arc       Blockdaemon: 90k-block ranges ~250k blocks deep, no per-IP limit (evmHolders.ts);
 *             then the chain's log RPC (rpc.mainnet.arc.io, rate-limited per IP: gated).
 *   bsc       publicnode: 5k ranges of recent blocks only ("archive requests require a token");
 *             then blockmachine (the app's BSC RPC): any depth, 10k ranges, but 60 CU/min per IP
 *             shared with every other read, so a backfill takes one window per 4 s. drpc's free
 *             tier refuses any range starting over 10k blocks back.
 *   monad     rpc.monad.xyz: 100-block ranges, any depth it keeps (drpc free: as on BSC).
 *   robinhood its public RPC serves 50k-block ranges (its Blockscout sits behind a challenge).
 * FOLLOW_RPC_<CHAIN> / BACKFILL_RPC_<CHAIN> (env) put a keyed endpoint first.
 */
interface LogSrcCfg { url?: string; client?: "public" | "log"; span: bigint; depth: bigint; gated?: boolean; gapMs?: number }
const LOG_SOURCES: Record<string, LogSrcCfg[]> = {
  "arc-mainnet": [
    { url: "https://rpc.blockdaemon.mainnet.arc.io", span: 90_000n, depth: 250_000n },
    { client: "log", span: 9_000n, depth: 0n, gated: true },
  ],
  "bsc-mainnet": [
    { url: "https://bsc-rpc.publicnode.com", span: 5_000n, depth: 3_000n, gapMs: 150 },
    { client: "public", span: 9_999n, depth: 0n, gapMs: 4_000 },
  ],
  "monad-mainnet": [{ client: "public", span: 100n, depth: 0n, gapMs: 200 }],
  robinhood: [{ client: "public", span: 50_000n, depth: 0n, gapMs: 100 }],
};
const DEFAULT_SOURCES: LogSrcCfg[] = [{ client: "log", span: 0n, depth: 0n, gapMs: 100 }];

const ERC20 = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

// ── process state (one indexer per process, whatever bundle imported it) ───────────────────
interface Follow { cursor: bigint; running: boolean; lastAt: number; kicked: boolean; err: string; lagMs: number; lastTo: bigint; head: bigint }
interface G {
  started: boolean;
  timer: ReturnType<typeof setInterval> | null;
  running: Map<string, string>; // job key -> chain
  nextAt: Map<string, number>;
  follow: Map<string, Follow>;
  termViewed: Map<string, number>;
  lastSeed: number;
  lastPrune: number;
  txFrom: Map<string, string>;
  answers: Map<string, { v: number; at: number; data: unknown }>;
  stats: { follows: number; logs: number; appended: number; backfillWindows: number; errors: number };
}
const g = globalThis as unknown as { __tradeIndexer?: G };
function G(): G {
  if (!g.__tradeIndexer) {
    g.__tradeIndexer = {
      started: false, timer: null, running: new Map(), nextAt: new Map(), follow: new Map(), termViewed: new Map(), lastSeed: 0, lastPrune: Date.now(),
      txFrom: new Map(), answers: new Map(),
      stats: { follows: 0, logs: 0, appended: 0, backfillWindows: 0, errors: 0 },
    };
  }
  return g.__tradeIndexer;
}
const capSet = <K, V>(m: Map<K, V>, k: K, v: V, max: number) => {
  if (m.size >= max) m.delete(m.keys().next().value as K);
  m.set(k, v);
};
const errText = (e: unknown) => {
  const x = e as { shortMessage?: string; message?: string; details?: string };
  return `${x?.shortMessage ?? x?.message ?? String(e)}${x?.details ? `: ${x.details}` : ""}`.replace(/\s+/g, " ").slice(0, 200);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timeBox = <T,>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/** A chain this indexer follows with logs (an app EVM chain this build serves). */
export function evmAppChain(chain: string): boolean {
  if (chain === "starknet" || chain === "solana" || isMoveTerminalChain(chain) || indexedChain(chain) || isMoveChain(chain)) return false;
  return CHAINS.some((c) => c.key === chain && c.kind !== "move");
}

// ── start ───────────────────────────────────────────────────────────────────────────────────
export function ensureIndexer(): void {
  const s = G();
  if (s.started || !storeReady()) return;
  // (on Vercel nothing runs between requests: unless TRADE_INDEXER is set, the store and its follower stay off there)
  if (process.env.TRADE_INDEXER === "off" || (!process.env.TRADE_INDEXER && !!process.env.VERCEL)) return;
  s.started = true;
  startLoopLag(); // the event-loop lag the tape-health route reports (lib/server/loopLag.ts)
  for (const st of allStreams()) if (st.kind === "evm" && st.hi && indexesChain(st.chain)) followState(st.chain); // resume cursors
  let last = Date.now();
  s.timer = setInterval(() => {
    // (TRADE_DEBUG=1: a tick that came late means something held the event loop; say what ran)
    const now = Date.now();
    if (DEBUG && now - last > TICK_MS + 250) console.warn(`[trades] loop held ${now - last - TICK_MS} ms; jobs: ${[...s.running.keys()].join(", ")}; follows: ${[...s.follow].filter(([, f]) => f.running).map(([c]) => c).join(",")}`);
    last = now;
    const t = performance.now();
    try { tick(); } catch (e) { console.error("[trades] tick:", errText(e)); }
    if (DEBUG && performance.now() - t > 50) console.warn(`[trades] tick took ${Math.round(performance.now() - t)} ms`);
  }, TICK_MS);
  (s.timer as unknown as { unref?: () => void }).unref?.();
  // Starknet live prices: one chain-wide watch of accepted blocks' Ekubo swaps runs each traded token's stream at once
  if (process.env.SN_SWAP_WATCH !== "off" && !process.env.NODE_TEST_CONTEXT) startSwapWatch(__snWatchHooks);
  console.log(`[trades] indexer on: store ${storeInfo().path}, ${allStreams().length} streams`);
}

/** Tokens the chain-wide swap watch saw trade in an accepted block: each one's stream (if this server follows it) runs
 *  on the next tick, and stays on the 5 s cadence of a pool that traded in the last 5 min. */
function snTraded(tokens: string[]): void {
  const s = G();
  const now = Date.now();
  for (const t of tokens) {
    const id = streamId("term", "starknet", feltHex(t));
    const st = getStream(id);
    if (!st) continue;
    capSet(snActive, id, now, 512);
    // (the trades themselves land through snOnSwaps; this re-read refreshes the stats and price, so a pool that trades
    // every block, STRK / ETH / USDC, is re-read at most every SN_KICK_MS instead of every second: CPU, 2026-12-08)
    if (snIngestOn() && !snAlways(st) && now - (snKicked.get(id) ?? 0) < SN_KICK_MS) continue;
    capSet(snKicked, id, now, 1024);
    s.nextAt.set(id, 0);
  }
}
const SN_KICK_MS = 5_000;
const snKicked = new Map<string, number>();

// ── Starknet tape: trades straight from the chain-wide swap watch (2026-12-08 tape-lag fix) ──────────────────────
// Root cause of the 10-17 min lag: a Starknet tape row was written ONLY by the stream's terminal snapshot, i.e. the whole
// terminal compute (market read + Dexscreener + supply + launch + holders) refreshed through a single-flight cache and
// queued in rpc.ts's background lane (BG_MAX 6 slots shared by every followed stream). With the lane saturated the
// snapshot returned the last copy (terminal.ts slowRefresh / serveStaleOnError) and the tape stood still while the
// swap watch, which had the events in hand, only nudged the stream. Now the watch's events ARE the tape: each followed
// token's landed transactions (receipt: SUCCEEDED in an accepted block) are priced like the market read and stored
// within a step, on the tape's own RPC lane (tapeRpc.ts). A token missing from the store after SN_CATCHUP_GRACE_S
// gets a forced per-token catch-up; the lag per token is kept in memory for the health endpoint (snTapeLag).
const SN_CATCHUP_GRACE_S = 20;
const SN_CATCHUP_EVERY_S = 60;
const SN_CATCHUP_MAX_BLOCKS = 3_000;
const SN_INGEST_MAX_TXS = 150; // receipts per step, $STARKPAD and our launches first
const SN_BUSY_TXS = 40; // a token with more transactions than this in one step (a major) keeps its compute-fed tape
const SN_BLOCK_S = 1.7; // measured 2026-12-08 (100 blocks)
interface SnTapeState {
  seen: Map<string, { chainS: number; at: number }>; // token -> newest chain trade not yet known stored, when seen
  forcedAt: Map<string, number>;
  retry: Map<string, Map<string, number>>; // token -> tx -> block, a read that failed (next step tries again)
  blockTs: Map<number, number>;
  ingested: number; steps: number; catchUps: number; catchUpTrades: number; err: string; lastIngestAt: number; lastIngestMs: number;
}
const gt = globalThis as unknown as { __snTape?: SnTapeState };
const snTape = (): SnTapeState => (gt.__snTape ??= { seen: new Map(), forcedAt: new Map(), retry: new Map(), blockTs: new Map(), ingested: 0, steps: 0, catchUps: 0, catchUpTrades: 0, err: "", lastIngestAt: 0, lastIngestMs: 0 });

/** A Starknet stream whose trades the watch ingests: $STARKPAD, our launches, anything viewed or active. */
function snIngestable(st: StreamState, now: number): boolean {
  return st.kind === "term" && st.chain === "starknet" && (snAlways(st) || st.ours || isHot(st, now) || termHot(st, now) || termWarm(st, now) || now - (snActive.get(st.id) ?? 0) < 300_000);
}
const snRank = (st: StreamState) => (snAlways(st) ? 0 : st.ours ? 1 : 2);

/** The newest landed trade stored for a stream (unix s, 0 = none). */
function newestStoredS(id: string): number {
  return readTrades<{ time: number; pending?: boolean }>(id, { limit: 20 }).reduce((m, t) => (t.pending ? m : Math.max(m, t.time)), 0);
}

/** Landed trades into the stream, and out on the live bus (flash, big buys, the price after a main-pool trade). */
function snIngest(st: StreamState, trades: TerminalTrade[]): number {
  if (!trades.length) return 0;
  const n = record(st, trades);
  const now = Math.floor(Date.now() / 1000);
  for (const x of tradeEventsOf(trades, now)) publishTrade({ token: st.token, ...x });
  const snap = snapGet<TerminalData>(st.id)?.v;
  if (snOurs(st, snap?.ours)) for (const b of bigBuysOf(trades, now)) publishBigBuy({ token: st.token, symbol: snap?.info?.symbol || "", logo: snap?.info?.logo || "", ...b });
  const last = [...trades].sort((a, b) => a.time - b.time).at(-1) as (TerminalTrade & { priceAfterUsd?: number }) | undefined;
  const px = last?.priceAfterUsd;
  if (px && px > 0 && Number.isFinite(px) && snap?.stats && snap.stats.priceUsd > 0) {
    const k = px / snap.stats.priceUsd;
    publishPrice({ token: st.token, priceUsd: px, mcapUsd: (snap.stats.mcapUsd || snap.stats.fdvUsd) * k, change24h: snap.stats.change?.h24, lastTradeAt: last!.time });
  }
  snTape().ingested += n;
  return n;
}

/** Receipts and block timestamps for these transactions, on the tape's lane. */
async function snReceipts(txs: string[]): Promise<{ rcs: Map<string, LandedReceipt>; ts: Map<number, number> }> {
  const t = snTape();
  const got = await tapeRpcMany<LandedReceipt>(txs.map((h) => ({ method: "starknet_getTransactionReceipt", params: { transaction_hash: h } })));
  const rcs = new Map<string, LandedReceipt>();
  txs.forEach((h, i) => { const r = got[i]; if (r && Array.isArray(r.events)) rcs.set(h, r); });
  const blocks = [...new Set([...rcs.values()].map((r) => r.block_number).filter((b) => typeof b === "number" && !t.blockTs.has(b)))];
  const hdrs = await tapeRpcMany<{ timestamp: number }>(blocks.map((b) => ({ method: "starknet_getBlockWithTxHashes", params: { block_id: { block_number: b } } })));
  blocks.forEach((b, i) => { const x = hdrs[i]; if (x && x.timestamp > 0) capSet(t.blockTs, b, Number(x.timestamp), 4_096); });
  return { rcs, ts: t.blockTs };
}

/** A block's time when its header is not in hand: from the newest known one at SN_BLOCK_S a block (0 = none known). */
function estTs(block: number): number {
  const m = snTape().blockTs;
  const last = [...m.entries()].at(-1);
  return last && block > 0 ? Math.round(last[1] + (block - last[0]) * SN_BLOCK_S) : 0;
}

/** The pricing's own reads (a trade's sender, a block header) on the TAPE's lane, never the shared one: a step of the
 *  watch then never waits behind the indexer's queued background reads. Short like market.ts batch(): any read
 *  unanswered throws (the pricing keeps the trade and leaves its sender as read from the events). */
const tapeBatch = async <T,>(calls: { method: string; params: unknown }[]): Promise<T[]> => {
  if (!calls.length) return [];
  const out = await tapeRpcMany<T>(calls);
  const missing = out.filter((x) => x === undefined).length;
  if (missing) throw new Error(`${missing} of ${calls.length} reads unanswered`);
  return out as T[];
};

/** Prices and stores one token's transactions; returns the ones to read again (no receipt or block time yet). */
async function snIngestTxs(st: StreamState, txs: Map<string, number>, got: { rcs: Map<string, LandedReceipt>; ts: Map<number, number> }): Promise<Map<string, number>> {
  const t = snTape();
  const hashes = [...txs.keys()];
  const again = new Map<string, number>();
  for (const h of hashes) { const r = got.rcs.get(h); if (!r || !got.ts.has(r.block_number)) again.set(h, txs.get(h) ?? 0); }
  const trades = await landedTradesOf(st.token, hashes, hashes.map((h) => got.rcs.get(h)), got.ts, tapeBatch);
  if (trades === null) return new Map(); // no market context yet: the stream's compute reads it (kicked by snTraded)
  snIngest(st, trades as unknown as TerminalTrade[]);
  // the lag watch: the newest chain trade of the token, until the store shows it
  const newestChain = Math.max(0, ...trades.map((x) => x.time), ...[...again.values()].map((b) => got.ts.get(b) ?? estTs(b)));
  const seen = t.seen.get(st.token);
  if (newestChain > (seen?.chainS ?? 0)) capSet(t.seen, st.token, { chainS: newestChain, at: Date.now() }, 512);
  return again;
}

/** The watch's events: every followed token's transactions in these accepted blocks, ingested now. */
async function snOnSwaps(b: SwapBatch): Promise<void> {
  const t0 = Date.now();
  const t = snTape();
  t.steps++;
  const now = Date.now();
  const per = new Map<string, Map<string, number>>(); // stream id -> tx -> block
  for (const e of b.events) {
    const h = feltHex(e.transaction_hash ?? "");
    if (!h || !Array.isArray(e.data) || e.data.length < 3) continue;
    for (const a of [e.data[1], e.data[2]]) {
      const tok = feltHex(a);
      if (!tok) continue;
      const id = streamId("term", "starknet", tok);
      const st = getStream(id);
      if (!st || !snIngestable(st, now) || !marketKnown(tok)) continue;
      let m = per.get(id);
      if (!m) per.set(id, (m = new Map()));
      m.set(h, e.block_number ?? 0);
    }
  }
  // a failed read of an earlier step goes again first
  for (const [tok, m] of t.retry) {
    const id = streamId("term", "starknet", tok);
    if (!getStream(id)) { t.retry.delete(tok); continue; }
    const into = per.get(id) ?? new Map<string, number>();
    for (const [h, bn] of m) into.set(h, bn);
    per.set(id, into);
  }
  t.retry.clear();
  const order = [...per.entries()].map(([id, m]) => ({ st: getStream(id)!, m }))
    .filter((x) => snRank(x.st) < 2 || x.m.size <= SN_BUSY_TXS)
    .sort((a, b) => snRank(a.st) - snRank(b.st));
  let budget = SN_INGEST_MAX_TXS;
  const take: { st: StreamState; m: Map<string, number> }[] = [];
  for (const x of order) {
    if (budget <= 0) { t.retry.set(x.st.token, x.m); continue; }
    const m = new Map([...x.m.entries()].slice(-budget));
    budget -= m.size;
    take.push({ st: x.st, m });
  }
  if (!take.length) { snWatchdog(); return; }
  const got = await snReceipts([...new Set(take.flatMap((x) => [...x.m.keys()]))]);
  await Promise.all(take.map(async (x) => {
    try {
      const again = await snIngestTxs(x.st, x.m, got);
      if (again.size) t.retry.set(x.st.token, new Map([...again.entries()].slice(-200)));
    } catch (e) {
      t.err = errText(e);
      t.retry.set(x.st.token, x.m);
    }
  }));
  if (t.retry.size > 256) for (const k of [...t.retry.keys()].slice(0, t.retry.size - 256)) t.retry.delete(k);
  t.lastIngestAt = Date.now();
  t.lastIngestMs = Date.now() - t0;
  snWatchdog();
}

/** The watchdog: a token whose chain trade is still not in the store after the grace gets a forced catch-up. */
function snWatchdog(): void {
  const t = snTape();
  const now = Date.now();
  for (const [tok, x] of t.seen) {
    const id = streamId("term", "starknet", tok);
    const stored = newestStoredS(id);
    const lagS = tapeLagS(x.chainS, stored);
    if (!lagS) { t.seen.delete(tok); continue; }
    if (needsCatchUp({ lagS, seenAgoS: (now - x.at) / 1000, lastForcedAgoS: (now - (t.forcedAt.get(tok) ?? 0)) / 1000 }, SN_CATCHUP_GRACE_S, SN_CATCHUP_EVERY_S)) {
      void snForceCatchUp(tok, stored || x.chainS - 600, "lag");
    }
  }
}

/** A forced catch-up of one token: every core transaction since `sinceS` (a margin before), read on the tape's lane,
 *  the ones not stored yet priced and stored. At most once per SN_CATCHUP_EVERY_S per token. */
export async function snForceCatchUp(token: string, sinceS: number, why: string): Promise<number> {
  const tok = feltHex(token);
  const t = snTape();
  const id = streamId("term", "starknet", tok);
  const st = getStream(id);
  if (!tok || !st) return 0;
  const now = Date.now();
  if (now - (t.forcedAt.get(tok) ?? 0) < SN_CATCHUP_EVERY_S * 1000) return 0;
  capSet(t.forcedAt, tok, now, 1024);
  G().nextAt.set(id, 0); // the stream's own compute runs too
  if (!marketKnown(tok)) return 0;
  t.catchUps++;
  try {
    // (the watch's cursor only while the watch is stepping: 2026-12-09, a stuck watch's cursor was the "head", so
    // every forced catch-up read up to the block the watch had stopped at and found nothing, for hours)
    const ws = swapWatchStats();
    const head = ws.cursor && Date.now() - ws.lastAt < 30_000 ? ws.cursor : Number(await tapeRpc<number>("starknet_blockNumber", []));
    const back = Math.min(SN_CATCHUP_MAX_BLOCKS, Math.ceil((now / 1000 - sinceS + 120) / SN_BLOCK_S));
    const txs = await coreTxsIn(tok, Math.max(0, head - back), head, <T,>(m: string, p: unknown) => tapeRpc<T>(m, p, { timeoutMs: 10_000 }));
    const stored = new Set(readTrades<{ txHash?: string }>(id, { limit: 600 }).map((x) => feltHex(x.txHash ?? "")));
    const missing = new Map(txs.map((x) => [feltHex(x.h), x.block] as [string, number]).filter(([h]) => h && !stored.has(h)).slice(-SN_INGEST_MAX_TXS));
    let n = 0;
    if (missing.size) {
      const before = t.ingested;
      const again = await snIngestTxs(st, missing, await snReceipts([...missing.keys()]));
      if (again.size) t.retry.set(tok, again);
      n = t.ingested - before;
    }
    t.catchUpTrades += n;
    // the chain has nothing newer than the store: what the watch saw was no trade of ours (a routed-through swap, an
    // unpriceable pair), so the lag goes
    const seen = t.seen.get(tok);
    if (seen && newestStoredS(id) < seen.chainS && !t.retry.has(tok)) t.seen.delete(tok);
    if (n) console.warn(`[tape] starknet ${tok} caught up (${why}): ${n} trade(s) stored`);
    return n;
  } catch (e) {
    t.err = `catch-up: ${errText(e)}`;
    return 0;
  }
}

/** A hole in a viewed token's stored tape (lib/starknet/tapeHole.ts: two stored trades 6 h+ apart, e.g. $Launchy's
 *  Dec 8 -> Dec 15 while nobody followed it) read from the chain, forward, SN_HOLE_BLOCKS a step, one token at a time on
 *  the server, a step per token at most every SN_HOLE_EVERY_MS, on the tape's lane. Its trades are priced like the
 *  watch's (landedTradesOf) and STORED only: never published as a live price, flash or big buy (they are history).
 *  A hole read through is remembered in the store's meta and never read again. */
const SN_HOLE_BLOCKS = 20_000; // ~9.4 h of blocks: one or two event pages for a meme
const SN_HOLE_EVERY_MS = 45_000;
const snHole = (gt as unknown as { __snHole?: { busy: boolean; at: Map<string, number>; prog: Map<string, { lo: number; hi: number; key: string; fails: number }> } }).__snHole ??= { busy: false, at: new Map(), prog: new Map() };
async function snFillHole(st: StreamState): Promise<number> {
  if (snHole.busy || !isLeader() || !storeReady() || !marketKnown(st.token)) return 0;
  const now = Date.now();
  if (now - (snHole.at.get(st.id) ?? 0) < SN_HOLE_EVERY_MS) return 0;
  capSet(snHole.at, st.id, now, 1024);
  snHole.busy = true;
  try {
    const metaKey = `snhole:${st.id}`;
    const done = (() => { try { const v = JSON.parse(metaGet(metaKey) ?? "[]"); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })();
    const nowS = Math.floor(now / 1000);
    let p = snHole.prog.get(st.id);
    if (!p) {
      const rows = readTrades<HoleRow>(st.id, { since: nowS - HOLE_LOOKBACK_S, limit: 20_000 });
      const h = tapeHole(rows, { nowS, done });
      if (!h) return 0;
      // the hole's exact blocks: the receipts of the stored trades on either side of it
      const [a, b] = await tapeRpcMany<{ block_number?: number }>([h.fromTx, h.toTx].map((x) => ({ method: "starknet_getTransactionReceipt", params: { transaction_hash: x } })));
      if (!(Number(a?.block_number) > 0 && Number(b?.block_number) > Number(a?.block_number))) return 0;
      p = { lo: Number(a!.block_number), hi: Number(b!.block_number), key: h.key, fails: 0 };
      capSet(snHole.prog, st.id, p, 256);
    }
    const range = holeStep(p.lo, p.hi, SN_HOLE_BLOCKS);
    const finish = () => { metaPut(metaKey, JSON.stringify(holeDone(done, p!.key))); snHole.prog.delete(st.id); };
    if (!range) return finish(), 0;
    const txs = await coreTxsIn(st.token, range[0], range[1], <T,>(m: string, prm: unknown) => tapeRpc<T>(m, prm, { timeoutMs: 10_000 }));
    // (oldest first; what the store already holds is not read again)
    const stored = new Set(readTrades<{ txHash?: string }>(st.id, { since: Math.max(0, nowS - HOLE_LOOKBACK_S - 86_400), limit: 20_000 }).map((x) => feltHex(x.txHash ?? "")));
    const all = txs.map((x) => [feltHex(x.h), x.block] as [string, number]).filter(([h]) => h);
    const want = all.filter(([h]) => !stored.has(h));
    const take = want.slice(0, SN_INGEST_MAX_TXS);
    let n = 0;
    if (take.length) {
      const got = await snReceipts(take.map(([h]) => h));
      const ok = take.filter(([h]) => { const r = got.rcs.get(h); return !!r && got.ts.has(r.block_number); });
      if (ok.length < take.length && ++p.fails < 5) return 0; // a receipt or block unread: this range again next step
      const trades = await landedTradesOf(st.token, ok.map(([h]) => h), ok.map(([h]) => got.rcs.get(h)), got.ts, tapeBatch);
      if (trades === null) return 0;
      if (trades.length) n = record(st, trades as unknown as TerminalTrade[]);
    }
    p.fails = 0;
    // past the range when every new transaction in it was taken, else from the first one left over
    const left = want.slice(take.length);
    p.lo = left.length ? Math.max(range[0], left[0][1]) : holeNext(range, [], 0);
    if (p.lo > p.hi) finish();
    if (n) console.warn(`[tape] starknet ${st.token} hole ${p.key.slice(0, 24)}…: ${n} older trade(s) stored`);
    return n;
  } catch (e) {
    snTape().err = `hole: ${errText(e)}`;
    return 0;
  } finally {
    snHole.busy = false;
  }
}

/** The watch fell more than its window behind (a long outage): $STARKPAD and our launches catch up per token. */
function snOnGap(from: number, to: number): void {
  const sinceS = Date.now() / 1000 - (swapWatchStats().head - from) * SN_BLOCK_S - 60;
  const list = allStreams().filter((st) => st.kind === "term" && st.chain === "starknet" && (snAlways(st) || st.ours)).sort((a, b) => snRank(a) - snRank(b)).slice(0, 20);
  for (const st of list) void snForceCatchUp(st.token, sinceS, `gap ${from}-${to}`);
}

/** SN_TAPE_INGEST=off: the kill switch (and the probe's "before"): the watch only nudges streams, as before 2026-12-08. */
const snIngestOn = () => process.env.SN_TAPE_INGEST !== "off";
export const __snWatchHooks = { onTraded: snTraded, onSwaps: (b: SwapBatch) => (snIngestOn() ? snOnSwaps(b) : undefined), onGap: (a: number, b: number) => (snIngestOn() ? snOnGap(a, b) : undefined) };

/** The watchdog metric: every Starknet stream the watch is tracking, its tape lag in seconds (0 = the store has the
 *  newest trade the chain showed), plus the watch's own distance from the chain head. */
export function snTapeLag(): { watch: ReturnType<typeof swapWatchStats>; rpc: ReturnType<typeof tapeRpcStats>; ingested: number; steps: number; catchUps: number; catchUpTrades: number; lastIngestAt: number; lastIngestMs: number; err: string; maxLagS: number; tokens: { token: string; lagS: number; newestStoredS: number; newestChainS: number }[] } {
  const t = snTape();
  const tokens = new Map<string, { token: string; lagS: number; newestStoredS: number; newestChainS: number }>();
  const add = (tok: string, chainS: number) => {
    const stored = newestStoredS(streamId("term", "starknet", tok));
    tokens.set(tok, { token: tok, lagS: tapeLagS(chainS, stored), newestStoredS: stored, newestChainS: chainS });
  };
  for (const st of allStreams()) if (st.kind === "term" && st.chain === "starknet" && snAlways(st)) add(st.token, t.seen.get(st.token)?.chainS ?? 0);
  for (const [tok, x] of t.seen) add(tok, x.chainS);
  const list = [...tokens.values()].sort((a, b) => b.lagS - a.lagS);
  const { seen: _s, forcedAt: _f, retry: _r, blockTs: _b, ...rest } = t;
  void _s; void _f; void _r; void _b;
  return { watch: swapWatchStats(), rpc: tapeRpcStats(), ...rest, maxLagS: list[0]?.lagS ?? 0, tokens: list.slice(0, 50) };
}

/** The price stream's tokens (board cards, the trending bar): followed by the indexer, so their landed prices reach
 *  the bus. Each token at most once a minute; at most 100 per call. Creates no reads of its own beyond the stream's. */
const priceWatched = new Map<string, number>();
// RPC BUDGET (2026-12-13 live incident: after the board grew by ~190 listed tokens, every open Discover tab's price
// stream kept up to 100 token pages warm, each re-read every 30-60 s, which spent every provider's rate limit and made
// swap quotes time out). Now: at most SN_WATCH_PER_STREAM tokens per stream call (the first ones: the visible rows come
// first) and at most SN_WATCH_PER_MIN new or refreshed watches a minute across the whole server; the rest still get
// prices from the board's own read, just not their own background page refresh.
const SN_WATCH_PER_STREAM = 30;
const SN_WATCH_PER_MIN = 40;
const snWatchBudget = { at: 0, used: 0 };
export function snWatchPrices(tokens: readonly string[]): void {
  const now = Date.now();
  if (now - snWatchBudget.at >= 60_000) { snWatchBudget.at = now; snWatchBudget.used = 0; }
  for (const t of tokens.slice(0, SN_WATCH_PER_STREAM)) {
    const k = feltHex(t);
    if (!k || now - (priceWatched.get(k) ?? 0) < 60_000) continue;
    if (snWatchBudget.used >= SN_WATCH_PER_MIN) return;
    snWatchBudget.used++;
    capSet(priceWatched, k, now, 5_000);
    if (!storeReady()) return;
    ensureIndexer();
    const st = ensureStream("term", "starknet", k);
    snPriceView(st, now);
    if (!st.synced) G().nextAt.set(st.id, 0);
  }
}
/** A price-stream watch marks the stream viewed as "warm", never "hot" (viewed HOT_MS ago at most): followed for
 *  WARM_MS on the 60 s cadence, while a token whose pool trades is still re-read within SN_KICK_MS (snTraded). CPU
 *  2026-12-14: `viewed: now` made every board token in an open tab's price stream hot, so ~25 tokens nobody had open
 *  were each fully recomputed every 2 s (64 Starknet streams ran within 30 s; next-server held 50-90% of a core and
 *  quotes stalled on the event loop). A real page view (watch()) still sets viewed = now. */
export function snPriceView(st: StreamState, now: number): void {
  const warm = now - HOT_MS - 1;
  if (st.viewed >= warm) return;
  const persist = warm - st.viewed > 60_000; // (persisted at most once a minute, like ensureStream's own views)
  st.viewed = warm;
  if (persist) putStream(st);
}
/** Whether this stream is hot (viewed within HOT_MS): exported for tests. */
export const snIsHotForTests = (st: StreamState, now: number) => isHot(st, now);

/** A request saw this stream: create it if new, mark it viewed, and get it read promptly. */
export function watch(kind: StreamKind, chain: string, token: string, opts: { terminal?: boolean; ours?: boolean } = {}): StreamState | null {
  if (!storeReady()) return null;
  ensureIndexer();
  const st = ensureStream(kind, chain, token, { viewed: true, ours: opts.ours });
  const s = G();
  if (opts.terminal) capSet(s.termViewed, st.id, Date.now(), 5_000);
  // a new stream, or one nobody looked at for a while: its turn now
  if (!st.synced || (s.nextAt.get(st.id) ?? 0) > Date.now() + TERM_HOT_MS(chain)) s.nextAt.set(st.id, 0);
  return st;
}

/** The viewer's own trade just confirmed: read the chain's newest blocks now. */
export function kickFollow(chain: string): void {
  const f = G().follow.get(chain);
  if (f) f.kicked = true;
}

// ── scheduler ───────────────────────────────────────────────────────────────────────────────
function chainLoad(chain: string): number {
  let n = 0;
  for (const c of G().running.values()) if (c === chain) n++;
  return n;
}

function tick(): void {
  const s = G();
  const now = Date.now();
  if (now - s.lastSeed > SEED_EVERY_MS) {
    s.lastSeed = now;
    void seedOurs().catch((e) => console.error("[trades] seed:", errText(e)));
  }
  if (now - s.lastPrune > 3_600_000) {
    s.lastPrune = now;
    try { pruneStreams(PRUNE_IDLE_MS); } catch { /* next hour */ }
  }
  // 1) followers (one per EVM chain with something to follow)
  const followed = new Map<string, StreamState[]>();
  for (const st of allStreams()) {
    if (st.kind !== "evm" || !isFollowed(st, now) || !indexesChain(st.chain)) continue;
    const src = srcOf(st);
    // (a stream joins once its first block is known: resolveEvm finds it)
    if (src?.mode !== "logs" || !src.legs.length || !st.start) continue;
    const l = followed.get(st.chain) ?? [];
    l.push(st);
    followed.set(st.chain, l);
  }
  for (const [chain, list] of followed) {
    const f = followState(chain);
    const every = FOLLOW_MS[chain] ?? FOLLOW_DEFAULT_MS;
    const behind = f.head > 0n && f.cursor < f.head;
    if (f.running || (!f.kicked && !behind && now - f.lastAt < every)) continue;
    f.running = true;
    f.kicked = false;
    f.lastAt = now;
    void followChain(chain, list).catch((e) => { f.err = errText(e); G().stats.errors++; }).finally(() => { f.running = false; });
  }
  // 2) stream jobs, the most recently viewed first. A launch of ours that someone is LOOKING AT (its chart/tape is
  //    open) runs in its own fast lane: never queued behind the other streams' backfills (that queue held a bundle
  //    buy off the chart for 20+ s, 2026-10-26), at most FAST_JOBS at once.
  const due: StreamState[] = [];
  for (const st of allStreams()) {
    if (s.running.has(st.id)) continue;
    if ((s.nextAt.get(st.id) ?? 0) > now) continue;
    if (!indexesChain(st.chain)) continue; // TRADE_INDEXER_CHAINS / STARKNET_ONLY (lib/server/deployScope.ts); default every chain
    if (!wantsRun(st, now)) continue;
    due.push(st);
  }
  due.sort((a, b) => b.viewed - a.viewed);
  for (const st of due) {
    const fast = (isHot(st, now) && srcOf(st)?.mode === "arcv4") || snFast(st, now);
    if (fast) {
      if (fastLane.size >= FAST_JOBS) continue;
      if (st.chain === "starknet" && !snAlways(st) && fastOn("starknet") >= SN_FAST_MAX) continue;
      fastLane.add(st.id);
    } else {
      if (s.running.size - fastLane.size >= MAX_JOBS) continue;
      if (chainLoad(st.chain) - fastOn(st.chain) >= PER_CHAIN) continue;
    }
    s.running.set(st.id, st.chain);
    const t0 = Date.now();
    void snBackground(() => runStream(st)) // never ahead of a person's own reads (rpc.ts BG_MAX)
      .then((next) => s.nextAt.set(st.id, next))
      .catch((e) => {
        st.err = errText(e);
        putStream(st);
        G().stats.errors++;
        s.nextAt.set(st.id, Date.now() + Math.min(60_000, 5_000 + (Date.now() - t0)));
      })
      .finally(() => { s.running.delete(st.id); fastLane.delete(st.id); });
  }
}

const FAST_JOBS = 8;
/** Starknet streams in the fast lane at once besides $STARKPAD (each read is several RPC calls; with BG_MAX 6). */
const SN_FAST_MAX = 3;
const fastLane = new Set<string>();
const fastOn = (chain: string) => { let n = 0; for (const id of fastLane) if (G().running.get(id) === chain) n++; return n; };

/** Right after a viewer's own trade (the page's `fresh` read): that token's stream runs on the next tick. */
export function kickStream(chain: string, token: string): void {
  const id = streamId("evm", chain, evmKey(chain, token));
  const st = getStream(id);
  if (!st) return;
  st.viewed = Date.now();
  G().nextAt.set(id, 0);
}

const isHot = (st: StreamState, now: number) => now - st.viewed < HOT_MS;
/** Starknet tape fast lane (owner 2026-12-06: "it needs to be so fast to show the buys"; the tape ran 120-700 s behind):
 *  $STARKPAD always, and any Starknet token someone is looking at or whose pool traded in the last 5 min, run outside
 *  the shared queue (2 Starknet jobs at once across ~200 streams) on a short cadence. */
const SN_ALWAYS = new Set([BigInt("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779")]);
/** $STARKPAD, or a launch of the STARKPad pad (a followed launch, the terminal's own verdict, or a curve launch). */
const snOurs = (st: StreamState, termOurs?: boolean) => snAlways(st) || st.ours || !!termOurs || !!getStream(streamId("sncurve", "starknet", st.token))?.ours;
const snAlways = (st: StreamState) => { try { return st.chain === "starknet" && SN_ALWAYS.has(BigInt(st.token)); } catch { return false; } };
const snActive = new Map<string, number>(); // stream id -> when its pool last showed trades in the last 5 min
function snFast(st: StreamState, now: number): boolean {
  if (st.kind !== "term" || st.chain !== "starknet") return false;
  return snAlways(st) || isHot(st, now) || termHot(st, now) || now - (snActive.get(st.id) ?? 0) < 300_000;
}
const isFollowed = (st: StreamState, now: number) => st.ours || now - st.viewed < WARM_MS;
function termHot(st: StreamState, now: number): boolean {
  return now - (G().termViewed.get(st.id) ?? 0) < HOT_MS;
}
function termWarm(st: StreamState, now: number): boolean {
  return now - (G().termViewed.get(st.id) ?? 0) < WARM_MS;
}
function wantsRun(st: StreamState, now: number): boolean {
  if (st.kind === "evm") return isFollowed(st, now) || termWarm(st, now);
  return st.ours || now - st.viewed < WARM_MS || snAlways(st);
}

/** How long a resolved source is kept before it is resolved again. */
function staleOf(src: EvmSrc): number {
  return src.mode === "none" ? 120_000 : src.open ? 120_000 : src.mode === "snapshot" ? 300_000 : 30 * 60_000;
}
/** `src`, due to be resolved again in `ms`. */
const retryIn = (src: EvmSrc, ms: number): EvmSrc => ({ ...src, at: Date.now() - staleOf(src) + ms });

function srcOf(st: StreamState): EvmSrc | null {
  if (!st.legs) return null;
  try { return JSON.parse(st.legs) as EvmSrc; } catch { return null; }
}

// ── one stream's turn ─────────────────────────────────────────────────────────────────────────
/** Runs what is due for the stream; returns when it next wants a turn (ms epoch). */
async function runStream(st: StreamState): Promise<number> {
  const now = Date.now();
  switch (st.kind) {
    case "evm": return runEvm(st, now);
    case "term": return runTerm(st, now);
    case "pad": return runPad(st, now);
    case "sncurve": return runCurve(st, now);
  }
}

async function runEvm(st: StreamState, now: number): Promise<number> {
  // the terminal's snapshot (name, stats, holders; the DS pair a non-launch token's legs come from;
  // the trades of a token with no followable pool)
  const src0 = srcOf(st);
  const needSnap = termWarm(st, now) || (src0?.mode === "snapshot" && isFollowed(st, now));
  const snapDue = needSnap && now - (snapGet<unknown>(st.id)?.at ?? 0) > (termHot(st, now) || isHot(st, now) ? TERM_HOT_MS(st.chain) : 60_000);
  if (snapDue) await snapshot(st);
  // (re-)resolve the token's legs
  let src = srcOf(st);
  if (!src || now - src.at > staleOf(src)) {
    src = await resolveEvm(st, src);
    // not a launch of ours and no snapshot yet: its market comes from the terminal's read
    if (src.mode === "none" && !src.ours && !snapGet(st.id)) {
      await snapshot(st);
      src = await resolveEvm(st, src);
    }
    st.legs = JSON.stringify(src);
    st.err = "";
    putStream(st);
  }
  if (src.mode === "arcv4") {
    const got = await arcLauncherNewTrades(st.token, sweepCursor.get(st.id) ?? 0);
    const t = got?.trades;
    if (got) sweepCursor.set(st.id, got.cursor);
    if (t) {
      if (t.length) record(st, t.map((x) => padToRaw(x)), arcBundleSplitTxs(st.token));
      // a one-tx bundle swap stored earlier as ONE trade: keep only its per-wallet rows (once per tx)
      for (const h of arcBundleSplitTxs(st.token)) {
        const mk = `${st.id}:${h}`;
        if (splitCleaned.has(mk)) continue;
        const mine = t.filter((x) => x.txHash.toLowerCase() === h);
        if (!mine.length) continue; // (recorded in an earlier tick; it is cleaned when its rows arrive)
        for (const side of new Set(mine.map((x) => x.side))) {
          dropTxRowsExcept(st.id, h, side, mine.filter((x) => x.side === side).map((x) => `${h}:${side}:${splitAmt(x.tokenAmount, x.trader)}`));
        }
        capSet(splitCleaned, mk, true, 20_000);
      }
      // A single swap's row is NET of the pool fee since audit R5T-3 (it was the gross Swap amount): its key carries the
      // amount, so drop the older gross row of the same tx + side instead of showing the trade twice.
      const split = arcBundleSplitTxs(st.token);
      const one = new Map<string, Trade[]>();
      for (const x of t) {
        const h = x.txHash.toLowerCase();
        if (split.has(h)) continue;
        const k = `${h}|${x.side}`;
        one.set(k, [...(one.get(k) ?? []), x]);
      }
      for (const [k, rows] of one) {
        if (rows.length !== 1) continue;
        const [h, side] = k.split("|");
        dropTxRowsExcept(st.id, h, side, [`${h}:${side}:${rows[0].tokenAmount}`]);
      }
    }
    st.progress = null;
    st.synced = Date.now();
    putStream(st);
    return Date.now() + (isHot(st, now) ? 1_000 : 60_000); // looked at: every second (Arc blocks are ~0.5 s)
  }
  if (src.mode === "snapshot") {
    // (its trades are the snapshot's: recorded by snapshot())
    const snap = snapGet<TerminalData>(st.id);
    st.progress = null;
    if (snap) st.synced = snap.at;
    putStream(st);
    return Date.now() + (termHot(st, now) || isHot(st, now) ? TERM_HOT_MS(st.chain) : 60_000);
  }
  if (src.mode === "none") {
    st.synced = Date.now();
    st.progress = null;
    putStream(st);
    return Date.now() + (termHot(st, now) ? TERM_HOT_MS(st.chain) : 60_000);
  }
  // logs: the follower reads the head; this turn reads history. A launch's first turn also seeds
  // the store with what the pad's own (pre-index) read finds, so its page is not empty while an
  // exact backfill crawls a rate-limited RPC; the chain's exact rows replace those as they land
  // (same transaction and side), and the coverage says "Syncing" until the backfill is done.
  if (st.pending.length && src.ours && !src.seeded && !src.legs.some((l) => l.sweep)) {
    src.seeded = true;
    st.legs = JSON.stringify(src);
    putStream(st);
    const legacy = await timeBox(getTrades(st.chain, st.token), 90_000);
    if (legacy?.length) record(st, legacy.map((x) => padToRaw(x)));
  }
  if (st.pending.length && !st.truncated) {
    if (backfillBusy(st.chain, st.id)) return Date.now() + 1_000;
    await backfill(st, src);
    return st.pending.length ? Date.now() + 200 : Date.now() + nextSnapIn(st);
  }
  return Date.now() + nextSnapIn(st);
}
const nextSnapIn = (st: StreamState) => (termHot(st, Date.now()) ? TERM_HOT_MS(st.chain) : termWarm(st, Date.now()) ? 60_000 : 30_000);

const backfilling = new Map<string, string>(); // chain -> stream id
function backfillBusy(chain: string, id: string): boolean {
  const cur = backfilling.get(chain);
  return !!cur && cur !== id && G().running.has(cur);
}

// ── terminal snapshot (and the trades of terminals that have no followable logs) ───────────────
async function snapshot(st: StreamState): Promise<TerminalData | null> {
  const chain = st.chain;
  // (desk: the store keeps a hidden token's trades for the bundle desk; the terminal route refuses it to public pages)
  const d = await terminalFor(chain, st.token, { desk: true });
  const prev = snapGet<TerminalData>(st.id);
  const { trades, candles: _c, ...rest } = d;
  void _c;
  // A cold Starknet server's quick partial never replaces a full copy's stats, but its fills are real and go
  // into the tape (deduped by transaction): returning before record() froze the tape for hours (2026-12-06)
  // while refusing nodes kept every market read partial.
  const keepPrev = !!(d.partial && prev && !prev.v.partial);
  if (!keepPrev) snapPut(st.id, rest);
  // The compute's tape goes into the stream: a terminal's whole source (term), or for an EVM log
  // stream the indexer's recent page, which the chain's exact rows replace as the backfill reaches
  // them (same transaction and side).
  if (st.kind === "term") {
    // (a trade read in Starknet's pre-confirmed block is not stored: no row before its accepted, succeeded receipt)
    const landed = trades.filter((t) => !(t as { pending?: boolean }).pending);
    if (landed.length) (record(st, landed), keepPrev || (st.synced = Date.now()));
    // the landed price on the live price bus (lib/starknet/priceBus.ts): changed values only, one fan-out
    // (only a copy COMPUTED since the last publish: the cache serves the last good copy while a refresh is slow or
    // failing, and publishing that old price again every run undid the newer price a landed fill had just pushed)
    if (chain === "starknet" && !d.partial && d.stats && d.stats.priceUsd > 0 && snFreshCopy(st.id, d.at)) {
      publishPrice({ token: st.token, priceUsd: d.stats.priceUsd, mcapUsd: d.stats.mcapUsd || d.stats.fdvUsd, change24h: d.stats.change?.h24, lastTradeAt: landed.reduce((m, t) => Math.max(m, t.time), 0) || undefined });
    }
    // big buys (>= $500, legs merged per tx first) of $STARKPAD and STARKPad launches only: toasts on STARKPad pages
    if (chain === "starknet" && landed.length && snOurs(st, d.ours)) {
      for (const b of bigBuysOf(landed, Math.floor(Date.now() / 1000))) publishBigBuy({ token: st.token, symbol: d.info?.symbol || "", logo: d.info?.logo || "", ...b });
    }
    // every landed trade (merged per tx) flashes its token's card green / red, price change or not
    if (chain === "starknet" && landed.length) for (const x of tradeEventsOf(landed, Math.floor(Date.now() / 1000))) publishTrade({ token: st.token, ...x });
    tapeHealth(st, keepPrev ? prev!.v : d);
  } else if (st.kind === "evm" && trades.length && !srcOf(st)?.ours) {
    record(st, trades.map(termToRaw));
  }
  return keepPrev ? prev!.v : d;
}

/** Whether this copy was computed after the last one published for the stream (snapshot() runs every few seconds; the
 *  cache hands it the same copy until a refresh lands). */
const snPublishedAt = new Map<string, number>();
function snFreshCopy(id: string, at: number): boolean {
  if (!(at > (snPublishedAt.get(id) ?? 0))) return false;
  capSet(snPublishedAt, id, at, 2_048);
  return true;
}

/** The tape is behind when its newest stored trade is over 2 min old while the market says the pool traded in
 *  the last 5 min (the 2026-12-06 stall: the store held fresh fills but the page showed a 5 h old tape). One
 *  warning per stream per 5 min in the server log (the rule: lib/server/tapeHealth.ts). */
const tapeWarned = new Map<string, number>();
function tapeHealth(st: StreamState, d: TerminalData): void {
  // (a copy read from the chain over 5 min ago says nothing about "the last 5 min": 2026-12-09, frozen copies kept
  // every stream "behind" and forced a catch-up scan per token every minute, for hours)
  if (!(Date.now() - d.at < 300_000)) return;
  const newest = (readTrades<{ time: number; pending?: boolean }>(st.id, { limit: 20 }).findLast((t) => !t.pending)?.time) ?? 0;
  const lag = tapeLag(newest, d.stats);
  if (lag === null) return;
  const last = tapeWarned.get(st.id) ?? 0;
  if (Date.now() - last < 300_000) return;
  capSet(tapeWarned, st.id, Date.now(), 256);
  const m5 = (d.stats?.buys.m5 ?? 0) + (d.stats?.sells.m5 ?? 0);
  console.warn(`[tape] ${st.chain} ${st.token} behind: newest stored trade ${Number.isFinite(lag) ? Math.round(lag) + " s" : "none"} old while the pool made ${m5} trades in 5 min; forcing a catch-up`);
  if (st.chain === "starknet" && st.kind === "term" && snIngestOn()) void snForceCatchUp(st.token, newest || Date.now() / 1000 - 900, "behind");
}

/** Starknet rows stored with `pending: true` before 2026-12-07 (read in the pre-confirmed block, and kept as the first
 *  copy, so the accepted copy never replaced them): each transaction's receipt settles it. Accepted and succeeded:
 *  the flag goes; reverted: the rows go; never landed: the rows go only on the chain's word (lib/server/starknet/
 *  pendingVerdict.ts: every node asked, 2+ say TXN_HASH_NOT_FOUND, none down, 10 min old, seen twice 2+ min apart).
 *  At most 20 transactions every 30 s, on the LEADER only (2026-12-07 audit: the zero-downtime switch runs a second
 *  server on the live store; a deletion is decided once). */
/** 2026-12-09 (the frozen price): this job read and parsed every Starknet stream's WHOLE tape every 30 s to look for
 *  such rows (470 streams, 167 MB; ONE stream has any), then asked every node about the same newest 20 transactions:
 *  80 background reads a round, each holding a background slot while it waited on a slow node's own cap, for a
 *  verdict that could never come. Now the store finds the rows (pendingTxs: one indexed read), a stream with none is
 *  never asked again (no pending row is stored any more), a round asks about SETTLE_TXS transactions and the next
 *  round takes the next ones (settleRound), one round at a time, and the stream's run does not wait for it. */
export const SETTLE_EVERY_MS = 60_000;
export const SETTLE_TXS = 4;
const settleAt = new Map<string, number>();
const settleFrom = new Map<string, number>();
const settleNone = new Set<string>();
const settleBusy = new Set<string>();
const notFoundSince = new Map<string, number>();
async function settlePending(st: StreamState): Promise<void> {
  if (!isLeader()) return;
  if (settleNone.has(st.id) || settleBusy.has(st.id)) return;
  const now = Date.now();
  if (now - (settleAt.get(st.id) ?? 0) < SETTLE_EVERY_MS) return;
  capSet(settleAt, st.id, now, 1024);
  const all = pendingTxs(st.id);
  if (!all) return;
  if (!all.length) { if (settleNone.size > 8_192) settleNone.clear(); settleNone.add(st.id); return; }
  const { txs, next } = settleRound(all, settleFrom.get(st.id) ?? 0, SETTLE_TXS);
  capSet(settleFrom, st.id, next, 1024);
  settleBusy.add(st.id);
  try {
    await Promise.all(txs.map(async ({ tx: h, time }) => {
      const answers = await snRpcEachNode<{ finality_status?: string; execution_status?: string }>("starknet_getTransactionReceipt", { transaction_hash: h }).catch(() => null);
      if (!answers) return;
      const { verdict, strike } = pendingVerdict(answers.map((a) => (a.ok ? { ok: true as const, v: a.v ?? null } : "code" in a ? { ok: false as const, code: a.code } : { ok: false as const, down: true as const })), time, Date.now(), notFoundSince.get(h));
      if (strike) capSet(notFoundSince, h, Date.now(), 4096);
      else if (verdict !== "wait") notFoundSince.delete(h);
      if (verdict === "landed") settlePendingTx(st.id, h, true);
      else if (verdict === "reverted" || verdict === "dropped") settlePendingTx(st.id, h, false);
    }));
  } finally {
    settleBusy.delete(st.id);
  }
}

export const SN_OURS_EVERY_MS = 120_000;
async function runTerm(st: StreamState, now: number): Promise<number> {
  if (st.chain === "starknet") snRunMark(now);
  const d = await snapshot(st);
  if (st.chain === "starknet") void settlePending(st).catch(() => {}); // (behind: the run never waits on it)
  st.progress = null; // an indexer's recent page: kept from the first read on, never "complete"
  st.complete = false;
  if (d && !d.partial) st.synced = Date.now();
  st.err = "";
  putStream(st);
  const hot = isHot(st, now);
  // a viewed Starknet token's tape: any hole from a stretch nobody followed it is read in, a step at a time (behind)
  if (st.chain === "starknet" && st.kind === "term" && (hot || termHot(st, now)) && snIngestOn()) void snFillHole(st).catch(() => {});
  if (st.chain === "starknet" && d?.stats && (d.stats.buys.m5 ?? 0) + (d.stats.sells.m5 ?? 0) > 0) capSet(snActive, st.id, Date.now(), 512);
  // Starknet: $STARKPAD and viewed tokens every 2 s, a pool that traded in the last 5 min every 5 s
  const snNext = st.chain === "starknet" ? (snAlways(st) || hot || termHot(st, now) ? 2_000 : now - (snActive.get(st.id) ?? 0) < 300_000 ? 5_000 : 0) : 0;
  // our quiet Starknet launches (snSeedOurs): every ~2 min, staggered so 500 never fall due together
  const quietOurs = st.chain === "starknet" && st.ours && !snNext && !hot ? SN_OURS_EVERY_MS + Math.floor(Math.random() * 30_000) : 0;
  return Date.now() + (d?.partial ? 1_500 : snNext || quietOurs || (hot ? TERM_HOT_MS(st.chain) : 60_000));
}

/** Starknet terminal recomputes the indexer started in the last minute (tape-health `termRuns60s`): each is a full
 *  page compute, the indexer's main CPU cost. */
const snRuns: number[] = [];
function snRunMark(now: number): void {
  snRuns.push(now);
  while (snRuns.length && now - snRuns[0] > 60_000) snRuns.shift();
  if (snRuns.length > 5_000) snRuns.splice(0, snRuns.length - 5_000);
}
export function snTermRuns60s(now = Date.now()): number {
  while (snRuns.length && now - snRuns[0] > 60_000) snRuns.shift();
  return snRuns.length;
}

async function runPad(st: StreamState, now: number): Promise<number> {
  const t = await moveTrades(st.chain, st.token);
  record(st, t.map((x) => padToRaw(x)));
  // the Move reader reads the market's whole event history each time
  st.complete = true;
  st.progress = 1;
  st.synced = Date.now();
  st.err = "";
  putStream(st);
  return Date.now() + (isHot(st, now) ? 4_000 : 60_000);
}

async function runCurve(st: StreamState, now: number): Promise<number> {
  const { curveIndex, curveTrades } = await import("./starknet/curve");
  // 2026-12-09: a token that is not a curve launch (any token page asks for this stream; $STARKPAD's is always on) had
  // hi "0" for good, so EVERY run read the pad's Trade events from block 0: ~1,900 sequential getEvents pages of
  // 10,000 blocks (33 min on the background lane, measured), then again. Such a token is not scanned at all, a
  // launch never below its own Created block, and an empty read still moves `hi` up (curveScanPlan / curveNextHi).
  const entry = (await curveIndex()).find((x) => BigInt(x.token) === BigInt(st.token));
  const plan = curveScanPlan(st.hi, entry?.block);
  if (!plan) {
    st.complete = true;
    st.progress = 1;
    st.synced = Date.now();
    st.err = "";
    putStream(st);
    return Date.now() + (isHot(st, now) ? 10_000 : 60_000); // (a launch made seconds ago joins the index within 15 s)
  }
  const { from, first } = plan;
  if (first) st.start = String(from);
  const headBefore = swapWatchStats().head;
  const list = await curveTrades(st.token, Math.max(0, from - (first ? 0 : 2)));
  const perTx = new Map<string, number>();
  const rows: StoreRow[] = list.map((t) => {
    const i = perTx.get(t.tx) ?? 0;
    perTx.set(t.tx, i + 1);
    return { tx: t.tx, li: i, side: t.isBuy ? "buy" : "sell", t: t.time, b: t.block, amt: t.tokens, j: t };
  });
  appendRows(st, rows);
  void curveLiveTrades(st.token, list).catch(() => { /* a missed flash / toast, never a missed trade */ });
  const top = curveNextHi(from, list.map((t) => t.block), list.length < 5_000, headBefore);
  st.hi = String(top);
  // (one page of 5,000 events per read: a first read that came back full is not the whole history)
  if (first) st.complete = list.length < 5_000;
  else if (!st.complete && list.length < 5_000) st.complete = true;
  st.progress = st.complete ? 1 : null;
  st.synced = Date.now();
  st.err = "";
  putStream(st);
  return Date.now() + (isHot(st, now) ? 2_000 : 30_000);
}

/** A curve launch's recent landed trades: every one flashes its card (`trade`), and big buys (STRK in, valued at the
 *  STRK price; legs merged per tx first) ring as toasts. The STRK price is read only when the read holds a recent trade. */
async function curveLiveTrades(token: string, list: import("./starknet/curve").CurveTrade[]): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const all = list.filter((t) => nowSec - t.time <= BIG_BUY_MAX_AGE_S);
  if (!all.length) return;
  const recent = all.filter((t) => t.isBuy);
  const { quoteUsd } = await import("./starknet/prices");
  const { curveIndex } = await import("./starknet/curve");
  const { STRK } = await import("@/lib/starknet/constants");
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  const legsAll = all.map((t) => {
    const quote = Number(t.quote) / 1e18, tokens = Number(t.tokens) / 1e6;
    return { time: t.time, side: t.isBuy ? "buy" : "sell", tokenAmount: tokens, quoteAmount: quote, valueUsd: strkUsd > 0 ? quote * strkUsd : 0, priceUsd: 0, trader: t.user, txHash: t.tx };
  });
  for (const x of tradeEventsOf(legsAll, nowSec)) publishTrade({ token, ...x });
  if (!(strkUsd > 0) || !recent.length) return;
  const legs = recent.map((t) => {
    const quote = Number(t.quote) / 1e18, tokens = Number(t.tokens) / 1e6;
    return { time: t.time, side: "buy", tokenAmount: tokens, quoteAmount: quote, valueUsd: quote * strkUsd, priceUsd: tokens > 0 ? (quote * strkUsd) / tokens : 0, trader: t.user, txHash: t.tx };
  });
  const hits = bigBuysOf(legs, nowSec);
  if (!hits.length) return;
  const e = (await curveIndex()).find((x) => BigInt(x.token) === BigInt(token));
  for (const b of hits) publishBigBuy({ token, symbol: e?.symbol || "", logo: "", ...b });
}

// ── rows ────────────────────────────────────────────────────────────────────────────────────
function appendRows(st: StreamState, rows: StoreRow[]): number {
  if (!rows.length) return 0;
  const n = appendTrades(st.id, rows);
  G().stats.appended += n;
  if (n) G().answers.delete(st.id);
  return n;
}
/** `split`: one-tx bundle transactions recorded as one trade PER WALLET - their rows are keyed by wallet as well, so
 *  equal shares (the usual bundle) don't collapse into one row under `${tx}:${side}:${amount}`. */
function record(st: StreamState, trades: (RawTrade | TerminalTrade)[], split?: ReadonlySet<string>): number {
  // a tx with trades from 2+ wallets on one side is a split bundle even when `split` doesn't know it (yet): key it per
  // wallet, or equal-sized wallets of that tx share one key and all but the first are dropped
  const multi = multiWalletTxs(trades as { tx?: string; txHash?: string; side: string; trader?: string }[]);
  return appendRows(st, trades.map((t) => {
    const raw = t as RawTrade;
    const tx = "tx" in t ? raw.tx : (t as TerminalTrade).txHash;
    const h = String(tx).toLowerCase();
    const amt = split?.has(h) || multi.has(h) ? splitAmt(t.tokenAmount, t.trader) : String(t.tokenAmount);
    return { tx, li: "li" in t ? raw.li : -1, side: t.side, t: t.time, b: "block" in t ? raw.block : 0, amt, j: t };
  }));
}
const splitAmt = (tokenAmount: number, trader: string) => `${tokenAmount}:${String(trader).toLowerCase()}`;
const splitCleaned = new Map<string, boolean>();
const sweepCursor = new Map<string, number>(); // per arcv4 stream: how far into its sweep's trade list is recorded
const padToRaw = (x: Trade): RawTrade => ({ time: x.time, block: 0, li: -1, tx: x.txHash, side: x.side, tokenAmount: x.tokenAmount, quoteAmount: x.baseAmount, priceQuote: x.priceBase, trader: x.trader, venue: x.venue });
const termToRaw = (x: TerminalTrade): RawTrade => ({ time: x.time, block: 0, li: -1, tx: x.txHash, side: x.side, tokenAmount: x.tokenAmount, quoteAmount: x.quoteAmount, priceQuote: x.tokenAmount > 0 ? x.quoteAmount / x.tokenAmount : 0, trader: x.trader, venue: "pool" });

// ── EVM: which logs are this token's trades ──────────────────────────────────────────────────
const decCache = new Map<string, number>();
async function decimalsOf(c: ChainClients, token: string): Promise<number> {
  const k = `${c.cfg.key}:${token.toLowerCase()}`;
  const hit = decCache.get(k);
  if (hit !== undefined) return hit;
  const q = c.quotes.find((x) => x.address.toLowerCase() === token.toLowerCase());
  const d = q ? q.decimals : Number(await c.publicClient.readContract({ address: token as Address, abi: ERC20, functionName: "decimals" }));
  capSet(decCache, k, d, 2_000);
  return d;
}

async function resolveEvm(st: StreamState, prev: EvmSrc | null): Promise<EvmSrc> {
  const c = clientsFor(st.chain);
  const now = Date.now();
  // An ArcV4Launcher token (only when the launcher is configured in this build)
  if (st.chain === "arc-mainnet" && (await timeBox(isArcLauncherToken(st.token), 15_000))) return { mode: "arcv4", legs: [], at: now, ours: true };
  // A multi-chain token's registered home pool (lib/multichain/oraclePools.ts HOME_POOLS: a v4 pool by id)
  const hp = homePoolOf(c.cfg.chainId, st.token);
  if (hp) {
    const src: EvmSrc = { mode: "logs", legs: [{ kind: "v4", addr: hp.manager.toLowerCase(), id: hp.poolId.toLowerCase(), t0: hp.tokenIs0, tdec: 18, qdec: hp.quoteDecimals }], at: now, ours: false };
    if (!st.start) st.start = String(hp.fromBlock);
    addLegRanges(st, prev, src, c);
    return src;
  }
  const look = await getTokenLookup(st.chain, st.token);
  if (look.state === "unread") {
    // the chain did not answer: keep what we had and ask again soon
    if (prev) return retryIn(prev, 30_000);
    return retryIn({ mode: "none", legs: [], at: now, ours: false, why: "launch read failed" }, 15_000);
  }
  if (look.state === "ok") {
    const legs = await legsOfLaunch(c, look.token);
    if (!st.ours) { st.ours = true; }
    if (!st.start) st.start = String(await startOf(c, st, look.token));
    const src: EvmSrc = { mode: "logs", legs, at: now, ours: true, open: look.token.mode === "CURVE" && !look.token.graduated, ...(prev?.seeded ? { seeded: true } : {}) };
    addLegRanges(st, prev, src, c);
    return src;
  }
  // Not a launch of ours: the market Dexscreener names (from the terminal's snapshot).
  const snap = snapGet<TerminalData>(st.id)?.v;
  const pair = snap?.pair;
  if (!snap || !pair?.address) return { mode: "none", legs: [], at: now, ours: false, why: snap ? "no pool listed" : "no snapshot yet" };
  const tdec = snap.info?.decimals ?? (await decimalsOf(c, st.token));
  const qdec = await decimalsOf(c, pair.quoteAddress);
  let leg: Leg | null = null;
  if (/^0x[0-9a-fA-F]{40}$/.test(pair.address)) {
    const t0 = getAddress((await c.publicClient.readContract({ address: pair.address as Address, abi: ERC20, functionName: "token0" })) as string) === getAddress(st.token);
    leg = { kind: "pool", addr: pair.address.toLowerCase(), t0, tdec, qdec };
  } else if (/^0x[0-9a-fA-F]{64}$/.test(pair.address)) {
    leg = await v4Leg(c, pair.address.toLowerCase(), st.token, pair.quoteAddress, tdec, qdec, snap.stats?.priceNative ?? 0);
  }
  // (a v4 pool with no swap in the newest windows: its manager is looked for again in 5 minutes)
  if (!leg) return { mode: "snapshot", legs: [], at: now, ours: false, why: "no followable pool" };
  const src: EvmSrc = { mode: "logs", legs: [leg], at: now, ours: false };
  // where its history starts: the pool's creation (Dexscreener's pairCreatedAt). Unknown: the last
  // 30 days, and the coverage says "newest trades" (never the whole history).
  if (!st.start) {
    const known = pair.createdAt > 0;
    const b = await blockAtTime(c, known ? pair.createdAt - 120 : Math.floor(Date.now() / 1000) - 30 * 86_400);
    st.start = String(b);
    if (!known) st.truncated = true;
  }
  addLegRanges(st, prev, src, c);
  return src;
}

async function legsOfLaunch(c: ChainClients, t: TokenSummary): Promise<Leg[]> {
  const legs: Leg[] = [];
  const ZERO = /^0x0{40}$/i;
  if (t.mode === "CURVE") {
    for (const pad of [c.addr.launchpad, ...c.addr.legacyLaunchpads]) {
      if (/^0x[0-9a-fA-F]{40}$/.test(pad) && !ZERO.test(pad)) legs.push({ kind: "curve", addr: pad.toLowerCase(), t0: false, tdec: 18, qdec: c.baseDecimals });
    }
  }
  const onCurve = t.mode === "CURVE" && !t.graduated;
  // a v4-venue launch (lib/server/padV4Venue.ts): getLaunch's `pool` is the venue's hook; its swaps are the PoolManager's
  // under the launch's pool id (the v4 leg external v4 pools already use)
  const v4 = !onCurve && t.pool ? await v4VenueOf(c).catch(() => null) : null;
  if (v4 && isV4Hook(v4, t.pool)) {
    const px = await v4Price(c, v4, getAddress(t.address));
    const q = c.quotes.find((x) => x.address.toLowerCase() === (t.quote || "").toLowerCase());
    legs.push({ kind: "v4", addr: v4.pm.toLowerCase(), id: px.poolId.toLowerCase(), t0: px.isT0, tdec: 18, qdec: q ? q.decimals : c.baseDecimals });
  } else if (!onCurve && t.pool && /^0x[0-9a-fA-F]{40}$/.test(t.pool) && !ZERO.test(t.pool)) {
    const t0 = getAddress((await c.publicClient.readContract({ address: t.pool as Address, abi: ERC20, functionName: "token0" })) as string) === getAddress(t.address);
    const q = c.quotes.find((x) => x.address.toLowerCase() === (t.quote || "").toLowerCase());
    legs.push({ kind: "pool", addr: t.pool.toLowerCase(), t0, tdec: 18, qdec: q ? q.decimals : c.baseDecimals, ...(holderScanChain(c.cfg.key) && !t.gradV2 ? { sweep: true } : {}) });
  }
  return legs;
}

/** A new leg (first resolve, or a curve that graduated into a pool) needs its history read. */
function addLegRanges(st: StreamState, prev: EvmSrc | null, src: EvmSrc, c: ChainClients): void {
  const had = new Set((prev?.mode === "logs" ? prev.legs : []).map((l) => `${l.kind}:${l.addr}:${l.id ?? ""}`));
  const fresh = src.legs.filter((l) => !had.has(`${l.kind}:${l.addr}:${l.id ?? ""}`));
  if (!fresh.length) return;
  // (the range is read for all of the stream's legs; rows dedupe by tx:logIndex)
  const f = followState(st.chain);
  const top = st.hi ? BigInt(st.hi) : f.cursor > 0n ? f.cursor : -1n;
  if (top < 0n) return; // the follower has not started on this chain: joinFollow adds it
  const from = st.start ? BigInt(st.start) : c.fromBlock;
  if (prev?.mode === "logs" && st.hi) {
    st.pending.unshift([String(from), String(top)]);
    st.complete = false;
  }
}

/** A Uniswap v4 / Pancake Infinity pool: its manager (whatever emits Swaps under that id) and orientation. */
async function v4Leg(c: ChainClients, id: string, token: string, quote: string, tdec: number, qdec: number, priceNative: number): Promise<Leg | null> {
  const { src, head } = await followSource(c);
  const cl = src.client;
  const span = src.span;
  // the newest few windows: a quiet pool may have no swap there (resolved again later)
  for (let i = 0n; i < 6n; i++) {
    const to = head - i * span;
    const from = to > span ? to - span + 1n : 0n;
    const logs = (await src.run(() => cl.request({ method: "eth_getLogs", params: [{ topics: [V4_TOPICS, id], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }] } as never))) as RawLog[];
    const l = logs.find((x) => x.topics[1]?.toLowerCase() === id);
    if (!l) continue;
    // orientation: v4 sorts currencies by address (native = 0x0); the swap's price must match the
    // market's quote-per-token, which settles it when the quote is wrapped native
    let t0 = BigInt(token) < BigInt(quote);
    if (priceNative > 0) {
      const ev = decodeEventLog({ abi: [l.topics[0] === SEL.v4 ? EV_V4 : EV_V4P], data: l.data, topics: l.topics as [`0x${string}`, ...`0x${string}`[]] });
      const a = ev.args as unknown as { sqrtPriceX96: bigint };
      const pA = sqrtPrice(a.sqrtPriceX96, true, tdec, qdec);
      const pB = sqrtPrice(a.sqrtPriceX96, false, tdec, qdec);
      const dist = (p: number) => (p > 0 ? Math.abs(Math.log(p / priceNative)) : Infinity);
      t0 = dist(pA) <= dist(pB);
    }
    return { kind: "v4", addr: l.address.toLowerCase(), id, t0, tdec, qdec };
  }
  return null;
}

/** First block at or after unix time `ts` (headers only: any node serves them). */
async function blockAtTime(c: ChainClients, ts: number): Promise<bigint> {
  const pub = c.publicClient;
  let hi = await pub.getBlockNumber();
  let lo = c.fromBlock;
  const tsOf = async (b: bigint) => Number((await pub.getBlock({ blockNumber: b })).timestamp);
  if ((await tsOf(lo)) >= ts) return lo;
  for (let i = 0; i < 48 && lo < hi; i++) {
    const mid = (lo + hi) / 2n;
    if ((await tsOf(mid)) < ts) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

// ── EVM: reading and decoding windows ─────────────────────────────────────────────────────────
interface LogSrc { name: string; client: PublicClient; span: bigint; depth: bigint; run: <T>(fn: () => Promise<T>) => Promise<T>; downUntil: number }
const srcCache = new Map<string, LogSrc[]>();
function logSources(c: ChainClients): LogSrc[] {
  const hit = srcCache.get(c.cfg.key);
  if (hit) return hit;
  const env = (k: string) => process.env[`${k}_${c.cfg.key.toUpperCase().replace(/-/g, "_")}`]?.trim();
  const extra: LogSrcCfg[] = [env("FOLLOW_RPC"), env("BACKFILL_RPC")].filter((u): u is string => !!u && /^https?:\/\//.test(u)).map((url) => ({ url, span: c.logStep > 0n ? c.logStep : 2_000n, depth: 0n }));
  const cfgs = [...extra, ...(LOG_SOURCES[c.cfg.key] ?? DEFAULT_SOURCES)];
  const list = cfgs.map((x, i): LogSrc => {
    const client = x.url
      ? (createPublicClient({ chain: c.viemChain, transport: http(x.url, { fetchOptions: { cache: "no-store" }, retryCount: 1, timeout: 10_000 }) }) as PublicClient)
      : x.client === "public" ? c.publicClient : c.logClient;
    const name = `${c.cfg.key}#${i}`;
    const run = x.gated ? logGate(c.cfg) : x.gapMs ? sharedLimiter(`trades:${name}`, 1, x.gapMs) : <T,>(fn: () => Promise<T>) => fn();
    return { name, client, span: x.span > 0n ? x.span : c.logStep > 0n ? c.logStep : 2_000n, depth: x.depth, run, downUntil: 0 };
  });
  srcCache.set(c.cfg.key, list);
  return list;
}
const heads = new Map<string, { at: number; n: bigint }>();
async function headOf(src: LogSrc): Promise<bigint> {
  const hit = heads.get(src.name);
  if (hit && Date.now() - hit.at < 1_500) return hit.n;
  const n = await src.run(() => src.client.getBlockNumber());
  heads.set(src.name, { at: Date.now(), n });
  return n;
}
/** The follower's source: the first one that answers. */
async function followSource(c: ChainClients): Promise<{ src: LogSrc; head: bigint }> {
  let last: unknown = null;
  for (const src of logSources(c)) {
    if (Date.now() < src.downUntil) continue;
    try {
      return { src, head: await headOf(src) };
    } catch (e) {
      last = e;
      src.downUntil = Date.now() + 30_000;
    }
  }
  throw last ?? new Error("no log source answered");
}

/** One backfill window ending at `to`, on the first source whose history covers it; returns the
 *  logs and the window's first block. A refused window is retried (backoff, then the next source),
 *  never skipped. */
async function readBackfillWindow(c: ChainClients, want: Want, floor: bigint, to: bigint): Promise<{ logs: RawLog[]; from: bigint }> {
  let last: unknown = null;
  for (const src of logSources(c)) {
    if (Date.now() < src.downUntil) continue;
    if (src.depth > 0n) {
      const head = await headOf(src).catch(() => 0n);
      // (a node that keeps only recent blocks: not past its depth, and never its own last few)
      if (head === 0n || to > head - 5n || head - to > src.depth) continue;
    }
    const lo = to - src.span + 1n > floor ? to - src.span + 1n : floor;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return { logs: await src.run(() => getLogsRaw(src.client, want, lo, to)), from: lo };
      } catch (e) {
        last = e;
        if (!isRateLimitError(e) || attempt >= 3) break;
        await sleep(rateLimitBackoffMs(attempt));
      }
    }
    src.downUntil = Date.now() + 30_000;
  }
  throw last ?? new Error("no log source covers this window");
}

interface Want { addrs: string[]; v4: { pm: string; ids: string[] }[] }
function wantOf(legs: Leg[]): Want {
  const addrs = new Set<string>();
  const v4 = new Map<string, Set<string>>();
  for (const l of legs) {
    if (l.kind === "v4") {
      const s = v4.get(l.addr) ?? new Set<string>();
      s.add(l.id!);
      v4.set(l.addr, s);
    } else addrs.add(l.addr);
  }
  return { addrs: [...addrs], v4: [...v4].map(([pm, ids]) => ({ pm, ids: [...ids] })) };
}

/** (pagedLogs: Ink's explorer stops at 1,000 logs per call. The exact rows of the transaction it cut there replaced the
 *  whole seeded one, and the trades after the cut were gone from the list: 20 of 5,040, 2026-12-22.) */
async function getLogsRaw(cl: PublicClient, want: Want, from: bigint, to: bigint): Promise<RawLog[]> {
  const hex = (n: bigint) => `0x${n.toString(16)}`;
  const out: RawLog[] = [];
  for (let i = 0; i < want.addrs.length; i += 200) {
    const address = want.addrs.slice(i, i + 200);
    out.push(...(await pagedLogs((lo) => cl.request({ method: "eth_getLogs", params: [{ address, topics: [POOL_TOPICS], fromBlock: hex(lo), toBlock: hex(to) }] } as never) as Promise<RawLog[]>, from, to)));
  }
  for (const v of want.v4) {
    for (let i = 0; i < v.ids.length; i += 50) {
      out.push(...(await pagedLogs((lo) => cl.request({ method: "eth_getLogs", params: [{ address: v.pm, topics: [V4_TOPICS, v.ids.slice(i, i + 50)], fromBlock: hex(lo), toBlock: hex(to) }] } as never) as Promise<RawLog[]>, from, to)));
    }
  }
  return out;
}

type Route = RouteOf<StreamState>;
type Decoded = DecodedOf<StreamState>;
function routesOf(streams: StreamState[]): Map<string, Route[]> {
  const m = new Map<string, Route[]>();
  for (const st of streams) {
    const src = srcOf(st);
    if (src?.mode !== "logs") continue;
    for (const leg of src.legs) {
      const k = routeKey(leg.addr, leg.kind === "v4" ? leg.id! : leg.kind === "curve" ? st.token : "");
      const l = m.get(k) ?? [];
      l.push({ st, leg });
      m.set(k, l);
    }
  }
  return m;
}


/** Decoding and storing run in slices with a yield between them: a 90k-block window can carry
 *  thousands of swaps, and decoding them in one go held the event loop (and every request) for
 *  seconds (measured: a 4.7 s stall on the live poll). */
const SLICE = 300;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
async function decodeLogs(logs: RawLog[], routes: Map<string, Route[]>): Promise<Decoded[]> {
  if (logs.length <= SLICE) return decodeLogsSync(logs, routes);
  const out: Decoded[] = [];
  for (let i = 0; i < logs.length; i += SLICE) {
    out.push(...decodeLogsSync(logs.slice(i, i + SLICE), routes));
    await yieldLoop();
  }
  return out;
}

const padBuyTo = new Map<string, Map<number, string>>(); // chain:tx -> buy's logIndex -> the wallet that received it
/** Times (exact headers for the newest blocks, interpolated between anchors for a big window) and
 *  the sender of trades whose event names a router, within a budget. */
async function enrich(c: ChainClients, ds: Decoded[], logs: RawLog[], to: bigint, fromBudget: number): Promise<void> {
  const s = G();
  const need = ds.filter((d) => !d.raw.time);
  if (need.length) {
    // logs that carry their block's timestamp (newer nodes) need no header read
    const inLog = new Map<number, number>();
    for (const l of logs) if (l.blockTimestamp) inLog.set(Number(BigInt(l.blockNumber)), Number(BigInt(l.blockTimestamp)));
    const missing = need.filter((d) => !inLog.has(d.raw.block)).map((d) => BigInt(d.raw.block));
    const clock = missing.length ? await blockClock(c.publicClient, missing, to, c.cfg.key) : null;
    for (const d of need) d.raw.time = inLog.get(d.raw.block) ?? clock!(BigInt(d.raw.block));
  }
  const oursNeed = padContractSet(c.cfg);
  const txs = [...new Set(ds.filter((d) => d.needFrom && (d.raw.venue !== "curve" || oursNeed.has(d.raw.trader.toLowerCase()))).map((d) => d.raw.tx))];
  const unknown = txs.filter((h) => !s.txFrom.has(`${c.cfg.key}:${h}`));
  if (unknown.length && unknown.length <= fromBudget) {
    await mapLimited(unknown, 4, async (h) => {
      try {
        const tx = await c.publicClient.getTransaction({ hash: h as `0x${string}` });
        capSet(s.txFrom, `${c.cfg.key}:${h}`, getAddress(tx.from), 20_000);
      } catch { /* the event's own address stays */ }
    });
  }
  const ours = padContractSet(c.cfg);
  // A buy the pad recorded under one of its contracts belongs to the wallet the tokens went to (a bundle buys for
  // several wallets under one signer). One receipt per such transaction; kept, a receipt never changes.
  const curveBuysPerTx = new Map<string, number>();
  for (const d of ds) if (d.raw.venue === "curve" && d.raw.side === "buy") curveBuysPerTx.set(d.raw.tx, (curveBuysPerTx.get(d.raw.tx) ?? 0) + 1);
  // (a transaction with several curve buys is a launch buying for other wallets: read too)
  const viaBuys = ds.filter((d) => d.raw.venue === "curve" && d.raw.side === "buy" && (ours.has(d.raw.trader.toLowerCase()) || (curveBuysPerTx.get(d.raw.tx) ?? 0) > 1));
  const needRcpt = [...new Set(viaBuys.map((d) => d.raw.tx))].filter((h) => !padBuyTo.has(`${c.cfg.key}:${h}`));
  if (needRcpt.length && needRcpt.length <= fromBudget) {
    await mapLimited(needRcpt, 4, async (h) => {
      try {
        const r = await c.publicClient.getTransactionReceipt({ hash: h as `0x${string}` });
        const mine = viaBuys.filter((d) => d.raw.tx === h);
        const byToken = new Map<number, string>();
        const rl = r.logs.map((l) => ({ address: l.address, topics: l.topics as readonly string[], logIndex: Number(l.logIndex) }));
        // the token of each buy is the pad event's own first topic, read from the same receipt
        const tokenAt = (li: number) => { const t = rl.find((l) => l.logIndex === li)?.topics[1]; return t && t.length === 66 ? "0x" + t.slice(26).toLowerCase() : ""; };
        for (const tok of new Set(mine.map((d) => tokenAt(d.raw.li)).filter(Boolean))) {
          const got = buyRecipients(rl, tok, mine.filter((d) => tokenAt(d.raw.li) === tok).map((d) => ({ logIndex: d.raw.li, trader: d.raw.trader })), ours);
          for (const [li, to] of got) byToken.set(li, getAddress(to));
        }
        if (padBuyTo.size > 5_000) padBuyTo.clear();
        padBuyTo.set(`${c.cfg.key}:${h}`, byToken);
        if (!s.txFrom.has(`${c.cfg.key}:${h}`)) capSet(s.txFrom, `${c.cfg.key}:${h}`, getAddress(r.from), 20_000);
      } catch { /* the signer stands, or "-" */ }
    });
  }
  for (const d of ds) {
    if (!d.needFrom) continue;
    const f = s.txFrom.get(`${c.cfg.key}:${d.raw.tx}`);
    if (d.raw.venue === "curve" && d.raw.side === "buy") { d.raw.trader = shownBuyer(d.raw.trader, padBuyTo.get(`${c.cfg.key}:${d.raw.tx}`)?.get(d.raw.li), f, ours); continue; }
    // a curve row keeps the pad's own trader unless that is one of the pad's contracts; then the signer, never the contract
    if (d.raw.venue === "curve") d.raw.trader = shownTrader(d.raw.trader, f, ours);
    else if (f) d.raw.trader = f;
  }
}

// ONE-TRANSACTION BUNDLES OF OTHER LAUNCHPADS' TOKENS (ArcBundleSwapRouter): the aggregator's pool swaps name the router (or
// the submitting wallet) as the trader. The router logs every wallet's share, so the bundle's swaps in a transaction become
// one trade PER WALLET (its share of the tokens and of the quote), keyed apart from the pool logs (li 900000+).
const SWAP_SHARE = parseAbiItem("event BundleShare(address indexed token, address indexed wallet, bool indexed sell, uint256 amountIn, uint256 amountOut)");
let swapRouterAt = { at: 0, addr: null as Address | null };
async function bundleSwapRouter(): Promise<Address | null> {
  if (Date.now() - swapRouterAt.at < 60_000) return swapRouterAt.addr;
  try {
    const { getArcContracts } = await import("./arcContracts");
    const r = await getArcContracts();
    swapRouterAt = { at: Date.now(), addr: r.bundleSwap ? getAddress(r.bundleSwap) : swapRouterAt.addr };
  } catch { swapRouterAt.at = Date.now() - 50_000; }
  return swapRouterAt.addr;
}
async function splitBundleSwaps(c: ChainClients, ds: Decoded[]): Promise<Decoded[]> {
  if (c.cfg.key !== "arc-mainnet" || !ds.length) return ds;
  const router = await bundleSwapRouter();
  if (!router) return ds;
  const blocks = ds.map((d) => d.raw.block).filter((b) => b > 0);
  if (!blocks.length) return ds;
  let logs: { transactionHash: string | null; logIndex: number | null; args: { token?: string; wallet?: string; sell?: boolean; amountIn?: bigint; amountOut?: bigint } }[];
  try {
    logs = await c.logClient.getLogs({ address: router, event: SWAP_SHARE, fromBlock: BigInt(Math.min(...blocks)), toBlock: BigInt(Math.max(...blocks)) });
  } catch { return ds; }
  if (!logs.length) return ds;
  const byTx = new Map<string, { token: string; wallet: string; tokens: bigint }[]>();
  for (const l of [...logs].sort((a, b) => (a.logIndex ?? 0) - (b.logIndex ?? 0))) {
    const h = String(l.transactionHash).toLowerCase();
    const list = byTx.get(h) ?? [];
    list.push({ token: String(l.args.token).toLowerCase(), wallet: getAddress(String(l.args.wallet)), tokens: l.args.sell ? l.args.amountIn! : l.args.amountOut! });
    byTx.set(h, list);
  }
  const out: Decoded[] = [];
  const groups = new Map<string, Decoded[]>();
  for (const d of ds) {
    const h = d.raw.tx.toLowerCase();
    const shares = byTx.get(h)?.filter((x) => x.token === d.st.token.toLowerCase());
    if (!shares?.length) { out.push(d); continue; }
    const k = `${h}:${d.st.id}`;
    const g = groups.get(k) ?? [];
    g.push(d);
    groups.set(k, g);
  }
  for (const [k, g] of groups) {
    const h = k.split(":")[0];
    const shares = byTx.get(h)!.filter((x) => x.token === g[0].st.token.toLowerCase());
    const total = shares.reduce((a, x) => a + x.tokens, 0n);
    if (total <= 0n) { out.push(...g); continue; }
    const tok = g.reduce((a, d) => a + d.raw.tokenAmount, 0);
    const quote = g.reduce((a, d) => a + d.raw.quoteAmount, 0);
    const base = g[0].raw;
    shares.forEach((x, i) => {
      const w = Number((x.tokens * 1_000_000n) / total) / 1_000_000;
      out.push({ st: g[0].st, needFrom: false, raw: { ...base, li: 900_000 + i, tokenAmount: tok * w, quoteAmount: quote * w, priceQuote: tok > 0 ? quote / tok : base.priceQuote, trader: x.wallet } });
    });
  }
  return out;
}

async function storeDecoded(ds: Decoded[]): Promise<number> {
  const by = new Map<StreamState, RawTrade[]>();
  for (const d of ds) {
    const l = by.get(d.st) ?? [];
    l.push(d.raw);
    by.set(d.st, l);
  }
  let n = 0;
  for (const [st, list] of by) {
    for (let i = 0; i < list.length; i += SLICE) {
      n += record(st, list.slice(i, i + SLICE));
      if (list.length > SLICE) await yieldLoop();
    }
  }
  return n;
}

// ── EVM: the follower ─────────────────────────────────────────────────────────────────────────
function followState(chain: string): Follow {
  const s = G();
  let f = s.follow.get(chain);
  if (!f) {
    const saved = metaGet(`follow:${chain}`);
    f = { cursor: saved ? BigInt(saved) : 0n, running: false, lastAt: 0, kicked: false, err: "", lagMs: 0, lastTo: 0n, head: 0n };
    s.follow.set(chain, f);
  }
  return f;
}

async function followChain(chain: string, streams: StreamState[]): Promise<void> {
  const c = clientsFor(chain);
  const f = followState(chain);
  const { src, head } = await followSource(c);
  f.head = head;
  if (f.cursor === 0n || head - f.cursor > 2_000_000n) f.cursor = head > 1n ? head - 1n : 0n; // first run (or a dead cursor): from now; history is the backfill's
  // streams joining now: their history up to the cursor is the backfill's
  let joined = false;
  for (const st of streams) {
    if (!st.hi) {
      const from = BigInt(st.start);
      st.pending = from <= f.cursor ? [[String(from), String(f.cursor)]] : [];
      st.hi = String(f.cursor);
      st.complete = st.pending.length === 0;
      st.progress = st.complete ? 1 : 0;
      putStream(st);
      joined = true;
    } else if (BigInt(st.hi) < f.cursor) {
      // followed again after a pause: the gap is history to read
      st.pending.unshift([String(BigInt(st.hi) + 1n), String(f.cursor)]);
      st.complete = false;
      st.hi = String(f.cursor);
      putStream(st);
      joined = true;
    }
  }
  if (joined) G().nextAt.forEach((_, k) => { if (streams.some((s) => s.id === k)) G().nextAt.set(k, 0); });
  if (f.cursor >= head) return;
  const from = f.cursor + 1n > REREAD ? f.cursor + 1n - REREAD : 0n;
  const to = head - from + 1n > src.span ? from + src.span - 1n : head;
  const routes = routesOf(streams);
  const want = wantOf(streams.flatMap((st) => srcOf(st)?.legs ?? []));
  let logs: RawLog[];
  try {
    logs = await src.run(() => getLogsRaw(src.client, want, from, to));
  } catch (e) {
    // refused: next tick on the next source (the cursor stays, nothing is skipped)
    src.downUntil = Date.now() + (isRateLimitError(e) ? 10_000 : 30_000);
    throw e;
  }
  const ds = await decodeLogs(logs, routes);
  if (ds.length) await enrich(c, ds, logs, to, 40);
  await storeDecoded(await splitBundleSwaps(c, ds));
  const st = G().stats;
  st.follows++;
  st.logs += logs.length;
  f.cursor = to;
  f.lastTo = to;
  f.err = "";
  const newest = ds.reduce((m, d) => Math.max(m, d.raw.time), 0);
  if (newest) f.lagMs = Date.now() - newest * 1000;
  metaPut(`follow:${chain}`, String(to));
  for (const s of streams) {
    if (s.hi && BigInt(s.hi) < to) s.hi = String(to);
    s.synced = Date.now();
    if (!s.pending.length && !s.truncated) { s.complete = true; s.progress = 1; }
  }
  // (persisted with the stream's next save; the cursor above is the restart point)
  if (Math.random() < 0.05) for (const s of streams) putStream(s);
}

/** A launch's first block: its launch time when the pad records one, else the block its token
 *  contract appeared in, else the chain's configured floor (the pad's own deploy). */
async function startOf(c: ChainClients, st: StreamState, t: TokenSummary): Promise<bigint> {
  if (t.createdAt > 0) {
    const b = await blockAtTime(c, t.createdAt - 120).catch(() => null);
    if (b !== null) return b;
  }
  const { launchBlockOf } = await import("./launchBlock");
  const lb = await launchBlockOf(st.chain, st.token);
  return lb ? lb.block : c.fromBlock;
}

// ── EVM: the backfill ─────────────────────────────────────────────────────────────────────────
async function backfill(st: StreamState, src: EvmSrc): Promise<void> {
  const c = clientsFor(st.chain);
  backfilling.set(st.chain, st.id);
  try {
    // An Arc launch whose holder sweep (lib/server/evmHolders.ts, checkpointed in the shared KV)
    // has already read the launch pool's whole history: its swaps, without reading them again.
    // Not finished: the windows below (never waiting on it).
    const sweepLeg = src.legs.find((l) => l.sweep);
    const got = sweepLeg && src.legs.length === 1 ? await timeBox(launchSwaps(st.chain, st.token, sweepLeg.addr), 2_000) : null;
    if (sweepLeg && got) {
      const logs: RawLog[] = [];
      const routes = routesOf([st]);
      const ds = await decodeLogs(got.swaps.map((w) => sweptToRaw(w, sweepLeg.addr)), routes);
      const top = got.next - 1n;
      if (ds.length) await enrich(c, ds, logs, top, 400);
      await storeDecoded(await splitBundleSwaps(c, ds));
      // everything up to the sweep's cursor is read
      st.pending = st.pending.flatMap(([a, b]) => (BigInt(a) > top ? [[a, b] as [string, string]] : BigInt(b) > top ? [[String(top + 1n), b] as [string, string]] : []));
      finishBackfill(st);
      return;
    }
    const want = wantOf(src.legs);
    const t0 = Date.now();
    while (st.pending.length && Date.now() - t0 < BACKFILL_SLICE_MS) {
      const range = st.pending[0];
      const [aS, bS] = range;
      const a = BigInt(aS), b = BigInt(bS);
      if (b < a) { st.pending.shift(); continue; }
      // newest first
      const { logs, from: lo } = await readBackfillWindow(c, want, a, b);
      G().stats.backfillWindows++;
      const ds = await decodeLogs(logs, routesOf([st]));
      if (ds.length) await enrich(c, ds, logs, b, 60);
      await storeDecoded(await splitBundleSwaps(c, ds));
      // (by identity: the follower may have queued a newer gap in front of it meanwhile)
      const i = st.pending.indexOf(range);
      if (i >= 0) {
        if (lo <= a) st.pending.splice(i, 1);
        else st.pending[i] = [aS, String(lo - 1n)];
      }
      if (st.rows >= MAX_ROWS_PER_STREAM) {
        st.truncated = true;
        st.pending = [];
      }
      progressOf(st);
      putStream(st);
    }
    finishBackfill(st);
  } finally {
    if (backfilling.get(st.chain) === st.id) backfilling.delete(st.chain);
  }
}
function sweptToRaw(w: { blockNumber: bigint; transactionHash: string; logIndex: number; args: { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; recipient: string } }, pool: string): RawLog {
  // re-encode as a v3 Swap log so the one decoder reads it
  const data = encodeAbiParameters([{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }], [w.args.amount0, w.args.amount1, w.args.sqrtPriceX96, 0n, 0]);
  return {
    address: pool, topics: [SEL.v3, pad("0x00", { size: 32 }), pad(w.args.recipient as `0x${string}`, { size: 32 })], data,
    blockNumber: `0x${w.blockNumber.toString(16)}`, transactionHash: w.transactionHash, logIndex: `0x${w.logIndex.toString(16)}`,
  };
}
function progressOf(st: StreamState): void {
  const start = st.start ? BigInt(st.start) : 0n;
  const hi = st.hi ? BigInt(st.hi) : 0n;
  const total = hi > start ? Number(hi - start + 1n) : 0;
  const left = st.pending.reduce((s, [a, b]) => s + Math.max(0, Number(BigInt(b) - BigInt(a) + 1n)), 0);
  st.progress = total > 0 ? Math.max(0, Math.min(1, 1 - left / total)) : st.pending.length ? 0 : 1;
}
function finishBackfill(st: StreamState): void {
  progressOf(st);
  if (!st.pending.length && !st.truncated) {
    st.complete = true;
    st.progress = 1;
  }
  st.synced = Date.now();
  st.err = "";
  putStream(st);
}

// ── our launches: indexed whether or not anyone looks ─────────────────────────────────────────
async function seedOurs(): Promise<void> {
  const chains = CHAINS.filter((c) => c.kind !== "move" && indexesChain(c.key)).map((c) => c.key).sort((a, b) => (a === "arc-mainnet" ? -1 : b === "arc-mainnet" ? 1 : 0));
  for (const chain of chains) {
    const list = await timeBox(launchedTokens(chain), 60_000);
    for (const t of list ?? []) ensureStream("evm", chain, t.address.toLowerCase(), { ours: true });
  }
  if (indexesChain("starknet")) try {
    const { curveIndex } = await import("./starknet/curve");
    for (const e of (await timeBox(curveIndex(), 30_000)) ?? []) if (feltHex(e.token)) ensureStream("sncurve", "starknet", feltHex(e.token), { ours: true });
  } catch { /* the curve pad is not live in this build */ }
  // STARKPad's own Ekubo launches (2026-12-07: 21 of 26 board cards showed "-" for volume/txns/holders because only a
  // VISITED token's market was ever read): every one is a followed terminal stream, read whether or not anyone looks.
  if (indexesChain("starknet")) try {
    const { launchIndex } = await import("./starknet/launches");
    snSeedOurs(((await timeBox(launchIndex(), 30_000)) ?? []).map((e) => e.token));
  } catch { /* store unread: the board seeds them on its next build */ }
}

/** Our Starknet launches as followed (`ours`) terminal streams: the leader's indexer keeps their snapshot (stats,
 *  holders) and tape fresh on its background lane (rpc.ts BG_MAX), quiet ones every ~2 min (runTerm). Idempotent and
 *  cheap (no read here); capped at SN_OURS_MAX. Not a view: never marks a token hot. */
export const SN_OURS_MAX = 500;
export function snSeedOurs(tokens: readonly string[]): number {
  if (!storeReady()) return 0;
  let n = 0;
  for (const t of tokens.slice(0, SN_OURS_MAX)) {
    const tok = feltHex(t);
    if (tok) (ensureStream("term", "starknet", tok, { ours: true }), n++);
  }
  return n;
}

/** A Starknet token's 24 h activity and holders from the STORED terminal snapshot + tape (no chain read): null when the
 *  indexer has no full snapshot of it yet (unknown, shown "-", never 0). */
export function snStoredActivity(token: string): { lastTradeAt: number | null; trades24h: number; vol24Usd: number; holders: number | null } | null {
  if (!storeReady()) return null;
  const tok = feltHex(token);
  if (!tok) return null;
  const id = streamId("term", "starknet", tok);
  const d = snapGet<TerminalData>(id)?.v;
  if (!d || d.partial || !d.stats) return null;
  const s = d.stats;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);
  // (a stored pre-confirmed row is no trade: never the last one)
  const last = readTrades<{ time: number; pending?: boolean }>(id, { limit: 20 }).findLast((t) => !t.pending)?.time;
  return {
    lastTradeAt: typeof last === "number" && last > 0 ? last : null,
    trades24h: n(s.buys?.h24) + n(s.sells?.h24),
    vol24Usd: n(s.vol?.h24),
    holders: d.holders?.status === "ok" && Number.isFinite(d.holders.count) ? d.holders.count : null,
  };
}

// ── answers (the request path: the store only) ───────────────────────────────────────────────
const PAD_LIMIT = 10_000;
const TERM_TAPE = 400;
const CANDLE_LIMIT = 20_000;
/** the terminal chart: tick candles of the newest trades (it showed 400 before the store) */
const TERM_CANDLES = 5_000;

export interface Answer<T> { trades: T[]; syncing: boolean; history: History }

function evmKey(chain: string, token: string) { return token.toLowerCase(); }
function scopeOf(st: StreamState | null): "full" | "recent" {
  if (!st) return "full";
  if (st.kind === "term") return "recent";
  if (st.kind === "evm") {
    const m = srcOf(st)?.mode;
    return m === "snapshot" || m === "arcv4" || m === "none" ? "recent" : "full";
  }
  return "full";
}
function syncingOf(st: StreamState | null, h: History): boolean {
  if (!st) return true;
  if (h.scope === "recent") return !st.synced;
  return !h.complete;
}
function cached<T>(id: string, kind: string, make: () => T): T {
  const s = G();
  const k = `${id}#${kind}`;
  const v = streamVersion(id);
  const hit = s.answers.get(k);
  // (a busy stream changes every tick: an answer is rebuilt at most once a second)
  if (hit && ((hit.v === v && Date.now() - hit.at < 60_000) || Date.now() - hit.at < 1_000)) return hit.data as T;
  const data = make();
  capSet(s.answers, k, { v, at: Date.now(), data }, 64);
  return data;
}

const rawToPad = (r: RawTrade): Trade => ({ time: r.time, side: r.side, priceBase: r.priceQuote, baseAmount: r.quoteAmount, tokenAmount: r.tokenAmount, trader: r.trader, txHash: r.tx, venue: r.venue });

/** /api/token/{a}/trades: the pad tape (oldest first), from the store. */
export function padTrades(chain: string, token: string, since: number | null): Answer<Trade> {
  const kind: StreamKind = isMoveChain(chain) ? "pad" : "evm";
  const tok = kind === "evm" ? evmKey(chain, token) : token.toLowerCase();
  const st = watch(kind, chain, tok);
  const id = streamId(kind, chain, tok);
  const h = historyOf(st, scopeOf(st));
  // (dedupeTape: rows a bundle swap left twice before the split key was fixed - one wallet's share counted once)
  const trades = since !== null
    ? dedupeTape(readTrades<RawTrade>(id, { since, limit: 500 }).map(rawToPad))
    : cached(id, "pad", () => dedupeTape(readTrades<RawTrade>(id, { limit: PAD_LIMIT }).map(rawToPad)));
  return { trades, syncing: syncingOf(st, h), history: h };
}

export function padCandles(chain: string, token: string): { candles: Candle[]; syncing: boolean; history: History } {
  const kind: StreamKind = isMoveChain(chain) ? "pad" : "evm";
  const tok = kind === "evm" ? evmKey(chain, token) : token.toLowerCase();
  const st = watch(kind, chain, tok);
  const id = streamId(kind, chain, tok);
  const h = historyOf(st, scopeOf(st));
  const candles = cached(id, "candles", () => tradesToCandles(dedupeTape(readTrades<RawTrade>(id, { limit: CANDLE_LIMIT }).map(rawToPad))));
  return { candles, syncing: syncingOf(st, h), history: h };
}

/** The terminal's stream for a chain: an app EVM chain shares the pad's log stream. */
function termStream(chain: string, address: string): { kind: StreamKind; tok: string } {
  if (evmAppChain(chain)) return { kind: "evm", tok: address.toLowerCase() };
  // (the route passes the chain's normal form: Move coin types and base58 keep their case)
  return { kind: "term", tok: address };
}
function quoteUsdOf(d: Partial<TerminalData> | null | undefined): number {
  const s = d?.stats;
  return s && s.priceNative > 0 && s.priceUsd > 0 ? s.priceUsd / s.priceNative : 0;
}
const tickCandles = (trades: TerminalTrade[]) => trades.filter((t) => t.priceUsd > 0).map((t) => ({ time: t.time, open: t.priceUsd, high: t.priceUsd, low: t.priceUsd, close: t.priceUsd, volume: t.valueUsd }));

/** A Starknet stream's pools (the price pool and the real ones) from its stored snapshot, kept 5 s per stream (the live
 *  poll reads it every 3 s per viewer: one parse of the snapshot per stream, not per poll). No chain read. */
const snPoolSets = new LruMap<string, { at: number; v: PoolSet | null }>(512);
function snPoolSet(id: string): PoolSet | null {
  const hit = snPoolSets.get(id);
  if (hit && Date.now() - hit.at < 5_000) return hit.v;
  const v = poolSetOf(snapGet<TerminalData>(id)?.v?.pools);
  snPoolSets.set(id, { at: Date.now(), v });
  return v;
}
/** Every Starknet tape read's guard: no pending row (owner rule: a trade shows after its success receipt), the outlier
 *  check against the price pool (market.ts sane), then lib/starknet/poolSet.ts tapeFills: every pool's trades, each
 *  once at its own price, a dust pool's only near the price pool's. (Until 2026-12-10 a side pool's fill under $1 or
 *  1.5x off the main pool was dropped here: tx 0x435d4cc2... never reached the tape.) */
function snGuard<T extends { time: number; priceUsd: number; valueUsd: number; pool?: string; pending?: boolean }>(id: string, rows: readonly T[]): T[] {
  const set = snPoolSet(id);
  // (one row per user swap: a tx's per-event pool-less copies of its pool-tagged row dropped, pool-less legs merged;
  // read-time, so trades stored twice before 2026-12-12 read once without rewriting the store. lib/tapeLegs.ts)
  // (real wallets only: a row stored with a relayer / router / pool as its trader, e.g. pump.fun's relayer, re-attributed
  // to the end wallet from its receipt, read once and kept; before the merge, so one swap's legs meet under one wallet.
  // lib/server/starknet/traderFix.ts)
  const tok = id.split("|")[2];
  if (tok) rows = realTradersNow(tok, rows as unknown as (TapeLeg & T)[]) as unknown as T[];
  rows = oneRowPerSwap(rows as unknown as (TapeLeg & T)[]) as unknown as T[];
  const kept = snSane(rows.filter((t) => !t.pending) as unknown as Parameters<typeof snSane>[0], set?.price) as unknown as T[];
  return tapeFills(kept, set ?? {});
}

function termTrades(id: string, kind: StreamKind, q: number, opts: { since?: number; limit: number }, chain?: string): TerminalTrade[] {
  if (kind === "term" && chain === "starknet") {
    // Starknet: the stored tape keeps each trade's FIRST copy, and fills stored before the main-pool pricing fix (2026-12-06)
    // carry the multi-pool blend (10-120x the market). Every read goes through the same outlier guard as the market read;
    // a live poll reads a window around its new trades so the guard can see their neighbours.
    type T = TerminalTrade & { pool?: string };
    const win = opts.since !== undefined ? readTrades<T>(id, { limit: 120 }) : readTrades<T>(id, opts);
    const kept = snGuard(id, win);
    return opts.since !== undefined ? kept.filter((t) => t.time >= opts.since!).slice(-opts.limit) : kept;
  }
  if (kind === "term") return readTrades<TerminalTrade>(id, opts);
  return readTrades<RawTrade>(id, opts).filter((r) => r.tokenAmount > 0).map((r) => ({ time: r.time, side: r.side, priceUsd: r.priceQuote * q, tokenAmount: r.tokenAmount, quoteAmount: r.quoteAmount, valueUsd: r.quoteAmount * q, trader: r.trader, txHash: r.tx }));
}

export type TerminalAnswer = TerminalData & { syncing: boolean; history: History };

/** /api/terminal/{a}: the stored snapshot plus the stored tape and its candles. Never computes. */
export function terminalAnswer(chain: string, address: string, keyAddress: string): TerminalAnswer {
  const { kind, tok } = termStream(chain, keyAddress);
  const st = watch(kind, chain, tok, { terminal: true });
  const id = streamId(kind, chain, tok);
  const snap = snapGet<TerminalData & { _trades?: unknown }>(id);
  const h = historyOf(st, scopeOf(st));
  const q = quoteUsdOf(snap?.v);
  const body = cached(id, `term:${snap?.at ?? 0}`, () => {
    const all = termTrades(id, kind, q, { limit: TERM_CANDLES }, chain);
    // (Starknet: the real pools' fills draw candles, a dust pool's never: lib/starknet/poolSet.ts chartFills)
    return { trades: all.slice(-TERM_TAPE), candles: tickCandles(chain === "starknet" && kind === "term" ? chartFills(all as (TerminalTrade & { pool?: string })[], snPoolSet(id)) ?? all : all) };
  });
  const syncing = syncingOf(st, h);
  if (!snap) {
    return {
      chain, address, ours: false, partial: true,
      info: { name: "", symbol: "", decimals: 18, totalSupply: 0, logo: "", websites: [], socials: [] },
      pair: null, stats: null, holders: { status: "unavailable", count: 0, transfers: 0, top: [], top10Pct: 0 },
      trades: body.trades, candles: body.candles, at: 1, syncing: true, history: h,
    };
  }
  const { _trades: _t, ...rest } = snap.v;
  void _t;
  // Starknet: the header's price / market cap are never older than the newest stored fill (lib/starknet/liveApply.ts
  // fillFigures; `rest.at` is when the stats were read from the chain, `snap.at` only when the row was last written).
  const stats = chain === "starknet" && kind === "term" && rest.stats ? fillFigures(rest.stats, Number(rest.at) || 0, body.trades as { time: number; priceAfterUsd?: number }[]) : rest.stats;
  return { ...(rest as TerminalData), stats, trades: body.trades, candles: body.candles, at: snap.at, syncing, history: h };
}

/** The terminal's "Load more": one page of stored trades older than the list's oldest (cursor time + transaction),
 *  oldest first, through the same guards as every read (Starknet: no pending rows, the outlier and band checks). */
export function terminalOlderAnswer(chain: string, keyAddress: string, before: { t: number; tx: string }, limit = 200): { trades: TerminalTrade[]; next: { t: number; tx: string } | null } {
  const { kind, tok } = termStream(chain, keyAddress);
  const id = streamId(kind, chain, tok);
  if (kind !== "term") return { trades: [], next: null }; // (an app EVM chain's pad log stream pages through /api/token)
  const page = readTradesBefore<TerminalTrade & { pool?: string; pending?: boolean }>(id, before, limit);
  if (chain !== "starknet") return { trades: page.trades, next: page.next };
  type T = TerminalTrade & { pool?: string };
  const kept = snGuard(id, page.trades as T[]);
  return { trades: kept, next: page.next };
}

/** The bundle desk's holder book (lib/server/starknet/holderBook.ts): a Starknet token's WHOLE stored tape, oldest
 *  first, through the same guard as every tape read (snGuard: oneRowPerSwap, no pending row, outlier and dust-pool
 *  checks), plus its stored snapshot. The store only: no chain read, no stream started. */
export function snStoredBook(token: string): { ready: boolean; trades: (TerminalTrade & { pool?: string })[]; rows: number; truncated: boolean; snap: TerminalData | null } {
  const tok = feltHex(token);
  if (!storeReady() || !tok) return { ready: false, trades: [], rows: 0, truncated: false, snap: null };
  const id = streamId("term", "starknet", tok);
  type T = TerminalTrade & { pool?: string; pending?: boolean };
  const raw = readTrades<T>(id, { limit: MAX_ROWS_PER_STREAM });
  return { ready: true, trades: snGuard(id, raw), rows: raw.length, truncated: raw.length >= MAX_ROWS_PER_STREAM, snap: snapGet<TerminalData>(id)?.v ?? null };
}

/** The terminal's 3 s live poll: stored trades at or after `since`. */
export function terminalLiveAnswer(chain: string, keyAddress: string, since: number): { trades: TerminalTrade[]; at: number; syncing: boolean } {
  const { kind, tok } = termStream(chain, keyAddress);
  const st = watch(kind, chain, tok, { terminal: true });
  const id = streamId(kind, chain, tok);
  const q = quoteUsdOf(snapGet<TerminalData>(id)?.v);
  return { trades: termTrades(id, kind, q, { since, limit: 500 }, chain), at: Date.now(), syncing: syncingOf(st, historyOf(st, scopeOf(st))) };
}

/** The Starknet curve pad's trades (CurveTrade shape, oldest first) from `fromBlock`. */
export async function curveStoredTrades(token: string, fromBlock?: number): Promise<Answer<import("./starknet/curve").CurveTrade>> {
  const tok = feltHex(token);
  if (!tok) throw Object.assign(new Error("bad token"), { status: 400 });
  const st = watch("sncurve", "starknet", tok);
  const id = streamId("sncurve", "starknet", tok);
  const h = historyOf(st, "full");
  const trades = fromBlock !== undefined ? readTrades<import("./starknet/curve").CurveTrade>(id, { fromBlock, limit: 1000 }) : readTrades<import("./starknet/curve").CurveTrade>(id, { limit: 5_000 });
  return { trades, syncing: syncingOf(st, h), history: h };
}

/** Ops view: what the indexer is doing. */
export function indexerStatus() {
  const s = G();
  const now = Date.now();
  return {
    store: storeInfo(),
    started: s.started,
    running: [...s.running.keys()],
    stats: s.stats,
    follow: [...s.follow].map(([chain, f]) => ({ chain, cursor: String(f.cursor), head: String(f.head), behind: f.head > f.cursor ? Number(f.head - f.cursor) : 0, lastAt: f.lastAt, lastTradeLagMs: f.lagMs, err: f.err })),
    streams: allStreams().length,
    hot: allStreams().filter((st) => now - st.viewed < HOT_MS).map((st) => ({ id: st.id, rows: st.rows, complete: st.complete, progress: st.progress, pending: st.pending.length, err: st.err })),
    memory: Math.round(process.memoryUsage().rss / 1e6),
    snTape: snTapeLag(),
  };
}

/** The Live swaps strip's first paint (owner 2026-12-09: "the trade history is not active"): the newest LANDED
 *  trades of the Starknet tapes the indexer kept fresh in the last hour ($STARKPAD always), merged per transaction
 *  exactly like the live stream, newest first, each with its ticker. Stored trades only: no chain call, nothing new
 *  indexed, and a pending trade never shows (owner rule: a trade shows only after its success receipt). */
export type RecentSwap = TradeEvent & { y: string };
export const RECENT_SWAPS_MAX = 12;
const RECENT_SWAPS_WINDOW_S = 86_400;
let recentSwapsMemo: { at: number; v: RecentSwap[] } | null = null;
export function snRecentSwaps(): RecentSwap[] {
  const now = Date.now();
  if (recentSwapsMemo && now - recentSwapsMemo.at < 15_000) return recentSwapsMemo.v;
  const nowS = Math.floor(now / 1000);
  const out: RecentSwap[] = [];
  const streams = allStreams()
    .filter((st) => st.chain === "starknet" && st.kind === "term" && (snAlways(st) || now - st.synced <= 3_600_000))
    .sort((a, b) => Number(snAlways(b)) - Number(snAlways(a)) || b.synced - a.synced)
    .slice(0, BIG_BUYS_MAX_STREAMS);
  for (const st of streams) {
    const t = priceKey(st.token);
    if (!t) continue;
    const y = snapGet<TerminalData>(st.id)?.v?.info?.symbol || "";
    type T = TerminalTrade & { pool?: string; pending?: boolean };
    const win = readTrades<T>(st.id, { since: nowS - RECENT_SWAPS_WINDOW_S, limit: 60 });
    const kept = snGuard(st.id, win);
    for (const x of tradeEventsOf(kept, nowS, RECENT_SWAPS_WINDOW_S)) {
      const h = priceKey(x.txHash);
      if (h) out.push({ t, s: x.side, v: x.valueUsd > 0 ? Math.round(x.valueUsd * 100) / 100 : 0, h, at: Math.floor(x.time), y });
    }
  }
  const v = out.sort((a, b) => b.at - a.at).slice(0, RECENT_SWAPS_MAX);
  recentSwapsMemo = { at: now, v };
  return v;
}

/** Owner alerts: Starknet buys worth at least `minUsd` at or after `sinceSec`, newest first, from the
 *  stored tapes of every Starknet stream the indexer kept fresh in the last hour ($STARKPAD always).
 *  Reads stored trades only: no chain call, nothing new indexed. Unknown USD values never count. */
type BigBuy = { token: string; symbol: string; trade: TerminalTrade };
/** One answer per (min, minute) for 15 s: a public read never costs more than one scan per 15 s. */
const bigBuysMemo = new Map<string, { at: number; v: BigBuy[] }>();
const BIG_BUYS_MAX_STREAMS = 64;
export function snBigBuys(minUsd: number, sinceSec: number, limit = 50): BigBuy[] {
  const now = Date.now();
  const since = Math.floor(sinceSec / 60) * 60;
  const key = `${minUsd}|${since}|${limit}`;
  const hit = bigBuysMemo.get(key);
  if (hit && now - hit.at < 15_000) return hit.v;
  const v = scanBigBuys(minUsd, since, limit, now);
  bigBuysMemo.set(key, { at: now, v });
  for (const [k, e] of bigBuysMemo) if (now - e.at >= 15_000) bigBuysMemo.delete(k);
  return v;
}
function scanBigBuys(minUsd: number, sinceSec: number, limit: number, now: number): BigBuy[] {
  const out: BigBuy[] = [];
  const streams = allStreams()
    .filter((st) => st.chain === "starknet" && st.kind === "term" && (snAlways(st) || now - st.synced <= 3_600_000))
    .sort((a, b) => Number(snAlways(b)) - Number(snAlways(a)) || b.synced - a.synced)
    .slice(0, BIG_BUYS_MAX_STREAMS);
  for (const st of streams) {
    const symbol = snapGet<TerminalData>(st.id)?.v?.info?.symbol || "";
    // The whole window (a 24 h tape is past termTrades' 120-trade live window), through the same
    // outlier guard as every Starknet read (a blended old fill must never ring as a big buy).
    type T = TerminalTrade & { pool?: string };
    const win = readTrades<T>(st.id, { since: sinceSec - 600, limit: 5_000 });
    const kept = snGuard(st.id, win);
    for (const t of kept) {
      if (t.time < sinceSec) continue;
      if (t.side === "buy" && Number.isFinite(t.valueUsd) && t.valueUsd >= minUsd) out.push({ token: st.token, symbol, trade: t });
    }
  }
  return out.sort((a, b) => b.trade.time - a.trade.time).slice(0, limit);
}
