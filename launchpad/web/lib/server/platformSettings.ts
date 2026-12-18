import "server-only";
import { kvRead, kvMutate } from "./kv";
import { setAppFeeBps } from "../appFee";
import { setArcBundleFeeBps } from "../arcBundle";
import {
  mergePlatformSettings,
  platformFeeDefaults,
  verifyOwnerSetting,
  isPlatformFeeKey,
  isValidFeeBps,
  type PlatformSettings,
  type PlatformFeeKey,
} from "../platformFees";

// THE DURABLE SOURCE OF TRUTH for the web-controlled platform fees. One JSON blob in the app's
// durable store (Vercel KV / Upstash in prod, the local filesystem in dev - see kv.ts), editable
// at runtime from /dev/owner with no redeploy.
//
// READS FAIL CLOSED to the documented defaults, never to 0: a store that did not answer is not a
// free platform. `loadPlatformSettings` carries a `read` flag so the caller/dashboard can say so.
//
// Each read APPLIES the settings to the live bindings (lib/appFee.ts + lib/arcBundle.ts) so the
// server reflects the latest value on the next request; the browser learns it from
// /api/fee-model?app=1 once per session.

const KEY = "platform-fee-settings";
const empty = (): Partial<PlatformSettings> => ({});

/** The settings as stored, merged over the defaults, plus whether the store actually answered. */
export async function loadPlatformSettings(): Promise<PlatformSettings & { read: boolean }> {
  const defaults = platformFeeDefaults();
  const { v, read } = await kvRead<Partial<PlatformSettings>>(KEY, {});
  // A store that did not answer is NOT an empty store: keep the documented defaults, flag it.
  if (!read) return { ...defaults, read: false };
  return { ...mergePlatformSettings(v, defaults), read: true };
}

/** Load the live settings and write them into the process-wide live bindings every trading path
 *  reads. Returns the settings applied. */
let applied: { at: number; v: PlatformSettings & { read: boolean } } | null = null;
export async function applyPlatformSettings(): Promise<PlatformSettings & { read: boolean }> {
  // Every page asks for these on load: read the store at most every 10 s (a change made at /dev/owner is
  // applied directly by setPlatformSetting, and here within 10 s).
  if (applied && Date.now() - applied.at < 10_000) return applied.v;
  if (applied) {
    // Stale: answer now, refresh in the background (a store read took up to 3 s under load).
    const prev = applied; applied = { ...prev, at: Date.now() };
    void loadPlatformSettings().then((v) => { applied = { at: Date.now(), v }; setAppFeeBps(v.appSwapFeeBps); setArcBundleFeeBps(v.bundleFeeBps); }).catch(() => {});
    return prev.v;
  }
  const s = await loadPlatformSettings();
  applied = { at: Date.now(), v: s };
  setAppFeeBps(s.appSwapFeeBps);
  setArcBundleFeeBps(s.bundleFeeBps);
  return s;
}

/**
 * Set ONE web-controlled fee - requires a valid signature from the platform-owner wallet.
 *
 * Fails CLOSED and in order: an unknown key or out-of-range value is a 400; a signature that is
 * not the owner's (or is stale/malformed) is a 403, raised BEFORE the store is touched. Only then
 * is the one key written (atomic read-modify-write, so a concurrent change to the other key is not
 * lost), and the live bindings re-applied. Returns the full settings now in force.
 */
export async function setPlatformSetting(input: {
  key: unknown;
  bps: unknown;
  at: unknown;
  signature: unknown;
}): Promise<PlatformSettings> {
  if (!isPlatformFeeKey(input.key)) {
    throw Object.assign(new Error("unknown fee key"), { status: 400 });
  }
  if (!isValidFeeBps(input.bps)) {
    throw Object.assign(new Error("fee must be a whole number of bps from 0 to 1000 (0% to 10%)"), { status: 400 });
  }
  const ok = await verifyOwnerSetting(input);
  if (!ok) {
    throw Object.assign(new Error("signature is not from the platform-owner wallet"), { status: 403 });
  }
  const key = input.key as PlatformFeeKey;
  const bps = input.bps as number;
  await kvMutate<Partial<PlatformSettings>, void>(KEY, empty, (s) => {
    s[key] = bps;
    return { next: s, result: undefined };
  });
  return applyPlatformSettings();
}
