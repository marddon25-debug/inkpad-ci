// What to do about one trade by a followed wallet: how much to buy, how much to sell, or why not.
// Pure and synchronous so it runs in the hot path between "trade seen" and "copy signed", and so
// scripts/copytrade.test.mjs can pin every branch.
import { appFeeOf, splitAppFee } from "../appFee";
import type { TargetTrade } from "./pumpEvents";

export const LAMPORTS = 1_000_000_000n;
/** UniPad's copytrade fee, bps, on every copied trade (buy size / sell proceeds); funding and
 *  withdrawing copy wallets are free (owner, 2026-10-29; it was 2-2.1% on all three before). Paid in
 *  SOL in the same transaction, and only to a fee wallet that exists (fail closed). */
export const COPYTRADE_FEE_BPS = 100;
/** A referred trader pays 10% less (0.9%)... */
export const COPYTRADE_REFERRED_FEE_BPS = 90;
/** ...and their referrer gets 20% of the base fee (0.2% of each trade), in the same transaction. */
export const COPYTRADE_REFERRER_BPS = 20;
/** The fee rate a trader pays. */
export const copyFeeBps = (referred: boolean) => (referred ? COPYTRADE_REFERRED_FEE_BPS : COPYTRADE_FEE_BPS);
/** Split a charged fee (taken at `feeBps`) into the referrer's part and UniPad's. */
export function splitReferral(fee: bigint, feeBps: number, referred: boolean): { platform: bigint; referrer: bigint } {
  if (!referred || fee <= 0n || feeBps <= 0) return { platform: fee, referrer: 0n };
  const referrer = (fee * BigInt(COPYTRADE_REFERRER_BPS)) / BigInt(feeBps);
  return { platform: fee - referrer, referrer };
}
/** Below this a copy buy is not worth its fees (and pump refuses dust). */
export const MIN_COPY_LAMPORTS = 1_000_000n; // 0.001 SOL
/** Kept in a copy wallet for fees, rent of new token accounts and the tip. */
export const SOL_RESERVE_LAMPORTS = 5_000_000n; // 0.005 SOL

export interface TargetSettings {
  /** The followed wallet (base58). */
  wallet: string;
  label: string;
  paused: boolean;
  /** "fixed": every copy buys `fixedSol`; "percent": `percent`% of what the target spent. */
  mode: "fixed" | "percent";
  fixedSol: number;
  percent: number;
  /** Ceiling on one copy buy, SOL. */
  maxSol: number;
  /** Ignore target buys smaller than this, SOL (filters dust and test buys). */
  minTargetSol: number;
  /** Copy buys only of coins whose market cap (after the target's buy) is at most this, SOL.
   *  0 = no limit. Pump coins have a 1B supply, so the cap is read off the event's own reserves. */
  maxMcapSol: number;
  /** Ceiling on SOL spent copying this target per local day. */
  dailyCapSol: number;
  /** "mirror": sell the same fraction of our position the target sold of theirs; "all": any sell
   *  by the target sells our whole position; "none": buy only. */
  sells: "mirror" | "all" | "none";
  /** Our own exits, checked on every price update of a held coin (0 = off). Take profit: sell
   *  `takeProfitSellPct`% of the bag once it is up this %. Stop loss: sell all once down this %.
   *  Trailing: sell all once it falls this % from its best value since we bought. */
  takeProfitPct: number;
  takeProfitSellPct: number;
  stopLossPct: number;
  trailingPct: number;
  /** Copy buys of a token at most this many times (1 = first buy only). 0 = no limit. */
  maxBuysPerToken: number;
  slippageBps: number;
  /** Auto slippage: sized per trade from how far the target's own trade moved the price, plus a
   *  learned bump after slippage failures, capped at `maxAutoSlippageBps`. Off = the fixed values. */
  autoSlippage: boolean;
  maxAutoSlippageBps: number;
  /** Slippage on every sell (copied, take profit, stop): wider than buys, since a stuck bag on a
   *  dumping coin costs more than a worse fill. */
  sellSlippageBps: number;
  /** Priority fee per copy transaction, SOL. */
  priorityFeeSol: number;
  /** Tip per copy transaction (Helius Sender / Jito), SOL. */
  tipSol: number;
  /** Which copy wallet signs this target's copies (index into the derived set). */
  walletIndex: number;
}

export const DEFAULT_SETTINGS: Omit<TargetSettings, "wallet" | "label"> = {
  paused: false, mode: "fixed", fixedSol: 0.05, percent: 10, maxSol: 0.5, minTargetSol: 0.01, maxMcapSol: 1000, dailyCapSol: 2,
  sells: "mirror", autoSlippage: true, maxAutoSlippageBps: 4500, takeProfitPct: 0, takeProfitSellPct: 100, stopLossPct: 0, trailingPct: 0, maxBuysPerToken: 1, slippageBps: 1500, sellSlippageBps: 3500, priorityFeeSol: 0.0005, tipSol: 0.001, walletIndex: 0,
};

/** One-click setups for people who don't want to tune every number (the Settings panel shows them). */
export const COPY_PRESETS: Record<"safe" | "balanced" | "aggressive", { label: string; hint: string; settings: Partial<TargetSettings> }> = {
  safe: { label: "Safe", hint: "Small buys, low caps only, quick stop loss", settings: { mode: "fixed", fixedSol: 0.02, maxSol: 0.1, dailyCapSol: 0.5, maxMcapSol: 500, maxBuysPerToken: 1, autoSlippage: true, maxAutoSlippageBps: 2500, takeProfitPct: 100, takeProfitSellPct: 50, stopLossPct: 30, trailingPct: 0, sells: "mirror" } },
  balanced: { label: "Balanced", hint: "The defaults most people start with", settings: { mode: "fixed", fixedSol: 0.05, maxSol: 0.25, dailyCapSol: 2, maxMcapSol: 1000, maxBuysPerToken: 1, autoSlippage: true, maxAutoSlippageBps: 4500, takeProfitPct: 150, takeProfitSellPct: 50, stopLossPct: 40, trailingPct: 25, sells: "mirror" } },
  aggressive: { label: "Aggressive", hint: "Bigger buys, more coins, wider exits", settings: { mode: "fixed", fixedSol: 0.1, maxSol: 0.5, dailyCapSol: 5, maxMcapSol: 3000, maxBuysPerToken: 2, autoSlippage: true, maxAutoSlippageBps: 6000, takeProfitPct: 300, takeProfitSellPct: 50, stopLossPct: 50, trailingPct: 35, sells: "mirror" } },
};

export function solToLamports(sol: number): bigint {
  if (!Number.isFinite(sol) || sol <= 0) return 0n;
  return BigInt(Math.round(sol * 1e9));
}
export function lamportsToSol(l: bigint): number {
  return Number(l) / 1e9;
}

/** Clamp a settings object read from storage or a form to sane values (never throws). */
export function sanitizeSettings(s: Partial<TargetSettings> & { wallet: string }): TargetSettings {
  const n = (v: unknown, d: number, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const D = DEFAULT_SETTINGS;
  return {
    wallet: s.wallet, label: String(s.label ?? "").slice(0, 32), paused: s.paused === true,
    mode: s.mode === "percent" ? "percent" : "fixed",
    fixedSol: n(s.fixedSol, D.fixedSol, 0, 1000), percent: n(s.percent, D.percent, 0, 1000), maxSol: n(s.maxSol, D.maxSol, 0, 1000),
    minTargetSol: n(s.minTargetSol, D.minTargetSol, 0, 1000), maxMcapSol: n(s.maxMcapSol, D.maxMcapSol, 0, 10_000_000), dailyCapSol: n(s.dailyCapSol, D.dailyCapSol, 0, 100_000),
    sells: s.sells === "all" || s.sells === "none" ? s.sells : "mirror",
    takeProfitPct: n(s.takeProfitPct, D.takeProfitPct, 0, 100_000), takeProfitSellPct: n(s.takeProfitSellPct, D.takeProfitSellPct, 1, 100),
    stopLossPct: n(s.stopLossPct, D.stopLossPct, 0, 99), trailingPct: n(s.trailingPct, D.trailingPct, 0, 99),
    maxBuysPerToken: Math.round(n(s.maxBuysPerToken, D.maxBuysPerToken, 0, 1000)),
    slippageBps: Math.round(n(s.slippageBps, D.slippageBps, 10, 9000)),
    sellSlippageBps: Math.round(n(s.sellSlippageBps, D.sellSlippageBps, 10, 9500)),
    autoSlippage: s.autoSlippage !== false, maxAutoSlippageBps: Math.round(n(s.maxAutoSlippageBps, D.maxAutoSlippageBps, 500, 9000)),
    priorityFeeSol: n(s.priorityFeeSol, D.priorityFeeSol, 0, 0.1), tipSol: n(s.tipSol, D.tipSol, 0, 0.1),
    walletIndex: Math.round(n(s.walletIndex, D.walletIndex, 0, 99)),
  };
}

export interface CopyState {
  /** Lamports already spent copying this target today. */
  spentToday: bigint;
  /** The copy wallet's SOL balance (lamports), or null when unknown (not checked then). */
  walletLamports: bigint | null;
  /** Our position in the trade's token: raw tokens held by the copy wallet. */
  heldTokens: bigint;
  /** Copy buys already made of this token for this target. */
  buysOfToken: number;
  /** The target's base balance AFTER its sell, when known (curve sells: read live). */
  targetRemaining: bigint | null;
}

export type CopyDecision =
  | { action: "buy"; lamports: bigint }
  | { action: "sell"; tokens: bigint; all: boolean }
  | { action: "skip"; reason: string };

const fmt = (l: bigint) => `${lamportsToSol(l).toFixed(4).replace(/\.?0+$/, "")} SOL`;

/** The copy for one target trade. Buys are sized and clamped; sells are a fraction of OUR position. */
export function decideCopy(s: TargetSettings, t: TargetTrade, st: CopyState): CopyDecision {
  if (s.paused) return { action: "skip", reason: "paused" };
  if (t.quoteMint !== null && t.quoteMint !== "So11111111111111111111111111111111111111112") return { action: "skip", reason: "not a SOL pair" };
  if (t.cashback) return { action: "skip", reason: "cashback coin (pump's lean trade refuses it)" };
  if (t.side === "buy") {
    if (t.curveComplete) return { action: "skip", reason: "their buy completed the curve: the coin is migrating to PumpSwap (their next buy there is copied)" };
    if (t.solAmount < solToLamports(s.minTargetSol)) return { action: "skip", reason: `target buy ${fmt(t.solAmount)} is under your ${s.minTargetSol} SOL filter` };
    const mcap = mcapLamports(t.reservesAfter);
    if (s.maxMcapSol > 0 && (mcap === null || mcap > solToLamports(s.maxMcapSol))) return { action: "skip", reason: mcap === null ? "market cap unknown" : `market cap ${Math.round(lamportsToSol(mcap))} SOL is over your ${s.maxMcapSol} SOL limit` };
    if (s.maxBuysPerToken > 0 && st.buysOfToken >= s.maxBuysPerToken) return { action: "skip", reason: `already copied ${st.buysOfToken} buy${st.buysOfToken === 1 ? "" : "s"} of this token` };
    let size = s.mode === "fixed" ? solToLamports(s.fixedSol) : (t.solAmount * BigInt(Math.round(s.percent * 100))) / 10_000n;
    const max = solToLamports(s.maxSol);
    if (max > 0n && size > max) size = max;
    const cap = solToLamports(s.dailyCapSol);
    const left = cap > st.spentToday ? cap - st.spentToday : 0n;
    if (size > left) size = left;
    if (st.walletLamports !== null) {
      const spendable = st.walletLamports - SOL_RESERVE_LAMPORTS - solToLamports(s.tipSol) - solToLamports(s.priorityFeeSol);
      if (size > spendable) size = spendable > 0n ? spendable : 0n;
    }
    if (size < MIN_COPY_LAMPORTS) {
      if (left < MIN_COPY_LAMPORTS) return { action: "skip", reason: "daily cap reached" };
      if (st.walletLamports !== null) return { action: "skip", reason: "copy wallet is out of SOL" };
      return { action: "skip", reason: "copy size is under 0.001 SOL" };
    }
    return { action: "buy", lamports: size };
  }
  if (s.sells === "none") return { action: "skip", reason: "buy-only target" };
  if (st.heldTokens <= 0n) return { action: "skip", reason: "no position to sell" };
  if (s.sells === "all") return { action: "sell", tokens: st.heldTokens, all: true };
  // Mirror: the fraction of their bag they just sold. AMM events carry their balance before the
  // sell; on the curve it is what remains after it plus what they sold. Unknown = sell it all
  // (the target leaving is the signal; holding on blind is the riskier default).
  const before = t.userBaseBefore ?? (st.targetRemaining !== null ? st.targetRemaining + t.tokenAmount : null);
  if (before === null || before <= 0n || t.tokenAmount >= before) return { action: "sell", tokens: st.heldTokens, all: true };
  const frac = (t.tokenAmount * 10_000n) / before; // bps of their bag
  if (frac >= 9_800n) return { action: "sell", tokens: st.heldTokens, all: true };
  const tokens = (st.heldTokens * frac) / 10_000n;
  if (tokens <= 0n) return { action: "skip", reason: "their sell rounds to nothing of your position" };
  return { action: "sell", tokens, all: false };
}

/** Pump coins: 1,000,000,000 tokens at 6 decimals. */
export const PUMP_SUPPLY_RAW = 1_000_000_000_000_000n;
/** Market cap in lamports at the venue's price (SOL per token × the fixed pump supply). */
export function mcapLamports(reserves: { quote: bigint; base: bigint }): bigint | null {
  if (reserves.quote <= 0n || reserves.base <= 0n) return null;
  return (reserves.quote * PUMP_SUPPLY_RAW) / reserves.base;
}

/** Which of our own exits a bag's latest value triggers (pure; the engine sells on it). `tpDone`:
 *  the take profit already fired for this bag (it fires once). Null = hold. */
export function exitFor(s: Pick<TargetSettings, "takeProfitPct" | "takeProfitSellPct" | "stopLossPct" | "trailingPct">, cost: bigint, value: bigint, peak: bigint, tpDone: boolean): { reason: string; bps: number } | null {
  if (cost <= 0n || value < 0n) return null;
  const pct = (Number(value - cost) / Number(cost)) * 100;
  if (s.stopLossPct > 0 && pct <= -s.stopLossPct) return { reason: `stop loss (${pct.toFixed(0)}%)`, bps: 10_000 };
  if (s.trailingPct > 0 && peak > cost && value < peak && (Number(peak - value) / Number(peak)) * 100 >= s.trailingPct) return { reason: `trailing stop (${((Number(peak - value) / Number(peak)) * 100).toFixed(0)}% off the top)`, bps: 10_000 };
  if (s.takeProfitPct > 0 && !tpDone && pct >= s.takeProfitPct) return { reason: `take profit (+${pct.toFixed(0)}%)`, bps: Math.round(s.takeProfitSellPct * 100) };
  return null;
}

/** How far one trade moved its venue's price, bps (0 when the event can't say). Reserves before
 *  the trade are rebuilt from the event's own after-state and amounts. */
export function impactBps(t: Pick<TargetTrade, "side" | "reservesAfter" | "solAmount" | "tokenAmount" | "feeBps">): number {
  const { quote, base } = t.reservesAfter;
  if (quote <= 0n || base <= 0n || t.tokenAmount <= 0n) return 0;
  // SOL that reached the reserves: the buy's input net of fees / the sell's output gross of them.
  const net = t.side === "buy" ? (t.solAmount * 10_000n) / BigInt(10_000 + t.feeBps) : (t.solAmount * 10_000n) / BigInt(Math.max(1, 10_000 - t.feeBps));
  const qb = t.side === "buy" ? quote - net : quote + net;
  const bb = t.side === "buy" ? base + t.tokenAmount : base - t.tokenAmount;
  if (qb <= 0n || bb <= 0n) return 0;
  const after = Number(quote) / Number(base), before = Number(qb) / Number(bb);
  const r = t.side === "buy" ? after / before - 1 : before / after - 1;
  return Number.isFinite(r) && r > 0 ? Math.round(r * 10_000) : 0;
}
/** Slippage for one copy. Fixed when auto is off. Auto: a floor (10% buys, 25% sells), plus the
 *  target's own impact (a trade that moved the price X draws followers who move it about as much
 *  again before we land), plus `bumpBps` learned from this target's recent slippage failures;
 *  never above the cap (sells may go to 1.5× the cap: a stuck exit costs more than a bad fill). */
export function slippageFor(s: Pick<TargetSettings, "autoSlippage" | "maxAutoSlippageBps" | "slippageBps" | "sellSlippageBps">, t: Pick<TargetTrade, "side" | "reservesAfter" | "solAmount" | "tokenAmount" | "feeBps">, bumpBps = 0): number {
  if (!s.autoSlippage) return t.side === "buy" ? s.slippageBps : s.sellSlippageBps;
  const floor = t.side === "buy" ? 1000 : 2500;
  const cap = t.side === "buy" ? s.maxAutoSlippageBps : Math.min(9000, Math.round(s.maxAutoSlippageBps * 1.5));
  return Math.max(floor, Math.min(cap, floor + impactBps(t) + Math.max(0, bumpBps)));
}

// ── Quotes against the reserves the event reported ───────────────────────────────────────────
/** Tokens out for `lamports` of SOL in (fees `feeBps` taken from the input first). */
export function quoteBuy(reserves: { quote: bigint; base: bigint }, lamports: bigint, feeBps: number): bigint {
  if (reserves.quote <= 0n || reserves.base <= 0n || lamports <= 0n) return 0n;
  const net = (lamports * 10_000n) / BigInt(10_000 + Math.max(0, feeBps));
  return (reserves.base * net) / (reserves.quote + net);
}
/** SOL out (net of `feeBps`) for `tokens` in. */
export function quoteSell(reserves: { quote: bigint; base: bigint }, tokens: bigint, feeBps: number): bigint {
  if (reserves.quote <= 0n || reserves.base <= 0n || tokens <= 0n) return 0n;
  const gross = (reserves.quote * tokens) / (reserves.base + tokens);
  return (gross * BigInt(10_000 - Math.min(9_999, Math.max(0, feeBps)))) / 10_000n;
}
export const lessSlippage = (v: bigint, bps: number) => (v * BigInt(10_000 - Math.min(9_999, Math.max(0, bps)))) / 10_000n;

export interface Amounts { amountIn: bigint; minOut: bigint; appFee: bigint; expectedOut: bigint }
/** Swap amounts for a decided buy: the app fee comes off the size, the rest trades. */
export function buyAmounts(size: bigint, reserves: { quote: bigint; base: bigint }, feeBps: number, slippageBps: number, appFeeBps: number): Amounts {
  const { fee, net } = appFeeBps > 0 ? splitAppFee(size, appFeeBps) : { fee: 0n, net: size };
  const out = quoteBuy(reserves, net, feeBps);
  // Never 0: a 0 minimum would accept any fill (and buy_exact_quote_in refuses it on the AMM).
  const min = lessSlippage(out, slippageBps);
  return { amountIn: net, minOut: min > 0n ? min : 1n, appFee: fee, expectedOut: out };
}
/** Swap amounts for a decided sell: the app fee is taken from the minimum proceeds. */
export function sellAmounts(tokens: bigint, reserves: { quote: bigint; base: bigint }, feeBps: number, slippageBps: number, appFeeBps: number): Amounts {
  const out = quoteSell(reserves, tokens, feeBps);
  const min = lessSlippage(out, slippageBps);
  return { amountIn: tokens, minOut: min, appFee: appFeeBps > 0 ? appFeeOf(min, appFeeBps) : 0n, expectedOut: out };
}

/** Local-day key ("2026-10-27") for the daily cap. */
export const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
