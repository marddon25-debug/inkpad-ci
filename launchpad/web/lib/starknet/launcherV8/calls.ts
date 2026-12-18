// STARKPad launcher v8: the ONE multicall of each action, built only from ./abi (entry points and layouts live there).
// The server builds the same calls from a fresh chain read and dry-runs them; the browser rebuilds them from the plan's
// inputs and signs only when both are identical (sameCalls). Pure.
import { UDC } from "../constants";
import { hexFelt, u256, type SnCall } from "../encode";
import {
  EP, addrArg, boolArg, call, idArg, launchCalldata, split4Calldata, tokenCtorCalldata, u16Arg,
  type LaunchParams, type OpeningBuy, type Split4, type TokenCtor,
} from "./abi";
import type { ActionId } from "./rules";

/** Everything a launch multicall is made of (the plan's `inputs`; bigints as decimal strings on the wire). */
export interface LaunchInputs {
  tokenClass: string; salt: string; token: string; locker: string; quote: string;
  ctor: TokenCtor; params: LaunchParams; opening: OpeningBuy[];
  appFee: { to: string; amount: bigint } | null;
}

/**
 * The launch, ONE transaction: deploy the token (whole supply to the creator), hand the supply to the locker, approve the
 * opening buys' STRK, `launch` (reserve airdrop, pool, opening bundle, windows), then STARKPad's app bundle fee when
 * there is one. Any step failing reverts everything.
 */
export function launchCallsV8(i: LaunchInputs): SnCall[] {
  const ctor = tokenCtorCalldata(i.ctor);
  const calls: SnCall[] = [{ contract_address: UDC, entry_point: EP.udcDeploy, calldata: [hexFelt(BigInt(i.tokenClass)), hexFelt(BigInt(i.salt)), "0x1", hexFelt(ctor.length), ...ctor] }];
  calls.push(call(i.token, EP.transfer, [addrArg(i.locker), ...u256(i.ctor.supply)]));
  const legsQuote = i.opening.reduce((s, o) => s + o.quoteIn, 0n);
  if (legsQuote > 0n) calls.push(call(i.quote, EP.approve, [addrArg(i.locker), ...u256(legsQuote)]));
  calls.push(call(i.locker, EP.launch, launchCalldata(i.params, i.opening)));
  if (i.appFee && i.appFee.amount > 0n) calls.push(call(i.quote, EP.transfer, [addrArg(i.appFee.to), ...u256(i.appFee.amount)]));
  return calls;
}

/** What an action needs besides the launch: the locker, launch id, token, marketing wallet. */
export interface ActionTarget { locker: string; id: string; token: string; marketingWallet: string }
export type ActionArg = { bps?: number; wallet?: string; split?: Split4; burn?: boolean };

/** The ONE multicall of a dashboard action, or null when the argument is missing. */
export function actionCalls(t: ActionTarget, id: ActionId, arg: ActionArg = {}): SnCall[] | null {
  const lid = idArg(BigInt(t.id));
  switch (id) {
    case "claim": return [call(t.locker, EP.collect, [lid]), call(t.token, EP.claimTax)];
    case "payMarketing": return t.marketingWallet ? [call(t.locker, EP.claimMarketing, [lid, addrArg(t.marketingWallet)])] : null;
    case "buyback": return [call(t.locker, EP.collect, [lid]), call(t.locker, EP.buyback, [lid])];
    case "burnTreasury": return [call(t.locker, EP.burnTreasury, [lid])];
    case "setBurn": return typeof arg.burn === "boolean" ? [call(t.locker, EP.setBuybackBurn, [lid, boolArg(arg.burn)])] : null;
    case "lowerTax": return arg.bps === undefined ? null : [call(t.token, EP.lowerBuyTax, [u16Arg(arg.bps)])];
    case "raiseTax": return arg.bps === undefined ? null : [call(t.token, EP.scheduleBuyTax, [u16Arg(arg.bps)])];
    case "cancelTax": return [call(t.token, EP.cancelBuyTax)];
    case "openMaxWallet": return [call(t.token, EP.openMaxWallet)];
    case "proposeSplit": return arg.split ? [call(t.locker, EP.proposeSplit, [lid, ...split4Calldata(arg.split)])] : null;
    case "applySplit": return [call(t.locker, EP.applySplit, [lid])];
    case "cancelSplit": return [call(t.locker, EP.cancelSplit, [lid])];
    case "proposeMarketing": return arg.wallet ? [call(t.locker, EP.proposeMarketing, [lid, addrArg(arg.wallet)])] : null;
    case "applyMarketing": return [call(t.locker, EP.applyMarketing, [lid])];
    case "cancelMarketing": return [call(t.locker, EP.cancelMarketing, [lid])];
    case "flushSnipe": return [call(t.token, EP.flushSnipe)];
  }
}

/** The browser's check on what the server dry-ran: exactly the calls this page built itself. null = same. */
export function sameCalls(expected: readonly SnCall[] | null, got: unknown): string | null {
  const DIFF = "The server returned a different transaction. Nothing was sent.";
  if (!expected || !expected.length) return "This action isn't available on this launch.";
  if (!Array.isArray(got) || got.length !== expected.length) return DIFF;
  const eq = (x: unknown, y: string) => { try { return BigInt(String(x)) === BigInt(y); } catch { return false; } };
  return expected.every((e, k) => {
    const c = got[k] as Partial<SnCall> | null;
    return !!c && eq(c.contract_address, e.contract_address) && c.entry_point === e.entry_point && Array.isArray(c.calldata) && c.calldata.length === e.calldata.length && c.calldata.every((x, j) => eq(x, e.calldata[j]));
  }) ? null : DIFF;
}

// ---- wire (JSON) form of the launch inputs ---------------------------------------------------------------------------
type Wire<T> = T extends bigint ? string : T extends readonly (infer U)[] ? Wire<U>[] : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
export type LaunchInputsWire = Wire<LaunchInputs>;
const big = (v: unknown) => BigInt(String(v));
export function inputsToWire(i: LaunchInputs): LaunchInputsWire {
  return JSON.parse(JSON.stringify(i, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) as LaunchInputsWire;
}
export function inputsFromWire(w: LaunchInputsWire): LaunchInputs {
  return {
    ...w,
    ctor: { ...w.ctor, supply: big(w.ctor.supply), tiers: w.ctor.tiers.map((r) => ({ ...r, fromMcap: big(r.fromMcap) })) },
    params: { ...w.params, fee: big(w.params.fee), reserve: w.params.reserve.map((r) => ({ to: r.to, amount: big(r.amount) })) },
    opening: w.opening.map((o) => ({ recipient: o.recipient, quoteIn: big(o.quoteIn), minOut: big(o.minOut) })),
    appFee: w.appFee ? { to: w.appFee.to, amount: big(w.appFee.amount) } : null,
  } as LaunchInputs;
}

/**
 * The browser's check that the server's launch inputs are what the user filled in and the v8 contracts it knows
 * (never the server's word for them): null = they match, else the sentence shown (nothing is signed).
 */
export function inputsProblem(i: LaunchInputs, d: { name: string; symbol: string; supplyTokens: number; poolTaxBps: number; buyTaxBps: number; buyTaxMaxBps: number; buyTaxMktBps: number; snipeBps: number; snipeSecs: number; whitelist: string[]; split: Split4; marketingWallet: string; bundle: { to: string; quoteIn: string }[] }, drops: readonly { to: string; amount: bigint }[], creator: string, known: { locker: string; tokenClass: string; quote: string }): string | null {
  const eq = (x: string, y: string) => { try { return BigInt(x || "0x0") === BigInt(y || "0x0"); } catch { return false; } };
  const c = i.ctor, p = i.params;
  const strk = (s: string) => { const t = String(s).trim(); if (!/^\d+(\.\d{0,18})?$/.test(t)) return -1n; const [a, f = ""] = t.split("."); return BigInt(a) * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0"); };
  const wl = d.whitelist.filter((x) => x.trim());
  const ok =
    eq(i.locker, known.locker) && eq(i.tokenClass, known.tokenClass) && eq(i.quote, known.quote) && eq(p.quote, known.quote) && eq(p.token, i.token) &&
    eq(c.creator, creator) && eq(c.locker, known.locker) && eq(c.rewardToken, known.quote) &&
    c.name === d.name && c.symbol === d.symbol && c.supply === BigInt(Math.floor(d.supplyTokens)) * 10n ** 18n &&
    c.buyTaxBps === d.buyTaxBps && c.buyTaxMaxBps === d.buyTaxMaxBps && c.buyTaxMktBps === d.buyTaxMktBps &&
    c.snipeBps === d.snipeBps && c.snipeSecs === d.snipeSecs && c.protectSecs === 0 &&
    c.whitelist.length === wl.length && c.whitelist.every((w, k) => eq(w, wl[k])) &&
    p.split.holdersBps === d.split.holdersBps && p.split.buybackBps === d.split.buybackBps && p.split.marketingBps === d.split.marketingBps && p.split.creatorBps === d.split.creatorBps &&
    eq(p.marketingWallet, d.marketingWallet.trim() || "0x0") && p.taxBps === d.poolTaxBps &&
    p.reserve.length === drops.length && p.reserve.every((r, k) => eq(r.to, drops[k].to) && r.amount === drops[k].amount) &&
    i.opening.length === d.bundle.length && i.opening.every((o, k) => eq(o.recipient, d.bundle[k].to) && o.quoteIn === strk(d.bundle[k].quoteIn) && o.minOut > 0n);
  return ok ? null : "The server's launch doesn't match what you entered. Nothing was sent.";
}
