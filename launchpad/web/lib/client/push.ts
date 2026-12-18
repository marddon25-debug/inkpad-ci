"use client";
// Browser push for order alerts: register the UniPad service worker, subscribe with the server's
// VAPID key and hand the subscription to /api/push for this wallet. The OS shows the alert even with
// the tab closed; tapping it opens the token page with the order's one-tap sign ready.
import { withBase } from "@/lib/basePath";
import { pushAuthHeaders } from "@/lib/client/conditions";
import { siteNameHere } from "@/lib/site";

export const pushSupported = (): boolean =>
  typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function registration(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register(withBase("/unipad-sw.js"), { scope: withBase("/") });
}

const keyBytes = (b64u: string): Uint8Array => {
  const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

export async function pushEnabled(): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== "granted") return false;
  const reg = await navigator.serviceWorker.getRegistration(withBase("/"));
  return !!(await reg?.pushManager.getSubscription());
}

/** `auth`: the headers that prove the wallet (default: the Arc order capability; Starknet passes its x-sn-cond-auth). */
export async function enablePush(maker: string, auth?: Record<string, string>): Promise<void> {
  if (!pushSupported()) throw new Error("This browser doesn't support push alerts.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications are blocked for this site. Allow them in your browser settings.");
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const r = await fetch(withBase("/api/push"), { cache: "no-store" });
  const { publicKey } = await r.json();
  if (!publicKey) throw new Error("Push alerts aren't available right now.");
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) as BufferSource }));
  const headers = auth ?? (await pushAuthHeaders(maker));
  const res = await fetch(withBase("/api/push"), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ maker, action: "subscribe", subscription: sub.toJSON() }) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || "Couldn't turn on alerts.");
}

export async function disablePush(maker: string, auth?: Record<string, string>): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration(withBase("/"));
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  const headers = auth ?? (await pushAuthHeaders(maker).catch(() => ({})));
  await fetch(withBase("/api/push"), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ maker, action: "unsubscribe", endpoint: sub.endpoint }) }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

/** A local OS notification while a UniPad tab is open but hidden (no server round trip). */
export async function localNotify(title: string, body: string, url: string, tag: string): Promise<void> {
  if (!pushSupported() || Notification.permission !== "granted") return;
  const reg = (await navigator.serviceWorker.getRegistration(withBase("/"))) ?? (await registration().catch(() => null));
  await reg?.showNotification(title, { body, tag, data: { url }, icon: withBase(siteNameHere() === "STARKPad" ? "/starkpad-180.png" : "/unipad-180.png") }).catch(() => {});
}
