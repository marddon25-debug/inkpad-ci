"use client";
// The tab-closed TWAP from the maker's side (lib/twapExecutor.ts has the model): approve Permit2 for the asset being
// spent, give UniTwapExecutor a Permit2 allowance of exactly what the open orders need, sign ONE EIP-712 order, and
// hand it to the server (which re-checks it and lets the keeper run each slice). Cancel and cancel-all are the maker's
// own on-chain transactions; nothing here can be done for them.
import { erc20Abi, getAddress, maxUint256, type Address, type Hex } from "viem";
import { getAccount, readContract, signTypedData, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { ARC_USDC } from "@/lib/cctp";
import { resolveVenue } from "@/lib/client/arcWalletBundle";
import {
  PERMIT2_ABI, PERMIT2_ADDRESS, TWAP_EXECUTOR_ABI, TWAP_EXEC_CHAIN_ID, TWAP_EXEC_ROUTER, TWAP_KEEPER_FEE_BPS, TWAP_ORDER_TYPES,
  fromJson, toJson, twapDomain, twapExecutorAddress, validateTwapOrder, type TwapOnchainRecord, type TwapOrder,
} from "@/lib/twapExecutor";

const CID = TWAP_EXEC_CHAIN_ID;
const MAX160 = (1n << 160n) - 1n;
const nowS = () => Math.floor(Date.now() / 1000);

async function onArc(): Promise<Address> {
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  if (a.chainId !== CID) await switchChain(wagmiConfig, { chainId: CID });
  return getAddress(a.address);
}
async function send(p: Parameters<typeof writeContract>[1]): Promise<Hex> {
  const hash = await writeContract(wagmiConfig, { ...p, chainId: CID } as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: CID, timeout: 120_000 });
  if (rc.status !== "success") throw new Error("The transaction reverted. Nothing changed.");
  return hash;
}

/** Can this token run a tab-closed TWAP? (USDC-quoted, on a venue bound to the executor's fee router.) */
export async function twapOnchainRoute(token: string): Promise<{ venue: Address; quote: Address; tokenDecimals: number; quoteDecimals: number } | { why: string }> {
  if (!twapExecutorAddress()) return { why: "not live yet" };
  try {
    const v = await resolveVenue(getAddress(token));
    if (!v.router || getAddress(v.router) !== TWAP_EXEC_ROUTER) return { why: "this token's venue isn't supported yet" };
    if (getAddress(v.quote) !== getAddress(ARC_USDC)) return { why: "only USDC-quoted tokens for now" };
    const [td, qd] = await Promise.all([
      readContract(wagmiConfig, { chainId: CID, address: getAddress(token), abi: erc20Abi, functionName: "decimals" }),
      readContract(wagmiConfig, { chainId: CID, address: v.quote, abi: erc20Abi, functionName: "decimals" }),
    ]);
    return { venue: v.venue, quote: v.quote, tokenDecimals: Number(td), quoteDecimals: Number(qd) };
  } catch { return { why: "this token isn't on a UniPad Arc launcher" }; }
}

export type PlaceOnchain = { token: Address; venue: Address; quote: Address; sell: boolean; totalIn: bigint; slices: number; intervalS: number; limitPrice: bigint };

/** Approve (if needed), grant the Permit2 allowance, sign, submit. `step` reports progress for the button label. */
export async function placeOnchainTwap(p: PlaceOnchain, step: (s: string) => void = () => {}): Promise<Hex> {
  const executor = twapExecutorAddress();
  if (!executor) throw new Error("Tab-closed TWAP isn't live yet.");
  const maker = await onArc();
  const start = BigInt(nowS() + 45); // time to sign and submit before slice 1 opens
  const order: TwapOrder = {
    maker, token: p.token, quote: p.quote, venue: p.venue, sell: p.sell, totalIn: p.totalIn, slices: p.slices, interval: p.intervalS,
    start, deadline: start + BigInt(p.slices * p.intervalS), limitPrice: p.limitPrice, keeperFeeBps: TWAP_KEEPER_FEE_BPS,
    // time-ordered, so "cancel all" (invalidateNonces at now) voids every order signed before it
    nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
  };
  const bad = validateTwapOrder(order, nowS());
  if (bad) throw new Error(bad);
  const spend = p.sell ? p.token : p.quote;
  const bal = await readContract(wagmiConfig, { chainId: CID, address: spend, abi: erc20Abi, functionName: "balanceOf", args: [maker] });
  if (bal < p.totalIn) throw new Error("The wallet doesn't hold the full total. Slices pull from it as they run, so lower the total or top up first.");
  // 1) the asset -> Permit2 (the standard one-time Permit2 approval; Permit2 itself only pays spenders the maker allows)
  const a20 = await readContract(wagmiConfig, { chainId: CID, address: spend, abi: erc20Abi, functionName: "allowance", args: [maker, PERMIT2_ADDRESS] });
  if (a20 < p.totalIn) { step("Approve Permit2…"); await send({ address: spend, abi: erc20Abi, functionName: "approve", args: [PERMIT2_ADDRESS, maxUint256] }); }
  // 2) Permit2 -> the executor: what is still unspent of a live allowance plus this order's total, never "unlimited",
  //    expiring an hour after this order's deadline (or a later live one's)
  const [amt, exp] = await readContract(wagmiConfig, { chainId: CID, address: PERMIT2_ADDRESS, abi: PERMIT2_ABI, functionName: "allowance", args: [maker, spend, executor] });
  const live = Number(exp) > nowS();
  const want = (live ? BigInt(amt) : 0n) + p.totalIn;
  const until = Math.max(live ? Number(exp) : 0, Number(order.deadline) + 3600);
  step("Allow the TWAP contract…");
  await send({ address: PERMIT2_ADDRESS, abi: PERMIT2_ABI, functionName: "approve", args: [spend, executor, want > MAX160 ? MAX160 : want, until] });
  // 3) the order itself: one signature
  step("Sign the order…");
  const sig = await signTypedData(wagmiConfig, { domain: twapDomain(executor), types: TWAP_ORDER_TYPES, primaryType: "TwapOrder", message: order });
  step("Submitting…");
  let r: Response, j: { hash?: Hex; error?: string } = {};
  // the server re-reads the allowance just approved; a lagging RPC node can still show the old one for a few seconds
  for (let k = 0; ; k++) {
    r = await fetch(withBase("/api/twap/onchain"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ order: toJson(order), sig }) });
    j = (await r.json().catch(() => ({}))) as { hash?: Hex; error?: string };
    if (r.ok || k >= 3 || !/allowance|doesn't hold/i.test(j.error ?? "")) break;
    await new Promise((res) => setTimeout(res, 3000));
  }
  if (!r.ok || !j.hash) throw new Error(j.error || "The order couldn't be stored. Nothing will run; the allowance can be revoked with Cancel all.");
  return j.hash;
}

export type TwapOnchainItem = TwapOnchainRecord & { filledOnChain: number | null };
export async function listOnchainTwaps(maker: string): Promise<TwapOnchainItem[]> {
  const r = await fetch(withBase(`/api/twap/onchain?maker=${encodeURIComponent(maker)}`), { cache: "no-store" });
  if (!r.ok) throw new Error("Couldn't read your tab-closed TWAPs.");
  return ((await r.json()) as { orders: TwapOnchainItem[] }).orders ?? [];
}

/** Cancel one order on chain (the maker's own transaction). Slices already filled stay filled. */
export async function cancelOnchainTwap(rec: TwapOnchainRecord): Promise<Hex> {
  const executor = twapExecutorAddress();
  if (!executor) throw new Error("Tab-closed TWAP isn't live.");
  const maker = await onArc();
  const o = fromJson(rec.order);
  if (o.maker !== maker) throw new Error("Connect the wallet that signed this order.");
  return send({ address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "cancel", args: [o] });
}

/** Void every order this wallet ever signed (invalidateNonces at now) and revoke the executor's Permit2 allowance on
 *  this token and its quote: after this, nothing signed before can pull anything. */
export async function cancelAllOnchainTwaps(token: Address, quote: Address): Promise<void> {
  const executor = twapExecutorAddress();
  if (!executor) throw new Error("Tab-closed TWAP isn't live.");
  await onArc();
  await send({ address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "invalidateNonces", args: [BigInt(Date.now()) * 1000n + 999n] });
  for (const t of [token, quote]) await send({ address: PERMIT2_ADDRESS, abi: PERMIT2_ABI, functionName: "approve", args: [t, executor, 0n, 0] });
}
