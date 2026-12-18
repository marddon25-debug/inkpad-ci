// Reads and call encoding for the UniPad Tron pad (TronLaunchpad + TronLaunchToken), over
// TronGrid. ABI encoding/decoding is viem's; addresses are 0x 20-byte hex inside the ABI and
// T-addresses everywhere else (converted at the edges, lib/tron/address.ts).
import {
  decodeErrorResult, decodeFunctionResult, encodeFunctionData, getAbiItem, toFunctionSignature, zeroAddress,
  type Abi, type AbiFunction, type Hex,
} from "viem";
import { tronLaunchpadAbi } from "./abi/tronLaunchpad";
import { tronLaunchTokenAbi } from "./abi/tronLaunchToken";
import { sunswapV2RouterAbi } from "./abi/sunswapV2";
import { communityVaultAbi } from "./abi/communityVault";
import { hexToTron, isTronAddress, tronToEvm, tronToHex41 } from "./address";
import { gridMessage, type TronGrid } from "./grid";
import { MAX_LAUNCH_TAX, MAX_LAUNCH_TAX_DURATION, MEME_TAX_CAP, MIN_LOCK, UTILITY_TAX_CAP, type CurveState } from "./curve";

/** The zero address as TronGrid's owner for anonymous view calls. */
export const ANON_OWNER = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb";

export interface EncodedCall {
  /** selector + args, 0x hex (what lands in the transaction's `data`). */
  data: Hex;
  /** Canonical signature, e.g. "buyTrx(address,uint256,uint256)" (TronGrid's function_selector). */
  signature: string;
  /** ABI-encoded args, no selector, no 0x (TronGrid's `parameter`). */
  parameter: string;
  abi: Abi;
  functionName: string;
}

export function encodeCall(abi: Abi, functionName: string, args: readonly unknown[] = []): EncodedCall {
  const data = encodeFunctionData({ abi, functionName, args } as never) as Hex;
  const item = getAbiItem({ abi, name: functionName, args } as never) as AbiFunction | undefined;
  if (!item || item.type !== "function") throw new Error(`No function ${functionName} in the ABI.`);
  return { data, signature: toFunctionSignature(item), parameter: data.slice(10), abi, functionName };
}

// ── Revert reasons ───────────────────────────────────────────────────────────────────────────
const ERROR_ABI = [...tronLaunchpadAbi, ...tronLaunchTokenAbi, ...communityVaultAbi].filter((x) => x.type === "error") as Abi;

const ERROR_TEXT: Record<string, string> = {
  TaxCap: "The tax is above this category's cap (2% meme, 6% utility).",
  LtMax: "The anti-snipe launch tax is at most 30%.",
  LtBase: "The launch tax must be at least the base tax.",
  LtWin: "The launch tax lasts at most 7 days.",
  LtDur: "Set the launch tax and its duration together, or neither.",
  BadVBase: "The starting virtual liquidity is outside the pad's bounds or is not a whole number of TRX.",
  BadSplit: "The opening buy is malformed.",
  BaseOnly: "Curve launches pair with TRX only.",
  BadQuote: "That pairing asset is not allowed.",
  NotCurve: "This token is not trading on the curve: it graduated, or it is not a UniPad Tron launch. (This pad launches bonding curves only: a SunSwap v3 pool can't charge the platform fee on sells.)",
  NotV3LP: "That entry point is for V3 launches only.",
  AlreadyGrad: "This curve already graduated.",
  Zero: "Enter an amount above zero.",
  CBase: "The curve cannot pay that much back.",
  Slippage: "The price moved past your slippage limit. Nothing was traded.",
  Expired: "The transaction's deadline passed before it landed. Try again.",
  MaxBuy: "This launch caps the size of each buy right now. Buy less.",
  TrxShort: "Not enough TRX was attached for the launch fee plus the buy.",
  TrxSend: "The pad could not pay TRX out to this address.",
  NotWtrx: "The pad refuses TRX from anyone but WTRX.",
  MaxSell: "This token caps the size of each sell right now. Sell less.",
  MaxWallet: "This token caps how much one wallet may hold right now.",
  NotAllowlisted: "This token is allowlist-only right now, and this wallet is not on the list.",
  ERC20InsufficientBalance: "Your token balance is too low for that.",
  ERC20InsufficientAllowance: "The token approval is too small for that. Approve again.",
  SafeERC20FailedOperation: "A token transfer inside the trade failed.",
  ReentrancyGuardReentrantCall: "Re-entrant call refused.",
  Cfg: "The pad's configuration check failed.",
  BadProof: "This wallet's snapshot proof does not match the vault's root for that epoch.",
  BadEpoch: "That reward epoch does not exist.",
  NothingToClaim: "Nothing is left to claim for this wallet in that epoch.",
  BrokenTransfer: "That token's transfer() misreports success (Tron USDT), so the pad refuses it as a pairing asset.",
};

/** A readable sentence for revert data (custom error / Error(string)) and TronGrid's message. */
export function explainRevert(data: string | undefined, message?: string): string {
  const hex = (data ?? "").replace(/^0x/, "");
  if (hex.length >= 8) {
    try {
      const d = decodeErrorResult({ abi: ERROR_ABI, data: `0x${hex}` as Hex });
      if (d.errorName === "Error") return String((d.args as unknown[])?.[0] ?? "Reverted.");
      return ERROR_TEXT[d.errorName] ?? `The contract refused it (${d.errorName}).`;
    } catch { /* unknown selector */ }
  }
  const m = gridMessage(message);
  if (/balance is not sufficient|balance is insufficient|not enough balance/i.test(m)) return "Your TRX balance is too low for this transaction (amount plus fees).";
  if (/account.*not exist|does not exist/i.test(m)) return "This account is not activated on chain yet: send it some TRX first.";
  if (/OUT_OF_ENERGY|out of energy/i.test(m)) return "The transaction ran out of energy (fee limit too low).";
  return m ? `The contract refused it (${m}).` : "The contract refused it.";
}

export class TronCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TronCallError";
  }
}

// ── Constant (view / simulated) calls ───────────────────────────────────────────────────────

export interface ConstantResult {
  ok: boolean;
  /** Return data (0x hex); revert data when !ok. */
  result: Hex;
  energyUsed: number;
  revert?: string;
}

interface ConstantResponse {
  result?: { result?: boolean; code?: string; message?: string };
  energy_used?: number;
  constant_result?: string[];
  transaction?: { ret?: { ret?: string }[] };
  Error?: string;
}

/** POST /wallet/triggerconstantcontract. `owner` matters for simulations (msg.sender, balance). */
export async function triggerConstant(grid: TronGrid, p: { contract: string; call: EncodedCall; owner?: string; callValue?: bigint }): Promise<ConstantResult> {
  const body: Record<string, unknown> = {
    owner_address: tronToHex41(p.owner ?? ANON_OWNER),
    contract_address: tronToHex41(p.contract),
    function_selector: p.call.signature,
    parameter: p.call.parameter,
    visible: false,
  };
  if (p.callValue && p.callValue > 0n) body.call_value = Number(p.callValue);
  const r = await grid.post<ConstantResponse>("/wallet/triggerconstantcontract", body);
  if (r.Error) throw new TronCallError(`TronGrid: ${r.Error}`);
  const out = (r.constant_result?.[0] ?? "").replace(/^0x/, "");
  const failed = r.transaction?.ret?.[0]?.ret === "FAILED" || (!!r.result && r.result.result !== true);
  const energyUsed = Number(r.energy_used ?? 0);
  if (failed) return { ok: false, result: `0x${out}` as Hex, energyUsed, revert: explainRevert(out, r.result?.message) };
  return { ok: true, result: `0x${out}` as Hex, energyUsed };
}

/** A view call, decoded. Throws TronCallError with the revert sentence. */
export async function readView<T = unknown>(grid: TronGrid, contract: string, abi: Abi, functionName: string, args: readonly unknown[] = [], owner?: string): Promise<T> {
  const call = encodeCall(abi, functionName, args);
  const r = await triggerConstant(grid, { contract, call, owner });
  if (!r.ok) throw new TronCallError(r.revert ?? "Reverted.");
  if (r.result === "0x") throw new TronCallError(`${functionName} returned nothing: is ${contract} the right contract on this network?`);
  return decodeFunctionResult({ abi, functionName, data: r.result } as never) as T;
}

// ── Pad reads ───────────────────────────────────────────────────────────────────────────────

export interface PadInfo {
  creationFee: bigint;
  /** Pad v3.2: the PLATFORM FEE a launch opened now is stamped with (curve AND SunSwap v2 pair),
   *  0..6%. Each launch keeps its own rate (`readPlatformFeeBps`), which can only ever go down. */
  tradeFeeBps: number;
  /** Pad v3.2: V3LP launches (and the v3 curve venue) are refused - see TRON_V3LP_OFF_REASON. */
  v3lpOff: boolean;
  minVirtualBase: bigint;
  maxVirtualBase: bigint;
  vbaseUnit: bigint;
  defaultVirtualBase: bigint;
  feeRecipient: string;
}

const padCache = new Map<string, { at: number; v: PadInfo }>();

/** The pad's launch economics (sequential: the throttle allows 3/s). Cached a minute. */
export async function readPadInfo(grid: TronGrid, pad: string): Promise<PadInfo> {
  const key = `${grid.fullHost}|${pad}`;
  const hit = padCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const r = <T>(fn: string) => readView<T>(grid, pad, tronLaunchpadAbi as Abi, fn);
  const v: PadInfo = {
    creationFee: await r<bigint>("creationFee"),
    tradeFeeBps: Number(await r<number>("tradeFeeBps")),
    // A pre-v3.2 pad has no such view: read as "V3LP not refused by the pad" (still not offered here).
    v3lpOff: await r<boolean>("v3lpOff").catch(() => false),
    minVirtualBase: await r<bigint>("MIN_CURVE_VIRTUAL_BASE"),
    maxVirtualBase: await r<bigint>("MAX_CURVE_VIRTUAL_BASE"),
    vbaseUnit: await r<bigint>("VBASE_UNIT"),
    defaultVirtualBase: await r<bigint>("CURVE_VIRTUAL_BASE"),
    feeRecipient: hexToTron(await r<string>("feeRecipient")),
  };
  padCache.set(key, { at: Date.now(), v });
  return v;
}

export async function readCurveState(grid: TronGrid, pad: string, token: string): Promise<CurveState> {
  const [virtualBase, virtualToken, realBase, tokensSold, gradTarget, graduated] = await readView<readonly [bigint, bigint, bigint, bigint, bigint, boolean]>(
    grid, pad, tronLaunchpadAbi as Abi, "curveState", [tronToEvm(token)]);
  return { virtualBase, virtualToken, realBase, tokensSold, gradTarget, graduated };
}

export interface LaunchView {
  mode: number; // 0 V3LP, 1 CURVE
  category: number; // 0 MEME, 1 UTILITY
  lpMode: number; // 0 LOCK, 1 BURN
  quote: string;
  baseTaxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  unlockTime: bigint;
  graduated: boolean;
  gradV2: boolean;
  /** The SunSwap pair (v2 venue) or v3 pool; claimed at launch, only trading after graduation. */
  pool: string;
  virtualBase: bigint;
  virtualToken: bigint;
  realBase: bigint;
  vault: string;
}

export async function readLaunch(grid: TronGrid, pad: string, token: string): Promise<LaunchView> {
  const v = await readView<Record<string, unknown>>(grid, pad, tronLaunchpadAbi as Abi, "getLaunch", [tronToEvm(token)]);
  return {
    mode: Number(v.mode), category: Number(v.category), lpMode: Number(v.lpMode), quote: hexToTron(String(v.quote)),
    baseTaxBps: Number(v.baseTaxBps), launchTaxBps: Number(v.launchTaxBps), launchTaxDuration: Number(v.launchTaxDuration),
    unlockTime: BigInt(v.unlockTime as bigint), graduated: !!v.graduated, gradV2: !!v.gradV2, pool: hexToTron(String(v.pool)),
    virtualBase: v.virtualBase as bigint, virtualToken: v.virtualToken as bigint, realBase: v.realBase as bigint, vault: hexToTron(String(v.vault)),
  };
}

export interface TokenMeta {
  name: string;
  symbol: string;
  metadataURI: string;
  totalSupply: bigint;
  creator: string;
  launchTime: number;
}

export async function readTokenMeta(grid: TronGrid, token: string): Promise<TokenMeta> {
  const r = <T>(fn: string) => readView<T>(grid, token, tronLaunchTokenAbi as Abi, fn);
  return {
    name: await r<string>("name"),
    symbol: await r<string>("symbol"),
    metadataURI: await r<string>("metadataURI"),
    totalSupply: await r<bigint>("totalSupply"),
    creator: hexToTron(await r<string>("creator")),
    launchTime: Number(await r<bigint>("launchTime")),
  };
}

export const readTokenBalance = (grid: TronGrid, token: string, owner: string) =>
  readView<bigint>(grid, token, tronLaunchTokenAbi as Abi, "balanceOf", [tronToEvm(owner)]);

export const readAllowance = (grid: TronGrid, token: string, owner: string, spender: string) =>
  readView<bigint>(grid, token, tronLaunchTokenAbi as Abi, "allowance", [tronToEvm(owner), tronToEvm(spender)]);

/** Token-level fee on pair transfers right now (creator tax + platform fee), bps. */
export const readTotalFeeBps = async (grid: TronGrid, token: string) =>
  Number(await readView<number>(grid, token, tronLaunchTokenAbi as Abi, "totalFeeBps"));

/** This launch's own on-chain platform fee, bps (pad v3.2: 0..6%, lower-only). The curve charges
 *  it in-contract and the SunSwap v2 pair charges it on the token's transfer hook, on every route. */
export const readPlatformFeeBps = async (grid: TronGrid, token: string) =>
  Number(await readView<number>(grid, token, tronLaunchTokenAbi as Abi, "platformFeeBps"));

/** Contract ceilings (TronLaunchToken.MAX_PLATFORM_FEE_BPS, UTILITY_TAX_CAP): quotes and min-outs
 *  are sized from the token's live rates, which never exceed these. */
export const MAX_PLATFORM_FEE_BPS = 600;
export const MAX_TRADE_FEES_BPS = MAX_PLATFORM_FEE_BPS + UTILITY_TAX_CAP;

const pctText = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** The disclosure on the create and token pages, with the exact on-chain numbers. */
export function feeDisclosure(platformBps: number, creatorBps: number): string {
  return `Every trade of this token pays ${pctText(platformBps)} to the platform and ${pctText(creatorBps)} to the creator, on any app.`;
}

/** Why there is no V3 pool mode on Tron (pad v3.2 refuses it on chain: `setV3lpOff`). */
export const TRON_V3LP_OFF_REASON = "A SunSwap v3 pool can't charge the platform fee on sells, so Tron launches use the bonding curve, which graduates into SunSwap v2.";

export async function quoteBuyOnChain(grid: TronGrid, pad: string, token: string, baseInSun: bigint, owner?: string) {
  const [tokensOutNet, baseSpent, taxTokens] = await readView<readonly [bigint, bigint, bigint]>(
    grid, pad, tronLaunchpadAbi as Abi, "quoteBuy", [tronToEvm(token), baseInSun], owner);
  return { tokensOutNet, baseSpent, taxTokens };
}

export const quoteSellOnChain = (grid: TronGrid, pad: string, token: string, tokensIn: bigint, owner?: string) =>
  readView<bigint>(grid, pad, tronLaunchpadAbi as Abi, "quoteSell", [tronToEvm(token), tokensIn], owner);

/** SunSwap v2 Router02.getAmountsOut over [from, to]; returns the `to` amount. */
export async function routerAmountOut(grid: TronGrid, router: string, amountIn: bigint, from: string, to: string): Promise<bigint> {
  const amounts = await readView<readonly bigint[]>(grid, router, sunswapV2RouterAbi as Abi, "getAmountsOut", [amountIn, [tronToEvm(from), tronToEvm(to)]]);
  return amounts[amounts.length - 1];
}

export const readLaunchCount = async (grid: TronGrid, pad: string) => readView<bigint>(grid, pad, tronLaunchpadAbi as Abi, "launchCount");
export const readTokenAt = async (grid: TronGrid, pad: string, i: bigint) => hexToTron(await readView<string>(grid, pad, tronLaunchpadAbi as Abi, "allTokens", [i]));

// ── Launch parameters ───────────────────────────────────────────────────────────────────────

export const MODE = { V3LP: 0, CURVE: 1 } as const;
export const CATEGORY = { MEME: 0, UTILITY: 1 } as const;
export const LP_MODE = { LOCK: 0, BURN: 1 } as const;

export interface LaunchInput {
  name: string;
  symbol: string;
  metadataURI: string;
  /** 1 = CURVE, the only mode: a SunSwap v3 pool can't charge the platform fee on sells (pad v3.2 refuses V3LP). */
  mode: number;
  category: number;
  taxBps: number;
  lpMode: number;
  launchTaxBps: number;
  /** Seconds. */
  launchTaxDuration: number;
  /** Seconds (LOCK only; the pad floors it to 90 days). */
  lockDuration: number;
}

/** The Solidity `LaunchParams` tuple, in struct order. No fee split (holders/marketing 0). */
export function launchParamsTuple(i: LaunchInput) {
  return {
    name: i.name,
    symbol: i.symbol,
    metadataURI: i.metadataURI,
    mode: i.mode,
    category: i.category,
    taxBps: i.taxBps,
    lpMode: i.lpMode,
    launchTaxBps: i.launchTaxBps,
    launchTaxDuration: i.launchTaxDuration,
    quote: zeroAddress,
    lockDuration: i.lockDuration,
    holdersBps: 0,
    marketingBps: 0,
    marketing: zeroAddress,
  };
}

/** The pad's `_doLaunch` / `_customVBase` checks, as sentences ("" = fine). */
export function launchProblem(i: LaunchInput, vb: bigint, pad: Pick<PadInfo, "minVirtualBase" | "maxVirtualBase" | "vbaseUnit"> | null): string {
  const cap = i.category === CATEGORY.UTILITY ? UTILITY_TAX_CAP : MEME_TAX_CAP;
  if (i.mode !== MODE.CURVE) return "Only curve launches are offered on Tron for now.";
  if (!Number.isInteger(i.taxBps) || i.taxBps < 0 || i.taxBps > cap) return `The tax is at most ${cap / 100}% for a ${i.category === CATEGORY.UTILITY ? "utility" : "meme"} token.`;
  if (!Number.isInteger(i.launchTaxBps) || i.launchTaxBps < 0 || i.launchTaxBps > MAX_LAUNCH_TAX) return "The anti-snipe launch tax is at most 30%.";
  if (i.launchTaxBps !== 0 && i.launchTaxBps < i.taxBps) return "The launch tax must be at least the base tax.";
  if (!Number.isInteger(i.launchTaxDuration) || i.launchTaxDuration < 0 || i.launchTaxDuration > MAX_LAUNCH_TAX_DURATION) return "The launch tax lasts at most 7 days.";
  if ((i.launchTaxBps > i.taxBps) !== (i.launchTaxDuration > 0)) return "Set the launch tax and how long it lasts together, or neither.";
  if (i.lpMode === LP_MODE.LOCK && i.lockDuration < MIN_LOCK) return "A locked LP stays locked at least 90 days.";
  if (pad) {
    if (vb < pad.minVirtualBase) return `The starting virtual liquidity is at least ${(pad.minVirtualBase / 1_000_000n).toLocaleString("en-US")} TRX.`;
    if (vb > pad.maxVirtualBase) return `The starting virtual liquidity is at most ${(pad.maxVirtualBase / 1_000_000n).toLocaleString("en-US")} TRX.`;
    if (pad.vbaseUnit > 0n && vb % pad.vbaseUnit !== 0n) return "The starting virtual liquidity must be a whole number of TRX.";
  }
  return "";
}

export interface LaunchCall {
  call: EncodedCall;
  callValue: bigint;
  functionName: "launchTrx" | "launchCurveTrx" | "launchAndBuyTrx" | "launchCurveAndBuyTrx" | "launchAndBuyTrxFee";
}

/** Picks the entry point: the default curve uses launchTrx / launchAndBuyTrx (no CurveConfigured
 *  event, identical numbers); any other virtual base the `Curve` variants. The opening buy goes
 *  to the creator in the same transaction. call_value = creation fee + opening buy (sun). */
export function buildLaunchCall(i: LaunchInput, o: { virtualBase: bigint; defaultVirtualBase: bigint; creationFee: bigint; creator: string; openingBuySun: bigint; deadline: bigint; appFeeBps?: number }): LaunchCall {
  const p = launchParamsTuple(i);
  const custom = o.virtualBase !== o.defaultVirtualBase;
  const abi = tronLaunchpadAbi as Abi;
  const callValue = o.creationFee + o.openingBuySun;
  // ATOMIC app fee on the opening buy (pad `launchAndBuyTrxFee`): bps of what it spends, on top,
  // in the launch transaction itself (unspent value comes back as TRX).
  if (o.openingBuySun > 0n && o.appFeeBps !== undefined) {
    const bps = o.appFeeBps;
    if (!Number.isInteger(bps) || bps < 0 || bps > 100) throw new Error("internal: the app fee is out of the pad's range (0-1%)");
    return {
      functionName: "launchAndBuyTrxFee",
      callValue: callValue + (o.openingBuySun * BigInt(bps)) / 10000n,
      call: encodeCall(abi, "launchAndBuyTrxFee", [p, custom ? o.virtualBase : 0n, [tronToEvm(o.creator)], [o.openingBuySun], bps, o.deadline]),
    };
  }
  if (o.openingBuySun > 0n) {
    const legs = [[tronToEvm(o.creator)], [o.openingBuySun], o.deadline] as const;
    return custom
      ? { functionName: "launchCurveAndBuyTrx", callValue, call: encodeCall(abi, "launchCurveAndBuyTrx", [p, o.virtualBase, ...legs]) }
      : { functionName: "launchAndBuyTrx", callValue, call: encodeCall(abi, "launchAndBuyTrx", [p, ...legs]) };
  }
  return custom
    ? { functionName: "launchCurveTrx", callValue, call: encodeCall(abi, "launchCurveTrx", [p, o.virtualBase]) }
    : { functionName: "launchTrx", callValue, call: encodeCall(abi, "launchTrx", [p]) };
}

export const buyTrxCall = (token: string, minTokensOut: bigint, deadline: bigint) =>
  encodeCall(tronLaunchpadAbi as Abi, "buyTrx", [tronToEvm(token), minTokensOut, deadline]);
export const sellTrxCall = (token: string, tokensIn: bigint, minBaseOut: bigint, deadline: bigint) =>
  encodeCall(tronLaunchpadAbi as Abi, "sellTrx", [tronToEvm(token), tokensIn, minBaseOut, deadline]);
export const approveCall = (spender: string, amount: bigint) =>
  encodeCall(tronLaunchTokenAbi as Abi, "approve", [tronToEvm(spender), amount]);
export const routerBuyCall = (wtrx: string, token: string, minOut: bigint, to: string, deadline: bigint) =>
  encodeCall(sunswapV2RouterAbi as Abi, "swapExactETHForTokensSupportingFeeOnTransferTokens", [minOut, [tronToEvm(wtrx), tronToEvm(token)], tronToEvm(to), deadline]);
export const routerSellCall = (wtrx: string, token: string, amountIn: bigint, minOut: bigint, to: string, deadline: bigint) =>
  encodeCall(sunswapV2RouterAbi as Abi, "swapExactTokensForETHSupportingFeeOnTransferTokens", [amountIn, minOut, [tronToEvm(token), tronToEvm(wtrx)], tronToEvm(to), deadline]);

/** A deadline `secs` from now, in TVM block.timestamp units (seconds). */
export const deadlineIn = (secs = 300) => BigInt(Math.floor(Date.now() / 1000) + secs);


/** TRX balance (sun) from GET /v1/accounts/{addr}; an unactivated account reads as 0. */
export async function readTrxBalance(grid: TronGrid, owner: string): Promise<bigint> {
  if (!isTronAddress(owner)) throw new Error("Not a Tron address.");
  const r = await grid.get<{ data?: { balance?: number | string }[]; success?: boolean }>(`/v1/accounts/${owner}`);
  return BigInt(r.data?.[0]?.balance ?? 0);
}

// ── Creator rights + community rewards ──────────────────────────────────────────────────────
// The pad's admin can move a launch's tax receiver, creator (tax + LP-lock fee rights) and lock
// beneficiary, or hand them to the launch's CommunityVault, which pays holders per epoch against
// a merkle snapshot (lib/tron/merkle.ts). A reassigned LP lock becomes locked forever.

export const RIGHTS_MODE = ["CREATOR", "REASSIGNED", "COMMUNITY"] as const;
export type RightsMode = (typeof RIGHTS_MODE)[number] | "UNKNOWN";

export interface Rights {
  taxReceiver: string;
  lockBeneficiary: string;
  mode: RightsMode;
  /** CommunityVault ("" = none). */
  community: string;
  epochs: number;
}

export function decodeRights(v: readonly [string, string, number | bigint, string, bigint]): Rights {
  const community = hexToTron(v[3]);
  return {
    taxReceiver: hexToTron(v[0]),
    lockBeneficiary: hexToTron(v[1]),
    mode: RIGHTS_MODE[Number(v[2])] ?? "UNKNOWN",
    community: community === ANON_OWNER ? "" : community,
    epochs: Number(v[4]),
  };
}

export async function readRights(grid: TronGrid, pad: string, token: string): Promise<Rights> {
  return decodeRights(await readView<readonly [string, string, number, string, bigint]>(grid, pad, tronLaunchpadAbi as Abi, "rightsOf", [tronToEvm(token)]));
}

export interface EpochInfo {
  root: Hex;
  totalWeight: bigint;
  snapshotRef: Hex;
  openedAt: number;
  /** [launch token, quote (WTRX)] */
  accrued: [bigint, bigint];
  paid: [bigint, bigint];
}

export async function readEpochInfo(grid: TronGrid, vault: string, epoch: number): Promise<EpochInfo> {
  const r = await readView<readonly [Hex, bigint, Hex, bigint, readonly [bigint, bigint], readonly [bigint, bigint]]>(grid, vault, communityVaultAbi as Abi, "epochInfo", [BigInt(epoch)]);
  return { root: r[0], totalWeight: r[1], snapshotRef: r[2], openedAt: Number(r[3]), accrued: [r[4][0], r[4][1]], paid: [r[5][0], r[5][1]] };
}

/** [launch token, quote (WTRX)] still owed to `holder` for `epoch` at `weight`. */
export async function readClaimable(grid: TronGrid, vault: string, epoch: number, holder: string, weight: bigint): Promise<[bigint, bigint]> {
  const r = await readView<readonly [bigint, bigint]>(grid, vault, communityVaultAbi as Abi, "claimable", [BigInt(epoch), tronToEvm(holder), weight]);
  return [r[0], r[1]];
}

export async function readClaimed(grid: TronGrid, vault: string, epoch: number, holder: string): Promise<[bigint, bigint]> {
  const r = await readView<readonly [bigint, bigint]>(grid, vault, communityVaultAbi as Abi, "claimed", [BigInt(epoch), tronToEvm(holder)]);
  return [r[0], r[1]];
}

/** CommunityVault.claim: anyone may submit; it always pays `holder`. */
export const communityClaimCall = (epoch: number, holder: string, weight: bigint, proof: readonly Hex[]) =>
  encodeCall(communityVaultAbi as Abi, "claim", [BigInt(epoch), tronToEvm(holder), weight, proof]);

/** Shown on the create page's confirm step, verbatim. */
export const RIGHTS_DISCLOSURE = "The platform can reassign this token's creator rewards and tax receiver (e.g. to the community)";
