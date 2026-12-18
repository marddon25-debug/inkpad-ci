"use client";
// STRK / USD price alerts on this browser (lib/starknet/strkAlerts.ts is the pure part): the alerts (saved), the fired
// feed (this tab only), and a pending level from a click on the Simple chart (fills the add form).
import { useSyncExternalStore } from "react";
import { emitDeskPrefsChanged } from "@/lib/starknet/deskPrefs";
import { STRK_ALERTS_KEY, STRK_ALERTS_MAX, parseStrkAlerts, type StrkAlert } from "@/lib/starknet/strkAlerts";

export interface StrkFired { id: string; at: number; text: string; price: number }

const subs = new Set<() => void>();
const ping = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
let alerts: StrkAlert[] | null = null;
let feed: StrkFired[] = [];
let pending: number | null = null;
const NONE: StrkAlert[] = [];
const NO_FEED: StrkFired[] = [];

function getAlerts(): StrkAlert[] {
  if (!alerts) { try { alerts = parseStrkAlerts(localStorage.getItem(STRK_ALERTS_KEY)); } catch { alerts = []; } }
  return alerts;
}
export function setStrkAlerts(f: (l: StrkAlert[]) => StrkAlert[]) {
  alerts = f(getAlerts()).slice(0, STRK_ALERTS_MAX);
  try { localStorage.setItem(STRK_ALERTS_KEY, JSON.stringify(alerts)); } catch { /* private window */ }
  ping();
  emitDeskPrefsChanged();
}

/** The wallet's saved copy was just written to this browser (lib/client/deskPrefs.ts): read it back. */
export function reloadStrkAlertsStore() { alerts = null; ping(); }
export function useStrkAlerts(): [StrkAlert[], typeof setStrkAlerts] {
  return [useSyncExternalStore(subscribe, getAlerts, () => NONE), setStrkAlerts];
}

export function pushStrkFired(x: StrkFired) { feed = [x, ...feed].slice(0, 100); ping(); }
export function clearStrkFired() { feed = []; ping(); }
export const useStrkFired = () => useSyncExternalStore(subscribe, () => feed, () => NO_FEED);

export function setPendingLevel(p: number | null) { pending = p; ping(); }
export const usePendingLevel = () => useSyncExternalStore(subscribe, () => pending, () => null);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => { if (e.key === STRK_ALERTS_KEY) { alerts = null; ping(); } });
}
