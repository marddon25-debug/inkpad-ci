"use client";
import { type Address } from "viem";
import { writeContract, waitForTransactionReceipt, switchChain, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import type { Approval, ApprovalScan } from "@/lib/approvalTypes";

export type { Approval, ApprovalScan };

const approveAbi = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

export async function fetchApprovals(chain: string, address: string): Promise<ApprovalScan> {
  const r = await fetch(withBase(`/api/approvals?chain=${chain}&address=${address}`), { cache: "no-store" });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j as ApprovalScan;
}

/** Revoke one approval: set the spender's allowance on this token to 0.
 *  This is a normal ERC-20 `approve(spender, 0)` from the user's own wallet - it moves no
 *  funds and cannot be used to take anything. The wallet confirms it, as with any tx. */
export async function revokeApproval(chainKey: string, token: string, spender: string): Promise<`0x${string}`> {
  const chain = getChain(chainKey);
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the wallet that granted the approval.");
  // The approval lives on ONE chain; signing it from another would revoke nothing.
  if (acct.chainId !== chain.chainId) await switchChain(wagmiConfig, { chainId: chain.chainId });
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId,
    address: token as Address,
    abi: approveAbi,
    functionName: "approve",
    args: [spender as Address, 0n],
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}
