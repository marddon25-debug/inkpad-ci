// STARKPad DEX: the pools the engine quotes locally, and paths through them (pure, no I/O).
//
// A pool's live numbers (price, liquidity, reserves) sit in a World: a map from pool id to an
// immutable snapshot. Quoting a path reads the world and returns the snapshots it would leave
// behind, so a split can be simulated chunk by chunk on one world (paths that share a pool see
// each other's price impact, exactly as one transaction would), and nothing is mutated in place.
import { clSpot, clSwap, type ClState } from "./ekuboMath";

/** Uniswap V2 exact-input output (JediSwap v1, 10KSwap), as the pair computes it on chain
 *  (same as lib/starknet/aggregator.ts v2Out, kept here so this module has no imports). */
export function v2Out(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inAfterFee = amountIn * (10_000n - feeBps);
  return (inAfterFee * reserveOut) / (reserveIn * 10_000n + inAfterFee);
}

export type Venue = "ekubo" | "jediV1" | "tenK";

export const VENUE_NAME: Record<Venue, string> = { ekubo: "Ekubo", jediV1: "JediSwap", tenK: "10KSwap" };

/** An Ekubo pool key, addresses as 0x-hex, fee as a 0.128 fraction. */
export interface EkuboKey {
  token0: string;
  token1: string;
  fee: bigint;
  tickSpacing: number;
  extension: string;
}

export interface EkuboPool {
  kind: "ekubo";
  id: string;
  venue: "ekubo";
  key: EkuboKey;
  token0: string;
  token1: string;
  /** The static half of the state: fee, initialized ticks and their deltas, band coverage. */
  fee: bigint;
  ticks: number[];
  nets: bigint[];
  complete: boolean;
  /** When not complete: the tick range that was read. */
  bandLo?: number;
  bandHi?: number;
}

export interface V2Pool {
  kind: "v2";
  id: string;
  venue: "jediV1" | "tenK";
  pair: string;
  token0: string;
  token1: string;
  feeBps: bigint;
}

export type DexPool = EkuboPool | V2Pool;

export type EkuboSnap = { sqrt: bigint; liquidity: bigint; tick: number; idx: number };
export type V2Snap = { r0: bigint; r1: bigint };
export type Snap = EkuboSnap | V2Snap;
export type World = Map<string, Snap>;

export interface Hop {
  pool: DexPool;
  tokenIn: string;
  tokenOut: string;
}
export interface Path {
  hops: Hop[];
  /** Stable identity: the pools and directions it uses. */
  id: string;
}

export const norm = (a: string) => "0x" + BigInt(a).toString(16);
export const same = (a: string, b: string) => BigInt(a) === BigInt(b);

export function pathOf(hops: Hop[]): Path {
  return { hops, id: hops.map((h) => `${h.pool.id}>${norm(h.tokenOut)}`).join("|") };
}

const clOf = (p: EkuboPool, s: EkuboSnap): ClState => ({ ...s, fee: p.fee, ticks: p.ticks, nets: p.nets, complete: p.complete, bandLo: p.bandLo, bandHi: p.bandHi });

export interface PoolSwap {
  out: bigint;
  full: boolean;
  snap: Snap;
  crossings: number;
}

/** Exact-input swap through one pool on a snapshot (nothing mutated). */
export function swapPool(pool: DexPool, snap: Snap, tokenIn: string, amount: bigint): PoolSwap {
  if (pool.kind === "ekubo") {
    const s = snap as EkuboSnap;
    const token1In = same(tokenIn, pool.token1);
    const r = clSwap(clOf(pool, s), amount, token1In);
    return { out: r.out, full: r.full && r.out > 0n, snap: r.after, crossings: r.crossings };
  }
  const s = snap as V2Snap;
  const in0 = same(tokenIn, pool.token0);
  const [rIn, rOut] = in0 ? [s.r0, s.r1] : [s.r1, s.r0];
  const out = v2Out(amount, rIn, rOut, pool.feeBps);
  const next = in0 ? { r0: s.r0 + amount, r1: s.r1 - out } : { r0: s.r0 - out, r1: s.r1 + amount };
  return { out, full: out > 0n, snap: next, crossings: 0 };
}

/** Output per unit input at the current price, fees in (ranking only). */
export function spotOf(pool: DexPool, snap: Snap, tokenIn: string): number {
  if (pool.kind === "ekubo") return clSpot(clOf(pool, snap as EkuboSnap), same(tokenIn, pool.token1));
  const s = snap as V2Snap;
  const in0 = same(tokenIn, pool.token0);
  const [rIn, rOut] = in0 ? [s.r0, s.r1] : [s.r1, s.r0];
  return rIn > 0n ? (Number(rOut) / Number(rIn)) * (1 - Number(pool.feeBps) / 10_000) : 0;
}

export interface PathSwap {
  out: bigint;
  full: boolean;
  crossings: number;
  writes: [string, Snap][];
}

/** A whole path on a world: each hop takes exactly what the hop before gave. A pool the path
 *  passes twice sees its own first visit. Not filled = some hop ran out of (known) liquidity. */
export function swapPath(path: Path, amount: bigint, world: World): PathSwap {
  const local = new Map<string, Snap>();
  let carry = amount, crossings = 0;
  for (const h of path.hops) {
    const snap = local.get(h.pool.id) ?? world.get(h.pool.id);
    if (!snap || carry <= 0n) return { out: 0n, full: false, crossings, writes: [] };
    const r = swapPool(h.pool, snap, h.tokenIn, carry);
    if (!r.full) return { out: 0n, full: false, crossings, writes: [] };
    local.set(h.pool.id, r.snap);
    carry = r.out;
    crossings += r.crossings;
  }
  return { out: carry, full: true, crossings, writes: [...local] };
}

/** Product of the hops' spot rates (output per input at zero size). */
export function pathSpot(path: Path, world: World): number {
  let r = 1;
  for (const h of path.hops) {
    const s = world.get(h.pool.id);
    if (!s) return 0;
    r *= spotOf(h.pool, s, h.tokenIn);
  }
  return r;
}

/**
 * Every path from `sell` to `buy` of at most `maxHops` pools, middle tokens limited to `hubs`, no
 * token visited twice, no pool used twice.
 */
export function enumeratePaths(pools: DexPool[], sell: string, buy: string, hubs: string[], maxHops = 3): Path[] {
  const byToken = new Map<string, DexPool[]>();
  for (const p of pools) for (const t of [p.token0, p.token1]) {
    const k = norm(t);
    if (!byToken.has(k)) byToken.set(k, []);
    byToken.get(k)!.push(p);
  }
  const hubSet = new Set(hubs.map(norm));
  const out: Path[] = [];
  const target = norm(buy);
  const walk = (at: string, hops: Hop[], seen: Set<string>) => {
    if (hops.length >= maxHops) return;
    for (const p of byToken.get(at) ?? []) {
      if (hops.some((h) => h.pool.id === p.id)) continue;
      const next = norm(same(p.token0, at) ? p.token1 : p.token0);
      const hop = { pool: p, tokenIn: at, tokenOut: next };
      if (next === target) {
        out.push(pathOf([...hops, hop]));
        continue;
      }
      if (!hubSet.has(next) || seen.has(next)) continue;
      seen.add(next);
      walk(next, [...hops, hop], seen);
      seen.delete(next);
    }
  };
  walk(norm(sell), [], new Set([norm(sell)]));
  return out;
}

/**
 * Units of `to` per unit of `from`, measured by swapping `probe` of `from` through every path of at
 * most `maxHops` and keeping the best FILLED output. Unlike the best spot over paths, a dust pool
 * with a broken price cannot win: it cannot fill the probe. 0 when nothing fills.
 * (Used to value gas: the replay of 2026-12-13 run 3 priced STRK>ETH gas ~1e6x too high from spots.)
 */
export function rateBySwap(pools: DexPool[], from: string, to: string, probe: bigint, world: World, hubs: string[], maxHops = 2): number {
  if (same(from, to)) return 1;
  let best = 0n;
  for (const p of enumeratePaths(pools, from, to, hubs, maxHops)) {
    const r = swapPath(p, probe, world);
    if (r.full && r.out > best) best = r.out;
  }
  return best > 0n ? Number(best) / Number(probe) : 0;
}
