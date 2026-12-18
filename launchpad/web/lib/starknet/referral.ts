// STARKNET REFERRALS (shared, pure). The referrer is whoever's code brought the trader in:
//   - an EVM referral code (UniPad's ?ref=0x…40, lib/client/referral.ts): earns on Starknet only after it signs ONE
//     message linking a Starknet payout address (snPayoutMessage); until then nothing accrues and the referrer sees a
//     "set your Starknet payout address" prompt;
//   - a Starknet referral code (?ref=0x…felt): the referrer's own Starknet account, which is its payout address.
// A Starknet trader is bound to its first referrer only by signing snReferralBindTypedData (so nobody can bind a
// stranger). Earnings: 20% of the platform fee each bound trade paid (read from the trade's receipt), in the token the
// fee was paid in, paid out by the owner from /owner in one transaction.
import { snFelt } from "@/lib/starknet/comments";

export const SN_REFERRAL_PCT = 20;
export const SN_PAYOUT_SKEW_MS = 10 * 60_000;

/** A referral code as the server keys it: an EVM address lowercased, or a Starknet felt (0x + 64 hex). "" if neither. */
export function refKey(a: unknown): string {
  const s = String(a ?? "").trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  return s.length > 42 ? snFelt(s) : "";
}
export const isEvmRef = (k: string) => /^0x[0-9a-f]{40}$/.test(k);

/** What an EVM referrer signs (personal_sign) to send its Starknet earnings to `payout`. */
export const SN_PAYOUT_TITLE = "STARKPad: Starknet referral payouts";
export const SN_PAYOUT_TITLE_LEGACY = "UniPad: Starknet referral payouts"; // signed before 2026-12-08; still accepted
export function snPayoutMessage(referrer: string, payout: string, at: number, title: string = SN_PAYOUT_TITLE): string {
  return [title, `referrer: ${String(referrer).toLowerCase()}`, `pay to (Starknet): ${snFelt(payout)}`, `at: ${Math.floor(at)}`].join("\n");
}

/** What a Starknet trader signs (SNIP-12) to be bound to `referrer` (an EVM address or a Starknet felt). */
export const SN_REFERRALS_DOMAIN = "STARKPad referrals";
export const SN_REFERRALS_DOMAIN_LEGACY = "UniPad referrals"; // signed before 2026-12-08; still accepted
export function snReferralBindTypedData(trader: string, referrer: string, domainName: string = SN_REFERRALS_DOMAIN) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      Referral: [
        { name: "trader", type: "ContractAddress" },
        { name: "referrer", type: "felt" },
        { name: "action", type: "shortstring" },
      ],
    },
    primaryType: "Referral",
    domain: { name: domainName, version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { trader: snFelt(trader), referrer: "0x" + BigInt(refKey(referrer) || "0x0").toString(16), action: "join through this referrer" },
  } as const;
}

/** The referrer's share of a fee (raw units), floored: platform keeps the rest. */
export const referralShare = (fee: bigint): bigint => (fee > 0n ? (fee * BigInt(SN_REFERRAL_PCT)) / 100n : 0n);
