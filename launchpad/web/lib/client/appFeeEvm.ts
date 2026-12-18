"use client";
// The EVM app-fee transfer for panels that sign outside lib/client/exec.ts's write guard (the Arc
// v4 venue panel). Same rules as exec.ts's payAppFee: one plain ERC-20 transfer of the quote asset
// to the fee wallet, simulated first, sent only AFTER the trade confirmed, and a rejected or failed
// transfer comes back as `error` instead of undoing (or hiding) the trade.
import { erc20Abi, getAddress, type Address } from "viem";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { appFeeRecipientEvmOverride, evmFeeRecipient } from "@/lib/appFee";

const feeRecipientAbi = [{ type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const cache = new Map<string, Address>();

/** The app-fee wallet: the operator override, else `source.feeRecipient()` on chain (a pad or a
 *  launcher: the platform treasury that already collects the on-chain fee). null = no fee. */
export async function appFeeWalletEvm(chainId: number, source: Address | null | undefined): Promise<Address | null> {
  const o = appFeeRecipientEvmOverride();
  if (o) return getAddress(o);
  if (!source) return null;
  const key = `${chainId}:${source.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const r = evmFeeRecipient((await readContract(wagmiConfig, { chainId, address: source, abi: feeRecipientAbi, functionName: "feeRecipient" })) as string);
    if (!r) return null;
    cache.set(key, getAddress(r));
    return getAddress(r);
  } catch {
    return null;
  }
}

export async function transferAppFee(p: { chainId: number; account: Address; asset: Address; to: Address; amount: bigint }): Promise<{ hash?: `0x${string}`; error?: string }> {
  if (p.amount <= 0n) return {};
  try {
    const request = { chainId: p.chainId, account: p.account, address: p.asset, abi: erc20Abi, functionName: "transfer" as const, args: [p.to, p.amount] as const };
    await simulateContract(wagmiConfig, request);
    const hash = await writeContract(wagmiConfig, request);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
    if (rc.status !== "success") return { hash, error: "the fee transfer reverted" };
    return { hash };
  } catch (e) {
    return { error: (e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? "the fee transfer was not sent" };
  }
}
