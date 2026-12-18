// The ATOMIC app fee on Tron (owner decision 6, 2026-10-17): TronFeeRouter (contracts/tron/src/
// TronFeeRouter.sol) wraps the pad's curve (buyCurve / sellCurve) and the graduated SunSwap v2 pair
// (buyPair / sellPair) and takes the app fee IN THE SAME TRANSACTION as the trade:
//   buy   fee = appFeeBps of the TRX sent (call_value = the whole amount); the rest trades;
//         min-out binds the tokens the trader receives.
//   sell  fee = appFeeBps of the TRX proceeds; min-out binds the TRX the trader receives.
// The rate is ON CHAIN (owner-settable, default 30 bps, hard cap 100) and the recipient is fixed to
// the pad's feeRecipient, so the page reads the live rate and never sends a fee of its own. The
// same owner hub (the pad's TimelockLocker) publishes the platform's share of creator fees
// (platformShareBps, cap 50%), which the token page and the create page disclose.
//
// When a network has no fee router configured (NEXT_PUBLIC_TRON_*_FEE_ROUTER unset), the pages keep
// the post-trade transfer path (lib/tron/appFee.ts). No "@/" imports: node tests load this as-is.
import { type Abi } from "viem";
import { tronFeeRouterAbi } from "./abi/tronFeeRouter";
import { timelockLockerAbi } from "./abi/timelockLocker";
import { tronLaunchpadAbi } from "./abi/tronLaunchpad";
import { hexToTron, isTronAddress, tronToEvm } from "./address";
import { encodeCall, readView } from "./pad";
import type { TronGrid } from "./grid";
import { APP_SWAP_FEE_BPS } from "../appFee";

/** TronFeeRouter.MAX_APP_FEE_BPS: 1%. A router reporting more is refused (fail closed). */
export const TRON_APP_FEE_CAP_BPS = 100;
/** TimelockLocker.MAX_PLATFORM_SHARE_BPS: 50%. */
export const TRON_PLATFORM_SHARE_CAP_BPS = 5000;
/** v3.2 graduation LP: locked this long to the platform (TronLaunchpad.MIN_LOCK). */
export const TRON_LP_LOCK_DAYS = 90;

/** The create-page / token-page disclosure of the LP disposition (owner decision 1). */
export const TRON_LP_LOCK_DISCLOSURE = `LP locked ${TRON_LP_LOCK_DAYS} days, then released to the platform (it can withdraw the liquidity)`;

const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** "App fee 0.3%". */
export const appFeeLine = (bps: number) => `App fee ${pct(bps)}`;
/** "Platform keeps 25% of creator fees (owner-adjustable up to 50%)". */
export const platformShareLine = (bps: number, withCap = true) =>
  `Platform keeps ${pct(bps)} of creator fees${withCap ? ` (owner-adjustable up to ${pct(TRON_PLATFORM_SHARE_CAP_BPS)})` : ""}`;

/** A network routes trades through the fee router iff one is configured. */
export const hasFeeRouter = (c: { feeRouter?: string } | null | undefined): boolean => !!c && isTronAddress(c.feeRouter ?? "");

/** The rate a Tron per-call app fee (bundler feeBps, launchAndBuyTrxFee) is sent with: the fee
 *  router's on-chain rate when known (one source on chain), else the app's own rate. */
export const tronAppFeeBps = (routerBps: number | null | undefined): number =>
  routerBps === null || routerBps === undefined ? APP_SWAP_FEE_BPS : routerBps;

/** What the router keeps of a buy's TRX and what it trades (TronFeeRouter.buyCurve/buyPair). */
export function atomicBuySplit(gross: bigint, bps: number): { fee: bigint; net: bigint } {
  if (gross <= 0n || bps <= 0) return { fee: 0n, net: gross > 0n ? gross : 0n };
  const fee = (gross * BigInt(bps)) / 10000n;
  return { fee, net: gross - fee };
}

/** The fee the router takes off a sell's TRX proceeds and what the trader receives. */
export function atomicSellSplit(proceeds: bigint, bps: number): { fee: bigint; receive: bigint } {
  if (proceeds <= 0n || bps <= 0) return { fee: 0n, receive: proceeds > 0n ? proceeds : 0n };
  const fee = (proceeds * BigInt(bps)) / 10000n;
  return { fee, receive: proceeds - fee };
}

// ── reads ──────────────────────────────────────────────────────────────────────────────────

/** The router's live app fee, bps. Throws if it is above the contract cap (it cannot be, so a
 *  larger answer means the address is not a TronFeeRouter). */
export async function readAppFeeBps(grid: TronGrid, feeRouter: string): Promise<number> {
  const v = Number(await readView<number>(grid, feeRouter, tronFeeRouterAbi as Abi, "appFeeBps"));
  if (!Number.isInteger(v) || v < 0 || v > TRON_APP_FEE_CAP_BPS) throw new Error(`The fee router reports an app fee of ${v} bps, above its 1% cap.`);
  return v;
}

/** The fee router must belong to THIS pad (it pays the pad's feeRecipient and trades its curve). */
export async function readFeeRouterPad(grid: TronGrid, feeRouter: string): Promise<string> {
  return hexToTron(await readView<string>(grid, feeRouter, tronFeeRouterAbi as Abi, "pad"));
}

/** The pad's owner hub (TimelockLocker) and its live platform share of creator fees, bps. */
export async function readPlatformShareBps(grid: TronGrid, pad: string): Promise<number> {
  const hub = hexToTron(await readView<string>(grid, pad, tronLaunchpadAbi as Abi, "locker"));
  const v = Number(await readView<number>(grid, hub, timelockLockerAbi as Abi, "platformShareBps"));
  if (!Number.isInteger(v) || v < 0 || v > TRON_PLATFORM_SHARE_CAP_BPS) throw new Error(`The owner hub reports a platform share of ${v} bps, above its 50% cap.`);
  return v;
}

/** SunSwap v2 buy through the router: tokens out of the pair BEFORE the token's own levy, and the
 *  app fee, for `trxIn` sent. */
export async function quoteBuyPair(grid: TronGrid, feeRouter: string, token: string, trxIn: bigint): Promise<{ grossTokens: bigint; fee: bigint }> {
  const [grossTokens, fee] = await readView<readonly [bigint, bigint]>(grid, feeRouter, tronFeeRouterAbi as Abi, "quoteBuyPair", [tronToEvm(token), trxIn]);
  return { grossTokens, fee };
}

/** SunSwap v2 sell through the router: the trader's TRX and the app fee, for the tokens that reach
 *  the pair (tokensIn net of the token's own levy). */
export async function quoteSellPair(grid: TronGrid, feeRouter: string, token: string, tokensReachingPair: bigint): Promise<{ trxOut: bigint; fee: bigint }> {
  const [trxOut, fee] = await readView<readonly [bigint, bigint]>(grid, feeRouter, tronFeeRouterAbi as Abi, "quoteSellPair", [tronToEvm(token), tokensReachingPair]);
  return { trxOut, fee };
}

/** The platform's launch allocation (bps of TOTAL supply, cap 1%): `platformSupplyBps()` for a
 *  launch opened now, `platformSupplyOf(token)` for an existing launch (stamped, never changes). */
export async function readPlatformSupplyBps(grid: TronGrid, pad: string, token?: string): Promise<number> {
  const v = Number(token
    ? await readView<number>(grid, pad, tronLaunchpadAbi as Abi, "platformSupplyOf", [tronToEvm(token)])
    : await readView<number>(grid, pad, tronLaunchpadAbi as Abi, "platformSupplyBps"));
  if (!Number.isInteger(v) || v < 0 || v > 100) throw new Error(`The pad reports a platform allocation of ${v} bps, above its 1% cap.`);
  return v;
}

/** "1% of the supply is the platform's: held by the pad until graduation, then released". The pad
 *  takes it at launch (`platformSupplyHeld(token)`), it cannot be moved or sold into the curve, and
 *  the graduation releases it to the platform's wallet (no tax exemption after that). A launch that
 *  never graduates keeps it held. */
export const platformSupplyLine = (bps: number) => `${pct(bps)} of the supply is the platform's: held by the pad until graduation, then released to the platform (no tax exemption)`;

// ── calls ──────────────────────────────────────────────────────────────────────────────────

/** buyCurve(token, minTokensOut, deadline), call_value = the whole TRX amount (fee included). */
export const frBuyCurveCall = (token: string, minTokensOut: bigint, deadline: bigint) =>
  encodeCall(tronFeeRouterAbi as Abi, "buyCurve", [tronToEvm(token), minTokensOut, deadline]);
/** sellCurve(token, tokensIn, minTrxOut, deadline): tokens approved to the ROUTER; min = net TRX. */
export const frSellCurveCall = (token: string, tokensIn: bigint, minTrxOut: bigint, deadline: bigint) =>
  encodeCall(tronFeeRouterAbi as Abi, "sellCurve", [tronToEvm(token), tokensIn, minTrxOut, deadline]);
/** buyPair(token, minTokensOut, deadline), call_value = the whole TRX amount (fee included). */
export const frBuyPairCall = (token: string, minTokensOut: bigint, deadline: bigint) =>
  encodeCall(tronFeeRouterAbi as Abi, "buyPair", [tronToEvm(token), minTokensOut, deadline]);
/** sellPair(token, tokensIn, minTrxOut, deadline): tokens approved to the ROUTER (they go user ->
 *  pair, never through it); min = net TRX. */
export const frSellPairCall = (token: string, tokensIn: bigint, minTrxOut: bigint, deadline: bigint) =>
  encodeCall(tronFeeRouterAbi as Abi, "sellPair", [tronToEvm(token), tokensIn, minTrxOut, deadline]);
