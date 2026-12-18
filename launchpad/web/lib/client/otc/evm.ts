"use client";
// OTC desk transactions from the connected EVM wallet: approvals, list, fill, cancel, vesting.
// Raw EIP-1193 through lib/client/evmSend.ts, so the desk works on chains outside the app's wagmi
// list (Arc testnet, Base Sepolia) without a chain table.
import { encodeFunctionData, decodeFunctionResult, decodeErrorResult, type Abi, type Hex } from "viem";
import { ensureChain, waitReceipt } from "@/lib/client/evmSend";
import { UNI_OTC_ABI, ERC20_ABI, NFT_ABI, KIND } from "@/lib/otc/abi";
import type { OtcEvmChain } from "@/lib/otc/config";

type Eip1193 = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> };
type Connector = { getProvider: () => Promise<unknown> } | undefined;
export type Stage = (s: string) => void;

async function provider(connector: Connector, c: OtcEvmChain): Promise<Eip1193> {
  return ensureChain(connector, { chainId: c.chainId, name: c.label, native: c.native.symbol, rpcUrls: c.rpcUrls, explorerTx: `${c.explorer}/tx/{0}` });
}

async function call<T>(p: Eip1193, to: string, abi: Abi, fn: string, args: unknown[]): Promise<T> {
  const data = encodeFunctionData({ abi, functionName: fn, args } as never);
  const r = (await p.request({ method: "eth_call", params: [{ to, data }, "latest"] })) as Hex;
  return decodeFunctionResult({ abi, functionName: fn, data: r } as never) as T;
}

async function send(p: Eip1193, from: string, to: string, data: Hex, value = 0n, onStage?: Stage, label = "Confirm in your wallet…"): Promise<string> {
  onStage?.(label);
  const hash = (await p.request({ method: "eth_sendTransaction", params: [{ from, to, data, ...(value ? { value: "0x" + value.toString(16) } : {}) }] })) as string;
  onStage?.("Waiting for the chain…");
  await waitReceipt(p, hash);
  return hash;
}

const isNative = (a: string) => /^0x0{40}$/i.test(a);

async function approveErc20(p: Eip1193, from: string, token: string, spender: string, amount: bigint, onStage?: Stage) {
  const have = await call<bigint>(p, token, ERC20_ABI, "allowance", [from, spender]);
  if (have >= amount) return;
  await send(p, from, token, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender as Hex, amount] }), 0n, onStage, "Approve the token in your wallet…");
}

async function approveNft(p: Eip1193, from: string, collection: string, spender: string, onStage?: Stage) {
  const ok = await call<boolean>(p, collection, NFT_ABI, "isApprovedForAll", [from, spender]).catch(() => false);
  if (ok) return;
  await send(p, from, collection, encodeFunctionData({ abi: NFT_ABI, functionName: "setApprovalForAll", args: [spender as Hex, true] }), 0n, onStage, "Approve the collection in your wallet…");
}

export interface EvmListInput {
  kind: keyof typeof KIND;
  asset: string;
  assetId: bigint;
  amount: bigint;
  payToken: string;
  price: bigint;
  minFill: bigint;
  partialOk: boolean;
  expiry: number;
  buyerRoot: Hex;
  vestStart: number;
  vestCliff: number;
  vestDuration: number;
  /** Buying conditions, caps in asset units (the contract converts ERC-20 caps to shares). */
  conditions?: OtcConditions;
}

export interface OtcConditions { startTime: number; window: number; maxPerBuyer: bigint; maxPerBuyerWindow: bigint; maxPerWindow: bigint }
export const hasConditions = (c?: OtcConditions) => !!c && (c.startTime > 0 || c.window > 0 || c.maxPerBuyer > 0n);

export async function evmList(connector: Connector, c: OtcEvmChain, from: string, x: EvmListInput, onStage: Stage): Promise<string> {
  const otc = c.otc!.address;
  const p = await provider(connector, c);
  if (x.kind === "ERC20") await approveErc20(p, from, x.asset, otc, x.amount, onStage);
  else if (x.kind === "ERC721" || x.kind === "ERC1155") await approveNft(p, from, x.asset, otc, onStage);
  const params = {
    kind: KIND[x.kind], asset: x.asset as Hex, assetId: x.assetId, amount: x.amount, payToken: x.payToken as Hex, price: x.price,
    minFill: x.minFill, partialOk: x.partialOk, expiry: BigInt(x.expiry), buyerRoot: x.buyerRoot,
    vestStart: BigInt(x.vestStart), vestCliff: BigInt(x.vestCliff), vestDuration: BigInt(x.vestDuration),
  };
  const k = x.conditions;
  const data = hasConditions(k)
    ? encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "listWithConditions", args: [params, { startTime: BigInt(k!.startTime), window: BigInt(k!.window), maxPerBuyer: k!.maxPerBuyer, maxPerBuyerWindow: k!.maxPerBuyerWindow, maxPerWindow: k!.maxPerWindow }] })
    : encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "list", args: [params] });
  return send(p, from, otc, data, 0n, onStage, "Confirm the listing in your wallet…");
}

/** Buys `amount` (listing units: shares for ERC-20, units for 1155, 1 otherwise). */
export async function evmFill(connector: Connector, c: OtcEvmChain, from: string, id: bigint, amount: bigint, payToken: string, proof: Hex[], minOut: bigint, onStage: Stage, referrer?: string): Promise<string> {
  const ref = referrer && /^0x[0-9a-fA-F]{40}$/.test(referrer) && referrer.toLowerCase() !== from.toLowerCase() ? (referrer as Hex) : null;
  const enc = (min: bigint, pay: bigint) => ref
    ? encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "fillWithReferrer", args: [id, amount, pay, min, proof, ref] })
    : encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "fill", args: [id, amount, pay, min, proof] });
  const otc = c.otc!.address;
  const p = await provider(connector, c);
  const [quoted] = await call<readonly [bigint, bigint, bigint]>(p, otc, UNI_OTC_ABI, "quote", [id, amount]);
  // one base unit of headroom: another fill landing first can move the rounded cost by 1 (native
  // excess is refunded by the escrow; an ERC-20 is only pulled for the actual cost)
  const pay = quoted + 1n;
  if (!isNative(payToken)) await approveErc20(p, from, payToken, otc, pay, onStage);
  const value = isNative(payToken) ? pay : 0n;
  // Simulate first: what reaches the buyer is after the token's own transfer tax, so the floor comes
  // from the simulated result (2% under it), never above `minOut` the caller asked for.
  if (minOut > 0n) {
    const sim = enc(0n, pay);
    let r: Hex;
    try {
      r = (await p.request({ method: "eth_call", params: [{ from, to: otc, data: sim, ...(value ? { value: "0x" + value.toString(16) } : {}) }, "latest"] })) as Hex;
    } catch (e) {
      throw new Error(readRevert(e) ?? "This buy would fail on chain. Reload the listing and try again.");
    }
    const [out] = decodeFunctionResult({ abi: UNI_OTC_ABI, functionName: "fill", data: r }) as readonly [bigint, bigint];
    const floor = (out * 98n) / 100n;
    if (floor < minOut) minOut = floor;
  }
  return send(p, from, otc, enc(minOut, pay), value, onStage, "Confirm the purchase in your wallet…");
}

const REVERTS: Record<string, string> = {
  CapExceeded: "Over this listing's buying limit for your wallet.",
  NotStarted: "This sale hasn't opened yet.",
  Expired: "This listing has expired.",
  NotActive: "This listing is closed.",
  NotAllowed: "Your wallet can't buy this listing (a private deal, or your own listing).",
  BadPayment: "The payment didn't arrive in full. Check the pay token's balance and allowance.",
  Slippage: "The price or amount moved. Reload and try again.",
  BadAmount: "That amount can't be bought (below the minimum fill?).",
};

/** The desk's custom error in a failed eth_call, as a sentence. */
function readRevert(e: unknown): string | null {
  const data = (e as { data?: unknown; cause?: { data?: unknown } })?.data ?? (e as { cause?: { data?: unknown } })?.cause?.data;
  const hex = typeof data === "string" ? data : typeof (data as { data?: unknown })?.data === "string" ? (data as { data: string }).data : null;
  if (!hex || !hex.startsWith("0x")) return null;
  try {
    const { errorName } = decodeErrorResult({ abi: UNI_OTC_ABI, data: hex as Hex });
    return REVERTS[errorName] ?? `The desk refused this buy (${errorName}).`;
  } catch {
    return null;
  }
}

export async function evmCancel(connector: Connector, c: OtcEvmChain, from: string, id: bigint, onStage: Stage): Promise<string> {
  const p = await provider(connector, c);
  return send(p, from, c.otc!.address, encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "cancel", args: [id] }), 0n, onStage);
}

export async function evmCreateVest(connector: Connector, c: OtcEvmChain, from: string, token: string, amount: bigint, beneficiary: string, start: number, cliff: number, duration: number, onStage: Stage): Promise<string> {
  const otc = c.otc!.address;
  const p = await provider(connector, c);
  await approveErc20(p, from, token, otc, amount, onStage);
  const data = encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "createVest", args: [token as Hex, amount, beneficiary as Hex, BigInt(start), BigInt(cliff), BigInt(duration)] });
  return send(p, from, otc, data, 0n, onStage, "Confirm the vesting lock in your wallet…");
}

export async function evmRelease(connector: Connector, c: OtcEvmChain, from: string, vestId: bigint, onStage: Stage): Promise<string> {
  const p = await provider(connector, c);
  return send(p, from, c.otc!.address, encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "release", args: [vestId] }), 0n, onStage);
}

/** Claims part of what has vested: `shares` of the vest's claimable shares. */
export async function evmReleasePartial(connector: Connector, c: OtcEvmChain, from: string, vestId: bigint, shares: bigint, onStage: Stage): Promise<string> {
  const p = await provider(connector, c);
  return send(p, from, c.otc!.address, encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "releasePartial", args: [vestId, shares] }), 0n, onStage);
}

export async function evmTransferVest(connector: Connector, c: OtcEvmChain, from: string, vestId: bigint, to: string, onStage: Stage): Promise<string> {
  const p = await provider(connector, c);
  return send(p, from, c.otc!.address, encodeFunctionData({ abi: UNI_OTC_ABI, functionName: "transferVest", args: [vestId, to as Hex] }), 0n, onStage);
}

/** ERC-20 shares a token amount buys right now (rounded down), for partial fills. */
export async function evmSharesFor(connector: Connector, c: OtcEvmChain, token: string, tokens: bigint): Promise<bigint> {
  const p = await provider(connector, c);
  return call<bigint>(p, c.otc!.address, UNI_OTC_ABI, "tokensToShares", [token, tokens]);
}
