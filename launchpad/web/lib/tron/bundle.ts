// Multi-wallet bundle buys (up to 200 wallets) on the UniPad Tron pad. Chain-specific half of
// lib/bundle/plan.ts: the MEASURED per-transaction capacity, the legs' quotes (the pad's curve,
// mirrored in lib/tron/curve.ts), the launch / follow-up calls, the bundler feature gate and the
// receipt read-back. No "@/" imports: scripts/tron-bundle.test.mjs loads it directly.
//
// HOW 200 WALLETS GO OUT ON TRON
//   launch tx   TronLaunchpad.launchAndBuyTrx: the token is created and up to 50 legs (the pad's
//               own cap, `n > 50` reverts BadSplit) buy for fresh wallets in the SAME transaction.
//               The creator is the payer: the opening legs pay the BASE creator tax only (never
//               the anti-snipe launch-tax premium), max-buy cannot be armed yet (armMaxBuy needs
//               tokensSold == 0), and nobody can buy in between - the token does not exist before.
//   follow-ups  LaunchBundler.bundleBuyCurveMin, `perChunk` legs each, every chunk RE-QUOTED
//               against live state right before signing, a floor per leg enforced on chain, no
//               leg skipped (a graduated curve reverts the chunk), and the anti-snipe max-buy
//               applied to the chunk's TOTAL as one buy ("maxbuy-tx"). The bundler is the pad's
//               payer: no creator exemption, and follow-ups pay the launch's current tax incl.
//               any launch-tax premium. The app's 0.3% bundle fee (APP_SWAP_FEE_BPS, as on
//               EVM) rides in each chunk's call_value; the bundler pays it to the platform.
//   app fee     the launch tx's opening legs (pad function, no fee argument) pay the same 0.3%
//               as a separate TRX transfer after the launch confirms (lib/tron/appFee.ts).
//
// THE LIMIT THAT BINDS IS CPU TIME, NOT ENERGY (measured 2026-10-15, Nile + mainnet params):
//   getMaxFeeLimit 15,000 TRX at getEnergyFee 100 sun  -> 150M energy per tx: never binds.
//   getMaxCpuTimeOfOneTx 80 ms                          -> binds first. A tx that runs out of
//   time when a block producer executes it FAILS and burns its whole fee_limit, so it needs room.
// Measured on java-tron (TronGrid Nile, contract-creation simulations that deploy the whole stack
// and then run the bundle, under the node's per-tx CPU budget - contracts/tron/script/
// tvm-bundle-proof.mjs): stack deploy + one bundleBuyCurveMin chunk fits at 33 legs, 34 times
// out; each EXTRA stack deploy costs ~5 legs (1 extra: 28 fits, 30 out; 2 extra: 20 fits, 25
// out), so a chunk transaction on its own fits ~38. Stack + launchAndBuyTrx(50) + a 13-leg chunk
// fits (once in 2), 12-15 mostly time out: 50 launch legs ~= 20 chunk legs, ~55-60% of the
// budget. Identical runs flip between fitting and timing out by ~10% (node load).
// MAINNET nodes (same simulations against mainnet state, read-only) are slower: stack + a chunk
// fits 25 legs and always times out at 30, so a chunk on its own fits ~32 there; stack +
// launchAndBuyTrx(50) still fits. perChunk 25 keeps ~22% headroom on mainnet, ~1/3 on Nile.
// Energy (same runs, exact): launch tx 736k + ~72k/leg untaxed, ~88-100k/leg with a creator tax
// (50 legs: 4.33M / 5.13M at 1%); a chunk ~144k/leg incl. the max-buy probe and a 1% tax (25
// legs: 3.61M; the first chunk on a fresh curve 3.76M).
import { decodeEventLog, toFunctionSelector, type Abi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import type { BundleCapacity } from "../bundle/plan";
import { APP_SWAP_FEE_BPS, withAppFeeOnTop } from "../appFee";
import { launchBundlerAbi } from "./abi/launchBundler";
import { tronLaunchpadAbi } from "./abi/tronLaunchpad";
import { tronLaunchTokenAbi } from "./abi/tronLaunchToken";
import { hexToTron, tronToEvm, tronToHex41 } from "./address";
import { quoteBuy, type CurveState } from "./curve";
import { encodeCall, launchParamsTuple, type EncodedCall, type LaunchInput } from "./pad";

/** The pad's own cap on legs in one launchAndBuy (`n > 50` reverts BadSplit). */
export const TRON_LAUNCH_LEGS_MAX = 50;

/** Measured capacity (see the header): the launch tx carries the pad's 50 (~55-60% of the CPU
 *  budget); a follow-up carries 25 of the ~32 (mainnet nodes) to ~38 (Nile) that fit: ~22% to
 *  ~1/3 headroom, since identical runs vary ~10% and an out-of-time tx burns its whole fee limit.
 *  200 wallets = launch (50) + 6 follow-ups; a post-launch bulk buy of 200 = 8 transactions. */
export const TRON_BUNDLE_CAPACITY: BundleCapacity = { atLaunch: TRON_LAUNCH_LEGS_MAX, perChunk: 25 };
/** Follow-ups only, for a chain whose bundler cannot take re-quoted chunks yet. */
export const TRON_LAUNCH_ONLY_CAPACITY: BundleCapacity = { atLaunch: TRON_LAUNCH_LEGS_MAX, perChunk: 0 };

/** The app fee on every follow-up chunk, bps of the TRX the legs spend: the app's 0.3%
 *  (APP_SWAP_FEE_BPS, lib/appFee.ts), the same on every chain. A bundle is the app's product, not
 *  a single curve trade, so it pays the app fee ON TOP of the token's on-chain platform fee (the
 *  owner's rule: "even the bundle"). Passed as `feeBps` to bundleBuyCurveMin (MAX_FEE_BPS 100 since
 *  the 2026-10-17 bundler: the app fee's hard cap). Where a TronFeeRouter is deployed the pages pass
 *  its on-chain rate instead (lib/tron/feeRouter.ts tronAppFeeBps), so one number is charged. */
export const TRON_BUNDLE_FEE_BPS = APP_SWAP_FEE_BPS;
/** Kept for callers of the old name: our own tokens pay the same app fee (no exemption). */
export const TRON_OWN_TOKEN_BUNDLE_FEE_BPS = TRON_BUNDLE_FEE_BPS;
/** The fee_limit cap for bundle transactions (the chain allows 15,000 TRX). */
export const BUNDLE_FEE_CAP_SUN = 3_000n * 1_000_000n;

/** Energy estimates (measured, see the header; rounded up to cover a creator tax) for showing a
 *  cost before simulating. The fee_limit itself always comes from simulating the exact tx. */
export const ENERGY = { launchBase: 736_343, launchLeg: 90_000, chunkBase: 400_000, chunkLeg: 135_000 } as const;
export const launchEnergy = (legs: number) => ENERGY.launchBase + ENERGY.launchLeg * legs;
export const chunkEnergy = (legs: number) => (legs > 0 ? ENERGY.chunkBase + ENERGY.chunkLeg * legs : 0);

// ── burners ─────────────────────────────────────────────────────────────────────────────────

/** A fresh Tron wallet made in this browser: a secp256k1 key (the same key type as TronLink's)
 *  and its T-address. `secret` is the 64-hex private key TronLink's "import private key" takes. */
export function tronBurner(): { address: string; secret: string } {
  const pk = generatePrivateKey();
  return { address: hexToTron(privateKeyToAddress(pk)), secret: pk.slice(2) };
}

// ── quotes ──────────────────────────────────────────────────────────────────────────────────

export interface LegQuotes {
  /** Net tokens each leg's recipient receives, in order. */
  tokens: bigint[];
  /** TRX each leg actually spends (fee included; less than asked only on the graduating leg). */
  spent: bigint[];
  next: CurveState;
  /** Index of the leg that graduates the curve, or -1. */
  graduatesAt: number;
}

/** The legs, one after another, as the pad runs them (each walks the curve up). Throws when a
 *  leg would land on a graduated curve: the chunk would revert, and the launch would skip it. */
export function quoteLegs(s: CurveState, amounts: bigint[], tradeFeeBps: number, taxBps: number): LegQuotes {
  const tokens: bigint[] = [];
  const spent: bigint[] = [];
  let cur = s;
  let graduatesAt = -1;
  amounts.forEach((a, i) => {
    if (cur.graduated) throw new Error(`Wallet ${i + 1} would buy after the curve has graduated: lower the amounts.`);
    const q = quoteBuy(cur, a, tradeFeeBps, taxBps);
    tokens.push(q.tokensOutNet);
    spent.push(q.baseSpent);
    if (q.graduates) graduatesAt = i;
    cur = q.next;
  });
  return { tokens, spent, next: cur, graduatesAt };
}

// ── calls ───────────────────────────────────────────────────────────────────────────────────

export interface BundleLaunchCall {
  call: EncodedCall;
  callValue: bigint;
  functionName: "launchAndBuyTrx" | "launchCurveAndBuyTrx" | "launchAndBuyTrxFee";
}

/** The launch transaction with its opening legs (at most TRON_LAUNCH_LEGS_MAX). call_value =
 *  creation fee + the legs' TRX; whatever a graduation clamp leaves unspent comes back. */
export function launchBundleCall(i: LaunchInput, o: {
  virtualBase: bigint; defaultVirtualBase: bigint; creationFee: bigint; recipients: string[]; amounts: bigint[]; deadline: bigint;
  /** ATOMIC app fee (a pad with `launchAndBuyTrxFee`, 2026-10-17): bps (0-100) of what the legs
   *  spend, paid to the platform in the launch transaction itself; call_value covers it on top and
   *  the pad refunds what the legs did not spend. Undefined = the legacy entry points (no fee). */
  appFeeBps?: number;
}): BundleLaunchCall {
  const n = o.recipients.length;
  if (n === 0 || n !== o.amounts.length) throw new Error("The launch bundle needs one amount per wallet.");
  if (n > TRON_LAUNCH_LEGS_MAX) throw new Error(`The launch transaction takes at most ${TRON_LAUNCH_LEGS_MAX} wallets.`);
  if (o.amounts.some((a) => a <= 0n)) throw new Error("Every wallet needs an amount above zero.");
  const p = launchParamsTuple(i);
  const legs = [o.recipients.map(tronToEvm), o.amounts, o.deadline] as const;
  const callValue = o.creationFee + o.amounts.reduce((a, b) => a + b, 0n);
  const abi = tronLaunchpadAbi as Abi;
  if (o.appFeeBps !== undefined) {
    const bps = o.appFeeBps;
    if (!Number.isInteger(bps) || bps < 0 || bps > 100) throw new Error("internal: the app fee is out of the pad's range (0-1%)");
    const vb = o.virtualBase !== o.defaultVirtualBase ? o.virtualBase : 0n; // 0 = the default curve
    return {
      functionName: "launchAndBuyTrxFee",
      callValue: o.creationFee + withAppFeeOnTop(o.amounts.reduce((a, b) => a + b, 0n), bps),
      call: encodeCall(abi, "launchAndBuyTrxFee", [p, vb, o.recipients.map(tronToEvm), o.amounts, bps, o.deadline]),
    };
  }
  return o.virtualBase !== o.defaultVirtualBase
    ? { functionName: "launchCurveAndBuyTrx", callValue, call: encodeCall(abi, "launchCurveAndBuyTrx", [p, o.virtualBase, ...legs]) }
    : { functionName: "launchAndBuyTrx", callValue, call: encodeCall(abi, "launchAndBuyTrx", [p, ...legs]) };
}

/** One follow-up chunk: `bundleBuyCurveMin` with a floor per leg; call_value = legs + the app
 *  fee on top (the bundler takes `feeBps` of what the legs SPEND and refunds the rest). */
export function chunkCall(token: string, recipients: string[], amounts: bigint[], mins: bigint[], feeBps: number, deadline: bigint): { call: EncodedCall; callValue: bigint } {
  const n = recipients.length;
  if (n === 0 || n !== amounts.length || n !== mins.length) throw new Error("A chunk needs one amount and one minimum per wallet.");
  if (mins.some((m) => m <= 0n)) throw new Error("Every wallet in a chunk needs a minimum above zero.");
  const total = amounts.reduce((a, b) => a + b, 0n);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 100) throw new Error("internal: the bundle fee is out of the bundler's range (0-1%)");
  const callValue = withAppFeeOnTop(total, feeBps);
  return {
    callValue,
    call: encodeCall(launchBundlerAbi as Abi, "bundleBuyCurveMin", [tronToEvm(token), recipients.map(tronToEvm), amounts, mins, feeBps, deadline]),
  };
}

// ── the bundler feature gate ───────────────────────────────────────────────────────────────

/** `bundleBuyCurveMin`'s selector: a bundler deployed before it existed cannot take follow-ups. */
export const BUNDLE_MIN_SELECTOR = toFunctionSelector("bundleBuyCurveMin(address,address[],uint256[],uint256[],uint16,uint256)");

/** Whether contract bytecode dispatches `selector` (a PUSH4 of it in the dispatcher). */
export function codeHasSelector(code: string, selector: string): boolean {
  const c = code.replace(/^0x/, "").toLowerCase();
  const s = selector.replace(/^0x/, "").toLowerCase();
  return c.length > 0 && c.includes(`63${s}`);
}

/** Read the deployed bundler's code (TronGrid /wallet/getcontract) and check for the entry point. */
export async function bundlerHasMin(grid: { post<T>(path: string, body: unknown): Promise<T> }, bundler: string): Promise<boolean> {
  if (!bundler) return false;
  const r = await grid.post<{ bytecode?: string }>("/wallet/getcontract", { value: tronToHex41(bundler), visible: false });
  return codeHasSelector(r.bytecode ?? "", BUNDLE_MIN_SELECTOR);
}

// ── read-back + errors ─────────────────────────────────────────────────────────────────────

/** What each recipient received in a chunk, from the receipt's token Transfer logs (bundler ->
 *  recipient). A recipient with no transfer reads 0. */
export function chunkReceived(logs: { address: string; topics: Hex[]; data: Hex }[], token: string, bundler: string, recipients: string[]): bigint[] {
  const got = new Map<string, bigint>();
  for (const l of logs) {
    if (l.address !== token) continue;
    try {
      const d = decodeEventLog({ abi: tronLaunchTokenAbi as Abi, topics: l.topics as [Hex, ...Hex[]], data: l.data });
      if (d.eventName !== "Transfer") continue;
      const a = d.args as unknown as { from: string; to: string; value: bigint };
      if (hexToTron(a.from) !== bundler) continue;
      const to = hexToTron(a.to);
      got.set(to, (got.get(to) ?? 0n) + a.value);
    } catch { /* not a Transfer */ }
  }
  return recipients.map((r) => got.get(r) ?? 0n);
}

/** The launch tx's opening legs: pad -> recipient Transfer logs. */
export function launchReceived(logs: { address: string; topics: Hex[]; data: Hex }[], token: string, pad: string, recipients: string[]): bigint[] {
  return chunkReceived(logs, token, pad, recipients);
}

/** The bundler's string reverts and the node's CPU timeout, as sentences. */
export function explainBundleError(message: string): string {
  if (/maxbuy-tx/.test(message)) return "The launch's max-buy window is open: one transaction may not buy more than the cap, even spread over many wallets. Lower the amounts or wait for the window to end.";
  if (/floor0/.test(message)) return "Every wallet in a chunk needs a minimum above zero.";
  if (message.trim() === "min") return "A wallet would receive less than its minimum. Nothing was bought; try again.";
  if (/underpaid/.test(message)) return "Not enough TRX was attached for the chunk plus its fee.";
  if (/OutOfTime|CPU timeout/i.test(message)) return "This chunk does not fit Tron's per-transaction CPU time. Use fewer wallets per transaction.";
  return message;
}
