"use client";
// Claim the platform's accrued Relay app fees. Relay holds the 1% off-chain (not paid per bridge,
// to save gas) under the EVM fee wallet; the owner withdraws it with one wallet signature. Reads
// the live balance, signs Relay's claim authorization (one EIP-191 signature, no gas) and executes any
// claim transaction(s) Relay returns on the chosen chain (Base is cheapest).
import type { Address, Hex } from "viem";
import { sendTransaction, signMessage, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";

export interface RelayFeeBalance {
  chainId: number; symbol: string; currency: string; decimals: number;
  amount: string; amountFormatted: string; amountUsd: number;
}
export interface RelayFeeBalances { balances: RelayFeeBalance[]; totalUsd: number; availableUsd: number }

async function post<T>(body: Record<string, unknown>): Promise<T> {
  const r = await fetch(withBase("/api/relay"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok || (j as { error?: string }).error) throw new Error((j as { error?: string }).error || `request failed (${r.status})`);
  return j;
}

/** The platform fee wallet's accrued Relay balances, per chain/currency. */
export function fetchRelayFeeBalances(wallet: string): Promise<RelayFeeBalances> {
  return post<RelayFeeBalances>({ op: "fee-balances", wallet });
}

export type ClaimStep = "build" | "switch" | "sign" | "confirm";

/** Claim one balance (chain+currency) to `recipient` (defaults to the wallet). The connected
 *  wallet must be `wallet` — it signs the claim transaction Relay returns. Returns the tx hashes. */
export async function claimRelayFees(input: {
  wallet: string; chainId: number; currency: string; recipient?: string; onStep?: (s: ClaimStep) => void;
}): Promise<Hex[]> {
  input.onStep?.("build");
  const { txs, signs } = await post<{ txs: { to: string; data: string; value: string; chainId: number }[]; signs?: { message: string; requestId: string }[] }>({
    op: "claim-fees", wallet: input.wallet, chainId: input.chainId, currency: input.currency, recipient: input.recipient ?? input.wallet,
  });
  for (const s of signs ?? []) {
    input.onStep?.("sign");
    // A 32-byte hex message is signed as raw bytes (what Relay verifies), anything else as text.
    const message = /^0x[0-9a-fA-F]{64}$/.test(s.message) ? { raw: s.message as Hex } : s.message;
    const signature = await signMessage(wagmiConfig, { account: input.wallet as Address, message });
    input.onStep?.("confirm");
    await post({ op: "claim-submit", requestId: s.requestId, signature });
  }
  const hashes: Hex[] = [];
  for (const t of txs) {
    input.onStep?.("switch");
    await switchChain(wagmiConfig, { chainId: t.chainId }).catch(() => {});
    input.onStep?.("sign");
    const h = await sendTransaction(wagmiConfig, { to: t.to as Address, data: t.data as Hex, value: BigInt(t.value || "0"), chainId: t.chainId });
    hashes.push(h);
    input.onStep?.("confirm");
    await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: t.chainId, pollingInterval: 1_500, timeout: 3 * 60_000 }).catch(() => {});
  }
  return hashes;
}
