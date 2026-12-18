// STARKPad DEX: the route search (pure, no I/O). Given the candidate paths and one world of pool
// snapshots, find the split of the input that gives the most output NET OF GAS.
//
// 1. Water-filling: the input goes in small chunks, each to the path whose NEXT chunk buys the most
//    on the world as the earlier chunks left it. That equalises marginal prices across the paths
//    (the optimum for concave pools), and paths that share a pool see each other's impact.
// 2. Gas: every path used costs its gas. Paths whose share does not pay for their gas are dropped
//    one at a time (the rest re-filled) while that raises the net.
// 3. Refinement: shares move between paths in halving steps while the exact total rises.
// Every total is an exact local simulation in execution order (paths one after another on a fresh
// world), never a sum of separately quoted pieces.
import { pathSpot, swapPath, type Path, type Snap, type World } from "./pools";

export interface Leg {
  path: Path;
  amountIn: bigint;
  out: bigint;
}

export interface Split {
  legs: Leg[];
  /** Σ output, exact on the world (before gas). */
  out: bigint;
  /** out minus the gas of every path used, in output units. */
  net: bigint;
  gas: bigint;
}

export interface SearchOptions {
  /** Gas of using a path, in output-token units (0 when unknown). */
  gasOut: (p: Path) => bigint;
  chunks?: number;
  /** Most paths in one route (Router v1 takes 16). */
  maxLegs?: number;
  /** Stop refining after this many exact evaluations. */
  maxEvals?: number;
}

/** Exact outputs of an allocation, paths run one after another on a fresh copy of the world. */
export function evaluate(paths: Path[], amounts: bigint[], world: World, gasOut: (p: Path) => bigint): Split | null {
  const w: World = new Map(world);
  const legs: Leg[] = [];
  let out = 0n, gas = 0n;
  for (let i = 0; i < paths.length; i++) {
    if (amounts[i] <= 0n) continue;
    const r = swapPath(paths[i], amounts[i], w);
    if (!r.full) return null;
    for (const [k, v] of r.writes) w.set(k, v);
    legs.push({ path: paths[i], amountIn: amounts[i], out: r.out });
    out += r.out;
    gas += gasOut(paths[i]);
  }
  return legs.length ? { legs, out, net: out - gas, gas } : null;
}

/** Greedy water-fill of `amountIn` over `use` (indexes into paths); amounts per path. */
function waterFill(paths: Path[], use: number[], amountIn: bigint, world: World, chunks: number): bigint[] | null {
  const w: World = new Map(world);
  const amounts = paths.map(() => 0n);
  const step = amountIn / BigInt(chunks);
  if (step <= 0n) return null;
  let left = amountIn;
  while (left > 0n) {
    const size = left < 2n * step ? left : step;
    let best = -1, bestOut = 0n;
    let bestWrites: [string, Snap][] = [];
    for (const i of use) {
      const r = swapPath(paths[i], size, w);
      if (r.full && r.out > bestOut) {
        best = i;
        bestOut = r.out;
        bestWrites = r.writes;
      }
    }
    if (best < 0) return null; // nothing can take the rest
    for (const [k, v] of bestWrites) w.set(k, v);
    amounts[best] += size;
    left -= size;
  }
  return amounts;
}

/**
 * The best split of `amountIn` over `paths` (net of gas), or null when nothing fills the size.
 * The best single path is always a candidate, so a split is never worse than its best part.
 */
export function bestSplit(paths: Path[], amountIn: bigint, world: World, opts: SearchOptions): Split | null {
  if (!paths.length || amountIn <= 0n) return null;
  const chunks = opts.chunks ?? 64;
  const maxLegs = opts.maxLegs ?? 16;
  const maxEvals = opts.maxEvals ?? 400;
  let evals = 0;
  const ev = (amounts: bigint[]) => (evals++, evaluate(paths, amounts, world, opts.gasOut));
  const better = (a: Split | null, b: Split | null) => (!b ? a : !a ? b : b.net > a.net ? b : a);

  let best: Split | null = null;
  // Every single path at the full size.
  for (let i = 0; i < paths.length; i++) best = better(best, ev(paths.map((_, j) => (j === i ? amountIn : 0n))));

  // Water-fill over all, then drop paths that do not pay for their gas.
  let use = paths.map((_, i) => i);
  let amounts = waterFill(paths, use, amountIn, world, chunks);
  let cur = amounts ? ev(amounts) : null;
  for (let round = 0; cur && amounts && round < paths.length; round++) {
    const active = use.filter((i) => amounts![i] > 0n);
    if (active.length <= 1 && active.length <= maxLegs) break;
    let bestDrop: { use: number[]; amounts: bigint[]; split: Split } | null = null;
    for (const d of active) {
      const u = active.filter((i) => i !== d);
      const a = waterFill(paths, u, amountIn, world, chunks);
      const s = a ? ev(a) : null;
      if (s && (!bestDrop || s.net > bestDrop.split.net)) bestDrop = { use: u, amounts: a!, split: s };
    }
    const tooMany = active.length > maxLegs;
    if (!bestDrop || (!tooMany && bestDrop.split.net <= cur.net)) break;
    use = bestDrop.use;
    amounts = bestDrop.amounts;
    cur = bestDrop.split;
  }
  if (cur && amounts && cur.legs.length <= maxLegs) {
    // Refine: move shares between active paths (and onto unused ones) in halving steps.
    let delta = amountIn / BigInt(chunks * 2);
    const minDelta = amountIn / 20_000n > 0n ? amountIn / 20_000n : 1n;
    while (delta >= minDelta && evals < maxEvals) {
      let moved = false;
      const active = amounts.map((a, i) => (a > 0n ? i : -1)).filter((i) => i >= 0);
      for (const from of active) {
        for (const to of use) {
          if (to === from || amounts[from] < delta || evals >= maxEvals) continue;
          if (amounts[to] === 0n && active.length >= maxLegs) continue;
          const a = amounts.slice();
          a[from] -= delta;
          a[to] += delta;
          const s = ev(a);
          if (s && s.net > cur!.net) {
            amounts = a;
            cur = s;
            moved = true;
          }
        }
      }
      if (!moved) delta /= 2n;
    }
    best = better(best, cur);
  }
  return best;
}

/**
 * Keep the paths worth searching: the best `byOut` by their own full-size output (the deep ones)
 * and the best `bySpot` by zero-size price (the cheap ones a split adds at the margin).
 */
export function shortlist(paths: Path[], amountIn: bigint, world: World, byOut = 12, bySpot = 6): Path[] {
  const rated = paths.map((p) => ({ p, out: swapPath(p, amountIn, world), spot: pathSpot(p, world) }));
  const deep = rated.filter((r) => r.out.full).sort((a, b) => (b.out.out > a.out.out ? 1 : b.out.out < a.out.out ? -1 : 0)).slice(0, byOut).map((r) => r.p);
  const cheap = rated.filter((r) => r.spot > 0).sort((a, b) => b.spot - a.spot).slice(0, bySpot).map((r) => r.p);
  const out: Path[] = [];
  for (const p of [...deep, ...cheap]) if (!out.some((x) => x.id === p.id)) out.push(p);
  return out;
}
