// The UniPad Stellar curve, ported exactly from contracts/stellar/pad_launch/pad/src/math.rs
// (BigInt only; every rounding goes against the trader, like the contract). Pure: no SDK import.

export const ONE = 10_000_000n; // stroops per XLM and base units per token (7 decimals)
export const DECIMALS = 7;
export const TOTAL_SUPPLY = 1_000_000_000n * ONE;
export const CURVE_SUPPLY = 793_100_000n * ONE;
export const POOL_SUPPLY = 206_900_000n * ONE;
export const VIRTUAL_TOKEN = 1_073_000_000n * ONE;
export const FINAL_VT = VIRTUAL_TOKEN - CURVE_SUPPLY;
export const BPS = 10_000n;
export const MAX_VIRTUAL_XLM = 5_000_000n * ONE;

export const ceilDiv = (a: bigint, b: bigint): bigint => {
  if (b <= 0n || a < 0n) throw new Error("ceilDiv domain");
  const q = a / b;
  return q * b === a ? q : q + 1n;
};
export const feeOn = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);
export const netOf = (gross: bigint, bps: bigint): bigint => gross - feeOn(gross, bps);

/** The smallest gross whose net is at least `net`. */
export function grossForNet(net: bigint, bps: bigint): bigint {
  if (net <= 0n) return 0n;
  if (bps >= BPS) throw new Error("fee too high");
  const g0 = ceilDiv(net * BPS, BPS - bps);
  let g = g0 > 2n ? g0 - 2n : 1n;
  while (netOf(g, bps) < net) g += 1n;
  return g;
}

/** out = vt - ceil(k / (vn + net)) */
export const curveOut = (vn: bigint, vt: bigint, net: bigint): bigint => vt - ceilDiv(vn * vt, vn + net);

/** The smallest net input that takes at least `tokens` off the curve. */
export function curveInFor(vn: bigint, vt: bigint, tokens: bigint): bigint {
  const rest = vt - tokens;
  if (rest <= 0n) throw new Error("curveInFor: not enough tokens");
  const x = ceilDiv(vn * vt, rest) - vn;
  return x < 0n ? 0n : x;
}

/** Gross XLM a sale of `tokens` takes off the curve: vn - ceil(k / (vt + tokens)). */
export const curveSellGross = (vn: bigint, vt: bigint, tokens: bigint): bigint => vn - ceilDiv(vn * vt, vt + tokens);

/** The market fields the curve needs (camelCase mirror of the contract's Market). */
export interface CurveState {
  vN: bigint;
  vT: bigint;
  realXlm: bigint;
  realTokens: bigint;
  feeBps: bigint;
  virtualXlm: bigint;
  graduated?: boolean;
}

/** `xlmSpent` includes the app fee (`appFee`, atomic-app-fee pads; 0 otherwise). */
export interface BuyQuote { tokensOut: bigint; xlmSpent: bigint; fee: bigint; graduates: boolean; appFee?: bigint }
/** `xlmOut` is what the seller receives: after the curve fee and the app fee (`appFee`). */
export interface SellQuote { xlmOut: bigint; fee: bigint; appFee?: bigint }

export class CurveError extends Error {
  code: number;
  constructor(code: number, msg: string) { super(msg); this.code = code; }
}

/** compute_buy: `offered` includes the fee (and the app fee, `appBps` > 0 on atomic-app-fee pads:
 *  ceil(appBps) of the offer comes off first, the curve trades the rest). A buy that reaches the
 *  end of the curve is capped at the remaining tokens and spends the minimal gross (the rest is
 *  never pulled). */
export function quoteBuy(m: CurveState, offered: bigint, appBps: bigint = 0n): BuyQuote {
  if (m.graduated) throw new CurveError(13, "graduated");
  if (offered <= 0n) throw new CurveError(14, "zero amount");
  const appFee = feeOn(offered, appBps);
  const toCurve = offered - appFee;
  const fee = feeOn(toCurve, m.feeBps);
  const net = toCurve - fee;
  const out = net > 0n ? curveOut(m.vN, m.vT, net) : 0n;
  if (out < m.realTokens) return { tokensOut: out, xlmSpent: offered, fee, graduates: false, appFee };
  const needNet = curveInFor(m.vN, m.vT, m.realTokens);
  const gross = grossForNet(needNet, m.feeBps);
  const total = grossForNet(gross, appBps);
  return { tokensOut: m.realTokens, xlmSpent: total, fee: gross - netOf(gross, m.feeBps), graduates: true, appFee: total - gross };
}

/** compute_sell: `xlmOut` is after the fee (and the app fee: ceil(appBps) of the proceeds). */
export function quoteSell(m: CurveState, tokens: bigint, appBps: bigint = 0n): SellQuote {
  if (m.graduated) throw new CurveError(13, "graduated");
  if (tokens <= 0n) throw new CurveError(14, "zero amount");
  const gross = curveSellGross(m.vN, m.vT, tokens);
  if (gross > m.realXlm) throw new CurveError(17, "insufficient liquidity");
  const fee = feeOn(gross, m.feeBps);
  const appFee = feeOn(gross - fee, appBps);
  return { xlmOut: gross - fee - appFee, fee, appFee };
}

/** Gross XLM (fee and app fee included) that buys every remaining curve token. */
export function xlmToGraduate(m: CurveState, appBps: bigint = 0n): bigint {
  if (m.graduated) return 0n;
  return grossForNet(grossForNet(curveInFor(m.vN, m.vT, m.realTokens), m.feeBps), appBps);
}

/** The state after a buy/sell, as the contract stores it (for previews and tests). */
export function applyBuy(m: CurveState, q: BuyQuote): CurveState {
  const net = q.xlmSpent - (q.appFee ?? 0n) - q.fee;
  return { ...m, vN: m.vN + net, vT: m.vT - q.tokensOut, realXlm: m.realXlm + net, realTokens: m.realTokens - q.tokensOut };
}
export function applySell(m: CurveState, tokens: bigint, q: SellQuote): CurveState {
  const gross = q.xlmOut + (q.appFee ?? 0n) + q.fee;
  return { ...m, vN: m.vN - gross, vT: m.vT + tokens, realXlm: m.realXlm - gross, realTokens: m.realTokens + tokens };
}

/** The pad's `supplies(cut_bps)`: the platform's cut of the TOTAL supply (sent to the treasury at
 *  launch), then pump.fun's proportions of the rest: virtual tokens, curve supply, pool allocation.
 *  Exact integers (each base constant is a multiple of 10^4). 0 = earlier pads / no cut. */
export function supplies(cutBps: bigint = 0n): { cut: bigint; virtualToken: bigint; curveSupply: bigint; poolSupply: bigint; finalVt: bigint } {
  const keep = BPS - cutBps;
  const virtualToken = (VIRTUAL_TOKEN * keep) / BPS;
  const curveSupply = (CURVE_SUPPLY * keep) / BPS;
  return { cut: (TOTAL_SUPPLY * cutBps) / BPS, virtualToken, curveSupply, poolSupply: (POOL_SUPPLY * keep) / BPS, finalVt: virtualToken - curveSupply };
}

/** A fresh market opened at `virtualXlm` stroops (`cutBps`: the pad's supply cut at launch). */
export const freshCurve = (virtualXlm: bigint, feeBps: bigint, cutBps: bigint = 0n): CurveState => {
  const s = supplies(cutBps);
  return { vN: virtualXlm, vT: s.virtualToken, realXlm: 0n, realTokens: s.curveSupply, feeBps, virtualXlm };
};

/** The net raise a curve opened at `virtualXlm` collects before it sells out (the supply cut
 *  scales the curve and the virtual tokens together, so it moves this by a few stroops at most). */
export const raiseFor = (virtualXlm: bigint, cutBps: bigint = 0n): bigint => {
  const s = supplies(cutBps);
  return curveInFor(virtualXlm, s.virtualToken, s.curveSupply);
};

/** Price in XLM per whole token (float, display only). */
export const priceXlm = (vN: bigint, vT: bigint): number => (vT > 0n ? Number(vN) / Number(vT) : 0);
/** Market cap in XLM of the full supply at the curve price (display only). */
export const mcapXlm = (vN: bigint, vT: bigint, supply: bigint = TOTAL_SUPPLY): number => priceXlm(vN, vT) * (Number(supply) / 1e7);
/** Curve progress in bps: share of the curve supply sold (pass the market's own `curveSupply`). */
export const progressBps = (realTokens: bigint, curveSupply: bigint = CURVE_SUPPLY): number => Number(((curveSupply - realTokens) * BPS) / curveSupply);

/** `x` less `bps` slippage, rounded down. */
export const withSlippage = (x: bigint, bps: number | bigint): bigint => (x * (BPS - BigInt(bps))) / BPS;

/** Soroswap constant-product out (0.3% fee), the pair's own formula (estimate only; the router's
 *  get_amounts_out is what bounds a swap). */
export function soroswapOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inFee = amountIn * 997n;
  return (inFee * reserveOut) / (reserveIn * 1000n + inFee);
}

// ── on-chain platform fee after graduation (pads with the token levy) ─────────────────────────
// The launch token levies the market's platform rate on every transfer into / out of its Soroswap
// pair, on ANY app: a buy delivers `out - levy`, a sell pays `levy` ON TOP of the amount sent to
// the pair. The pad's `sell_pool` instead takes it OUT of the amount (so 100% can be sold).

/** The token's levy on a pair transfer: ceil(amount * bps / 10_000). */
export const poolLevy = (amount: bigint, bps: bigint | number): bigint => feeOn(amount, BigInt(bps));

/** What a buyer actually receives from a pair output of `routerOut` (the levy comes out of it). */
export const poolBuyReceived = (routerOut: bigint, bps: bigint | number): bigint => routerOut - poolLevy(routerOut, bps);

/** The most a holder of `balance` can sell through a router / aggregator (levy on top): the
 *  token's own `sellable`. */
export function poolSellable(balance: bigint, bps: bigint | number): bigint {
  const b = BigInt(bps);
  if (balance <= 0n) return 0n;
  if (b === 0n) return balance;
  let x = (balance * BPS) / (BPS + b);
  while (x > 0n && x + poolLevy(x, b) > balance) x -= 1n;
  return x;
}

/** Soroswap library get_amount_out exactly (0.3% fee rounded UP), as the router and the pad use. */
export function soroswapAmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const less = amountIn - (amountIn * 3n + 999n) / 1000n;
  return (less * reserveOut) / (reserveIn + less);
}

/** `xlmOut` is what the seller receives (after the app fee, `appFee`, on atomic-app-fee pads). */
export interface PoolSellQuote { sold: bigint; levy: bigint; xlmOut: bigint; appFee?: bigint }
/** The pad's `quote_sell_pool`: `tokens` = `sold` (into the pair) + `levy` (to the platform); the
 *  pair pays Soroswap's quote for `sold`, of which ceil(appBps) is the app fee. */
export function quotePoolSell(tokens: bigint, bps: bigint | number, xlmReserve: bigint, tokenReserve: bigint, appBps: bigint = 0n): PoolSellQuote {
  if (tokens <= 0n) throw new CurveError(14, "zero amount");
  const sold = poolSellable(tokens, bps);
  const fromPool = soroswapAmountOut(sold, tokenReserve, xlmReserve);
  const appFee = feeOn(fromPool, appBps);
  return { sold, levy: tokens - sold, xlmOut: fromPool - appFee, appFee };
}

/** The pad's `quote_buy_pool` (atomic-app-fee pads): the app fee off `xlmIn`, Soroswap's quote for
 *  the rest, the token's levy out of what the pair sends; `received` is what the buyer gets. */
export interface PoolBuyQuote { appFee: bigint; toPool: bigint; tokensOut: bigint; levy: bigint; received: bigint }
export function quotePoolBuy(xlmIn: bigint, levyBps: bigint | number, xlmReserve: bigint, tokenReserve: bigint, appBps: bigint = 0n): PoolBuyQuote {
  if (xlmIn <= 0n) throw new CurveError(14, "zero amount");
  const appFee = feeOn(xlmIn, appBps);
  const toPool = xlmIn - appFee;
  const tokensOut = soroswapAmountOut(toPool, xlmReserve, tokenReserve);
  const levy = poolLevy(tokensOut, levyBps);
  return { appFee, toPool, tokensOut, levy, received: tokensOut - levy };
}

// ── units ────────────────────────────────────────────────────────────────────────────────────
/** "1.5" -> 15000000n at 7 dp; null when not a plain non-negative decimal. */
export function parseUnits(text: string, decimals = DECIMALS): bigint | null {
  const s = text.trim().replace(/,/g, "");
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** 15000000n -> "1.5" (grouped), trimmed to `maxFrac` digits (rounded down). */
export function formatUnits(v: bigint, decimals = DECIMALS, maxFrac = decimals): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = (a / base).toLocaleString("en-US");
  const frac = (a % base).toString().padStart(decimals, "0").slice(0, Math.max(0, maxFrac)).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}
