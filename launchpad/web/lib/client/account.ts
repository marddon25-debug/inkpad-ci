"use client";
// Browser side of UniPad accounts: one wallet signature signs you in (no password), the token lives
// in this browser's localStorage and rides on every account / callout / order call as
// x-account-session. The server re-verifies it each time; nothing here is trusted.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { encodeSession, decodeSession, sessionMessage, SESSION_HEADER, SESSION_TTL_MS } from "@/lib/account/core";
import { isStarkpadHost } from "@/lib/site";
import type { CalloutOut, BoardRow } from "@/lib/server/account/callouts";

export type { CalloutOut, BoardRow };
export const SESSION_EVENT = "unipad:session";
const storeKey = (a: string) => "unipad.session." + a.toLowerCase();

/** A live session token for `address`, or null. Never prompts. */
export function cachedSession(address?: string | null): string | null {
  if (!address || typeof window === "undefined") return null;
  try {
    const t = localStorage.getItem(storeKey(address));
    if (!t) return null;
    const d = decodeSession(t);
    if (!d || d.claims.a !== address.toLowerCase() || d.claims.exp - Date.now() < 60_000) {
      localStorage.removeItem(storeKey(address));
      return null;
    }
    return t;
  } catch {
    return null;
  }
}

const nonce = () => {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

/** Prompt ONE wallet signature and keep the session. Returns the token. */
export async function signIn(address: string): Promise<string> {
  const existing = cachedSession(address);
  if (existing) return existing;
  const now = Date.now();
  // on STARKPad the signed sentence carries STARKPad's name (lib/account/core.ts, claim b)
  const claims = { a: address.toLowerCase(), iat: now, exp: now + SESSION_TTL_MS, n: nonce(), d: window.location.host.toLowerCase(), ...(isStarkpadHost(window.location.hostname) ? ({ b: "sp" } as const) : {}) };
  const signature = await signMessage(wagmiConfig, { account: address as `0x${string}`, message: sessionMessage(claims) });
  const token = encodeSession(claims, signature);
  try { localStorage.setItem(storeKey(address), token); } catch { /* private mode: this tab only */ }
  window.dispatchEvent(new Event(SESSION_EVENT));
  return token;
}

export function signOut(address: string): void {
  try { localStorage.removeItem(storeKey(address)); } catch { /* ignore */ }
  window.dispatchEvent(new Event(SESSION_EVENT));
}

export async function signOutEverywhere(address: string): Promise<void> {
  const t = cachedSession(address);
  if (t) await fetch(withBase("/api/account/session"), { method: "POST", headers: { "content-type": "application/json", [SESSION_HEADER]: t }, body: JSON.stringify({ action: "revoke" }) }).catch(() => {});
  signOut(address);
}

export const sessionHeaders = (address?: string | null): Record<string, string> => {
  const t = cachedSession(address);
  return t ? { [SESSION_HEADER]: t } : {};
};

/** The connected wallet + whether this browser holds a session for it. */
export function useSession() {
  const { address } = useAccount();
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const sync = () => setSignedIn(!!cachedSession(address));
    sync();
    window.addEventListener(SESSION_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(SESSION_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [address]);
  const doSignIn = useCallback(async () => {
    if (!address) throw new Error("Connect a wallet first.");
    setBusy(true);
    try {
      return await signIn(address);
    } finally {
      setBusy(false);
    }
  }, [address]);
  return { address: address?.toLowerCase(), signedIn: !!address && signedIn, busy, signIn: doSignIn, signOut: () => address && signOut(address) };
}

async function call<T>(path: string, address: string, body: Record<string, unknown>): Promise<T> {
  const token = await signIn(address); // prompts only when there is no live session
  const r = await fetch(withBase(path), { method: "POST", headers: { "content-type": "application/json", [SESSION_HEADER]: token }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) signOut(address); // revoked or expired server-side: drop it so the next try re-signs
  if (!r.ok) throw new Error(d?.error || `Request failed (${r.status}).`);
  return d as T;
}

export interface AccountCard {
  address: string;
  username: string;
  avatar: string;
  followers: number;
  following: number;
  createdAt: number;
  viewerFollows?: boolean;
}

export const saveUsername = (address: string, username: string) => call<{ username: string }>("/api/account", address, { action: "username", username });
export const saveAvatar = (address: string, dataUrl: string | null) => call<{ avatar: string }>("/api/account", address, { action: "avatar", dataUrl });
export const follow = (address: string, target: string, on: boolean) => call<{ following: boolean }>("/api/account/follow", address, { target, follow: on });
export const postCallout = (address: string, chain: string, token: string, note: string) => call<{ call: CalloutOut }>("/api/callouts", address, { action: "create", chain, token, note });
export const hideCallout = (address: string, id: string, hidden = true) => call<{ call: CalloutOut }>("/api/callouts", address, { action: "hide", id, hidden });
export const closeCallout = (address: string, id: string) => call<{ call: CalloutOut }>("/api/callouts", address, { action: "close", id });

/** Square-crop and downscale an image file to a ≤48 KB WebP/JPEG data URL (128 px). */
export async function avatarDataUrl(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error("Choose a PNG, JPEG, WebP or GIF image.");
  if (file.size > 10 * 1024 * 1024) throw new Error("That image is over 10 MB.");
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Your browser can't resize images.");
  ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 128, 128);
  for (const [type, q] of [["image/webp", 0.85], ["image/jpeg", 0.85], ["image/jpeg", 0.6]] as const) {
    const url = canvas.toDataURL(type, q);
    if (url.startsWith(`data:${type}`) && url.length < 60_000) return url;
  }
  throw new Error("Couldn't shrink that image enough. Try another one.");
}

/** Is the connected wallet the platform owner? Only decides whether moderation buttons SHOW; the
 *  server re-checks the signed-in wallet on every moderation call. */
export function useIsOwner(address?: string): boolean {
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    setOwner(false);
    if (!address) return;
    let live = true;
    fetch(withBase(`/api/viewer-role?address=${address}`)).then((r) => r.json()).then((d) => { if (live) setOwner(!!d?.owner); }).catch(() => {});
    return () => { live = false; };
  }, [address]);
  return owner;
}

export const userHref = (a: { address: string; username?: string }) => `/u/${a.username || a.address.toLowerCase()}`;
