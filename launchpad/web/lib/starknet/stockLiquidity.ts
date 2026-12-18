// STARKPad stock liquidity (launchpad/docs/STOCK_LIQUIDITY_DESIGN.md): users pair an S- stock token with USDC in a
// public Starknet pool and earn the pool's swap fee. Nothing here mints: a pool only ever holds S- tokens that already
// exist, and an S- token only exists once its real share is locked (route B). No STARKPad contract, no STARKPad funds:
// the position is an NFT in the user's own wallet and only that wallet can take it out.
//
// Pure (no network, no React, no SDK): the pool key, price and range math, the deposit / exit / fee-collect calls, the
// "USDC only" split, the fee and price-divergence numbers the page prints, and the decoders for what the chain answers.
// Tested in scripts/starknet-stock-liquidity.test.mjs. Entry points checked against the pool venue's live class on
// 2026-12-15 (Positions: mint_and_deposit_and_clear_both, withdraw, collect_fees, get_token_info; Core:
// maybe_initialize_pool, get_pool_price, get_pool_liquidity).
import { EKUBO, LAUNCH_TIERS, MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, USDC } from "./constants";
import { hexFelt, i129, u256, type SnCall } from "./encode";
import { BUY_EXTRA_FEE_BPS } from "./stockRouteB";

export interface LpPoolKey { token0: string; token1: string; fee: bigint; tickSpacing: number; extension: string }
export interface LpStock { ticker: string; symbol: string; sToken: string; decimals: number }

/** The one pool shape every S- stock uses: 0.3% fee (owner 2026-12-16; it was 1% before any pool was opened), the
 *  venue's standard spacing for it, no extension. Fee and spacing are part of a pool's identity: changing either later
 *  means a DIFFERENT pool, and positions in the old one would stop being listed here. */
export const LP_FEE = LAUNCH_TIERS["0.3"].fee;
export const LP_FEE_PCT = LAUNCH_TIERS["0.3"].pct;
export const LP_TICK_SPACING = LAUNCH_TIERS["0.3"].tickSpacing;
/** A deposit is refused while the pool's price is further than this from the stock's market price (1.5%): a deposit
 *  at a wrong price hands the difference to whoever trades it back. */
export const MAX_PRICE_GAP_BPS = 150;
/** How far the price may move between the read and the transaction before the deposit or exit reverts. */
export const DEFAULT_SLIPPAGE_BPS = 100;
/** The tolerance of a deposit that first resets an empty pool's price: the reset lands exactly on the market price, so
 *  anything looser would only hide a reset that didn't happen. */
export const RESET_SLIPPAGE_BPS = 10;
/** What a stock buy and a stock sale cost on the Stocks page, from the route's OWN numbers (never a copy): the on-chain
 *  fee the config names, plus the Starknet-side buy fee constant, and the flat keeper fee in dollars. */
export interface RouteFees { feeBps: number; keeperFee: { buy: bigint; sell: bigint } }
export interface StockCosts { buyFeeBps: number; buyFlatUsd: number; sellFeeBps: number; sellFlatUsd: number }
export const stockCosts = (c: RouteFees): StockCosts => ({ buyFeeBps: c.feeBps + BUY_EXTRA_FEE_BPS, buyFlatUsd: Number(c.keeperFee.buy) / 10 ** USDC.decimals, sellFeeBps: c.feeBps, sellFlatUsd: Number(c.keeperFee.sell) / 10 ** USDC.decimals });
/** Where trading against the real stock pulls the pool back, as a percent of the market price: above the market once
 *  the gap covers a stock buy plus the pool fee, below it once it covers the pool fee plus a stock sale. Inside this
 *  band nobody is paid to correct the pool, so it can sit anywhere in it. (The flat fees are left out: they matter
 *  only for small trades.) */
export const arbBandPct = (c: StockCosts, poolFeePct: number = LP_FEE_PCT): { above: number; below: number } => ({ above: c.buyFeeBps / 100 + poolFeePct, below: poolFeePct + c.sellFeeBps / 100 });

const USDC_DP = USDC.decimals;
const LN_BASE = Math.log(1.000001);
const X128 = 2 ** 128;
const lc = (a: string) => "0x" + BigInt(a).toString(16);

// ───────────────────────────── pool key and prices ─────────────────────────────

export const stockIsToken0 = (sToken: string): boolean => BigInt(sToken) < BigInt(USDC.address);

/** The S- stock / USDC pool (tokens sorted by address, as the venue keys them). */
export function stockPoolKey(sToken: string): LpPoolKey {
  const [token0, token1] = stockIsToken0(sToken) ? [lc(sToken), lc(USDC.address)] : [lc(USDC.address), lc(sToken)];
  return { token0, token1, fee: LP_FEE, tickSpacing: LP_TICK_SPACING, extension: "0x0" };
}
export const keyFelts = (k: LpPoolKey): string[] => [hexFelt(BigInt(k.token0)), hexFelt(BigInt(k.token1)), hexFelt(k.fee), hexFelt(k.tickSpacing), hexFelt(BigInt(k.extension))];

/** Dollars per whole share -> the pool's raw price (token1 base units per token0 base unit). */
export function rawPriceOfUsd(usd: number, s: Pick<LpStock, "sToken" | "decimals">): number {
  const usdcPerStockRaw = usd * 10 ** (USDC_DP - s.decimals);
  return stockIsToken0(s.sToken) ? usdcPerStockRaw : 1 / usdcPerStockRaw;
}
/** The pool's raw price -> dollars per whole share. */
export function usdOfRawPrice(raw: number, s: Pick<LpStock, "sToken" | "decimals">): number {
  const usdcPerStockRaw = stockIsToken0(s.sToken) ? raw : 1 / raw;
  return usdcPerStockRaw / 10 ** (USDC_DP - s.decimals);
}
export const tickOfRaw = (raw: number): number => Math.log(raw) / LN_BASE;
export const rawOfTick = (tick: number): number => Math.exp(tick * LN_BASE);
/** sqrt ratio (the chain's 128-bit fixed point) -> raw price. 0 = the pool was never opened. */
export const rawOfSqrtRatio = (sqrt: bigint): number => (Number(sqrt) / X128) ** 2;

/** Raw price -> the chain's sqrt ratio (128-bit fixed point), kept inside the limits a swap accepts. */
export function sqrtRatioOfRaw(raw: number): bigint {
  if (!(raw > 0) || !Number.isFinite(raw)) throw new Error("no price");
  const v = BigInt(Math.round(Math.sqrt(raw) * 2 ** 64)) << 64n;
  if (v <= MIN_SQRT_RATIO || v >= MAX_SQRT_RATIO) throw new Error("that price is outside what a pool can hold");
  return v;
}

/** The tick a new pool opens at for a market price (any tick is allowed, only range bounds sit on the grid). */
export function openingTick(usd: number, s: Pick<LpStock, "sToken" | "decimals">): number {
  if (!(usd > 0) || !Number.isFinite(usd)) throw new Error("no price to open the pool at");
  const t = Math.round(tickOfRaw(rawPriceOfUsd(usd, s)));
  if (Math.abs(t) >= MAX_TICK) throw new Error("that price is outside what a pool can hold");
  return t;
}

// ───────────────────────────── ranges ─────────────────────────────

export type RangeId = "tight" | "wide" | "full";
/** How far the stock may fall / rise before the position stops earning (it is then all stock, or all USDC). */
export const RANGES: Record<RangeId, { label: string; down: number; up: number } | { label: string; full: true }> = {
  tight: { label: "Tight", down: 0.2, up: 0.25 },
  wide: { label: "Wide", down: 0.5, up: 1 },
  full: { label: "Full range", full: true },
};
export interface Bounds { lower: number; upper: number }
export interface RangeView extends Bounds { lowUsd: number | null; highUsd: number | null }

const maxAligned = (spacing: number) => Math.floor(MAX_TICK / spacing) * spacing;

/** The range around `usd` on the tick grid, always widened outward (never narrower than asked). */
export function rangeBounds(usd: number, range: RangeId, s: Pick<LpStock, "sToken" | "decimals">, spacing: number = LP_TICK_SPACING): RangeView {
  const r = RANGES[range], M = maxAligned(spacing);
  if ("full" in r) return { lower: -M, upper: M, lowUsd: null, highUsd: null };
  if (!(usd > 0) || !Number.isFinite(usd)) throw new Error("no price to set the range around");
  const a = tickOfRaw(rawPriceOfUsd(usd * (1 - r.down), s)), b = tickOfRaw(rawPriceOfUsd(usd * (1 + r.up), s));
  const lower = Math.max(-M, Math.floor(Math.min(a, b) / spacing) * spacing), upper = Math.min(M, Math.ceil(Math.max(a, b) / spacing) * spacing);
  if (lower >= upper) throw new Error("that range is too narrow for this pool");
  const u0 = usdOfRawPrice(rawOfTick(lower), s), u1 = usdOfRawPrice(rawOfTick(upper), s);
  return { lower, upper, lowUsd: Math.min(u0, u1), highUsd: Math.max(u0, u1) };
}
export const boundsFelts = (b: Bounds): string[] => [...i129(b.lower), ...i129(b.upper)];

// ───────────────────────────── liquidity math (raw units, floats: every use carries a tolerance) ─────────────────────────────

const sqrtAt = (tick: number) => Math.sqrt(rawOfTick(tick));
/** Token amounts (raw) a liquidity L holds at raw price `p` inside `b`. */
export function amountsFor(L: number, p: number, b: Bounds): { amount0: number; amount1: number } {
  const sa = sqrtAt(b.lower), sb = sqrtAt(b.upper), sp = Math.min(sb, Math.max(sa, Math.sqrt(p)));
  return { amount0: L * (1 / sp - 1 / sb), amount1: L * (sp - sa) };
}
/** The liquidity two raw amounts make at raw price `p` inside `b` (the smaller side decides). */
export function liquidityFor(amount0: number, amount1: number, p: number, b: Bounds): number {
  const sa = sqrtAt(b.lower), sb = sqrtAt(b.upper), sp = Math.sqrt(p);
  if (sp <= sa) return amount0 / (1 / sa - 1 / sb);
  if (sp >= sb) return amount1 / (sb - sa);
  return Math.min(amount0 / (1 / sp - 1 / sb), amount1 / (sp - sa));
}
const toRaw = (n: number): bigint => (n > 0 && Number.isFinite(n) ? BigInt(Math.floor(n)) : 0n);
const cut = (v: bigint, bps: number) => (v * BigInt(10_000 - bps)) / 10_000n;

export interface PairPlan {
  /** raw amounts to send (token0, token1) and, the same two, as stock and USDC */
  amount0: bigint; amount1: bigint; stockRaw: bigint; usdcRaw: bigint;
  liquidity: bigint; minLiquidity: bigint;
  /** the share of each side by value at the price used (0..1): 1 = the range is all stock at this price */
  stockShare: number;
}
/** The pair for a deposit, from ONE side's amount: the other side follows from the price and the range. */
export function pairPlan(a: { stock: Pick<LpStock, "sToken" | "decimals">; priceUsd: number; bounds: Bounds; usdcRaw?: bigint; stockRaw?: bigint; slippageBps?: number }): PairPlan {
  const slip = a.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(slip) || slip < 1 || slip > 2_000) throw new Error("slippage out of range");
  const p = rawPriceOfUsd(a.priceUsd, a.stock), s0 = stockIsToken0(a.stock.sToken);
  if (!(p > 0) || !Number.isFinite(p)) throw new Error("no price");
  const unit = amountsFor(1, p, a.bounds); // per unit of liquidity
  const stockPer = s0 ? unit.amount0 : unit.amount1, usdcPer = s0 ? unit.amount1 : unit.amount0;
  let L: number;
  if (a.usdcRaw !== undefined) {
    if (!(usdcPer > 0)) throw new Error("At this price the range holds only stock: enter the stock amount.");
    L = Number(a.usdcRaw) / usdcPer;
  } else if (a.stockRaw !== undefined) {
    if (!(stockPer > 0)) throw new Error("At this price the range holds only USDC: enter the USDC amount.");
    L = Number(a.stockRaw) / stockPer;
  } else throw new Error("enter an amount");
  if (!(L > 0) || !Number.isFinite(L)) throw new Error("enter an amount");
  // the side the user typed is sent exactly; the other is rounded up one unit (anything unused comes back in the same transaction)
  const stockRaw = a.stockRaw ?? toRaw(L * stockPer) + (stockPer > 0 ? 1n : 0n), usdcRaw = a.usdcRaw ?? toRaw(L * usdcPer) + (usdcPer > 0 ? 1n : 0n);
  const liquidity = toRaw(L);
  const stockUsd = (Number(stockRaw) / 10 ** a.stock.decimals) * a.priceUsd, usdcUsd = Number(usdcRaw) / 10 ** USDC_DP;
  return { amount0: s0 ? stockRaw : usdcRaw, amount1: s0 ? usdcRaw : stockRaw, stockRaw, usdcRaw, liquidity, minLiquidity: cut(liquidity, slip), stockShare: stockUsd + usdcUsd > 0 ? stockUsd / (stockUsd + usdcUsd) : 0 };
}

// ───────────────────────────── the guard before a deposit ─────────────────────────────

/** |pool - market| / market in bps; null when either is unknown. */
export function priceGapBps(poolUsd: number | null, marketUsd: number | null): number | null {
  if (!(poolUsd! > 0) || !(marketUsd! > 0)) return null;
  return Math.round((Math.abs(poolUsd! - marketUsd!) / marketUsd!) * 10_000);
}
export interface PoolNow { initialized: boolean; priceUsd: number | null; liquidity: bigint | null }
/** An opened pool that holds NO liquidity and sits away from the market price (anyone can open a pool at any price, and
 *  an empty pool's price costs nothing to move). The deposit then sets the price itself first. Never true when the
 *  liquidity is unknown or above zero: a pool with liquidity is only ever moved by real trades. */
export function needsPriceReset(pool: PoolNow | null, marketUsd: number | null): boolean {
  if (!pool || !pool.initialized || pool.liquidity !== 0n || !(marketUsd! > 0)) return false;
  const gap = priceGapBps(pool.priceUsd, marketUsd);
  return gap === null || gap > MAX_PRICE_GAP_BPS;
}
export type PriceLevel = "new" | "inline" | "off" | "unknown";
export interface PriceStatus { level: PriceLevel; gapBps: number | null; /** pool above the market (+) or below it (-), percent */ signedPct: number | null; text: string }
/** The pool's price against the real stock's, in the words the page prints. */
export function priceStatus(pool: PoolNow | null, marketUsd: number | null): PriceStatus {
  if (!pool || !(marketUsd! > 0)) return { level: "unknown", gapBps: null, signedPct: null, text: "Can't compare just now." };
  if (!pool.initialized) return { level: "new", gapBps: null, signedPct: null, text: "Not opened yet. The first deposit opens it at the market price." };
  const gapBps = priceGapBps(pool.priceUsd, marketUsd);
  if (gapBps === null) return { level: "unknown", gapBps: null, signedPct: null, text: "Can't compare just now." };
  const signedPct = ((pool.priceUsd! - marketUsd!) / marketUsd!) * 100, side = signedPct >= 0 ? "above" : "below";
  if (gapBps <= MAX_PRICE_GAP_BPS) return { level: "inline", gapBps, signedPct, text: gapBps < 5 ? "In line with the market price." : `In line: ${(gapBps / 100).toFixed(2)}% ${side} the market price.` };
  return { level: "off", gapBps, signedPct, text: `${(gapBps / 100).toFixed(1)}% ${side} the market price.` };
}
/** The first reason a deposit can't be offered, in plain words; null = fine. `poolRead` false = the read failed. */
export function depositProblem(a: { pool: PoolNow | null; marketUsd: number | null; plan: PairPlan | null; stockBal: bigint | null; usdcBal: bigint | null; /** the chain's answer that moving an empty pool to the market price trades nothing (null = not read) */ resetFree?: boolean | null }): string | null {
  if (!a.pool) return "Couldn't read the pool just now. Nothing is sent until it is read.";
  if (!(a.marketUsd! > 0)) return "No market price for this stock right now, so the pool's price can't be checked. Try again shortly.";
  if (needsPriceReset(a.pool, a.marketUsd)) {
    if (a.resetFree === false) return "This pool sits at a wrong price and holds liquidity away from it. It has to be traded back to the market price before deposits open.";
    if (a.resetFree !== true) return "Checking that this empty pool can be set to the market price...";
  } else if (a.pool.initialized) {
    const gap = priceGapBps(a.pool.priceUsd, a.marketUsd);
    if (gap === null) return "Couldn't read the pool's price just now.";
    if (gap > MAX_PRICE_GAP_BPS) return `The pool's price is ${(gap / 100).toFixed(1)}% away from the market price. Adding now would lose that difference, so it is paused until they meet.`;
  }
  if (!a.plan) return "Enter an amount.";
  if (a.plan.liquidity <= 0n) return "That amount is too small.";
  if (a.stockBal === null || a.usdcBal === null) return "Couldn't read your balances just now.";
  if (a.plan.stockRaw > a.stockBal) return "You don't hold enough of the stock for this pair.";
  if (a.plan.usdcRaw > a.usdcBal) return "You don't hold enough USDC for this pair.";
  return null;
}

// ───────────────────────────── calls (signed by the user's own wallet; nothing is approved, nothing is left behind) ─────────────────────────────

/** Add liquidity in ONE transaction: open the pool at the market price if nobody has, send both tokens to the venue's
 *  Positions contract, mint the position to the caller with a minimum, and take back whatever it didn't use. */
export function addLiquidityCalls(a: { key: LpPoolKey; bounds: Bounds; plan: Pick<PairPlan, "amount0" | "amount1" | "minLiquidity">; openAtTick?: number | null; reset?: SnCall | null }): SnCall[] {
  if (a.plan.minLiquidity <= 0n) throw new Error("a deposit must carry a minimum");
  if (a.plan.amount0 <= 0n && a.plan.amount1 <= 0n) throw new Error("nothing to deposit");
  const key = keyFelts(a.key), calls: SnCall[] = [];
  if (a.reset && a.openAtTick !== null && a.openAtTick !== undefined) throw new Error("a pool is either opened or reset, never both");
  if (a.reset) calls.push(a.reset);
  if (a.openAtTick !== null && a.openAtTick !== undefined) calls.push({ contract_address: EKUBO.core, entry_point: "maybe_initialize_pool", calldata: [...key, ...i129(a.openAtTick)] });
  if (a.plan.amount0 > 0n) calls.push({ contract_address: a.key.token0, entry_point: "transfer", calldata: [EKUBO.positions, ...u256(a.plan.amount0)] });
  if (a.plan.amount1 > 0n) calls.push({ contract_address: a.key.token1, entry_point: "transfer", calldata: [EKUBO.positions, ...u256(a.plan.amount1)] });
  calls.push({ contract_address: EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...key, ...boundsFelts(a.bounds), hexFelt(a.plan.minLiquidity)] });
  return calls;
}
/** Set an EMPTY pool's price to the market price: a swap of one base unit with the target as its price limit. With no
 *  liquidity the swap trades nothing and the price simply moves to the limit. No token is sent to the router, so if the
 *  pool turns out to hold liquidity after all, the swap can't be paid and the whole transaction reverts. */
export function priceResetCall(a: { key: LpPoolKey; fromRaw: number; toRaw: number }): SnCall {
  const limit = sqrtRatioOfRaw(a.toRaw);
  // the price is token1 per token0: selling token0 moves it down, selling token1 moves it up
  const tokenIn = a.fromRaw > a.toRaw ? a.key.token0 : a.key.token1;
  return { contract_address: EKUBO.router, entry_point: "swap", calldata: [...keyFelts(a.key), ...u256(limit), "0x0", hexFelt(BigInt(tokenIn)), ...i129(1)] };
}
/** Take liquidity out (all of it or part), with the fees earned, each side at least its minimum. */
export function removeLiquidityCalls(a: { id: bigint; key: LpPoolKey; bounds: Bounds; liquidity: bigint; min0: bigint; min1: bigint }): SnCall[] {
  if (a.id <= 0n || a.liquidity <= 0n) throw new Error("nothing to take out");
  return [{ contract_address: EKUBO.positions, entry_point: "withdraw", calldata: [hexFelt(a.id), ...keyFelts(a.key), ...boundsFelts(a.bounds), hexFelt(a.liquidity), hexFelt(a.min0), hexFelt(a.min1), "0x1"] }];
}
/** Collect the swap fees a position has earned, leaving the liquidity in. */
export function collectFeesCalls(a: { id: bigint; key: LpPoolKey; bounds: Bounds }): SnCall[] {
  if (a.id <= 0n) throw new Error("no position");
  return [{ contract_address: EKUBO.positions, entry_point: "collect_fees", calldata: [hexFelt(a.id), ...keyFelts(a.key), ...boundsFelts(a.bounds)] }];
}
/** The minimums an exit signs: what the position holds now, less the tolerance. */
export function exitMinimums(amount0: bigint, amount1: bigint, share: { num: bigint; den: bigint } = { num: 1n, den: 1n }, slippageBps: number = DEFAULT_SLIPPAGE_BPS): { min0: bigint; min1: bigint } {
  return { min0: cut((amount0 * share.num) / share.den, slippageBps), min1: cut((amount1 * share.num) / share.den, slippageBps) };
}

// ───────────────────────────── "USDC only": buy the stock half first ─────────────────────────────

export interface ZapPlan {
  /** dollars to spend on the route B buy, dollars of USDC kept for the pair, dollars of stock the buy should deliver */
  buyUsd: number; keepUsd: number; stockUsd: number;
  /** what the buy costs (the route's fee and the flat keeper fee), in dollars and as a share of the whole amount */
  costUsd: number; costPct: number;
  /** the buy is under the route's minimum order */
  underMin: boolean;
}
/** Split `totalUsd` of USDC into "buy the stock" and "keep as USDC" so the two land in the range's ratio AFTER the buy's
 *  costs (`costs`: stockCosts of the live route config). `stockShare` = the stock's share of a position by value at this price (pairPlan.stockShare). */
export function zapPlan(a: { totalUsd: number; stockShare: number; minBuyUsd?: number | null; costs: Pick<StockCosts, "buyFeeBps" | "buyFlatUsd"> }): ZapPlan {
  const T = a.totalUsd, f = a.costs.buyFeeBps / 10_000, k = a.costs.buyFlatUsd;
  if (!(f >= 0 && f < 1) || !(k >= 0)) throw new Error("no buy cost");
  if (!(T > 0) || !Number.isFinite(T)) throw new Error("enter an amount");
  if (!(a.stockShare >= 0 && a.stockShare <= 1)) throw new Error("no range");
  if (a.stockShare === 0) return { buyUsd: 0, keepUsd: T, stockUsd: 0, costUsd: 0, costPct: 0, underMin: false };
  // (B - k)(1 - f) = r (T - B), r = stock value / USDC value
  const buyUsd = a.stockShare === 1 ? T : (() => { const r = a.stockShare / (1 - a.stockShare); return (r * T + k * (1 - f)) / (1 - f + r); })();
  const stockUsd = Math.max(0, (buyUsd - k) * (1 - f)), costUsd = buyUsd - stockUsd;
  return { buyUsd, keepUsd: T - buyUsd, stockUsd, costUsd, costPct: (costUsd / T) * 100, underMin: !!a.minBuyUsd && buyUsd < a.minBuyUsd };
}

// ───────────────────────────── what it earns, and what a price move costs ─────────────────────────────

/** The Stocks page link for the "USDC only" buy: the stock and a dollar amount (cents). */
export const buyLink = (ticker: string, usd: number): string => `/starknet/stocks?stock=${encodeURIComponent(ticker)}${usd > 0 && Number.isFinite(usd) ? `&amount=${(Math.ceil(usd * 100) / 100).toFixed(2)}` : ""}`;
/** ?amount= on the Stocks page -> the buy box's text. Only a plain dollar number (at most 6 decimals, above 0, at most
 *  a billion) is taken; anything else is ignored. It only fills the box: nothing is quoted or signed by it. */
export function prefillBuyAmount(search: string | null | undefined): string | null {
  let v: string | null = null;
  try { v = new URLSearchParams(search ?? "").get("amount"); } catch { return null; }
  if (!v || !/^\d{1,10}(\.\d{1,6})?$/.test(v)) return null;
  const n = Number(v);
  return n > 0 && n <= 1e9 ? v : null;
}

/** Dollars of fees a position earns in a day: the pool's volume that day x the fee x the position's share of the
 *  liquidity in range (0 while the price is outside the position's range). */
export const dailyFeesUsd = (poolVolumeUsd: number, share: number, feePct: number = LP_FEE_PCT): number => Math.max(0, poolVolumeUsd) * (feePct / 100) * Math.min(1, Math.max(0, share));
/** A position's share of the pool's in-range liquidity once it is added. */
export function shareOfPool(mine: bigint, poolBefore: bigint | null): number | null {
  if (poolBefore === null || mine <= 0n) return null;
  return Number(mine) / Number(mine + poolBefore);
}
/** The daily volume a pool of `tvlUsd` needs for its liquidity to earn `aprPct` a year from fees alone. */
export const volumeForApr = (tvlUsd: number, aprPct: number, feePct: number = LP_FEE_PCT): number => (tvlUsd * (aprPct / 100)) / 365 / (feePct / 100);
/** Days of fees needed to earn back a one-off cost (the "USDC only" buy fee); null when nothing is earned. */
export const daysToEarnBack = (costUsd: number, feesPerDayUsd: number): number | null => (feesPerDayUsd > 0 ? costUsd / feesPerDayUsd : null);

/** A position opened at `startUsd`, valued when the stock is at `nowUsd`, against simply holding the same stock and
 *  USDC (fees not counted). lossPct is <= 0: what providing liquidity cost compared to holding. */
export function divergence(a: { stock: Pick<LpStock, "sToken" | "decimals">; bounds: Bounds; startUsd: number; nowUsd: number }): { poolUsd: number; holdUsd: number; lossPct: number } {
  const s0 = stockIsToken0(a.stock.sToken), usdOf = (am: { amount0: number; amount1: number }, px: number) => {
    const stock = (s0 ? am.amount0 : am.amount1) / 10 ** a.stock.decimals, usdc = (s0 ? am.amount1 : am.amount0) / 10 ** USDC_DP;
    return stock * px + usdc;
  };
  const start = amountsFor(1e18, rawPriceOfUsd(a.startUsd, a.stock), a.bounds), now = amountsFor(1e18, rawPriceOfUsd(a.nowUsd, a.stock), a.bounds);
  const holdUsd = usdOf(start, a.nowUsd), poolUsd = usdOf(now, a.nowUsd);
  return { poolUsd, holdUsd, lossPct: holdUsd > 0 ? (poolUsd / holdUsd - 1) * 100 : 0 };
}

// ───────────────────────────── decoding what the chain answers ─────────────────────────────

const big = (v: unknown): bigint | null => { try { return typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null; } catch { return null; } };
const i129Of = (mag: unknown, neg: unknown): number | null => { const m = big(mag), n = big(neg); return m === null || n === null || m > BigInt(MAX_TICK) ? null : Number(n === 1n ? -m : m); };

/** get_pool_price -> [sqrt_low, sqrt_high, tick_mag, tick_sign]. sqrt 0 = never opened. null = a malformed answer. */
export function decodePoolPrice(r: readonly string[] | null | undefined): { sqrtRatio: bigint; tick: number; initialized: boolean } | null {
  if (!Array.isArray(r) || r.length < 4) return null;
  const lo = big(r[0]), hi = big(r[1]), tick = i129Of(r[2], r[3]);
  if (lo === null || hi === null || tick === null) return null;
  const sqrtRatio = lo + (hi << 128n);
  return { sqrtRatio, tick, initialized: sqrtRatio > 0n };
}
/** The router's get_delta_to_sqrt_ratio -> [amount0 mag, sign, amount1 mag, sign]: what would have to be traded to move
 *  the pool to a price. true = nothing at all (no liquidity anywhere on the way: the move is free), false = something,
 *  null = a malformed answer (never read as free). */
export function moveIsFree(r: readonly string[] | null | undefined): boolean | null {
  if (!Array.isArray(r) || r.length < 4) return null;
  const a = big(r[0]), b = big(r[2]);
  return a === null || b === null ? null : a === 0n && b === 0n;
}
export interface PositionInfo { sqrtRatio: bigint; tick: number; liquidity: bigint; amount0: bigint; amount1: bigint; fees0: bigint; fees1: bigint }
/** get_token_info -> pool price (4 felts), liquidity, amount0, amount1, fees0, fees1. null = a malformed answer. */
export function decodePosition(r: readonly string[] | null | undefined): PositionInfo | null {
  const px = decodePoolPrice(r);
  if (!px || r!.length < 9) return null;
  const v = r!.slice(4, 9).map(big);
  if (v.some((x) => x === null)) return null;
  return { sqrtRatio: px.sqrtRatio, tick: px.tick, liquidity: v[0]!, amount0: v[1]!, amount1: v[2]!, fees0: v[3]!, fees1: v[4]! };
}
export interface ReceiptEventLike { from_address?: string; keys?: string[]; data?: string[] }
/** The position a transaction minted to `owner`: the NFT's Transfer(from 0, to owner, id), whether the contract puts
 *  the fields in the keys or in the data. null = none found (never guessed). */
export function mintedPositionId(events: readonly ReceiptEventLike[] | null | undefined, owner: string, nft: string = EKUBO.positionsNft): bigint | null {
  let me: bigint, n: bigint;
  try { me = BigInt(owner); n = BigInt(nft); } catch { return null; }
  for (const e of events ?? []) {
    try {
      if (BigInt(e.from_address ?? "0x0") !== n) continue;
      const f = [...(e.keys ?? []).slice(1), ...(e.data ?? [])].map((x) => BigInt(x));
      if (f.length >= 3 && f[0] === 0n && f[1] === me && f[2] > 0n && f[2] < 1n << 64n && (f[3] ?? 0n) === 0n) return f[2];
    } catch { /* not this event */ }
  }
  return null;
}

/** The pool venue's public list of an owner's positions -> the ones in OUR S- stock / USDC pools (same pair, fee,
 *  spacing, no extension). Anything malformed is dropped. */
export function indexedPositions(json: unknown, stocks: readonly LpStock[]): SavedPosition[] {
  const rows = (json as { data?: unknown } | null)?.data;
  const out: SavedPosition[] = [];
  for (const r0 of Array.isArray(rows) ? rows : []) {
    try {
      const r = r0 as { id?: string; pool_key?: Record<string, string>; bounds?: { lower?: number; upper?: number } };
      const k = r.pool_key ?? {};
      const s = stocks.find((x) => { const w = stockPoolKey(x.sToken); return BigInt(k.token0) === BigInt(w.token0) && BigInt(k.token1) === BigInt(w.token1); });
      if (!s || BigInt(k.fee) !== LP_FEE || Number(BigInt(k.tick_spacing)) !== LP_TICK_SPACING || BigInt(k.extension) !== 0n) continue;
      out.push({ id: BigInt(r.id!).toString(), ticker: s.ticker, lower: Number(r.bounds?.lower), upper: Number(r.bounds?.upper) });
    } catch { /* not a position of ours */ }
  }
  return parseSaved(JSON.stringify(out));
}
/** Two lists as one, the first one's entry kept when both know a position. */
export const mergeSaved = (a: SavedPosition[], b: SavedPosition[]): SavedPosition[] => parseSaved(JSON.stringify([...a, ...b]));

// ───────────────────────────── the positions this browser knows (the chain is always re-read) ─────────────────────────────

export interface SavedPosition { id: string; ticker: string; lower: number; upper: number }
export const savedKey = (owner: string): string => `starkpad:s-stock-lp:v1:${lc(owner)}`;
const okSaved = (p: unknown): p is SavedPosition => {
  const x = p as SavedPosition | null;
  return !!x && typeof x === "object" && typeof x.id === "string" && /^\d{1,20}$/.test(x.id) && typeof x.ticker === "string" && /^[A-Z0-9.]{1,10}$/.test(x.ticker)
    && Number.isInteger(x.lower) && Number.isInteger(x.upper) && x.lower < x.upper && Math.abs(x.lower) <= MAX_TICK && Math.abs(x.upper) <= MAX_TICK;
};
export function parseSaved(text: string | null | undefined): SavedPosition[] {
  try {
    const j = JSON.parse(text ?? "[]");
    const list = (Array.isArray(j) ? j : []).filter(okSaved).map((p) => ({ id: p.id, ticker: p.ticker, lower: p.lower, upper: p.upper }));
    return list.filter((p, i) => list.findIndex((q) => q.id === p.id) === i).slice(0, 50);
  } catch { return []; }
}
export const withSaved = (list: SavedPosition[], p: SavedPosition): SavedPosition[] => (okSaved(p) ? [p, ...list.filter((q) => q.id !== p.id)].slice(0, 50) : list);
/** "id:TICKER:lower:upper,..." for the API's query, and back (bad entries dropped, at most 20). */
export const positionsParam = (list: SavedPosition[]): string => list.slice(0, 20).map((p) => `${p.id}:${p.ticker}:${p.lower}:${p.upper}`).join(",");
export function parsePositionsParam(q: string | null | undefined): SavedPosition[] {
  return parseSaved(JSON.stringify(String(q ?? "").split(",").slice(0, 20).map((x) => { const [id, ticker, lower, upper] = x.split(":"); return { id, ticker, lower: Number(lower), upper: Number(upper) }; })));
}
