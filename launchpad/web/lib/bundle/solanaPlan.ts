// Solana bundle math (pure, node-tested in scripts/bundle-solana.test.mjs): per-leg amounts, the bundle fee and its
// referral split, the funding plan, the sweep amount. The client adapter (lib/client/bundle/solanaAdapter.ts) only
// reads the chain, builds, signs and sends what these decide.
import { quoteBuy, quoteSell, lessSlippage } from "@/lib/copytrade/sizing";
import { referralSplit } from "@/lib/bundleDesk";
import { BUNDLE_FUND_FEE_BPS, planSameChain } from "@/lib/bundleFund";

/** pump.fun curve and PumpSwap take ~1.25% a side (protocol + creator + LP), the rate copytrade quotes with. */
export const PUMP_TRADE_FEE_BPS = 125;
/** Landing tip per trade: Helius Sender's floor for its staked (swqos) route. */
export const SOL_LEG_TIP = 500_000n;
/** Priority fee per transaction, lamports (spread over its compute units). */
export const SOL_LEG_PRIORITY = 20_000n;
/** What every bundle wallet keeps for itself on top of its buy: first token account rent (0.00204), its pump volume
 *  account rent, a few tips and network fees. limits.notes says "about 0.006 SOL". */
export const SOL_GAS_EACH = 6_000_000n;
/** A system account below this is refused as a transfer target when it doesn't exist yet. */
export const RENT_EXEMPT_MIN = 890_880n;
/** Base network fee per signature. */
export const SOL_SIG_FEE = 5_000n;
/** Default slippage for a bundle leg on top of the as-last quote (the other legs already priced in). */
export const SOL_DEFAULT_SLIP_BPS = 1_500;
/** Transfers per funding transaction from the hub (fits 1232 bytes with the budget instructions). */
export const HUB_TRANSFERS_PER_TX = 20;

export interface Reserves { quote: bigint; base: bigint }
export interface LegPlan {
  /** buy: lamports into the swap (after the bundle fee); sell: tokens sold. */
  amountIn: bigint;
  /** buy: min tokens; sell: min lamports (before the fee). */
  minOut: bigint;
  /** The quote at the as-last price (every other leg of the bundle landed first). */
  expectedOut: bigint;
  fee: bigint;
  platform: bigint;
  referral: bigint;
}

const feeOn = (v: bigint, bps: number) => (v > 0n && bps > 0 ? (v * BigInt(bps)) / 10_000n : 0n);

/** The bundle fee on a buy (off the size) and its split. */
export function buyFee(size: bigint, feeBps: number, hasReferrer: boolean) {
  const fee = feeOn(size, feeBps);
  return { fee, net: size - fee, ...referralSplit(fee, hasReferrer) };
}
/** The bundle fee on a sell, from its MINIMUM proceeds (so the proceeds always cover it), and its split. */
export function sellFee(minOut: bigint, feeBps: number, hasReferrer: boolean) {
  const fee = feeOn(minOut, feeBps);
  return { fee, ...referralSplit(fee, hasReferrer) };
}

/** Per-leg amounts on a constant-product venue (pump curve or PumpSwap). The legs land in any order, so each leg's
 *  minimum is priced as if it landed LAST (every other leg's trade already in the reserves), then `slipBps` below that.
 *  A leg with no amount gets a zero plan (the caller marks it skipped). */
export function planPoolLegs(p: { side: "buy" | "sell"; amounts: readonly bigint[]; reserves: Reserves; poolFeeBps?: number; slipBps?: number; feeBps: number; hasReferrer: boolean }): LegPlan[] {
  const pf = p.poolFeeBps ?? PUMP_TRADE_FEE_BPS, slip = p.slipBps ?? SOL_DEFAULT_SLIP_BPS;
  const zero: LegPlan = { amountIn: 0n, minOut: 0n, expectedOut: 0n, fee: 0n, platform: 0n, referral: 0n };
  if (p.side === "buy") {
    const nets = p.amounts.map((a) => (a > 0n ? buyFee(a, p.feeBps, p.hasReferrer).net : 0n));
    const total = nets.reduce((a, b) => a + b, 0n);
    return p.amounts.map((a, i) => {
      if (a <= 0n) return zero;
      const f = buyFee(a, p.feeBps, p.hasReferrer);
      const others = total - nets[i];
      const r = others > 0n ? { quote: p.reserves.quote + (others * 10_000n) / BigInt(10_000 + pf), base: p.reserves.base - quoteBuy(p.reserves, others, pf) } : p.reserves;
      const out = quoteBuy(r, f.net, pf);
      const min = lessSlippage(out, slip);
      return { amountIn: f.net, minOut: min > 0n ? min : 1n, expectedOut: out, fee: f.fee, platform: f.platform, referral: f.referral };
    });
  }
  const total = p.amounts.reduce((a, b) => a + (b > 0n ? b : 0n), 0n);
  return p.amounts.map((t) => {
    if (t <= 0n) return zero;
    const others = total - t;
    const gross = others > 0n ? (p.reserves.quote * others) / (p.reserves.base + others) : 0n;
    const r = { quote: p.reserves.quote - gross, base: p.reserves.base + others };
    const out = quoteSell(r, t, pf);
    const min = lessSlippage(out, slip);
    const f = sellFee(min, p.feeBps, p.hasReferrer);
    return { amountIn: t, minOut: min, expectedOut: out, fee: f.fee, platform: f.platform, referral: f.referral };
  });
}

/** Same-chain funding on Solana: the owner signs ONE transfer into wallet #0 (the hub); the hub pays the 0.5% fee
 *  (its referral share split off) and every other wallet's credit, HUB_TRANSFERS_PER_TX per transaction. */
export function planSolanaFund(amounts: readonly bigint[], hasReferrer: boolean) {
  const base = planSameChain(amounts, SOL_GAS_EACH, BUNDLE_FUND_FEE_BPS);
  const payouts = base.credit.slice(1).filter((c) => c > 0n).length + (base.fee > 0n ? (hasReferrer ? 2 : 1) : 0);
  const txs = Math.ceil(payouts / HUB_TRANSFERS_PER_TX);
  const hubGas = BigInt(txs) * (SOL_SIG_FEE + SOL_LEG_PRIORITY);
  return { credit: base.credit, fee: base.fee, ...referralSplit(base.fee, hasReferrer), hubGas, txs, total: base.credit.reduce((a, b) => a + b, 0n) + base.fee + hubGas };
}

/** SOL a sweep can send: everything, plus the token account rent its close returns, less this transaction's own cost
 *  (and the destination's token account rent when this wallet creates it). 0 = nothing to send. */
export function sweepLamports(p: { lamports: bigint; rentBack: bigint; destAtaRent: bigint; priority?: bigint }): bigint {
  const v = p.lamports + p.rentBack - p.destAtaRent - SOL_SIG_FEE - (p.priority ?? 0n);
  return v > 0n ? v : 0n;
}
