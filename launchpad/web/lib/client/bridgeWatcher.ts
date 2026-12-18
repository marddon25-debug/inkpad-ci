"use client";
// Watches every open Relay / LI.FI transfer in the bridge history to a final state, whether or not
// the card that sent it is still open: the source tx (reverted? confirmed? not seen for too long?),
// then the provider's delivery (done / failed / refunded / still going / too long). Mounted once on
// the bridge page (components/BridgeTabs.tsx). The rules live in lib/bridge/txStatus.ts.
import { useEffect } from "react";
import { getPublicClient } from "wagmi/actions";
import type { Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { loadBridgeHistory, setBridgeState, updateBridge, type BridgeHistoryEntry } from "@/lib/client/bridgeHistory";
import { lifiTransferStatus } from "@/lib/client/assetBridge";
import { relayTransferStatus } from "@/lib/client/relay";
import { isFinal, isStuck, lifiDelivery, relayDelivery, stuckAdvice, type Delivery } from "@/lib/bridge/txStatus";

const SOLANA_IDS = new Set([792703809, 1151111081099710]);
const WATCH_MS = 5_000;
const MAX_AGE_MS = 7 * 24 * 3600_000;

/** One step for one entry. Exported for the node test's sake of naming; it needs a browser. */
export async function watchOnce(e: BridgeHistoryEntry, now = Date.now()): Promise<void> {
  // An Elysium exit waits the rollup's challenge period (about a day to a week; its owner sets it): watched for 14 days.
  if (!e.state || isFinal(e.state) || !e.srcHash || now - e.at > (e.engine === "elysium" ? 2 * MAX_AGE_MS : MAX_AGE_MS)) return;
  const since = e.stateAt ?? e.at;
  const inSource = e.state === "confirming" || (e.state === "stuck" && e.phase === "source");
  if (inSource) {
    if (!e.srcChainId || SOLANA_IDS.has(e.srcChainId)) { setBridgeState(e.id, "delivering", { phase: "delivery" }); return; }
    const client = getPublicClient(wagmiConfig, { chainId: e.srcChainId });
    if (!client) return;
    const r = await client.getTransactionReceipt({ hash: e.srcHash as Hex }).catch(() => null);
    if (r?.status === "success") setBridgeState(e.id, "delivering", { phase: "delivery" });
    else if (r) setBridgeState(e.id, "failed", { note: "The source transaction reverted on-chain - nothing was bridged (only gas was spent)." });
    else if (e.state !== "stuck" && isStuck("confirming", since, now)) {
      setBridgeState(e.id, "stuck", { phase: "source", note: "Not confirmed after 10 minutes - it may have been dropped. Check it on the explorer; if it isn't there, send it again." });
    }
    return;
  }
  // Elysium's canonical bridge: no provider to ask - read the chain itself.
  if (e.engine === "elysium" && e.ely) {
    const { depositArrival, elysiumBalance, exitState } = await import("@/lib/client/elysiumBridge");
    if (e.ely.kind === "deposit") {
      // Judged by the chain taking the message in, not by a balance threshold (spent HYPE never meets it).
      const arr = await depositArrival(e.srcHash).catch(() => null);
      if (arr?.included && e.ely.symbol === "HYPE") { setBridgeState(e.id, "done", { note: `Arrived on Elysium (deposit message #${arr.msg} included).` }); return; }
      const bal = await elysiumBalance(e.ely.symbol, "l2", e.ely.to).catch(() => null);
      if (bal !== null && e.ely.arriveAt && bal >= BigInt(e.ely.arriveAt)) setBridgeState(e.id, "done", { note: "Arrived on Elysium." });
      else if (e.state !== "stuck" && isStuck("delivering", since, now, e.etaS, e.tool)) {
        setBridgeState(e.id, "stuck", { phase: "delivery", note: arr?.included
          ? "Elysium took the deposit in, but the USDC hasn't shown in your balance: its retryable may need a redeem on Elysium."
          : "Elysium hasn't read this deposit from HyperEVM yet. It is safe on the bridge and arrives once read; nothing to resend." });
      }
      return;
    }
    if (!e.ely.exit) return;
    const st = await exitState(e.ely.exit).catch(() => null);
    if (st === "claimed") setBridgeState(e.id, "done", { note: "Claimed on HyperEVM." });
    else if (st === "claimable" && !e.ely.claimable) updateBridge(e.id, { ely: { ...e.ely, claimable: true }, note: "Ready to claim on HyperEVM - open the bridge and press Claim." });
    return;
  }
  // Delivery: ask the provider.
  let d: Delivery | null = null;
  if (e.engine === "relay" && e.requestId) d = relayDelivery(await relayTransferStatus(e.requestId).catch(() => null));
  else if (e.engine === "lifi" && e.srcChainId && e.dstChainId) d = lifiDelivery(await lifiTransferStatus(e.srcHash, e.srcChainId, e.dstChainId).catch(() => null));
  if (!d) return;
  if (d.outTx && d.outTx !== e.outTx) updateBridge(e.id, { outTx: d.outTx });
  if (isFinal(d.state)) { setBridgeState(e.id, d.state, { note: d.note, outTx: d.outTx ?? e.outTx }); return; }
  if (e.state !== "stuck" && isStuck("delivering", since, now, e.etaS, e.tool)) {
    setBridgeState(e.id, "stuck", { phase: "delivery", note: stuckAdvice(e.tool) });
  } else if (d.note && d.note !== e.note) updateBridge(e.id, { note: d.note });
}

/** Mount once: polls open transfers while the page is open (visible tab only). */
export function useBridgeWatcher(): void {
  useEffect(() => {
    let busy = false;
    const tick = async () => {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      try {
        const open = loadBridgeHistory().filter((e) => (e.engine === "relay" || e.engine === "lifi" || e.engine === "elysium") && e.state && !isFinal(e.state)).slice(0, 8);
        await Promise.all(open.map((e) => watchOnce(e).catch(() => {})));
      } finally { busy = false; }
    };
    void tick();
    const id = setInterval(tick, WATCH_MS);
    return () => clearInterval(id);
  }, []);
}
