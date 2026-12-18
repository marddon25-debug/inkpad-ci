"use client";
// Send the EVM claim actions from the connected wallet: EIP-5792 batches of at most 10 calls where
// the wallet is already a smart account, one transaction per call otherwise (lib/client/walletBatch.ts,
// the fees-bulk version with onLanded). A batch the wallet took is never resent; a run that stops
// part-way reports what landed (with its hash) and what did not.
import type { Address, Hex } from "viem";
import { ensureChain } from "@/lib/client/exec";
import { errText, isRejection, sendWalletCalls } from "@/lib/client/walletBatch";
import { settleResults, type ClaimAction, type ClaimResult } from "./types";

type EvmAction = Extract<ClaimAction, { kind: "evm" }>;

export async function runEvmClaims(actions: ClaimAction[], onProgress?: (done: number, total: number, note: string) => void): Promise<ClaimResult[]> {
  const evm = actions.filter((a): a is EvmAction => a.kind === "evm");
  const byChain = new Map<number, EvmAction[]>();
  for (const a of evm) byChain.set(a.chainId, [...(byChain.get(a.chainId) ?? []), a]);
  const landed = new Map<string, string>();
  let error: string | null = null;
  for (const [chainId, list] of byChain) {
    try {
      await ensureChain(chainId);
      await sendWalletCalls({
        chainId,
        calls: list.map((a) => ({ to: a.to as Address, data: a.data as Hex })),
        onProgress,
        onLanded: (idx, hash) => { for (const i of idx) landed.set(list[i].id, hash); },
      });
    } catch (e) {
      error = isRejection(e) ? "Cancelled in the wallet." : errText(e);
      break;
    }
  }
  return settleResults(evm, landed, error);
}
