// The app's 0.3% swap fee (lib/appFee.ts, APP_SWAP_FEE_BPS) on Stellar. Pure (no network):
// scripts/stellar-app-fee.test.mjs loads it directly.
//
// ATOMIC (pads from 2026-10-17, `config().atomicAppFee`): every trading call our app makes carries
// the app fee as its last argument and the pad takes it IN THE SAME TRANSACTION, on top of the
// on-chain fees, from the XLM side (out of the input on buys, out of the proceeds on sells; the
// min-out is on the net amount): `buy`, `sell`, `buy_pool` / `sell_pool` after graduation,
// `bundle_buy`, `create` / `create_bundle` (the opening buy included). The recipient is fixed by the
// pad (owner-set); one that refuses payment never fails a trade (the pad escrows it). Contract hard
// cap 1%, so the rate passed is the app's live rate clamped to it. No second transaction exists.
//
// EARLIER PADS (no app-fee argument), the post-trade transfer below:
//
//   curve buy / sell        exempt: the pad's curve takes the protocol fee in-contract.
//   Soroswap (graduated)    a BUY through the router swaps `net = gross - fee` (min-out from the
//                           router's quote of `net`); a SELL (the router, or the pad's `sell_pool`
//                           into the same Soroswap pool) keeps its own (gross) min-out and the fee
//                           comes off the XLM it returned.
//   bundles                 `create_bundle` / `bundle_buy` take no fee argument and a Soroban
//                           transaction carries one call, so the bundled (non-creator) legs pay
//                           0.3% of the XLM they spent in one transfer after the bundle's
//                           transactions are confirmed. The creator's own dev buy is exempt.
//
// Every fee is ONE Soroban call, the native XLM token contract's `transfer(from, to, amount)`, to
// the market's own treasury (read live from the pad), sent only after the trade is confirmed, so
// a failed or rejected trade never costs a fee. No readable treasury = no fee, never a guess; a fee
// that rounds to 0 sends nothing.
import { APP_SWAP_FEE_BPS, appFeeOf, netOfAppFee, splitAppFee } from "../appFee";
import { isAccountId, isContractId, scAddr, scI128 } from "./codec";

export { APP_SWAP_FEE_BPS };

/** The pad's hard cap on the app-fee argument (contracts/stellar/pad_launch MAX_APP_FEE_BPS). */
export const STELLAR_MAX_APP_FEE_BPS = 100;

/** The app-fee argument for a pad: the app's live rate (clamped to the pad's 1% cap) when the pad
 *  takes the fee atomically, null for an earlier pad (no argument; post-trade transfer instead). */
export function stellarAtomicAppFeeBps(pad: { atomicAppFee: boolean } | null | undefined, bps: number = APP_SWAP_FEE_BPS): number | null {
  if (!pad?.atomicAppFee) return null;
  return Math.max(0, Math.min(STELLAR_MAX_APP_FEE_BPS, Math.floor(bps)));
}

/** What the atomic app fee adds up to over buys offering `offers` (ceil per call or leg, as the pad). */
export function atomicBuysAppFee(offers: readonly bigint[], bps: number): bigint {
  return offers.reduce((t, x) => t + (x > 0n ? appFeeCeil(x, bps) : 0n), 0n);
}
/** ceil(amount * bps / 10_000): the pad's rounding of the app fee. */
export const appFeeCeil = (amount: bigint, bps: number): bigint => (amount * BigInt(bps) + 9_999n) / 10_000n;

/** A usable fee recipient (G… account or C… contract with a valid checksum), or null. */
export function stellarFeeRecipient(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim();
  return isAccountId(s) || isContractId(s) ? s : null;
}

/** A Soroswap BUY: what the router swaps, and the XLM fee sent after it. */
export function soroswapBuySplit(gross: bigint, recipient: string | null, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; net: bigint } {
  if (!recipient) return { fee: 0n, net: gross };
  return splitAppFee(gross, bps);
}

/** A Soroswap SELL: the fee off the XLM proceeds and what the seller keeps. */
export function soroswapSellFee(proceeds: bigint, recipient: string | null, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; receive: bigint } {
  if (!recipient || proceeds <= 0n) return { fee: 0n, receive: proceeds };
  return { fee: appFeeOf(proceeds, bps), receive: netOfAppFee(proceeds, bps) };
}

/** The app fee on bundled legs: 0.3% of the XLM the legs spent, skipping the payer's own wallet
 *  (a curve buy of the creator's own). `spent` and `recipients` in the same order. */
export function bundleLegsAppFee(spent: readonly bigint[], recipients: readonly string[], payer: string, bps: number = APP_SWAP_FEE_BPS): { base: bigint; fee: bigint } {
  let base = 0n;
  spent.forEach((x, i) => { if (recipients[i] !== payer && x > 0n) base += x; });
  return { base, fee: appFeeOf(base, bps) };
}

/** The XLM token contract's `transfer(from, to, amount)` arguments for the fee. */
export function feeTransferArgs(from: string, to: string, amount: bigint) {
  if (amount <= 0n) throw new Error("internal: no fee to send");
  if (!stellarFeeRecipient(to)) throw new Error("internal: the fee recipient is not a Stellar address");
  return [scAddr(from), scAddr(to), scI128(amount)];
}
