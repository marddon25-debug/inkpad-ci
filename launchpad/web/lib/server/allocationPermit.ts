// POST /api/launch/allocation-permit - the passkey gate for keeping supply aside at an Arc launch.
//
// The passkey decides who may CREATE allocations, nothing else: the permit it unlocks is an
// EIP-712 signature by `allocSigner` that ArcV3Launcher.launchWithAllocations requires from any
// non-owner creator, bound to chain, launcher, creator, the exact allocation list, the token's
// name/symbol/salt, a deadline and a single-use nonce. Disclosure is never gated.
//
// Secrets come ONLY from the runtime environment (Fly secrets): SUPPLY_ASIDE_PASSKEY_SALT,
// SUPPLY_ASIDE_PASSKEY_SCRYPT (hex of scrypt(passkey, salt, 32)), ALLOC_SIGNER_KEY. Nothing here
// logs the passkey, the key or the signature input; every refusal reads the same.
import { SUPPLY_ASIDE_WALLETS } from "../supplyAsideWallets";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import {
  ARC_ALLOC_CHAIN_ID, ARC_ALLOC_HARD_CAP_BPS, ARC_ALLOC_MAX, ARC_ALLOC_PERMIT_MAX_TTL_SECONDS, ARC_ALLOC_PERMIT_TYPES,
  arcAllocDomain, arcAllocationError, type ArcAllocation,
} from "@/lib/arcAllocations";

export const PERMIT_WINDOW_MS = 15 * 60_000;
export const PERMIT_MAX_TRIES = 5;
/** Server-wide scrypt attempts per window, whatever the caller IP says (audit C-1: a forged IP
 *  header must not buy unlimited passkey guesses or pin the CPU). */
export const PERMIT_MAX_GLOBAL = 120;
export const REFUSED = "Permit refused.";
export const NOT_CONFIGURED = "not configured";
export const TOO_MANY = "Too many attempts. Try again later.";

export interface PermitEnv {
  SUPPLY_ASIDE_PASSKEY_SALT?: string;
  SUPPLY_ASIDE_PASSKEY_SCRYPT?: string;
  ALLOC_SIGNER_KEY?: string;
}
export interface PermitCtx {
  ip: string;
  env: PermitEnv;
  /** The configured Arc launcher (server config, never the request), or null when not deployed. */
  launcher: string | null;
  /** The launcher's EIP-712 domain name when it is not the default (the AS launcher signs "ArcV4LauncherAS"). */
  domainName?: string;
  nowMs?: number;
}
export interface PermitReply { status: number; body: Record<string, unknown> }

// Sliding window, per IP and per creator, bounded memory. Every attempt counts, good or bad.
const hits = new Map<string, number[]>();
const MAX_KEYS = 10_000;
export function permitRateLimit(key: string, now: number, max = PERMIT_MAX_TRIES): boolean {
  if (hits.size > MAX_KEYS) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < PERMIT_WINDOW_MS)) hits.delete(k);
    for (const k of hits.keys()) { if (hits.size <= MAX_KEYS) break; hits.delete(k); }
  }
  const arr = (hits.get(key) ?? []).filter((t) => now - t < PERMIT_WINDOW_MS);
  if (arr.length >= max) { hits.set(key, arr); return false; }
  arr.push(now);
  hits.set(key, arr);
  return true;
}
/** Tests only. */
export function resetPermitRateLimit() { hits.clear(); }

const HEX32 = /^[0-9a-fA-F]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function secrets(env: PermitEnv) {
  const salt = env.SUPPLY_ASIDE_PASSKEY_SALT ?? "";
  const hash = (env.SUPPLY_ASIDE_PASSKEY_SCRYPT ?? "").replace(/^0x/, "");
  const key = env.ALLOC_SIGNER_KEY ?? "";
  if (!salt || !HEX32.test(hash) || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) return null;
  return { salt, hash: Buffer.from(hash, "hex"), key: (key.startsWith("0x") ? key : `0x${key}`) as `0x${string}` };
}

// Async: scryptSync blocked the shared server's event loop for every guess (~22 ms each).
const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;

async function passkeyOk(passkey: unknown, salt: string, expected: Buffer): Promise<boolean> {
  if (typeof passkey !== "string" || passkey.length === 0 || passkey.length > 256) {
    // Same work either way, so a malformed passkey is not distinguishable by timing.
    await scryptAsync("x", salt, 32);
    return false;
  }
  const got = await scryptAsync(passkey, salt, 32);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

function parseAllocations(raw: unknown): ArcAllocation[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ARC_ALLOC_MAX) return null;
  const out: ArcAllocation[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") return null;
    const { recipient, bps, lock, cliff, duration } = r as Record<string, unknown>;
    const int = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : typeof v === "string" && /^\d{1,20}$/.test(v) ? BigInt(v) : null);
    const c = int(cliff), d = int(duration);
    if (typeof recipient !== "string" || !ADDR.test(recipient) || typeof bps !== "number" || (lock !== 0 && lock !== 1 && lock !== 2) || c === null || d === null) return null;
    out.push({ recipient: recipient.toLowerCase() as `0x${string}`, bps, lock, cliff: c, duration: d });
  }
  return out;
}

export async function handleAllocationPermit(body: unknown, ctx: PermitCtx): Promise<PermitReply> {
  const now = ctx.nowMs ?? Date.now();
  const s = secrets(ctx.env);
  if (!s || !ctx.launcher || !ADDR.test(ctx.launcher)) return { status: 503, body: { error: NOT_CONFIGURED } };
  const refused: PermitReply = { status: 403, body: { error: REFUSED } };
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;

  // Rate limits first, so a flood never reaches scrypt: per IP, and server-wide (an IP header can
  // be forged where the proxy does not overwrite it).
  if (!permitRateLimit(`ip:${ctx.ip}`, now)) return { status: 429, body: { error: TOO_MANY } };
  if (!permitRateLimit("global", now, PERMIT_MAX_GLOBAL)) return { status: 429, body: { error: TOO_MANY } };
  const creator = typeof b.creator === "string" && ADDR.test(b.creator) ? b.creator.toLowerCase() : "";

  // Owner-only: supply aside is for the platform owner's wallet alone (owner, 2026-10-17).
  if (!SUPPLY_ASIDE_WALLETS.includes(creator)) return refused;
  if (!(await passkeyOk(b.passkey, s.salt, s.hash))) return refused;
  // Per creator AFTER the passkey (audit C-2): charged before it, anyone could lock a creator out
  // with five junk requests naming them, and it never slowed a guesser (who need not name one).
  if (creator && !permitRateLimit(`creator:${creator}`, now)) return { status: 429, body: { error: TOO_MANY } };
  // Unlock step of the create page: the passkey alone, no signature.
  if (b.check === true) return { status: 200, body: { ok: true } };

  const nowSec = BigInt(Math.floor(now / 1000));
  const allocations = parseAllocations(b.allocations);
  const deadline = typeof b.deadline === "number" && Number.isSafeInteger(b.deadline) ? BigInt(b.deadline) : typeof b.deadline === "string" && /^\d{1,20}$/.test(b.deadline) ? BigInt(b.deadline) : null;
  const name = typeof b.name === "string" ? b.name : null;
  const symbol = typeof b.symbol === "string" ? b.symbol : null;
  const tokenSalt = typeof b.tokenSalt === "string" && /^0x[0-9a-fA-F]{64}$/.test(b.tokenSalt) ? (b.tokenSalt as `0x${string}`) : null;
  if (
    b.chainId !== ARC_ALLOC_CHAIN_ID || !creator || !allocations || deadline === null || !name || !symbol || !tokenSalt
    || name.length > 128 || !/^[A-Za-z0-9]{1,16}$/.test(symbol)
    || deadline <= nowSec || deadline > nowSec + BigInt(ARC_ALLOC_PERMIT_MAX_TTL_SECONDS)
    // The contract enforces the live cap (default 20%); the server only refuses what no cap allows.
    || arcAllocationError(allocations, nowSec, ARC_ALLOC_HARD_CAP_BPS, [ctx.launcher]) !== ""
  ) return refused;

  const nonce = BigInt(`0x${randomBytes(32).toString("hex")}`);
  const account = privateKeyToAccount(s.key);
  const signature = await account.signTypedData({
    domain: arcAllocDomain(ctx.launcher as `0x${string}`, undefined, ctx.domainName),
    types: ARC_ALLOC_PERMIT_TYPES,
    primaryType: "AllocationPermit",
    message: { creator: creator as `0x${string}`, allocations, salt: tokenSalt, name, symbol, nonce, deadline },
  });
  return { status: 200, body: { salt: tokenSalt, nonce: nonce.toString(), deadline: deadline.toString(), signature, signer: account.address } };
}
