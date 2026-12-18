import "server-only";
import { LruMap } from "@/lib/lruMap";
import { EKUBO, ETH, STRK, USDC, USDT } from "../../starknet/constants";
import { poolKeyFelts, type PoolKey } from "../../starknet/ekubo";
import { fromU256, sameAddress, snAddress } from "../../starknet/encode";
import { configuredPolicy, pathHonours, type PoolPolicy } from "../../starknet/poolPolicy";
import { snCall } from "./rpc";
import { kvLoad, kvSave } from "../kv";

/**
 * The per-token pool policy, on the server (lib/starknet/poolPolicy.ts has the config and the pure rules).
 *
 * SANITY CHECK: a configured pool is applied only once it exists on Ekubo's core (an initialized price) and holds at
 * least POLICY_MIN_QUOTE_USD of its quote token. Until then every path routes and prices exactly as before, and the
 * server log says why ("not live yet"). Once verified it stays applied: a read that fails (RPC down) never switches it
 * off; only a successful read of an empty or missing pool does (logged as an error: the owner pulled the liquidity).
 * The verdict is kept in the shared store: a cold server waits COLD_WAIT_MS at most for its own first check, and when
 * that is slower the stored verdict stands until it answers.
 *
 * COST: one check per pinned token every CHECK_MS while live (2 router quotes + 1 price read, on the shared RPC lane
 * with its node failover), every RETRY_MS while not; nothing per request. Pinned tokens come from the config: a
 * handful at most, and the state map is bounded anyway.
 */
export const POLICY_MIN_QUOTE_USD = 50;
const CHECK_MS = 60_000;
const RETRY_MS = 30_000;
const COLD_WAIT_MS = 2_500;
const LOG_EVERY_MS = 300_000;
const STORE = (id: string) => `starknet:poolpolicy:v1:${id}`;

type Verdict = "live" | "empty" | "unread";
interface State { live: boolean; checkedAt: number; why: string; running: Promise<void> | null; loading: Promise<void> | null; loggedAt: number }
const states = new LruMap<string, State>(64);

const isStable = (a: string) => [USDC.address, USDT.address].some((x) => sameAddress(x, a));

/** The pool's state on chain: live (initialized, quote side >= the floor), empty (read, and not), or unread. */
async function verdictOf(p: PoolPolicy, read: PolicyReads): Promise<{ v: Verdict; why: string }> {
  try {
    const pp = await read.price(p.key);
    const sqrt = fromU256(pp[0] ?? "0x0", pp[1] ?? "0x0");
    if (sqrt === 0n) return { v: "empty", why: "no such pool on Ekubo core" };
    // the quote side's reserve: selling "everything" of the token returns the pool's whole quote side
    const [quoteOut, usd, dec] = await Promise.all([read.drain(p.key, p.token), read.quoteUsd(p.quote), read.decimals(p.quote)]);
    if (!(usd > 0)) return { v: "unread", why: "quote price unread" };
    const qUsd = (Number(quoteOut) / 10 ** dec) * usd;
    if (!(qUsd >= POLICY_MIN_QUOTE_USD)) return { v: "empty", why: `liquidity under the floor ($${qUsd.toFixed(2)} of quote, floor $${POLICY_MIN_QUOTE_USD})` };
    return { v: "live", why: `$${Math.round(qUsd)} of quote` };
  } catch (e) {
    return { v: "unread", why: `read failed: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}

/** The chain reads the check makes (tests pass their own). */
export interface PolicyReads {
  price: (k: PoolKey) => Promise<string[]>;
  drain: (k: PoolKey, tokenIn: string) => Promise<bigint>;
  quoteUsd: (quote: string) => Promise<number>;
  decimals: (token: string) => Promise<number>;
}
const decimalsOf = (a: string) => (sameAddress(a, USDC.address) || sameAddress(a, USDT.address) ? 6 : sameAddress(a, STRK.address) || sameAddress(a, ETH.address) ? 18 : null);
const chainReads: PolicyReads = {
  price: (k) => snCall(EKUBO.core, "get_pool_price", poolKeyFelts(k)),
  drain: async (k, tokenIn) => (await import("./swap")).quoteEkubo(k, tokenIn, 2n ** 96n),
  quoteUsd: async (q) => (isStable(q) ? 1 : (await import("./prices")).quoteUsd(q, decimalsOf(q) ?? 18).catch(() => 0)),
  decimals: async (a) => decimalsOf(a) ?? Number(BigInt((await snCall(a, "decimals"))[0] ?? "0x12")),
};
let reads: PolicyReads = chainReads;
let useStore = true;
/** Tests only: the chain reads, and a clean state (no stored verdict read or written while test reads are in). */
export function __policyTestReads(r: PolicyReads | null): void {
  reads = r ?? chainReads;
  useStore = !r;
  states.clear();
}

function logOnce(st: State, msg: string, level: "warn" | "error" | "log" = "warn"): void {
  if (Date.now() - st.loggedAt < LOG_EVERY_MS) return;
  st.loggedAt = Date.now();
  console[level](msg);
}

async function check(p: PoolPolicy, st: State): Promise<void> {
  const { v, why } = await verdictOf(p, reads);
  st.checkedAt = Date.now();
  if (v === "unread") {
    // (a live policy stays live through a failed read: never back to the old pool on an RPC hiccup)
    st.why = why;
    if (!st.live) logOnce(st, `[pool-policy] ${p.token} pinned pool ${p.id} not checked yet (${why}): routing and pricing as before until it is`);
    return;
  }
  const was = st.live;
  st.live = v === "live";
  st.why = why;
  if (st.live && !was) {
    st.loggedAt = 0;
    console.log(`[pool-policy] ${p.token} pinned to pool ${p.id} (${why}): every route and the price now use it`);
  } else if (!st.live && was) {
    st.loggedAt = Date.now();
    console.error(`[pool-policy] ${p.token} pinned pool ${p.id} read EMPTY (${why}): falling back to the token's other pools`);
  } else if (!st.live) logOnce(st, `[pool-policy] ${p.token} pinned pool ${p.id} not live yet (${why}): routing and pricing as before`);
  if (useStore && (st.live !== was || st.live)) void kvSave(STORE(p.id), { at: Date.now(), live: st.live }).catch(() => {});
}

function kick(p: PoolPolicy, st: State): Promise<void> {
  if (!st.running) st.running = check(p, st).finally(() => { st.running = null; });
  return st.running;
}

/** The token's policy when it is live (configured AND verified on chain), else null: route and price as before.
 *  Never slow: a checked state answers at once and is re-checked behind. A cold server waits COLD_WAIT_MS at most for
 *  its first check; a check that has not answered by then leaves the stored verdict (another server's, or from before
 *  a restart) in force, so a slow node never sends a pinned token's trades back to its other pools. */
export async function activePolicy(token: string): Promise<PoolPolicy | null> {
  const p = configuredPolicy(token);
  if (!p) return null;
  let st = states.get(p.id);
  if (!st) states.set(p.id, (st = { live: false, checkedAt: 0, why: "", running: null, loading: null, loggedAt: 0 }));
  // the shared store's verdict (another server's, or from before a restart), read once per process: in force until
  // this server's own first check answers
  const s0 = st;
  s0.loading ??= useStore
    ? Promise.race([kvLoad<{ at: number; live: boolean } | null>(STORE(p.id), null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))])
      .then((stored) => { if (stored?.live && Date.now() - stored.at < 24 * 3_600_000 && !s0.checkedAt) s0.live = true; })
    : Promise.resolve();
  await s0.loading;
  const due = Date.now() - st.checkedAt > (st.live ? CHECK_MS : RETRY_MS);
  if (due) {
    const run = kick(p, st);
    if (!st.checkedAt) await Promise.race([run, new Promise((r) => setTimeout(r, COLD_WAIT_MS))]);
  }
  if (!st.live && st.checkedAt === 0) logOnce(st, `[pool-policy] ${p.token} pinned pool ${p.id} unchecked (cold read slower than ${COLD_WAIT_MS} ms): routing as before for now`);
  return st.live ? p : null;
}

/** For the ops view: every configured policy and its state. */
export function policyStates(): { id: string; live: boolean; checkedAt: number; why: string }[] {
  return [...states.entries()].map(([id, s]) => ({ id, live: s.live, checkedAt: s.checkedAt, why: s.why }));
}

/** The live policies of a swap's two tokens; null when neither is pinned (the planner then runs exactly as before). */
export async function swapPolicy(sellA: string, buyA: string): Promise<PoolPolicy[] | null> {
  const [a, b] = await Promise.all([activePolicy(sellA).catch(() => null), activePolicy(buyA).catch(() => null)]);
  const pinned = [a, b].filter((x): x is PoolPolicy => !!x);
  return pinned.length ? pinned : null;
}

/** The hubs a payer's token may cross to reach a pinned pool's quote (never a pinned token). */
const HUBS = [USDC.address, STRK.address, ETH.address];

/** The planner's route for a swap with a pinned token: its leg through the pinned pool ONLY, the rest (a payer's USDC to
 *  STRK, say) through the best Ekubo pools, all in one multihop swap. `out` 0 = the pools answered and can't fill it
 *  (`path` empty: no Ekubo path to the pinned pool's pair at all). A read that fails throws: the planner then says
 *  "couldn't reach Starknet" and the box retries. Never another pool for the pinned leg, never an aggregator. */
export async function policyRoute(pinned: readonly PoolPolicy[], sellIn: string, buyIn: string, amountIn: bigint): Promise<{ path: PoolKey[]; out: bigint }> {
  const none = { path: [] as PoolKey[], out: 0n };
  const sellA = snAddress(sellIn), buyA = snAddress(buyIn);
  if (!sellA || !buyA || amountIn <= 0n) return none;
  const S = await import("./swap");
  const sp = pinned.find((p) => p.token === sellA) ?? null;
  const bp = pinned.find((p) => p.token === buyA) ?? null;
  const path: PoolKey[] = [];
  let from = sellA, amt = amountIn;
  if (sp) {
    path.push(sp.key);
    if (sameAddress(sp.quote, buyA)) return { path, out: await S.quoteEkubo(sp.key, sellA, amountIn) };
    from = sp.quote;
    amt = await S.quoteEkubo(sp.key, sellA, amountIn);
    if (amt <= 0n) return { path, out: 0n };
  }
  const to = bp ? bp.quote : buyA;
  if (!sameAddress(from, to)) {
    const mid = await hubPath(S, from, to, amt, pinned);
    if (!mid) return none;
    path.push(...mid);
  }
  if (bp) path.push(bp.key);
  if (!path.length || !pathHonours(path, pinned)) return none;
  const out = path.length === 1 ? await S.quoteEkubo(path[0], sellA, amountIn) : await S.quoteMultihop(path, sellA, amountIn);
  return { path, out };
}

type SwapMod = { bestEkuboPool: (a: string, b: string, amountIn: bigint) => Promise<{ key: PoolKey; out: bigint } | null> };
/** The best Ekubo path between two unpinned tokens: one pool, or two through a hub. No pinned token is ever crossed. */
async function hubPath(S: SwapMod, a: string, b: string, amountIn: bigint, pinned: readonly PoolPolicy[]): Promise<PoolKey[] | null> {
  const ok = (k: PoolKey | undefined) => !!k && pathHonours([k], pinned) && !pinned.some((p) => sameAddress(p.token, k.token0) || sameAddress(p.token, k.token1));
  const direct = await S.bestEkuboPool(a, b, amountIn);
  const hubs = HUBS.filter((h) => !sameAddress(h, a) && !sameAddress(h, b) && !pinned.some((p) => sameAddress(p.token, h)));
  const via = await Promise.all(hubs.map(async (h) => {
    const p1 = await S.bestEkuboPool(a, h, amountIn);
    if (!p1 || !ok(p1.key)) return null;
    const p2 = await S.bestEkuboPool(h, b, p1.out);
    return p2 && ok(p2.key) ? { path: [p1.key, p2.key], out: p2.out } : null;
  }));
  const opts = [direct && ok(direct.key) ? { path: [direct.key], out: direct.out } : null, ...via].filter((x): x is { path: PoolKey[]; out: bigint } => !!x && x.out > 0n);
  return opts.sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0]?.path ?? null;
}

/** The planner's answer when a pinned pool can't be quoted: said plainly, a 503 (the API plans once more, the swap box
 *  retries: lib/starknet/quoteRetry.ts reads "couldn't reach Starknet"). Never a fall back to another pool. */
export const policyUnquoted = (symbol: string) =>
  Object.assign(new Error(`couldn't reach Starknet to price ${symbol || "this token"}'s pool right now - retrying`), { status: 503, expose: true, policy: true });

/** A route estimate for the bridge planner's arrival swap (lib/server/starknet/router.ts): null when neither token is
 *  pinned (the aggregator quote as before), else the pinned route's output (0 = no quote right now), never an aggregator. */
export async function policyQuoteOut(sell: string, buy: string, amountIn: bigint): Promise<{ out: bigint; venue: "Ekubo" } | null> {
  const pinned = await swapPolicy(sell, buy);
  if (!pinned) return null;
  const r = await policyRoute(pinned, sell, buy, amountIn).catch(() => null);
  return { out: r?.out ?? 0n, venue: "Ekubo" };
}
