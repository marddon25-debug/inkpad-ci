/** ON-CHAIN TRADE FEES OF AN PAD MOVE MARKET (Sui / Aptos), for the disclosures.
 *
 * Every trade of an UniPad Sui/Aptos token, in the curve and in its built-in locked pool, runs
 * through the pad module's own buy/sell, whatever app, script or aggregator sends it. The module
 * charges `fee_bps` = platform + creator (bps of the SUI/APT side) and pays the treasury exactly
 * fee_on(basis, platform), the creator route the rest.
 *
 * App fee (lib/appFee.ts, 0.3% by default): the packages published from the 2026-10-17 source (the
 * mainnet ones) charge it INSIDE the trade call on every trade the app builds (single buys and
 * sells, the opening buy, bundle legs, bulk buys): Sui `*_with_app_fee`, Aptos `*_app`, cap 1%, to
 * the platform treasury, taken from the input on buys and from the proceeds on sells. Older
 * packages (testnet): single trades pay none; a Sui bundle pays it on top as a transfer in the same
 * PTB (suiBundleAppFee); Aptos bundles pay none.
 *
 * Platform share of creator fees (owner-adjustable, cap 50%): the platform keeps that part of
 * every creator fee before the creator route receives the rest (Sui: per market, synced from the
 * launchpad; Aptos: live). `moveShareDisclosure` is the line the create and token pages show.
 *
 * Both packages keep `fee_bps` (the sum) and `creator_share_bps` (the creator's part of the sum,
 * rounded down) on the market and the launchpad config. Since the sum is at most 1,100 bps,
 * round(fee_bps x creator_share_bps / 10,000) recovers the creator fee exactly (the floor loses
 * less than 0.11 bps); on a market from before the split it gives the creator's de-facto rate. */

export interface MoveFeeSplit {
  /** bps of every trade to the platform treasury (can only be lowered, never raised). */
  platformBps: number;
  /** bps of every trade along the creator route. */
  creatorBps: number;
}

export function moveFeeSplit(feeBps: bigint | number | string, creatorShareBps: bigint | number | string): MoveFeeSplit {
  const fee = BigInt(feeBps), share = BigInt(creatorShareBps);
  if (fee < 0n || share < 0n || share > 10_000n) throw new Error("bad fee figures");
  const creator = (fee * share + 5_000n) / 10_000n;
  return { platformBps: Number(fee - creator), creatorBps: Number(creator) };
}

/** Exact percent text for bps: 100 -> "1", 20 -> "0.2", 125 -> "1.25", 1 -> "0.01". */
export function bpsPct(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, "");
}

/** The create/token-page disclosure. `venues` names the other DEXes of that chain. */
export function moveFeeDisclosure(s: MoveFeeSplit, venues: string): string {
  return `Every trade of this token pays ${bpsPct(s.platformBps)}% to the platform and ${bpsPct(s.creatorBps)}% to the creator, `
    + "on any app, script or aggregator that trades its UniPad market (the curve and, after graduation, its locked pool): "
    + "the pad's own contract charges it on chain. The platform fee is fixed at launch and can only ever be lowered (cap 6%). "
    + `A separate pool of this token that someone else creates on another DEX (${venues}) is outside the pad and pays no UniPad fee.`;
}

export const SUI_OTHER_DEXES = "Cetus, Turbos, Bluefin, ...";
export const APTOS_OTHER_DEXES = "Hyperion, Thala, Tapp, ...";

/** The platform's share of creator fees as the create and token pages state it. `shareBps` is the
 *  live value (null = unknown or a package without the share: then only the rule is stated). */
export function moveShareDisclosure(shareBps: bigint | number | null): string {
  if (shareBps === null) return "The platform may keep a share of creator fees (owner-adjustable, at most 50%).";
  return `The platform keeps ${bpsPct(Number(shareBps))}% of creator fees (owner-adjustable up to 50%); the creator gets the rest.`;
}

/** The app fee line: "App fee 0.3%". */
export const moveAppFeeLabel = (bps: number) => `App fee ${bpsPct(bps)}%`;

/** The platform's cut of a new launch's supply, as the create pages state it before signing. */
export function moveSupplyCutDisclosure(cutBps: bigint | number): string {
  return `At launch, ${bpsPct(Number(cutBps))}% of the token supply goes to the platform in the launch transaction (taken before the curve and the pool, which keep their shape). The curve counts it as already sold, so the platform can sell it back under the same rules as everyone. A curve sell never pays out more than the curve holds: if nearly everything is sold back, the last sellers can receive less than the curve price.`;
}
