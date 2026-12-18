"use client";
// The bundle desk's prefs on the signed-in wallet (lib/starknet/deskPrefs.ts = the data rules, deskPrefsSync.ts = the
// engine). This browser's copy stays the working copy (the desk's own stores write it at once); signed in, every change
// is also PUT to /api/starknet/desk-prefs after 1.5 s, and on sign-in the wallet's copy is read once (none there: this
// browser's is uploaded; one there: it wins, "Loaded your saved desk layout"). Signed out or offline: exactly as before.
//
// Signed in means an EXISTING session of the desk's wallet, no new signature: the account sign-in token of the EVM
// wallet (lib/client/account.ts, when accounts are on) or the Starknet wallet's "STARKPad orders" capability
// (lib/client/starknetConditions.ts). Neither message is changed here.
import { useEffect, useSyncExternalStore } from "react";
import { withBase } from "@/lib/basePath";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { SESSION_EVENT, sessionHeaders, signIn as accountSignIn, signOut as accountSignOut } from "@/lib/client/account";
import { ensureSnAuth, snAuthHeaders } from "@/lib/client/starknetConditions";
import type { Connected } from "@/lib/client/communityWallets";
import { snKey } from "@/lib/starknet/conditions";
import { DESK_PREFS_EVENT, emptyDeskPrefs, type DeskPrefs } from "@/lib/starknet/deskPrefs";
import { createDeskPrefsSync, type DeskPrefsSync, type SyncAuth, type SyncState } from "@/lib/starknet/deskPrefsSync";
import { HIDE_KEY, LABELS_KEY, LAYOUT_KEY, parseHide, parseLabels, parseLayout } from "@/lib/starknet/deskLayout";
import { ALERTS_KEY, ALERT_SETTINGS_KEY, parseAlertSettings, parseRules, type AlertRule } from "@/lib/starknet/holderAlerts";
import { STRK_ALERTS_KEY, parseStrkAlerts } from "@/lib/starknet/strkAlerts";
import { DESK_RECENT_KEY, readRecentTokens } from "@/lib/starknet/deskRecent";
import { reloadDeskLayoutStore } from "@/lib/client/deskLayout";
import { reloadDeskAlertsStore } from "@/lib/client/deskAlerts";
import { reloadStrkAlertsStore } from "@/lib/client/strkAlerts";

/** Fired after the wallet's copy was written to this browser (the desk re-reads its recent tokens). */
export const DESK_PREFS_APPLIED = "starkpad:desk-prefs-applied";
const API = "/api/starknet/desk-prefs";
const ALERT_PREFIX = ALERTS_KEY("");
const TOKEN_KEY = /^0x[0-9a-f]{1,64}$/;

const read = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private window */ } };
const json = (raw: string | null): unknown => { try { return JSON.parse(raw ?? "null"); } catch { return null; } };

/** This browser's desk prefs, through the desk's own parsers. */
export function readLocalDeskPrefs(): DeskPrefs {
  const p = emptyDeskPrefs(Date.now());
  const lay = read(LAYOUT_KEY);
  p.layout = lay ? parseLayout(lay, false) : null;
  p.labels = parseLabels(read(LABELS_KEY));
  p.hide = parseHide(read(HIDE_KEY));
  const alerts: Record<string, AlertRule[]> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(ALERT_PREFIX)) continue;
      const t = k.slice(ALERT_PREFIX.length);
      const raw = read(k);
      if (!TOKEN_KEY.test(t) || !raw) continue;
      const r = parseRules(raw);
      if (r.length) alerts[t] = r;
    }
  } catch { /* private window */ }
  p.alerts = alerts;
  const as = read(ALERT_SETTINGS_KEY);
  p.alertSettings = as ? parseAlertSettings(as) : null;
  p.strkAlerts = parseStrkAlerts(read(STRK_ALERTS_KEY));
  p.recent = readRecentTokens(json(read(DESK_RECENT_KEY)));
  return p;
}

/** Write the wallet's copy over this browser's (the server wins), then let every desk store read it back. */
export function applyLocalDeskPrefs(p: DeskPrefs): void {
  write(LAYOUT_KEY, p.layout ? JSON.stringify(p.layout) : null);
  write(LABELS_KEY, Object.keys(p.labels).length ? JSON.stringify(p.labels) : null);
  write(HIDE_KEY, JSON.stringify(p.hide));
  try {
    const old: string[] = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(ALERT_PREFIX)) old.push(k); }
    for (const k of old) if (!(k.slice(ALERT_PREFIX.length) in p.alerts)) localStorage.removeItem(k);
  } catch { /* private window */ }
  for (const [t, r] of Object.entries(p.alerts)) write(ALERTS_KEY(t), r.length ? JSON.stringify(r) : null);
  write(ALERT_SETTINGS_KEY, p.alertSettings ? JSON.stringify(p.alertSettings) : null);
  write(STRK_ALERTS_KEY, p.strkAlerts.length ? JSON.stringify(p.strkAlerts) : null);
  write(DESK_RECENT_KEY, p.recent.length ? JSON.stringify(p.recent) : null);
  reloadDeskLayoutStore();
  reloadDeskAlertsStore();
  reloadStrkAlertsStore();
  window.dispatchEvent(new Event(DESK_PREFS_APPLIED));
}

async function fetchJson(method: "GET" | "PUT", headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: unknown }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8_000);
  try {
    const r = await fetch(withBase(API), {
      method, cache: "no-store", signal: ctl.signal,
      headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  } finally { clearTimeout(t); }
}

let engine: DeskPrefsSync | null = null;
function getEngine(): DeskPrefsSync {
  if (!engine) {
    engine = createDeskPrefsSync({
      fetchJson, readLocal: readLocalDeskPrefs, applyLocal: applyLocalDeskPrefs,
      // a dead account token is dropped (the next sign-in signs again); a Starknet capability simply runs out
      onUnauthorized: (a) => { if (a.id.startsWith("evm:")) accountSignOut(a.id.slice(4)); },
    });
    window.addEventListener(DESK_PREFS_EVENT, (e) => { if ((e as CustomEvent<{ now?: boolean }>).detail?.now) void engine!.flush(); else engine!.changed(); });
  }
  return engine;
}

// the sign-in the status line offers (set by the desk, which knows the connected wallets)
let signInFn: (() => Promise<void>) | null = null;
const signSubs = new Set<() => void>();
const setSignIn = (f: (() => Promise<void>) | null) => { signInFn = f; signSubs.forEach((s) => s()); };

/** The session the desk's wallet already holds in this browser (never prompts). The desk's own wallet order: the EVM
 *  wallet first (its account sign-in, when accounts are on), then the Starknet wallet (its orders capability). */
function currentAuth(evmOwner?: string, snOwner?: string): SyncAuth | null {
  if (evmOwner && ACCOUNTS_ENABLED) {
    const h = sessionHeaders(evmOwner);
    if (Object.keys(h).length) return { id: `evm:${evmOwner.toLowerCase()}`, headers: h };
  }
  const sk = snKey(snOwner);
  if (sk) {
    const h = snAuthHeaders(sk);
    if (Object.keys(h).length) return { id: `sn:${sk}`, headers: h };
  }
  return null;
}

let lastAuth: SyncAuth | null = null;
/** The signed session the desk's prefs sync uses right now (headers proving the wallet), or null when signed out. The
 *  tab-closed alerts (lib/client/deskPush.ts) use the same session: no new signature. */
export const deskSessionHeaders = (): Record<string, string> | null => (lastAuth ? { ...lastAuth.headers } : null);

/** Run by the desk: follows the connected wallets' sessions and keeps the engine signed in or out. */
export function useDeskPrefsSync(evmOwner: string | undefined, snOwner: string | undefined, snConn: Connected | null | undefined): void {
  useEffect(() => {
    const e = getEngine();
    const sync = () => { lastAuth = currentAuth(evmOwner, snOwner); void e.setAuth(lastAuth); };
    sync();
    // a session can appear or run out without an event here (a Starknet capability lives in sessionStorage): look again
    const iv = setInterval(sync, 5_000);
    window.addEventListener(SESSION_EVENT, sync);
    window.addEventListener("storage", sync);
    const canEvm = !!evmOwner && ACCOUNTS_ENABLED, canSn = !!snOwner && !!snConn;
    setSignIn(canEvm || canSn ? async () => {
      if (canEvm) await accountSignIn(evmOwner!);
      else await ensureSnAuth(snConn!, snOwner!);
      sync();
    } : null);
    return () => {
      clearInterval(iv);
      window.removeEventListener(SESSION_EVENT, sync);
      window.removeEventListener("storage", sync);
      setSignIn(null);
    };
  }, [evmOwner, snOwner, snConn]);
}

const BROWSER_STATE: SyncState = { mode: "browser", note: "", offline: false, loading: false, tooBig: false };
/** The status line's state (page.tsx). */
export function useDeskPrefsStatus(): { state: SyncState; signIn: (() => Promise<void>) | null; clearNote: () => void } {
  const state = useSyncExternalStore((f) => getEngine().subscribe(f), () => getEngine().getState(), () => BROWSER_STATE);
  const signIn = useSyncExternalStore((f) => { signSubs.add(f); return () => { signSubs.delete(f); }; }, () => signInFn, () => null);
  return { state, signIn, clearNote: () => getEngine().clearNote() };
}
