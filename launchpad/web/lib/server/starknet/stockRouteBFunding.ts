import "server-only";
// STARKPad stock route B, server side of the BUY funding leg (pure parts and the browser's checks:
// lib/starknet/stockRouteBFunding.ts). Reads Layerswap's live limits for both source tokens, picks the path, and for the
// ETH path plans the Starknet USDC -> ETH swap through the site's own planner (lib/server/starknet/swap.ts planSwap,
// called, never edited; Ekubo only, so the browser can check every call) and quotes Layerswap on the ETH it deposits.
// Every transport is injected (FundingIo) so the decision is tested on mocks (scripts/stock-route-b-funding.test.mjs).
// Kill switch: STOCK_ROUTE_B_ETH_LEG=0 turns the ETH path off (USDC direct only); STOCK_ROUTE_B_FUNDING_FORCE=eth sends
// every buy that fits through ETH (the day-1 smoke test). Route B itself stays behind STARKNET_STOCK_ROUTE_B=1.
import {
  ETH_LS_SLIPPAGE_MAX_BPS, ethDepositWei, ethSwapProblem, pickFunding, type FundingLimits, type FundingPick,
} from "../../starknet/stockRouteBFunding";
import type { SnCall } from "../../starknet/stockRouteB";
import { SN_USDC } from "../../starknet/stockRoute";

export const ethLegOn = () => process.env.STOCK_ROUTE_B_ETH_LEG !== "0";
/** Day-1 smoke test only (docs/STOCK_ROUTE_B_GO.md): STOCK_ROUTE_B_FUNDING_FORCE=eth sends every buy that fits the ETH
 *  route through it. Unset it after the test. */
export const ethPreferred = () => process.env.STOCK_ROUTE_B_FUNDING_FORCE === "eth";

/** Layerswap GET /limits data, as it answers. */
export interface LsLimitsRaw { min_amount?: number; max_amount?: number; min_amount_in_usd?: number; max_amount_in_usd?: number }
export interface LsQuoteOut { receive: bigint; minReceive: bigint; feeUsd: number; seconds: number }
export interface PlanOut { route: string; calls: SnCall[]; buy: { minimum: string; expected: string }; poolFeesPct?: number | null; priceImpactPct?: number | null }
export interface FundingIo {
  limits(src: "USDC" | "ETH"): Promise<LsLimitsRaw>;
  /** Layerswap's quote for `wei` Starknet ETH -> RH USDG (6 dp out). */
  quoteEth(wei: bigint): Promise<LsQuoteOut>;
  /** The site's Starknet swap planner: USDC (raw 6 dp) -> ETH for `taker`. */
  plan(p: { taker: string; amount6: bigint; quoteOnly: boolean }): Promise<PlanOut>;
}

const fail = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const n = (v: unknown) => Number(v);
const floor6 = (x: number) => BigInt(Math.floor(Math.round(x * 1e7) / 10));
/** Layerswap's ETH limits are decimals with at most 8 places: exact on the 1e10 wei grid. */
const weiOf = (eth: number) => {
  const [i, f = ""] = eth.toFixed(8).split(".");
  return (BigInt(i) * 100_000_000n + BigInt(f.padEnd(8, "0"))) * 10n ** 10n;
};

/** Both routes' limits, read now (never cached: a quote and a confirm each read their own). Unreadable = null. */
export async function readFundingLimits(io: FundingIo): Promise<FundingLimits> {
  const [u, e] = await Promise.all([io.limits("USDC").catch(() => null), io.limits("ETH").catch(() => null)]);
  const usdc = u && n(u.min_amount) >= 0 && n(u.max_amount) > 0 ? { min6: BigInt(Math.ceil(n(u.min_amount) * 1e6)), max6: floor6(n(u.max_amount)) } : null;
  const eth = e && n(e.min_amount) > 0 && n(e.max_amount) > 0 && n(e.min_amount_in_usd) > 0 && n(e.max_amount_in_usd) > 0
    ? { min6: BigInt(Math.ceil(n(e.min_amount_in_usd) * 1e6)), max6: floor6(n(e.max_amount_in_usd)), minWei: weiOf(n(e.min_amount)), maxWei: weiOf(n(e.max_amount)) }
    : null;
  return { usdc, eth };
}

export async function pickBuyFunding(io: FundingIo, amount6: bigint, ethOn = ethLegOn()): Promise<{ pick: FundingPick; limits: FundingLimits }> {
  const limits = await readFundingLimits(io);
  return { pick: pickFunding(amount6, limits, ethOn, ethOn && ethPreferred()), limits };
}

export interface EthLeg { wei: bigint; swapCalls: SnCall[]; ethExpected: bigint; q: LsQuoteOut; route: string; poolFeesPct: number | null; priceImpactPct: number | null }

/** The ETH path for `amount6` USDC: the swap (Ekubo only, at least `wei` ETH to `taker`), the deposit size and
 *  Layerswap's quote on it. Refuses (never starts an order) when the deposit falls outside Layerswap's ETH limits, the
 *  swap's calls don't pass the browser's own check, or Layerswap's room on the quote is wider than expected. */
export async function ethLeg(io: FundingIo, p: { amount6: bigint; taker: string; quoteOnly: boolean; limits: FundingLimits }): Promise<EthLeg> {
  const lim = p.limits.eth;
  if (!lim) throw fail("Couldn't read Layerswap's ETH limits: try again shortly.", 503);
  const plan = await io.plan({ taker: p.taker, amount6: p.amount6, quoteOnly: p.quoteOnly }).catch((e) => {
    throw fail(`Couldn't price the USDC -> ETH swap on Starknet: ${e instanceof Error ? e.message : "try again"}.`, 503);
  });
  if (plan.route !== "ekubo" && plan.route !== "ekubo-split") throw fail("The Starknet swap took a route this page can't check: try again.", 503);
  const minimum = BigInt(plan.buy.minimum), ethExpected = BigInt(plan.buy.expected);
  const wei = ethDepositWei(minimum);
  if (wei <= 0n || wei < lim.minWei) throw fail("Too small for Layerswap's ETH route: try a larger amount.");
  if (wei > lim.maxWei) throw fail("Too large for Layerswap's ETH route right now: try a smaller amount.");
  const bad = ethSwapProblem(plan.calls, { usdc: SN_USDC, amount6: p.amount6, snUser: p.taker, wei });
  if (bad) throw fail(`The Starknet swap didn't check out (${bad}): nothing was made.`, 502);
  const q = await io.quoteEth(wei);
  // Layerswap's min_receive is the order's guaranteed arrival (minIn): its room must stay what was measured (2.5%)
  if (q.minReceive <= 0n || q.minReceive * 10_000n < q.receive * (10_000n - ETH_LS_SLIPPAGE_MAX_BPS)) throw fail("Layerswap's ETH quote has unusual room right now: try again shortly.", 503);
  return { wei, swapCalls: plan.calls, ethExpected, q, route: plan.route, poolFeesPct: plan.poolFeesPct ?? null, priceImpactPct: plan.priceImpactPct ?? null };
}

/** The default planner: the site's own swap planner, Ekubo only, no app swap fee (the stock route charges its own). */
export async function defaultPlan(p: { taker: string; amount6: bigint; quoteOnly: boolean }): Promise<PlanOut> {
  const { planSwap } = await import("./swap");
  const { SN_ETH } = await import("../../starknet/stockRouteBFunding");
  const dec = `${p.amount6 / 1_000_000n}.${(p.amount6 % 1_000_000n).toString().padStart(6, "0")}`;
  return planSwap({ taker: p.taker, sell: SN_USDC, buy: SN_ETH, amount: dec, quoteOnly: p.quoteOnly }, { only: "ekubo", noFee: true });
}
