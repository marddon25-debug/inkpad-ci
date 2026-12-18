/** APTOS MULTI-WALLET TRADES (pure; node tests import it): many wallets buying or selling one market at the same
 * moment, each leg's minimum safe whatever order the chain runs them in.
 *
 * The legs are separate transactions sent together (they land in the same block or the next, ~0.3 s apart), so the
 * order is not known in advance. A leg's minimum is therefore priced as if it ran LAST, after every other leg of the
 * run: the worst position it can land in. Then slippage comes off that. An exact port of the contract's math is used
 * (buys: lib/move/aptosBundle.ts aptosReplayBuys; sells: plan_sell / curve_math::cp_sell below).
 */
import { aptosReplayBuys, type AptosMarketLive } from "./aptosBundle";

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);
const feeOn = (gross: bigint, bps: bigint) => ceilDiv(gross * bps, BPS);
/** curve_math::cp_out: what `aIn` takes out of `rOut` against reserve `rIn` (rounded for the pool). */
const cpOut = (rIn: bigint, rOut: bigint, aIn: bigint) => rOut - ceilDiv(rIn * rOut, rIn + aIn);

export interface AptosReplayedSell { tokensIn: bigint; nativeOut: bigint; fee: bigint }

/** plan_sell for each amount in order, on a copy of `state` (throws where the chain would abort). */
export function aptosReplaySells(state: AptosMarketLive, tokens: bigint[]): { legs: AptosReplayedSell[]; after: AptosMarketLive } {
  const s = { ...state };
  const legs = tokens.map((t, i): AptosReplayedSell => {
    if (t <= 0n) throw new Error(`Wallet ${i + 1} has nothing to sell.`);
    if (!s.graduated) {
      const gross = cpOut(s.vT, s.vN, t);
      const fee = feeOn(gross, s.feeBps);
      if (gross - fee <= 0n) throw new Error(`Wallet ${i + 1}'s amount is too small to sell.`);
      s.vN -= gross; s.realN -= gross; s.vT += t; s.realT += t;
      return { tokensIn: t, nativeOut: gross - fee, fee };
    }
    const gross = cpOut(s.poolTokens, s.poolNative, t);
    const fee = feeOn(gross, s.feeBps);
    if (gross - fee <= 0n) throw new Error(`Wallet ${i + 1}'s amount is too small to sell.`);
    s.poolNative -= gross; s.poolTokens += t;
    return { tokensIn: t, nativeOut: gross - fee, fee };
  });
  return { legs, after: s };
}

export interface AptosLegQuote {
  /** What the leg gets if it ran first (shown as the estimate). */
  best: bigint;
  /** What it gets if it ran last (the floor before slippage). */
  worst: bigint;
  /** worst less slippage: the minimum the transaction carries. */
  min: bigint;
  /** Buys: the octas actually taken at the worst position (below the amount only when it sells out the curve). */
  used: bigint;
}

/** Each leg's estimate and order-safe minimum. `amounts`: octas per buy, token base units per sell.
 *  `premiumBps`: the highest anti-snipe premium any of the buying wallets pays now (0 without rules). */
/** `appFeeBps`: the app fee the calls carry (buy_app / sell_app; 0 = plain calls). A buy prices it
 *  inside its gross exactly (aptosReplayBuys); a sell's minimum is on what the seller receives after
 *  it, so the floor drops by the fee (rounded against the seller, plus one octa). */
export function aptosLegQuotes(side: "buy" | "sell", state: AptosMarketLive, amounts: bigint[], slippageBps: number, premiumBps = 0n, appFeeBps = 0): AptosLegQuote[] {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new Error("Slippage out of range.");
  return amounts.map((a, i) => {
    const others = amounts.filter((_, j) => j !== i);
    if (side === "buy") {
      const best = aptosReplayBuys(state, premiumBps, [a], appFeeBps).legs[0];
      const pre = others.length ? aptosReplayBuys(state, premiumBps, others, appFeeBps).after : state;
      const last = aptosReplayBuys(pre, premiumBps, [a], appFeeBps).legs[0];
      // A leg landing after the curve sold out buys from the pool; the replay already prices that.
      return { best: best.tokensOut, worst: last.tokensOut, min: (last.tokensOut * BigInt(10_000 - slippageBps)) / BPS, used: last.grossUsed > best.grossUsed ? last.grossUsed : best.grossUsed };
    }
    const best = aptosReplaySells(state, [a]).legs[0];
    const pre = others.length ? aptosReplaySells(state, others).after : state;
    const last = aptosReplaySells(pre, [a]).legs[0];
    const net = (x: bigint) => (appFeeBps > 0 ? (x * BigInt(10_000 - appFeeBps)) / BPS - 1n : x);
    const worst = net(last.nativeOut);
    return { best: net(best.nativeOut), worst, min: worst > 0n ? (worst * BigInt(10_000 - slippageBps)) / BPS : 0n, used: a };
  });
}

/** Split a wallet's holding by a preset (25/50/75/100). 100 = everything (no float rounding). */
export const aptosPortion = (held: bigint, pct: number) => (pct >= 100 ? held : (held * BigInt(Math.max(0, Math.floor(pct)))) / 100n);

/** Parse one pasted Aptos ed25519 private key: 0x-hex, bare hex, or AIP-80 `ed25519-priv-0x…`. Returns 0x + 64 hex. */
export function aptosKeyHex(text: string): string | null {
  const t = text.trim().replace(/^ed25519-priv-/i, "");
  const h = t.startsWith("0x") || t.startsWith("0X") ? t.slice(2) : t;
  return /^[0-9a-fA-F]{64}$/.test(h) ? `0x${h.toLowerCase()}` : null;
}
