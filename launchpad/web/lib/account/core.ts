// Framework-free core of UniPad accounts: the sign-in session message + token, username rules,
// avatar validation and text cleaning. No I/O and no "server-only", so the browser builds the exact
// bytes the server verifies and scripts/account-core.test.mjs can exercise it directly.
//
// SIGN-IN IS ONE WALLET SIGNATURE, NO PASSWORD. The wallet signs `sessionMessage(...)` (free,
// off-chain); the browser keeps the resulting token and sends it as `x-account-session`. The server
// rebuilds the message from the token's fields and verifies the signature (ERC-1271 aware), so the
// token proves "this wallet said this browser may act for it until <exp>" and nothing more. It never
// authorizes moving funds: trades are always a separate wallet signature.

export const SESSION_TTL_MS = 3 * 24 * 60 * 60 * 1000; // what the browser asks for
export const SESSION_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000; // the server refuses anything longer
export const SESSION_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const SESSION_HEADER = "x-account-session";
/** Sign-ins from here on must name the site (EIP-4361 "Sign-In with Ethereum" message, so the wallet itself warns when
 *  another site asks for it). Older site-less tokens stay valid until they expire (7 days at most). Audit 2026-11-02 SEC-3:
 *  the old message named no site, so a phishing page could collect a working UniPad sign-in. */
export const SESSION_SITE_REQUIRED_FROM = Date.parse("2026-11-03T00:00:00Z");
const SESSION_CHAIN_ID = 5042; // Arc mainnet, where an ERC-1271 smart-account signature is checked
const STATEMENT = "Sign in to UniPad. Free and off-chain. Lets this browser edit your UniPad profile, follow wallets, post callouts and manage your alerts and watched orders. It cannot move funds or sign trades.";
/** The same sentence in STARKPad's own name, for a sign-in made on STARKPad (claim `b: "sp"`): UniPad's name never
 *  shows there (owner 2026-12-08). A claim, not a host check, so tokens signed before it stay valid with the old text. */
const STATEMENT_STARKPAD = STATEMENT.replace(/UniPad/g, "STARKPad");

import { getAddress } from "viem";

const ADDR = /^0x[0-9a-fA-F]{40}$/;

export interface SessionClaims {
  /** lowercase wallet */
  a: string;
  /** issued-at, ms */
  iat: number;
  /** expiry, ms */
  exp: number;
  /** random nonce, so two sign-ins never produce the same bytes */
  n: string;
  /** the site host the wallet signed in to (e.g. "unipad.club"); absent only on pre-2026-11-03 tokens */
  d?: string;
  /** whose name the signed sentence carries: "sp" = STARKPad's; absent = UniPad's (every token before 2026-12-08) */
  b?: "sp";
}

const HOST = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/;

export function sessionMessage(c: SessionClaims): string {
  if (c.d) {
    return [
      `${c.d} wants you to sign in with your Ethereum account:`,
      getAddress(c.a),
      "",
      c.b === "sp" ? STATEMENT_STARKPAD : STATEMENT,
      "",
      `URI: ${/^(localhost|127\.0\.0\.1)(:|$)/.test(c.d) ? "http" : "https"}://${c.d}`,
      "Version: 1",
      `Chain ID: ${SESSION_CHAIN_ID}`,
      `Nonce: ${c.n}`,
      `Issued At: ${new Date(c.iat).toISOString()}`,
      `Expiration Time: ${new Date(c.exp).toISOString()}`,
    ].join("\n");
  }
  return [
    "Sign in to UniPad",
    `Wallet: ${c.a.toLowerCase()}`,
    `Issued: ${new Date(c.iat).toISOString()}`,
    `Expires: ${new Date(c.exp).toISOString()}`,
    `Nonce: ${c.n}`,
    "",
    "Free and off-chain. Lets this browser edit your UniPad profile, follow wallets, post callouts and manage your alerts and watched orders. It cannot move funds or sign trades.",
  ].join("\n");
}

const b64e = (s: string): string => (typeof Buffer !== "undefined" ? Buffer.from(s, "utf8").toString("base64") : btoa(unescape(encodeURIComponent(s))));
const b64d = (s: string): string => (typeof Buffer !== "undefined" ? Buffer.from(s, "base64").toString("utf8") : decodeURIComponent(escape(atob(s))));

export function encodeSession(c: SessionClaims, signature: string): string {
  return b64e(JSON.stringify({ ...c, a: c.a.toLowerCase(), sig: signature }));
}

/** Parse + shape-check a token (no signature check). null on anything malformed or out of window. */
export function decodeSession(token: string | null | undefined, now = Date.now()): { claims: SessionClaims; signature: `0x${string}` } | null {
  if (!token || token.length > 4096) return null;
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(b64d(token));
  } catch {
    return null;
  }
  if (!p || typeof p !== "object") return null;
  const a = typeof p.a === "string" ? p.a : "";
  const iat = Number(p.iat);
  const exp = Number(p.exp);
  const n = typeof p.n === "string" ? p.n : "";
  const sig = typeof p.sig === "string" ? p.sig : "";
  const d = p.d === undefined ? undefined : typeof p.d === "string" && HOST.test(p.d) ? p.d : null;
  if (d === null) return null;
  if (p.b !== undefined && (p.b !== "sp" || d === undefined)) return null; // the only brand marker there is, and only on a site-bound token
  const b = p.b === "sp" ? ({ b: "sp" } as const) : {};
  if (d === undefined && iat >= SESSION_SITE_REQUIRED_FROM) return null;
  if (d !== undefined && !/^[0-9a-zA-Z]{8,64}$/.test(n)) return null; // EIP-4361 nonces are alphanumeric
  if (!ADDR.test(a) || a !== a.toLowerCase()) return null;
  if (!/^[0-9a-zA-Z_-]{8,64}$/.test(n)) return null;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return null;
  if (iat > now + SESSION_CLOCK_SKEW_MS || exp <= now || exp <= iat || exp - iat > SESSION_MAX_TTL_MS) return null;
  if (!/^0x[0-9a-fA-F]{130,}$/.test(sig) || sig.length > 4000) return null;
  return { claims: d ? { a, iat, exp, n, d, ...b } : { a, iat, exp, n }, signature: sig as `0x${string}` };
}

// ---- usernames ----
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 20;
const RESERVED = new Set([
  "admin", "administrator", "unipad", "pad", "support", "help", "official", "team", "staff", "mod", "moderator",
  "api", "app", "www", "root", "system", "null", "undefined", "me", "settings", "callouts", "leaderboard", "dev", "owner",
  "circle", "arc", "usdc", "security", "wallet", "launchpad",
]);
export const normalizeUsername = (v: unknown): string => String(v ?? "").trim().replace(/^@/, "").toLowerCase();
/** null when valid, else the reason. Lowercase [a-z0-9_], 3-20, not a hex address, not reserved. */
export function validateUsername(v: unknown): string | null {
  const u = normalizeUsername(v);
  if (u.length < USERNAME_MIN || u.length > USERNAME_MAX) return `Usernames are ${USERNAME_MIN}-${USERNAME_MAX} characters.`;
  if (!/^[a-z0-9_]+$/.test(u)) return "Use letters, numbers and underscores only.";
  if (/^0x[0-9a-f]*$/.test(u)) return "A username can't look like a wallet address.";
  if (/^_|_$/.test(u) || u.includes("__")) return "No leading, trailing or double underscores.";
  if (RESERVED.has(u) || u.startsWith("unipad") || u.startsWith("pad")) return "That username is reserved.";
  return null;
}

// ---- avatars ----
export const AVATAR_MAX_BYTES = 48 * 1024;
export type AvatarMime = "image/png" | "image/jpeg" | "image/webp";
/** Validate a data: URL avatar. Raster only (no SVG: it can carry script), magic bytes must match
 *  the declared type, and the decoded image must fit AVATAR_MAX_BYTES. */
export function parseAvatar(dataUrl: unknown): { mime: AvatarMime; bytes: Uint8Array } | { error: string } {
  const s = String(dataUrl ?? "");
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(s);
  if (!m) return { error: "Avatar must be a PNG, JPEG or WebP image." };
  if (m[2].length > Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 4) return { error: "Avatar is too large (48 KB max)." };
  const bin = typeof Buffer !== "undefined" ? new Uint8Array(Buffer.from(m[2], "base64")) : Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  if (bin.length === 0 || bin.length > AVATAR_MAX_BYTES) return { error: "Avatar is too large (48 KB max)." };
  const mime = m[1] as AvatarMime;
  const sig = (arr: number[], off = 0) => arr.every((b, i) => bin[off + i] === b);
  const ok =
    mime === "image/png" ? sig([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    : mime === "image/jpeg" ? sig([0xff, 0xd8, 0xff])
    : sig([0x52, 0x49, 0x46, 0x46]) && sig([0x57, 0x45, 0x42, 0x50], 8);
  if (!ok) return { error: "Avatar file does not match its image type." };
  return { mime, bytes: bin };
}

// ---- text ----
export const NOTE_MAX = 280;
/** Same cleaning the profile name/bio use: no angle brackets, collapsed whitespace, idempotent. */
export const cleanText = (v: unknown, n: number): string =>
  String(v ?? "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n)
    .trim();
