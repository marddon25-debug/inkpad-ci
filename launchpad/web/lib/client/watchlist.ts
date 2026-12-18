"use client";
// STARKPad's watchlist (the board's star): one store for every place that shows the star, the board cards and every
// token page. Kept on this device (localStorage), so it works the same with or without a connected wallet. Every
// mounted star updates at once when one is pressed, here or in another tab.
import { useSyncExternalStore } from "react";
import { tokenKey } from "@/lib/starknet/marketGrid";

export const WATCH_KEY = "starkpad.watchlist.v1";
const EMPTY: ReadonlySet<string> = new Set();
let cur: ReadonlySet<string> | null = null;
const subs = new Set<() => void>();

function read(): ReadonlySet<string> {
  try {
    const v = JSON.parse(localStorage.getItem(WATCH_KEY) ?? "[]");
    return Array.isArray(v) ? new Set(v.map(String)) : new Set();
  } catch {
    return new Set();
  }
}
const snapshot = () => (cur ??= read());
function subscribe(fn: () => void) {
  subs.add(fn);
  const onStorage = (e: StorageEvent) => { if (e.key === WATCH_KEY || e.key === null) { cur = null; fn(); } };
  window.addEventListener("storage", onStorage);
  return () => { subs.delete(fn); window.removeEventListener("storage", onStorage); };
}

export function toggleWatch(token: string): void {
  const n = new Set(snapshot());
  const k = tokenKey(token);
  if (n.has(k)) n.delete(k); else n.add(k);
  cur = n;
  try { localStorage.setItem(WATCH_KEY, JSON.stringify([...n])); } catch { /* private mode: this visit only */ }
  for (const f of subs) f();
}

export function useWatchlist(): { watch: ReadonlySet<string>; toggle: (token: string) => void } {
  const watch = useSyncExternalStore(subscribe, snapshot, () => EMPTY);
  return { watch, toggle: toggleWatch };
}

export const isWatched = (watch: ReadonlySet<string>, token: string) => watch.has(tokenKey(token));
