// STARKNET WALLET GENERATION (pure: runs in the browser and in node tests). Wallets are OpenZeppelin accounts
// (class SN_OZ_ACCOUNT_CLASS, the one STARKPad's deployer, keeper and bundle wallets run on mainnet), each derived
// from ONE 32-byte seed and its index, so the same seed always gives back the same wallets. Nothing here touches the
// network or stores anything; keys leave only as the user's own download (encrypted by default).
import { concatHex, keccak256, toHex, type Hex } from "viem";
import { ec, hash } from "starknet";

export const SN_OZ_ACCOUNT_CLASS = "0x0540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688";
export const SN_GEN_MAX = 500;
const TAG = toHex("unipad-sn-wallets-v1"); // its own domain: never the bundle desk's per-token wallets

export interface SnGenWallet { index: number; address: string; privateKey: string; publicKey: string }

const pad = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

/** Wallet #index of `seed`: keccak(tag ‖ seed ‖ index) reduced onto the Stark curve, and its OZ account address. */
export function snWalletAt(seed: Hex, index: number): SnGenWallet {
  if (!/^0x[0-9a-fA-F]{64}$/.test(seed)) throw new Error("seed must be 32 bytes");
  if (!Number.isInteger(index) || index < 0 || index > 1_000_000) throw new Error("bad index");
  const n = ec.starkCurve.CURVE.n;
  const h = BigInt(keccak256(concatHex([TAG, seed, toHex(index, { size: 8 })])));
  const privateKey = pad((h % (n - 1n)) + 1n);
  const publicKey = ec.starkCurve.getStarkKey(privateKey);
  const address = pad(BigInt(hash.calculateContractAddressFromHash(publicKey, SN_OZ_ACCOUNT_CLASS, [publicKey], 0)));
  return { index, address, privateKey, publicKey };
}

/** Wallets [from, from+count). */
export function snWallets(seed: Hex, from: number, count: number): SnGenWallet[] {
  const n = Math.max(0, Math.min(count | 0, SN_GEN_MAX));
  return Array.from({ length: n }, (_, k) => snWalletAt(seed, from + k));
}

/** A random 32-byte seed (WebCrypto). */
export function randomSeed(): Hex {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

// ── encrypted export (AES-256-GCM, key from the password by PBKDF2-SHA256) ──────────────────────────────────────
export const KDF_ITER = 310_000;
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function keyFrom(password: string, salt: Uint8Array, iter: number) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt: salt as BufferSource, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
/** `kind` names the file format. New files carry the neutral name (a file saved on STARKPad never names another site,
 *  owner 2026-12-08); files saved before that carry the old one and still open. */
export const SN_KEYFILE_KIND = "starknet-wallets";
const SN_KEYFILE_KINDS: readonly string[] = [SN_KEYFILE_KIND, "unipad-starknet-wallets"];
export interface SnKeyFile { kind: "starknet-wallets" | "unipad-starknet-wallets"; v: 1; accountClass: string; kdf: "PBKDF2-SHA256"; iter: number; salt: string; iv: string; ct: string; count: number }

/** The wallets as an encrypted file. Refuses a password under 10 characters. */
export async function encryptWallets(rows: readonly SnGenWallet[], password: string): Promise<SnKeyFile> {
  if (String(password).length < 10) throw new Error("Use a password of at least 10 characters.");
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFrom(password, salt, KDF_ITER);
  const plain = new TextEncoder().encode(JSON.stringify(rows.map((r) => ({ i: r.index, a: r.address, k: r.privateKey }))));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, plain as BufferSource));
  return { kind: SN_KEYFILE_KIND, v: 1, accountClass: SN_OZ_ACCOUNT_CLASS, kdf: "PBKDF2-SHA256", iter: KDF_ITER, salt: b64(salt), iv: b64(iv), ct: b64(ct), count: rows.length };
}

/** Opens a file made by encryptWallets; a wrong password throws. Each key is re-derived to its address and checked. */
export async function decryptWallets(file: SnKeyFile, password: string): Promise<SnGenWallet[]> {
  if (!SN_KEYFILE_KINDS.includes(file?.kind) || file.v !== 1) throw new Error("Not a Starknet wallet file saved from this app.");
  const key = await keyFrom(password, unb64(file.salt), file.iter);
  let plain: ArrayBuffer;
  try { plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(file.iv) as BufferSource }, key, unb64(file.ct) as BufferSource); }
  catch { throw new Error("Wrong password, or the file was changed."); }
  const rows = JSON.parse(new TextDecoder().decode(plain)) as { i: number; a: string; k: string }[];
  return rows.map((r) => {
    const publicKey = ec.starkCurve.getStarkKey(r.k);
    const address = pad(BigInt(hash.calculateContractAddressFromHash(publicKey, SN_OZ_ACCOUNT_CLASS, [publicKey], 0)));
    if (BigInt(address) !== BigInt(r.a)) throw new Error(`Wallet #${r.i}: its key doesn't match its address.`);
    return { index: r.i, address, privateKey: r.k, publicKey };
  });
}

/** The rows of a file made by encryptWallets, unchecked (a desk export may hold imported Argent / Braavos
 *  accounts, whose addresses aren't the OZ derivation); the caller checks each one on chain. */
export async function decryptWalletRows(file: SnKeyFile, password: string): Promise<{ address: string; privateKey: string }[]> {
  if (!SN_KEYFILE_KINDS.includes(file?.kind) || file.v !== 1) throw new Error("Not a Starknet wallet file saved from this app.");
  const key = await keyFrom(password, unb64(file.salt), file.iter);
  let plain: ArrayBuffer;
  try { plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(file.iv) as BufferSource }, key, unb64(file.ct) as BufferSource); }
  catch { throw new Error("Wrong password, or the file was changed."); }
  return (JSON.parse(new TextDecoder().decode(plain)) as { a: string; k: string }[]).map((r) => ({ address: r.a, privateKey: r.k }));
}

/** Plain CSV (index,address,private_key): only when the user explicitly asks for an unencrypted copy. */
export const walletsCsv = (rows: readonly SnGenWallet[]): string => ["index,address,private_key", ...rows.map((r) => `${r.index},${r.address},${r.privateKey}`)].join("\n");

/** Addresses only (safe to share: for funding lists and explorers). */
export const addressesCsv = (rows: readonly { address: string }[]): string => ["address", ...rows.map((r) => r.address)].join("\n");

/** Pasted keys ("0xkey" or "address,0xkey" per line) → OZ wallets; a line whose address doesn't match its key is named. */
export function importKeys(text: string): { wallets: SnGenWallet[]; errors: string[] } {
  const wallets: SnGenWallet[] = [], errors: string[] = [];
  String(text).split(/\r?\n/).forEach((l, i) => {
    const parts = l.replace(/#.*/, "").trim().split(/[\s,;]+/).filter(Boolean);
    if (!parts.length || /^index$|^address$/i.test(parts[0])) return;
    const k = parts.find((p, j) => j === parts.length - 1 && /^0x[0-9a-fA-F]{1,64}$/.test(p));
    if (!k || BigInt(k) === 0n || BigInt(k) >= ec.starkCurve.CURVE.n) return void errors.push(`Line ${i + 1}: no private key.`);
    const privateKey = pad(BigInt(k));
    const publicKey = ec.starkCurve.getStarkKey(privateKey);
    const address = pad(BigInt(hash.calculateContractAddressFromHash(publicKey, SN_OZ_ACCOUNT_CLASS, [publicKey], 0)));
    const given = parts.length > 1 ? parts.find((p) => /^0x[0-9a-fA-F]{40,64}$/.test(p) && p !== k) : undefined;
    if (given && BigInt(given) !== BigInt(address)) return void errors.push(`Line ${i + 1}: that key's OpenZeppelin account is ${address.slice(0, 10)}…, not ${given.slice(0, 10)}… (an Argent or Braavos account can't be collected from here).`);
    wallets.push({ index: wallets.length, address, privateKey, publicKey });
  });
  return { wallets, errors };
}
