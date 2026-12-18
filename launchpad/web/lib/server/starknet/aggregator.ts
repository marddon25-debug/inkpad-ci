import "server-only";
import { CORE_TOKENS, EKUBO, ETH, STRK, USDC, USDC_E, USDT } from "../../starknet/constants";
import { poolKeyFelts, type PoolKey } from "../../starknet/ekubo";
import { hexFelt, i129, sameAddress, snAddress, u256 } from "../../starknet/encode";
import { allocate, amountsOf, fitCurve, MAX_HOPS, MAX_PATHS, v2Out, VENUE_LABEL, type Curve, type RouterHop, type RouterPath, type VenueName } from "../../starknet/aggregator";
import { ekuboPairPools } from "./ekuboPools";
import { AVNU_API, quoteUsd } from "./prices";
import { avnuFetch } from "./avnuGate";
import { isRateLimit, rpcSlot, selector, snNodeRefused, snRpc, starknetNodes, StarknetRpcError } from "./rpc";

/**
 * The StarkPad Router's pathfinder: every venue's pools for the pair and through hub tokens, each
 * path's output CURVE sampled at 1/20ths of the input (batched starknet_call: pool math on chain,
 * Uniswap V2 math locally from reserves), then the input split greedily by marginal output, net of
 * each path's gas (lib/starknet/aggregator.ts allocate). AVNU is one more path (its own quotes at
 * quarter sizes), used only beside paths that do not touch the pools it routes through.
 *
 * Why it beats Ekubo's own routing: Ekubo's quoter only sees Ekubo's indexed pools; this also
 * splits into Nostra, JediSwap v1 and 10KSwap (≈$1M of ETH/USDC.e alone, measured 2026-10-15),
 * Launchy/launch pools the index misses, and AVNU's other sources (PMMs, CL forks) — and never
 * pays AVNU's 0.1% on a leg that a pool fills directly.
 */

/** Split granularity on the fitted curves (free: no calls). */
const CHUNKS = 40;
/** Paths quoted per swap (the best by full-size fill), and pools tried per leg of a hub path. */
const MAX_CANDIDATE_PATHS = 8;
/** The refinement round runs only when the plan got this far within this long. */
const REFINE_BEFORE_MS = 2_000;
/** Ekubo's and AVNU's quote APIs: a slower answer is left out. */
const OUTSIDE_QUOTE_MS = 900;
/** A mix is verified only when its fitted output beats the best single candidate by this much. */
const MIX_MIN_GAIN_BPS = 2n;
/** l2 gas a hop costs inside the router (measured on the fork: an Ekubo hop ~6–9M, a pair ~4–6M,
 *  AVNU ~10M plus its own route), and what one more path adds besides its hops. */
const HOP_L2: Record<VenueName, bigint> = { ekubo: 8_000_000n, nostra: 6_000_000n, jediV1: 6_000_000n, tenK: 6_000_000n, avnu: 14_000_000n };
const PATH_L2 = 2_000_000n;
const V2_FEE_BPS = 30n; // JediSwap v1 and 10KSwap: 0.3%
/** Hub tokens for two-hop paths: where Starknet's liquidity is (USDC.e: the JediSwap/10KSwap ETH pairs). */
const HUBS = [STRK, ETH, USDC, USDC_E, USDT].map((t) => t.address);

const JEDI_V1_FACTORY = "0x00dad44c139a476c7a17fc8141e6db680e9abc9f56fe249a105094c44382c2fd";
const TENK_FACTORY = "0x01c0a36e26a8f822e0d81f20a5a562b16a8f8a3dfd99801367dd2aea8f1a87a2";
const NOSTRA_FACTORY = "0x02a93ef8c7679a5f9b1fcf7286a6e1cadf2e9192be4bcb5cb2d1b39062697527";
const MIN_LIMIT = 18446748437148339061n;
const MAX_LIMIT = 6277100250585753475930931601400621808602321654880405518632n;

type Call = { to: string; entry: string; calldata: string[] };

/**
 * Many starknet_call as JSON-RPC batches. Unlike market.ts batch(), a call the CHAIN refuses (a
 * pool that does not exist, a quote that reverts) is an answer: null. A busy node's refusal is
 * retried with backoff. Batch size matters (measured 2026-10-15): publicnode answers 30 calls in
 * ~90 ms but refuses 100 with HTTP 429; zan's keyless tier refuses even 30 ("cu limit"), so it
 * gets 5 at a time.
 */
const BATCH_SIZE = (node: string) => (/zan\.top/.test(node) ? 5 : 25);
const BATCH_PARALLEL = 4;
const FAST_BATCH = 3;
const FAST_PARALLEL = 12;
const HEDGE_MS = 300;
/**
 * Nodes for batched reads, best first. Keyless publicnode sustains only ~15 calls/s after a ~50-call
 * burst (measured 2026-10-15: 13 of 20 sequential 25-call batches refused), so it comes last;
 * Cartridge (~0.3 s per 25-call batch) and the Alchemy demo endpoint (~1 s) took 8 parallel
 * 25-call batches with no refusal. A configured
 * node (STARKNET_RPC_URL) leads, and a local fork is used alone (rpc.ts starknetNodes()).
 */
// (Cartridge removed 2026-12-06: its public endpoint answers 401 now)
const BATCH_NODES = ["https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo"];
function readNodes(): string[] {
  const base = starknetNodes();
  if (base.length === 1 && /^http:\/\//.test(base[0])) return base; // a local fork: never mix with mainnet
  const env = /^https:\/\//.test(process.env.STARKNET_RPC_URL?.trim() ?? "") ? [process.env.STARKNET_RPC_URL!.trim()] : [];
  return [...env, ...BATCH_NODES, ...base].filter((n, i, all) => all.indexOf(n) === i);
}

export async function callMany(calls: Call[], block: string = "latest"): Promise<(string[] | null)[]> {
  const out: (string[] | null | undefined)[] = calls.map(() => undefined);
  const req = (c: Call) => ({ method: "starknet_call", params: { request: { contract_address: hexFelt(BigInt(c.to)), entry_point_selector: selector(c.entry), calldata: c.calldata.map((x) => hexFelt(BigInt(x))) }, block_id: block } });
  const send = async (node: string, part: number[]): Promise<boolean> => {
    const t0 = Date.now();
    for (let attempt = 0; attempt < 4; attempt++) {
      let limited = false;
      try {
        const r = await rpcSlot(() => fetch(node, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify(part.map((k) => ({ jsonrpc: "2.0", id: k, ...req(calls[k]) }))), signal: AbortSignal.timeout(12_000) }));
        if (r.status === 429) (limited = true), snNodeRefused(node);
        const j = (await r.json().catch(() => null)) as { id: number; result?: string[]; error?: { code?: number; message?: string } }[] | null;
        if (Array.isArray(j)) {
          for (const x of j) {
            if (!x || out[x.id] !== undefined) continue;
            if (Array.isArray(x.result)) out[x.id] = x.result;
            else if (x.error && isRateLimit(x.error)) limited = true;
            else if (x.error) out[x.id] = null;
          }
        }
      } catch {
        return false; // unreachable / timed out: the next node
      }
      if (process.env.ROUTER_DEBUG === "2") console.log(`[router]     ${new URL(node).host} ${part.length} calls attempt ${attempt}: ${part.filter((k) => out[k] !== undefined).length} answered${limited ? " (rate limited)" : ""} ${Date.now() - t0}ms`);
      if (part.every((k) => out[k] !== undefined)) return true;
      if (!limited) return false;
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt + Math.random() * 300));
    }
    return false;
  };
  // First pass: small batches, all at once, spread over the fast nodes. A node runs the calls of
  // one batch one after another (12 Ekubo quotes: 0.6-2.4 s as one batch, ~0.2 s as 4×3 in
  // parallel, measured 2026-10-15), so parallel small batches are what makes a plan quick.
  const fast = readNodes().filter((n) => !/zan\.top|publicnode/.test(n));
  if (fast.length && calls.length > 1) {
    const parts: number[][] = [];
    for (let i = 0; i < calls.length; i += FAST_BATCH) parts.push(calls.map((_, k) => k).slice(i, i + FAST_BATCH));
    // Hedged: a batch not answered within HEDGE_MS also goes to the next node; the first full answer
    // wins. Most 3-call batches take 80-250 ms, but one in a few took 1-2.4 s (measured), and a
    // round waits for its slowest batch.
    const hedged = (part: number[], n: number) => new Promise<void>((done) => {
      let open = 0, over = false;
      const finish = () => { if (!over && (part.every((k) => out[k] !== undefined) || open === 0)) { over = true; done(); } };
      const go = (node: string) => { open++; void send(node, part).finally(() => { open--; finish(); }); };
      go(fast[n % fast.length]);
      if (fast.length > 1) setTimeout(() => { if (!over) go(fast[(n + 1) % fast.length]); }, HEDGE_MS);
    });
    for (let i = 0; i < parts.length; i += FAST_PARALLEL) {
      await Promise.all(parts.slice(i, i + FAST_PARALLEL).map((part, j) => hedged(part, i + j)));
    }
  }
  for (const node of readNodes()) {
    const pending = calls.map((_, i) => i).filter((k) => out[k] === undefined);
    if (!pending.length) break;
    const size = BATCH_SIZE(node);
    const parts: number[][] = [];
    for (let i = 0; i < pending.length; i += size) parts.push(pending.slice(i, i + size));
    for (let i = 0; i < parts.length; i += BATCH_PARALLEL) await Promise.all(parts.slice(i, i + BATCH_PARALLEL).map((part) => send(node, part)));
  }
  const left = calls.map((_, i) => i).filter((k) => out[k] === undefined);
  if (left.length > 16) throw Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503, expose: true });
  await Promise.all(left.map(async (k) => {
    try {
      out[k] = await snRpc<string[]>("starknet_call", req(calls[k]).params);
    } catch (e) {
      out[k] = e instanceof StarknetRpcError ? null : undefined;
    }
  }));
  if (out.some((x) => x === undefined)) throw Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503, expose: true });
  return out as (string[] | null)[];
}

/** One way to trade tokenIn for tokenOut in one pool, with how to quote it. */
interface Edge {
  venue: Exclude<VenueName, "avnu">;
  id: string;
  label: string;
  tokenIn: string;
  tokenOut: string;
  pool: string;
  params: string[];
  q: { kind: "ekubo"; key: PoolKey } | { kind: "nostra"; pair: string; firstIn: boolean } | { kind: "v2"; rIn: bigint; rOut: bigint };
}

const pairId = (a: string, b: string) => (BigInt(a) < BigInt(b) ? `${BigInt(a).toString(16)}-${BigInt(b).toString(16)}` : `${BigInt(b).toString(16)}-${BigInt(a).toString(16)}`);
const pct = (fee: bigint) => `${Math.round((Number(fee) / 2 ** 128) * 1e6) / 1e4}%`;

/** The quote call of one edge at `amount`, or null when it is priced locally. */
function quoteCall(e: Edge, amount: bigint): Call | null {
  if (e.q.kind === "ekubo") {
    const limit = sameAddress(e.tokenIn, e.q.key.token0) ? MIN_LIMIT : MAX_LIMIT;
    return { to: EKUBO.router, entry: "quote_swap", calldata: [...poolKeyFelts(e.q.key), ...u256(limit), "0x0", hexFelt(BigInt(e.tokenIn)), ...i129(amount)] };
  }
  if (e.q.kind === "nostra") return { to: e.q.pair, entry: "out_given_in", calldata: [...u256(amount), e.q.firstIn ? "0x1" : "0x0"] };
  return null;
}

/** Output of an edge from its quote answer; 0 when it cannot fill ALL of `amount` (the router
 *  refuses partial Ekubo fills). */
function readQuote(e: Edge, amount: bigint, res: string[] | null): bigint {
  if (amount <= 0n) return 0n;
  if (e.q.kind === "v2") return v2Out(amount, e.q.rIn, e.q.rOut, V2_FEE_BPS);
  if (!res) return 0n;
  if (e.q.kind === "nostra") return BigInt(res[0] ?? 0) + (BigInt(res[1] ?? 0) << 128n);
  const a0 = BigInt(res[0]) * (BigInt(res[1]) ? -1n : 1n);
  const a1 = BigInt(res[2]) * (BigInt(res[3]) ? -1n : 1n);
  const in0 = sameAddress(e.tokenIn, e.q.key.token0);
  const spent = in0 ? a0 : a1;
  const got = in0 ? -a1 : -a0;
  return spent === amount && got > 0n ? got : 0n;
}

/** Quote many (edge, amount) at once; one batch. */
async function quoteEdges(items: { e: Edge; amount: bigint }[]): Promise<bigint[]> {
  const calls: Call[] = [];
  const at: number[] = [];
  for (const it of items) {
    const c = it.amount > 0n ? quoteCall(it.e, it.amount) : null;
    at.push(c ? calls.length : -1);
    if (c) calls.push(c);
  }
  const res = calls.length ? await callMany(calls) : [];
  return items.map((it, i) => readQuote(it.e, it.amount, at[i] >= 0 ? res[at[i]] : null));
}

/** A path in quoting segments: consecutive Ekubo hops are ONE quote_multihop_swap call. */
type Segment = { kind: "ekubo"; edges: Edge[] } | { kind: "one"; edge: Edge };
function segments(path: Edge[]): Segment[] {
  const out: Segment[] = [];
  for (const e of path) {
    const last = out[out.length - 1];
    if (e.q.kind === "ekubo" && last?.kind === "ekubo") last.edges.push(e);
    else out.push(e.q.kind === "ekubo" ? { kind: "ekubo", edges: [e] } : { kind: "one", edge: e });
  }
  return out;
}

function segmentCall(seg: Segment, amount: bigint): Call | null {
  if (seg.kind === "one" || seg.edges.length === 1) return quoteCall(seg.kind === "one" ? seg.edge : seg.edges[0], amount);
  const nodes = seg.edges.flatMap((e) => e.params); // pool key, limit, skip_ahead = a RouteNode
  return { to: EKUBO.router, entry: "quote_multihop_swap", calldata: [hexFelt(seg.edges.length), ...nodes, hexFelt(BigInt(seg.edges[0].tokenIn)), ...i129(amount)] };
}

/** A multihop answer: every hop must take exactly what the hop before it gave (no partial fill). */
function readSegment(seg: Segment, amount: bigint, res: string[] | null): bigint {
  if (seg.kind === "one" || seg.edges.length === 1) return readQuote(seg.kind === "one" ? seg.edge : seg.edges[0], amount, res);
  if (!res || Number(BigInt(res[0])) !== seg.edges.length) return 0n;
  let carry = amount;
  for (let h = 0; h < seg.edges.length; h++) {
    const e = seg.edges[h];
    if (e.q.kind !== "ekubo") return 0n;
    const b = 1 + h * 4;
    const a0 = BigInt(res[b]) * (BigInt(res[b + 1]) ? -1n : 1n);
    const a1 = BigInt(res[b + 2]) * (BigInt(res[b + 3]) ? -1n : 1n);
    const in0 = sameAddress(e.tokenIn, e.q.key.token0);
    const spent = in0 ? a0 : a1, got = in0 ? -a1 : -a0;
    if (spent !== carry || got <= 0n) return 0n;
    carry = got;
  }
  return carry;
}

/** Quote whole paths at many sizes: one batch round per segment depth. */
async function quotePaths(items: { path: Edge[]; amount: bigint }[]): Promise<bigint[]> {
  const segs = items.map((x) => segments(x.path));
  let amounts = items.map((x) => x.amount);
  const depth = Math.max(0, ...segs.map((s) => s.length));
  for (let d = 0; d < depth; d++) {
    const calls: Call[] = [];
    const at = items.map((_, i) => {
      if (d >= segs[i].length || amounts[i] <= 0n) return -2;
      const c = segmentCall(segs[i][d], amounts[i]);
      if (!c) return -1;
      calls.push(c);
      return calls.length - 1;
    });
    const t = Date.now();
    const res = calls.length ? await callMany(calls) : [];
    if (process.env.ROUTER_DEBUG) console.log(`[router]   quote round ${d}: ${calls.length} calls ${Date.now() - t}ms`);
    amounts = amounts.map((amt, i) => (at[i] === -2 ? (d >= segs[i].length ? amt : 0n) : readSegment(segs[i][d], amt, at[i] >= 0 ? res[at[i]] : null)));
  }
  return amounts;
}

// --- discovery -------------------------------------------------------------------------------

const memo = new Map<string, { at: number; v: unknown }>();
async function cached<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v as T;
  const v = await f();
  memo.set(key, { at: Date.now(), v });
  if (memo.size > 2000) memo.delete(memo.keys().next().value!);
  return v;
}

/** Every Nostra pair and its two tokens (the factory's list; a pair is created rarely). */
async function nostraPairs(): Promise<{ pair: string; t0: string; t1: string }[]> {
  return cached("nostra:pairs", 10 * 60_000, async () => {
    const [list] = await callMany([{ to: NOSTRA_FACTORY, entry: "all_pairs", calldata: [] }]);
    if (!list) return [];
    const pairs = list.slice(1).map((p) => snAddress(p));
    const toks = await callMany(pairs.flatMap((p) => [{ to: p, entry: "token_0", calldata: [] }, { to: p, entry: "token_1", calldata: [] }]));
    return pairs.flatMap((pair, i) => (toks[2 * i] && toks[2 * i + 1] ? [{ pair, t0: snAddress(toks[2 * i]![0]), t1: snAddress(toks[2 * i + 1]![0]) }] : []));
  });
}

const V2_FACTORIES = [
  { venue: "jediV1" as const, factory: JEDI_V1_FACTORY, getPair: "get_pair", reserves: "get_reserves" },
  { venue: "tenK" as const, factory: TENK_FACTORY, getPair: "getPair", reserves: "getReserves" },
];
/** Pair addresses of every V2 factory for every pair: remembered 10 minutes, the rest in ONE batch. */
const v2Known = new Map<string, { at: number; pair: string | null }>();
async function v2Pairs(pairs: [string, string][]): Promise<Map<string, string | null>> {
  const want: { key: string; f: (typeof V2_FACTORIES)[number]; a: string; b: string }[] = [];
  const out = new Map<string, string | null>();
  for (const [a, b] of pairs) for (const f of V2_FACTORIES) {
    const key = `${f.venue}:${pairId(a, b)}`;
    const hit = v2Known.get(key);
    if (hit && Date.now() - hit.at < 10 * 60_000) out.set(key, hit.pair);
    else if (!want.some((w) => w.key === key)) want.push({ key, f, a, b });
  }
  if (want.length) {
    const res = await callMany(want.map((w) => ({ to: w.f.factory, entry: w.f.getPair, calldata: [w.a, w.b] })));
    want.forEach((w, i) => {
      const pair = res[i] && BigInt(res[i]![0]) !== 0n ? snAddress(res[i]![0]) : null;
      v2Known.set(w.key, { at: Date.now(), pair });
      out.set(w.key, pair);
    });
  }
  return out;
}

/**
 * Every pool trading a for b, for many pairs at once, on every venue the router speaks: Ekubo's
 * index (plus launch/Launchy shapes when a side is not a major), Nostra's list, the V2 factories,
 * with fresh V2 reserves (one batch for all).
 */
async function discover(pairs: [string, string][]): Promise<Edge[][]> {
  const core = (t: string) => CORE_TOKENS.some((c) => sameAddress(c.address, t));
  const [ekubo, nostra, v2] = await Promise.all([
    Promise.all(pairs.map(([a, b]) => ekuboPairPools(a, b, { shapes: !(core(a) && core(b)) }).catch(() => [] as PoolKey[]))),
    nostraPairs().catch(() => [] as { pair: string; t0: string; t1: string }[]),
    v2Pairs(pairs).catch(() => new Map<string, string | null>()),
  ]);
  const v2List = pairs.flatMap(([a, b], p) => V2_FACTORIES.flatMap((f) => {
    const pair = v2.get(`${f.venue}:${pairId(a, b)}`);
    return pair ? [{ p, a, b, f, pair }] : [];
  }));
  const reads = v2List.length ? await callMany(v2List.flatMap((x) => [{ to: x.pair, entry: "token0", calldata: [] }, { to: x.pair, entry: x.f.reserves, calldata: [] }])) : [];
  return pairs.map(([a, b], p) => {
    const edges: Edge[] = ekubo[p].map((k) => ({
      venue: "ekubo", id: `ekubo:${pairId(k.token0, k.token1)}:${BigInt(k.fee).toString(16)}:${k.tickSpacing}:${BigInt(k.extension).toString(16)}`,
      label: `Ekubo ${pct(BigInt(k.fee))}`, tokenIn: a, tokenOut: b, pool: "0x0",
      params: [...poolKeyFelts(k), ...u256(sameAddress(a, k.token0) ? MIN_LIMIT : MAX_LIMIT), "0x0"], q: { kind: "ekubo", key: k },
    }));
    for (const x of nostra) {
      if (!((sameAddress(x.t0, a) && sameAddress(x.t1, b)) || (sameAddress(x.t0, b) && sameAddress(x.t1, a)))) continue;
      edges.push({ venue: "nostra", id: `nostra:${BigInt(x.pair).toString(16)}`, label: "Nostra", tokenIn: a, tokenOut: b, pool: x.pair, params: [], q: { kind: "nostra", pair: x.pair, firstIn: sameAddress(x.t0, a) } });
    }
    v2List.forEach((x, i) => {
      if (x.p !== p) return;
      const t0 = reads[2 * i], r = reads[2 * i + 1];
      if (!t0 || !r) return;
      // JediSwap: (u256, u256, ts); 10KSwap: (felt, felt, ts).
      const [r0, r1] = x.f.venue === "jediV1" ? [BigInt(r[0]) + (BigInt(r[1]) << 128n), BigInt(r[2]) + (BigInt(r[3]) << 128n)] : [BigInt(r[0]), BigInt(r[1])];
      const aIs0 = sameAddress(t0[0], a);
      edges.push({ venue: x.f.venue, id: `${x.f.venue}:${BigInt(x.pair).toString(16)}`, label: VENUE_LABEL[x.f.venue], tokenIn: a, tokenOut: b, pool: x.pair, params: [hexFelt(V2_FEE_BPS)], q: { kind: "v2", rIn: aIs0 ? r0 : r1, rOut: aIs0 ? r1 : r0 } });
    });
    return edges;
  });
}

// --- AVNU as a path ------------------------------------------------------------------------------

const AVNU_NAMES: Record<string, VenueName> = { ekubo: "ekubo", nostra: "nostra", nostraswap: "nostra", jediswap: "jediV1", "10kswap": "tenK" };

interface AvnuQuote { quoteId: string; buyAmount: bigint; pools: string[] }

async function avnuQuote(sell: string, buy: string, amount: bigint, taker: string): Promise<AvnuQuote | null> {
  const q = new URLSearchParams({ sellTokenAddress: sell, buyTokenAddress: buy, sellAmount: "0x" + amount.toString(16), takerAddress: taker, size: "1" });
  const r = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", signal: AbortSignal.timeout(6_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  const best = Array.isArray(j) ? j[0] : null;
  if (!best?.quoteId) return null;
  // The liquidity it touches, by venue and pair: a direct path on the same venue/pair conflicts.
  const pools: string[] = [];
  const walk = (routes: { name?: string; sellTokenAddress?: string; buyTokenAddress?: string; routes?: unknown[] }[]) => {
    for (const x of routes ?? []) {
      const v = AVNU_NAMES[String(x.name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")];
      if (v && x.sellTokenAddress && x.buyTokenAddress) pools.push(`${v}~${pairId(x.sellTokenAddress, x.buyTokenAddress)}`);
      if (Array.isArray(x.routes)) walk(x.routes as typeof routes);
    }
  };
  walk(best.routes ?? []);
  return { quoteId: best.quoteId, buyAmount: BigInt(best.buyAmount ?? 0), pools };
}

/** AVNU's routes for multi_route_swap, built for the ROUTER as taker and checked: its own swap
 *  call, the exact sell/buy tokens and amount. Returns the Array<Route> felts (length first). */
async function avnuRoutes(quoteId: string, router: string, sell: string, buy: string, amount: bigint): Promise<string[] | null> {
  const r = await avnuFetch(`${AVNU_API}/swap/v3/build`, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ quoteId, takerAddress: router, slippage: 0.05, includeApprove: false }), signal: AbortSignal.timeout(8_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  const call = (j?.calls ?? []).find((c: { entrypoint?: string }) => c.entrypoint === "multi_route_swap");
  if (!call || !Array.isArray(call.calldata) || call.calldata.length < 12) return null;
  const d = (call.calldata as string[]).map((x) => BigInt(x));
  // sell, amount(2), buy, buy_amount(2), min(2), beneficiary, fee bps, fee recipient, routes…
  if (d[0] !== BigInt(sell) || d[1] + (d[2] << 128n) !== amount || d[3] !== BigInt(buy)) return null;
  return d.slice(11).map((x) => hexFelt(x));
}

// --- the plan ------------------------------------------------------------------------------------

export interface RouterPlan {
  paths: RouterPath[];
  /** The sum of the paths' exact quotes at their exact amounts. */
  expected: bigint;
  /** "62% Ekubo 0.05% + 38% Nostra → Ekubo 0.05%" */
  label: string;
  /** Paths priced (AVNU counted as one). */
  considered: number;
}

const percentOf = (part: bigint, whole: bigint) => Math.round(Number((part * 1000n) / whole) / 10);

// --- Ekubo's own routing, as a candidate ---------------------------------------------------------

const EKUBO_QUOTER = "https://prod-api-quoter.ekubo.org/23448594291968334";

/** Ekubo's best split for `amount` (its quoter: every Ekubo pool, up to 8 splits, multi-hop), as
 *  router paths. The quoter's per-hop price limits are dropped: the router fills each hop fully or
 *  reverts, and the total floor protects the price. */
async function ekuboSplit(sell: string, buy: string, amount: bigint): Promise<{ total: bigint; paths: { amount: bigint; path: Edge[] }[]; priceImpact: number | null } | null> {
  const r = await fetch(`${EKUBO_QUOTER}/${amount}/${sell}/${buy}`, { cache: "no-store", signal: AbortSignal.timeout(5_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!j?.splits?.length || !(BigInt(j.total_calculated ?? 0) > 0n)) return null;
  const paths: { amount: bigint; path: Edge[] }[] = [];
  for (const sp of j.splits as { amount_specified: string; route: { pool_key: { token0: string; token1: string; fee: string; tick_spacing: number; extension: string } }[] }[]) {
    let t = sell;
    const path: Edge[] = [];
    for (const node of sp.route) {
      const k: PoolKey = { token0: snAddress(node.pool_key.token0), token1: snAddress(node.pool_key.token1), fee: BigInt(node.pool_key.fee), tickSpacing: Number(node.pool_key.tick_spacing), extension: "0x" + BigInt(node.pool_key.extension).toString(16) };
      const out = sameAddress(t, k.token0) ? k.token1 : sameAddress(t, k.token1) ? k.token0 : null;
      if (!out) return null;
      path.push(ekuboEdge(k, t, out));
      t = out;
    }
    if (!sameAddress(t, buy) || !path.length || path.length > MAX_HOPS) return null;
    paths.push({ amount: BigInt(sp.amount_specified), path });
  }
  if (paths.reduce((s, p) => s + p.amount, 0n) !== amount) return null;
  const pi = Number(j.price_impact);
  return { total: BigInt(j.total_calculated), paths, priceImpact: Number.isFinite(pi) && pi >= 0 && pi < 1 ? pi : null };
}

function ekuboEdge(k: PoolKey, a: string, b: string): Edge {
  return {
    venue: "ekubo", id: `ekubo:${pairId(k.token0, k.token1)}:${BigInt(k.fee).toString(16)}:${k.tickSpacing}:${BigInt(k.extension).toString(16)}`,
    label: `Ekubo ${pct(BigInt(k.fee))}`, tokenIn: a, tokenOut: b, pool: "0x0",
    params: [...poolKeyFelts(k), ...u256(sameAddress(a, k.token0) ? MIN_LIMIT : MAX_LIMIT), "0x0"], q: { kind: "ekubo", key: k },
  };
}

/** Ekubo's best split as router paths (for EKUBO'S OWN router, or ours): what the Ekubo app itself
 *  would do, from its quoter in one HTTP call (~0.7 s, measured). */
/** `priceImpact`: Ekubo's own measure of the split against its paths' mid price (0.0052 = 0.52%). */
export async function ekuboRouted(sell: string, buy: string, amountIn: bigint): Promise<{ paths: RouterPath[]; expected: bigint; label: string; priceImpact: number | null } | null> {
  const sp = await ekuboSplit(snAddress(sell), snAddress(buy), amountIn).catch(() => null);
  if (!sp) return null;
  return {
    paths: sp.paths.map((p) => ({ amountIn: p.amount, hops: p.path.map((e) => ({ venue: e.venue, pool: e.pool, tokenIn: e.tokenIn, tokenOut: e.tokenOut, params: e.params, id: e.id, label: e.label })) })),
    expected: sp.total,
    priceImpact: sp.priceImpact,
    label: `Ekubo routing · ${sp.paths.length} path${sp.paths.length === 1 ? "" : "s"}`,
  };
}

/**
 * Ekubo-only paths quoted TOGETHER, in order, in one Core lock (the router's quote_multi_multihop_swap):
 * paths that share a pool see each other's price impact, exactly as the router executes them.
 * Each path's output, or null when any hop would not fill completely.
 */
async function quoteEkuboSequence(items: { path: Edge[]; amount: bigint }[]): Promise<bigint[] | null> {
  if (!items.length) return [];
  const calldata = [hexFelt(items.length), ...items.flatMap((x) => [hexFelt(x.path.length), ...x.path.flatMap((e) => e.params), hexFelt(BigInt(x.path[0].tokenIn)), ...i129(x.amount)])];
  const [res] = await callMany([{ to: EKUBO.router, entry: "quote_multi_multihop_swap", calldata }]);
  if (!res || Number(BigInt(res[0])) !== items.length) return null;
  let at = 1;
  const outs: bigint[] = [];
  for (const x of items) {
    const n = Number(BigInt(res[at]));
    if (n !== x.path.length) return null;
    // One hop reads as quote_swap's flat Delta; several as quote_multihop_swap's Array<Delta>.
    const deltas = res.slice(at + 1, at + 1 + 4 * n);
    const out = n === 1 ? readQuote(x.path[0], x.amount, deltas) : readSegment({ kind: "ekubo", edges: x.path }, x.amount, [hexFelt(n), ...deltas]);
    if (out <= 0n) return null;
    outs.push(out);
    at += 1 + 4 * n;
  }
  return outs;
}

/** A candidate: one of our paths, AVNU, or Ekubo's own split (both built only if chosen). */
/** AVNU and Ekubo's split are AGGREGATORS: their pools change with the size, so they never run beside
 *  anything touching the same venue and pair (AVNU mostly routes through Ekubo: combining the two
 *  counted the same depth twice, measured 2026-10-15 — ETH→USDC.e 40 simulated 1.2% under its plan). */
type Candidate = { kind: "path"; path: Edge[] } | { kind: "avnu"; touches: string[] } | { kind: "ekubo"; pools: string[]; touches: string[] };

const isEkuboOnly = (path: Edge[]) => path.every((e) => e.venue === "ekubo");

/**
 * The best split of `amountIn` of `sell` into `buy`, or null when nothing fills. `router` = the
 * deployed router (the AVNU leg is built for it as taker).
 *
 * Candidates: Ekubo's own best split (so on Ekubo liquidity this is never worse than Ekubo's
 * routing), AVNU, and our own paths — every direct pool on Ekubo (incl. pools Ekubo's index
 * misses), Nostra, JediSwap v1 and 10KSwap, and two-hop paths through the majors. Each is quoted
 * at 1/4 or 1/8 and the full size, its curve fitted (fitCurve), the input split on the fitted
 * curves (allocate), and every split verified EXACTLY: all Ekubo-only paths in one sequential
 * on-chain quote, the others on chain or by AVNU. One refinement round refits each used candidate
 * through its exact point. The answer is the best verified total net of gas, single candidates
 * included, so a split is never worse than its best part.
 */
export async function planRoute(sell: string, buy: string, amountIn: bigint, router: string, opts: { allowSingleAggregator?: boolean } = {}): Promise<RouterPlan | null> {
  if (amountIn < 1000n) return null;
  const t0 = Date.now();
  const lap = (what: string) => { if (process.env.ROUTER_DEBUG) console.log(`[router] ${what} ${Date.now() - t0}ms`); };
  sell = snAddress(sell);
  buy = snAddress(buy);
  const core = (t: string) => CORE_TOKENS.some((c) => sameAddress(c.address, t));
  const eighth = amountIn / 8n, quarter = amountIn / 4n;
  // Ekubo's and AVNU's quotes run meanwhile (HTTP, no RPC budget).
  // Capped: a quote that is late is left out rather than waited for (AVNU's API took 1-3 s at times).
  const capped = <T,>(p: Promise<T | null>) => Promise.race([p.catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), OUTSIDE_QUOTE_MS))]);
  const outside = Promise.all([
    Promise.all([quarter, amountIn].map((a) => capped(ekuboSplit(sell, buy, a)))),
    Promise.all([quarter, amountIn].map((a) => capped(avnuQuote(sell, buy, a, router)))),
  ]);
  // Hubs: the deep majors, plus each side's own market quote (a meme quoted in ZEC routes via ZEC).
  const own = await Promise.all([sell, buy].map(async (t) => {
    if (core(t)) return null;
    const { tokenPool } = await import("./market");
    return tokenPool(t).then((p) => p?.quote ?? null).catch(() => null);
  }));
  const hubs = [...HUBS, ...own.filter((x): x is string => !!x)].map(snAddress).filter((h, i, all) => !sameAddress(h, sell) && !sameAddress(h, buy) && all.findIndex((x) => sameAddress(x, h)) === i);

  const pairs: [string, string][] = [[sell, buy], ...hubs.map((h): [string, string] => [sell, h]), ...hubs.map((h): [string, string] => [h, buy])];
  const [found, gasFri] = await Promise.all([discover(pairs), l2GasPriceFri().catch(() => 0n)]);
  const direct = found[0];
  const firsts = found.slice(1, 1 + hubs.length);
  const seconds = found.slice(1 + hubs.length);
  lap("discovery");

  // Our own paths: every direct pool, and two-hop paths through a hub whose legs are both priced
  // LOCALLY (JediSwap/10KSwap reserves: no RPC round). Ekubo's multi-hop routing comes from its
  // quoter (a candidate of its own), so no RPC round is spent searching Ekubo hubs here.
  // Ekubo's INDEXED pools are Ekubo's quoter's job (its split is a candidate): quoting them again
  // here only cost RPC time (keyless nodes slow to 1-3 s per request under load, measured). Ekubo
  // pools are quoted directly only for a meme pair, whose launch pools the index misses.
  const majors = core(sell) && core(buy);
  const paths: Edge[][] = direct.filter((e) => !(majors && e.venue === "ekubo")).map((e) => [e]);
  firsts.forEach((es, h) => {
    const best = es.filter((a) => a.q.kind === "v2").flatMap((a) => seconds[h].filter((b) => b.q.kind === "v2").map((b) => ({ a, b, out: readQuote(b, readQuote(a, amountIn, null), null) })))
      .filter((x) => x.out > 0n).sort((x, y) => (y.out > x.out ? 1 : -1))[0];
    if (best) paths.push([best.a, best.b]);
  });
  lap("candidates");

  // Three points per path in ONE round: 1/8, 1/2 and the full size (a path that cannot fill it all
  // is capped where it still fills).
  const pts = paths.length ? await quotePaths(paths.flatMap((path) => [{ path, amount: eighth }, { path, amount: amountIn / 2n }, { path, amount: amountIn }])) : [];
  const shortIdx = paths.map((_, i) => i).filter((i) => pts[3 * i] > 0n && pts[3 * i + 2] <= 0n);
  const halves = shortIdx.map((i) => pts[3 * i + 1]);
  const [ekuboPts, avnuPts] = await outside;
  lap("points");

  type Model = { x1: bigint; o1: bigint; x2: bigint; o2: bigint; cap?: bigint };
  const cands: Candidate[] = [];
  const models: Model[] = [];
  const ranked = paths
    .map((path, i) => {
      const h = shortIdx.indexOf(i);
      const half = h >= 0 ? halves[h] : 0n;
      const m: Model = pts[3 * i + 2] > 0n ? { x1: eighth, o1: pts[3 * i], x2: amountIn, o2: pts[3 * i + 2] }
        : half > 0n ? { x1: eighth, o1: pts[3 * i], x2: amountIn / 2n, o2: half, cap: amountIn / 2n }
        : { x1: eighth, o1: pts[3 * i], x2: eighth, o2: 0n, cap: eighth };
      return { path, m, score: m.o2 > 0n ? (m.o2 * amountIn) / m.x2 : m.o1 * 8n };
    })
    .filter((x) => x.m.o1 > 0n)
    .sort((x, y) => (y.score > x.score ? 1 : y.score < x.score ? -1 : 0))
    .slice(0, MAX_CANDIDATE_PATHS);
  for (const r of ranked) {
    cands.push({ kind: "path", path: r.path });
    models.push(r.m);
  }
  if (ekuboPts.every((q) => q && q.total > 0n)) {
    const hops = ekuboPts.flatMap((q) => q!.paths.flatMap((p) => p.path));
    cands.push({ kind: "ekubo", pools: [...new Set(hops.map((e) => e.id))], touches: [...new Set(hops.map((e) => `ekubo~${pairId(e.tokenIn, e.tokenOut)}`))] });
    models.push({ x1: quarter, o1: ekuboPts[0]!.total, x2: amountIn, o2: ekuboPts[1]!.total });
  }
  if (avnuPts.every((q) => q && q.buyAmount > 0n)) {
    cands.push({ kind: "avnu", touches: [...new Set(avnuPts.flatMap((q) => q!.pools))] });
    models.push({ x1: quarter, o1: avnuPts[0]!.buyAmount, x2: amountIn, o2: avnuPts[1]!.buyAmount });
  }
  if (!cands.length) return null;

  // Gas a candidate costs, in output units (0 when the rate is unknown: no penalty).
  const bestSeen = ranked[0]?.m.o2 && ranked[0].m.x2 === amountIn ? ranked[0].m.o2 : ekuboPts[1]?.total ?? 0n;
  const outPerFri = sameAddress(buy, STRK.address) ? 1 : sameAddress(sell, STRK.address) && bestSeen > 0n ? Number(bestSeen) / Number(amountIn) : await strkRate(buy).catch(() => 0);
  const gasOf = (l2: bigint) => BigInt(Math.floor(Number(l2 * gasFri) * outPerFri));
  const costOf = (c: Candidate, ekuboPaths = 1) => {
    if (c.kind === "avnu") return gasOf(HOP_L2.avnu + PATH_L2);
    if (c.kind === "ekubo") return gasOf(BigInt(ekuboPaths) * (2n * HOP_L2.ekubo + PATH_L2));
    return gasOf(c.path.reduce((s, e) => s + HOP_L2[e.venue], PATH_L2));
  };
  const curveOf = (c: Candidate, fit: (x: bigint) => bigint): Curve => ({
    outs: Array.from({ length: CHUNKS }, (_, i) => fit((amountIn * BigInt(i + 1)) / BigInt(CHUNKS))),
    pools: c.kind === "avnu" ? ["avnu"] : c.kind === "ekubo" ? c.pools : c.path.map((e) => e.id),
    touches: c.kind === "path" ? c.path.map((e) => `${e.venue}~${pairId(e.tokenIn, e.tokenOut)}`) : c.touches,
    aggregator: c.kind !== "path",
    fixedCost: costOf(c, c.kind === "ekubo" ? ekuboPts[1]?.paths.length ?? 1 : 1),
  });
  const fitOf = (m: Model) => (m.o2 > 0n ? fitCurve(m.x1, m.o1, m.x2, m.o2, m.cap) : null) ?? ((x: bigint) => (x > 0n && x <= m.x1 ? (m.o1 * x) / m.x1 : 0n));
  const fits = models.map(fitOf);

  type Built = { amounts: bigint[]; outs: bigint[]; net: bigint; paths: { amount: bigint; path: Edge[]; cand: number }[]; avnu: AvnuQuote | null };
  /** Exact outputs of a split: all Ekubo-only paths (ours and Ekubo's split for its share) in one
   *  sequential quote, other paths on chain, AVNU by its own quote. null = a share does not fill. */
  const verify = async (amounts: bigint[]): Promise<Built | null> => {
    const used = amounts.map((a, i) => ({ i, a })).filter((x) => x.a > 0n);
    const ek = used.find((x) => cands[x.i].kind === "ekubo");
    const av = used.find((x) => cands[x.i].kind === "avnu");
    const [split, avq] = await Promise.all([
      ek ? (ek.a === amountIn ? Promise.resolve(ekuboPts[1]) : ekuboSplit(sell, buy, ek.a).catch(() => null)) : Promise.resolve(null),
      av ? (av.a === amountIn ? Promise.resolve(avnuPts[1]) : avnuQuote(sell, buy, av.a, router).catch(() => null)) : Promise.resolve(null),
    ]);
    if ((ek && !split) || (av && !(avq && avq.buyAmount > 0n))) return null;
    const plan: { amount: bigint; path: Edge[]; cand: number }[] = [];
    for (const x of used) {
      const c = cands[x.i];
      if (c.kind === "path") plan.push({ amount: x.a, path: c.path, cand: x.i });
      if (c.kind === "ekubo") for (const p of split!.paths) plan.push({ amount: p.amount, path: p.path, cand: x.i });
    }
    // Two plan paths over one pool in different candidates would be quoted apart below: the
    // Ekubo-only ones are sequenced together; a mixed path never shares a pool with them (the
    // conflict rule), except through Ekubo's split, whose pools at THIS size may differ: refuse.
    const ekPaths = plan.filter((p) => isEkuboOnly(p.path));
    const others = plan.filter((p) => !isEkuboOnly(p.path));
    const ekIds = new Set(ekPaths.flatMap((p) => p.path.map((e) => e.id)));
    if (others.some((p) => p.path.some((e) => ekIds.has(e.id)))) return null;
    const [seqOuts, otherOuts] = await Promise.all([quoteEkuboSequence(ekPaths), quotePaths(others)]);
    if (!seqOuts || otherOuts.some((o) => o <= 0n)) return null;
    const outs = amounts.map(() => 0n);
    ekPaths.forEach((p, j) => (outs[p.cand] += seqOuts[j]));
    others.forEach((p, j) => (outs[p.cand] += otherOuts[j]));
    if (av) outs[av.i] = avq!.buyAmount;
    if (used.some((x) => outs[x.i] <= 0n)) return null;
    const net = used.reduce((s, x) => s + outs[x.i] - costOf(cands[x.i], cands[x.i].kind === "ekubo" ? split!.paths.length : 1), 0n);
    return { amounts, outs, net, paths: plan, avnu: av ? avq! : null };
  };

  const splitOf = (curves: Curve[]) => {
    const alloc = allocate(curves, CHUNKS);
    return alloc.out > 0n ? amountsOf(alloc.chunks, amountIn, CHUNKS) : null;
  };
  const onlyOne = (i: number) => cands.map((_, j) => (j === i ? amountIn : 0n));
  const trials: Built[] = [];
  // Every single candidate that fills the whole size, from its full-size quote — exact already
  // (Ekubo's and AVNU's own quotes, our paths' on-chain quotes): no verification round.
  for (const i of cands.map((_, j) => j).filter((j) => models[j].x2 === amountIn && models[j].o2 > 0n)) {
    const c = cands[i];
    const paths = c.kind === "path" ? [{ amount: amountIn, path: c.path, cand: i }] : c.kind === "ekubo" ? ekuboPts[1]!.paths.map((p) => ({ amount: p.amount, path: p.path, cand: i })) : [];
    const outs = cands.map((_, j) => (j === i ? models[i].o2 : 0n));
    trials.push({ amounts: onlyOne(i), outs, net: models[i].o2 - costOf(c, c.kind === "ekubo" ? paths.length : 1), paths, avnu: c.kind === "avnu" ? avnuPts[1] : null });
  }
  // The split on the fitted curves, verified exactly (one round).
  const first = splitOf(cands.map((c, i) => curveOf(c, fits[i])));
  // Verified only when the fitted curves promise a real gain over the best single (a round saved).
  const bestSingle = trials.reduce((m, t) => (t.net > m ? t.net : m), 0n);
  const predicted = first ? first.reduce((sum, a, i) => (a > 0n ? sum + fits[i](a) - costOf(cands[i], cands[i].kind === "ekubo" ? ekuboPts[1]?.paths.length ?? 1 : 1) : sum), 0n) : 0n;
  const worth = predicted * 10_000n > bestSingle * (10_000n + MIX_MIN_GAIN_BPS);
  const v1 = first && first.filter((a) => a > 0n).length > 1 && worth ? await verify(first) : null;
  if (v1) trials.push(v1);
  lap("verify 1");
  // The refinement round only while the plan is still quick (a quote must not wait on it).
  if (first && v1 && Date.now() - t0 < REFINE_BEFORE_MS) {
    // Refit each used candidate through its exact point (and the nearer of its two quotes).
    const refits = cands.map((_, i) => {
      const m = models[i], x = first[i], o = v1.outs[i];
      if (!(x > 0n && o > 0n)) return fits[i];
      const other = x > (m.x1 + m.x2) / 2n ? { x: m.x1, o: m.o1 } : m.o2 > 0n ? { x: m.x2, o: m.o2 } : { x: m.x1, o: m.o1 };
      if (other.x === x) return fits[i];
      const [lo, hi] = other.x < x ? [other, { x, o }] : [{ x, o }, other];
      return fitCurve(lo.x, lo.o, hi.x, hi.o, m.cap) ?? fits[i];
    });
    const second = splitOf(cands.map((c, i) => curveOf(c, refits[i])));
    if (second && second.some((a, i) => a !== first[i]) && second.filter((a) => a > 0n).length > 1) {
      const v2 = await verify(second);
      lap("verify 2");
      if (v2) trials.push(v2);
    }
  }
  const best = trials.sort((x, y) => (y.net > x.net ? 1 : y.net < x.net ? -1 : 0))[0];
  if (!best) return null;
  // Ekubo's split alone or AVNU alone is offered natively elsewhere (Ekubo's own router, AVNU's
  // exchange): the router adds a plan only when it is a real mix or uses a pool they do not.
  const used = best.amounts.map((a, i) => ({ a, c: cands[i] })).filter((x) => x.a > 0n);
  if (!opts.allowSingleAggregator && used.length === 1 && used[0].c.kind !== "path") {
    lap("single aggregator: not offered");
    return null;
  }

  const routerPaths: RouterPath[] = [];
  const labels: string[] = [];
  let expected = 0n;
  for (const p of best.paths) {
    routerPaths.push({ amountIn: p.amount, hops: p.path.map((e) => ({ venue: e.venue, pool: e.pool, tokenIn: e.tokenIn, tokenOut: e.tokenOut, params: e.params, id: e.id, label: e.label })) });
  }
  best.amounts.forEach((a, i) => {
    if (a <= 0n) return;
    const c = cands[i];
    expected += best.outs[i];
    labels.push(`${percentOf(a, amountIn)}% ${c.kind === "path" ? c.path.map((e) => e.label).join(" → ") : c.kind === "ekubo" ? "Ekubo routing" : "AVNU"}`);
  });
  const av = best.amounts.findIndex((a, i) => a > 0n && cands[i].kind === "avnu");
  if (av >= 0) {
    // AVNU's routes, built for this exact share with the router as taker, checked.
    const routes = best.avnu ? await avnuRoutes(best.avnu.quoteId, router, sell, buy, best.amounts[av]) : null;
    if (!routes) return null;
    routerPaths.push({ amountIn: best.amounts[av], hops: [{ venue: "avnu", pool: "0x0", tokenIn: sell, tokenOut: buy, params: routes, id: "avnu", label: "AVNU" }] });
  }
  lap("done");
  if (routerPaths.reduce((s, p) => s + p.amountIn, 0n) !== amountIn || routerPaths.length > MAX_PATHS || routerPaths.some((p) => p.hops.length > MAX_HOPS)) return null;
  return { paths: routerPaths, expected, label: labels.join(" + "), considered: cands.length };
}

async function l2GasPriceFri(): Promise<bigint> {
  return cached("l2gas", 30_000, async () => {
    const b = await snRpc<{ l2_gas_price?: { price_in_fri?: string } }>("starknet_getBlockWithTxHashes", { block_id: "latest" });
    return BigInt(b.l2_gas_price?.price_in_fri ?? 0);
  });
}

/** Raw units of `token` per FRI (1e-18 STRK), from USD prices; 0 when unknown. */
async function strkRate(token: string): Promise<number> {
  const meta = CORE_TOKENS.find((t) => sameAddress(t.address, token));
  if (!meta) return 0;
  const [pStrk, pTok] = await Promise.all([quoteUsd(STRK.address, 18), quoteUsd(meta.address, meta.decimals)]);
  if (!(pStrk > 0 && pTok > 0)) return 0;
  return (pStrk / 1e18) / (pTok / 10 ** meta.decimals);
}
