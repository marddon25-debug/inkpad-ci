// The app's 0.3% swap fee (lib/appFee.ts, APP_SWAP_FEE_BPS) on the NEAR paths. Pure:
// scripts/near-app-fee.test.mjs loads it directly.
//
// ATOMIC (markets since 2026-10-17, `market_info.max_app_fee_bps` present; owner decision 6: one
// transaction, the fee inside the trade): the contract takes `app_fee_bps` (cap 1%) in the trade's
// own receipt and ACCRUES it to the market's fixed treasury (no transfer inside the trade, so the
// recipient can never make a trade fail); min-outs are on what the trader gets.
//   curve buy / sell        buy(min, app_fee_bps) / sell(amount, min, app_fee_bps)
//   wNEAR buy               ft_transfer_call msg {"min_tokens_out","app_fee_bps"}
//   launch opening buy      create_token dev_app_fee_bps (the launch bundle rides on it)
//   bulk buy chunks         each chunk's buy(min, app_fee_bps)
//   Ref v1 SELL             token.ft_transfer_call(Ref, swap msg, app_fee_bps): in tokens, taken
//                           first, returned with unused tokens (a failed swap costs nothing)
//   Ref v1 BUY              NOT atomic: wrap.near and Ref are third-party and Ref delivers with a
//                           plain ft_transfer, so the post-trade NEAR transfer below stays.
//
// OLDER MARKETS (no `max_app_fee_bps`): the contract has no app-fee argument (it would ignore
// one), so the earlier rules stay:
//   curve buy / sell        exempt: the market's curve takes the protocol fee in-contract.
//   launch "bundle"         exempt: the creator's opening buy is a curve trade and the deliveries
//                           are ft_transfers of tokens the creator already holds (not trades).
//   bulk buy (post-launch)  a bundle: 0.3% of the NEAR the filled chunks spent, as one NEAR
//                           transfer to the market's treasury AFTER the chunks are confirmed.
//   Ref v1 (graduated)      a BUY wraps and swaps `net = gross - fee` (min-out from Ref's quote of
//                           `net`) and sends the fee as NEAR; a SELL keeps Ref's own (gross)
//                           min-out and pays the fee out of the wNEAR it received. Both only after
//                           the trade is confirmed, so a failed or rejected trade costs no fee.
//
// A NEAR transaction has ONE receiver, so a post-trade fee (receiver: the treasury, or wrap.near
// for wNEAR) is always its own transaction. It is not batched with the trade in one
// signAndSendTransactions call on purpose: a Ref swap that fails inside Ref (slippage) still
// leaves its transaction "sent", and a batch would then deliver the fee for a trade that did not
// happen.
//
// The recipient is the market's own `treasury` (market_info, read live): an unreadable or
// malformed account means NO fee, never a guessed one. A fee that rounds to 0 sends nothing.
import { APP_SWAP_FEE_BPS, appFeeOf, netOfAppFee, splitAppFee } from "../appFee";
import { isAccountId, ONE_YOCTO, TGAS, WNEAR_STORAGE, type NearTx } from "./padNear";
import { parseEventLogs } from "./events";

export { APP_SWAP_FEE_BPS };

/** The app fee (bps) to pass IN a trade call on this market: the live app rate clamped to the
 *  market's own cap, or 0 when the market predates the atomic app fee (no `max_app_fee_bps`) or
 *  its fee recipient is unreadable. 0 means: use the older rules above. */
export function atomicAppFeeBps(info: { max_app_fee_bps?: number; app_fee_recipient?: string; treasury?: string } | null | undefined, bps: number = APP_SWAP_FEE_BPS): number {
  const cap = info?.max_app_fee_bps;
  if (typeof cap !== "number" || !Number.isInteger(cap) || cap <= 0) return 0;
  if (!nearFeeRecipient(info?.app_fee_recipient ?? info?.treasury)) return 0;
  const b = Math.trunc(Number(bps));
  return Number.isFinite(b) && b > 0 ? Math.min(b, cap) : 0;
}

/** The market's treasury as a fee recipient, or null (fail closed). */
export function nearFeeRecipient(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim();
  return isAccountId(s) ? s : null;
}

/** A Ref BUY: what is wrapped and swapped, and the NEAR fee sent after it. */
export function refBuySplit(gross: bigint, recipient: string | null, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; net: bigint } {
  if (!recipient) return { fee: 0n, net: gross };
  return splitAppFee(gross, bps);
}

/** A Ref SELL: the fee off the wNEAR proceeds and what the seller keeps. */
export function refSellFee(proceeds: bigint, recipient: string | null, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; receive: bigint } {
  if (!recipient || proceeds <= 0n) return { fee: 0n, receive: proceeds };
  return { fee: appFeeOf(proceeds, bps), receive: netOfAppFee(proceeds, bps) };
}

/** A bulk buy's app fee: 0.3% of the NEAR the confirmed chunks spent on their buys. */
export function bulkAppFee(deposits: readonly bigint[], bps: number = APP_SWAP_FEE_BPS): bigint {
  return appFeeOf(deposits.reduce((a, b) => a + b, 0n), bps);
}

/** The fee as a plain NEAR transfer to `to`. */
export function nearFeeTransferTx(to: string, amount: bigint): NearTx {
  if (!isAccountId(to)) throw new Error("internal: the fee recipient is not a NEAR account");
  if (amount <= 0n) throw new Error("internal: no fee to send");
  return { receiverId: to, actions: [{ kind: "transfer", methodName: "", args: {}, gas: 0n, deposit: amount }] };
}

/** The fee out of wNEAR proceeds: wrap.near ft_transfer to `to` (registering it with wrap.near
 *  first when it is not; the contract refunds whatever that deposit does not need). */
export function wnearFeeTx(wnear: string, to: string, amount: bigint, toRegistered: boolean): NearTx {
  if (!isAccountId(to)) throw new Error("internal: the fee recipient is not a NEAR account");
  if (amount <= 0n) throw new Error("internal: no fee to send");
  return {
    receiverId: wnear,
    actions: [
      ...(toRegistered ? [] : [{ methodName: "storage_deposit", args: { account_id: to, registration_only: true }, gas: 10n * TGAS, deposit: WNEAR_STORAGE }]),
      { methodName: "ft_transfer", args: { receiver_id: to, amount: amount.toString(), memo: "app fee" }, gas: 10n * TGAS, deposit: ONE_YOCTO },
    ],
  };
}

/** wNEAR a Ref sell paid `seller` (the NEP-141 ft_transfer events Ref -> seller in wrap.near's
 *  logs). null when the logs do not show it (the caller then charges on the guaranteed minimum). */
export function wnearProceeds(logs: readonly string[], ref: string, seller: string): bigint | null {
  let n: bigint | null = null;
  for (const e of parseEventLogs(logs)) {
    if (e.standard !== "nep141" || e.event !== "ft_transfer" || !Array.isArray(e.data)) continue;
    for (const d of e.data as { old_owner_id?: string; new_owner_id?: string; amount?: string }[]) {
      if (d.old_owner_id === ref && d.new_owner_id === seller && d.amount && /^\d+$/.test(d.amount)) n = (n ?? 0n) + BigInt(d.amount);
    }
  }
  return n;
}
