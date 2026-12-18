"use client";
// After a pool launch that bought for other wallets: send each wallet its share of the tokens the opening buy
// received. The buy itself was inside the launch transaction (nobody could buy ahead of it); this is the hand-over,
// through the multisender that is already deployed. Two wallet prompts: approve, then send. Nothing is reported as
// sent before its success receipt.
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { erc20Abi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { settledAllowance } from "@/lib/client/settledAllowance";
import { INK_AIRDROP_ABI, inkAirdropAddress } from "@/lib/inkpad/airdrop";
import { inkPoolShares, inkSendGuard, type InkSharePlan } from "@/lib/inkpad/pool";

export interface InkDistributed { txHash: `0x${string}`; wallets: number; total: bigint }

const balanceOf = (chainId: number, token: Address, owner: Address) => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });

/** Read what the launch's opening buy received and fix each wallet's share of it. Throws when it cannot be read. */
export async function inkSharePlan(chainId: number, owner: Address, token: Address, ownRaw: bigint, legs: readonly { wallet: string; raw: bigint }[]): Promise<InkSharePlan> {
  // a public node can answer from before the launch's block: read until the bought tokens show
  let received = 0n;
  for (let i = 0; i < 12 && received === 0n; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 500));
    try { received = await balanceOf(chainId, token, owner); } catch { /* read again */ }
  }
  const shares = inkPoolShares(received, ownRaw, legs);
  if (!shares.rows.length) throw new Error("Could not read the tokens your launch bought, so nothing was sent on. They are in your wallet; send them from the Multisender page.");
  return { received, rows: shares.rows, total: shares.total };
}

/** Send a fixed plan: approve the multisender if it is not approved yet, then one send. Safe to call again after a
 *  rejected or failed step: it refuses when tokens have already left the wallet (lib/inkpad/pool.ts inkSendGuard). */
export async function inkSendShares(chainId: number, owner: Address, token: Address, plan: InkSharePlan): Promise<InkDistributed> {
  const air = inkAirdropAddress();
  if (!air) throw new Error("The multisender is not switched on, so the tokens stay in your wallet. Send them from the Multisender page.");
  const guard = inkSendGuard(await balanceOf(chainId, token, owner), plan);
  if (guard) throw new Error(guard);
  const allowance = () => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [owner, air] });
  if ((await allowance()) < plan.total) {
    const h = await writeContract(wagmiConfig, { chainId, account: owner, address: token, abi: erc20Abi, functionName: "approve", args: [air, plan.total] });
    const r = await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId });
    if (r.status !== "success") throw new Error("The approval did not go through, so nothing was sent on. The tokens are in your wallet.");
    if ((await settledAllowance(allowance, plan.total)) < plan.total) throw new Error("The approval is not showing yet, so nothing was sent on. The tokens are in your wallet.");
  }
  const args = [token, plan.rows.map((r) => r.wallet as Address), plan.rows.map((r) => r.amount), plan.total] as const;
  const hash = await writeContract(wagmiConfig, { chainId, account: owner, address: air, abi: INK_AIRDROP_ABI, functionName: "send", args });
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
  if (receipt.status !== "success") throw new Error("The send did not go through. The tokens are still in your wallet.");
  return { txHash: hash, wallets: plan.rows.length, total: plan.total };
}
