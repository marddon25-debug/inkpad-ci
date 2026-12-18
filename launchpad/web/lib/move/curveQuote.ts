// Instant, network-free buy/sell quotes for the UniPad Move markets (Sui and Aptos): an exact port of
// the on-chain pricing, so the trade panels can show a number on every keystroke. The chain's own
// quote is still what a trade's minimum comes from; this is display only.
//
// Ported from (identical arithmetic on both chains, every intermediate exact in bigint):
// - Sui   contracts/sui/pad_launch/sources/launchpad.move  compute_buy (L1360), compute_sell
//         (L1406), premium_bps_for (L1517), execute_buy_with_app_fee / quote_* (L1323-1352), and
//         sources/math.move fee_on / gross_for_net / swap_out / input_for_output / linear_decay.
// - Aptos contracts/aptos/pad_launch_v3/sources/curve_math.move curve_buy_premium / cp_sell /
//         pool_buy_premium / linear_decay, launchpad.move plan_buy (L1705), plan_sell (L1723),
//         quote_buy_app (L1873), quote_sell_app (L1889), app_fee_on_used (L2219).
//
// Rounding is the chain's: a trader receives the floor of an exact output and pays the ceiling of
// an exact input or fee; the app fee is a floor.

export const CURVE_BPS = 10_000n;
const U64_MAX = (1n << 64n) - 1n;

/** ceil(a / b) for a >= 0, b > 0. */
export const ceilDiv = (a: bigint, b: bigint): bigint => (a === 0n ? 0n : (a - 1n) / b + 1n);
/** Fee at `bps`, rounded up (math::fee_on / curve_math::fee_on). */
export const feeOn = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, CURVE_BPS);
/** Smallest gross whose fee_on leaves `net` (math::gross_for_net). */
export const grossForNet = (net: bigint, bps: bigint): bigint => ceilDiv(net * CURVE_BPS, CURVE_BPS - bps);
/** floor(amount x bps / 10,000): the app fee on a buy's payment or a sell's proceeds. */
export const bpsOf = (amount: bigint, bps: bigint): bigint => (amount * bps) / CURVE_BPS;
/** `start` decayed linearly to 0 over `duration`, rounded up (math::linear_decay). */
export function linearDecay(start: bigint, elapsed: bigint, duration: bigint): bigint {
  if (elapsed >= duration) return 0n;
  return ceilDiv(start * (duration - elapsed), duration);
}

/** The anti-snipe premium rate now: 0 for the creator, without rules, and after the window. Sui
 *  times are ms, Aptos seconds; pass them in the same unit. */
export function premiumBpsAt(rules: { startAt: bigint; antiSnipeBps: bigint; duration: bigint } | null, isCreator: boolean, now: bigint): bigint {
  if (!rules || isCreator || rules.antiSnipeBps === 0n) return 0n;
  const elapsed = now > rules.startAt ? now - rules.startAt : 0n;
  return linearDecay(rules.antiSnipeBps, elapsed, rules.duration);
}

/** The pricing state of one market. On the curve vN/vT are the virtual reserves and realN/realT
 *  the SUI/APT raised and the tokens left; once graduated all four are the pool's reserves. */
export interface CurveState {
  vN: bigint;
  vT: bigint;
  realN: bigint;
  realT: bigint;
  graduated: boolean;
  /** Most tokens that can be sold back on the curve (Sui `circulating`; Aptos curve_supply +
   *  supply_cut - real_t). Unknown = not checked (the chain quote will say). */
  sellCap?: bigint;
}

export interface CurveBuyQuote {
  payment: bigint;
  tokensOut: bigint;
  /** SUI/APT into the reserve (Sui sui_in, Aptos net_used). */
  net: bigint;
  fee: bigint;
  premium: bigint;
  appFee: bigint;
  /** Everything the buy takes: net + fee + premium + appFee (Aptos native_used). */
  spent: bigint;
  /** payment - spent (a sell-out returns the unspent part). */
  refund: bigint;
  graduates: boolean;
}

export interface CurveSellQuote {
  amount: bigint;
  /** Gross out of the reserve, before the trade fee. */
  gross: bigint;
  fee: bigint;
  appFee: bigint;
  /** What the seller receives: gross - fee - appFee. */
  out: bigint;
}

export class CurveQuoteError extends Error {}

function cpOut(rIn: bigint, rOut: bigint, aIn: bigint): bigint {
  if (rIn <= 0n || rOut <= 0n) throw new CurveQuoteError("Empty reserve.");
  return rOut - ceilDiv(rIn * rOut, rIn + aIn);
}

function u64(v: bigint, what: string) {
  if (v < 0n || v > U64_MAX) throw new CurveQuoteError(`${what} must be a u64.`);
}

/** One buy paying `payment` (app fee included when `appFeeBps` > 0): the app fee's maximum is split
 *  off first, the trade fee is taken from what is left, the premium from what the fee leaves, the
 *  rest buys on x*y=k; a buy past the curve's end takes exactly the tokens left for the smallest
 *  input and refunds the rest. */
export function curveQuoteBuy(s: CurveState, feeBps: bigint, payment: bigint, opts: { premiumBps?: bigint; appFeeBps?: bigint } = {}): CurveBuyQuote {
  u64(payment, "The payment");
  const premiumBps = opts.premiumBps ?? 0n;
  const appBps = opts.appFeeBps ?? 0n;
  const appMax = bpsOf(payment, appBps);
  const trade = payment - appMax;
  const fee = feeOn(trade, feeBps);
  const premium = feeOn(trade - fee, premiumBps);
  const net = trade - fee - premium;
  const tokensOut = cpOut(s.vN, s.vT, net);
  let q: Omit<CurveBuyQuote, "appFee" | "spent" | "refund" | "payment">;
  if (!s.graduated && tokensOut >= s.realT) {
    if (s.realT >= s.vT) throw new CurveQuoteError("Bad curve state.");
    const need = ceilDiv(s.vN * s.vT, s.vT - s.realT) - s.vN;
    const afterFee = grossForNet(need, premiumBps);
    const gross = grossForNet(afterFee, feeBps);
    q = { tokensOut: s.realT, net: need, fee: gross - afterFee, premium: afterFee - need, graduates: true };
  } else {
    q = { tokensOut, net, fee, premium, graduates: false };
  }
  const used = q.net + q.fee + q.premium;
  const fair = appBps > 0n ? (used * appBps) / (CURVE_BPS - appBps) : 0n;
  const appFee = fair < appMax ? fair : appMax;
  const spent = used + appFee;
  return { payment, ...q, appFee, spent, refund: payment - spent };
}

/** One sell of `amount` tokens: gross = what x*y=k pays out (floored), capped on the curve at the
 *  SUI/APT it holds, minus the trade fee (rounded up), minus the app fee on the proceeds (floored). */
export function curveQuoteSell(s: CurveState, feeBps: bigint, amount: bigint, opts: { appFeeBps?: bigint } = {}): CurveSellQuote {
  u64(amount, "The amount");
  const appBps = opts.appFeeBps ?? 0n;
  let gross = cpOut(s.vT, s.vN, amount);
  if (!s.graduated) {
    if (s.sellCap !== undefined && amount > s.sellCap) throw new CurveQuoteError("More than is out of the curve.");
    if (gross > s.realN) gross = s.realN;
  } else if (gross >= s.realN) {
    throw new CurveQuoteError("Not enough liquidity.");
  }
  const fee = feeOn(gross, feeBps);
  const afterFee = gross - fee;
  const appFee = bpsOf(afterFee, appBps);
  return { amount, gross, fee, appFee, out: afterFee - appFee };
}

/** The premium rate a chain buy quote implies: the smallest bps with fee_on(basis, bps) ==
 *  premium (basis = the trade payment after the trade fee), or null when none fits. */
export function inferPremiumBps(basis: bigint, premium: bigint): bigint | null {
  if (premium === 0n) return 0n;
  if (basis <= 0n) return null;
  const guess = (premium * CURVE_BPS) / basis;
  for (let b = guess > 2n ? guess - 2n : 0n; b <= guess + 2n && b < CURVE_BPS; b++) if (feeOn(basis, b) === premium) return b;
  return null;
}

/** The last chain quote next to the local quote for the same amount and state: the local number for
 *  any other amount is scaled by chain / local, so whatever the port misses is carried. */
export interface CurveCalibration { chain: bigint; local: bigint }

export function calibrated(local: bigint, cal: CurveCalibration | null | undefined): bigint {
  if (!cal || cal.local <= 0n || cal.chain <= 0n) return local;
  // A ratio far from 1 means the two priced different states, not a missed fee: ignore it.
  if (cal.chain * 2n < cal.local || cal.chain > cal.local * 2n) return local;
  return (local * cal.chain) / cal.local;
}
