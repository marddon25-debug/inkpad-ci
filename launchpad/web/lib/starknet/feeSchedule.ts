// STARKPad's fee schedule on Starknet: the ONE place every STARKPad fee number is chosen. Pure, client-safe (no
// network, no server imports), so the server (quotes, plans, fee transfers) and the browser (labels, estimates, the
// signing guard's caps) read the same numbers.
//
// Two schedules, one switch. NEXT_PUBLIC_STARKPAD_FEES_V2 is OFF unless it is exactly "1" (a literal reference, so
// Next inlines the same value into server and client bundles at build time):
//   - off ("v1"): today's fees, byte for byte (scripts/starknet-fees-v2.test.mjs compares every quote, plan and call
//     against scripts/fixtures/starknet-fees-v1.snapshot.json, recorded before this switch existed);
//   - on  ("v2"): the new schedule (docs/STARKPAD_FEES_V2_PLAN.md). Turn it on only AFTER the owner transactions in
//     that plan have landed: the on-chain rows (fee-locker range, curve set_fees) describe the contracts, and the
//     contracts change only by those transactions.
//
// Consumers read constants derived from this module (lib/starknet/constants.ts SN_SWAP_FEE_BPS, ...; lib/server/
// starknet/fees.ts; lib/starknet/bridgeFee.ts; lib/starknet/v2.ts V6; lib/starknet/curvePad.ts CURVE), never the
// numbers below directly, so a file that cannot be edited today still follows the switch through its import.

export type FeeScheduleVersion = "v1" | "v2";

export interface StarkpadFeeSchedule {
  version: FeeScheduleVersion;
  /** The app swap fee on Starknet (swap box, aggregator routes, a direct launch's opening buy), bps. */
  swapBps: number;
  /** Whether the app swap fee is ALSO charged on a trade of a token that already pays STARKPad an on-chain platform
   *  fee (fee-locker launches, curve pad v2+). v1: yes (on top). v2: no (0% app fee on those tokens). */
  swapOnOnchainFeeTokens: boolean;
  /** STARKPad's bridge fee (in or out of Starknet), bps; also the ceiling STARKPAD_FEE_BPS can set. */
  bridgeBps: number;
  /** A direct launch's share of the supply to STARKPad, bps (STARKPAD_SUPPLY_BPS default; 0 = free). */
  supplyBps: number;
  /** The most STARKPAD_SUPPLY_BPS may set, bps (v2: 0, launches are free whatever the env says). */
  supplyCapBps: number;
  /** Fee-locker launches (new ones): the platform fee the app proposes, and the range it shows. The contract's own
   *  range (`platform()`, set by the owner's `set_fee_range`) is what a launch is checked against on chain. */
  onchainPlatform: { defaultBps: number; minBps: number; maxBps: number };
  /** The Ekubo pool tier a direct launch opens with unless the creator picks the other one. */
  defaultTier: "1" | "0.3";
  /** Curve pad (live v1) fees for NEW launches, as the owner's `set_fees` sets them (each launch is stamped). */
  curve: { protocolBps: number; creatorBps: number; lpCreatorShareBps: number };
  /** The bundle page (multi-wallet desk): its fee on each wallet's buy and sell, bps. */
  deskBundleBps: number;
  /** The at-launch bundle and Bulk buy on the curve: the fee on top of the legs, bps. null = the app swap fee
   *  (v1: exactly today's rule, env overrides included). */
  launchBundleBps: number | null;
  /** Referrers' share of the platform fee their referred traders pay (lib/starknet/referral.ts), %. */
  referralPct: number;
}

/** Today's fees (owner 2026-12-08 and earlier). Every value equals the constant it replaced. */
export const FEES_V1: StarkpadFeeSchedule = {
  version: "v1",
  swapBps: 100,
  swapOnOnchainFeeTokens: true,
  bridgeBps: 100,
  supplyBps: 50,
  supplyCapBps: 100,
  onchainPlatform: { defaultBps: 100, minBps: 100, maxBps: 600 },
  defaultTier: "1",
  curve: { protocolBps: 100, creatorBps: 30, lpCreatorShareBps: 8000 },
  deskBundleBps: 300,
  launchBundleBps: null,
  referralPct: 20,
};

/** The new schedule (docs/STARKPAD_FEE_COMPARISON.md "Proposed", owner 2026-12-11). */
export const FEES_V2: StarkpadFeeSchedule = {
  version: "v2",
  swapBps: 30,
  swapOnOnchainFeeTokens: false,
  bridgeBps: 30,
  supplyBps: 0,
  supplyCapBps: 0,
  // the owner's set_fee_range(20, 600): 0.2% is both the default and the floor, so every new launch pays at least it
  onchainPlatform: { defaultBps: 20, minBps: 20, maxBps: 600 },
  defaultTier: "0.3",
  // the owner's set_fees(40, 30, 8000) on the live curve pad: 0.4% platform + 0.3% creator, LP split unchanged
  curve: { protocolBps: 40, creatorBps: 30, lpCreatorShareBps: 8000 },
  deskBundleBps: 50,
  launchBundleBps: 50,
  referralPct: 20,
};

/** The switch: exactly "1" turns the new schedule on. */
export const STARKPAD_FEES_V2_ON: boolean = process.env.NEXT_PUBLIC_STARKPAD_FEES_V2 === "1";

/** The schedule this build runs. */
export const STARKPAD_FEES: StarkpadFeeSchedule = STARKPAD_FEES_V2_ON ? FEES_V2 : FEES_V1;

/** "0.3%", "1%", "0.25%": the label every fee line uses (same rounding as lib/appFee.ts bpsLabel). */
export function feePct(bps: number): string {
  const b = Math.max(0, Math.round(bps));
  return `${(b / 100).toFixed(b % 100 === 0 ? 0 : b % 10 === 0 ? 1 : 2)}%`;
}

export interface PublicFeeRow { key: string; item: string; fee: string; note: string }

/**
 * The public fee table, from a schedule: what the "Fees" block on the docs page shows. Only rows whose numbers this
 * schedule (and the contracts, once the owner commands in docs/STARKPAD_FEES_V2_PLAN.md landed) actually charge.
 */
export function publicFeeRows(s: StarkpadFeeSchedule = STARKPAD_FEES): PublicFeeRow[] {
  const curveTotal = s.curve.protocolBps + s.curve.creatorBps;
  const tierOther = s.defaultTier === "1" ? "0.3" : "1";
  const swapNote = s.swapOnOnchainFeeTokens
    ? "On swaps through STARKPad, on top of any on-chain fee. None on bonding-curve trades."
    : "On swaps through STARKPad. 0% on tokens that already pay STARKPad an on-chain fee, and on bonding-curve trades.";
  const bundle = s.launchBundleBps ?? s.swapBps;
  return [
    { key: "launch", item: "Launch a token", fee: s.supplyBps > 0 ? `${feePct(s.supplyBps)} of supply` : "Free", note: "Bonding curve or direct pool. Only the network fee." },
    { key: "curve", item: "Bonding-curve trade", fee: feePct(curveTotal), note: `${feePct(s.curve.protocolBps)} platform + ${feePct(s.curve.creatorBps)} to the creator. Fixed on each launch when it is created.` },
    { key: "graduation", item: "Graduation to Ekubo", fee: "Free", note: "All raised STRK and the pool tokens go into a pool that is locked forever." },
    { key: "direct-platform", item: "Direct pool launch, platform fee", fee: feePct(s.onchainPlatform.defaultBps), note: `Inside the pool fee, on every trade on any app. Fixed per launch; can only be lowered, never raised.` },
    { key: "direct-tier", item: "Direct pool launch, pool fee tier", fee: `${feePct(s.defaultTier === "1" ? 100 : 30)} (default) or ${feePct(tierOther === "1" ? 100 : 30)}`, note: "Goes to the creator and holders (Ekubo keeps its own share), not to STARKPad." },
    { key: "swap", item: "Swap", fee: feePct(s.swapBps), note: swapNote },
    { key: "bridge", item: "Bridge in or out of Starknet", fee: feePct(s.bridgeBps), note: "The bridge's own fee and network gas are shown separately before you sign." },
    { key: "desk", item: "Bundle page (multi-wallet buy and sell)", fee: feePct(s.deskBundleBps), note: s.swapOnOnchainFeeTokens ? "Per wallet buy or sell, plus the swap fee when the token trades in a pool." : "Per wallet buy or sell, plus the swap fee above when the token trades in a pool and pays no on-chain fee." },
    { key: "launch-bundle", item: "At-launch bundle and Bulk buy", fee: feePct(bundle), note: "On top of the buys." },
    { key: "bulk-send", item: "Bulk send", fee: "Free", note: "Plain token transfers." },
    { key: "dev-tools", item: "Creator tools", fee: "Free", note: "Claim fees, set the fee receiver and the other creator actions." },
    { key: "referral", item: "Referral reward", fee: `${s.referralPct}% of the platform fee`, note: "Paid to the referrer out of STARKPad's fee. The trader pays nothing extra." },
  ];
}
