import "server-only";
import { intermediaryName, realTrader } from "@/lib/starknet/realTrader";
import { afterOrFill } from "@/lib/chartOutliers";
import { LruMap } from "@/lib/lruMap";
import { after } from "next/server";
import { CORE_TOKENS, EKUBO, EXTRA_QUOTES, STRK, USDC } from "../../starknet/constants";
import { LAUNCHY_POOL_SHAPES, quoteEkubo } from "./swap";
import { fromU256, hexFelt, sameAddress, snAddress } from "../../starknet/encode";
import { poolKeyFelts, type PoolKey } from "../../starknet/ekubo";
import { isRateLimit, rpcSlot, selector, snCall, snInBackground, snNodeRefused, snRpc, snPromote, snShared, starknetNodes, StarknetRpcError } from "./rpc";
import { quoteUsd } from "./prices";
import { kvLoad, kvSave } from "../kv";
import type { LaunchTrade } from "./tape";
import { activePolicy } from "./poolPolicy";
import { LAUNCH_PAIRS, isStarkpadPair } from "../../starknet/launchPairs";

/** The $STARKPAD pair as an extra quote, only for a STARKPad launch paired with it (owner 2026-12-14: pairing open, no
 *  migration). Not added to every token's read: one more pool lookup each, and $STARKPAD is not a "major". */
const STARKPAD_QUOTE = LAUNCH_PAIRS.filter((q) => isStarkpadPair(q.address)).map((q) => ({ address: snAddress(q.address), symbol: q.symbol, decimals: q.decimals }));
async function pairQuotesFor(token: string): Promise<{ address: string; symbol: string; decimals: number }[]> {
  if (!STARKPAD_QUOTE.length) return [];
  const { getLaunch } = await import("./launches");
  const l = await getLaunch(token).catch(() => null);
  return l && isStarkpadPair(l.quote) ? STARKPAD_QUOTE : [];
}
import { POOLS_MAX, pricePool, realPools, totalLiquidity, type PoolRow } from "../../starknet/poolSet";

/**
 * The market of ANY Starknet token that trades on Ekubo (Launchy launches, everything else),
 * read from the chain itself, for the token page: no indexer, no rate-limited third party.
 *
 *   pool     - Ekubo's own index of the pairs (core-checked), the deepest pool against a quote
 *              STARKPad can price (STRK, USDC, ETH, USDT, WBTC, or the launchpad's own quote);
 *   price    - that pool's sqrt price, right now;
 *   trades   - the token's Transfer events, newest first in widening block windows, then the
 *              Swapped events in those transactions (every Ekubo pool of the token, exact amounts);
 *   holders  - balances replayed from every Transfer since the token's first one.
 */
const SN_CHAIN = "23448594291968334";
const SWAPPED = BigInt(selector("Swapped"));
const TRANSFER = selector("Transfer");
const i129v = (mag: string, sign: string) => BigInt(mag) * (BigInt(sign) ? -1n : 1n);

export interface TokenMarket {
  /** `pool` / `poolId`: the pool that sets the price (lib/starknet/poolSet.ts pricePool: the pinned pool, else the
   *  deepest). `liquidityUsd`: every REAL pool's together. `pools`: every pool read, deepest first (the Pools list). */
  pool: PoolKey; poolId: string; quote: { address: string; symbol: string; decimals: number };
  priceUsd: number; priceQuote: number; quoteUsd: number; mcapUsd: number; liquidityUsd: number;
  trades: LaunchTrade[]; swaps: number;
  pools?: MarketPool[];
}
/** A pool of the token as the market read measured it (the Pools list row before its 24 h volume). */
export type MarketPool = Omit<PoolRow, "vol24Usd"> & { indexVol24Usd: number | null };

interface EkPool { fee: string; tick_spacing: number; core_address: string; extension: string; tvl0_total?: string; tvl1_total?: string; volume0_24h?: string; volume1_24h?: string }
/** Ekubo's index of a pair's pools (with TVL), plus Launchy's pool shapes the index misses
 *  (`shapes`: their reserves measured by quoting a swap that drains each side, read-only).
 *  `ok: false` when the index didn't answer (a failure, not "no pools"). */
/** How long a pool-index answer is taken as it is: a minute for a person's read, 10 for background work. */
export const indexFreshMs = (background: boolean): number => (background ? 600_000 : 60_000);
const indexCache = new LruMap<string, { at: number; j: { topPools?: EkPool[] } }>(2000); // bounded, LRU (2026-12-07 perf audit)
async function pairPools(a: string, b: string, shapes: boolean): Promise<{ ok: boolean; pools: { key: PoolKey; tvl0: bigint; tvl1: bigint; vol0?: bigint; vol1?: bigint }[] }> {
  const [t0, t1] = BigInt(a) < BigInt(b) ? [snAddress(a), snAddress(b)] : [snAddress(b), snAddress(a)];
  // Good answers are kept a minute (TVL picks the main pool; it needn't be to the second).
  const held = indexCache.get(`${t0}:${t1}`);
  // (background re-reads, the indexer's turn on a quiet token, take an answer up to 10 min old: ~80 of them a minute
  // asked the index for every quote pair again and drew its HTTP 429, which failed the whole read. 2026-12-15)
  let j: { topPools?: EkPool[] } | null = held && Date.now() - held.at < indexFreshMs(snInBackground()) ? held.j : null;
  if (!j) {
    const r = await fetch(`https://prod-api.ekubo.org/pair/${SN_CHAIN}/${t0}/${t1}/pools`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) }).catch(() => null);
    j = (r?.ok ? await r.json().catch(() => null) : null) as { topPools?: EkPool[] } | null;
    if (j) indexCache.set(`${t0}:${t1}`, { at: Date.now(), j });
    // The index refused or timed out: the last answer it gave for this pair (any age) beats failing the read. The
    // price itself is read from the pool on chain; the list only names the pools and their depth.
    else if (held) j = held.j;
  }
  const listed = (j?.topPools ?? [])
    .filter((p) => BigInt(p.core_address) === BigInt(EKUBO.core))
    .map((p) => ({ key: { token0: t0, token1: t1, fee: BigInt(p.fee), tickSpacing: Number(p.tick_spacing), extension: "0x" + BigInt(p.extension).toString(16) }, tvl0: BigInt(p.tvl0_total ?? "0"), tvl1: BigInt(p.tvl1_total ?? "0"), ...(p.volume0_24h !== undefined && p.volume1_24h !== undefined ? { vol0: BigInt(p.volume0_24h), vol1: BigInt(p.volume1_24h) } : {}) }));
  if (!shapes) return { ok: !!j, pools: listed };
  const missed = LAUNCHY_POOL_SHAPES.map((s) => ({ token0: t0, token1: t1, ...s })).filter((k) => !listed.some((p) => poolId(p.key) === poolId(k)));
  const measured = await Promise.all(missed.map(drained));
  return { ok: !!j, pools: [...listed, ...measured.filter((p) => p.tvl0 > 0n || p.tvl1 > 0n)] };
}

/** A pool's real reserves: selling "everything" of one side returns its whole reserve of the other. */
async function drained(key: PoolKey): Promise<{ key: PoolKey; tvl0: bigint; tvl1: bigint }> {
  const DRAIN = 2n ** 96n;
  const [r1, r0] = await Promise.all([quoteEkubo(key, key.token0, DRAIN), quoteEkubo(key, key.token1, DRAIN)]).catch(() => [0n, 0n]);
  return { key, tvl0: r0, tvl1: r1 };
}

/**
 * A JSON-RPC batch that never comes back silently short: a busy node answers a normal-looking
 * array of `{error: rate limit}` items, so every item without a result is retried on the next
 * node, then one by one (8 at a time); anything still missing throws (the caller's cache then
 * keeps the last good read instead of an empty tape or zeroed traders).
 */
export async function batch<T>(calls: { method: string; params: unknown }[]): Promise<T[]> {
  if (!calls.length) return [];
  const out: (T | undefined)[] = calls.map(() => undefined);
  let pending = calls.map((_, i) => i);
  for (const node of starknetNodes()) {
    if (!pending.length) break;
    for (let i = 0; i < pending.length; i += 100) {
      const part = pending.slice(i, i + 100);
      try {
        const r = await rpcSlot(() => fetch(node, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify(part.map((k) => ({ jsonrpc: "2.0", id: k, ...calls[k] }))), signal: AbortSignal.timeout(12_000) }));
        const j = (await r.json().catch(() => null)) as { id: number; result?: T; error?: { code?: number; message?: string } }[] | { error?: { code?: number; message?: string } } | null;
        if (r.status === 429 || (!Array.isArray(j) && isRateLimit(j?.error)) || (Array.isArray(j) && j.length && j.every((x) => x?.error && isRateLimit(x.error)))) snNodeRefused(node);
        if (Array.isArray(j)) for (const x of j) if (x && x.result != null && !x.error && out[x.id] === undefined) out[x.id] = x.result;
      } catch {
        /* the next node */
      }
    }
    pending = pending.filter((k) => out[k] === undefined);
  }
  for (let i = 0; i < pending.length; i += 8) {
    await Promise.all(pending.slice(i, i + 8).map(async (k) => {
      out[k] = (await snRpc<T>(calls[k].method, calls[k].params).catch(() => undefined)) ?? undefined;
    }));
  }
  const missing = out.filter((x) => x === undefined).length;
  if (missing) throw new Error(`${missing} of ${calls.length} reads unanswered`);
  return out as T[];
}

const cache = new LruMap<string, { at: number; v: TokenMarket | null }>(500); // bounded, LRU (2026-12-07 perf audit)
const inflight = new Map<string, Promise<TokenMarket | null>>();

/** `extraQuotes`: e.g. a launchpad's own quote token (ZEC, strkBTC on Launchy). A failed read
 *  keeps the last good market. */
export function tokenMarket(token: string, extraQuotes: { address: string; symbol: string; decimals: number }[] = [], maxTrades = 120): Promise<TokenMarket | null> {
  const t = snAddress(token);
  snPromote(`mkt:${t}`); // a user asking: the indexer's flight of this token (if any) goes at user priority
  const hit = cache.get(t);
  // Hot: asked for within the last minute (a page watching it polls every 3-4 s).
  const asked = lastAsk.get(t);
  lastAsk.set(t, Date.now());
  if (lastAsk.size > 2000) lastAsk.delete(lastAsk.keys().next().value!);
  if (hit && Date.now() - hit.at < (hit.v ? fastMs() : 12_000)) return Promise.resolve(hit.v);
  // A token being watched: only the blocks since the last read (through the block the sequencer
  // is building), and the pool's price now (a few reads per poll, at most every 2 s); the full
  // read (pools, TVL, the windows) every 10 minutes, in the background, so a watched page never
  // waits seconds for it. A cold token (nobody asked for a minute, or its last scan is minutes
  // old) takes the full read instead: one long catch-up scan could page past its newest trades.
  const c = ctxs.get(t);
  const hot = asked !== undefined && Date.now() - asked < HOT_MS && !!c && Date.now() - c.scannedAt < 120_000;
  if (hit?.v && c && hot) {
    if (Date.now() - c.fullAt > FULL_MS && !fulls.has(t)) {
      const p = snShared(`mkt:${t}`, () => full(t, extraQuotes, maxTrades, hit, true)).catch(() => null).finally(() => fulls.delete(t));
      fulls.set(t, p);
      try {
        after(() => p); // a serverless instance finishes it after the response
      } catch {
        /* not in a request */
      }
    }
    const prev = hit.v;
    if (!inflight.has(t))
      inflight.set(t, snShared(`mkt:${t}`, () => refresh(t, prev, c)).then((v) => withBook(t, v)).then((v) => withPending(t, v)).catch(() => hit.v)
        .then((v) => (cache.set(t, { at: Date.now(), v }), v)).finally(() => inflight.delete(t)));
    return inflight.get(t)!;
  }
  // (shared by every caller: background when the indexer starts it, user priority once a user asks; rpc.ts snShared)
  if (!inflight.has(t)) inflight.set(t, snShared(`mkt:${t}`, () => full(t, extraQuotes, maxTrades, hit)).finally(() => inflight.delete(t)));
  return inflight.get(t)!;
}
const HOT_MS = 60_000;
const lastAsk = new Map<string, number>();
/**
 * How long a watched token's market answers every poller from memory (one long-lived server: one
 * scan serves every visitor): 2 s, stretched by 200 ms per watched token beyond 10 (50 watched:
 * 10 s, at most 15 s), so the server's chain reads and CPU stay bounded however many pages are
 * open (~5 fast reads a second at most, each 2-4 RPC calls and ~20 ms of CPU, measured).
 */
let hotMemo = { at: 0, n: 0 };
function fastMs(): number {
  const now = Date.now();
  if (now - hotMemo.at > 1_000) {
    let n = 0;
    for (const t of lastAsk.values()) if (now - t < HOT_MS) n++;
    hotMemo = { at: now, n };
  }
  return Math.min(15_000, Math.max(FAST_MS, hotMemo.n * 200));
}

/**
 * Trades in the block the sequencer is still building ("pre_confirmed": about 4-6 s before the
 * block is accepted, measured p50 6.4 s from block timestamp to "latest" on publicnode): read at
 * once and held here, never returned as trades (they were shown flagged `pending` until 2026-12-07,
 * and the indexer stored those copies) and never written into the trade book. They move into the book when
 * a later scan finds them in an accepted block; one that never lands is dropped after 60 s.
 */
const pendings = new Map<string, Map<string, { trades: LaunchTrade[]; block: number; at: number }>>();
function withPending(token: string, v: TokenMarket): TokenMarket {
  const p = pendings.get(token);
  if (!p?.size) return v;
  const now = Date.now();
  for (const [h, x] of p) if (now - x.at > 60_000) p.delete(h);
  // Owner rule (2026-12-07): no trade is shown before its success receipt in an accepted block. A pre-confirmed
  // trade is kept here only so the accepted read can reuse it (refresh: `carried`); it is never a row.
  return v;
}
const fulls = new Map<string, Promise<TokenMarket | null>>();
/** The last market read this server holds for a token (any age), without reading. */
export const lastMarket = (token: string): TokenMarket | null => cache.get(snAddress(token))?.v ?? null;

/** `hot`: the once-a-minute re-read behind a watched page (pools, TVL, supply): the fast path keeps
 *  its trades current, so it looks at the newest 10 only. Either way, transactions already in the
 *  book are not read again (measured: a quiet watched meme spent 40 receipt and 45 block reads a
 *  minute re-reading the same 40 trades). */
function full(t: string, extraQuotes: Quote[], maxTrades: number, hit: { at: number; v: TokenMarket | null } | undefined, hot = false): Promise<TokenMarket | null> {
  const c = ctxs.get(t);
  return loadBook(t).then((b) =>
      // The first read of a token (no book yet, anywhere) goes deeper once, so its 1 h / 6 h / 24 h
      // windows are counted from the chain; after that each read adds the newest trades (a full
      // re-read of a token the fast path keeps current needs only the last few).
      compute(t, extraQuotes, !(b.deep || CORE_TOKENS.some((x) => sameAddress(x.address, t))) ? DEEP_TRADES : c ? Math.min(maxTrades, hot ? 10 : 40) : maxTrades, !!hit?.v && Date.now() - hit.at < 120_000, false, b.deep ? b.trades : undefined))
    // Nothing to fall back on: one more try (busy public nodes refuse in bursts), and then a
    // partial answer (some quote pairs unread) beats none.
    .catch((e) => (hit?.v ? Promise.reject(e) : new Promise((r) => setTimeout(r, 800)).then(() => compute(t, extraQuotes, maxTrades, false, true))))
    .then((v) => (v ? withBook(t, v) : v))
    .then((v) => (v ? withPending(t, v) : v))
    .then((v) => (cache.set(t, { at: Date.now(), v }), v)).catch(() => {
      // (a failed background re-read: the fast path carries on, and tries a full read in a minute)
      const k = ctxs.get(t);
      if (k) k.fullAt = Date.now() - FULL_MS + 60_000;
      return cache.get(t)?.v ?? hit?.v ?? null;
    });
}

/**
 * The token's trade book: every read's trades merged into what earlier reads (on any server, via
 * the shared store) already found, newest BOOK_MAX kept. A read from a node a few blocks behind,
 * or one that came back short, can then never make trades disappear from the page.
 */
const BOOK_MAX = 600;
const DEEP_TRADES = 400;
const FAST_MS = 2_000;
/** The watched token's full re-read (pools, TVL, supply; trades come from the fast path): rare,
 *  and in the background, so hot polls never trigger rebuilds (function CPU is the budget). */
const FULL_MS = 600_000;

/** What the last full read established, for the fast path: where it read up to, how the token
 *  logs transfers, its decimals and supply, the priced quotes and the main pool. */
type Ctx = { head: number; keyed: boolean; decimals: number; supply: number; usdOf: Map<string, { q: Quote; usd: number }>; main: { key: PoolKey; tokenIs0: boolean; q: Quote; usd: number; qTvlUsd: number; tokTvl: number }; fullAt: number; scannedAt: number; pools?: CtxPool[]; pinned?: string };
/** A pool as the last full read measured it: the fast path re-values it at each new price (no read). */
type CtxPool = { id: string; key: PoolKey; q: Quote; qTvlUsd: number; tokTvl: number; indexVolUsd: number | null };
const feePctOf = (fee: bigint) => Math.round((Number(fee) / 2 ** 128) * 1e6) / 1e4;
/** Every pool's liquidity at `priceUsd` (the price pool's quote side at `mainQTvlUsd` when given), the real ones, and the
 *  token's liquidity: theirs together (lib/starknet/poolSet.ts). */
function poolStats(ps: readonly CtxPool[], priceId: string, priceUsd: number, pinned?: string, mainQTvlUsd?: number): { pools: MarketPool[]; liquidityUsd: number } {
  const depth = ps.map((p) => ({ id: p.id, liquidityUsd: honestLiquidity(p.tokTvl * priceUsd, p.id === priceId && mainQTvlUsd !== undefined ? mainQTvlUsd : p.qTvlUsd) }));
  const real = realPools(depth, priceId);
  const pools = ps.map((p, i) => ({ id: p.id, quote: p.q.address, quoteSymbol: p.q.symbol, feePct: feePctOf(p.key.fee), liquidityUsd: depth[i].liquidityUsd, indexVol24Usd: p.indexVolUsd, price: p.id === priceId, real: real.includes(p.id), ...(pinned && p.id === pinned ? { pinned: true } : {}) }));
  return { pools, liquidityUsd: totalLiquidity(depth, real) };
}
const ctxs = new Map<string, Ctx>();
/** Pools a token's trades revealed (the index misses most Launchy pools), kept across reads. */
const tradedPools = new Map<string, Map<string, PoolKey>>();

/** The chain's head, shared by every token's fast read for 1.5 s. */
let headMemo: { at: number; p: Promise<number> } | null = null;
const headNow = () => {
  if (!headMemo || Date.now() - headMemo.at > 1_500) {
    const p = snRpc<number>("starknet_blockNumber", []).then(Number);
    headMemo = { at: Date.now(), p };
    p.catch(() => (headMemo = null));
  }
  return headMemo.p;
};

/** The fast read: new trades since the last read (a few blocks of overlap: nodes answer a block
 *  or two apart) through the pre-confirmed block, and the main pool's price now. Throws on any
 *  unanswered read of an accepted block (the last good market stays). */
async function refresh(token: string, prev: TokenMarket, c: Ctx): Promise<TokenMarket> {
  // A pool policy that went live (or empty) since the last full read: the next read is a full one, which re-picks the
  // price pool (lib/starknet/poolSet.ts). Cached: no read here for a token without one.
  const pol = await activePolicy(token).catch(() => null);
  if ((pol?.id ?? undefined) !== c.pinned) c.fullAt = 0;
  const head = await headNow();
  const lo = Math.max(0, c.head - 3);
  const [found, pp, qUsd] = await Promise.all([
    // (a node that doesn't know the tag: accepted blocks only)
    scanBlocks(token, c.keyed, lo, PRE).catch((e) => (e instanceof StarknetRpcError ? scanBlocks(token, c.keyed, lo, head) : Promise.reject(e))),
    snCall(EKUBO.core, "get_pool_price", poolKeyFelts(c.main.key)),
    /^USD/.test(c.main.q.symbol) ? Promise.resolve(1) : quoteUsd(c.main.q.address, c.main.q.decimals).catch(() => c.main.usd),
  ]);
  // In the book already (a pending trade shown last poll is not: it still has to be read in its block).
  const known = new Set(prev.trades.filter((x) => !x.pending).map((x) => x.txHash));
  const pend = pendings.get(token) ?? new Map<string, { trades: LaunchTrade[]; block: number; at: number }>();
  const accepted = found.filter((x) => x.block <= head && !known.has(x.h));
  // Accepted now, and read while pending in that same block: those trades as they were read, at
  // the accepted block's timestamp (the pre-confirmed header's can still move by a few seconds).
  const carried = accepted.filter((x) => pend.get(x.h)?.block === x.block);
  const fresh = accepted.filter((x) => !carried.includes(x)).map((x) => x.h);
  const cBlocks = [...new Set(carried.map((x) => x.block))];
  const [trades, cHeads] = await Promise.all([
    fresh.length ? batch<Receipt>(fresh.map((h) => ({ method: "starknet_getTransactionReceipt", params: { transaction_hash: h } }))).then((rcs) => tradesOf(token, fresh, rcs, c.usdOf, c.decimals, undefined, poolId(c.main.key))) : Promise.resolve([] as LaunchTrade[]),
    batch<{ timestamp: number }>(cBlocks.map((b) => ({ method: "starknet_getBlockWithTxHashes", params: { block_id: { block_number: b } } }))),
  ]);
  const cTs = new Map(cBlocks.map((b, i) => [b, cHeads[i].timestamp]));
  for (const x of carried) trades.push(...pend.get(x.h)!.trades.map(({ pending: _p, ...t }) => ({ ...t, time: cTs.get(x.block) ?? t.time })));
  for (const x of accepted) pend.delete(x.h);
  // The block being built: its trades read now (a receipt a node doesn't have yet is read next time).
  const building = found.filter((x) => x.block > head && !known.has(x.h) && !pend.has(x.h));
  if (building.length) {
    const [hdr, ...rcs] = await Promise.all([
      snRpc<{ block_number?: number; timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: PRE }).catch(() => null),
      ...building.map((x) => snRpc<Receipt>("starknet_getTransactionReceipt", { transaction_hash: x.h }).catch(() => null)),
    ]);
    const ok = building.map((x, i) => ({ ...x, rc: rcs[i] })).filter((x) => x.rc && Array.isArray(x.rc.events) && (x.rc as { execution_status?: string }).execution_status !== "REVERTED");
    if (ok.length) {
      const ts = new Map<number, number>();
      for (const x of ok) ts.set(x.rc!.block_number ?? x.block, hdr && Number(hdr.block_number) === (x.rc!.block_number ?? x.block) ? hdr.timestamp : Math.floor(Date.now() / 1000));
      const read = await tradesOf(token, ok.map((x) => x.h), ok.map((x) => ({ ...x.rc!, block_number: x.rc!.block_number ?? x.block })), c.usdOf, c.decimals, ts, poolId(c.main.key)).catch(() => [] as LaunchTrade[]);
      for (const x of ok) {
        const b = x.rc!.block_number ?? x.block;
        pend.set(x.h, { trades: read.filter((t) => t.txHash === x.h).map((t) => ({ ...t, pending: true })), block: b, at: Date.now() });
      }
    }
  }
  if (pend.size) pendings.set(token, pend);
  else pendings.delete(token);
  if (pendings.size > 500) pendings.delete(pendings.keys().next().value!);
  if (head > c.head) c.head = head;
  c.scannedAt = Date.now();
  const { priceQuote, priceUsd } = spot(pp, c.main.tokenIs0, c.decimals, c.main.q.decimals, qUsd);
  const mainQ = c.main.usd > 0 ? (c.main.qTvlUsd * qUsd) / c.main.usd : c.main.qTvlUsd;
  const st = c.pools?.length ? poolStats(c.pools, poolId(c.main.key), priceUsd, c.pinned, mainQ) : null;
  return {
    ...prev, priceUsd, priceQuote, quoteUsd: qUsd, mcapUsd: priceUsd * c.supply,
    liquidityUsd: st ? st.liquidityUsd : honestLiquidity(c.main.tokTvl * priceUsd, mainQ),
    ...(st ? { pools: st.pools } : {}),
    trades, swaps: prev.swaps + trades.length,
  };
}
const PRE = "pre_confirmed";

/** A pool's price from get_pool_price: the quote per token, and in USD. */
function spot(pp: string[], tokenIs0: boolean, decimals: number, qDecimals: number, qUsd: number) {
  const sqrt = Number(fromU256(pp[0], pp[1])) / 2 ** 128;
  const raw10 = sqrt * sqrt; // token1 per token0, raw units
  const priceQuote = (tokenIs0 ? raw10 : 1 / raw10) * 10 ** (decimals - qDecimals);
  return { priceQuote, priceUsd: priceQuote * qUsd };
}
type Book = { trades: LaunchTrade[]; savedAt: number; loaded: boolean; deep: boolean };
const books = new Map<string, Book>();
const tradeKey = (x: LaunchTrade) => `${x.txHash}:${x.side}:${x.pool ?? ""}`;
// v3: v2 books held fills priced from a multi-pool blend (the chart spikes); v3 prices each fill from its main-pool leg
async function loadBook(token: string): Promise<Book> {
  let b = books.get(token);
  if (!b) {
    b = { trades: [], savedAt: 0, loaded: false, deep: false };
    books.set(token, b);
    if (books.size > 400) books.delete(books.keys().next().value!);
  }
  if (!b.loaded) {
    b.loaded = true;
    const stored = await Promise.race([kvLoad<{ trades: LaunchTrade[]; deep?: boolean } | null>(`starknet:trades:v3:${token}`, null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
    if (stored && Array.isArray(stored.trades)) (b.trades = stored.trades), (b.deep = !!stored.deep);
  }
  return b;
}
async function withBook(token: string, v: TokenMarket): Promise<TokenMarket> {
  const b = await loadBook(token);
  const wasDeep = b.deep;
  b.deep = true; // this read was the deep one, or a book already existed
  const seen = new Map(b.trades.map((x) => [tradeKey(x), x]));
  let added = 0;
  // A trade read again keeps its first copy (priced as it happened, when the page was live), unless
  // that copy was priced at a later quote price: an older trade more than 2% off its re-read, which
  // is priced at the quote's price at the trade's own hour.
  const now = Date.now() / 1000;
  for (const x of v.trades) {
    const was = seen.get(tradeKey(x));
    // (a stored copy without the pool's after-trade price takes the re-read's, nothing else changes)
    if (was && was.priceAfterUsd === undefined && x.priceAfterUsd !== undefined && !(now - x.time >= 3_600 && Math.abs(was.priceUsd / x.priceUsd - 1) > 0.02)) {
      seen.set(tradeKey(x), { ...was, priceAfterUsd: x.priceAfterUsd });
      added++;
      continue;
    }
    if (was && !(now - x.time >= 3_600 && Math.abs(was.priceUsd / x.priceUsd - 1) > 0.02)) continue;
    seen.set(tradeKey(x), x);
    added++;
  }
  b.trades = [...seen.values()].sort((a, c) => a.time - c.time).slice(-BOOK_MAX);
  if ((added || !wasDeep) && Date.now() - b.savedAt > 20_000) {
    b.savedAt = Date.now();
    void kvSave(`starknet:trades:v3:${token}`, { trades: b.trades, deep: true }).catch(() => {});
  }
  return { ...v, trades: sane(b.trades, v.poolId) };
}

// ── the tape's live ingest (2026-12-08 tape-lag fix: lib/server/starknet/swapWatch.ts + tradeIndexer.ts snIngest) ──
/** A transaction receipt as the tape's ingest reads it. */
export type LandedReceipt = Receipt & { transaction_hash?: string; execution_status?: string; finality_status?: string };
/** Succeeded in an accepted block: the only receipt whose trades are ever stored (owner rule 2026-12-07). */
export const landedOk = (rc: LandedReceipt | null | undefined): rc is LandedReceipt =>
  !!rc && Array.isArray(rc.events) && typeof rc.block_number === "number" && rc.execution_status === "SUCCEEDED" && (rc.finality_status === "ACCEPTED_ON_L2" || rc.finality_status === "ACCEPTED_ON_L1");

/** Whether this server has read the token's market (its main pool, quotes and decimals): the ingest prices trades
 *  exactly as the market read does, so it needs that context. */
export const marketKnown = (token: string): boolean => ctxs.has(snAddress(token));

/** The token's trades in these LANDED transactions (receipts in the same order; anything not succeeded in an accepted
 *  block is dropped here), priced like the market read's own (tradesOf, main-pool leg), merged into the token's trade
 *  book so the next market read agrees. `ts`: every receipt's block timestamp (no read of its own on the shared lane).
 *  null when this server has no market context for the token yet (its stream's compute makes one). */
export async function landedTradesOf(token: string, hashes: string[], receipts: (LandedReceipt | null | undefined)[], ts: Map<number, number>, via: BatchFn = batch): Promise<LaunchTrade[] | null> {
  const t = snAddress(token);
  const c = ctxs.get(t);
  if (!c) return null;
  const ok = hashes.map((h, i) => ({ h, rc: receipts[i] })).filter((x): x is { h: string; rc: LandedReceipt } => landedOk(x.rc) && ts.has(x.rc.block_number));
  if (!ok.length) return [];
  const trades = await tradesOf(t, ok.map((x) => x.h), ok.map((x) => x.rc), c.usdOf, c.decimals, ts, poolId(c.main.key), via);
  const landed = trades.filter((x) => x.time > 0 && !x.pending);
  if (landed.length) {
    const prev = cache.get(t)?.v;
    if (prev) await withBook(t, { ...prev, trades: landed }).catch(() => null);
  }
  return landed;
}

/** Transactions in blocks lo..hi that moved the token in or out of Ekubo's core (the per-token catch-up), read on the
 *  caller's lane. Accepted blocks only. */
export async function coreTxsIn(token: string, lo: number, hi: number, call: Call): Promise<{ h: string; block: number }[]> {
  const t = snAddress(token);
  const keyed = ctxs.get(t)?.keyed ?? false;
  return scanBlocks(t, keyed, lo, hi, call);
}

/** Tests only: a market context without a market read (main pool, quotes, decimals). */
export function __seedMarketCtx(token: string, x: { keyed?: boolean; decimals: number; main: { key: PoolKey; tokenIs0: boolean; q: Quote; usd: number }; usdOf: [string, { q: Quote; usd: number }][] }): void {
  ctxs.set(snAddress(token), { head: 0, keyed: !!x.keyed, decimals: x.decimals, supply: 0, usdOf: new Map(x.usdOf.map(([k, v]) => [snAddress(k), v])), main: { ...x.main, qTvlUsd: 0, tokTvl: 0 }, fullAt: Date.now(), scannedAt: Date.now() });
}

/** Fills priced far off the market around them (a dust side pool, 3x to 3000x away) are not the
 *  token's price. The market is the pool most of the money trades in (by USD volume in the book):
 *  its fills are kept as they are. Every other fill is compared with the median of the ~10
 *  nearest fills in that pool (else of any other pool, else of all), and kept within 3x of it.
 *  (Measured: STACHE's 5 fills in a dust pool at 700x the price outvoted its 386 real ones, and
 *  the page showed no trades at all; a run of fills in one dust pool can't vouch for itself.) */
export function sane(trades: LaunchTrade[], mainPool?: string): LaunchTrade[] {
  if (trades.length < 5) return trades;
  const vol = new Map<string, number>();
  for (const t of trades) vol.set(t.pool ?? "", (vol.get(t.pool ?? "") ?? 0) + (t.valueUsd > 0 ? t.valueUsd : 0));
  // The market: the token's main pool when known (a mispriced side pool's fills carry huge USD values
  // and could outweigh it), else the pool most of the money trades in.
  const ref = mainPool && vol.has(mainPool) ? mainPool : [...vol.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const side = (i: number, dir: 1 | -1) => {
    const out: number[] = [];
    for (let k = i + dir, n = 0; k >= 0 && k < trades.length && n < 5; k += dir) if ((trades[k].pool ?? "") === ref && trades[k].priceUsd > 0) (out.push(trades[k].priceUsd), n++);
    return out.sort((x, y) => x - y);
  };
  const off = (p: number, xs: number[]) => { const m = xs[Math.floor(xs.length / 2)]; return p >= m * 3 || p <= m / 3; };
  const nearest = (i: number, ok: (x: LaunchTrade) => boolean) => {
    const out: number[] = [];
    for (let k = i - 1, n = 0; k >= 0 && n < 5; k--) if (ok(trades[k]) && trades[k].priceUsd > 0) (out.push(trades[k].priceUsd), n++);
    for (let k = i + 1, n = 0; k < trades.length && n < 5; k++) if (ok(trades[k]) && trades[k].priceUsd > 0) (out.push(trades[k].priceUsd), n++);
    return out.sort((x, y) => x - y);
  };
  return trades.filter((t, i) => {
    if (!(t.priceUsd > 0)) return false;
    if ((t.pool ?? "") === ref) {
      // a lone fill 3x off the market on BOTH sides of it (books stored before the main-leg pricing
      // fix carry such blends): dropped; a real move has fills after it at the new price and stays,
      // and the newest fills (nothing after them yet) always stay
      const before = side(i, -1), after = side(i, 1);
      return !(before.length >= 3 && after.length >= 3 && off(t.priceUsd, before) && off(t.priceUsd, after));
    }
    let near = nearest(i, (x) => (x.pool ?? "") === ref);
    if (near.length < 4) near = nearest(i, (x) => x.pool !== t.pool);
    if (near.length < 4) near = nearest(i, () => true);
    if (near.length < 4) return true;
    const med = near[Math.floor(near.length / 2)];
    return t.priceUsd < med * 3 && t.priceUsd > med / 3;
  });
}

/**
 * A pool's liquidity in USD: both sides at the pool price, but never more than twice its quote
 * side. A launch pool is single-sided (the unsold supply on a curve up to the max price), so its
 * token side "at spot" is roughly the whole market cap with no money behind it: a launch nobody
 * has bought read "$4.3k locked" holding $5 of STRK. For a balanced pool the two are equal.
 */
export const honestLiquidity = (tokenSideUsd: number, quoteSideUsd: number) => Math.max(0, Math.min(tokenSideUsd + quoteSideUsd, 2 * quoteSideUsd));

type Quote = { address: string; symbol: string; decimals: number };
type Receipt = { block_number: number; events: { from_address: string; keys: string[]; data: string[] }[] };
const poolId = (k: PoolKey) => `${snAddress(k.token0)}:${snAddress(k.token1)}:${BigInt(k.fee)}:${k.tickSpacing}:${BigInt(k.extension)}`;
/** A pool id back into its key (null for anything else). */
function poolOf(id: string): PoolKey | null {
  const [t0, t1, fee, ts, ext] = id.split(":");
  if (!t0 || !t1 || !/^\d+$/.test(fee ?? "") || !/^\d+$/.test(ts ?? "") || !/^\d+$/.test(ext ?? "")) return null;
  return { token0: snAddress(t0), token1: snAddress(t1), fee: BigInt(fee), tickSpacing: Number(ts), extension: "0x" + BigInt(ext).toString(16) };
}

type SnEvent = { transaction_hash: string; block_number?: number; keys: string[]; data: string[] };
/** An RPC caller: rpc.ts's shared lane (snRpc) by default, the tape's own lane (tapeRpc.ts) for its catch-ups. */
type Call = <T>(method: string, params: unknown) => Promise<T>;
async function eventsIn(token: string, keys: string[][], lo: number, hi: number | typeof PRE, call: Call = snRpc): Promise<SnEvent[]> {
  const out: SnEvent[] = [];
  let cont: string | undefined;
  let pages = 0;
  do {
    const page = await call<{ events: SnEvent[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { address: token, keys, from_block: { block_number: lo }, to_block: typeof hi === "number" ? { block_number: hi } : hi, chunk_size: 1000, ...(cont ? { continuation_token: cont } : {}) },
    });
    out.push(...page.events);
    cont = page.continuation_token;
  } while (cont && ++pages < 10);
  return out;
}

/** Transactions that moved the token in or out of Ekubo's core, newest last: block windows back
 *  from the head (4k, 8k, 16k... blocks), three at a time. A token that logs from/to as event
 *  KEYS (ETH, STRK) is asked only for transfers touching the core (two filtered queries); one
 *  that logs them in the data (most launchpad tokens, USDC) has to be read in full. */
export async function coreTxs(token: string, head: number, maxTrades: number, fromBlock = 0, info: { keyed?: boolean } = {}): Promise<string[]> {
  const probe = await snRpc<{ events: SnEvent[]; continuation_token?: string }>("starknet_getEvents", { filter: { address: token, keys: [[TRANSFER]], from_block: { block_number: Math.max(fromBlock, head - 4_000) }, to_block: { block_number: head }, chunk_size: 20 } });
  // (an empty probe says nothing: a caller that already knows how the token logs transfers keeps that, `info.keyed`)
  const keyed = probe.events.length > 0 ? probe.events.every((e) => e.keys.length === 3) : info.keyed ?? false;
  info.keyed = keyed;
  // A busy token (STRK: thousands of core transfers per 4k blocks, read 1,000 per page and all
  // but the newest 120 thrown away; 38 event reads and 14 s for its page) starts with a window
  // sized to hold a few times maxTrades at the probe's density; a quiet one at 4k blocks.
  const bs = probe.events.map((e) => e.block_number ?? 0).filter((b) => b > 0);
  const span = bs.length ? Math.max(...bs) - Math.min(...bs) : 0;
  const w0 = probe.continuation_token && bs.length >= 20 ? Math.max(250, Math.min(4_000, Math.floor(((span + 1) * maxTrades * 3) / bs.length))) : 4_000;
  const windows: [number, number][] = [];
  for (let hi = head, w = w0; hi >= fromBlock && hi > 0 && w <= 1_024_000; w *= 2) {
    const lo = Math.max(fromBlock, hi - w);
    windows.push([lo, hi]);
    hi = lo - 1;
  }
  const scan = ([lo, hi]: [number, number]) => scanRange(token, keyed, lo, hi);
  const txs: string[] = [];
  for (let i = 0; i < windows.length && txs.length < maxTrades; i += 3) {
    const found = await Promise.all(windows.slice(i, i + 3).map(scan));
    // Windows run newest first; each window's events are oldest first.
    for (const hs of found) txs.unshift(...hs.filter((h) => !txs.includes(h)));
  }
  return txs.slice(-maxTrades);
}

/** Transactions in blocks lo..hi that moved the token in or out of Ekubo's core, oldest first. */
async function scanRange(token: string, keyed: boolean, lo: number, hi: number): Promise<string[]> {
  return (await scanBlocks(token, keyed, lo, hi)).map((x) => x.h);
}
/** The same, with each transaction's block (`hi` may be the pre-confirmed block's tag). */
async function scanBlocks(token: string, keyed: boolean, lo: number, hi: number | typeof PRE, call: Call = snRpc): Promise<{ h: string; block: number }[]> {
  const core = hexFelt(BigInt(EKUBO.core));
  const evs = keyed
    ? (await Promise.all([eventsIn(token, [[TRANSFER], [core]], lo, hi, call), eventsIn(token, [[TRANSFER], [], [core]], lo, hi, call)])).flat().sort((a, b) => (a.block_number ?? 0) - (b.block_number ?? 0))
    : await eventsIn(token, [[TRANSFER]], lo, hi, call);
  const out: { h: string; block: number }[] = [];
  const seen = new Set<string>();
  for (const e of evs) {
    const [from, to] = e.keys.length === 3 ? [e.keys[1], e.keys[2]] : [e.data[0], e.data[1]];
    if ((sameAddress(from, EKUBO.core) || sameAddress(to, EKUBO.core)) && !seen.has(e.transaction_hash)) {
      seen.add(e.transaction_hash);
      // (an event of the pre-confirmed block may come without its number: past any accepted one)
      out.push({ h: e.transaction_hash, block: e.block_number ?? Number.MAX_SAFE_INTEGER });
    }
  }
  return out;
}

async function compute(token: string, extraQuotes: Quote[], maxTrades: number, strict: boolean, partialOk: boolean, book?: LaunchTrade[]): Promise<TokenMarket | null> {
  const pairQ = await pairQuotesFor(token);
  const quotes = [...CORE_TOKENS.filter((q) => q.symbol !== "USDC.e").map((q) => ({ address: snAddress(q.address), symbol: q.symbol, decimals: q.decimals })), ...extraQuotes.map((q) => ({ ...q, address: snAddress(q.address) })), ...pairQ]
    .filter((q, i, a) => q.address && !sameAddress(q.address, token) && a.findIndex((x) => sameAddress(x.address, q.address)) === i);
  // Launchy's shapes are tried against STRK (its ZEC / strkBTC pools use other extensions: those
  // are read off the swap events below).
  const shapeQuote = (a: string) => sameAddress(a, STRK.address);
  const pricedP = Promise.all(quotes.map(async (q) => ({ q, usd: /^USD/.test(q.symbol) ? 1 : await quoteUsd(q.address, q.decimals).catch(() => 0) })));
  const listsP = pricedP.then((priced) => Promise.all(priced.filter((x) => x.usd > 0).map(async (x) => {
    const r = await pairPools(token, x.q.address, shapeQuote(x.q.address));
    return { ok: r.ok, pools: r.pools.map((p) => ({ ...p, ...x })) };
  })));
  // Not a token (an account, a typo'd address): no decimals, nothing to scan.
  const decP = snCall(token, "decimals").catch((e) => (e instanceof StarknetRpcError ? null : Promise.reject(e)));
  const scanInfo: { keyed?: boolean; head?: number } = {};
  // A token with a book whose last full read on this server reached block `head`: only the blocks since are scanned
  // (RESCAN_OVERLAP back: nodes answer a few blocks apart). Until 2026-12-15 every full read of a quiet token (fewer
  // trades than it asks for) walked every window back, ~2M blocks of history over nine event reads, for trades the
  // book already held: ~80 such reads a minute kept the free nodes busy and market reads ran past their deadline.
  const since = rescanFrom(book ? ctxs.get(token) : undefined);
  if (since) scanInfo.keyed = ctxs.get(token)!.keyed;
  const txsP = decP.then((d) => (d ? snRpc<number>("starknet_blockNumber", []).then((head) => ((scanInfo.head = Number(head)), coreTxs(token, Number(head), maxTrades, since, scanInfo))) : []));
  for (const p of [pricedP, listsP, txsP]) p.catch(() => {}); // awaited below (or abandoned if not a token)
  if (!(await decP)) return null;
  const [priced, lists, recent, dec, sup] = await Promise.all([
    pricedP, listsP, txsP,
    decP as Promise<string[]>,
    snCall(token, "total_supply").catch(() => snCall(token, "totalSupply").catch(() => ["0x0", "0x0"])),
  ]);
  const decimals = Number(BigInt(dec[0] ?? "0x12"));
  const usdOf = new Map(priced.map((x) => [x.q.address, x]));

  // (only the transactions the book doesn't hold yet: the rest were read when they happened)
  const known = book ? new Set(book.map((x) => x.txHash)) : null;
  const unread = known ? recent.filter((h) => !known.has(h)) : recent;
  const receipts = await batch<Receipt>(unread.map((h) => ({ method: "starknet_getTransactionReceipt", params: { transaction_hash: h } })));

  // Pools: Ekubo's index (+ Launchy's shapes), and every pool the token actually traded in
  // (read off the Swapped events: the index misses most Launchy pools, e.g. strkBTC pairs).
  let pools = lists.flatMap((l) => l.pools);
  const seen = new Set(pools.map((p) => poolId(p.key)));
  const traded: PoolKey[] = [];
  const mem = tradedPools.get(token) ?? new Map<string, PoolKey>();
  for (const rc of receipts) for (const e of rc.events) {
    if (!sameAddress(e.from_address, EKUBO.core) || BigInt(e.keys[0]) !== SWAPPED || e.data.length < 16) continue;
    const key = { token0: snAddress(e.data[1]), token1: snAddress(e.data[2]), fee: BigInt(e.data[3]), tickSpacing: Number(BigInt(e.data[4])), extension: "0x" + BigInt(e.data[5]).toString(16) };
    const other = sameAddress(key.token0, token) ? key.token1 : sameAddress(key.token1, token) ? key.token0 : "";
    if (other && (usdOf.get(other)?.usd ?? 0) > 0) mem.set(poolId(key), key);
  }
  // (and the ones earlier, deeper reads saw, here or on any server: the book's fills name their
  // pools; a short re-read must not lose the token's main pool)
  for (const x of book ?? []) {
    const key = x.pool ? poolOf(x.pool) : null;
    const other = key ? (sameAddress(key.token0, token) ? key.token1 : sameAddress(key.token1, token) ? key.token0 : "") : "";
    if (key && other && (usdOf.get(other)?.usd ?? 0) > 0 && !mem.has(x.pool!)) mem.set(x.pool!, key);
  }
  for (const [id, key] of mem) if (!seen.has(id)) (seen.add(id), traded.push(key));
  if (mem.size) {
    tradedPools.set(token, mem);
    if (tradedPools.size > 1000) tradedPools.delete(tradedPools.keys().next().value!);
  }
  if (traded.length) {
    const measured = await Promise.all(traded.slice(0, 6).map((k) => drained(k)));
    pools = [...pools, ...measured.filter((p) => p.tvl0 > 0n || p.tvl1 > 0n).map((p) => ({ ...p, ...usdOf.get(sameAddress(p.key.token0, token) ? snAddress(p.key.token1) : snAddress(p.key.token0))! }))];
  }
  // A failed index read with a good market on hand: keep that one rather than a partial answer.
  if ((strict || !partialOk) && lists.some((l) => !l.ok)) throw new Error("Ekubo index unread");
  if (!pools.length) {
    if (lists.some((l) => !l.ok)) throw new Error("Ekubo index unread");
    return null;
  }
  // The token's pinned pool (lib/starknet/poolPolicy.json, live on chain): measured here when no list has it yet (a new
  // pool the index has not listed), so it sets the price from its first minute.
  const pol = await activePolicy(token).catch(() => null);
  if (pol && !pools.some((p) => poolId(p.key) === pol.id)) {
    const q = usdOf.get(snAddress(pol.quote));
    if (q && q.usd > 0) {
      const m = await drained(pol.key);
      if (m.tvl0 > 0n || m.tvl1 > 0n) pools = [...pools, { ...m, ...q }];
    }
  }
  // Every pool's quote side in USD; the price pool (lib/starknet/poolSet.ts pricePool: the pinned pool, else the deepest
  // by quote side, the last one kept until another is 1.25x deeper) sets the price: one price read, as before.
  const all = pools.map((p) => {
    const tokenIs0 = sameAddress(p.key.token0, token);
    const qRaw = tokenIs0 ? p.tvl1 : p.tvl0;
    const vq = "vol0" in p && "vol1" in p && p.vol0 !== undefined && p.vol1 !== undefined ? (tokenIs0 ? p.vol1 : p.vol0) : null;
    return { ...p, tokenIs0, qTvlUsd: (Number(qRaw) / 10 ** p.q.decimals) * p.usd, tokTvl: Number(tokenIs0 ? p.tvl0 : p.tvl1) / 10 ** decimals, indexVolUsd: vq === null ? null : (Number(vq) / 10 ** p.q.decimals) * p.usd };
  });
  all.sort((a, b) => b.qTvlUsd - a.qTvlUsd);
  const prevMain = ctxs.get(token)?.main.key;
  const priceId = pricePool(all.map((p) => ({ id: poolId(p.key), liquidityUsd: p.qTvlUsd })), { pinned: pol?.id, prev: prevMain ? poolId(prevMain) : null });
  const main = all.find((p) => poolId(p.key) === priceId) ?? all[0];
  const pp = await snCall(EKUBO.core, "get_pool_price", poolKeyFelts(main.key));
  const { priceQuote, priceUsd } = spot(pp, main.tokenIs0, decimals, main.q.decimals, main.usd);
  const supply = Number(fromU256(sup[0] ?? "0x0", sup[1] ?? "0x0")) / 10 ** decimals;
  const tokTvl = main.tokTvl;
  // (the Pools list: the deepest POOLS_MAX, the price pool always among them)
  const listed = all.slice(0, POOLS_MAX);
  if (!listed.includes(main)) listed[listed.length - 1] = main;
  const cpools: CtxPool[] = listed.map((p) => ({ id: poolId(p.key), key: p.key, q: p.q, qTvlUsd: p.qTvlUsd, tokTvl: p.tokTvl, indexVolUsd: p.indexVolUsd }));
  const stats = poolStats(cpools, poolId(main.key), priceUsd, pol?.id);
  const liquidityUsd = stats.liquidityUsd;

  const trades = await tradesOf(token, unread, receipts, usdOf, decimals, undefined, poolId(main.key));
  if (scanInfo.head) {
    ctxs.set(token, { head: scanInfo.head, keyed: !!scanInfo.keyed, decimals, supply, usdOf, main: { key: main.key, tokenIs0: main.tokenIs0, q: main.q, usd: main.usd, qTvlUsd: main.qTvlUsd, tokTvl }, fullAt: Date.now(), scannedAt: Date.now(), pools: cpools, pinned: pol?.id });
    if (ctxs.size > 1000) ctxs.delete(ctxs.keys().next().value!);
  }
  return { pool: main.key, poolId: poolId(main.key), quote: main.q, priceUsd, priceQuote, quoteUsd: main.usd, mcapUsd: priceUsd * supply, liquidityUsd, trades, swaps: since ? Math.max(recent.length, book?.length ?? 0) : recent.length, pools: stats.pools };
}
/** Where a full read of a token starts its trade scan: 0 (all the way back) without an earlier full read here, else
 *  RESCAN_OVERLAP blocks before the block that read reached. */
export const RESCAN_OVERLAP = 50;
export function rescanFrom(c: { head: number } | undefined): number {
  return c && c.head > RESCAN_OVERLAP ? c.head - RESCAN_OVERLAP : 0;
}

/**
 * A quote token's USD price at a past moment: Ekubo's hourly price history against USDC (8 days,
 * kept 15 minutes per quote). null = a stablecoin, the last hour (the live price is the price),
 * or no history (the caller uses the price now).
 */
const qHist = new Map<string, { at: number; p: Promise<{ t: number[]; usd: number[] } | null> }>();
async function quoteUsdAt(q: Quote, time: number): Promise<number | null> {
  if (/^USD/.test(q.symbol) || !time || Date.now() / 1000 - time < 3_600) return null;
  let hit = qHist.get(q.address);
  if (!hit || Date.now() - hit.at > 900_000) {
    const now = Math.floor(Date.now() / 1000);
    const pages = [[now - 8 * 86_400, now - 4 * 86_400], [now - 4 * 86_400, now]];
    const p = Promise.all(pages.map(([a, b]) => fetch(`https://prod-api.ekubo.org/price/${SN_CHAIN}/${q.address}/${USDC.address}/history?interval=3600&start=${a}&end=${b}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Ekubo history ${r.status}`)))).then((j) => (j as { data?: { start: string; vwap: number }[] }).data ?? [])))
      .then((rows) => {
        const pts = rows.flat().filter((b) => b.vwap > 0).map((b) => [Math.floor(Date.parse(b.start) / 1000), b.vwap * 10 ** (q.decimals - USDC.decimals)] as const).sort((x, y) => x[0] - y[0]);
        return pts.length ? { t: pts.map((x) => x[0]), usd: pts.map((x) => x[1]) } : null;
      })
      .catch(() => null);
    hit = { at: Date.now(), p };
    qHist.set(q.address, hit);
    void p.then((v) => (v ? null : qHist.delete(q.address))); // a failed read is not kept
  }
  const h = await hit.p;
  if (!h || time < h.t[0]) return null;
  let lo = 0, hi = h.t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (h.t[mid] <= time) lo = mid;
    else hi = mid - 1;
  }
  return h.usd[lo];
}

/** The token's trades in these transactions (their receipts in the same order): every Ekubo
 *  Swapped event of the token, per side and quote, priced through the quote's USD price.
 *  `mainPool`: the token's main pool (poolId). A transaction that traded in it AND in other pools is
 *  one trade of its full size, priced at its main-pool leg: 2026-12-06, $STARKPAD tx 0x7e2872… sold
 *  995 tokens in the main pool for 12.6 STRK and 4,085 in a mispriced side pool for 1,740 STRK; the
 *  blend read 100x the market and drew the chart's $1-5M wicks over a $45k token. */
/** `via`: the batch reader for its own two reads (block headers not in `known`, the sender of a trade whose trader no
 *  balance shows). The tape's ingest passes its own lane's (2026-12-09: through the shared lane, a watch step waited
 *  behind every queued background read for a few senders, and the tape stood still with it). */
export type BatchFn = <T>(calls: { method: string; params: unknown }[]) => Promise<T[]>;
export async function tradesOf(token: string, recent: string[], receipts: Receipt[], usdOf: Map<string, { q: Quote; usd: number }>, decimals: number, known?: Map<number, number>, mainPool?: string, via: BatchFn = batch): Promise<LaunchTrade[]> {
  // (`known`: block timestamps already in hand, e.g. the pre-confirmed block's, which no node
  // serves by number yet)
  const blocks = [...new Set(receipts.map((r) => r.block_number).filter((b): b is number => typeof b === "number" && !known?.has(b)))];
  const headers = await via<{ timestamp: number }>(blocks.map((b) => ({ method: "starknet_getBlockWithTxHashes", params: { block_id: { block_number: b } } })));
  const ts = new Map([...(known ?? []), ...blocks.map((b, i) => [b, headers[i]?.timestamp ?? 0] as [number, number])]);

  const trades: LaunchTrade[] = [];
  const unknownTrader: number[] = [];
  for (const [i, h] of recent.entries()) {
    const rc = receipts[i];
    // Every Swapped event of the token in this transaction, merged per side and quote token: an
    // aggregator splitting one sell over 7 routes is one trade, not 7.
    const rows = new Map<string, { side: "buy" | "sell"; tok: bigint; q: bigint; other: { q: Quote; usd: number }; pool: string; main?: { tok: bigint; q: bigint; after?: number }; afters?: Map<string, number> }>();
    for (const e of rc.events) {
      if (!sameAddress(e.from_address, EKUBO.core) || BigInt(e.keys[0]) !== SWAPPED || e.data.length < 16) continue;
      const d = e.data;
      const t0 = snAddress(d[1]), t1 = snAddress(d[2]);
      const tokenIs0 = sameAddress(t0, token);
      if (!tokenIs0 && !sameAddress(t1, token)) continue;
      const other = usdOf.get(tokenIs0 ? t1 : t0);
      if (!other || !(other.usd > 0)) continue; // a pair STARKPad can't price
      // Deltas are the pool's side: positive = paid in, negative = paid out.
      const d0 = i129v(d[12], d[13]), d1 = i129v(d[14], d[15]);
      const [dTok, dQ] = tokenIs0 ? [d0, d1] : [d1, d0];
      if (dTok === 0n || dQ === 0n) continue;
      const side = dTok < 0n ? "buy" : "sell";
      const pool = poolId({ token0: t0, token1: t1, fee: BigInt(d[3]), tickSpacing: Number(BigInt(d[4])), extension: d[5] });
      const k = `${side}:${other.q.address}`;
      const row = rows.get(k) ?? { side, tok: 0n, q: 0n, other, pool };
      row.tok += dTok < 0n ? -dTok : dTok;
      row.q += dQ < 0n ? -dQ : dQ;
      // (every pool's price after its own leg: a real side pool's candles use it, lib/starknet/poolSet.ts chartFills)
      if (d.length >= 18 && !(mainPool && pool === mainPool)) {
        const sq = Number(BigInt(d[16]) + (BigInt(d[17]) << 128n)) / 2 ** 128;
        const raw1per0 = sq * sq;
        if (raw1per0 > 0 && Number.isFinite(raw1per0)) (row.afters ??= new Map()).set(pool, tokenIs0 ? raw1per0 : 1 / raw1per0);
      }
      if (mainPool && pool === mainPool) {
        row.main ??= { tok: 0n, q: 0n };
        row.main.tok += dTok < 0n ? -dTok : dTok;
        row.main.q += dQ < 0n ? -dQ : dQ;
        row.pool = pool;
        // the pool's price after this swap (events run in order: the last one is where it ended)
        if (d.length >= 18) {
          const sq = Number(BigInt(d[16]) + (BigInt(d[17]) << 128n)) / 2 ** 128;
          const raw1per0 = sq * sq;
          if (raw1per0 > 0 && Number.isFinite(raw1per0)) row.main.after = tokenIs0 ? raw1per0 : 1 / raw1per0; // quote per token, raw units
        }
      }
      rows.set(k, row);
    }
    if (!rows.size) continue;
    // Routed THROUGH the token (bought and sold again in the same transaction, e.g. X -> USDC
    // -> Y on USDC's page): nobody traded it, skip.
    const bought = [...rows.values()].filter((r) => r.side === "buy").reduce((s, r) => s + r.tok, 0n);
    const sold = [...rows.values()].filter((r) => r.side === "sell").reduce((s, r) => s + r.tok, 0n);
    if (bought > 0n && sold > 0n) {
      const net = bought > sold ? bought - sold : sold - bought;
      if (net * 50n < (bought > sold ? bought : sold)) continue;
    }
    // The trader: the END wallet whose token balance moved (lib/starknet/realTrader.ts): a relayer, solver, paymaster or
    // router (pump.fun's relayer + DepositPool, AVNU, our router) is never the trader; the row says "via <name>".
    for (const r of rows.values()) {
      // (the receipt's own Transfer events: no extra read of the transaction for its sender)
      const real = realTrader(rc.events, token, r.side, null);
      const trader = real.trader ?? "0x" + "0".padStart(64, "0");
      if (!real.trader) unknownTrader.push(trades.length);
      const tokenAmount = Number(r.tok) / 10 ** decimals;
      const quoteAmount = Number(r.q) / 10 ** r.other.q.decimals;
      const time = ts.get(rc.block_number) ?? 0;
      // In USD at the trade's own time: the quote's price then (STRK moved 20% in a day; trades read
      // later were priced at today's STRK, 20% off the chart's history around them).
      const usd = (await quoteUsdAt(r.other.q, time)) ?? r.other.usd;
      // (the price: the main-pool leg's own when the trade had one, else the blend of its legs)
      const px = r.main && r.main.tok > 0n ? (Number(r.main.q) / 10 ** r.other.q.decimals) / (Number(r.main.tok) / 10 ** decimals) : quoteAmount / tokenAmount;
      // (the pool's price once the swap ended: kept only within 4x of the fill. A swap that runs through a thin range
      // ends at the next initialized tick or its price limit, thousands of times off: 2026-12-07 a $17K token's 15m chart
      // drew a $55M wick from it, the fill itself being sane. lib/chartOutliers.ts)
      const after0 = r.main?.after ? r.main.after * 10 ** (decimals - r.other.q.decimals) * usd : 0;
      const after = after0 > 0 && afterOrFill(px * usd, after0) === after0 ? after0 : 0;
      // (a trade in a pool other than the price pool: its own pool's price after it, for candles only; the header and
      // the live price never move on it: they read `priceAfterUsd`, the price pool's alone)
      const side0 = !r.main && r.afters?.get(r.pool) ? r.afters.get(r.pool)! * 10 ** (decimals - r.other.q.decimals) * usd : 0;
      const sideAfter = side0 > 0 && afterOrFill(px * usd, side0) === side0 ? side0 : 0;
      trades.push({ time, side: r.side, priceUsd: px * usd, tokenAmount, quoteAmount, valueUsd: quoteAmount * usd, trader, txHash: h, pool: r.pool, ...(real.via ? { via: real.via } : {}), ...(after > 0 && Number.isFinite(after) ? { priceAfterUsd: after } : {}), ...(sideAfter > 0 && Number.isFinite(sideAfter) ? { poolAfterUsd: sideAfter } : {}) });
    }
  }
  // No account's balance moved the trade's way (the token passed through a contract): the
  // transaction's sender, read only for those few.
  if (unknownTrader.length) {
    const hs = [...new Set(unknownTrader.map((i) => trades[i].txHash))];
    const bodies = await via<{ sender_address?: string }>(hs.map((h) => ({ method: "starknet_getTransactionByHash", params: { transaction_hash: h } }))).catch(() => []);
    const by = new Map(hs.map((h, i) => [h, bodies[i]?.sender_address]));
    for (const i of unknownTrader) {
      const snd = by.get(trades[i].txHash);
      // (a relayer / router sender is never the trader: the row stays unattributed, "via" it)
      const via = intermediaryName(snd);
      if (snd && !via) trades[i].trader = "0x" + BigInt(snd).toString(16).padStart(64, "0");
      else if (via && !trades[i].via) trades[i].via = via;
    }
  }
  trades.sort((a, b) => a.time - b.time);
  return trades;
}

/**
 * A token's main pool and its quote, for routing: the market read's own answer, kept (it barely
 * changes) in memory for 10 minutes and in the shared store, so a swap quote never waits on a
 * full market read (trades, receipts) the token page already did on some server.
 */
const poolMemo = new Map<string, { at: number; v: { pool: PoolKey; quote: string } }>();
export async function tokenPool(token: string): Promise<{ pool: PoolKey; quote: string } | null> {
  const t = snAddress(token);
  // a token pinned to one pool (lib/starknet/poolPolicy.json, live on chain) routes through it, whatever is deeper
  const pol = await activePolicy(t).catch(() => null);
  if (pol) return { pool: pol.key, quote: pol.quote };
  const hit = poolMemo.get(t);
  if (hit && Date.now() - hit.at < 600_000) return hit.v;
  const key = `starknet:mainpool:v1:${t}`;
  type Stored = { at: number; pool: Omit<PoolKey, "fee"> & { fee: string }; quote: string };
  const stored = hit ? null : await Promise.race([kvLoad<Stored | null>(key, null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
  if (stored?.pool && Date.now() - stored.at < 3_600_000) {
    const v = { pool: { ...stored.pool, fee: BigInt(stored.pool.fee) }, quote: stored.quote };
    poolMemo.set(t, { at: stored.at, v });
    return v;
  }
  // A market read this server already holds; else Ekubo's index (+ Launchy's STRK shapes), the
  // deepest pool by quote TVL (~1 s); else the full market read (pools only its trades reveal,
  // e.g. Launchy's ZEC / strkBTC pairs the index misses: seconds, the first time).
  const held = cache.get(t)?.v;
  const tm = held ?? (await lightPool(t).catch(() => null)) ?? (await tokenMarket(t, EXTRA_QUOTES).catch(() => null));
  if (!tm) return hit?.v ?? null;
  const v = { pool: tm.pool, quote: tm.quote.address };
  poolMemo.set(t, { at: Date.now(), v });
  if (poolMemo.size > 1000) poolMemo.delete(poolMemo.keys().next().value!);
  void kvSave(key, { at: Date.now(), pool: { ...tm.pool, fee: String(tm.pool.fee) }, quote: v.quote }).catch(() => {});
  return v;
}

async function lightPool(token: string): Promise<{ pool: PoolKey; quote: Quote } | null> {
  const quotes = [...CORE_TOKENS.filter((q) => q.symbol !== "USDC.e"), ...EXTRA_QUOTES, ...(await pairQuotesFor(token))].map((q) => ({ address: snAddress(q.address), symbol: q.symbol, decimals: q.decimals })).filter((q) => !sameAddress(q.address, token));
  const rows = await Promise.all(quotes.map(async (q) => {
    const usd = /^USD/.test(q.symbol) ? 1 : await quoteUsd(q.address, q.decimals).catch(() => 0);
    if (!(usd > 0)) return { ok: true, pools: [] as { key: PoolKey; qUsd: number; q: Quote }[] };
    const r = await pairPools(token, q.address, sameAddress(q.address, STRK.address));
    return { ok: r.ok, pools: r.pools.map((p) => ({ key: p.key, q, qUsd: (Number(sameAddress(p.key.token0, token) ? p.tvl1 : p.tvl0) / 10 ** q.decimals) * usd })) };
  }));
  if (rows.some((r) => !r.ok)) return null; // an index read failed: not proof of the deepest pool
  const best = rows.flatMap((r) => r.pools).sort((a, b) => b.qUsd - a.qUsd)[0];
  // Deep enough that no pool only the trades reveal can be the real market (else the full read).
  return best && best.qUsd >= 1_000 ? { pool: best.key, quote: best.q } : null;
}

// ── The token's first block (for holders), found by bisecting block timestamps ───────────────
const firstBlockCache = new LruMap<string, number>(5000); // bounded, LRU (2026-12-07 perf audit)
export async function blockAt(unixSec: number): Promise<number> {
  const tsOf = async (b: number) => (await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: b } })).timestamp;
  let hi = Number(await snRpc<number>("starknet_blockNumber", []));
  let lo = 0;
  let [tLo, tHi] = await Promise.all([tsOf(lo), tsOf(hi)]);
  if (unixSec <= tLo) return 0;
  if (unixSec >= tHi) return hi;
  // Interpolate on timestamps (block times drift, so it converges in a few reads rather than the
  // ~20 of a bisection), with a bisection step whenever a guess barely narrows the range.
  for (let i = 0; i < 24 && hi - lo > 50; i++) {
    const guess = i % 3 === 2 ? Math.floor((lo + hi) / 2) : Math.min(hi - 1, Math.max(lo + 1, Math.round(lo + ((unixSec - tLo) / Math.max(1, tHi - tLo)) * (hi - lo))));
    const t = await tsOf(guess);
    if (t < unixSec) [lo, tLo] = [guess, t];
    else [hi, tHi] = [guess, t];
  }
  return lo;
}
export async function tokenFirstBlock(token: string, createdAtMs?: number): Promise<number> {
  const t = snAddress(token);
  const hit = firstBlockCache.get(t);
  if (hit !== undefined) return hit;
  // It never changes: kept in the shared store, so only the first server ever searches.
  const key = `starknet:firstblock:v1:${t}`;
  const stored = await kvLoad<number | null>(key, null).catch(() => null);
  if (typeof stored === "number") return firstBlockCache.set(t, stored), stored;
  const b = createdAtMs ? Math.max(0, (await blockAt(Math.floor(createdAtMs / 1000) - 600)) - 100) : 0;
  firstBlockCache.set(t, b);
  if (createdAtMs) await kvSave(key, b).catch(() => {});
  return b;
}

/** The last market read that landed for `token`, however old (null when none): what a page shows while a fresh read is
 *  cooled or late (lib/server/terminal.ts). Never starts a read. */
export function tokenMarketCached(token: string): TokenMarket | null {
  return cache.get(snAddress(token))?.v ?? null;
}
