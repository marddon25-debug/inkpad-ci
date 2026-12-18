import "server-only";
import { EKUBO, STRK } from "../../../starknet/constants";
import { poolKeyFelts } from "../../../starknet/ekubo";
import { hexFelt, u256, type SnCall } from "../../../starknet/encode";
import { ekuboRouterCalls, routerCalls, type RouterPath } from "../../../starknet/aggregator";
import { MAX_SQRT_LIMIT, MIN_SQRT_LIMIT } from "../../../starknet/dex/ekuboMath";
import { enumeratePaths, norm, rateBySwap, same, VENUE_NAME, type Path, type World } from "../../../starknet/dex/pools";
import { bestSplit, shortlist, type Split } from "../../../starknet/dex/search";
import { ekuboRouted } from "../aggregator";
import { dexAvnuFetch as avnuFetch } from "./avnu";
import { AVNU_API } from "../prices";
import { simulateCalls, tokenDeltas } from "../sim";
import { budgets } from "./budget";
import { HUBS, poolsFor } from "./graph";
import { dexRpc } from "./reads";

/**
 * STARKPad DEX engine v2. A quote is the best of three, net of gas:
 *  - "local": our own search over the pool graph (Ekubo pools quoted with exact local tick math,
 *    JediSwap v1 / 10KSwap from reserves), split by water-filling across up to 16 paths of up to 3
 *    hops. Executed through Ekubo's own router when every hop is Ekubo, else through StarkPad Router v1.
 *  - "ekubo": Ekubo's quoter (what the Ekubo app does), executed through Ekubo's router.
 *  - "avnu": AVNU's quote, executed through AVNU.
 * The last two are the safety floor: the DEX never offers less than either of them. STARKPad adds no
 * fee to any of the three: the user pays only the pools' own LP fees and the network's gas.
 */

export const ROUTER_V1 = "0x3481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee";
const FLOOR_MS = Number(process.env.STARKPAD_DEX_FLOOR_MS) > 0 ? Number(process.env.STARKPAD_DEX_FLOOR_MS) : 1_500;

/** l2 gas estimates (StarkPad Router v1 fork measurements): one Ekubo hop, a pair hop, one more path. */
const L2 = { ekuboHop: 8_000_000n, v2Hop: 6_000_000n, crossing: 1_000_000n, path: 2_000_000n, avnu: 16_000_000n, ekuboFloorPath: 18_000_000n };

export type Source = "local" | "ekubo" | "avnu";
export type Execution = "ekubo-router" | "starkpad-router-v1" | "avnu";

export interface DexLeg {
  amountIn: string;
  out: string;
  /** "Ekubo 0.05% > JediSwap" */
  label: string;
  hops: { venue: string; pool: string; tokenIn: string; tokenOut: string; fee?: string }[];
}

export interface DexCandidate {
  source: Source;
  execution: Execution;
  out: bigint;
  /** Estimated gas, in output units. */
  gasOut: bigint;
  net: bigint;
  label: string;
  legs: DexLeg[];
  /** Router paths (local and ekubo). */
  paths?: RouterPath[];
  avnuQuoteId?: string;
}

export interface DexQuote {
  sell: string;
  buy: string;
  amountIn: bigint;
  best: DexCandidate | null;
  candidates: DexCandidate[];
  ms: { local: number; total: number };
  pools: { used: number; pending: number };
  /** Raw `buy` per FRI of fee at the graph's spot (0 when unknown): values each dry run's real fee. */
  outPerFri: number;
}

// --- gas ---------------------------------------------------------------------------------------

let gasMemo: { at: number; fri: bigint } | null = null;
async function l2GasFri(): Promise<bigint> {
  if (gasMemo && Date.now() - gasMemo.at < 30_000) return gasMemo.fri;
  try {
    const b = await dexRpc<{ l2_gas_price?: { price_in_fri?: string } }>("starknet_getBlockWithTxHashes", ["latest"]);
    gasMemo = { at: Date.now(), fri: BigInt(b.l2_gas_price?.price_in_fri ?? 0) };
  } catch {
    gasMemo = { at: Date.now() - 20_000, fri: gasMemo?.fri ?? 0n };
  }
  return gasMemo.fri;
}

/** Raw `token` per raw STRK (FRI) from the pool graph's own prices: no outside price feed. */
function perFri(token: string, pools: Parameters<typeof enumeratePaths>[0], world: World): number {
  if (same(token, STRK.address)) return 1;
  // a 50 STRK probe swap, not the best spot: a dust pool's broken price cannot fill it
  return rateBySwap(pools, STRK.address, token, 50n * 10n ** 18n, world, HUBS, 2);
}

const pathL2 = (p: Path, crossings = 0) => p.hops.reduce((s, h) => s + (h.pool.kind === "ekubo" ? L2.ekuboHop : L2.v2Hop), L2.path) + BigInt(crossings) * L2.crossing;

// --- local --------------------------------------------------------------------------------------

const pct = (fee: bigint) => `${Math.round((Number(fee) / 2 ** 128) * 1e6) / 1e4}%`;
const hopLabel = (h: Path["hops"][number]) => (h.pool.kind === "ekubo" ? `Ekubo ${pct(h.pool.fee)}` : VENUE_NAME[h.pool.venue]);

function routerPathsOf(split: Split): RouterPath[] {
  return split.legs.map((l) => ({
    amountIn: l.amountIn,
    hops: l.path.hops.map((h) => {
      if (h.pool.kind === "ekubo") {
        const limit = same(h.tokenIn, h.pool.token0) ? MIN_SQRT_LIMIT : MAX_SQRT_LIMIT;
        return { venue: "ekubo" as const, pool: "0x0", tokenIn: h.tokenIn, tokenOut: h.tokenOut, params: [...poolKeyFelts(h.pool.key), ...u256(limit), "0x0"], id: h.pool.id, label: hopLabel(h) };
      }
      return { venue: h.pool.venue, pool: h.pool.pair, tokenIn: h.tokenIn, tokenOut: h.tokenOut, params: [hexFelt(h.pool.feeBps)], id: h.pool.id, label: hopLabel(h) };
    }),
  }));
}

function legsOf(split: Split): DexLeg[] {
  return split.legs.map((l) => ({
    amountIn: l.amountIn.toString(),
    out: l.out.toString(),
    label: l.path.hops.map(hopLabel).join(" > "),
    hops: l.path.hops.map((h) => ({ venue: h.pool.kind === "ekubo" ? "Ekubo" : VENUE_NAME[h.pool.venue], pool: h.pool.id, tokenIn: h.tokenIn, tokenOut: h.tokenOut, ...(h.pool.kind === "ekubo" ? { fee: pct(h.pool.fee) } : { fee: `${Number(h.pool.feeBps) / 100}%` }) })),
  }));
}

/** Our own route from the local pool graph, or null (nothing loaded yet / nothing fills). */
export async function localRoute(sell: string, buy: string, amountIn: bigint, opts: { deadlineMs?: number } = {}): Promise<{ cand: DexCandidate | null; used: number; pending: number; outPerL2: number; outPerFri: number }> {
  const [{ pools, world, pending }, gasFri] = await Promise.all([poolsFor(sell, buy, opts.deadlineMs ?? 400), l2GasFri()]);
  if (!pools.length) return { cand: null, used: 0, pending, outPerL2: 0, outPerFri: 0 };
  const all = enumeratePaths(pools, sell, buy, HUBS, 3);
  const paths = shortlist(all, amountIn, world);
  const rate = perFri(buy, pools, world);
  const outPerL2 = rate > 0 && gasFri > 0n ? Number(gasFri) * rate : 0;
  const gasOut = (p: Path) => BigInt(Math.floor(Number(pathL2(p)) * outPerL2));
  const split = bestSplit(paths, amountIn, world, { gasOut, maxLegs: 16 });
  if (!split) return { cand: null, used: pools.length, pending, outPerL2, outPerFri: rate };
  const ekuboOnly = split.legs.every((l) => l.path.hops.every((h) => h.pool.kind === "ekubo"));
  const legs = legsOf(split);
  return {
    used: pools.length,
    pending,
    outPerL2,
    outPerFri: rate,
    cand: {
      source: "local",
      execution: ekuboOnly ? "ekubo-router" : "starkpad-router-v1",
      out: split.out,
      gasOut: split.gas,
      net: split.net,
      label: legs.map((l) => `${Math.round(Number((BigInt(l.amountIn) * 1000n) / amountIn) / 10)}% ${l.label}`).join(" + "),
      legs,
      paths: routerPathsOf(split),
    },
  };
}

// --- floors -------------------------------------------------------------------------------------

function capped<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  return Promise.race([p.catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), ms))]);
}

async function ekuboFloor(sell: string, buy: string, amountIn: bigint): Promise<DexCandidate | null> {
  if (!budgets.ekuboQuoter.take(1)) return null;
  const r = await ekuboRouted(sell, buy, amountIn);
  if (!r) return null;
  return {
    source: "ekubo", execution: "ekubo-router", out: r.expected, gasOut: 0n, net: r.expected, label: r.label, paths: r.paths,
    legs: r.paths.map((p) => ({ amountIn: p.amountIn.toString(), out: "-", label: p.hops.map((h) => h.label).join(" > "), hops: p.hops.map((h) => ({ venue: "Ekubo", pool: h.id, tokenIn: h.tokenIn, tokenOut: h.tokenOut })) })),
  };
}

async function avnuFloor(sell: string, buy: string, amountIn: bigint, taker: string): Promise<DexCandidate | null> {
  if (!budgets.avnu.take(1)) return null;
  const q = new URLSearchParams({ sellTokenAddress: norm(sell), buyTokenAddress: norm(buy), sellAmount: "0x" + amountIn.toString(16), takerAddress: norm(taker), size: "1" });
  const r = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", signal: AbortSignal.timeout(FLOOR_MS) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  const best = Array.isArray(j) ? j[0] : null;
  if (!best?.quoteId || !(BigInt(best.buyAmount ?? 0) > 0n)) return null;
  const out = BigInt(best.buyAmount);
  return { source: "avnu", execution: "avnu", out, gasOut: 0n, net: out, label: "AVNU", legs: [], avnuQuoteId: String(best.quoteId) };
}

/**
 * The best route for `amountIn` of `sell` into `buy`. `onLocal` gets our own route as soon as it is
 * known (the streaming endpoint sends it first); the answer waits for the floors at most FLOOR_MS.
 */
export async function dexQuote(sellIn: string, buyIn: string, amountIn: bigint, opts: { taker?: string; floors?: boolean; onLocal?: (c: DexCandidate | null) => void; deadlineMs?: number } = {}): Promise<DexQuote> {
  const t0 = Date.now();
  const sell = norm(sellIn), buy = norm(buyIn);
  if (amountIn <= 0n || sell === buy) return { sell, buy, amountIn, best: null, candidates: [], ms: { local: 0, total: 0 }, pools: { used: 0, pending: 0 }, outPerFri: 0 };
  const localP = localRoute(sell, buy, amountIn, { deadlineMs: opts.deadlineMs }).catch(() => ({ cand: null, used: 0, pending: 0, outPerL2: 0, outPerFri: 0 }));
  const floors = opts.floors === false ? Promise.resolve([] as (DexCandidate | null)[]) : Promise.all([
    capped(ekuboFloor(sell, buy, amountIn), FLOOR_MS),
    capped(avnuFloor(sell, buy, amountIn, opts.taker ?? "0x1"), FLOOR_MS),
  ]);
  const local = await localP;
  const localMs = Date.now() - t0;
  opts.onLocal?.(local.cand);
  const fl = await floors;
  // the floors' gas in output units at the local route's rate (0 when there is none: compared gross)
  const cands: DexCandidate[] = [];
  if (local.cand) cands.push(local.cand);
  for (const f of fl) {
    if (!f) continue;
    const l2 = f.source === "avnu" ? L2.avnu : BigInt(f.paths?.length ?? 1) * L2.ekuboFloorPath;
    const gasOut = BigInt(Math.floor(Number(l2) * local.outPerL2));
    cands.push({ ...f, gasOut, net: f.out - gasOut });
  }
  cands.sort((a, b) => (b.net > a.net ? 1 : b.net < a.net ? -1 : 0));
  return { sell, buy, amountIn, best: cands[0] ?? null, candidates: cands, ms: { local: localMs, total: Date.now() - t0 }, pools: { used: local.used, pending: local.pending }, outPerFri: local.outPerFri };
}

// --- calls + verification -----------------------------------------------------------------------

async function avnuBuild(quoteId: string, taker: string, slippageBps: number): Promise<SnCall[] | null> {
  if (!budgets.avnu.take(1)) return null;
  const r = await avnuFetch(`${AVNU_API}/swap/v3/build`, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ quoteId, takerAddress: norm(taker), slippage: slippageBps / 10_000, includeApprove: true }), signal: AbortSignal.timeout(6_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!Array.isArray(j?.calls)) return null;
  return (j.calls as { contractAddress: string; entrypoint: string; calldata: string[] }[]).map((c) => ({ contract_address: c.contractAddress, entry_point: c.entrypoint, calldata: c.calldata.map((x) => hexFelt(BigInt(x))) }));
}

/** The calls for a candidate with a given minimum output. */
export async function candidateCalls(c: DexCandidate, x: { sell: string; buy: string; amountIn: bigint; taker: string; minOut: bigint; slippageBps: number }): Promise<SnCall[] | null> {
  if (c.execution === "avnu") return c.avnuQuoteId ? avnuBuild(c.avnuQuoteId, x.taker, x.slippageBps) : null;
  if (!c.paths?.length) return null;
  if (c.execution === "ekubo-router") return ekuboRouterCalls(EKUBO.router, { tokenIn: x.sell, tokenOut: x.buy, amountIn: x.amountIn, minOut: x.minOut, recipient: x.taker, paths: c.paths });
  return routerCalls(process.env.STARKPAD_ROUTER?.trim() || ROUTER_V1, { tokenIn: x.sell, amountIn: x.amountIn, tokenOut: x.buy, minOut: x.minOut, recipient: x.taker, deadline: Math.floor(Date.now() / 1000) + 600, paths: c.paths });
}

export interface DexBuild {
  candidate: DexCandidate;
  calls: SnCall[];
  /** What the dry run delivered to the taker (exact, on current chain state). */
  simulatedOut: bigint;
  minOut: bigint;
  feeFri: bigint;
}

/**
 * Calls for the best candidate that passes a dry run from the taker's own account, the minimum set
 * from the SIMULATED output (not the quote). A candidate that fails its dry run is skipped for the
 * next best, so a broken route never reaches the wallet.
 */
export async function dexBuild(q: DexQuote, taker: string, slippageBps: number): Promise<DexBuild | null> {
  // Dry-run every candidate (ours and both floors) from the taker's account on the same state and
  // keep the one that delivers the most net of its real fee: "never worse than Ekubo or AVNU" is
  // then a measured fact for this taker and block, not a property of the quotes.
  const buyKey = "0x" + BigInt(q.buy).toString(16).padStart(64, "0");
  const tried = await Promise.all(q.candidates.slice(0, 4).map(async (c) => {
    const probe = await candidateCalls(c, { sell: q.sell, buy: q.buy, amountIn: q.amountIn, taker, minOut: 1n, slippageBps }).catch(() => null);
    if (!probe) return null;
    const sim = await simulateCalls(taker, probe).catch(() => null);
    if (!sim?.ok) return null;
    const got = tokenDeltas(sim.events, taker).get(buyKey) ?? 0n;
    if (got <= 0n) return null;
    const net = got - BigInt(Math.floor(Number(sim.feeFri) * q.outPerFri));
    return { c, probe, got, net, feeFri: sim.feeFri };
  }));
  const ok = tried.filter((t): t is NonNullable<typeof t> => !!t).sort((a, b) => (b.net > a.net ? 1 : b.net < a.net ? -1 : 0));
  for (const t of ok) {
    const minOut = (t.got * BigInt(10_000 - slippageBps)) / 10_000n;
    const calls = t.c.execution === "avnu" ? t.probe : await candidateCalls(t.c, { sell: q.sell, buy: q.buy, amountIn: q.amountIn, taker, minOut, slippageBps });
    if (!calls) continue;
    return { candidate: t.c, calls, simulatedOut: t.got, minOut, feeFri: t.feeFri };
  }
  return null;
}
