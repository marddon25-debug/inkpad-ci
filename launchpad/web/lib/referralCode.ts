// A short, reversible code for a referral address, so a link reads `/r/7Hk2…` instead of
// `?ref=0x<40 hex>`. Base62 of the 20-byte address (~27 chars vs 42), no storage or lookup - the
// /r/[code] route decodes it straight back to the address. Client- and server-safe.
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Encode a 0x address to base62. Returns "" for anything that isn't a 20-byte address. */
export function encodeRef(address: string): string {
  const s = String(address || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(s)) return "";
  let n = BigInt(s);
  if (n === 0n) return "0";
  let out = "";
  while (n > 0n) { out = ALPHABET[Number(n % 62n)] + out; n /= 62n; }
  return out;
}

/** Decode a base62 code back to a 0x address, or null if it isn't a valid 20-byte value. */
export function decodeRef(code: string): string | null {
  if (!/^[0-9A-Za-z]{1,32}$/.test(code || "")) return null;
  let n = 0n;
  for (const ch of code) { const i = ALPHABET.indexOf(ch); if (i < 0) return null; n = n * 62n + BigInt(i); }
  const hex = n.toString(16);
  if (hex.length > 40) return null;
  return "0x" + hex.padStart(40, "0");
}
