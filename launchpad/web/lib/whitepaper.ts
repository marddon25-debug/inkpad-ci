import "server-only";
// THE WHITEPAPER'S NUMBERS. Every fee the app, the pads and the bridges charge, in one place, each
// one read from the constant or the contract that actually sets it, never typed in by hand:
//
//   kind "web"       a constant this app imports (lib/appFee.ts, lib/starknet/*, lib/cctp.ts ...).
//                    The value below IS that import, so the page can never drift from the code.
//   kind "contract"  a constant in a contract's source (Solidity, Cairo, Move, Rust). The app does
//                    not import those, so `raw` carries the number and scripts/whitepaper.test.mjs
//                    reads the contract file and fails if the two ever disagree.
//
// Rates that live only on chain (an EVM pad's own trade fee, its creation fee) are not here at all:
// the page reads them live (/api/fee-model) and says so, rather than printing a stale guess.
// Rendered by app/(site)/whitepaper and app/(site)/starknet/whitepaper.
import { APP_FEE_MAX_BPS, APP_SWAP_FEE_BPS, appFeeBpsFromEnv, bpsLabel } from "./appFee";
import { SKIP_APP_FEE_ONCHAIN } from "./onchainFeeFlag";
import { BUNDLE_FEE_BPS, CHAINS, SWAP_FEE_BPS, hasDlmm, isDeployed } from "./chains";
import { BUNDLE_FEE_BPS_PER_TRANCHE, BUNDLE_FEE_MAX_BPS, BUNDLE_WALLETS_PER_TRANCHE } from "./arcWalletBundle";
import { getArcBundleFeeBps } from "./arcBundle";
import { FEE_DENOMINATOR, MIN_BASE_FEE } from "./client/dlmmCurve";
import { DEFAULT_BRIDGE_FEE_BPS, MAX_BRIDGE_FEE_BPS, bridgeFeeConfig } from "./cctp";
import { bridgeReferralBps, lifiFeeShare } from "./bridge/fee";
import { KYC_FEE_USD_DEFAULT, KYC_TOLERANCE_BPS, kycFeeUsd } from "./kycApply";
import { ARC_ALLOC_DEFAULT_CAP_BPS, ARC_ALLOC_HARD_CAP_BPS, ARC_ALLOC_MAX } from "./arcAllocations";
import {
  DEFAULT_ONCHAIN_PLATFORM_FEE_BPS, MAX_DEV_BUY_PCT, MAX_ONCHAIN_PLATFORM_FEE_BPS, MAX_TAX_BURN_BPS, MEME_TAX_CAP_BPS,
  MIN_START_MCAP_USD, UTILITY_TAX_CAP_BPS, LAUNCH_TIERS,
} from "./starknet/constants";
import { CURVE, CURVE_V4, MAX_BUNDLE_WALLETS, MAX_LAUNCH_FEE_BPS, MAX_OPENING_PCT, MAX_WINDOW_SECS, MIN_MAX_BUY_BPS } from "./starknet/curvePad";
import { HOLDER_SHARES, PROTECTION, V2, V6 } from "./starknet/v2";
import { STARKPAD_FEE_BPS, feeConfig, supplyShareBps, swapFeeBps } from "./server/starknet/fees";
import { STARKPAD_FEES, STARKPAD_FEES_V2_ON } from "./starknet/feeSchedule";
import { REFERRAL_FEE_SHARE_PCT, tradeReferralBps } from "./bridge/fee";
import {
  MAX_ANTI_SNIPE_BPS as NEAR_MAX_ANTI_SNIPE_BPS, MAX_ANTI_SNIPE_DURATION_MS as NEAR_MAX_ANTI_SNIPE_MS,
  MAX_CREATOR_FEE_BPS as NEAR_MAX_CREATOR_FEE_BPS, MAX_PLATFORM_FEE_BPS as NEAR_MAX_PLATFORM_FEE_BPS,
} from "./near/padNear";
import { MAX_PLATFORM_FEE_BPS as TRON_MAX_PLATFORM_FEE_BPS } from "./tron/pad";
import { MAX_LAUNCH_TAX as TRON_MAX_LAUNCH_TAX, MEME_TAX_CAP as TRON_MEME_TAX_CAP, UTILITY_TAX_CAP as TRON_UTILITY_TAX_CAP } from "./tron/curve";

export type SourceKind = "web" | "contract";
export interface Source {
  kind: SourceKind;
  /** Path from the repository's launchpad/ folder (web/lib/appFee.ts, contracts/src/Launchpad.sol). */
  file: string;
  /** The constant's name as written in that file. */
  name: string;
  /** contract sources: the number(s) the file must contain (checked by scripts/whitepaper.test.mjs). */
  raw?: number | number[];
  /** contract sources: a regex (one capture group per `raw` number) when `name = <number>` won't match. */
  pattern?: string;
}
export interface FeeRow {
  key: string;
  item: string;
  value: string;
  /** The rate in bps where the row is a rate (lets the test compare it to the constant). */
  bps?: number;
  who: string;
  source: Source;
}
export type TableStatus = "live" | "testnet" | "soon";
export interface FeeTable { id: string; title: string; status?: TableStatus; note?: string; rows: FeeRow[] }

const web = (file: string, name: string): Source => ({ kind: "web", file: `web/${file}`, name });
const LIVE_PAD = "contracts/ops/live-constants/Launchpad.live.sol";
const contract = (file: string, name: string, raw: number | number[], pattern?: string): Source => ({ kind: "contract", file, name, raw, ...(pattern ? { pattern } : {}) });
const pct = (bps: number) => bpsLabel(bps);
const hours = (secs: number) => (secs % 3600 === 0 ? `${secs / 3600} hour${secs === 3600 ? "" : "s"}` : `${Math.round(secs / 60)} minutes`);

// Contract figures (checked against their files by the test). Grouped so the page and the test
// read the same object.
export const CONTRACT = {
  // The LIVE pad's figures (v3/v3.1), from a verbatim snapshot: src/Launchpad.sol is mid-change for pad v3.2 (1% of
  // supply: GRAD_LP_SUPPLY etc.). Point LIVE_PAD back at contracts/src/Launchpad.sol when v3.2 is live.
  evmMemeTax: contract(LIVE_PAD, "MEME_TAX_CAP", 200),
  evmUtilityTax: contract(LIVE_PAD, "UTILITY_TAX_CAP", 600),
  evmLaunchTax: contract(LIVE_PAD, "MAX_LAUNCH_TAX", 3000),
  evmLaunchTaxDays: contract(LIVE_PAD, "MAX_LAUNCH_TAX_DURATION", 7, "MAX_LAUNCH_TAX_DURATION\\s*=\\s*(\\d+)\\s*days"),
  evmTaxStep: contract("contracts/src/LaunchToken.sol", "TAX_STEP", 500),
  evmPremiumToPlatform: contract("contracts/src/LaunchToken.sol", "ANTI_SNIPE_PLATFORM_BPS", 10000),
  evmTokenFeeMax: contract("contracts/src/LaunchToken.sol", "MAX_PLATFORM_FEE_BPS", 600),
  evmMinLockDays: contract("contracts/src/TimelockLocker.sol", "MIN_LOCK", 90, "MIN_LOCK\\s*=\\s*(\\d+)\\s*days"),
  // The LIVE bundlers' cap (5%), from a verbatim snapshot of the deployed source: src/ now holds pad v3.2's 1% cap,
  // which is not deployed yet. Point back at contracts/src/LaunchBundler.sol (100) when v3.2 is live.
  evmBundlerMax: contract("contracts/ops/live-constants/LaunchBundler.live.sol", "MAX_FEE_BPS", 500),
  // Owner-settable caps (2026-10-17): the platform's share of creator rewards (next pad version),
  // the any-token router fee (next router version) and the one-transaction app fee router.
  evmPlatformShareMax: contract("contracts/src/TimelockLocker.sol", "MAX_PLATFORM_SHARE_BPS", 5000, "MAX_PLATFORM_SHARE_BPS\\s*=\\s*(\\d+)"),
  evmRouterFeeMax: contract("contracts/src/ArcSwapRouter.sol", "MAX_FEE_BPS", 100, "MAX_FEE_BPS\\s*=\\s*(\\d+)"),
  evmAppFeeRouterMax: contract("contracts/src/PadFeeRouter.sol", "MAX_APP_FEE_BPS", 100, "MAX_APP_FEE_BPS\\s*=\\s*(\\d+)"),
  evmCreatorLp: contract("contracts/script/DeployMainnet.s.sol", "CREATOR_LP_FEE_BPS", 5000, "\"CREATOR_LP_FEE_BPS\",\\s*uint256\\((\\d+)\\)"),
  evmCreationFee: contract("contracts/script/DeployMainnet.s.sol", "CREATION_FEE", 0, "\"CREATION_FEE\",\\s*uint256\\((\\d+)\\)"),
  // (no number: the line itself is the fact; the test checks it is still there)
  evmGradAllToLp: contract(LIVE_PAD, "_graduate", [], "baseForLp = L\\.realBase;\\s*//\\s*all collected base backs the LP"),
  evmCurveSupply: contract(LIVE_PAD, "CURVE_SUPPLY", 800_000_000, "CURVE_SUPPLY\\s*=\\s*([0-9_]+)\\s*ether"),
  evmGradLpSupply: contract(LIVE_PAD, "GRAD_LP_SUPPLY", 200_000_000, "GRAD_LP_SUPPLY\\s*=\\s*([0-9_]+)\\s*ether"),
  arcV4FeeMax: contract("contracts/src/arc/ArcV4Launcher.sol", "MAX_PLATFORM_FEE_BPS", 600),
  arcV4FeeDefault: contract("contracts/src/arc/ArcV4Launcher.sol", "DEFAULT_PLATFORM_FEE_BPS", 100),
  arcV4TaxMax: contract("contracts/src/arc/ArcV4Launcher.sol", "MAX_TAX_BPS", 200),
  daoSplit: contract("contracts/script/DeployDaoPad.s.sol", "FeeRouter.Split", [3000, 2000, 1000, 500, 2000, 1500], "FeeRouter\\.Split\\((\\d+),\\s*(\\d+),\\s*(\\d+),\\s*(\\d+),\\s*(\\d+),\\s*(\\d+)\\)"),
  snCurveProtocolMax: contract("web/cairo/starkpad_curve/src/curve_pad.cairo", "MAX_PROTOCOL_FEE_BPS", 200),
  snCurveCreatorMax: contract("web/cairo/starkpad_curve/src/curve_pad.cairo", "MAX_CREATOR_FEE_BPS", 100),
  snLockerPlatformMax: contract("web/cairo/starkpad/src/locker.cairo", "MAX_PLATFORM_BPS", 3000),
  snFeeLockerMax: contract("web/cairo/starkpad/src/fee_locker.cairo", "MAX_PLATFORM_FEE_BPS", 600),
  suiPlatformMax: contract("contracts/sui/pad_launch/sources/launchpad.move", "MAX_PLATFORM_FEE_BPS", 600),
  suiCreatorMax: contract("contracts/sui/pad_launch/sources/launchpad.move", "MAX_CREATOR_FEE_BPS", 500),
  suiCreateFeeMax: contract("contracts/sui/pad_launch/sources/launchpad.move", "MAX_CREATE_FEE", 10_000_000_000),
  aptosV2FeeMax: contract("contracts/aptos/pad_launch/sources/launchpad.move", "MAX_FEE_BPS", 500),
  nearGradFeeMax: contract("contracts/near/pad_launch/common/src/lib.rs", "MAX_GRADUATION_FEE_BPS", 300),
  stellarPlatformMax: contract("contracts/stellar/pad_launch/pad/src/lib.rs", "MAX_PLATFORM_FEE_BPS", 600),
  stellarCreatorMax: contract("contracts/stellar/pad_launch/pad/src/lib.rs", "MAX_CREATOR_FEE_BPS", 100),
  stellarCreateFeeMax: contract("contracts/stellar/pad_launch/pad/src/lib.rs", "MAX_CREATE_FEE", 100, "MAX_CREATE_FEE:\\s*i128\\s*=\\s*(\\d+)\\s*\\*\\s*ONE"),
  stellarGradFeeMax: contract("contracts/stellar/pad_launch/pad/src/lib.rs", "MAX_GRADUATION_FEE", 2000, "MAX_GRADUATION_FEE:\\s*i128\\s*=\\s*([0-9_]+)\\s*\\*\\s*ONE"),
  // HoodPool bin-pool launches: the launch defaults the app sends (lib/client/dlmmLaunch.ts).
  dlmmCliff: contract("web/lib/client/dlmmLaunch.ts", "cliffFeeNumerator", 30_000_000, "cliffFeeNumerator \\?\\? ([0-9_]+)n"),
  dlmmPeriods: contract("web/lib/client/dlmmLaunch.ts", "feePeriods", 10, "feePeriods \\?\\? (\\d+)"),
  dlmmPeriodSecs: contract("web/lib/client/dlmmLaunch.ts", "feePeriodSeconds", 60, "feePeriodSeconds \\?\\? (\\d+)"),
  dlmmCreatorShare: contract("web/lib/client/dlmmLaunch.ts", "creatorTradingFeeBps", 5000, "creatorTradingFeeBps \\?\\? (\\d+)"),
  dlmmMigration: contract("web/lib/client/dlmmLaunch.ts", "migrationFeePercent", 0, "migrationFeePercent: (\\d+)"),
  solanaFeeMax: contract("contracts/solana/pad_launch/src/constants.rs", "MAX_FEE_BPS", 500),
} as const;
const n = (s: Source) => (Array.isArray(s.raw) ? s.raw[0] : s.raw) as number;

/** The fee settings this deployment runs with (env), resolved the way the trading code resolves them. */
export function liveSettings() {
  const sn = feeConfig();
  const bridge = bridgeFeeConfig({ bps: process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS, recipient: process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT });
  return {
    /** STARKPad's bridge rate (0 when no fee wallet is set). */
    starkpadBps: sn.bps,
    /** The platform's share of a direct Starknet launch's supply (STARKPAD_SUPPLY_BPS; 0 when no fee wallet). */
    starkpadSupplyBps: supplyShareBps(),
    /** STARKPad's swap rate: the app fee, never above the operator's setting. */
    starkpadSwapBps: swapFeeBps(sn.bps),
    /** The CCTP bridge rate (0 when no fee wallet is set). */
    bridgeBps: bridge.recipient ? bridge.bps : 0,
    /** Whether LI.FI routes carry the bridge fee (only with a registered fee integrator). */
    lifiFeeOn: lifiFeeShare() > 0 && !!bridge.recipient,
    kycUsd: kycFeeUsd(process.env.KYC_FEE_USD),
  };
}

/** Where the app fee applies, per lib/onchainFeeFlag.ts (default: on every swap and bundle, on top). */
export const APP_FEE_ON_TOP = !SKIP_APP_FEE_ONCHAIN;
const APP_FEE_WHO = APP_FEE_ON_TOP
  ? "You, on every swap, bundle and bulk trade this app builds, to the platform. Charged on top of any on-chain token fee, as its own quote line. Only a trade on a launch's own bonding curve is exempt."
  : "You, on trades this app builds, to the platform, as its own quote line. Not charged where the token's own contract already charges the platform fee, or on a launch's own bonding curve.";

const offLabel = (bps: number, on: string) => (bps > 0 ? on : "Off on this site");

/** Fees every chain shares: the app fee, bundles, the swap routers, referrals, KYC. */
export function sharedFees(): FeeTable {
  const s = liveSettings();
  return {
    id: "app-fee",
    title: "App fees (every chain)",
    rows: [
      { key: "app-fee", item: "App fee on swaps, bundles and bulk trades", value: pct(appFeeBpsFromEnv()), bps: appFeeBpsFromEnv(), who: `${APP_FEE_WHO} Set by the platform owner and can change, up to ${pct(APP_FEE_MAX_BPS)}. This is the rate in force now.`, source: web("lib/appFee.ts", "APP_FEE_BPS (env), default APP_FEE_DEFAULT_BPS") },
      { key: "app-fee-max", item: "App fee ceiling", value: pct(APP_FEE_MAX_BPS), bps: APP_FEE_MAX_BPS, who: "The most the platform owner can set. Coming with the next pad version: the app fee is paid inside the trade itself, one transaction, under the same cap in the contract.", source: CONTRACT.evmAppFeeRouterMax },
      { key: "bundle-fee", item: "Bundle fee (EVM launch bundles)", value: pct(BUNDLE_FEE_BPS), bps: BUNDLE_FEE_BPS, who: "The bundle's payer, on top of what the wallets spend.", source: web("lib/chains.ts", "BUNDLE_FEE_BPS") },
      { key: "bundler-cap", item: "Bundle fee ceiling (LaunchBundler)", value: pct(n(CONTRACT.evmBundlerMax)), bps: n(CONTRACT.evmBundlerMax), who: "The most the bundler contract can ever take.", source: CONTRACT.evmBundlerMax },
      { key: "arc-wallet-bundle", item: "Arc wallet bundle fee (bundle dashboard buys and sells)", value: `${pct(BUNDLE_FEE_BPS_PER_TRANCHE)} per ${BUNDLE_WALLETS_PER_TRANCHE} wallets`, bps: BUNDLE_FEE_BPS_PER_TRANCHE, who: `You, on every bundle buy and sell, to the platform: ${pct(BUNDLE_FEE_BPS_PER_TRANCHE)} for 1-${BUNDLE_WALLETS_PER_TRANCHE} wallets, ${pct(2 * BUNDLE_FEE_BPS_PER_TRANCHE)} for ${BUNDLE_WALLETS_PER_TRANCHE + 1}-${2 * BUNDLE_WALLETS_PER_TRANCHE}, and so on, never above ${pct(BUNDLE_FEE_MAX_BPS)}. On top of the on-chain fees each trade pays.`, source: web("lib/arcWalletBundle.ts", "BUNDLE_FEE_BPS_PER_TRANCHE") },
      { key: "arc-launch-bundle", item: "Arc launch-bundle fee", value: pct(getArcBundleFeeBps()), bps: getArcBundleFeeBps(), who: "The launch's creator, on the bundle's USDC, less what the opening buy already paid inside the launch transaction. Set by the platform owner; this is the rate in force now.", source: web("lib/platformFees.ts", "BUNDLE_FEE_DEFAULT_BPS") },
      { key: "swap-router", item: "Any-token swap router (Arc, Base, BNB Chain, Monad)", value: pct(SWAP_FEE_BPS), bps: SWAP_FEE_BPS, who: `You, taken from the input by the router contract. The app adds nothing on top. The swap page reads the router's fee before you sign. Coming with the next router version: set by the platform owner and can change, up to ${pct(n(CONTRACT.evmRouterFeeMax))}.`, source: web("lib/chains.ts", "SWAP_FEE_BPS") },
      { key: "referral", item: `Trade referral reward (${REFERRAL_FEE_SHARE_PCT} percent of the app fee)`, value: pct(tradeReferralBps(appFeeBpsFromEnv())), bps: tradeReferralBps(appFeeBpsFromEnv()), who: "Paid to your referrer out of the platform's fee: a fifth of the app fee you pay. You pay nothing extra.", source: web("lib/bridge/fee.ts", "tradeReferralBps") },
      { key: "kyc", item: "KYC application", value: `$${s.kycUsd.toLocaleString("en-US")}`, who: `The token's creator, in USDC or the chain's coin (within ${pct(KYC_TOLERANCE_BPS)} of the price). Buys a review, never a badge.`, source: web("lib/kycApply.ts", "KYC_FEE_USD_DEFAULT") },
    ],
  };
}

/** The bridges. */
export function bridgeFees(scope: Scope): FeeTable {
  const s = liveSettings();
  const rows: FeeRow[] = [];
  if (scope !== "starkpad") {
    rows.push(
      { key: "bridge-cctp", item: "USDC bridge to and from Arc (Circle CCTP)", value: offLabel(s.bridgeBps, pct(s.bridgeBps)), bps: s.bridgeBps, who: `You, on the source chain, before the transfer. The operator sets it; this app never quotes above ${pct(MAX_BRIDGE_FEE_BPS)} (default ${pct(DEFAULT_BRIDGE_FEE_BPS)}).`, source: web("lib/cctp.ts", "DEFAULT_BRIDGE_FEE_BPS") },
      { key: "bridge-referral", item: "Bridge referral reward", value: pct(bridgeReferralBps(s.bridgeBps)), bps: bridgeReferralBps(s.bridgeBps), who: "Paid to your referrer out of the bridge fee above (a fifth of it). You pay nothing extra.", source: web("lib/bridge/fee.ts", "bridgeReferralBps") },
      { key: "bridge-relay", item: "Any-asset bridge via Relay (Solana, native coins, the curated tokens)", value: offLabel(s.bridgeBps, pct(s.bridgeBps)), bps: s.bridgeBps, who: "Taken inside the route as Relay's app fee; \"You receive\" is already net of it.", source: web("lib/bridge/fee.ts", "relayAppFees") },
      { key: "bridge-assets", item: "Any-asset bridge via LI.FI, and bulk send", value: s.lifiFeeOn ? pct(s.bridgeBps) : "0%", bps: s.lifiFeeOn ? s.bridgeBps : 0, who: s.lifiFeeOn ? "Taken inside the route as LI.FI's integrator fee; \"You receive\" is already net of it." : "No platform fee until the LI.FI fee integrator is registered. The route's own bridge and gas fees are shown before you sign.", source: web("lib/bridge/fee.ts", "lifiFeeShare") },
    );
  }
  if (scope !== "pad") {
    rows.push({ key: "bridge-starkpad", item: "STARKPad bridge, in or out of Starknet", value: offLabel(s.starkpadBps, pct(s.starkpadBps)), bps: s.starkpadBps, who: "You: on the source chain, or on Starknet in the deposit transaction.", source: web("lib/server/starknet/fees.ts", "STARKPAD_FEE_BPS") });
  }
  return { id: "bridge", title: "Bridges", note: "Circle's own fast-transfer and forwarding fees, and other bridges' fees, are passed through as quoted by them.", rows };
}

/** EVM pads: what is fixed in the contracts. The pads' own rates are read live on the page. */
export function evmFees(): FeeTable {
  return {
    id: "fees-evm",
    title: "EVM launchpads",
    note: "Each pad's trade fee and creation fee are read from its contract, in the table below this one.",
    rows: [
      { key: "evm-creation-default", item: "Creation fee (deploy default)", value: n(CONTRACT.evmCreationFee) === 0 ? "Free" : String(n(CONTRACT.evmCreationFee)), bps: 0, who: "Fixed in each pad at deploy; the live value is below.", source: CONTRACT.evmCreationFee },
      { key: "evm-meme-tax", item: "Creator tax, meme token", value: `0 to ${pct(n(CONTRACT.evmMemeTax))}`, bps: n(CONTRACT.evmMemeTax), who: "Buyers and sellers, to the creator (and holders or a marketing wallet, as the creator splits it).", source: CONTRACT.evmMemeTax },
      { key: "evm-utility-tax", item: "Creator tax, utility token", value: `0 to ${pct(n(CONTRACT.evmUtilityTax))}`, bps: n(CONTRACT.evmUtilityTax), who: "Same as above.", source: CONTRACT.evmUtilityTax },
      { key: "evm-anti-snipe", item: "Anti-snipe launch tax", value: `up to ${pct(n(CONTRACT.evmLaunchTax))}`, bps: n(CONTRACT.evmLaunchTax), who: `Early buyers. Steps down ${pct(n(CONTRACT.evmTaxStep))} at a time to the normal tax, within at most ${n(CONTRACT.evmLaunchTaxDays)} days.`, source: CONTRACT.evmLaunchTax },
      { key: "evm-premium", item: "Anti-snipe premium share", value: pct(n(CONTRACT.evmPremiumToPlatform)), bps: n(CONTRACT.evmPremiumToPlatform), who: "Of the part above the normal tax, to the platform.", source: CONTRACT.evmPremiumToPlatform },
      { key: "evm-platform-share", item: "Platform share of creator rewards", value: `Up to ${pct(n(CONTRACT.evmPlatformShareMax))}`, bps: n(CONTRACT.evmPlatformShareMax), who: "Creator rewards go to the creator, minus this share. Set by the platform owner and can change. Coming with the next pad version.", source: CONTRACT.evmPlatformShareMax },
      { key: "evm-lp-split", item: "Locked LP trading fees, creator share", value: pct(n(CONTRACT.evmCreatorLp)), bps: n(CONTRACT.evmCreatorLp), who: "To the creator; the rest to the platform. Fixed in the locker.", source: CONTRACT.evmCreatorLp },
      { key: "evm-graduation", item: "Graduation fee", value: "None", bps: 0, who: "Everything the curve raised goes into the pool.", source: CONTRACT.evmGradAllToLp },
    ],
  };
}

/** HoodPool bin-pool (DLMM) launches, on the chains that have one deployed. */
export function dlmmFees(): FeeTable | null {
  const chains = CHAINS.filter((c) => c.kind !== "move" && isDeployed(c) && hasDlmm(c)).map((c) => c.label);
  if (!chains.length) return null;
  const toBps = (numerator: bigint | number) => Number((BigInt(numerator) * 10_000n) / FEE_DENOMINATOR);
  const mins = n(CONTRACT.dlmmPeriods) * n(CONTRACT.dlmmPeriodSecs) / 60;
  return {
    id: "dlmm",
    title: `Bin pool launches (${chains.join(", ")})`,
    note: "A curve from your opening value to the multiple you pick, then a bin pool whose fee rises with volatility.",
    rows: [
      { key: "dlmm-open", item: "Launch fee on buys", value: `${pct(toBps(n(CONTRACT.dlmmCliff)))} falling to ${pct(toBps(MIN_BASE_FEE))}`, bps: toBps(n(CONTRACT.dlmmCliff)), who: `Buyers, over the first ${mins} minutes. The pool never charges less than ${pct(toBps(MIN_BASE_FEE))}.`, source: CONTRACT.dlmmCliff },
      { key: "dlmm-creator", item: "Trading fees, creator share", value: pct(n(CONTRACT.dlmmCreatorShare)), bps: n(CONTRACT.dlmmCreatorShare), who: "To the creator; the rest to the platform.", source: CONTRACT.dlmmCreatorShare },
      { key: "dlmm-migration", item: "Migration fee", value: n(CONTRACT.dlmmMigration) === 0 ? "None" : `${n(CONTRACT.dlmmMigration)}%`, bps: 0, who: "Moving the curve into the bin pool.", source: CONTRACT.dlmmMigration },
    ],
  };
}

/** The 0 to 6% on-chain platform fee, chain by chain. */
export function onchainFees(scope: Scope, arcV4Live: boolean): FeeTable {
  const rows: FeeRow[] = [];
  if (scope !== "starkpad") {
    rows.push(
      { key: "onchain-arc-v4", item: `Arc launcher${arcV4Live ? "" : " (coming soon)"}`, value: `0 to ${pct(n(CONTRACT.arcV4FeeMax))}`, bps: n(CONTRACT.arcV4FeeMax), who: `Every trade, on any app. Default ${pct(n(CONTRACT.arcV4FeeDefault))}; fixed per launch, can only be lowered.`, source: CONTRACT.arcV4FeeMax },
      { key: "onchain-evm-next", item: "EVM pads, next version (coming soon)", value: `0 to ${pct(n(CONTRACT.evmTokenFeeMax))}`, bps: n(CONTRACT.evmTokenFeeMax), who: "Every trade, on any app. Fixed per launch, can only be lowered.", source: CONTRACT.evmTokenFeeMax },
      { key: "onchain-sui", item: "Sui (testnet)", value: `up to ${pct(n(CONTRACT.suiPlatformMax))}`, bps: n(CONTRACT.suiPlatformMax), who: `Every trade through the pad. Creator part up to ${pct(n(CONTRACT.suiCreatorMax))} on top. Can only be lowered.`, source: CONTRACT.suiPlatformMax },
      { key: "onchain-aptos", item: "Aptos (testnet)", value: `up to ${pct(n(CONTRACT.aptosV2FeeMax))}`, bps: n(CONTRACT.aptosV2FeeMax), who: "Platform and creator together, every trade through the pad.", source: CONTRACT.aptosV2FeeMax },
      { key: "onchain-near", item: "NEAR (testnet)", value: `0 to ${pct(NEAR_MAX_PLATFORM_FEE_BPS)}`, bps: NEAR_MAX_PLATFORM_FEE_BPS, who: `Every trade. Creator fee up to ${pct(NEAR_MAX_CREATOR_FEE_BPS)} on top. Can only be lowered.`, source: web("lib/near/padNear.ts", "MAX_PLATFORM_FEE_BPS") },
      { key: "onchain-stellar", item: "Stellar (testnet)", value: `0 to ${pct(n(CONTRACT.stellarPlatformMax))}`, bps: n(CONTRACT.stellarPlatformMax), who: `Every trade, on any app. Creator fee up to ${pct(n(CONTRACT.stellarCreatorMax))} while on the curve. Can only be lowered.`, source: CONTRACT.stellarPlatformMax },
      { key: "onchain-tron", item: "Tron (coming soon)", value: `0 to ${pct(TRON_MAX_PLATFORM_FEE_BPS)}`, bps: TRON_MAX_PLATFORM_FEE_BPS, who: "Every trade, on any app. Can only be lowered.", source: web("lib/tron/pad.ts", "MAX_PLATFORM_FEE_BPS") },
    );
  }
  if (scope !== "pad") {
    rows.push({
      key: "onchain-starknet", item: "Starknet, fee-locker launches", value: V6 ? `${pct(V6.minBps)} to ${pct(V6.maxBps)}` : `0 to ${pct(MAX_ONCHAIN_PLATFORM_FEE_BPS)}`, bps: V6?.maxBps ?? MAX_ONCHAIN_PLATFORM_FEE_BPS,
      who: `Every trade, on any app, inside the pool fee. Default ${pct(V6?.defaultBps ?? DEFAULT_ONCHAIN_PLATFORM_FEE_BPS)}; contract ceiling ${pct(n(CONTRACT.snFeeLockerMax))}. Can only be lowered.`, source: web("lib/starknet/v2.json", "feeLockerMinBps / feeLockerMaxBps"),
    });
  }
  return { id: "onchain-fee", title: "On-chain platform fee on our own tokens", note: "Set per launch, inside the contract's range. The owner can lower it for a launch, never raise it.", rows };
}

/** STARKPad. */
export function starknetFees(): FeeTable {
  const s = liveSettings();
  return {
    id: "starknet",
    title: "Starknet (STARKPad)",
    status: "live",
    rows: [
      STARKPAD_FEES_V2_ON
        ? { key: "sn-app-fee", item: "App fee on swaps and the opening buy", value: offLabel(s.starkpadSwapBps, pct(s.starkpadSwapBps)), bps: s.starkpadSwapBps, who: `You. ${pct(0)} on tokens that already pay STARKPad an on-chain platform fee. Not on curve trades or your own curve dev buy.`, source: web("lib/starknet/feeSchedule.ts", "swapBps") }
        : { key: "sn-app-fee", item: "App fee on swaps, bundles and the opening buy", value: offLabel(s.starkpadSwapBps, pct(s.starkpadSwapBps)), bps: s.starkpadSwapBps, who: "You, on top of any on-chain fee. Not on curve trades or your own curve dev buy.", source: web("lib/server/starknet/fees.ts", "swapFeeBps") },
      STARKPAD_FEES_V2_ON && s.starkpadSupplyBps === 0
        ? { key: "sn-supply-fee", item: "Direct pool launch", value: "Free", bps: 0, who: "No share of the supply and no launch fee. Only the network fee.", source: web("lib/starknet/feeSchedule.ts", "supplyBps") }
        : { key: "sn-supply-fee", item: "Direct pool launch", value: offLabel(s.starkpadSupplyBps, `${pct(s.starkpadSupplyBps)} of supply`), bps: s.starkpadSupplyBps, who: "Goes to the platform at launch: a transfer this app adds to the launch, checked before listing, not a contract rule. Curve launches: coming with the next pad version.", source: web("lib/server/starknet/fees.ts", "STARKPAD_SUPPLY_BPS") },
      { key: "sn-curve-protocol", item: "Bonding curve, platform fee", value: pct(CURVE.protocolFeeBps), bps: CURVE.protocolFeeBps, who: `Every buy and sell on the curve. Contract ceiling ${pct(n(CONTRACT.snCurveProtocolMax))}.`, source: web("lib/starknet/curvePad.json", "protocolFeeBps") },
      { key: "sn-curve-creator", item: "Bonding curve, creator fee", value: pct(CURVE.creatorFeeBps), bps: CURVE.creatorFeeBps, who: `Every buy and sell on the curve, to the creator. Contract ceiling ${pct(n(CONTRACT.snCurveCreatorMax))}.`, source: web("lib/starknet/curvePad.json", "creatorFeeBps") },
      { key: "sn-anti-snipe", item: "Curve anti-snipe premium", value: `up to ${pct(MAX_LAUNCH_FEE_BPS)}`, bps: MAX_LAUNCH_FEE_BPS, who: CURVE_V4 ? `Early buyers, to the platform. Falls to 0 over at most ${hours(CURVE_V4.maxLaunchFeeWindow)} on launches made now (${hours(MAX_WINDOW_SECS)} on older ones); none for a launch's premium-free wallets buying in their own transaction.` : `Early buyers, to the platform. Falls to 0 over at most ${hours(MAX_WINDOW_SECS)}.`, source: web("lib/starknet/curvePad.ts", "MAX_LAUNCH_FEE_BPS") },
      { key: "sn-graduation", item: "Curve graduation fee", value: "None", bps: 0, who: "Every STRK raised goes into the pool (rounding dust aside).", source: web("lib/starknet/curvePad.ts", "graduationRaise") },
      { key: "sn-lp-curve", item: "Graduated pool fees, creator share", value: pct(CURVE.lpCreatorShareBps), bps: CURVE.lpCreatorShareBps, who: "To the creator; the rest to the platform.", source: web("lib/starknet/curvePad.json", "lpCreatorShareBps") },
      { key: "sn-pool-tier", item: "Direct pool fee tier", value: Object.values(LAUNCH_TIERS).map((t) => `${t.pct}%`).join(" or "), who: "Every trade in the pool, to the pool's fee split below.", source: web("lib/starknet/constants.ts", "LAUNCH_TIERS") },
      { key: "sn-locker-platform", item: "Direct pool fees, platform share (lockers v4 and v5)", value: pct(V2.platformBps), bps: V2.platformBps, who: `Of the pool fee left after tax. The owner can change it, up to ${pct(n(CONTRACT.snLockerPlatformMax))}, for every launch in that locker.`, source: web("lib/starknet/v2.json", "platformBps") },
      { key: "sn-meme-tax", item: "Creator tax, meme token", value: `0 to ${pct(MEME_TAX_CAP_BPS)}`, bps: MEME_TAX_CAP_BPS, who: `Inside the pool fee, to the creator. Up to ${pct(MAX_TAX_BURN_BPS)} of its token side can be burned.`, source: web("lib/starknet/constants.ts", "MEME_TAX_CAP_BPS") },
      { key: "sn-utility-tax", item: "Creator tax, utility token", value: `0 to ${pct(UTILITY_TAX_CAP_BPS)}`, bps: UTILITY_TAX_CAP_BPS, who: "Same as above.", source: web("lib/starknet/constants.ts", "UTILITY_TAX_CAP_BPS") },
      { key: "sn-bridge", item: "Bridge", value: offLabel(s.starkpadBps, pct(s.starkpadBps)), bps: s.starkpadBps, who: "You, on the source chain or in the deposit transaction.", source: web("lib/server/starknet/fees.ts", "STARKPAD_FEE_BPS") },
      ...(STARKPAD_FEES_V2_ON ? [
        { key: "sn-desk", item: "Bundle page (multi-wallet buy and sell)", value: pct(STARKPAD_FEES.deskBundleBps), bps: STARKPAD_FEES.deskBundleBps, who: "Each wallet's buy or sell.", source: web("lib/starknet/feeSchedule.ts", "deskBundleBps") },
        { key: "sn-launch-bundle", item: "At-launch bundle and Bulk buy on the curve", value: offLabel(s.starkpadSwapBps, pct(STARKPAD_FEES.launchBundleBps ?? s.starkpadSwapBps)), bps: STARKPAD_FEES.launchBundleBps ?? s.starkpadSwapBps, who: "On top of the buys, in the same transaction.", source: web("lib/starknet/feeSchedule.ts", "launchBundleBps") },
      ] : []),
    ],
  };
}

/** Sui, Aptos, NEAR, Stellar, Tron, Solana. */
export function otherChainFees(): FeeTable[] {
  return [
    {
      id: "move", title: "Sui and Aptos", status: "testnet",
      note: "Each market's fee is read from the pad and shown before you sign. A single trade through the pad pays no app fee.",
      rows: [
        { key: "sui-platform", item: "Sui platform fee", value: `up to ${pct(n(CONTRACT.suiPlatformMax))}`, bps: n(CONTRACT.suiPlatformMax), who: "Every trade through the pad, to the platform. Can only be lowered.", source: CONTRACT.suiPlatformMax },
        { key: "sui-creator", item: "Sui creator fee", value: `up to ${pct(n(CONTRACT.suiCreatorMax))}`, bps: n(CONTRACT.suiCreatorMax), who: "Every trade through the pad, to the creator.", source: CONTRACT.suiCreatorMax },
        { key: "sui-create", item: "Sui creation fee ceiling", value: `${n(CONTRACT.suiCreateFeeMax) / 1e9} SUI`, who: "Read from the pad before you sign.", source: CONTRACT.suiCreateFeeMax },
        { key: "sui-bundle", item: "Sui bundles and bulk buys", value: pct(APP_SWAP_FEE_BPS), bps: APP_SWAP_FEE_BPS, who: "The app fee, on top, in the same transaction.", source: web("lib/appFee.ts", "APP_SWAP_FEE_BPS") },
        { key: "aptos-total", item: "Aptos fee (platform and creator)", value: `up to ${pct(n(CONTRACT.aptosV2FeeMax))}`, bps: n(CONTRACT.aptosV2FeeMax), who: "Every trade through the pad. Aptos bundles carry no app fee yet.", source: CONTRACT.aptosV2FeeMax },
      ],
    },
    {
      id: "near", title: "NEAR", status: "testnet",
      rows: [
        { key: "near-platform", item: "Platform fee", value: `0 to ${pct(NEAR_MAX_PLATFORM_FEE_BPS)}`, bps: NEAR_MAX_PLATFORM_FEE_BPS, who: "Every trade. Can only be lowered.", source: web("lib/near/padNear.ts", "MAX_PLATFORM_FEE_BPS") },
        { key: "near-creator", item: "Creator fee", value: `0 to ${pct(NEAR_MAX_CREATOR_FEE_BPS)}`, bps: NEAR_MAX_CREATOR_FEE_BPS, who: "Every trade, to the creator.", source: web("lib/near/padNear.ts", "MAX_CREATOR_FEE_BPS") },
        { key: "near-graduation", item: "Graduation fee ceiling", value: `${pct(n(CONTRACT.nearGradFeeMax))} of the raise`, bps: n(CONTRACT.nearGradFeeMax), who: "To the platform, if the pad sets one.", source: CONTRACT.nearGradFeeMax },
        { key: "near-anti-snipe", item: "Anti-snipe premium", value: `up to ${pct(NEAR_MAX_ANTI_SNIPE_BPS)}`, bps: NEAR_MAX_ANTI_SNIPE_BPS, who: `Early buyers, for at most ${hours(NEAR_MAX_ANTI_SNIPE_MS / 1000)}.`, source: web("lib/near/padNear.ts", "MAX_ANTI_SNIPE_BPS") },
        { key: "near-app-fee", item: "App fee (bulk buys, trades after graduation)", value: pct(APP_SWAP_FEE_BPS), bps: APP_SWAP_FEE_BPS, who: "You. Curve trades and the opening buy pay none.", source: web("lib/appFee.ts", "APP_SWAP_FEE_BPS") },
      ],
    },
    {
      id: "stellar", title: "Stellar", status: "testnet",
      rows: [
        { key: "stellar-platform", item: "Platform fee", value: `0 to ${pct(n(CONTRACT.stellarPlatformMax))}`, bps: n(CONTRACT.stellarPlatformMax), who: "Every trade on the curve, then on every pool trade on any app. Can only be lowered.", source: CONTRACT.stellarPlatformMax },
        { key: "stellar-creator", item: "Creator fee", value: `0 to ${pct(n(CONTRACT.stellarCreatorMax))}`, bps: n(CONTRACT.stellarCreatorMax), who: "Curve trades, to the creator.", source: CONTRACT.stellarCreatorMax },
        { key: "stellar-create", item: "Creation fee ceiling", value: `${n(CONTRACT.stellarCreateFeeMax)} XLM`, who: "Read from the pad before you sign.", source: CONTRACT.stellarCreateFeeMax },
        { key: "stellar-graduation", item: "Graduation fee ceiling", value: `${n(CONTRACT.stellarGradFeeMax).toLocaleString("en-US")} XLM`, who: "Read from the pad before you sign.", source: CONTRACT.stellarGradFeeMax },
        { key: "stellar-app-fee", item: "App fee (pool trades, bundles)", value: pct(APP_SWAP_FEE_BPS), bps: APP_SWAP_FEE_BPS, who: "You. Curve trades and the creator's own buy pay none.", source: web("lib/appFee.ts", "APP_SWAP_FEE_BPS") },
      ],
    },
    {
      id: "tron", title: "Tron and Solana", status: "soon",
      rows: [
        { key: "tron-platform", item: "Tron platform fee", value: `0 to ${pct(TRON_MAX_PLATFORM_FEE_BPS)}`, bps: TRON_MAX_PLATFORM_FEE_BPS, who: "Every trade, on any app. Can only be lowered.", source: web("lib/tron/pad.ts", "MAX_PLATFORM_FEE_BPS") },
        { key: "tron-tax", item: "Tron creator tax", value: `meme ${pct(TRON_MEME_TAX_CAP)}, utility ${pct(TRON_UTILITY_TAX_CAP)}`, bps: TRON_UTILITY_TAX_CAP, who: "Buyers and sellers, to the creator.", source: web("lib/tron/curve.ts", "MEME_TAX_CAP / UTILITY_TAX_CAP") },
        { key: "tron-launch-tax", item: "Tron anti-snipe launch tax", value: `up to ${pct(TRON_MAX_LAUNCH_TAX)}`, bps: TRON_MAX_LAUNCH_TAX, who: "Early buyers.", source: web("lib/tron/curve.ts", "MAX_LAUNCH_TAX") },
        { key: "solana-fee", item: "Solana trade fee ceiling", value: pct(n(CONTRACT.solanaFeeMax)), bps: n(CONTRACT.solanaFeeMax), who: "Every trade through the pad.", source: CONTRACT.solanaFeeMax },
      ],
    },
  ];
}

export type Scope = "all" | "pad" | "starkpad";

/** Every static fee table for a site, in page order. */
export function feeTables(scope: Scope, arcV4Live: boolean): FeeTable[] {
  if (scope === "starkpad") return [starknetFees(), onchainFees(scope, arcV4Live), bridgeFees(scope)];
  const dlmm = dlmmFees();
  const out = [sharedFees(), evmFees(), ...(dlmm ? [dlmm] : []), onchainFees(scope, arcV4Live), bridgeFees(scope)];
  if (scope === "all") out.push(starknetFees());
  out.push(...otherChainFees());
  return out;
}

/** Facts the prose quotes, from the same imports (so the text and the tables agree). */
export const FACTS = {
  appFee: pct(APP_SWAP_FEE_BPS),
  appFeeMax: pct(APP_FEE_MAX_BPS),
  routerFeeMax: pct(n(CONTRACT.evmRouterFeeMax)),
  platformShareMax: pct(n(CONTRACT.evmPlatformShareMax)),
  kycDefaultUsd: KYC_FEE_USD_DEFAULT,
  minLockDays: n(CONTRACT.evmMinLockDays),
  evmCurveSupplyM: n(CONTRACT.evmCurveSupply) / 1e6,
  evmGradLpSupplyM: n(CONTRACT.evmGradLpSupply) / 1e6,
  arcAllocMax: ARC_ALLOC_MAX,
  arcAllocDefaultCap: pct(ARC_ALLOC_DEFAULT_CAP_BPS),
  arcAllocHardCap: pct(ARC_ALLOC_HARD_CAP_BPS),
  snMinStartUsd: MIN_START_MCAP_USD,
  snMaxDevBuyPct: MAX_DEV_BUY_PCT,
  snMaxOpeningPct: MAX_OPENING_PCT,
  snMaxBundle: MAX_BUNDLE_WALLETS,
  snMinMaxBuy: pct(MIN_MAX_BUY_BPS),
  snHolderShares: HOLDER_SHARES.join(", "),
  snProtection: PROTECTION,
  snVirtualStrk: Number(BigInt(CURVE.defaultVirtualQuote) / 10n ** 18n),
  snVirtualFloorStrk: Number(BigInt(CURVE.virtualQuoteFloor) / 10n ** 18n),
  daoSplit: CONTRACT.daoSplit.raw as number[],
  starkpadFeeBps: STARKPAD_FEE_BPS,
} as const;
