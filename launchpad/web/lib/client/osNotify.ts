"use client";
// An alert as a macOS / Windows notification (owner 2026-12-13: "notifications gotta be pushed in my macbook"): through
// the site's service worker (lib/client/push.ts localNotify) so it shows even while the browser is in the background and
// stays in the OS notification centre; clicking it opens `url`. Falls back to a plain page Notification.
import { localNotify } from "./push";

export function osNotify(title: string, body: string, tag: string, url: string): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const plain = () => { try { new Notification(title, { body, tag }); } catch { /* not allowed here */ } };
  if (!("serviceWorker" in navigator)) { plain(); return; }
  void localNotify(title, body, url, tag).catch(plain);
}
