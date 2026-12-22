"use client";
// Client side of deterministic bundle wallets: the connected wallet signs the fixed message ONCE
// (cached per session), and that signature is the seed every bundle wallet derives from. So a
// user's bundle wallets — and the tokens in them — are always recoverable by reconnecting their
// main wallet and signing again. The platform stores nothing; keys live only in the browser.
import type { Hex } from "viem";
import { signMessage, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { BUNDLE_DERIVE_MESSAGE, bundleSeedFromSignature } from "@/lib/bundleDerive";

// Cached per (owner address, text signed) so switching wallets re-signs for the right seed.
let cache: { owner: string; seed: Hex; message: string } | null = null;

/** Sign (once per session, cached) to get this wallet's bundle seed. Re-signing the same message
 *  with the same wallet always yields the same seed, so the same wallets come back. `message`: a site with a text of its
 *  own (INK Launcher, lib/inkpad/bundleText.ts); a different text is a different set of wallets. */
export async function getBundleSeed(message: string = BUNDLE_DERIVE_MESSAGE): Promise<Hex> {
  const owner = (getAccount(wagmiConfig).address ?? "").toLowerCase();
  if (!owner) throw new Error("Connect your wallet first.");
  if (cache && cache.owner === owner && cache.message === message) return cache.seed;
  const sig = (await signMessage(wagmiConfig, { message })) as Hex;
  const seed = bundleSeedFromSignature(sig);
  cache = { owner, seed, message };
  return seed;
}

/** The seed already unlocked this session for the CONNECTED wallet, or null — lets a page opened by
 *  in-app navigation (token page → bundle dashboard) skip the unlock signature. Never persisted. */
export function cachedBundleSeed(message: string = BUNDLE_DERIVE_MESSAGE): Hex | null {
  const owner = (getAccount(wagmiConfig).address ?? "").toLowerCase();
  return cache && owner && cache.owner === owner && cache.message === message ? cache.seed : null;
}

/** Forget the cached seed (e.g. on disconnect) so the next use re-signs. */
export function clearBundleSeed(): void { cache = null; }

export { BUNDLE_DERIVE_MESSAGE } from "@/lib/bundleDerive";
export { deriveBundleKey, deriveBundleWallets, deriveBundleKeyFor, deriveBundleWalletsFor, type DerivedWallet } from "@/lib/bundleDerive";
import { deriveBundleWallets as legacySet, deriveBundleWalletsFor as launchSet, type DerivedWallet as DW } from "@/lib/bundleDerive";
import type { Address } from "viem";

/** Every wallet to scan when recovering a launch: this launch's OWN set first, then the legacy
 *  shared set (wallets created before per-launch keys) so funds already sitting there are never lost. */
export function deriveRecoverySet(seed: Hex, token: Address, count: number): DW[] {
  const seen = new Set<string>();
  return [...launchSet(seed, token, count), ...legacySet(seed, count)].filter((w) => {
    const k = w.address.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Wallets derived before per-launch keys existed: the cap was 100 then, so the legacy set never needs more. */
export const LEGACY_BUNDLE_MAX = 100;
const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

/** deriveRecoverySet without freezing the page: every wallet is a secp256k1 point multiplication (~1.4 ms on a laptop,
 *  several on a phone), so 300 + 100 of them in one go blocked the main thread for over half a second. Derived in small
 *  slices with a yield between them; same wallets, same order. */
export async function deriveRecoverySetAsync(seed: Hex, token: Address, count: number, legacy = Math.min(count, LEGACY_BUNDLE_MAX)): Promise<DW[]> {
  const seen = new Set<string>();
  const out: DW[] = [];
  const push = (w: DW) => { const k = w.address.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(w); } };
  const SLICE = 12;
  for (let i = 0; i < count; i += SLICE) { for (const w of launchRange(seed, token, i, Math.min(count, i + SLICE))) push(w); await yieldToUi(); }
  for (let i = 0; i < legacy; i += SLICE) { for (const w of legacyRange(seed, i, Math.min(legacy, i + SLICE))) push(w); await yieldToUi(); }
  return out;
}
/** This launch's wallets [from, to), derived in yielding slices (building a bundle of up to 300). */
export async function deriveLaunchWalletsAsync(seed: Hex, token: Address, from: number, to: number): Promise<DW[]> {
  const out: DW[] = [];
  for (let i = from; i < to; i += 12) { out.push(...launchRange(seed, token, i, Math.min(to, i + 12))); await yieldToUi(); }
  return out;
}
import { deriveBundleKey as legacyKey, deriveBundleKeyFor as launchKey } from "@/lib/bundleDerive";
import { privateKeyToAccount as pk } from "viem/accounts";
const launchRange = (seed: Hex, token: Address, a: number, b: number): DW[] => Array.from({ length: Math.max(0, b - a) }, (_, k) => { const secret = launchKey(seed, token, a + k); return { index: a + k, address: pk(secret).address, secret }; });
const legacyRange = (seed: Hex, a: number, b: number): DW[] => Array.from({ length: Math.max(0, b - a) }, (_, k) => { const secret = legacyKey(seed, a + k); return { index: a + k, address: pk(secret).address, secret }; });

import { parseId, type WalletId } from "@/lib/bundleWalletSet";
/** The derived wallets for any set of wallet ids (lib/bundleWalletSet.ts: t<i> this launch's #i, l<i> the legacy #i),
 *  in the order given, in yielding slices. Imported ids (x…) carry no derivable key and are skipped. Same keys as
 *  every other path: the scheme is unchanged. */
export async function deriveWalletIdsAsync(seed: Hex, token: Address, ids: readonly WalletId[]): Promise<(DW & { id: WalletId })[]> {
  const out: (DW & { id: WalletId })[] = [];
  let n = 0;
  for (const id of ids) {
    const p = parseId(id);
    if (p.kind === "x") continue;
    const secret = p.kind === "t" ? launchKey(seed, token, p.index) : legacyKey(seed, p.index);
    out.push({ id, index: p.index, address: pk(secret).address, secret });
    if (++n % 12 === 0) await yieldToUi();
  }
  return out;
}
