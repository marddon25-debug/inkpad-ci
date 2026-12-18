"use client";
// Send many calls from the connected wallet as few prompts as the wallet allows, safely:
//   - EIP-5792 batches (wallet_sendCalls) only where the wallet ALREADY is a smart account
//     (`atomic: "supported"`), never more than MAX_BATCH calls each: MetaMask refuses bigger bundles
//     ("The call bundle is too large for the Wallet to process", measured on /owner with 49 calls);
//   - a batch the wallet refuses before taking it falls back to one transaction per call;
//   - a batch the wallet TOOK is never resent (a listing sent twice would list twice): a slow or
//     failed one ends the run, and the caller's next run rebuilds what is left from the chain.
import { getCapabilities, sendCalls, sendTransaction, waitForCallsStatus, waitForTransactionReceipt } from "wagmi/actions";
import type { Address, Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";

export const MAX_BATCH = 10;
export type WalletCall = { to: Address; data: Hex; value?: bigint };

export const isRejection = (e: unknown) => /reject|denied|cancel/i.test(String((e as Error)?.message)) || (e as { code?: number })?.code === 4001;

export function errText(e: unknown): string {
  const x = e as { code?: number; shortMessage?: string; details?: string; message?: string; cause?: { code?: number } };
  const code = x?.code ?? x?.cause?.code;
  return `${code !== undefined ? `[${code}] ` : ""}${x?.details || x?.shortMessage || x?.message || String(e)}`.slice(0, 300);
}

export function chunk<T>(xs: T[], n = MAX_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/**
 * Send `calls` in order on `chainId`. `sendOne` (optional) sends a single call the caller's way
 * (gas estimate, balance check); by default a plain sendTransaction + receipt.
 * `onProgress(done, total, note)` after each landed batch or call.
 * `onLanded(indexes, txHash)` (optional) after each landed batch or call, with the indexes of the
 * calls in it and its transaction hash ("" when the wallet did not report one).
 */
export async function sendWalletCalls(p: {
  chainId: number;
  calls: WalletCall[];
  sendOne?: (call: WalletCall, index: number) => Promise<void | string>;
  onProgress?: (done: number, total: number, note: string) => void;
  onLanded?: (indexes: number[], txHash: string) => void;
}): Promise<void> {
  const total = p.calls.length;
  const one = p.sendOne ?? (async (c: WalletCall) => {
    const h = await sendTransaction(wagmiConfig, { chainId: p.chainId, to: c.to, data: c.data, ...(c.value ? { value: c.value } : {}) });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    if (rc.status !== "success") throw new Error(`reverted on chain: ${h}`);
    return h;
  });
  const caps = await getCapabilities(wagmiConfig, { chainId: p.chainId }).catch(() => null);
  let batching = (caps as { atomic?: { status?: string } } | null)?.atomic?.status === "supported";
  let done = 0;
  for (const part of chunk(p.calls)) {
    if (batching && part.length > 1) {
      let id: string | null = null;
      try {
        id = (await sendCalls(wagmiConfig, { chainId: p.chainId, calls: part.map((c) => ({ to: c.to, data: c.data, ...(c.value ? { value: c.value } : {}) })) })).id;
      } catch (e) {
        if (isRejection(e)) throw e;
        batching = false; // the wallet won't batch: the rest goes one by one
        p.onProgress?.(done, total, `wallet refused the batch (${errText(e)}); sending one by one`);
      }
      if (id) {
        const st = await waitForCallsStatus(wagmiConfig, { id, timeout: 300_000 });
        if (st.status !== "success") throw new Error(`batch status ${st.status}: run it again (it resumes from the chain)`);
        p.onLanded?.(part.map((_, i) => done + i), st.receipts?.[0]?.transactionHash ?? "");
        done += part.length;
        p.onProgress?.(done, total, `batch of ${part.length} landed`);
        continue;
      }
    }
    for (const c of part) {
      const h = await one(c, done);
      p.onLanded?.([done], typeof h === "string" ? h : "");
      done += 1;
      p.onProgress?.(done, total, `call ${done} ok`);
    }
  }
}
