import "server-only";
import { LruMap } from "@/lib/lruMap";
import { EKUBO, LAUNCH_TIERS } from "../../starknet/constants";
import type { PoolKey } from "../../starknet/ekubo";
import { snAddress } from "../../starknet/encode";
import { ROUTE, routeBenched } from "../../starknet/routeHealth";

// Ekubo pools for a pair, with no other server dependency (the swap planner, the market reader and
// the StarkPad Router's pathfinder all use it).

const SN_MAIN_CHAIN = "23448594291968334";
/** Launchy's pool shape (every Launchy launch): 1% fee, tick spacing 20000, one of its two
 *  extensions. Ekubo's index misses some of these pools, so they are always tried. */
export const LAUNCHY_POOL_SHAPES = [
  { fee: 3402823669209384634633746074317682114n, tickSpacing: 20000, extension: "0x6c90ced674399bf62eb83b6288e16c62c5e5a33819ce903452d8b278e739d52" },
  { fee: 3402823669209384634633746074317682114n, tickSpacing: 20000, extension: "0x6d7662a861e570189e5d6967827c4c802842609996b7f2cdf236cb572c930a3" },
];
const poolCache = new LruMap<string, { at: number; keys: PoolKey[]; ok: boolean }>(2000); // bounded, LRU (2026-12-07 perf audit)
/** Every Ekubo pool for a pair: Ekubo's own index (only pools on Ekubo's core) plus Launchy's
 *  shapes. A failed index answer is remembered 15 s at most, a good one 5 minutes. */
/** `shapes: false` = only the pools Ekubo's index lists (a pair of majors has no launch pools, and
 *  every guessed shape costs a quote). */
export async function ekuboPairPools(a: string, b: string, opts: { shapes?: boolean } = {}): Promise<PoolKey[]> {
  const [t0, t1] = BigInt(a) < BigInt(b) ? [snAddress(a), snAddress(b)] : [snAddress(b), snAddress(a)];
  const ck = `${t0}:${t1}`;
  let hit = poolCache.get(ck);
  // Index benched by the swap watchdog (down or hanging): a stale answer is kept, and with none the known shapes below
  // are tried at once, instead of every quote waiting 5 s on the index.
  // (the placeholder is not cached: the index is asked again the moment it is unbenched)
  if (routeBenched(ROUTE.ekuboIndex)) hit ??= { at: Date.now(), keys: [], ok: false };
  else if (!hit || Date.now() - hit.at > (hit.ok ? 300_000 : 15_000)) {
    let keys: PoolKey[] = [];
    let ok = false;
    try {
      const r = await fetch(`https://prod-api.ekubo.org/pair/${SN_MAIN_CHAIN}/${t0}/${t1}/pools`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const j = (await r.json()) as { topPools?: { fee: string; tick_spacing: number; core_address: string; extension: string }[] };
        keys = (j.topPools ?? [])
          .filter((p) => BigInt(p.core_address) === BigInt(EKUBO.core))
          .slice(0, 6)
          .map((p) => ({ token0: t0, token1: t1, fee: BigInt(p.fee), tickSpacing: Number(p.tick_spacing), extension: "0x" + BigInt(p.extension).toString(16) }));
        ok = true;
      }
    } catch {
      /* index down: the known shapes below still get tried */
    }
    hit = { at: Date.now(), keys, ok };
    poolCache.set(ck, hit);
  }
  // Also STARKPad's own launch pools (1% and 0.3% tiers, no extension): a launch is tradeable
  // the moment it lands, before any index (or our own registry) has it.
  const launchShapes = Object.values(LAUNCH_TIERS).map((t) => ({ fee: t.fee, tickSpacing: t.tickSpacing, extension: "0x0" }));
  if (opts.shapes === false) return hit.keys;
  const all = [...hit.keys, ...LAUNCHY_POOL_SHAPES.map((s) => ({ token0: t0, token1: t1, ...s })), ...launchShapes.map((s) => ({ token0: t0, token1: t1, ...s }))];
  const id = (k: PoolKey) => `${k.fee}:${k.tickSpacing}:${BigInt(k.extension)}`;
  return all.filter((k, i) => all.findIndex((x) => id(x) === id(k)) === i);
}

