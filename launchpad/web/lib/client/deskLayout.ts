"use client";
// The bundle desk's layout + wallet labels on this browser (lib/starknet/deskLayout.ts is the pure part). One store per
// tab shared by every desk component (the desk, its market cards, the Holder book, the Trade history), saved to
// localStorage on every change and reset by "Reset layout". Settings and public addresses only, never a key.
import { useSyncExternalStore } from "react";
import { emitDeskPrefsChanged } from "@/lib/starknet/deskPrefs";
import { HIDE0, HIDE_KEY, LABELS_KEY, LAYOUT_KEY, defaultLayout, parseHide, parseLabels, parseLayout, setLabel, type DeskHide, type DeskLayout, type Labels } from "@/lib/starknet/deskLayout";

const narrow = () => typeof window !== "undefined" && !window.matchMedia("(min-width: 768px)").matches;
const read = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private window */ } };

let layout: DeskLayout | null = null;
let labels: Labels | null = null;
const subs = new Set<() => void>();
const ping = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
// the server render (and the first client render) sees the default, then the stored one
const SSR_LAYOUT = defaultLayout(false);
const NO_LABELS: Labels = {};

function getLayout(): DeskLayout {
  if (!layout) layout = parseLayout(read(LAYOUT_KEY), narrow());
  return layout;
}
function getLabels(): Labels {
  if (!labels) labels = parseLabels(read(LABELS_KEY));
  return labels;
}

/** The desk's layout and a setter (a function of the current one; saved at once). */
export function useDeskLayout(): [DeskLayout, (f: (l: DeskLayout) => DeskLayout) => void] {
  const l = useSyncExternalStore(subscribe, getLayout, () => SSR_LAYOUT);
  return [l, updateLayout];
}
export function updateLayout(f: (l: DeskLayout) => DeskLayout) {
  const cur = getLayout(), next = f(cur);
  if (next === cur) return;
  layout = next;
  write(LAYOUT_KEY, JSON.stringify(next));
  ping();
  emitDeskPrefsChanged();
}
/** Back to the default arrangement (sections, heights, columns, STRK view). Wallet names stay. */
export function resetLayout() {
  layout = defaultLayout(narrow());
  write(LAYOUT_KEY, null);
  ping();
  emitDeskPrefsChanged(true); // signed in: the wallet's copy is reset at once too (lib/client/deskPrefs.ts)
}

/** Names + notes of desk wallets, by canonical address. */
export function useWalletLabels(): Labels {
  return useSyncExternalStore(subscribe, getLabels, () => NO_LABELS);
}
export function saveWalletLabel(key: string, name: string, note: string) {
  labels = setLabel(getLabels(), key, name, note);
  write(LABELS_KEY, Object.keys(labels).length ? JSON.stringify(labels) : null);
  ping();
  emitDeskPrefsChanged();
}

let hide: DeskHide | null = null;
const getHide = () => (hide ??= parseHide(read(HIDE_KEY)));
/** "Hide our wallets" (Holder book, other holders' P&L) and "Hide our trades" (Trade history), saved on this browser. */
export function useDeskHide(): [DeskHide, (p: Partial<DeskHide>) => void] {
  return [useSyncExternalStore(subscribe, getHide, () => HIDE0), setDeskHide];
}
export function setDeskHide(p: Partial<DeskHide>) {
  hide = { ...getHide(), ...p };
  write(HIDE_KEY, JSON.stringify(hide));
  ping();
  emitDeskPrefsChanged();
}

/** The wallet's saved copy was just written to this browser (lib/client/deskPrefs.ts): read it back. */
export function reloadDeskLayoutStore() {
  layout = null; labels = null; hide = null;
  ping();
}

// another tab of this browser changed the layout or a label: follow it
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === LAYOUT_KEY) { layout = null; ping(); }
    else if (e.key === LABELS_KEY) { labels = null; ping(); }
    else if (e.key === HIDE_KEY) { hide = null; ping(); }
  });
}
