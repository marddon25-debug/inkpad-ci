// STARKPad bonding-curve launches (cairo/starkpad_curve): the deployment record, the curve math
// (a line-for-line mirror of src/math.cairo, BigInt only, browser-safe) and display helpers. The
// contract is the judge; this file lets the Launch tab and token pages show exact projections.
//
// The curve is pump.fun's: constant product on virtual reserves, 1,073,000,000 virtual tokens /
// 793,100,000 on the curve / 1,000,000,000 supply at 6 decimals, and a virtual STRK reserve the
// creator picks (custom curve) at or above the pad's immutable floor.
//   buy  cost   = amount * vQ / (vT - amount) + 1
//   buy  tokens = input * vT / (vQ + input)
//   sell gross  = amount * vQ / (vT + amount)
//   fee(x, bps) = ceil(x * bps / 10_000) per leg; buys pay cost + fees, sells get gross - fees.
// The buy that takes the last token completes the curve and migrates in the same transaction:
// 206,900,000 tokens + every STRK raised into a full-range Ekubo position the pad keeps forever.
import CURVE_JSON from "./curvePad.json";
import { STARKPAD_FEES, STARKPAD_FEES_V2_ON } from "./feeSchedule";
import { byteArray, hexFelt, u256, type SnCall } from "./encode";
import { tiersCalldata, type TierRow } from "./maxWallet";

/**
 * lib/starknet/curvePad.json: the ONE config of the curve pad (shared with pump-launcher's Starknet
 * Mode C). `pad` / `padClass` / `tokenClass` / `deployBlock` are the MAINNET deployment, empty until
 * cairo/scripts/deploy-curve.mjs has deployed it; `predicted` holds the same values computed from
 * the build (UDC address from the STARKPad deployer + salt), which the app probes, so it switches
 * the curve mode on by itself the moment the pad is on chain there.
 */
export interface CurveDeployment {
  pad: string; padClass: string; tokenClass: string; deployBlock: number;
  predicted: { pad: string; padClass: string; tokenClass: string; padSalt: string; deployer: string };
  owner: string; feeRecipient: string; quote: string;
  defaultVirtualQuote: string; virtualQuoteFloor: string; protocolFeeBps: number; creatorFeeBps: number; lpCreatorShareBps: number;
  poolFee: string; tickSpacing: number; referenceStrkUsd: number; referenceDate: string;
}
const J = CURVE_JSON as CurveDeployment;
/** The pad the app uses: the deployed one, else the predicted one (live only once it's there). */
// The fees NEW launches on the pad get (what the docs, the whitepaper and the launch preview show): curvePad.json's,
// or with the V2 fee schedule (lib/starknet/feeSchedule.ts) the ones the owner's set_fees(40, 30, 8000) sets. Each
// launch's own fees are stamped on chain at create and read from there for its trades; the create call reads the pad's
// config on chain too (lib/server/starknet/curve.ts), so this never decides what a contract charges.
const curveFees = STARKPAD_FEES_V2_ON ? { protocolFeeBps: STARKPAD_FEES.curve.protocolBps, creatorFeeBps: STARKPAD_FEES.curve.creatorBps, lpCreatorShareBps: STARKPAD_FEES.curve.lpCreatorShareBps } : {};
export const CURVE = { ...J, ...curveFees, deployed: !!J.pad, pad: J.pad || J.predicted.pad, padClass: J.padClass || J.predicted.padClass, tokenClass: J.tokenClass || J.predicted.tokenClass };

/**
 * Curve pad v2 (cairo/starkpad_curve/src/curve_pad_v2.cairo): the platform fee per launch (0-6%,
 * chosen at create inside the pad's range, only ever lowered) charged in the pad on the curve AND
 * inside the pool fee after graduation (pool fee = LP base + protocol fee; the pad is the pool's
 * extension and only liquidity, in Ekubo Core). curvePad.json's `v2` key, written by
 * cairo/scripts/deploy-fee.mjs once deployed; absent = v1 only (nothing changes). New launches go
 * to v2 once it is live; v1 tokens keep trading on v1. Fork tests: STARKPAD_CURVE_V2_TEST_JSON
 * (outside production).
 */
export interface CurveV2Deployment { pad: string; padClass: string; tokenClass: string; deployBlock: number; protocolFeeBps: number; protocolFeeMinBps: number; protocolFeeMaxBps: number; lpBaseFee: string; tickSpacing: number }
const v2Raw = (J as unknown as { v2?: Partial<CurveV2Deployment> }).v2;
function curveV2TestOverride(): Partial<CurveV2Deployment> | null {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production" || !process.env.STARKPAD_CURVE_V2_TEST_JSON) return null;
  try { return JSON.parse(process.env.STARKPAD_CURVE_V2_TEST_JSON) as Partial<CurveV2Deployment>; } catch { return null; }
}
const v2c = v2Raw?.pad ? v2Raw : curveV2TestOverride();
export const CURVE_V2: CurveV2Deployment | null = v2c?.pad && v2c.padClass
  ? { pad: v2c.pad, padClass: v2c.padClass, tokenClass: v2c.tokenClass ?? CURVE.tokenClass, deployBlock: v2c.deployBlock ?? 0, protocolFeeBps: v2c.protocolFeeBps ?? 100, protocolFeeMinBps: v2c.protocolFeeMinBps ?? 0, protocolFeeMaxBps: v2c.protocolFeeMaxBps ?? 600, lpBaseFee: v2c.lpBaseFee ?? J.poolFee, tickSpacing: v2c.tickSpacing ?? J.tickSpacing }
  : null;

/**
 * Curve pad v3 (cairo/starkpad_curve/src/curve_pad_v3.cairo): v2's on-chain platform fee per launch,
 * plus a share of every launch's supply PAID to the platform in the launch transaction (0..1%,
 * owner-settable for future launches, 0.5% at deploy, stamped per launch) and counted as already sold:
 * each launch's curve is pump.fun's scaled by (1 - cut) (`supplySplit`). curvePad.json's `v3` key,
 * written by `cairo/scripts/deploy-curve.mjs --v3 --mainnet`; absent = the app runs exactly as before
 * (v1, or v2 once live). Once v3 is live, new launches go to v3 ahead of v2. Tests:
 * STARKPAD_CURVE_V3_TEST_JSON (outside production).
 */
export interface CurveV3Deployment extends CurveV2Deployment { padSalt?: string; platformSupplyBps: number }
const v3Raw = (J as unknown as { v3?: Partial<CurveV3Deployment> }).v3;
function curveV3TestOverride(): Partial<CurveV3Deployment> | null {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production" || !process.env.STARKPAD_CURVE_V3_TEST_JSON) return null;
  try { return JSON.parse(process.env.STARKPAD_CURVE_V3_TEST_JSON) as Partial<CurveV3Deployment>; } catch { return null; }
}
const v3c = v3Raw?.pad ? v3Raw : curveV3TestOverride();
export const CURVE_V3: CurveV3Deployment | null = v3c?.pad && v3c.padClass
  ? { pad: v3c.pad, padClass: v3c.padClass, tokenClass: v3c.tokenClass ?? CURVE.tokenClass, deployBlock: v3c.deployBlock ?? 0, padSalt: v3c.padSalt, protocolFeeBps: v3c.protocolFeeBps ?? 100, protocolFeeMinBps: v3c.protocolFeeMinBps ?? 0, protocolFeeMaxBps: v3c.protocolFeeMaxBps ?? 600, lpBaseFee: v3c.lpBaseFee ?? J.poolFee, tickSpacing: v3c.tickSpacing ?? J.tickSpacing, platformSupplyBps: v3c.platformSupplyBps ?? 50 }
  : null;

/**
 * Curve pad v4 (cairo/starkpad_curve/src/curve_pad_v4.cairo): v3 (the per-launch platform fee and the platform's share
 * of supply) plus a PREMIUM-FREE LIST per launch (`create_with_exempt`: up to 50 payers that pay no anti-snipe premium,
 * fixed in the launch transaction, no setter) and a 300 s cap on a NEW launch's premium window. The exemption holds
 * only when the listed address sends its own transaction (a paymaster / SNIP-9 / router buy pays the premium).
 * curvePad.json's `v4` key, field names exactly as docs/STARKPAD_CURVE_V4_DEPLOY.md §7; absent = the app runs exactly
 * as before (v1, or v2 / v3 once live). Once v4 is live, new launches go to v4 ahead of v3, v2 and v1; launches on the
 * older pads keep trading there under their own rules. Tests: STARKPAD_CURVE_V4_TEST_JSON (outside production).
 */
export interface CurveV4Deployment extends CurveV3Deployment { maxLaunchFeeBps: number; maxLaunchFeeWindow: number; maxPremiumExempt: number }
const v4Raw = (J as unknown as { v4?: Partial<CurveV4Deployment> }).v4;
function curveV4TestOverride(): Partial<CurveV4Deployment> | null {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production" || !process.env.STARKPAD_CURVE_V4_TEST_JSON) return null;
  try { return JSON.parse(process.env.STARKPAD_CURVE_V4_TEST_JSON) as Partial<CurveV4Deployment>; } catch { return null; }
}
const v4c = v4Raw?.pad ? v4Raw : curveV4TestOverride();
/** curve_pad_v4.cairo MAX_LAUNCH_FEE_WINDOW_V4: a NEW v4 launch's premium window, at most (v1-v3 launches keep 3600). */
export const MAX_WINDOW_SECS_V4 = 300;
/** curve_pad_v4.cairo MAX_PREMIUM_EXEMPT: premium-free payers per v4 launch. */
export const MAX_PREMIUM_EXEMPT = 50;
/** The pad's caps as `premium_limits()` returns them; a config value can only lower them, never raise them. */
const capAt = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < max ? v : max);
export const CURVE_V4: CurveV4Deployment | null = v4c?.pad && v4c.padClass
  ? {
    pad: v4c.pad, padClass: v4c.padClass, tokenClass: v4c.tokenClass ?? CURVE.tokenClass, deployBlock: v4c.deployBlock ?? 0, padSalt: v4c.padSalt,
    protocolFeeBps: v4c.protocolFeeBps ?? 100, protocolFeeMinBps: v4c.protocolFeeMinBps ?? 0, protocolFeeMaxBps: v4c.protocolFeeMaxBps ?? 600,
    lpBaseFee: v4c.lpBaseFee ?? J.poolFee, tickSpacing: v4c.tickSpacing ?? J.tickSpacing, platformSupplyBps: v4c.platformSupplyBps ?? 50,
    maxLaunchFeeBps: capAt(v4c.maxLaunchFeeBps, 3000), maxLaunchFeeWindow: capAt(v4c.maxLaunchFeeWindow, MAX_WINDOW_SECS_V4), maxPremiumExempt: capAt(v4c.maxPremiumExempt, MAX_PREMIUM_EXEMPT),
  }
  : null;

export const BPS = 10_000n;
export const CURVE_TOKEN_DECIMALS = 6;
export const TOTAL_SUPPLY = 1_000_000_000_000_000n;
export const INITIAL_VIRTUAL_TOKEN_RESERVES = 1_073_000_000_000_000n;
export const INITIAL_REAL_TOKEN_RESERVES = 793_100_000_000_000n;
export const MIGRATION_TOKEN_RESERVE = TOTAL_SUPPLY - INITIAL_REAL_TOKEN_RESERVES;
/** v3: the platform's share of supply a launch may be stamped with (curve_pad_v3.cairo MAX_PLATFORM_SUPPLY_BPS / DEFAULT_). */
export const MAX_PLATFORM_SUPPLY_BPS = 100;
export const DEFAULT_PLATFORM_SUPPLY_BPS = 50;
/** curve_pad_v3.cairo `supply_split(bps)`: (platform cut, virtual token reserve, curve allocation, pool
 *  allocation), pump.fun's curve scaled by (1 - cut). bps 0 = v1/v2's constants exactly. */
export interface SupplySplit { cut: bigint; virtualToken: bigint; curve: bigint; pool: bigint }
export function supplySplit(bps: number): SupplySplit {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error("SUPPLY_BPS");
  const s = BPS - BigInt(bps);
  return { cut: (TOTAL_SUPPLY * BigInt(bps)) / BPS, virtualToken: (1_073_000_000_000_000n * s) / BPS, curve: (793_100_000_000_000n * s) / BPS, pool: (206_900_000_000_000n * s) / BPS };
}
export const MAX_LAUNCH_FEE_BPS = 3000;
export const MAX_WINDOW_SECS = 3600;
export const MIN_MAX_BUY_BPS = 10;
export const MAX_ALLOWLIST = 200;
export const MAX_INITIAL_VIRTUAL_QUOTE = 10n ** 33n;
/** Dev buy + bundle in the launch transaction: at most this share of the supply (app rule, shown on
 *  the board and the token page as "bought at launch"). STARKPad's own wallet is not capped. */
export const MAX_OPENING_PCT = 25;
/** Wallets in one bundle (at launch, or a bundle buy later): each its own buy, paid by one wallet. */
export const MAX_BUNDLE_WALLETS = 200;
/** Recipients of buy_exact_in_bundle per call (the contract's MAX_BUNDLE). */
export const PAD_MAX_BUNDLE = 200;
/** Bundle recipients carried by ONE transaction (launch or follow-up), measured on a mainnet fork
 *  2026-10-15 (scripts/starknet-fork-curve-bundle.mjs): a 200-recipient bundle call stays far under
 *  Starknet's per-transaction caps (1,000 events, 1.11e9 L2 gas, 5,000 calldata felts, and Argent's
 *  300-felt TransactionExecuted return data: the bundle call returns one u256). */
export const CURVE_BUNDLE_PER_TX = 200;
/** Ekubo bundle buys (graduated or direct-pool tokens): a swap + payout per recipient. Argent
 *  accounts echo every call's return data in one event capped at 300 felts (10 per recipient). */
export const EKUBO_BUNDLE_PER_TX = 24;
/** The merkle leaf's domain tag ('STARKPAD_CURVE_COMMUNITY' as a Cairo short string). */
export const LEAF_TAG = "0x" + Array.from(new TextEncoder().encode("STARKPAD_CURVE_COMMUNITY"), (b) => b.toString(16).padStart(2, "0")).join("");

export interface CurveState {
  virtualTokenReserves: bigint;
  virtualQuoteReserves: bigint;
  realTokenReserves: bigint;
  realQuoteReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  migrated: boolean;
}
export interface Fees { protocolBps: number; creatorBps: number; premiumBps: number }
export interface BuyBreakdown { tokens: bigint; curveCost: bigint; protocolFee: bigint; creatorFee: bigint; premiumFee: bigint; total: bigint }
export interface SellBreakdown { tokens: bigint; gross: bigint; protocolFee: bigint; creatorFee: bigint; net: bigint }

/** A new launch's curve at `virtualQuote`; `supplyBps` = the v3 platform share it is stamped with (0 = v1/v2). */
export const initialCurve = (virtualQuote: bigint, supplyBps = 0): CurveState => ({
  virtualTokenReserves: supplySplit(supplyBps).virtualToken,
  virtualQuoteReserves: virtualQuote,
  realTokenReserves: supplySplit(supplyBps).curve,
  realQuoteReserves: 0n,
  tokenTotalSupply: TOTAL_SUPPLY,
  complete: false,
  migrated: false,
});

const ceilDiv = (a: bigint, b: bigint) => (a % b === 0n ? a / b : a / b + 1n);
export const fee = (amount: bigint, bps: number) => ceilDiv(amount * BigInt(bps), BPS);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function buyCost(vQ: bigint, vT: bigint, amount: bigint): bigint {
  if (amount >= vT) throw new Error("AMOUNT_GE_VTOKEN");
  return (amount * vQ) / (vT - amount) + 1n;
}
export const tokensForInput = (vQ: bigint, vT: bigint, input: bigint) => (input * vT) / (vQ + input);
export const sellGross = (vQ: bigint, vT: bigint, amount: bigint) => (amount * vQ) / (vT + amount);

export function buyBreakdown(c: CurveState, amount: bigint, f: Fees): BuyBreakdown {
  const tokens = min(amount, c.realTokenReserves);
  if (tokens <= 0n) return { tokens: 0n, curveCost: 0n, protocolFee: 0n, creatorFee: 0n, premiumFee: 0n, total: 0n };
  const curveCost = buyCost(c.virtualQuoteReserves, c.virtualTokenReserves, tokens);
  const protocolFee = fee(curveCost, f.protocolBps);
  const creatorFee = fee(curveCost, f.creatorBps);
  const premiumFee = fee(curveCost, f.premiumBps);
  return { tokens, curveCost, protocolFee, creatorFee, premiumFee, total: curveCost + protocolFee + creatorFee + premiumFee };
}
export function exactInInput(quoteIn: bigint, totalBps: number): bigint {
  if (quoteIn <= 4n) return 0n;
  return ((quoteIn - 4n) * BPS) / (BPS + BigInt(totalBps));
}
export function buyExactInBreakdown(c: CurveState, quoteIn: bigint, f: Fees): BuyBreakdown {
  const input = exactInInput(quoteIn, f.protocolBps + f.creatorBps + f.premiumBps);
  return buyBreakdown(c, tokensForInput(c.virtualQuoteReserves, c.virtualTokenReserves, input), f);
}
export function sellBreakdown(c: CurveState, amount: bigint, f: Omit<Fees, "premiumBps">): SellBreakdown {
  const gross = min(sellGross(c.virtualQuoteReserves, c.virtualTokenReserves, amount), c.realQuoteReserves);
  const protocolFee = fee(gross, f.protocolBps);
  const creatorFee = fee(gross, f.creatorBps);
  const all = protocolFee + creatorFee;
  return { tokens: amount, gross, protocolFee, creatorFee, net: gross > all ? gross - all : 0n };
}
export function afterBuy(c: CurveState, b: BuyBreakdown): CurveState {
  const n = { ...c, virtualQuoteReserves: c.virtualQuoteReserves + b.curveCost, virtualTokenReserves: c.virtualTokenReserves - b.tokens, realQuoteReserves: c.realQuoteReserves + b.curveCost, realTokenReserves: c.realTokenReserves - b.tokens };
  if (n.realTokenReserves === 0n) n.complete = n.migrated = true;
  return n;
}
/** The curve after a sell (curve_pad*.cairo `sell`): the gross leaves both quote reserves, the tokens return. */
export function afterSell(c: CurveState, s: SellBreakdown): CurveState {
  return { ...c, virtualQuoteReserves: c.virtualQuoteReserves - s.gross, virtualTokenReserves: c.virtualTokenReserves + s.tokens, realQuoteReserves: c.realQuoteReserves - s.gross, realTokenReserves: c.realTokenReserves + s.tokens };
}
/** Anti-snipe premium: linear from `bps` to 0 over `window` seconds after the launch. */
export function premiumBps(bps: number, window: number, createdAt: number, now: number): number {
  if (!bps || !window || now >= createdAt + window) return 0;
  const elapsed = Math.max(0, now - createdAt);
  return Number((BigInt(bps) * BigInt(window - elapsed)) / BigInt(window));
}

// ── display ────────────────────────────────────────────────────────────────────────────────
/** STRK per whole token at the curve's spot. */
export const spotQuote = (c: Pick<CurveState, "virtualQuoteReserves" | "virtualTokenReserves">) =>
  Number(c.virtualQuoteReserves) / 1e18 / (Number(c.virtualTokenReserves) / 1e6);
/** Market cap in STRK (1B supply). */
export const mcapQuote = (c: Pick<CurveState, "virtualQuoteReserves" | "virtualTokenReserves">) => spotQuote(c) * 1e9;
/** Share of the curve sold, 0..1, against the launch's own curve allocation (`supplyBps`: its v3 stamp;
 *  0 for v1/v2). Clamped: on v3 the platform's cut sold back can leave more than the allocation on the curve. */
export const progress = (c: Pick<CurveState, "realTokenReserves">, supplyBps = 0) => {
  const p = 1 - Number(c.realTokenReserves) / Number(supplySplit(supplyBps).curve);
  return p < 0 ? 0 : p > 1 ? 1 : p;
};
/** STRK the whole curve raises at this virtual quote (before fees). The same at every v3 supply share. */
export const graduationRaise = (vq: bigint, supplyBps = 0) => { const s = supplySplit(supplyBps); return buyCost(vq, s.virtualToken, s.curve); };
/** Opening and graduation market caps in STRK for a virtual quote (and a v3 supply share). */
export function capsFor(vq: bigint, supplyBps = 0): { openQuote: number; gradQuote: number; raiseQuote: number } {
  const s = supplySplit(supplyBps);
  const raise = graduationRaise(vq, supplyBps);
  const end = { virtualQuoteReserves: vq + raise, virtualTokenReserves: s.virtualToken - s.curve };
  return { openQuote: mcapQuote(initialCurve(vq, supplyBps)), gradQuote: mcapQuote(end), raiseQuote: Number(raise) / 1e18 };
}
/** The virtual quote (raw STRK) that opens at `openUsd` market cap. */
export const vqForOpenUsd = (openUsd: number, strkUsd: number, supplyBps = 0): bigint => {
  const strk = (openUsd / strkUsd) * (Number(supplySplit(supplyBps).virtualToken) / Number(TOTAL_SUPPLY));
  return BigInt(Math.round(strk)) * 10n ** 18n;
};

/** Launch presets: a starting point for the custom curve, editable after. */
export const CURVE_PRESETS = [
  { key: "pump", label: "Pump", hint: "pump.fun's curve, re-priced", vq: BigInt(CURVE.defaultVirtualQuote) },
  { key: "micro", label: "Micro", hint: "the floor: lowest start", vq: BigInt(CURVE.virtualQuoteFloor) },
  { key: "deep", label: "Deep", hint: "4x deeper: steadier price", vq: BigInt(CURVE.defaultVirtualQuote) * 4n },
] as const;

// ── calldata (CreateParams is Serde-serialised in field order) ─────────────────────────────
export interface CreateInput {
  name: string; symbol: string; metadataUri: string; quote: string; salt: string; virtualQuote: bigint;
  launchFeeBps: number; launchFeeWindow: number; maxBuyBps: number; maxBuyWindow: number; allowlistWindow: number;
  terms: { protocolFeeBps: number; creatorFeeBps: number; lpCreatorShareBps: number };
  allowlist: string[];
}
export const createCalldata = (p: CreateInput): string[] => [
  ...byteArray(p.name), ...byteArray(p.symbol), ...byteArray(p.metadataUri), hexFelt(BigInt(p.quote)), hexFelt(BigInt(p.salt)), ...u256(p.virtualQuote),
  hexFelt(p.launchFeeBps), hexFelt(p.launchFeeWindow), hexFelt(p.maxBuyBps), hexFelt(p.maxBuyWindow), hexFelt(p.allowlistWindow),
  hexFelt(p.terms.protocolFeeBps), hexFelt(p.terms.creatorFeeBps), hexFelt(p.terms.lpCreatorShareBps),
  hexFelt(p.allowlist.length), ...p.allowlist.map((a) => hexFelt(BigInt(a))),
];
/** v4 `create_with_exempt(params, allowlist, premium_exempt)`: `create`'s calldata, then the premium-free list as a
 *  span (length, then the addresses, in the order given: the pad stores them in that order). */
export const createWithExemptCalldata = (p: CreateInput, exempt: readonly string[]): string[] => [
  ...createCalldata(p), hexFelt(exempt.length), ...exempt.map((a) => hexFelt(BigInt(a))),
];
/** v4 `create_with_limits(params, allowlist, premium_exempt, max_wallet)`: `create_with_exempt`'s calldata, then the
 *  max-wallet rows (lib/starknet/maxWallet.ts tiersCalldata; docs/STARKPAD_TIERED_MAX_WALLET.md). */
export const createWithLimitsCalldata = (p: CreateInput, exempt: readonly string[], maxWallet: readonly TierRow[]): string[] => [
  ...createWithExemptCalldata(p, exempt), ...tiersCalldata(maxWallet),
];
/** The launch's create call: `create` exactly as before with no list (every pad), `create_with_exempt` with one (v4),
 *  `create_with_limits` with max-wallet rows (v4). No rows = byte-identical to before. */
export const createCall = (pad: string, p: CreateInput, exempt: readonly string[] = [], maxWallet: readonly TierRow[] = []): SnCall => maxWallet.length
  ? { contract_address: hexFelt(BigInt(pad)), entry_point: "create_with_limits", calldata: createWithLimitsCalldata(p, exempt, maxWallet) }
  : exempt.length
  ? { contract_address: hexFelt(BigInt(pad)), entry_point: "create_with_exempt", calldata: createWithExemptCalldata(p, exempt) }
  : { contract_address: hexFelt(BigInt(pad)), entry_point: "create", calldata: createCalldata(p) };
/** The token's constructor calldata (what `create` passes to deploy_syscall). */
export const tokenCtorCalldata = (name: string, symbol: string, uri: string, pad: string, creator: string): string[] => [
  ...byteArray(name), ...byteArray(symbol), ...byteArray(uri), ...u256(TOTAL_SUPPLY), hexFelt(BigInt(pad)), hexFelt(BigInt(creator)),
];
const call = (to: string, ep: string, calldata: string[]): SnCall => ({ contract_address: hexFelt(BigInt(to)), entry_point: ep, calldata });
export const approveCall = (token: string, spender: string, amount: bigint) => call(token, "approve", [hexFelt(BigInt(spender)), ...u256(amount)]);
export const buyExactInCall = (pad: string, token: string, quoteIn: bigint, minOut: bigint, recipient: string) => call(pad, "buy_exact_in", [hexFelt(BigInt(token)), ...u256(quoteIn), ...u256(minOut), hexFelt(BigInt(recipient))]);
export const bundleCall = (pad: string, token: string, entries: { to: string; quoteIn: bigint; minOut: bigint }[]) =>
  call(pad, "buy_exact_in_bundle", [hexFelt(BigInt(token)), hexFelt(entries.length), ...entries.flatMap((e) => [hexFelt(BigInt(e.to)), ...u256(e.quoteIn), ...u256(e.minOut)])]);
export const sellCall = (pad: string, token: string, amount: bigint, minOut: bigint) => call(pad, "sell", [hexFelt(BigInt(token)), ...u256(amount), ...u256(minOut)]);
export const claimCall = (pad: string, token: string, epoch: number, holder: string, weight: bigint, proof: string[]) =>
  call(pad, "claim", [hexFelt(BigInt(token)), hexFelt(epoch), hexFelt(BigInt(holder)), hexFelt(weight), hexFelt(proof.length), ...proof.map((x) => hexFelt(BigInt(x)))]);
export const adminSetCreatorCall = (pad: string, token: string, to: string) => call(pad, "admin_set_creator", [hexFelt(BigInt(token)), hexFelt(BigInt(to))]);
export const adminSetLockBeneficiaryCall = (pad: string, token: string, to: string) => call(pad, "admin_set_lock_beneficiary", [hexFelt(BigInt(token)), hexFelt(BigInt(to || "0x0"))]);
export const adminSetCommunityCall = (pad: string, token: string, creatorShare: boolean, lpShare: boolean, root: string, total: bigint, snapshotRef: number | bigint) =>
  call(pad, "admin_set_community", [hexFelt(BigInt(token)), creatorShare ? "0x1" : "0x0", lpShare ? "0x1" : "0x0", hexFelt(BigInt(root)), hexFelt(total), hexFelt(BigInt(snapshotRef))]);
/** v3 owner: the share of supply FUTURE launches pay the platform (0..100 bps). */
export const setPlatformSupplyBpsCall = (pad: string, bps: number) => call(pad, "set_platform_supply_bps", [hexFelt(bps)]);
export const collectLpFeesCall = (pad: string, token: string) => call(pad, "collect_lp_fees", [hexFelt(BigInt(token))]);

export const fmtTokens = (raw: bigint) => (Number(raw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: Number(raw) >= 1e9 ? 0 : 2 });
