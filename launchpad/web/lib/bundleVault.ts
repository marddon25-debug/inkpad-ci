// OPT-IN encrypted store for wallets a deployer IMPORTED by private key (derived wallets need no store: the signature
// re-derives them). Off by default - imported keys live in tab memory and the owner exports them. When the owner turns
// "Remember imported keys" on, the keys are kept in localStorage ONLY as AES-256-GCM ciphertext under a key HKDF-derived
// from the bundle seed (which is itself derived from the owner's signature and never stored). Without that signature
// the stored blob is useless; plaintext keys never touch storage.
//
// PURE (WebCrypto only: browsers and node >= 20 both have globalThis.crypto.subtle).
import type { Hex } from "viem";

export interface VaultKey { address: string; secret: Hex }
export interface VaultBlob { v: 1; iv: string; ct: string }

const LABEL = new TextEncoder().encode("unipad-bundle-import-vault-v1");
const hexToBytes = (h: string) => { const s = h.replace(/^0x/, ""); const out = new Uint8Array(s.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16); return out; };
const b64 = (u: Uint8Array) => { let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Per OWNER (one vault holds every token's imported wallets; the owner picks which token's bundle uses which). */
export const vaultKey = (owner: string) => `bundle:vault:v1:${owner.toLowerCase()}`;

async function aesKey(seed: Hex): Promise<CryptoKey> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(seed)) throw new Error("bad seed");
  const base = await crypto.subtle.importKey("raw", hexToBytes(seed), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: LABEL, info: new Uint8Array(0) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealVault(seed: Hex, keys: readonly VaultKey[]): Promise<VaultBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new TextEncoder().encode(JSON.stringify(keys.map((k) => ({ address: k.address, secret: k.secret }))));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(seed), body));
  return { v: 1, iv: b64(iv), ct: b64(ct) };
}

/** The stored keys, or null when the blob is missing, corrupt, or sealed under another seed (another wallet). */
export async function openVault(seed: Hex, blob: unknown): Promise<VaultKey[] | null> {
  try {
    const b = (typeof blob === "string" ? JSON.parse(blob) : blob) as VaultBlob | null;
    if (!b || b.v !== 1 || typeof b.iv !== "string" || typeof b.ct !== "string") return null;
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(b.iv) }, await aesKey(seed), unb64(b.ct));
    const list = JSON.parse(new TextDecoder().decode(pt)) as unknown;
    if (!Array.isArray(list)) return null;
    return list.filter((k): k is VaultKey => !!k && typeof k.address === "string" && typeof k.secret === "string" && /^0x[0-9a-fA-F]{64}$/.test(k.secret));
  } catch { return null; }
}
