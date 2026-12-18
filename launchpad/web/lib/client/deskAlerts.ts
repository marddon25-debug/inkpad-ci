"use client";
// The bundle desk's Holder alert rules (per token) and alert settings, on this browser (lib/starknet/holderAlerts.ts is
// the pure part). One store per tab: the alerts section edits them, the desk's market column reads whether any rule is
// on (it then keeps the live trades and the Holder book loaded even with their cards collapsed).
import { useSyncExternalStore } from "react";
import { emitDeskPrefsChanged } from "@/lib/starknet/deskPrefs";
import { ALERTS_KEY, ALERT_SETTINGS0, ALERT_SETTINGS_KEY, parseAlertSettings, parseRules, type AlertRule, type AlertSettings } from "@/lib/starknet/holderAlerts";

const PREFIX = "starkpad.sn-desk-alerts.v1:";
const read = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => {
  try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private window */ }
};
const subs = new Set<() => void>();
const ping = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const rules = new Map<string, AlertRule[]>();
let settings: AlertSettings | null = null;
const NONE: AlertRule[] = [];

function rulesOf(token: string): AlertRule[] {
  const k = token.toLowerCase();
  let r = rules.get(k);
  if (!r) { r = parseRules(read(ALERTS_KEY(k))); rules.set(k, r); }
  return r;
}
function setRules(token: string, f: (r: AlertRule[]) => AlertRule[]) {
  if (!token) return;
  const k = token.toLowerCase(), next = f(rulesOf(k));
  rules.set(k, next);
  write(ALERTS_KEY(k), next.length ? JSON.stringify(next) : null);
  ping();
  emitDeskPrefsChanged();
}

/** This token's alert rules and a setter (saved at once). */
export function useAlertRules(token: string): [AlertRule[], (f: (r: AlertRule[]) => AlertRule[]) => void] {
  const r = useSyncExternalStore(subscribe, () => (token ? rulesOf(token) : NONE), () => NONE);
  return [r, (f) => setRules(token, f)];
}

function getSettings(): AlertSettings {
  if (!settings) settings = parseAlertSettings(read(ALERT_SETTINGS_KEY));
  return settings;
}
/** Notifications / sound / per-minute cap (every token). */
export function useAlertSettings(): [AlertSettings, (p: Partial<AlertSettings>) => void] {
  const s = useSyncExternalStore(subscribe, getSettings, () => ALERT_SETTINGS0);
  return [s, (p) => { settings = { ...getSettings(), ...p }; write(ALERT_SETTINGS_KEY, JSON.stringify(settings)); ping(); emitDeskPrefsChanged(); }];
}

/** The wallet's saved copy was just written to this browser (lib/client/deskPrefs.ts): read it back. */
export function reloadDeskAlertsStore() {
  rules.clear(); settings = null;
  ping();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === ALERT_SETTINGS_KEY) { settings = null; ping(); }
    else if (e.key && e.key.startsWith(PREFIX)) { rules.delete(e.key.slice(PREFIX.length)); ping(); }
  });
}
