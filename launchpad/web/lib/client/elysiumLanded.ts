"use client";
// The moment an Elysium tx we relayed is included, pushed by ElysPad's relay (elyspad-api /api/stream?landed=1, checked
// every 500 ms server-side) instead of found at the page's next receipt poll. One EventSource per page, opened on first
// use; landings that arrive before anyone waits are remembered (last 2,000), so none is missed.
import { ELYSPAD_VIEW } from "@/lib/bundle/specs/elysium";

// status "dropped": the relay saw the post carrying it run without it (Elysium never ran it; no block)
type Landed = { hash: string; block?: number; status: "success" | "reverted" | "dropped" };
let es: EventSource | null = null;
const waiters = new Map<string, ((l: Landed) => void)[]>();
const seen = new Map<string, Landed>();

function open(): void {
  if (es || typeof window === "undefined" || typeof EventSource === "undefined") return;
  es = new EventSource(`${ELYSPAD_VIEW}/api/stream?landed=1`);
  es.onmessage = (ev) => {
    let l: Landed | undefined;
    try { l = (JSON.parse(ev.data) as { landed?: Landed }).landed; } catch { return; }
    if (!l?.hash) return;
    const k = l.hash.toLowerCase();
    seen.set(k, l);
    if (seen.size > 2000) seen.delete(seen.keys().next().value!);
    for (const f of waiters.get(k) ?? []) f(l);
    waiters.delete(k);
  };
  // the browser reconnects on its own; the receipt poll covers any gap
}

/** Opens the stream early (call before sending, so a fast landing isn't missed). */
export const watchLandings = open;

/** Resolves when the relay reports `hash` included, or dropped (never rejects; pair it with a receipt poll). */
export function landed(hash: string): Promise<Landed> {
  open();
  const k = hash.toLowerCase();
  const hit = seen.get(k);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => { const l = waiters.get(k) ?? []; l.push(resolve); waiters.set(k, l); });
}
