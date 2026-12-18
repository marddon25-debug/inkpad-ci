"use client";
// One prompt per trade step: an approval and the trade (and, on a Uni-stock pair sell, the instant sell too) go out as
// ONE EIP-5792 batch when the wallet can execute it atomically (MetaMask smart accounts, Coinbase Smart Wallet, ...),
// else one by one in the same order. Atomic means all-or-nothing: a batch never leaves an approval without its trade.
import type { Address, Hex } from "viem";
import { getCapabilities, sendCalls, sendTransaction, waitForCallsStatus, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { canBatchAtomically, type AtomicStatus } from "@/lib/batchPlan";

export interface BatchCall { to: Address; data: Hex; value?: bigint }

const statusCache = new Map<string, { at: number; s: AtomicStatus }>();

/** The wallet's atomic-batch status on `chainId` (cached a minute). Any failure = "unsupported" (sequential). */
export async function atomicStatus(chainId: number, account: Address): Promise<AtomicStatus> {
  const k = `${chainId}:${account.toLowerCase()}`;
  const hit = statusCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.s;
  let s: AtomicStatus = "unsupported";
  try {
    const caps = (await getCapabilities(wagmiConfig, { account, chainId } as never)) as { atomic?: { status?: AtomicStatus } };
    s = caps?.atomic?.status ?? "unsupported";
  } catch { /* the wallet has no wallet_getCapabilities */ }
  statusCache.set(k, { at: Date.now(), s });
  return s;
}

const rejected = (e: unknown) => /reject|denied|cancel/i.test(String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? ""))
  || (e as { code?: number })?.code === 4001;

/** Send `calls` (in order) and wait for them; returns the hash of the transaction that carried the LAST call. */
export async function sendBatch(chainId: number, account: Address, calls: BatchCall[]): Promise<Hex> {
  const list = calls.filter(Boolean);
  if (list.length > 1 && canBatchAtomically(await atomicStatus(chainId, account))) {
    let id: string | null = null;
    try {
      ({ id } = await sendCalls(wagmiConfig, { chainId, account, calls: list.map((c) => ({ to: c.to, data: c.data, value: c.value ?? 0n })), forceAtomic: true } as never));
    } catch (e) {
      if (rejected(e)) throw e;
      statusCache.set(`${chainId}:${account.toLowerCase()}`, { at: Date.now(), s: "unsupported" }); // fall back below
    }
    if (id) {
      const st = await waitForCallsStatus(wagmiConfig, { id, timeout: 180_000 } as never);
      const last = st.receipts?.[st.receipts.length - 1];
      if (st.status !== "success" || !last || last.status !== "success") throw new Error("The transaction reverted (nothing was spent: the batch is all-or-nothing).");
      return last.transactionHash;
    }
  }
  let hash: Hex = "0x";
  for (const c of list) {
    hash = await sendTransaction(wagmiConfig, { chainId, account, to: c.to, data: c.data, value: c.value ?? 0n } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
    if (rc.status !== "success") throw new Error(`The transaction reverted: ${hash}`);
  }
  return hash;
}
