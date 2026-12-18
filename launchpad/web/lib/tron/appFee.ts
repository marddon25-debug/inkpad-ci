// The app's 0.3% swap fee (lib/appFee.ts, APP_SWAP_FEE_BPS) on the Tron paths that are NOT the
// pad's own curve. No "@/" imports: scripts/tron-app-fee.test.mjs loads it directly.
//
//   curve buy / sell        exempt: the pad's curve takes the protocol fee in-contract.
//   bundle follow-ups       LaunchBundler.bundleBuyCurveMin(feeBps = APP_SWAP_FEE_BPS): the fee rides
//                           in the chunk's call_value and the bundler pays it to the pad's
//                           feeRecipient atomically (lib/tron/bundle.ts chunkCall).
//   launch opening legs     launchAndBuyTrx has no fee argument, so the bundled wallets' legs pay
//                           the fee as a plain TRX transfer to the pad's feeRecipient AFTER the
//                           launch is confirmed (the creator's own leg is a curve trade: exempt).
//   SunSwap v2 (graduated)  a BUY trades `net = gross - fee` (min-out from the quote of `net`); a
//                           SELL keeps the router's own (gross) min-out and the fee comes off the
//                           proceeds. Either way the fee is a separate TRX transfer to the pad's
//                           feeRecipient, sent only after the trade is confirmed.
//
// The recipient is the pad's feeRecipient() read live; anything unreadable, malformed or zero
// means NO fee (never a guessed address). A fee that rounds to 0 sends nothing.
import { sha256, type Hex } from "viem";
import { APP_SWAP_FEE_BPS, appFeeOf, netOfAppFee, splitAppFee } from "../appFee";
import { isTronAddress, tronToEvm, tronToHex41, TRON_ZERO } from "./address";

export { APP_SWAP_FEE_BPS };

/** A usable fee recipient, or null (fail closed: no fee rather than a wrong address). */
export function tronFeeRecipient(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim();
  if (!isTronAddress(s) || s === TRON_ZERO || s === "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb") return null;
  return s;
}

/** A graduated (SunSwap) BUY: what the router trades and the fee sent after it. No recipient = no
 *  fee and the whole amount trades. */
export function dexBuySplit(gross: bigint, recipient: string | null, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; net: bigint } {
  if (!recipient) return { fee: 0n, net: gross };
  return splitAppFee(gross, bps);
}

/** A graduated (SunSwap) SELL: the fee off `proceeds` and what the seller keeps. */
export function dexSellFee(proceeds: bigint, recipient: string | null, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; receive: bigint } {
  if (!recipient || proceeds <= 0n) return { fee: 0n, receive: proceeds };
  return { fee: appFeeOf(proceeds, bps), receive: netOfAppFee(proceeds, bps) };
}

/** The app fee on a launch's opening legs: 0.3% of what the OTHER wallets' legs spend (`spent`
 *  per leg, same order as `recipients`); a leg for the creator's own wallet is a curve trade.
 *  Legs that received nothing (skipped after a graduation) are not charged. */
export function launchLegsAppFee(spent: readonly bigint[], recipients: readonly string[], creator: string, received?: readonly bigint[], bps: number = APP_SWAP_FEE_BPS): { base: bigint; fee: bigint } {
  let base = 0n;
  spent.forEach((s, i) => {
    if (recipients[i] === creator) return;
    if (received && !(received[i] > 0n)) return;
    base += s;
  });
  return { base, fee: appFeeOf(base, bps) };
}

const WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"; // Withdrawal(address,uint256)

/** TRX a SunSwap sell paid out: the WTRX `Withdrawal(router, wad)` in the receipt. null when the
 *  receipt does not show it (the caller then charges on the guaranteed minimum). */
export function routerSellProceeds(logs: readonly { address: string; topics: Hex[]; data: Hex }[], wtrx: string, router: string): bigint | null {
  const r = tronToEvm(router).slice(2).toLowerCase();
  let total: bigint | null = null;
  for (const l of logs) {
    if (l.address !== wtrx || (l.topics[0] ?? "").toLowerCase() !== WITHDRAWAL_TOPIC) continue;
    if (!(l.topics[1] ?? "").toLowerCase().endsWith(r)) continue;
    const d = l.data.replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64}$/.test(d)) continue;
    total = (total ?? 0n) + BigInt(`0x${d}`);
  }
  return total;
}

// ── the fee transfer: a plain TRX TransferContract ─────────────────────────────────────────

export interface TronTransferTx {
  txID: string;
  raw_data: { contract: { parameter: { value: { owner_address?: string; to_address?: string; amount?: number } }; type: string }[]; expiration?: number; [k: string]: unknown };
  raw_data_hex: string;
  signature?: string[];
}

/** The /wallet/createtransaction body for `amount` sun from `owner` to `to`. */
export function transferBody(owner: string, to: string, amount: bigint) {
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("internal: a fee transfer amount out of range");
  return { owner_address: tronToHex41(owner), to_address: tronToHex41(to), amount: Number(amount), visible: false };
}

/** Throws unless `tx` is exactly a TRX transfer of `amount` from `owner` to `to`. */
export function verifyTransferBuilt(tx: TronTransferTx, owner: string, to: string, amount: bigint, nowMs = Date.now()): void {
  const bad = (why: string) => { throw new Error(`The node built a different transfer than requested (${why}). Nothing was signed.`); };
  if (!tx || typeof tx.txID !== "string" || typeof tx.raw_data_hex !== "string" || !tx.raw_data) bad("malformed");
  const raw = tx.raw_data_hex.toLowerCase();
  if (!/^([0-9a-f]{2})+$/.test(raw)) bad("raw bytes");
  if (sha256(`0x${raw}` as Hex).slice(2) !== tx.txID.toLowerCase()) bad("txID");
  const c = tx.raw_data.contract;
  if (!Array.isArray(c) || c.length !== 1 || c[0].type !== "TransferContract") bad("contract type");
  const v = c[0].parameter?.value ?? {};
  const o = tronToHex41(owner);
  const t = tronToHex41(to);
  if ((v.owner_address ?? "").toLowerCase() !== o) bad("owner");
  if ((v.to_address ?? "").toLowerCase() !== t) bad("recipient");
  if (BigInt(v.amount ?? 0) !== amount) bad("amount");
  if (!raw.includes(o) || !raw.includes(t)) bad("signed bytes");
  if (typeof tx.raw_data.expiration === "number" && tx.raw_data.expiration <= nowMs) bad("already expired");
}
