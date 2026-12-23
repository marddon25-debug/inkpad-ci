"use client";
// One history for EVERY bridge the user makes, across all engines. CCTP keeps its own detailed
// store (lib/cctp loadTransfers, needed for finalize/recovery); Relay and LI.FI have no persistent
// store of their own, so they record a summary here. components/BridgeHistory.tsx merges both into
// one list. Per-browser (localStorage), best-effort - never throws, works with it empty.
import { useEffect, useState } from "react";
import type { BridgeState } from "@/lib/bridge/txStatus";

export type BridgeStatus = "pending" | "done" | "failed";
export type BridgeEngine = "relay" | "lifi" | "cctp" | "elysium";

export interface BridgeHistoryEntry {
  id: string;            // stable key - the source tx hash when known, else a generated id
  at: number;            // first seen (ms)
  engine: BridgeEngine;
  fromChain: string; fromSymbol: string;
  toChain: string; toSymbol: string;
  amount: string;        // human-readable, source units
  status: BridgeStatus;
  txUrl?: string;        // the provider's status page (relay.link / scan.li.fi)
  note?: string;
  // ── live tracking (2026-10-28): every sent transfer is watched to a final state ──
  /** Where it is: confirming (source tx sent) -> delivering -> done / failed / refunded, or stuck. */
  state?: BridgeState;
  /** When `state` last changed (ms), for the stuck rule. */
  stateAt?: number;
  /** The phase a "stuck" transfer is stuck in. */
  phase?: "source" | "delivery";
  srcChainId?: number;
  dstChainId?: number;
  /** The source transaction's hash (EVM) or signature (Solana), as soon as it is sent. */
  srcHash?: string;
  /** Solana: the block height after which the signed payment can no longer get in. */
  lastValid?: number;
  /** Relay's request id (its status key). */
  requestId?: string;
  /** The destination fill's transaction, when the provider reports it. */
  outTx?: string;
  /** The bridge that carries it (LI.FI's tool name, "Relay", "Circle") and its quoted ETA (s). */
  tool?: string;
  etaS?: number;
  /** Elysium's canonical bridge: which way, the token, the recipient and (deposits) the balance it
   *  must reach on Elysium to count as arrived; (withdrawals) the L2ToL1Tx to claim on HyperEVM. */
  ely?: { kind: "deposit" | "withdraw"; symbol: "HYPE" | "USDC"; to: string; arriveAt?: string; exit?: import("@/lib/client/elysiumBridge").ElysiumExit | null; claimable?: boolean };
}

/** The coarse status the list has always shown, derived from a live state. */
export const statusOf = (s: BridgeState): BridgeStatus => (s === "done" ? "done" : s === "failed" || s === "refunded" ? "failed" : "pending");

/** Move an entry to a new live state (and keep the coarse status in step). */
export function setBridgeState(id: string, state: BridgeState, patch: Partial<BridgeHistoryEntry> = {}): void {
  const cur = read().find((x) => x.id === id);
  const changed = cur?.state !== state;
  updateBridge(id, { ...patch, state, status: statusOf(state), ...(changed ? { stateAt: Date.now() } : {}) });
}

const KEY = "unipad:bridge:history";
const EVT = "unipad:bridge-history";
const MAX = 60;

function read(): BridgeHistoryEntry[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function write(list: BridgeHistoryEntry[]) {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX))); window.dispatchEvent(new Event(EVT)); } catch { /* private mode / blocked */ }
}

/** Add or update an entry (keyed by id). A later call merges fields onto the earlier one, so an
 *  engine can record "pending" on submit and patch it to "done"/"failed" on completion. */
export function recordBridge(e: Omit<BridgeHistoryEntry, "at"> & { at?: number }): void {
  const list = read();
  const i = list.findIndex((x) => x.id === e.id);
  if (i >= 0) list[i] = { ...list[i], ...e, at: list[i].at };
  else list.unshift({ ...e, at: e.at ?? Date.now() });
  write(list);
}
export function updateBridge(id: string, patch: Partial<BridgeHistoryEntry>): void {
  const list = read();
  const i = list.findIndex((x) => x.id === id);
  if (i >= 0) { list[i] = { ...list[i], ...patch }; write(list); }
}
/** What is still under way stays: the watcher and the card of open transfers live from this list. (Two weeks is the longest
 *  anything is watched.) */
export function clearBridgeHistory(): void { write(read().filter((e) => e.status === "pending" && Date.now() - e.at < 14 * 86_400_000)); }
export function loadBridgeHistory(): BridgeHistoryEntry[] { return read(); }

/** Live view of the Relay/LI.FI history; re-reads on any change in this or another tab. */
export function useBridgeHistory(): BridgeHistoryEntry[] {
  const [list, setList] = useState<BridgeHistoryEntry[]>([]);
  useEffect(() => {
    const load = () => setList(read());
    load();
    window.addEventListener(EVT, load);
    window.addEventListener("storage", load);
    return () => { window.removeEventListener(EVT, load); window.removeEventListener("storage", load); };
  }, []);
  return list;
}
