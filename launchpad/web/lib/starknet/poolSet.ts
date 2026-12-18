// A token's Ekubo pools on STARKPad: which pool sets the price, which count as real liquidity, and what the tape, the
// chart, the stats and the Pools list take from each. Pure (no imports, no network): scripts/sn-pool-set.test.mjs.
//
// THE PRICE RULE (owner 2026-12-10)
//   1. A token pinned to one pool (lib/starknet/poolPolicy.json, live on chain) is priced by that pool, however deep the
//      others are: it is where every STARKPad trade of the token goes.
//   2. Otherwise the DEEPEST pool sets the price: the most quote-side liquidity in USD (the money a seller can take out
//      of it; a token-only range can't make a pool look deep), as before. The pool that set it last keeps it until
//      another one is PRICE_SWITCH times deeper, so two pools of about the same depth never flip the price between them.
//   The header price is that pool's spot; the live price moves only with that pool's fills (`priceAfterUsd`).
//
// REAL vs DUST
//   A pool is REAL when it holds at least REAL_MIN_USD and at least REAL_SHARE of the deepest pool's liquidity; the
//   price pool always is. Real pools add to the token's liquidity and draw candles (each fill at its own pool's price
//   after the trade, in USD). A DUST pool never sets the price, never draws a candle and adds nothing to liquidity.
//
// THE TAPE, VOLUME AND TRADE COUNTS
//   Every landed trade of the token in any pool STARKPad can price is listed once (one row per transaction, wallet and
//   side: lib/tapeLegs.ts), at the price it actually got, in USD. The only fills left out are dust-pool fills more than
//   DUST_BAND times off the price pool's fills around them (a mispriced pool, or a fill stored before the main-leg
//   pricing fix), as market.ts sane() already does. There is no dollar floor: a $0.49 sell is a trade (2026-12-10: tx
//   0x435d4cc2... sold 26,813.8 STARKPAD for 0.4856 USDC in a 40%-fee STARKPAD/USDC pool and never reached the tape,
//   dropped by the old side-pool guard's $1 floor and its 1.5x band). Volume and buys/sells count the same trades.

/** A pool of the token as the market read measured it (for pricePool: its quote side in USD; for realPools and
 *  totalLiquidity: its liquidity in USD, both sides at the price, market.ts honestLiquidity). */
export interface PoolDepth { id: string; liquidityUsd: number }
/** The Pools list's row (API and page): nothing in it names another launchpad, only pairs and numbers. */
export interface PoolRow {
  id: string;
  quote: string;
  quoteSymbol: string;
  /** the pool fee in percent */
  feePct: number;
  /** USD, null = unread ("-") */
  liquidityUsd: number | null;
  /** USD over the last 24 h, null = unknown ("-") */
  vol24Usd: number | null;
  /** the pool that sets the price */
  price: boolean;
  /** real liquidity (counts for liquidity and candles) */
  real: boolean;
  /** the token's pinned pool (lib/starknet/poolPolicy.json) */
  pinned?: boolean;
}
/** What a read path needs to know about a token's pools: the price pool and the real ones (ids). */
export interface PoolSet { price?: string; real?: readonly string[] }

export const PRICE_SWITCH = 1.25;
export const REAL_MIN_USD = 500;
export const REAL_SHARE = 0.02;
export const DUST_BAND = 3;
export const POOLS_MAX = 16;

/** The pool that sets the price (rule above). `pinned`: the live policy pool's id; `prev`: the pool that set it last. */
export function pricePool(pools: readonly PoolDepth[], opts: { pinned?: string | null; prev?: string | null } = {}): string | undefined {
  if (opts.pinned && pools.some((p) => p.id === opts.pinned)) return opts.pinned;
  const ok = pools.filter((p) => Number.isFinite(p.liquidityUsd) && p.liquidityUsd >= 0);
  if (!ok.length) return pools[0]?.id;
  const deepest = ok.reduce((a, b) => (b.liquidityUsd > a.liquidityUsd ? b : a));
  const prev = opts.prev ? ok.find((p) => p.id === opts.prev) : undefined;
  if (prev && prev.liquidityUsd * PRICE_SWITCH >= deepest.liquidityUsd) return prev.id;
  return deepest.id;
}

/** The real pools' ids (the price pool always among them). */
export function realPools(pools: readonly PoolDepth[], price: string | undefined): string[] {
  const deepest = Math.max(0, ...pools.map((p) => (Number.isFinite(p.liquidityUsd) ? p.liquidityUsd : 0)));
  const floor = Math.max(REAL_MIN_USD, REAL_SHARE * deepest);
  const out = pools.filter((p) => p.id === price || p.liquidityUsd >= floor).map((p) => p.id);
  return price && !out.includes(price) ? [price, ...out] : out;
}

/** The token's liquidity: its real pools' together. */
export const totalLiquidity = (pools: readonly PoolDepth[], real: readonly string[]): number =>
  pools.filter((p) => real.includes(p.id) && p.liquidityUsd > 0).reduce((s, p) => s + p.liquidityUsd, 0);

interface Fill { time: number; priceUsd: number; valueUsd: number; pool?: string; priceAfterUsd?: number; poolAfterUsd?: number }

/** The tape's fills: every fill, but a dust-pool one more than DUST_BAND off the median of the ~10 nearest price-pool
 *  fills (too few of those to judge: kept). Price pool unknown: the pool with the most USD volume stands in. */
export function tapeFills<T extends Fill>(fills: readonly T[], set: PoolSet = {}, band = DUST_BAND): T[] {
  let price = set.price;
  if (!price || !fills.some((f) => f.pool === price)) {
    const vol = new Map<string, number>();
    for (const f of fills) if (f.pool) vol.set(f.pool, (vol.get(f.pool) ?? 0) + (f.valueUsd > 0 ? f.valueUsd : 0));
    price = [...vol.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? price;
  }
  const real = new Set(set.real ?? []);
  if (price) real.add(price);
  const idx: number[] = [];
  fills.forEach((f, i) => { if (f.pool === price && f.priceUsd > 0) idx.push(i); });
  return fills.filter((f, i) => {
    if (!f.pool || real.has(f.pool)) return true;
    if (!(f.priceUsd > 0)) return false;
    const near = idx.map((j) => [Math.abs(j - i), fills[j].priceUsd] as const).sort((a, b) => a[0] - b[0]).slice(0, 10).map((x) => x[1]).sort((a, b) => a - b);
    if (near.length < 3) return true;
    const med = near[Math.floor(near.length / 2)];
    return f.priceUsd < med * band && f.priceUsd > med / band;
  });
}

/** The chart's fills: the real pools' only, each at its own pool's price after the trade (`poolAfterUsd` for a pool
 *  other than the price pool; the price pool's is `priceAfterUsd` already). null when the pool set is unknown (the
 *  caller keeps its main-pool rule). Fills without a pool id are kept. */
export function chartFills<T extends Fill>(fills: readonly T[], set: PoolSet | null | undefined): T[] | null {
  if (!set?.real?.length) return null;
  const real = new Set(set.real);
  if (set.price) real.add(set.price);
  return fills
    .filter((f) => !f.pool || real.has(f.pool))
    .map((f) => (f.pool && f.pool !== set.price && f.poolAfterUsd && f.poolAfterUsd > 0 && !(f.priceAfterUsd && f.priceAfterUsd > 0) ? { ...f, priceAfterUsd: f.poolAfterUsd } : f));
}

/** Each pool's 24 h volume: from the fills when they reach back 24 h (`covered`), else Ekubo's index figure when it
 *  lists the pool, else unknown. Rows deepest first (unknown liquidity last), at most POOLS_MAX. */
export function poolRows(
  pools: readonly (Omit<PoolRow, "vol24Usd"> & { indexVol24Usd?: number | null })[],
  fills: readonly Fill[],
  nowS: number,
  covered: boolean,
): PoolRow[] {
  const since = nowS - 86_400;
  const vol = new Map<string, number>();
  if (covered) for (const f of fills) if (f.pool && f.time >= since && f.valueUsd > 0) vol.set(f.pool, (vol.get(f.pool) ?? 0) + f.valueUsd);
  return [...pools]
    .sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1))
    .slice(0, POOLS_MAX)
    .map(({ indexVol24Usd, ...p }) => ({ ...p, vol24Usd: covered ? vol.get(p.id) ?? 0 : typeof indexVol24Usd === "number" && Number.isFinite(indexVol24Usd) && indexVol24Usd >= 0 ? indexVol24Usd : null }));
}

/** The read paths' pool set from a token's Pools list. */
export function poolSetOf(rows: readonly Pick<PoolRow, "id" | "price" | "real">[] | null | undefined): PoolSet | null {
  if (!rows?.length) return null;
  return { price: rows.find((r) => r.price)?.id, real: rows.filter((r) => r.real).map((r) => r.id) };
}
