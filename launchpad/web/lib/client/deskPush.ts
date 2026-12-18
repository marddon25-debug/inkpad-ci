"use client";
// The bundle desk's "Push to this device when the tab is closed" (lib/starknet/deskPush.ts is the pure part, the
// server pass lib/server/starknet/deskPush.ts). Turning it on subscribes THIS browser (the site's service worker,
// public/unipad-sw.js) for the signed-in wallet; the wallet's rules are the desk prefs it already saves. While a desk tab
// is open it tells the server every minute (and once more when it closes), so the server stays quiet and the tab alerts
// by itself: never both. Uses the desk's existing signed session (lib/client/deskPrefs.ts): no new signature.
import { useEffect, useSyncExternalStore } from "react";
import { withBase } from "@/lib/basePath";
import { deskSessionHeaders } from "@/lib/client/deskPrefs";
import { DESK_PUSH_HEARTBEAT_MS } from "@/lib/starknet/deskPush";

const API = "/api/starknet/desk-push";
const DEVICE_KEY = "starkpad.desk-push.v1";

export interface DeskPushState { enabled: boolean; on: boolean; devices: number; known: boolean }
let state: DeskPushState = { enabled: false, on: false, devices: 0, known: false };
const subs = new Set<() => void>();
const set = (p: Partial<DeskPushState>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useDeskPushState = () => useSyncExternalStore(subscribe, () => state, () => state);

const supported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const deviceEndpoint = (): string | null => { try { return localStorage.getItem(DEVICE_KEY); } catch { return null; } };
const keyBytes = (b64u: string): Uint8Array => {
  const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

async function call(body: Record<string, unknown>, keepalive = false): Promise<Record<string, unknown>> {
  const h = deskSessionHeaders();
  if (!h) throw new Error("Sign in with your wallet first: the desk saves your alerts to it.");
  const r = await fetch(withBase(API), { method: "POST", cache: "no-store", keepalive, headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "Couldn't reach the server.");
  return j;
}

/** Whether the server offers it and whether THIS device is on (asked once per desk open, and after a change). */
export async function refreshDeskPush(): Promise<DeskPushState> {
  try {
    const h = deskSessionHeaders() ?? {};
    const r = await fetch(withBase(API), { cache: "no-store", headers: h });
    const j = (await r.json().catch(() => ({}))) as { enabled?: boolean; on?: boolean; devices?: number };
    set({ enabled: j.enabled === true, on: j.on === true && !!deviceEndpoint(), devices: Number(j.devices) || 0, known: true });
  } catch { set({ known: true }); }
  return state;
}

/** Turn it on for this browser: notification permission, the service worker's push subscription, the server. */
export async function enableDeskPush(): Promise<void> {
  if (!supported()) throw new Error("This browser can't receive push alerts.");
  if (!deskSessionHeaders()) throw new Error("Sign in with your wallet first: the desk saves your alerts to it.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications are blocked for this site. Allow them in the browser's settings.");
  const reg = await navigator.serviceWorker.register(withBase("/unipad-sw.js"), { scope: withBase("/") });
  await navigator.serviceWorker.ready;
  const info = (await (await fetch(withBase(API), { cache: "no-store" })).json().catch(() => ({}))) as { publicKey?: string };
  if (!info.publicKey) throw new Error("Tab-closed alerts aren't available right now.");
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(info.publicKey) as BufferSource }));
  const j = await call({ action: "subscribe", subscription: sub.toJSON() });
  try { localStorage.setItem(DEVICE_KEY, sub.endpoint); } catch { /* private window */ }
  set({ on: true, devices: Number(j.devices) || 1 });
  void sendAlive();
}

/** Turn it off for this browser (the browser's subscription stays: the order alerts may use it). */
export async function disableDeskPush(): Promise<void> {
  let endpoint = deviceEndpoint();
  if (!endpoint && supported()) endpoint = (await (await navigator.serviceWorker.getRegistration(withBase("/")))?.pushManager.getSubscription())?.endpoint ?? null;
  try { localStorage.removeItem(DEVICE_KEY); } catch { /* private window */ }
  set({ on: false });
  if (endpoint) { const j = await call({ action: "unsubscribe", endpoint }); set({ devices: Number(j.devices) || 0 }); }
}

// ── presence: an open desk tab keeps the server quiet for its wallet ──
interface Ctx { token: string; devs: string[]; mine: string[] }
let ctx: Ctx | null = null;
let mounts = 0;
let timer: ReturnType<typeof setInterval> | null = null;
async function sendAlive(): Promise<void> {
  if (!state.enabled || !deskSessionHeaders()) return;
  try {
    const j = await call({ action: "alive", ...(ctx ? { token: ctx.token, devs: ctx.devs, mine: ctx.mine } : {}) });
    const on = j.on === true && !!deviceEndpoint();
    if (on !== state.on) set({ on });
  } catch { /* next beat */ }
}
const bye = () => { if (state.enabled && deskSessionHeaders()) void call({ action: "bye" }, true).catch(() => {}); };
const back = () => { if (document.visibilityState === "visible") void sendAlive(); };

/** Mounted by the desk's alert engines: while any is mounted the tab says it is open (every minute, and when it comes
 *  back); on close it says goodbye. `c`: the token's DEV and our desk wallets, for the server's rules. */
export function useDeskPushPresence(c?: { token: string; devs: ReadonlySet<string>; mine: ReadonlySet<string> }): void {
  useEffect(() => {
    if (mounts++ === 0) {
      void refreshDeskPush().then(() => sendAlive());
      timer = setInterval(() => void sendAlive(), DESK_PUSH_HEARTBEAT_MS);
      window.addEventListener("pagehide", bye);
      document.addEventListener("visibilitychange", back);
    }
    return () => {
      if (--mounts === 0) {
        if (timer) clearInterval(timer);
        timer = null;
        window.removeEventListener("pagehide", bye);
        document.removeEventListener("visibilitychange", back);
        bye();
      }
    };
  }, []);
  // the token's context: sent with the next beat, and at once when it changes
  const key = c?.token ? `${c.token.toLowerCase()}|${[...c.devs].sort().join()}|${[...c.mine].sort().join()}` : "";
  useEffect(() => {
    if (!c?.token) return;
    ctx = { token: c.token.toLowerCase(), devs: [...c.devs].slice(0, 500), mine: [...c.mine].slice(0, 500) };
    void sendAlive();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}
