"use client";
import { parseEther, parseUnits, type Address } from "viem";
import { sendTransaction, writeContract, waitForTransactionReceipt, switchChain, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import type { KycFields, KycPublicStatus, PayAssetKind } from "@/lib/kycApply";

// Client half of the per-token KYC application (server: lib/server/kycApplications.ts).

export interface KycQuote {
  chain: string;
  family: "evm" | "starknet";
  token: string;
  creator: string;
  feeUsd: number;
  asset: PayAssetKind;
  symbol: string;
  assetAddress: string;
  decimals: number;
  unitUsd: number;
  amount: string;
  payTo: string;
  assets: { kind: PayAssetKind; symbol: string }[];
}
export type KycStatusAnswer = KycPublicStatus & { feeUsd: number; payable: boolean };

async function json<T>(r: Response): Promise<T> {
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j as { error?: string })?.error) throw new Error((j as { error?: string })?.error ?? `request failed (${r.status})`);
  return j as T;
}

export const kycStatus = (chain: string, token: string) =>
  fetch(withBase(`/api/kyc?action=status&chain=${encodeURIComponent(chain)}&token=${encodeURIComponent(token)}`), { cache: "no-store" }).then((r) => json<KycStatusAnswer>(r));

export const kycQuote = (chain: string, token: string, asset: PayAssetKind) =>
  fetch(withBase(`/api/kyc?action=quote&chain=${encodeURIComponent(chain)}&token=${encodeURIComponent(token)}&asset=${asset}`), { cache: "no-store" }).then((r) => json<KycQuote>(r));

export async function kycApply(input: { chain: string; token: string; asset: PayAssetKind; txHash: string; fields: KycFields }) {
  const r = await fetch(withBase("/api/kyc"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "apply", ...input }) });
  return json<KycPublicStatus & { id: string }>(r);
}

const ERC20_TRANSFER = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

/** Send the fee from the connected EVM wallet (which must be the creator) and wait for it. */
export async function payKycEvm(q: KycQuote): Promise<`0x${string}`> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(q.payTo)) throw new Error("Applications are closed: no fee wallet is configured.");
  const chain = getChain(q.chain);
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the creator's wallet first.");
  if (acct.address.toLowerCase() !== q.creator.toLowerCase()) throw new Error("Only the token's creator wallet can pay for its KYC application.");
  // Paying on the wrong network sends real funds to an address that may not be ours there.
  if (acct.chainId !== chain.chainId) await switchChain(wagmiConfig, { chainId: chain.chainId });
  const hash =
    q.asset === "native"
      ? await sendTransaction(wagmiConfig, { chainId: chain.chainId, to: q.payTo as Address, value: parseEther(q.amount) })
      : await writeContract(wagmiConfig, { chainId: chain.chainId, address: q.assetAddress as Address, abi: ERC20_TRANSFER, functionName: "transfer", args: [q.payTo as Address, parseUnits(q.amount, q.decimals)] });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}
