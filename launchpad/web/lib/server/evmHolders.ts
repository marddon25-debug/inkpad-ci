import "server-only";
import { createPublicClient, getAddress, http, parseAbiItem, type Address, type PublicClient } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { kvLoad, kvSave } from "./kv";
import { launchBlockOf } from "./launchBlock";
import { isRateLimitError, logGate, rateLimitBackoffMs } from "./logSweep";

/**
 * ONE OF OUR LAUNCHES' WHOLE ON-CHAIN HISTORY - the token's Transfer logs (-> holder balances) and
 * its launch pool's Swap logs (-> the trade tape) - on a chain whose indexers do not cover it.
 *
 * Arc, measured 2026-10-17: Circle's Blockscout (explorer.arc.io) answers every API call with a
 * Cloudflare challenge (403), GeckoTerminal's holder figures for our launches were a month old
 * ("4 holders as of 2026-09-19"; the chain says no wallet holds any PAD at all), and the pad's
 * own tape sweep (read.ts getEventsChunked) gives up after 7 s on the rate-limited public RPC: it
 * read PAD's launch-day cluster and the newest blocks and nothing in between, 16 of its 18 swaps.
 *
 * This sweep reads EVERY block from the launch to the head, in the chain's log windows, one
 * getLogs per window for both contracts (address [token, pool]), through the chain's shared log
 * gate. ONE launch sweeps at a time in the whole process and each window is awaited before the next
 * is queued, so a first sweep (Arc: ~580 windows for a month-old launch) never holds more than one
 * slot of the gate the trade tapes share. A refused window is retried, never skipped (a skipped
 * window is a wrong balance and a missing trade forever). Progress is kept in memory and in the
 * shared store: a restart resumes where the last server stopped, and a finished sweep only reads
 * the new blocks (at most every REFRESH_MS while someone is looking).
 *
 * Until a sweep reaches the head the answer is `complete: false`, and callers keep their old
 * sources: a partial count is never shown as the count.
 */

/** Chains this runs on: an EVM chain we launch on whose holder index and tape indexers are unreachable. */
// Elysium (2026-11-03): no Blockscout and no holder index - our own sweep is its only holder count
const SCAN_CHAINS = new Set(["arc-mainnet", "elysium-mainnet"]);
export const holderScanChain = (chainKey: string) => SCAN_CHAINS.has(chainKey);

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const SWAP = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
const MAX_HOLDERS = 50_000; // a ceiling for the kept map; our launches hold far fewer
const MAX_SWAPS = 20_000;
const REFRESH_MS = 30_000; // a complete sweep reads the new blocks at most this often
const SLICE_WINDOWS = 40; // windows per turn before the worker re-picks (a newly viewed launch goes next)
const SAVE_EVERY = 40; // windows between progress saves to the shared store

/** A pool Swap, in the shape read.ts decodes (viem's log fields it reads). */
export interface SweptSwap {
  blockNumber: bigint;
  transactionHash: string;
  logIndex: number;
  args: { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; recipient: string };
}

interface Scan {
  pool: string;
  from: bigint;
  next: bigint;
  /** the newest head a run saw (progress is measured against it) */
  head: bigint;
  balances: Map<string, bigint>;
  swaps: SweptSwap[];
  events: number;
  complete: boolean;
  /** when a run last finished (ms) */
  at: number;
}
interface Stored {
  pool: string; from: string; next: string; head: string; events: number; complete: boolean; at: number;
  balances: [string, string][];
  swaps: [string, string, number, string, string, string, string][]; // block, tx, logIndex, a0, a1, sqrt, recipient
}

export interface EvmHolders {
  /** the sweep reached the chain head: the figures are the token's real balances */
  complete: boolean;
  /** every address with a positive balance, largest first (raw units) */
  holders: { address: string; raw: bigint }[];
  events: number;
  /** fraction of the launch-to-head range read so far (0..1) */
  progress: number;
}

const scans = new Map<string, Scan>();
/** Launches waiting for a turn, with when someone last asked: the most recently asked goes first,
 *  so the launch a viewer has open is never stuck behind another launch's first sweep. */
const pending = new Map<string, { chainKey: string; token: Address; pool: string; asked: number }>();
let working = false;
const loaded = new Map<string, Promise<void>>();

const keyOf = (chainKey: string, token: string) => `${chainKey}:${token.toLowerCase()}`;
const storeKey = (k: string) => `launchlogs:evm:v1:${k}`;
const isPool = (p: string | undefined) => !!p && /^0x[0-9a-fA-F]{40}$/.test(p) && !/^0x0+$/.test(p);

function toStored(s: Scan): Stored {
  return {
    pool: s.pool, from: String(s.from), next: String(s.next), head: String(s.head), events: s.events, complete: s.complete, at: s.at,
    balances: [...s.balances].filter(([, b]) => b > 0n).map(([a, b]) => [a, String(b)]),
    swaps: s.swaps.map((w) => [String(w.blockNumber), w.transactionHash, w.logIndex, String(w.args.amount0), String(w.args.amount1), String(w.args.sqrtPriceX96), w.args.recipient]),
  };
}
function fromStored(v: Stored): Scan | null {
  try {
    return {
      pool: v.pool, from: BigInt(v.from), next: BigInt(v.next), head: BigInt(v.head ?? v.next), events: v.events, complete: !!v.complete, at: v.at,
      balances: new Map(v.balances.map(([a, b]) => [a, BigInt(b)])),
      swaps: (v.swaps ?? []).map(([bn, tx, li, a0, a1, sq, rc]) => ({ blockNumber: BigInt(bn), transactionHash: tx, logIndex: li, args: { amount0: BigInt(a0), amount1: BigInt(a1), sqrtPriceX96: BigInt(sq), recipient: rc } })),
    };
  } catch {
    return null;
  }
}

/** A public node that keeps only RECENT history but serves 100,000-block log ranges without the
 *  primary log RPC's per-IP limit (Arc: Blockdaemon, measured 2026-10-17: a range 100k blocks back
 *  answered, 500k back "pruned history unavailable"). The newest stretch of a sweep and every
 *  refresh read there first, in one call, and fall back to the windowed path. */
const RECENT_LOGS: Record<string, { url: string; depth: bigint; span: bigint }> = {
  "arc-mainnet": { url: "https://rpc.blockdaemon.mainnet.arc.io", depth: 250_000n, span: 90_000n },
};
const recentClients = new Map<string, PublicClient>();
function recentClient(c: ChainClients): { client: PublicClient; depth: bigint; span: bigint } | null {
  const r = RECENT_LOGS[c.cfg.key];
  if (!r) return null;
  let client = recentClients.get(c.cfg.key);
  if (!client) {
    client = createPublicClient({ chain: c.viemChain, transport: http(r.url, { fetchOptions: { cache: "no-store" }, retryCount: 1 }) }) as PublicClient;
    recentClients.set(c.cfg.key, client);
  }
  return { client, depth: r.depth, span: r.span };
}

async function readWindow(c: ChainClients, address: Address[], from: bigint, to: bigint) {
  const gate = logGate(c.cfg);
  for (let attempt = 0; ; attempt++) {
    try {
      return await gate(() => c.logClient.getLogs({ address, events: [TRANSFER, SWAP], fromBlock: from, toBlock: to }));
    } catch (e) {
      // A refused window is retried, never skipped: a skipped window is a wrong balance forever.
      if (attempt >= (isRateLimitError(e) ? 6 : 2)) throw e;
      await new Promise((r) => setTimeout(r, rateLimitBackoffMs(attempt)));
    }
  }
}

async function sweep(k: string, chainKey: string, token: Address, pool: string): Promise<void> {
  const c = clientsFor(chainKey);
  let s = scans.get(k);
  if (s && isPool(pool) && s.pool.toLowerCase() !== pool.toLowerCase()) s = undefined; // another pool: start over
  if (!s) {
    const lb = await launchBlockOf(chainKey, token);
    if (!lb) return; // the launch block did not read: try again on a later request
    s = { pool: isPool(pool) ? pool : "", from: lb.block, next: lb.block, head: lb.block, balances: new Map(), swaps: [], events: 0, complete: false, at: 0 };
    scans.set(k, s);
  }
  const step = c.logStep > 0n ? c.logStep : 2_000n;
  const address = [token, ...(isPool(s.pool) ? [getAddress(s.pool)] : [])] as Address[];
  const tokenLc = token.toLowerCase();
  const poolLc = s.pool.toLowerCase();
  let head = await c.publicClient.getBlockNumber();
  s.head = head;
  let windows = 0;
  try {
    const recent = recentClient(c);
    // that node's own head: nothing past it is asked of it
    const recentHead = recent ? await recent.client.getBlockNumber().catch(() => 0n) : 0n;
    while (s.next <= head && windows < SLICE_WINDOWS) {
      let to = s.next + step > head ? head : s.next + step;
      let logs: unknown[] | null = null;
      // (never up to the very head there: a node a block behind would answer its own head silently,
      // and the blocks after it would be skipped for good; the last few go through the primary)
      const top = (recentHead < head ? recentHead : head) - 5n;
      if (recent && head - s.next <= recent.depth && top >= s.next) {
        const far = s.next + recent.span > top ? top : s.next + recent.span;
        logs = await recent.client.getLogs({ address, events: [TRANSFER, SWAP], fromBlock: s.next, toBlock: far }).catch(() => null);
        if (logs) to = far;
      }
      if (!logs) logs = await readWindow(c, address, s.next, to);
      for (const l of logs as any[]) {
        const at = String(l.address).toLowerCase();
        if (at === tokenLc && l.eventName === "Transfer") {
          const { from, to: dst, value } = l.args as { from: string; to: string; value: bigint };
          if (value === 0n) continue;
          const f = from.toLowerCase();
          const t = dst.toLowerCase();
          s.balances.set(f, (s.balances.get(f) ?? 0n) - value);
          s.balances.set(t, (s.balances.get(t) ?? 0n) + value);
          s.events++;
        } else if (poolLc && at === poolLc && l.eventName === "Swap") {
          const a = l.args as { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; recipient: string };
          if (s.swaps.length < MAX_SWAPS) s.swaps.push({ blockNumber: BigInt(l.blockNumber), transactionHash: String(l.transactionHash), logIndex: Number(l.logIndex ?? 0), args: { amount0: a.amount0, amount1: a.amount1, sqrtPriceX96: a.sqrtPriceX96, recipient: a.recipient } });
        }
      }
      s.next = to + 1n;
      if (++windows % SAVE_EVERY === 0) {
        for (const [a, b] of s.balances) if (b === 0n) s.balances.delete(a);
        void kvSave(storeKey(k), toStored(s)).catch(() => {});
      }
      if (s.next > head) s.head = head = await c.publicClient.getBlockNumber(); // the head moved while we read
    }
  } finally {
    for (const [a, b] of s.balances) if (b === 0n) s.balances.delete(a);
    if (s.balances.size > MAX_HOLDERS) {
      scans.delete(k); // not a launch this module is for: stop keeping it rather than grow without bound
    } else {
      s.complete = s.next > head;
      s.at = Date.now();
      if (windows > 0) void kvSave(storeKey(k), toStored(s)).catch(() => {});
    }
  }
}

function kick(k: string, chainKey: string, token: Address, pool: string, bump: boolean): void {
  // A viewer's request (a page asking for holders) moves the launch to the front; a background
  // reader (the tape refresh of every ticker token) only enqueues it, or it would keep pushing
  // the launch someone is looking at to the back.
  const had = pending.get(k);
  pending.set(k, { chainKey, token, pool, asked: bump || !had ? Date.now() - (bump ? 0 : 3_600_000) : had.asked });
  if (pending.size > 200) pending.delete(pending.keys().next().value!);
  if (working) return;
  working = true;
  void (async () => {
    // ONE sweep at a time, process-wide, a slice per turn.
    try {
      while (pending.size) {
        let pick: [string, { chainKey: string; token: Address; pool: string; asked: number }] | null = null;
        for (const e of pending) if (!pick || e[1].asked > pick[1].asked) pick = e;
        const [key, job] = pick!;
        const failedBefore = failures.get(key) ?? 0;
        try {
          await sweep(key, job.chainKey, job.token, job.pool);
          failures.delete(key);
        } catch {
          failures.set(key, failedBefore + 1);
          await new Promise((r) => setTimeout(r, 2_000)); // the RPC refused: breathe before the next turn
        }
        const st = scans.get(key);
        // Done when it reached the head; a launch nobody asked about for 10 minutes, or one that
        // keeps failing, waits for the next request instead of looping here.
        if (!st || st.complete || Date.now() - job.asked > 600_000 || (failures.get(key) ?? 0) >= 5) {
          if (pending.get(key) === job) pending.delete(key);
          if ((failures.get(key) ?? 0) >= 5) failures.delete(key);
        }
      }
    } finally {
      working = false;
    }
  })();
}
const failures = new Map<string, number>();

/** The sweep state for a token (loading the stored progress once per process), kicking a run when
 *  it is incomplete or due a refresh. Never waits on the sweep itself. */
async function state(chainKey: string, tokenIn: string, pool: string, bump: boolean): Promise<{ s: Scan | undefined; token: Address } | null> {
  if (!holderScanChain(chainKey)) return null;
  let token: Address;
  try {
    token = getAddress(tokenIn);
  } catch {
    return null;
  }
  const k = keyOf(chainKey, token);
  if (!scans.has(k)) {
    let l = loaded.get(k);
    if (!l) {
      l = kvLoad<Stored | null>(storeKey(k), null)
        .catch(() => null)
        .then((stored) => {
          const v = stored ? fromStored(stored) : null;
          if (v && !scans.has(k)) scans.set(k, v);
        });
      loaded.set(k, l);
    }
    await Promise.race([l, new Promise<void>((r) => setTimeout(r, 800))]);
  }
  const s = scans.get(k);
  const poolMoved = !!s && isPool(pool) && s.pool.toLowerCase() !== pool.toLowerCase();
  if (!s || poolMoved || !s.complete || Date.now() - s.at > REFRESH_MS) kick(k, chainKey, token, pool || s?.pool || "", bump);
  return { s: poolMoved ? undefined : s, token };
}

/**
 * The token's holders as far as the sweep has read (null on a chain this does not cover). `pool`
 * is the launch pool (its swaps are read in the same windows).
 */
export async function evmHolders(chainKey: string, tokenIn: string, pool = "", viewer = true): Promise<EvmHolders | null> {
  const st = await state(chainKey, tokenIn, pool, viewer);
  if (!st) return null;
  const { s } = st;
  if (!s) return { complete: false, holders: [], events: 0, progress: 0 };
  const holders = [...s.balances].filter(([, b]) => b > 0n).map(([address, raw]) => ({ address: getAddress(address), raw })).sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0));
  const span = Number(s.head - s.from);
  const progress = s.complete ? 1 : span > 0 ? Math.max(0, Math.min(1, Number(s.next - s.from) / span)) : 0;
  return { complete: s.complete, holders, events: s.events, progress };
}

/**
 * Every Swap of the launch pool from the launch to `next - 1`, once the sweep is complete (null
 * before that, or on a chain this does not cover). The caller reads [next, head] itself.
 */
export async function launchSwaps(chainKey: string, tokenIn: string, pool: string): Promise<{ swaps: SweptSwap[]; next: bigint } | null> {
  if (!isPool(pool)) return null;
  const st = await state(chainKey, tokenIn, pool, false);
  const s = st?.s;
  if (!s || !s.complete || s.pool.toLowerCase() !== pool.toLowerCase()) return null;
  return { swaps: s.swaps.slice(), next: s.next };
}
