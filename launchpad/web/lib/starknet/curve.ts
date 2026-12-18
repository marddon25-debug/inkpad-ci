// The price path of a Starknet launch pool (single-sided liquidity from the opening price up):
// a bonding curve in closed form. M0 = opening market cap, V0 = the pooled supply's value at
// opening (M0 x pooled share). Buying Q (USD, after the 1% pool fee) moves the price along
// sqrt(P) = sqrt(P0) * (1 + Q/V0), so:
//   market cap  M(Q) = M0 * (1 + Q/V0)^2
//   share sold  f(Q) = Q / (V0 + Q)     (of the pooled supply)
//   to reach M  Q(M) = V0 * (sqrt(M/M0) - 1)
// (The range's upper end is the top of Ekubo's price axis, out of reach of any real market.)

export const POOL_FEE = 0.01;

export interface CurveInput {
  startMcapUsd: number;
  pooledPct: number; // 0-100
  /** pool fee as a fraction (0.01 = the 1% tier, 0.003 = 0.3%) */
  poolFee?: number;
}
const fee = (c: CurveInput) => c.poolFee ?? POOL_FEE;

const v0 = (c: CurveInput) => c.startMcapUsd * (c.pooledPct / 100);

/** Market cap after `buysUsd` of net buying (fee taken out). */
export const mcapAfter = (c: CurveInput, buysUsd: number) => c.startMcapUsd * (1 + (buysUsd * (1 - fee(c))) / v0(c)) ** 2;
/** Share of the pooled supply sold after `buysUsd` of net buying. */
export const soldAfter = (c: CurveInput, buysUsd: number) => {
  const q = buysUsd * (1 - fee(c));
  return q / (v0(c) + q);
};
/** Net buying (USD, fee included) it takes to reach a market cap. */
export const buysToReach = (c: CurveInput, mcapUsd: number) => (mcapUsd <= c.startMcapUsd ? 0 : (v0(c) * (Math.sqrt(mcapUsd / c.startMcapUsd) - 1)) / (1 - fee(c)));
/** Market cap at a given share of the pooled supply sold (0-1). */
export const mcapAtSold = (c: CurveInput, f: number) => c.startMcapUsd / (1 - Math.min(f, 0.999999)) ** 2;

/** Milestones worth showing for a launch: round caps above the opening one. */
/** pump.fun's graduation market cap: the milestone every memecoin trader knows. */
export const PUMP_GRADUATION_USD = 69_000;
export function milestones(c: CurveInput): { mcapUsd: number; buysUsd: number; sold: number }[] {
  const steps = [10_000, PUMP_GRADUATION_USD, 250_000, 1_000_000, 10_000_000, 100_000_000];
  return steps
    .filter((m) => m > c.startMcapUsd * 1.5)
    .slice(0, 4)
    .map((m) => ({ mcapUsd: m, buysUsd: buysToReach(c, m), sold: soldAfter(c, buysToReach(c, m)) }));
}

/** Points for a chart of market cap against net buying, log-spaced. */
export function curvePoints(c: CurveInput, maxBuysUsd: number, n = 48): { buysUsd: number; mcapUsd: number }[] {
  const out: { buysUsd: number; mcapUsd: number }[] = [];
  for (let i = 0; i <= n; i++) {
    const q = (maxBuysUsd * i) / n;
    out.push({ buysUsd: q, mcapUsd: mcapAfter(c, q) });
  }
  return out;
}

/** Launch presets: a starting point, editable after. */
// "Pump" is pump.fun's own curve: a ~$5K start with everything in the pool rises on the same
// x*y=k path pump.fun's virtual reserves do, ~$13.6K of buys to its $69K graduation cap.
export const PRESETS = [
  { key: "pump", label: "Pump", hint: "pump.fun's curve: $5K start, all in the pool", startMcapUsd: 5_000, pooledPct: 100 },
  { key: "community", label: "Community", hint: "95% pooled, 5% to you for rewards", startMcapUsd: 10_000, pooledPct: 95 },
  { key: "deep", label: "Deep", hint: "higher opening cap: steadier price", startMcapUsd: 50_000, pooledPct: 100 },
] as const;
