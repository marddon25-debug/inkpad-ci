// Local, instant quotes for UniPad Solana markets: a one-to-one port of the program's own math
// (launchpad/contracts/solana/pad_launch/src/math.rs and processor/trade.rs compute_buy / compute_sell / terms),
// same integer rounding, so the number on screen equals what QuoteBuy / QuoteSell would return for the same market
// state and time. Pure; scripts/sol-curve-quote.test.mjs pins it. The on-chain quote stays the trade's floor.
import type { BuyQuote, SellQuote, SolMarket } from "./padSol";

const BPS = 10_000n;
const UNLIMITED = (1n << 64n) - 1n;

const ceilDiv = (a: bigint, b: bigint): bigint => {
  if (b === 0n) throw new Error("divide by zero");
  return a === 0n ? 0n : (a - 1n) / b + 1n;
};
/** Fee on `amount` at `bps`, rounded up (math.rs fee_on). */
const feeOn = (amount: bigint, bps: bigint): bigint => {
  if (bps >= BPS) throw new Error("fee rate");
  return ceilDiv(amount * bps, BPS);
};
const grossForNet = (net: bigint, bps: bigint): bigint => ceilDiv(net * BPS, BPS - bps);
/** Constant product, output floored, new out-reserve rounded up (math.rs swap_out). */
function swapOut(rIn: bigint, rOut: bigint, amountIn: bigint): { out: bigint; newIn: bigint; newOut: bigint } {
  if (rIn === 0n || rOut === 0n) throw new Error("empty reserve");
  const k = rIn * rOut;
  const newIn = rIn + amountIn;
  const newOut = ceilDiv(k, newIn);
  return { out: rOut - newOut, newIn, newOut };
}
function inputForOutput(rIn: bigint, rOut: bigint, amountOut: bigint): { input: bigint; newIn: bigint } {
  if (amountOut >= rOut) throw new Error("output too large");
  const newIn = ceilDiv(rIn * rOut, rOut - amountOut);
  return { input: newIn - rIn, newIn };
}
const linearDecay = (start: bigint, elapsed: bigint, duration: bigint): bigint =>
  elapsed >= duration ? 0n : ceilDiv(start * (duration - elapsed), duration);

/** The launch-rule terms at `nowS` (unix seconds). `allowed` is only known when no allowlist window is open. */
export function solTerms(m: SolMarket, nowS: bigint): { premiumBps: bigint; allowed: boolean | null; maxTokens: bigint } {
  if (m.graduated) return { premiumBps: 0n, allowed: true, maxTokens: UNLIMITED };
  const elapsed = nowS > m.startTs ? nowS - m.startTs : 0n;
  const premiumBps = linearDecay(m.antiSnipeBps, elapsed, m.antiSnipeDurationS);
  const allowed = nowS >= m.allowlistUntil ? true : null; // inside the window only the chain knows the list
  const maxTokens = nowS >= m.maxBuyUntil ? UNLIMITED : (m.totalSupply * m.maxBuyBps) / BPS;
  return { premiumBps, allowed, maxTokens };
}

/** compute_buy: fee off the payment, the anti-snipe premium off what is left, the rest buys; a buy past the curve's
 *  last token buys exactly what is left and refunds the rest. */
export function quoteSolBuy(m: SolMarket, payment: bigint, nowS = BigInt(Math.floor(Date.now() / 1000))): BuyQuote & { allowedKnown: boolean } {
  const t = solTerms(m, nowS);
  const fee = feeOn(payment, m.feeBps);
  const premium = feeOn(payment - fee, t.premiumBps);
  const solIn = payment - fee - premium;
  const s = swapOut(m.vN, m.vT, solIn);
  const left = m.realTokens;
  const base = { premiumBps: t.premiumBps, allowed: t.allowed ?? true, allowedKnown: t.allowed !== null, maxTokens: t.maxTokens };
  if (!m.graduated && s.out >= left) {
    const need = inputForOutput(m.vN, m.vT, left).input;
    const afterFee = grossForNet(need, t.premiumBps);
    const gross = grossForNet(afterFee, m.feeBps);
    return { ...base, tokensOut: left, solIn: need, fee: gross - afterFee, premium: afterFee - need, refund: payment - gross, graduates: true };
  }
  return { ...base, tokensOut: s.out, solIn, fee, premium, refund: 0n, graduates: false };
}

/** compute_sell: curve payout capped at the real SOL reserve, fee off the gross. */
export function quoteSolSell(m: SolMarket, amount: bigint): SellQuote {
  const curveGross = swapOut(m.vT, m.vN, amount).out;
  const gross = curveGross < m.realSol ? curveGross : m.realSol;
  const fee = feeOn(gross, m.feeBps);
  return { solOut: gross - fee, fee };
}
