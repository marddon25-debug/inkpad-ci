// What a transaction actually paid the platform, read from its own logs - the basis of the 20%
// referral credit for products whose fee is not routed through PadFeeRouter (stocks, Uni stocks,
// OTC fills, one-transaction bundles). Pure (viem's decoders only), so scripts/referral-fee.test.mjs
// runs it on recorded logs. The reward is value: its size is never the caller's word.
//
// Counted: ERC-20 Transfer logs whose recipient is a platform fee wallet, and KyberSwap's router
// `Fee` event (how a fee in the NATIVE coin shows up, since a plain ETH transfer leaves no log).
import { decodeEventLog, parseAbi, type Hex } from "viem";
import { REFERRAL_FEE_SHARE_PCT } from "./bridge/fee";

const ABI = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Fee(address token, uint256 totalAmount, uint256 totalFee, address[] recipients, uint256[] amounts, bool isBps)",
]);
export const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export interface LogLike { address: string; topics: readonly string[]; data: string }
export interface FeePaid { token: string; amount: bigint }

/** Every amount this tx paid to one of `feeWallets` (lowercase), summed per token. */
export function feesPaid(logs: readonly LogLike[], feeWallets: ReadonlySet<string>): FeePaid[] {
  const sum = new Map<string, bigint>();
  const add = (token: string, v: bigint) => { if (v > 0n) sum.set(token, (sum.get(token) ?? 0n) + v); };
  for (const l of logs) {
    let ev: { eventName: string; args: any } | null = null;
    try { ev = decodeEventLog({ abi: ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data as Hex }) as { eventName: string; args: any }; } catch { continue; }
    if (ev.eventName === "Transfer") {
      if (feeWallets.has(String(ev.args.to).toLowerCase())) add(l.address.toLowerCase(), ev.args.value as bigint);
    } else if (ev.eventName === "Fee") {
      const token = String(ev.args.token).toLowerCase();
      // an ERC-20 fee already shows as a Transfer above; only the native coin needs the event
      if (token !== NATIVE) continue;
      (ev.args.recipients as string[]).forEach((r, i) => { if (feeWallets.has(r.toLowerCase())) add(NATIVE, (ev!.args.amounts as bigint[])[i] ?? 0n); });
    }
  }
  return [...sum].map(([token, amount]) => ({ token, amount }));
}

/** The referrer's 20% of a fee valued at `usd` dollars. */
export const referralShareUsd = (feeUsd: number): number => (feeUsd > 0 && Number.isFinite(feeUsd) ? (feeUsd * REFERRAL_FEE_SHARE_PCT) / 100 : 0);

/** What a bundle wallet signs (with its own key) so a one-transaction bundle it SENT is credited to the owner who runs it:
 *  the receipt's sender is the bundle wallet, not the owner, and the server only takes the owner's word with this. */
export const bundleAttestMessage = (wallet: string, owner: string, txHash: string): string =>
  `UniPad bundle wallet ${wallet.toLowerCase()} trades for ${owner.toLowerCase()}\ntx: ${txHash.toLowerCase()}`;
