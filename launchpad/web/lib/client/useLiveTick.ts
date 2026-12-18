"use client";
// One shared heartbeat for balance reads that aren't on the balance store: it ticks every LIVE_TICK_MS while
// the tab is visible, at once when the tab comes back or the window regains focus, and right after a
// transaction (bumpLiveTick). Put the returned number in a balance effect's dependencies and the balance
// stays current with no refresh button. Hidden tabs don't tick (no wasted reads).
import { useEffect, useState } from "react";

export const LIVE_TICK_MS = 2_500;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let n = 0;
const fire = () => { n++; for (const l of listeners) l(); };
const onWake = () => { if (document.visibilityState === "visible") fire(); };

function start() {
  if (timer || typeof window === "undefined") return;
  timer = setInterval(() => { if (document.visibilityState === "visible") fire(); }, LIVE_TICK_MS);
  document.addEventListener("visibilitychange", onWake);
  window.addEventListener("focus", onWake);
}
function stop() {
  if (!timer) return;
  clearInterval(timer); timer = null;
  document.removeEventListener("visibilitychange", onWake);
  window.removeEventListener("focus", onWake);
}

/** Re-read balances now and again shortly after (nodes lag a receipt by a block): call after any transaction. */
let bumpAt = 0;
export function bumpLiveTick() {
  if (Date.now() - bumpAt < 1_000) return; // coalesce a burst of trades into one refresh
  bumpAt = Date.now();
  fire();
  setTimeout(fire, 1_500);
  setTimeout(fire, 4_000);
}

export function useLiveTick(): number {
  const [v, setV] = useState(n);
  useEffect(() => {
    const l = () => setV(n);
    listeners.add(l); start();
    return () => { listeners.delete(l); if (!listeners.size) stop(); };
  }, []);
  return v;
}
