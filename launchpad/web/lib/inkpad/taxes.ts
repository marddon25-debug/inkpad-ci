"use client";
// The creator tax of a token on Ink: where it waits, and what brings it to the ones it is for.
//
// The tax of a SALE is paid in the pair's coin in the same moment. The tax of a BUY is in the token itself, and the pool's hook
// keeps it until somebody asks for it (`redeemEscrow`). A launch that shares its tax sends it to a rewards contract, which has to
// be asked as well: to share out what it got (`distribute`), then for each holder's part. No page asked the hook, so the tax of
// buys reached nobody (found on 2026-12-22). Each of these calls is open to anybody and pays only the one it is for, so a press
// does all it needs in ONE transaction, through Multicall3 (run on the live contracts with eth_simulateV1: a claim with everything
// before it takes 502,586 gas). Pressed twice, it pays nothing twice. Tested in scripts/inkpad-launchfix.test.mjs.
import { call, estimateGas, readContract, sendTransaction } from "wagmi/actions";
import { decodeFunctionResult, encodeFunctionData, erc20Abi, getAddress, parseAbi, type Abi, type Address, type Hex, type TransactionReceipt } from "viem";
import type { LaunchpadChain } from "@/lib/chains";
import { tokenPad } from "@/lib/client/tokenPad";
import { venueHookOf } from "@/lib/client/v4Venue";
import { wagmiConfig } from "@/lib/wagmi";
import { askWrite } from "./askWallet";
import { INK_CHAIN_ID } from "./nodes";
import { inkSend, type InkSending } from "./sent";
import { telling } from "./tradeStep";

// (a plain number: the wallet library types its networks one by one, and Ink is only in the builds that serve it)
const INK: number = INK_CHAIN_ID;
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const ALL = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
const HOOK = parseAbi([
  "function feesOf(address token) view returns (uint256 platformInToken, uint256 creatorInToken, uint256 platformInQuote, uint256 creatorInQuote, uint256 pendingPlatformToken, uint256 pendingCreatorToken, uint256 pendingPlatformQuote, uint256 pendingCreatorQuote)",
  "function escrowedOfAsset(address recipient, address asset) view returns (uint256)", "function redeemEscrow(address currency, address to) returns (uint256)",
]);
const TOKEN = parseAbi(["function treasury() view returns (address)"]);
const PAD = parseAbi(["function vaultOf(address token) view returns (address)"]);
const VAULT = parseAbi([
  "function token() view returns (address)", "function quote() view returns (address)", "function creator() view returns (address)", "function holdersBps() view returns (uint16)", "function marketingBps() view returns (uint16)",
  "function rewardToken() view returns (address)", "function taxTokenToHolders() view returns (bool)", "function rewardAsset() view returns (address)", "function reservedQuote() view returns (uint256)", "function reservedReward() view returns (uint256)",
  "function withdrawableOf(address) view returns (uint256)", "function rewardWithdrawableOf(address) view returns (uint256)",
  "function distribute()", "function claimFor(address holder) returns (uint256)", "function claimRewardFor(address holder) returns (uint256)", "function setRewardToken(address rt, bool includeTokenTax)",
]);

const none = (a: unknown) => !a || /^0x0{40}$/.test(String(a));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => readContract(wagmiConfig, { chainId: INK_CHAIN_ID, address, abi, functionName, args } as never) as Promise<T>;

/** What of a token's launch says where its tax waits. */
export interface InkTaxed {
  token: Address;
  /** the pair's coin */
  coin: Address;
  /** its pool's hook; null: it has none (still on its curve) */
  hook: Address | null;
  /** the rewards contract of a launch that shares its tax */
  vault: Address | null;
}
const launches = new Map<string, InkTaxed>();
/** null: no pad of this chain launched it. Throws when no node answers. */
export async function inkTaxed(cfg: LaunchpadChain, token: string): Promise<InkTaxed | null> {
  const hit = launches.get(token.toLowerCase());
  if (hit) return hit;
  const pad = await tokenPad(cfg, token);
  if (!pad) return null;
  const l = pad.launch as { mode?: number; graduated?: boolean; pool?: string; quote?: string; vault?: string };
  const hook = l.mode === 1 && !l.graduated ? null : await venueHookOf(INK_CHAIN_ID, pad.wiring.router);
  const t: InkTaxed = {
    token: getAddress(token), coin: getAddress(none(l.quote) ? cfg.contracts.weth : l.quote!),
    hook: hook && same(hook, String(l.pool)) ? getAddress(hook) : null, vault: none(l.vault) ? null : getAddress(l.vault!),
  };
  if (t.hook) launches.set(token.toLowerCase(), t); // (a curve has one from the day it graduates)
  return t;
}

export interface InkWaiting { to: Address; token: bigint; coin: bigint }
/** What the hook keeps of this token's tax: for the one who gets it now, and for `me` where that is somebody else (he got it before,
 *  or he is the platform). The part in the pair's coin is all that waits for him in that coin, from every token of his. Empty:
 *  nothing waits. Throws when no node answers. */
export async function inkTaxWaiting(t: InkTaxed, me?: string): Promise<InkWaiting[]> {
  if (!t.hook) return [];
  const mine = me ? getAddress(me) : null, of = (asset: Address) => (mine ? read<bigint>(t.hook!, HOOK, "escrowedOfAsset", [mine, asset]) : 0n);
  const [to, fees, token, coin] = await Promise.all([read<Address>(t.token, TOKEN, "treasury"), read<readonly bigint[]>(t.hook, HOOK, "feesOf", [t.token]), of(t.token), of(t.coin)]);
  return [{ to: getAddress(to), token: fees[5], coin: fees[7] }, ...(mine && !same(mine, to) ? [{ to: mine, token, coin }] : [])].filter((r) => r.token > 0n || r.coin > 0n);
}

/** One call of a contract, as it goes into the one transaction. */
export interface InkCall { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }
/** What brings `r` out of the hook. */
export const inkCollect = (t: Pick<InkTaxed, "token" | "coin" | "hook">, r: InkWaiting): InkCall[] =>
  (t.hook ? [...(r.token > 0n ? [t.token] : []), ...(r.coin > 0n ? [t.coin] : [])] : []).map((asset) => ({ address: t.hook!, abi: HOOK as Abi, functionName: "redeemEscrow", args: [asset, r.to] }));

const packed = (calls: readonly InkCall[]) => encodeFunctionData({ abi: ALL, functionName: "aggregate3", args: [calls.map((c) => ({ target: c.address, allowFailure: true, callData: encodeFunctionData(c as never) }))] });
/** What each of these calls would answer if `owner` sent them now, one after the other; null: it would be turned back. */
async function wouldDo(owner: Address, calls: readonly InkCall[]): Promise<(Hex | null)[]> {
  const { data } = await call(wagmiConfig, { chainId: INK, account: owner, to: MC3, data: packed(calls) });
  return decodeFunctionResult({ abi: ALL, functionName: "aggregate3", data: data ?? "0x" }).map((r) => (r.success ? r.returnData : null));
}
const askSend = telling(sendTransaction);
/** These calls in one transaction. One that is turned back leaves the others standing: what was paid is in the receipt. The wallet
 *  is not asked when none of them would do anything. */
export async function inkPayOut(owner: Address, calls: readonly InkCall[], tell?: InkSending): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const would = await wouldDo(owner, calls).catch(() => null);
  if (would?.every((x) => x === null)) throw new Error("It cannot be paid out just now. It stays where it is.");
  const one = calls.length === 1, to = one ? calls[0].address : MC3, data = one ? encodeFunctionData(calls[0] as never) : packed(calls);
  // (one that fails inside does not fail the whole, so an estimate may leave too little for the last of them: gas with room, always ours)
  const gas = await estimateGas(wagmiConfig, { chainId: INK, account: owner, to, data }).then((n) => (n * 13n) / 10n + 50_000n, () => 1_200_000n);
  return inkSend(owner, to, () => askSend(wagmiConfig, { chainId: INK, account: owner, to, data, gas }), tell, calls.map((c) => c.address));
}

/** The rewards contract of a launch that shares its tax with holders and a marketing wallet. */
export interface InkVault extends InkTaxed {
  vault: Address; symbol: string; creator: Address; holdersBps: number; marketingBps: number;
  /** holders get their part of the tax of buys too (paid in the token); else that part goes to the creator */
  buysToo: boolean;
  /** he can change that with one call (inkShareBuys) */
  canShareBuys: boolean;
  /** the coin of the holders' second purse, beside the pair's coin; null: there is none */
  second: { address: Address; symbol: string; decimals: number } | null;
  /** still in the hook */
  kept: InkWaiting;
  /** all that is not shared out yet: in the hook and in the rewards contract */
  waiting: { token: bigint; coin: bigint };
  /** what a claim of `me` brings now, with all that waits shared out first: his part as a holder, and the creator's or the
   *  marketing wallet's where he is that (those two have no part as holders). `token`: the token itself, where it is not what the
   *  second purse holds. null: no wallet */
  mine: { coin: bigint; second: bigint; token: bigint } | null;
}
const vaults = new Map<string, { t: InkTaxed; symbol: string }>(), coins = new Map<string, { symbol: string; decimals: number }>();
const coinOf = async (a: Address) => {
  const hit = coins.get(a);
  if (hit) return hit;
  const [symbol, decimals] = await Promise.all([read<string>(a, erc20Abi as Abi, "symbol"), read<number>(a, erc20Abi as Abi, "decimals")]);
  coins.set(a, { symbol, decimals: Number(decimals) });
  return coins.get(a)!;
};
const big = (x: Hex | null | undefined) => (x && x !== "0x" ? BigInt(x.slice(0, 66)) : 0n);

/** Everything the rewards card shows, from one look at the chain (and a second one that runs the claim itself: what the wallet
 *  holds after it and did not before is what it gets, to the last digit). Throws when no node answers. */
export async function inkVault(cfg: LaunchpadChain, vault: Address, me?: string): Promise<InkVault> {
  const key = vault.toLowerCase();
  let f = vaults.get(key);
  if (!f) {
    const [token, coin] = await Promise.all([read<Address>(vault, VAULT, "token"), read<Address>(vault, VAULT, "quote")]);
    const [t, { symbol }] = await Promise.all([inkTaxed(cfg, token), coinOf(getAddress(token))]);
    f = { t: { token: getAddress(token), coin: getAddress(coin), hook: t?.hook ?? null, vault }, symbol };
    if (t?.hook) vaults.set(key, f);
  }
  const { token, coin, hook } = f.t, mine = me ? getAddress(me) : null;
  const v = <T>(functionName: string, ...args: unknown[]) => read<T>(vault, VAULT, functionName, args), my = (fn: string) => (mine ? v<bigint>(fn, mine) : 0n);
  const held = (asset: Address) => read<bigint>(asset, erc20Abi as Abi, "balanceOf", [vault]), kept = (asset: Address) => (hook ? read<bigint>(hook, HOOK, "escrowedOfAsset", [vault, asset]) : 0n);
  const [creator, holdersBps, marketingBps, rewardToken, taxTokenToHolders, rewardAsset, owedCoin, owedSecond, heldToken, heldCoin, keptToken, keptCoin, bookedCoin, bookedSecond] = await Promise.all([
    v<Address>("creator"), v<number>("holdersBps"), v<number>("marketingBps"), v<Address>("rewardToken"), v<boolean>("taxTokenToHolders"), v<Address>("rewardAsset"), v<bigint>("reservedQuote"), v<bigint>("reservedReward"),
    held(token), held(coin), kept(token), kept(coin), my("withdrawableOf"), my("rewardWithdrawableOf"),
  ]);
  // (what is in the second purse stays what it is until it is empty, whatever the creator chooses after it)
  const paid = !none(rewardAsset) ? getAddress(rewardAsset) : none(rewardToken) ? null : getAddress(rewardToken), buysToo = taxTokenToHolders && !none(rewardToken);
  const second = paid ? { address: paid, ...(await coinOf(paid)) } : null;
  const own = (n: bigint) => (n > 0n ? n : 0n);
  const r: InkVault = {
    ...f.t, vault, symbol: f.symbol, creator: getAddress(creator), holdersBps: Number(holdersBps), marketingBps: Number(marketingBps), second, buysToo,
    canShareBuys: Number(holdersBps) > 0 && !buysToo && (none(rewardToken) || same(rewardToken, token)),
    kept: { to: vault, token: keptToken, coin: keptCoin },
    waiting: { token: keptToken + own(heldToken - (paid && same(paid, token) ? owedSecond : 0n)), coin: keptCoin + own(heldCoin - owedCoin) },
    mine: mine ? { coin: bookedCoin, second: bookedSecond, token: 0n } : null,
  };
  if (mine && (r.waiting.token > 0n || r.waiting.coin > 0n)) {
    const own = !!second && same(second.address, token), purse = [coin, token, ...(second && !own ? [second.address] : [])];
    const has = purse.map((a): InkCall => ({ address: a, abi: erc20Abi as Abi, functionName: "balanceOf", args: [mine] }));
    const does = await wouldDo(mine, [...has, ...inkClaim(r, mine), ...has]), came = purse.map((_, i) => big(does.at(i - purse.length)) - big(does[i]));
    r.mine = { coin: came[0], second: own ? came[1] : came[2] ?? 0n, token: own ? 0n : came[1] };
  }
  return r;
}
const ofVault = (r: InkVault, functionName: string, ...args: unknown[]): InkCall => ({ address: r.vault, abi: VAULT as Abi, functionName, args });
/** All that waits, to the creator, the marketing wallet and the holders' purses. */
export const inkShareOut = (r: InkVault): InkCall[] => (r.waiting.token > 0n || r.waiting.coin > 0n ? [...inkCollect(r, r.kept), ofVault(r, "distribute")] : []);
/** A holder's rewards: with what is not shared out yet, from both purses. */
export const inkClaim = (r: InkVault, me: Address): InkCall[] => [...inkShareOut(r), ofVault(r, "claimFor", me), ...(r.second ? [ofVault(r, "claimRewardFor", me)] : [])];

/** What each wallet of a bundle has earned as a holder. It waits in the rewards contract, not in the wallet: a sweep that only moves
 *  what the wallets hold would leave it behind. All that waits is shared out first in the same look, as in the claim itself.
 *  null: this token shares nothing. Throws when no node answers. */
export async function inkEarned(cfg: LaunchpadChain, token: string, wallets: readonly string[]): Promise<{ r: InkVault; due: Map<string, { coin: bigint; second: bigint }> } | null> {
  const t = await inkTaxed(cfg, token);
  if (!t?.vault) return null;
  const r = await inkVault(cfg, t.vault), first = inkShareOut(r), n = r.second ? 2 : 1, due = new Map<string, { coin: bigint; second: bigint }>();
  for (let i = 0; i < wallets.length; i += 100) {
    const some = wallets.slice(i, i + 100);
    const said = (await wouldDo(t.vault, [...first, ...some.flatMap((w) => [ofVault(r, "withdrawableOf", w), ...(r.second ? [ofVault(r, "rewardWithdrawableOf", w)] : [])])])).slice(first.length);
    if (said.some((x) => x === null)) throw new Error("The rewards could not be read.");
    some.forEach((w, k) => due.set(w.toLowerCase(), { coin: big(said[k * n]), second: r.second ? big(said[k * n + 1]) : 0n }));
  }
  return { r, due };
}
/** The claim of one of them, for its own key to sign. (On the live contracts 168,000 gas for both purses, 298,000 more where something
 *  has to be shared out first. A figure of our own for the reason inkPayOut gives.) */
export const inkClaimTx = (r: InkVault, w: Address) => ({ to: MC3, data: packed(inkClaim(r, w)), value: 0n, gas: r.waiting.token > 0n || r.waiting.coin > 0n ? 800_000n : 300_000n });
/** What a wallet's claim was to bring and is in the rewards contract still, once the claim has landed: a call inside it can fail while
 *  the whole stands. (A node that is a block behind is asked again.) */
export async function inkUnclaimed(r: InkVault, w: Address, due: { coin: bigint; second: bigint }): Promise<{ coin: boolean; second: boolean }> {
  for (let i = 0; ; i++) {
    const [coin, second] = await Promise.all([read<bigint>(r.vault, VAULT, "withdrawableOf", [w]), r.second ? read<bigint>(r.vault, VAULT, "rewardWithdrawableOf", [w]) : 0n]);
    const s = { coin: due.coin > 0n && coin >= due.coin, second: due.second > 0n && second >= due.second }; // (what came in since is less than that)
    if ((!s.coin && !s.second) || i >= 4) return s;
    await new Promise((done) => setTimeout(done, 700));
  }
}

/** The rewards contract of a launch that has just landed. A node that is a block behind does not know it yet. null: it has none. */
export async function inkVaultOf(cfg: LaunchpadChain, token: Address): Promise<Address | null> {
  for (let i = 0; i < 12; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 500));
    const a = await read<Address>(getAddress(cfg.contracts.launchpad), PAD, "vaultOf", [token]).catch(() => null);
    if (!none(a)) return getAddress(a!);
  }
  return null;
}
/** The creator's word, once, that the holders' part of the tax of buys is theirs as well: paid in the token, nothing is sold for it.
 *  Without it that part goes to him. (77,633 gas on the live contracts. A figure of our own: a wallet whose node does not know the
 *  contract yet would allow too little.) */
export const inkShareBuys = (owner: Address, v: Pick<InkVault, "vault" | "token">, tell?: InkSending) =>
  inkSend(owner, v.vault, () => askWrite(wagmiConfig, { chainId: INK, account: owner, address: v.vault, abi: VAULT, functionName: "setRewardToken", args: [v.token, true], gas: 150_000n }), tell);
