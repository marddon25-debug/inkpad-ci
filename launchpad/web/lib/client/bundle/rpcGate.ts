"use client";
// The bundle's per-USER RPC budget (lib/bundle/rateGate.ts), shared by every tab of this browser: a tab announces what
// it spends and any 429 pause on a BroadcastChannel, so three tabs bundling at once stay inside the proxy's 600 items
// per IP per minute together instead of each assuming it has the whole budget.
import { createRateGate, gatedFetch, splitBatchFetch, type RateGate } from "@/lib/bundle/rateGate";

/** The proxy allows 600 / IP / minute; the rest of the page (wagmi reads, the chart, the token panel) gets 120. */
export const PROXY_BUDGET_PER_MIN = 480;
/** The proxy's batch cap (app/api/arc/rpc: 1-100 items). */
export const PROXY_BATCH_MAX = 100;
/** A read waits at most this long for budget; past it, it goes to the next endpoint (the public ones) at once. */
export const PROXY_MAX_WAIT_MS = 1_500;
/** The proxy refuses bodies over 262,144 bytes (app/api/arc/rpc readJsonCapped): batches go out under this. */
export const PROXY_BODY_MAX = 240_000;

type Msg = { k: "spend"; gate: string; cost: number; at: number } | { k: "pause"; gate: string; until: number };
const gates = new Map<string, RateGate>();
let chan: BroadcastChannel | null | undefined;
const channel = (): BroadcastChannel | null => {
  if (chan !== undefined) return chan;
  try {
    chan = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("unipad-bundle-rpc-gate");
    if (chan) chan.onmessage = (e: MessageEvent<Msg>) => {
      const m = e.data, g = m && gates.get(m.gate);
      if (!g) return;
      if (m.k === "spend") g.debit(m.cost, m.at); else g.pauseUntil(m.until);
    };
  } catch { chan = null; }
  return chan;
};
const post = (m: Msg) => { try { channel()?.postMessage(m); } catch { /* closed */ } };

export function sharedGate(name: string, perMin: number, concurrency = 0): RateGate {
  let g = gates.get(name);
  if (!g) { g = createRateGate({ perWindow: perMin, concurrency, maxCost: PROXY_BATCH_MAX }); gates.set(name, g); channel(); }
  return g;
}

/** fetch for the Arc proxy transport: every item spends this user's shared budget; a 429 pauses every tab; a read
 *  the budget can't take soon fails over instead of queueing behind a whole minute; a batch too big for the proxy's
 *  body cap goes out in pieces (each gated) and comes back as one answer. */
export function proxyFetch(): typeof fetch {
  const name = "arc-proxy";
  const g = sharedGate(name, PROXY_BUDGET_PER_MIN);
  return splitBatchFetch(gatedFetch(g, (...a) => fetch(...a), 3,
    (cost) => post({ k: "spend", gate: name, cost, at: Date.now() }),
    (until) => post({ k: "pause", gate: name, until }), PROXY_MAX_WAIT_MS), PROXY_BODY_MAX);
}
