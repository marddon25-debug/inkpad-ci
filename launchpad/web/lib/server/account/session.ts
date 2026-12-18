import "server-only";
import crypto from "node:crypto";
import { verifySignature } from "@/lib/server/verify";
import { decodeSession, sessionMessage, SESSION_HEADER } from "@/lib/account/core";
import { revokedBefore } from "./store";

// Server half of "sign in with the connected wallet". The token is the wallet's own signature over
// lib/account/core.ts's sessionMessage, so verifying it needs no server secret and no session table:
// rebuild the message from the token's claims and check the signature (ERC-1271 aware, so a smart
// account can sign in too). A per-wallet `revokedBefore` lets "sign out everywhere" kill older tokens.

const VERIFIED_MAX = 5_000;
// sha256(token) -> { address, exp }. Signature checks can cost an RPC (1271), so a verified token is
// remembered until it expires; the revocation check still runs on every call (it is a KV read).
const verified = new Map<string, { address: string; exp: number; iat: number }>();

const hashOf = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

// The hosts a sign-in may name: this site's public host, the host this request reached, and the app's own hosts.
const SITE_HOSTS = ["unipad.club", "www.unipad.club", "starkpad-fun.fly.dev"];
export function sessionHosts(req?: Request): Set<string> {
  const out = new Set(SITE_HOSTS);
  try { const s = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim(); if (s) out.add(new URL(s).host); } catch { /* unset */ }
  const h = req?.headers.get("x-forwarded-host") ?? req?.headers.get("host");
  if (h) out.add(h.toLowerCase());
  return out;
}

/** The wallet a session token speaks for, or null (malformed, expired, bad signature, revoked, another site's). */
export async function verifySessionToken(token: string | null | undefined, now = Date.now(), hosts: Set<string> = sessionHosts()): Promise<string | null> {
  const d = decodeSession(token, now);
  if (!d) return null;
  if (d.claims.d && !hosts.has(d.claims.d)) return null;
  const h = hashOf(token!);
  let hit = verified.get(h);
  if (!hit) {
    const ok = await verifySignature(d.claims.a, sessionMessage(d.claims), d.signature, "arc-mainnet").catch(() => false);
    if (!ok) return null;
    hit = { address: d.claims.a, exp: d.claims.exp, iat: d.claims.iat };
    verified.set(h, hit);
    if (verified.size > VERIFIED_MAX) {
      for (const [k, v] of verified) if (v.exp <= now) verified.delete(k);
      while (verified.size > VERIFIED_MAX) verified.delete(verified.keys().next().value!);
    }
  }
  if (hit.exp <= now) {
    verified.delete(h);
    return null;
  }
  if (hit.iat < (await revokedBefore(hit.address))) return null;
  return hit.address;
}

export function sessionFrom(req: Request): Promise<string | null> {
  return verifySessionToken(req.headers.get(SESSION_HEADER), Date.now(), sessionHosts(req));
}

/** Throws a 401 (exposed) unless the request carries a valid session; returns the wallet. */
export async function requireSession(req: Request): Promise<string> {
  const who = await sessionFrom(req);
  if (!who) throw Object.assign(new Error("Sign in with your wallet first."), { status: 401, expose: true });
  return who;
}
