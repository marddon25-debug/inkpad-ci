"use client";
// Send ONE bridge transaction and know how it ended - the shared path for every Relay / LI.FI
// origin transaction (approvals included). In order:
//   1. simulate it with the exact fees it will carry (bridgeSendFees: tip 0 on Arc) - a revert is
//      refused with the node's reason, and the caller re-quotes; the wallet never opens;
//   2. send it; the hash is reported at once (onHash) so the card and the history can show and
//      link it even if the page is closed before it confirms;
//   3. wait for the receipt with a deadline, following a sped-up replacement and treating a
//      cancelled one as failed. A revert, a cancel and "not confirmed yet" are three distinct
//      errors, each carrying the hash, so nothing ever reads as sent when it isn't.
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import type { Address, Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { bridgeSendFees, preflightSend, type SendFees } from "@/lib/client/bridgeSendFees";

export type BridgeTxFailure = "preflight" | "rejected" | "reverted" | "cancelled" | "timeout";

export class BridgeTxError extends Error {
  readonly kind: BridgeTxFailure;
  readonly chainId: number;
  readonly hash?: Hex;
  constructor(message: string, kind: BridgeTxFailure, chainId: number, hash?: Hex) {
    super(message);
    this.kind = kind; this.chainId = chainId; this.hash = hash;
  }
  /** A new quote may fix it (the route itself would fail now). */
  get requote(): boolean { return this.kind === "preflight"; }
}

/** How long to wait for the receipt before reporting "not confirmed yet" (the watcher keeps checking). */
export const RECEIPT_WAIT_MS = 3 * 60_000;

const rejected = (m: string) => /reject|denied|cancel|4001|user refused/i.test(m);

export async function sendBridgeTx(p: {
  chainId: number; account: Address; to: Address; data: Hex; value: bigint; label: string;
  onHash?: (hash: Hex) => void;
  /** The wallet send itself (default: wagmi sendTransaction). Relay passes its account-guarded send. */
  send?: (req: { to: Address; data: Hex; value: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }) => Promise<Hex>;
}): Promise<Hex> {
  const fees = await bridgeSendFees(p.chainId);
  try {
    await preflightSend({ chainId: p.chainId, account: p.account, to: p.to, data: p.data, value: p.value, fees });
  } catch (e) {
    throw new BridgeTxError(`The ${p.label} would fail right now (${(e as Error).message}), so it wasn't sent.`, "preflight", p.chainId);
  }
  let hash: Hex;
  try {
    const req = { to: p.to, data: p.data, value: p.value, ...fees };
    hash = p.send ? await p.send(req) : await sendTransaction(wagmiConfig, { chainId: p.chainId, account: p.account, ...req });
  } catch (e: any) {
    const m = String(e?.shortMessage ?? e?.message ?? "");
    if (rejected(m)) throw new BridgeTxError(`You declined the ${p.label} in your wallet - nothing was sent.`, "rejected", p.chainId);
    throw new BridgeTxError(`Your wallet couldn't send the ${p.label}: ${m.split("\n")[0].slice(0, 140)}`, "rejected", p.chainId);
  }
  p.onHash?.(hash);
  let cancelled = false;
  try {
    const r = await waitForTransactionReceipt(wagmiConfig, {
      chainId: p.chainId, hash, pollingInterval: 1_500, timeout: RECEIPT_WAIT_MS,
      onReplaced: (x) => {
        if (x.reason === "cancelled") cancelled = true;
        else { hash = x.transaction.hash; p.onHash?.(hash); } // sped up: follow the new hash
      },
    });
    if (cancelled) throw new BridgeTxError(`The ${p.label} was cancelled in your wallet before it confirmed.`, "cancelled", p.chainId, hash);
    if (r.status !== "success") throw new BridgeTxError(`The ${p.label} reverted on-chain - nothing was bridged (only gas was spent).`, "reverted", p.chainId, r.transactionHash);
    return r.transactionHash;
  } catch (e) {
    if (e instanceof BridgeTxError) throw e;
    if (cancelled) throw new BridgeTxError(`The ${p.label} was cancelled in your wallet before it confirmed.`, "cancelled", p.chainId, hash);
    // A timeout or an RPC hiccup while WAITING is not a failure: it was sent, it may still land.
    throw new BridgeTxError(`The ${p.label} was sent but hasn't confirmed yet. It's still being watched - check it on the explorer.`, "timeout", p.chainId, hash);
  }
}
