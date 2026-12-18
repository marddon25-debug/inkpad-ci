// THE PLATFORM OWNER'S WEB-CONTROLLED FEES: the pure core, shared by the server (the durable
// store in lib/server/platformSettings.ts) and the browser (the dashboard at /dev/owner and the
// session loader in lib/client/appFeeLive.ts). No `server-only`, no KV, no `process` beyond a
// guarded env read, so the node tests load it as-is.
//
// Two rates the owner may change at RUNTIME, with no redeploy (0% up to 10%, in bps):
//   appSwapFeeBps  the app's own 0.3% swap fee (lib/appFee.ts APP_SWAP_FEE_BPS). Flows to every
//                  trading path AND the EVM launch bundle (bundleFeeBpsFor returns the app fee).
//   bundleFeeBps   the Arc launch-bundle fee (lib/arcBundle.ts ARC_BUNDLE_FEE_BPS, 3% default).
//
// ON-CHAIN fees (creation fee, a launch's per-token platform fee, the swap-router fee) are a
// contract's own setting, NOT web-settable here until the new Arc launcher ships owner setters;
// they are inventoried read-only in lib/onchainFeeControls.ts.
//
// Writes are gated by an EOA personal_sign from the platform-owner wallet (the commentMessage
// pattern in lib/comments.ts), verified server-side. Fail CLOSED everywhere: a bad blob, a stale
// timestamp, a wrong signer or an out-of-range value is refused, never a silent wrong fee.
import { getAddress, isAddress, recoverMessageAddress } from "viem";
import { resolvePlatformAuthority } from "./platformAuthority";
import { appFeeBpsFromEnv } from "./appFee";

/** The owner may turn a fee off (0) or set it as high as 10%. Shared cap for every web rate. */
export const PLATFORM_FEE_MIN_BPS = 0;
export const PLATFORM_FEE_MAX_BPS = 1000;

/** The Arc launch-bundle fee's documented default, in bps (mirrors lib/arcBundle.ts
 *  ARC_BUNDLE_FEE_BPS = 300n). Kept here so the pure core needs no import from the bundle
 *  module; the one number lives in both, checked by scripts/platform-settings.test.mjs. */
export const BUNDLE_FEE_DEFAULT_BPS = 300;

/** The web-controlled fee keys. The ON-CHAIN fees are deliberately absent. */
export const PLATFORM_FEE_KEYS = ["appSwapFeeBps", "bundleFeeBps"] as const;
export type PlatformFeeKey = (typeof PLATFORM_FEE_KEYS)[number];

export interface PlatformSettings {
  /** The app's own swap fee, bps. */
  appSwapFeeBps: number;
  /** The Arc launch-bundle fee, bps. */
  bundleFeeBps: number;
}

export function isPlatformFeeKey(k: unknown): k is PlatformFeeKey {
  return typeof k === "string" && (PLATFORM_FEE_KEYS as readonly string[]).includes(k);
}

/** A STRICT write check: an integer in [0, 1000]. Not a clamp - a write outside the range is the
 *  caller's mistake and is refused, so the owner gets feedback instead of a silently-capped fee. */
export function isValidFeeBps(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= PLATFORM_FEE_MIN_BPS && raw <= PLATFORM_FEE_MAX_BPS;
}

/** Clamp a STORED value for a read: a whole number is capped to [0, 1000]; anything else
 *  (unset, negative, fractional, text) falls back to `fallback` - the documented default, never
 *  0. "Untested is not clean": a store that returns garbage must not read as a free platform. */
export function clampFeeBps(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,7}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < PLATFORM_FEE_MIN_BPS) return fallback;
  return Math.min(n, PLATFORM_FEE_MAX_BPS);
}

/** The defaults, read at call time: the app fee from APP_FEE_BPS (env, else 0.3%), the bundle fee
 *  from its documented 3%. These are what a never-written or unreadable store falls back to. */
export function platformFeeDefaults(): PlatformSettings {
  return { appSwapFeeBps: appFeeBpsFromEnv(), bundleFeeBps: BUNDLE_FEE_DEFAULT_BPS };
}

/** Overlay a (partial, possibly malformed) stored blob onto the defaults, clamping each field.
 *  A field the store does not carry, or carries badly, keeps its default. */
export function mergePlatformSettings(stored: unknown, defaults: PlatformSettings): PlatformSettings {
  const s = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  return {
    appSwapFeeBps: clampFeeBps(s.appSwapFeeBps, defaults.appSwapFeeBps),
    bundleFeeBps: clampFeeBps(s.bundleFeeBps, defaults.bundleFeeBps),
  };
}

/** How far a signed write's `at` may be from the server clock (ms). Bounds replay. */
export const FEE_CLOCK_SKEW = 10 * 60_000;

/**
 * THE PLATFORM-OWNER WALLET: the ONLY wallet whose signature may change a fee. From
 * `PLATFORM_FEE_OWNER` (env) when set and valid, else the configured owner address. A malformed
 * value resolves to the zero address, which `isFeeOwner` always rejects (fail closed: a bad owner
 * setting disables the controls rather than granting them).
 */
const DEFAULT_FEE_OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";
function readFeeOwnerEnv(): string | undefined {
  try { return process.env.PLATFORM_FEE_OWNER; } catch { return undefined; }
}
export const PLATFORM_FEE_OWNER = resolvePlatformAuthority(readFeeOwnerEnv()?.trim() || DEFAULT_FEE_OWNER);

/** True only for the platform-owner wallet (checksum-insensitive). */
export function isFeeOwner(addr: unknown): boolean {
  if (PLATFORM_FEE_OWNER === "0x0000000000000000000000000000000000000000") return false;
  if (typeof addr !== "string" || !isAddress(addr)) return false;
  try { return getAddress(addr) === PLATFORM_FEE_OWNER; } catch { return false; }
}

export interface FeeWrite {
  key: PlatformFeeKey;
  bps: number;
  /** unix ms when the wallet signed. */
  at: number;
}

/** The exact text the platform owner signs to change a fee. Both sides call this - never
 *  restated. Binds the key, the value and the time, so a signature cannot be replayed onto a
 *  different fee or re-applied much later. */
export function settingMessage(w: FeeWrite): string {
  return [
    "Pad platform fee update",
    `key: ${w.key}`,
    `bps: ${w.bps}`,
    `at: ${w.at}`,
  ].join("\n");
}

// A 65-byte EOA ECDSA signature. A smart-account (ERC-1271) blob is out of scope and refused.
const EOA_SIG = /^0x[0-9a-fA-F]{130}$/;

/** The EOA that produced `signature` over `message`, or null for a malformed/unrecoverable blob.
 *  Pure (no RPC): ECDSA recovery only. */
export async function recoverSettingSigner(message: string, signature: unknown): Promise<string | null> {
  if (typeof signature !== "string" || !EOA_SIG.test(signature)) return null;
  try {
    return getAddress(await recoverMessageAddress({ message, signature: signature as `0x${string}` }));
  } catch {
    return null;
  }
}

/**
 * True when `signature` is the PLATFORM OWNER's personal_sign over `settingMessage(write)`, the
 * value is in range, and `at` is within the clock window. Fails CLOSED - an unknown key, a bad
 * value, a stale timestamp, a malformed blob or a non-owner signer all return false (a 403).
 */
export async function verifyOwnerSetting(
  write: { key: unknown; bps: unknown; at: unknown; signature: unknown },
  now = Date.now(),
): Promise<boolean> {
  if (!isPlatformFeeKey(write.key)) return false;
  if (!isValidFeeBps(write.bps)) return false;
  if (typeof write.at !== "number" || !Number.isFinite(write.at) || Math.abs(now - write.at) > FEE_CLOCK_SKEW) return false;
  const signer = await recoverSettingSigner(settingMessage({ key: write.key, bps: write.bps, at: write.at }), write.signature);
  return signer !== null && isFeeOwner(signer);
}
