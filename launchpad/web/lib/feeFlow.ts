// "Where fees go": how one trade's fee splits between the creator, the holders (dividends), the
// platform and referrers, as a share of the TRADE (bps). Pure, so the token page panel and
// scripts/fee-flow.test.mjs share it.
//
// The model, as the contracts pay it:
//   - the pool/token fee (`totalBps`) = the creator's tax (`creatorBps`) + the platform's fee;
//   - `holdersBpsOfTax` of the creator's tax goes to holders as dividends, the rest to the creator;
//   - a trade made in this app also pays the app fee (`appFeeBps`) to the platform, of which
//     `referralPct` goes to the trader's referrer (from the platform's share, never on top).
import { REFERRAL_FEE_SHARE_PCT } from "./bridge/fee";

export interface FeeFlowInput { totalBps: number; creatorBps: number; holdersBpsOfTax?: number | null; appFeeBps?: number; referralPct?: number }
export interface FeeFlow {
  /** Everything a trade made in this app pays, bps of the trade. */
  totalBps: number;
  creator: number;
  holders: number;
  platform: number;
  referrers: number;
  /** null = the holders' share was not read (shown as unknown, never as 0). */
  holdersKnown: boolean;
}

const clamp = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function feeFlow(i: FeeFlowInput): FeeFlow {
  const total = clamp(i.totalBps);
  const tax = Math.min(clamp(i.creatorBps), total);
  const hShare = i.holdersBpsOfTax == null ? 0 : Math.min(10_000, clamp(i.holdersBpsOfTax));
  const holders = (tax * hShare) / 10_000;
  const app = clamp(i.appFeeBps ?? 0);
  const referrers = (app * clamp(i.referralPct ?? REFERRAL_FEE_SHARE_PCT)) / 100;
  return {
    totalBps: total + app,
    creator: tax - holders,
    holders,
    platform: total - tax + app - referrers,
    referrers,
    holdersKnown: i.holdersBpsOfTax != null,
  };
}

/** "0.25%", "1%", "<0.01%" for a bps figure. */
export function bpsPct(b: number): string {
  if (!(b > 0)) return "0%";
  if (b < 1) return "<0.01%";
  return `${Number((b / 100).toFixed(2))}%`; // 10.3%, 0.25%, 1% (never rounds a 10.3% total to 10%)
}
