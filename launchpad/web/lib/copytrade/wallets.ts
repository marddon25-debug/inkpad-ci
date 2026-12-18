// Copy wallets: DERIVED from a signature the user's own Solana wallet makes over a fixed message,
// the same scheme as the bundle wallets (lib/bundleDerive.ts). Nothing is stored anywhere: the
// keys exist only in the open tab, as non-extractable WebCrypto keys, and the same wallets come
// back whenever the same main wallet signs again (Ed25519 signatures are deterministic). The
// platform never sees a key or the signature.
//
// Pure WebCrypto + @solana/kit: scripts/copytrade.test.mjs pins the derivation byte for byte.
import { createKeyPairFromPrivateKeyBytes, getAddressFromPublicKey, getBase58Decoder } from "@solana/kit";

/** Fixed forever: changing a byte changes everyone's copy wallets. */
export const COPY_DERIVE_MESSAGE =
  "UniPad copytrade wallets\n\nSign to unlock your copy-trading wallets. This signature derives the wallets your copy trades are sent from, and anyone with it controls those funds - never share it. Signing costs nothing and sends no transaction.";
const TAG = new TextEncoder().encode("unipad-copytrade-v1");

const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

/** The seed from the main wallet's 64-byte signature over COPY_DERIVE_MESSAGE. */
export async function copySeedFromSignature(sig: Uint8Array): Promise<Uint8Array> {
  if (sig.length !== 64) throw new Error("expected a 64-byte Ed25519 signature");
  return sha256(cat(TAG, sig));
}

/** Wallet #i's 32-byte Ed25519 private key: SHA-256(seed ‖ u32le i). */
export async function copyPrivateKey(seed: Uint8Array, index: number): Promise<Uint8Array> {
  if (!Number.isInteger(index) || index < 0 || index > 99) throw new Error("bad wallet index");
  const i = new Uint8Array(4); new DataView(i.buffer).setUint32(0, index, true);
  return sha256(cat(seed, i));
}

export interface CopyWallet { index: number; address: string; keys: CryptoKeyPair }

/** Wallet #i, its signing key non-extractable. */
export async function deriveCopyWallet(seed: Uint8Array, index: number): Promise<CopyWallet> {
  const keys = await createKeyPairFromPrivateKeyBytes(await copyPrivateKey(seed, index), false);
  return { index, address: await getAddressFromPublicKey(keys.publicKey), keys };
}

/** The 64-byte secret (private ‖ public) as base58: the format Phantom / Solflare / Backpack
 *  import, so funds in a copy wallet are never stranded behind this page. */
export async function exportSecret(seed: Uint8Array, index: number): Promise<string> {
  const priv = await copyPrivateKey(seed, index);
  const kp = await createKeyPairFromPrivateKeyBytes(priv, true);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return getBase58Decoder().decode(cat(priv, pub));
}
