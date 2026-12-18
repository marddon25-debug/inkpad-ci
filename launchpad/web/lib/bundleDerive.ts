// Deterministic bundle wallets. A user's bundle burner wallets are DERIVED from a signature their
// own main wallet makes over a fixed message — so the same wallets come back every time, and the
// user's "backup" is simply their main wallet. Nothing is stored by the platform; keys exist only
// in the browser, re-derived on demand to buy, manage, or sweep. Lose the keys file? Reconnect the
// main wallet, sign, and the exact same wallets (and the tokens in them) are back.
//
// PURE (viem only): the node test pins the derivation so a wallet derived today re-derives byte-for
// -byte next year. The signing itself lives in lib/client (needs wagmi); this just turns a
// signature into keys.
import { keccak256, concatHex, toHex, type Hex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** The message the user signs once to unlock their bundle wallets. Fixed forever — changing it
 *  would change everyone's derived wallets. The wording warns that the signature controls funds. */
export const BUNDLE_DERIVE_MESSAGE =
  "UniPad bundle wallets\n\nSign to access your bundle wallets. This signature derives the wallets your bundle buys use, and anyone with it controls those funds — never share it. Signing costs nothing and sends no transaction.";

/** The seed from a main-wallet signature: keccak of the signature bytes. Deterministic as long as
 *  the wallet signs the fixed message deterministically (standard for EVM personal_sign). */
export function bundleSeedFromSignature(signature: Hex): Hex {
  if (!/^0x[0-9a-fA-F]+$/.test(signature) || signature.length < 66) throw new Error("bad signature");
  return keccak256(signature);
}

/** Wallet #i's private key: keccak(seed ‖ i) — a uniformly-random 32-byte key, deterministic in
 *  (seed, i). Index-addressed so wallet 0..n-1 are stable across sessions. */
export function deriveBundleKey(seed: Hex, index: number): Hex {
  if (!Number.isInteger(index) || index < 0 || index > 1_000_000) throw new Error("bad index");
  return keccak256(concatHex([seed, toHex(index, { size: 8 })]));
}

/** PER-LAUNCH wallet #i for `token`: keccak("unipad-bundle-v2" ‖ seed ‖ token ‖ i). Every launch a
 *  user bundles gets its OWN wallet set (no reuse across tokens), and every user's set differs because
 *  the seed is their own signature. Domain-tagged so it can never collide with the legacy
 *  token-less derivation above, which is kept ONLY so funds already in those wallets stay recoverable. */
const V2_TAG = toHex("unipad-bundle-v2");
export function deriveBundleKeyFor(seed: Hex, token: Address, index: number): Hex {
  if (!Number.isInteger(index) || index < 0 || index > 1_000_000) throw new Error("bad index");
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) throw new Error("bad token");
  return keccak256(concatHex([V2_TAG, seed, token.toLowerCase() as Hex, toHex(index, { size: 8 })]));
}

export interface DerivedWallet { index: number; address: Address; secret: Hex }

/** Derive `count` per-launch wallets for `token` (indices 0..count-1). */
export function deriveBundleWalletsFor(seed: Hex, token: Address, count: number): DerivedWallet[] {
  const n = Math.max(0, Math.min(count | 0, 1000));
  const out: DerivedWallet[] = [];
  for (let i = 0; i < n; i++) {
    const secret = deriveBundleKeyFor(seed, token, i);
    out.push({ index: i, address: privateKeyToAccount(secret).address, secret });
  }
  return out;
}

/** Derive `count` wallets from a seed (addresses + keys), indices 0..count-1. */
export function deriveBundleWallets(seed: Hex, count: number): DerivedWallet[] {
  const n = Math.max(0, Math.min(count | 0, 1000));
  const out: DerivedWallet[] = [];
  for (let i = 0; i < n; i++) {
    const secret = deriveBundleKey(seed, i);
    out.push({ index: i, address: privateKeyToAccount(secret).address, secret });
  }
  return out;
}
