// StarkPad Router: the pure half of the aggregator (no I/O, safe anywhere). The router contract is
// cairo/router (one swap split across Ekubo, Nostra, JediSwap v1, 10KSwap and AVNU, exact payment,
// one floor over the total); lib/server/starknet/aggregator.ts finds the paths and quotes them.
import { hexFelt, u256, type SnCall } from "./encode";
import { ROUTE, routeBenched } from "./routeHealth";

/** The deployed router (server env STARKPAD_ROUTER), or null while none is configured: the route is
 *  then never offered. Read per call, so tests and a fork can point it elsewhere. Also null while the swap watchdog
 *  has it benched (lib/starknet/routeHealth.ts): a hung router would otherwise hold every quote for its 2.5 s box. */
export const starkpadRouter = (): string | null => (routeBenched(ROUTE.router) ? null : process.env.STARKPAD_ROUTER?.trim() || null);
/** The configured router whatever its health (the swap watchdog probes it while benched, to unbench it). */
export const starkpadRouterConfigured = (): string | null => process.env.STARKPAD_ROUTER?.trim() || null;

export const VENUE = { ekubo: 0, nostra: 1, jediV1: 2, tenK: 3, avnu: 4 } as const;
export type VenueName = keyof typeof VENUE;

export const VENUE_LABEL: Record<VenueName, string> = { ekubo: "Ekubo", nostra: "Nostra", jediV1: "JediSwap", tenK: "10KSwap", avnu: "AVNU" };

/** Router limits (cairo/router/src/router.cairo). */
export const MAX_PATHS = 16;
export const MAX_HOPS = 4;

/** One hop as the router takes it: `params` per venue (see the contract). */
export interface RouterHop {
  venue: VenueName;
  /** The pair (Nostra/JediSwap/10KSwap); "0x0" for Ekubo and AVNU. */
  pool: string;
  tokenIn: string;
  tokenOut: string;
  params: string[];
  /** Stable identity of the liquidity this hop uses (two paths never share one). */
  id: string;
  label: string;
}

export interface RouterPath {
  amountIn: bigint;
  hops: RouterHop[];
}

/** The router's swap calldata, felts in the order its ABI serializes them. */
export function routerSwapCalldata(x: { tokenIn: string; amountIn: bigint; tokenOut: string; minOut: bigint; recipient: string; deadline: number; paths: RouterPath[] }): string[] {
  if (!x.paths.length || x.paths.length > MAX_PATHS) throw new Error("a route has 1 to 16 paths");
  const sum = x.paths.reduce((s, p) => s + p.amountIn, 0n);
  if (sum !== x.amountIn) throw new Error("the paths do not add up to the input");
  const out: string[] = [hexFelt(BigInt(x.tokenIn)), ...u256(x.amountIn), hexFelt(BigInt(x.tokenOut)), ...u256(x.minOut), hexFelt(BigInt(x.recipient)), hexFelt(x.deadline), hexFelt(x.paths.length)];
  for (const p of x.paths) {
    if (p.amountIn <= 0n || p.amountIn >= 1n << 128n) throw new Error("a path amount is out of range");
    if (!p.hops.length || p.hops.length > MAX_HOPS) throw new Error("a path has 1 to 4 hops");
    out.push(hexFelt(p.amountIn), hexFelt(p.hops.length));
    for (const h of p.hops) out.push(hexFelt(VENUE[h.venue]), hexFelt(BigInt(h.pool)), hexFelt(BigInt(h.tokenOut)), hexFelt(h.params.length), ...h.params.map((f) => hexFelt(BigInt(f))));
  }
  return out;
}

/** approve(router, EXACTLY the input) + router.swap: nothing else can ever be pulled. */
export function routerCalls(router: string, x: Parameters<typeof routerSwapCalldata>[0]): SnCall[] {
  return [
    { contract_address: x.tokenIn, entry_point: "approve", calldata: [hexFelt(BigInt(router)), ...u256(x.amountIn)] },
    { contract_address: router, entry_point: "swap", calldata: routerSwapCalldata(x) },
  ];
}

/**
 * Ekubo-only paths through EKUBO'S OWN router (its multi_multihop_swap): pay the input in, swap every
 * path in one lock, take at least `minOut` of the output, refund any unspent input. Hop params are
 * Ekubo RouteNodes already (pool key, sqrt limit, skip_ahead). Needs no contract of ours.
 */
export function ekuboRouterCalls(ekuboRouter: string, x: { tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; recipient: string; paths: RouterPath[] }): SnCall[] {
  if (!x.paths.length || x.paths.some((p) => !p.hops.length || p.hops.some((h) => h.venue !== "ekubo"))) throw new Error("Ekubo's router takes Ekubo paths only");
  if (x.paths.reduce((s, p) => s + p.amountIn, 0n) !== x.amountIn) throw new Error("the paths do not add up to the input");
  const swaps = [hexFelt(x.paths.length), ...x.paths.flatMap((p) => [hexFelt(p.hops.length), ...p.hops.flatMap((h) => h.params.map((f) => hexFelt(BigInt(f)))), hexFelt(BigInt(x.tokenIn)), hexFelt(p.amountIn), "0x0"])];
  return [
    { contract_address: x.tokenIn, entry_point: "transfer", calldata: [hexFelt(BigInt(ekuboRouter)), ...u256(x.amountIn)] },
    { contract_address: ekuboRouter, entry_point: "multi_multihop_swap", calldata: swaps },
    { contract_address: ekuboRouter, entry_point: "clear_minimum_to_recipient", calldata: [hexFelt(BigInt(x.tokenOut)), ...u256(x.minOut), hexFelt(BigInt(x.recipient))] },
    { contract_address: ekuboRouter, entry_point: "clear", calldata: [hexFelt(BigInt(x.tokenIn))] },
  ];
}

/** Uniswap V2 exact-input output, exactly as the router computes it on chain. */
export function v2Out(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inAfterFee = amountIn * (10_000n - feeBps);
  return (inAfterFee * reserveOut) / (reserveIn * 10_000n + inAfterFee);
}

/**
 * A path's output curve: `outs[k]` = output for k+1 chunks of the input (k = 0..chunks-1), 0 where
 * the path cannot fill that much. `pools` = the exact liquidity it uses (two active paths never
 * share one: their quotes assume they trade alone). `touches` = coarse "venue~pair" ids: an
 * AGGREGATOR path (AVNU, whose exact pools are not known) never runs beside a path touching the
 * same venue and pair. `fixedCost` = what using it at all costs, in output units (its gas).
 */
export interface Curve {
  outs: bigint[];
  pools: string[];
  touches: string[];
  aggregator?: boolean;
  fixedCost: bigint;
}

/** Whether `c` may be activated beside the already active paths. */
function compatible(c: Curve, active: Curve[]): boolean {
  for (const a of active) {
    if (c.pools.some((p) => a.pools.includes(p))) return false;
    if ((c.aggregator || a.aggregator) && c.touches.some((t) => a.touches.includes(t))) return false;
  }
  return true;
}

export interface Allocation {
  /** Chunks given to each curve (same order as the input). */
  chunks: number[];
  /** Σ outputs at the allocation (gross, before fixed costs). */
  out: bigint;
  /** Σ outputs minus the fixed cost of every path used. */
  net: bigint;
}

/**
 * Splits `chunks` equal parts of the input between paths, greedily by marginal output: each chunk
 * goes where the next chunk buys most (a path's first chunk pays its fixed cost). For concave
 * curves (every AMM pool) that is the optimum at this granularity. A path that shares liquidity
 * with an active one is never activated. The best SINGLE path is compared too (a non-concave curve
 * could mislead the greedy walk), and the better allocation wins.
 */
export function allocate(curves: Curve[], chunks: number): Allocation {
  const n = curves.length;
  const at = (c: number, k: number) => (k <= 0 ? 0n : curves[c].outs[k - 1] ?? 0n);
  const given = new Array<number>(n).fill(0);
  const active: Curve[] = [];
  for (let step = 0; step < chunks; step++) {
    let best = -1;
    let bestGain = 0n;
    for (let c = 0; c < n; c++) {
      const k = given[c];
      if (k >= curves[c].outs.length) continue;
      const fresh = k === 0;
      if (fresh && !compatible(curves[c], active)) continue;
      const next = at(c, k + 1);
      if (next <= 0n) continue;
      const gain = next - at(c, k) - (fresh ? curves[c].fixedCost : 0n);
      if (best < 0 || gain > bestGain) {
        best = c;
        bestGain = gain;
      }
    }
    // Nothing can take another chunk with a gain: the remainder stays unallocated (caller rejects).
    if (best < 0 || bestGain <= 0n) break;
    if (given[best] === 0) active.push(curves[best]);
    given[best]++;
  }
  const score = (g: number[]) => {
    let out = 0n;
    let net = 0n;
    g.forEach((k, c) => {
      if (k > 0) {
        out += at(c, k);
        net += at(c, k) - curves[c].fixedCost;
      }
    });
    return { out, net };
  };
  const greedy = given.reduce((s, k) => s + k, 0) === chunks ? { chunks: given, ...score(given) } : null;
  let single: Allocation | null = null;
  for (let c = 0; c < n; c++) {
    const full = at(c, chunks);
    if (full <= 0n) continue;
    const g = new Array<number>(n).fill(0);
    g[c] = chunks;
    const s = score(g);
    if (!single || s.net > single.net) single = { chunks: g, ...s };
  }
  if (greedy && (!single || greedy.net >= single.net)) return greedy;
  return single ?? { chunks: new Array<number>(n).fill(0), out: 0n, net: 0n };
}

/**
 * A path's output curve fitted through two measured fills (x1, o1), (x2, o2), x1 < x2.
 * A constant-product pool gives out = S·x / (1 + x/D) exactly, i.e. 1/out = a/x + b (a = 1/S,
 * b = 1/(S·D)); a concentrated-liquidity pool is the same within its active range (virtual
 * reserves), and a chain of pools stays close to it. Two quotes therefore stand in for a whole
 * sampled curve, and the split is then verified with exact quotes at the chosen amounts.
 * Above x2 the fit is extrapolated only when x2 is the full size (the caller's job); `cap` = 0
 * output past it (a pool that cannot fill more). Returns null when the points are unusable.
 */
export function fitCurve(x1: bigint, o1: bigint, x2: bigint, o2: bigint, cap?: bigint): ((x: bigint) => bigint) | null {
  if (x1 <= 0n || x2 <= x1 || o1 <= 0n || o2 <= 0n) return null;
  const [X1, O1, X2, O2] = [Number(x1), Number(o1), Number(x2), Number(o2)];
  let a = (1 / O1 - 1 / O2) / (1 / X1 - 1 / X2);
  let b = 1 / O2 - a / X2;
  // Rounding (or a fill better at size than at the margin, which no pool does) breaks the fit:
  // fall back to the straight line through the larger point.
  if (!(a > 0) || !Number.isFinite(a) || !Number.isFinite(b)) {
    a = X2 / O2;
    b = 0;
  }
  if (b < 0) b = 0;
  return (x: bigint) => {
    if (x <= 0n || (cap !== undefined && x > cap)) return 0n;
    const X = Number(x);
    const out = X / (a + b * X);
    return out > 0 && Number.isFinite(out) ? BigInt(Math.floor(out)) : 0n;
  };
}

/** Raw amounts for an allocation: k chunks of amountIn/chunks; the remainder goes to the biggest share. */
export function amountsOf(alloc: number[], amountIn: bigint, chunks: number): bigint[] {
  const amounts = alloc.map((k) => (amountIn * BigInt(k)) / BigInt(chunks));
  const rest = amountIn - amounts.reduce((s, a) => s + a, 0n);
  if (rest > 0n) {
    let top = 0;
    alloc.forEach((k, i) => {
      if (k > alloc[top]) top = i;
    });
    amounts[top] += rest;
  }
  return amounts;
}
