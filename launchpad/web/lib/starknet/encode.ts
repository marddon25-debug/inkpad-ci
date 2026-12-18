// Cairo calldata encoding with plain bigints (no SDK, so the browser can use it). Every felt
// leaves here as canonical hex: Starknet JSON-RPC refuses decimal strings.

const P = (1n << 251n) + 17n * (1n << 192n) + 1n; // the Stark field prime
const MASK128 = (1n << 128n) - 1n;

export const hexFelt = (v: bigint | number | string): string => {
  const n = BigInt(v);
  if (n < 0n || n >= P) throw new Error(`felt out of range: ${String(v).slice(0, 40)}`);
  return "0x" + n.toString(16);
};

/** u256 as (low, high). */
export const u256 = (v: bigint): [string, string] => {
  if (v < 0n || v >> 256n) throw new Error("u256 out of range");
  return [hexFelt(v & MASK128), hexFelt(v >> 128n)];
};
export const fromU256 = (low: string, high: string): bigint => BigInt(low) + (BigInt(high) << 128n);

/** Ekubo's signed integer: (magnitude u128, is_negative). */
export const i129 = (v: bigint | number): [string, string] => {
  const n = BigInt(v);
  const mag = n < 0n ? -n : n;
  if (mag > MASK128) throw new Error("i129 out of range");
  return [hexFelt(mag), n < 0n ? "0x1" : "0x0"];
};

/** Cairo ByteArray: [full 31-byte word count, ...words, pending word, pending length]. */
export function byteArray(s: string): string[] {
  const bytes = new TextEncoder().encode(s);
  const words: string[] = [];
  let i = 0;
  for (; i + 31 <= bytes.length; i += 31) words.push(hexFelt(BigInt("0x" + toHex(bytes.subarray(i, i + 31)))));
  const rest = bytes.subarray(i);
  return [hexFelt(words.length), ...words, rest.length ? hexFelt(BigInt("0x" + toHex(rest))) : "0x0", hexFelt(rest.length)];
}

/** Reads a token string either as a ByteArray (new tokens) or a short string (old ones). */
export function decodeString(felts: string[]): string {
  if (!felts.length) return "";
  const n = Number(BigInt(felts[0]));
  if (felts.length === 1) return shortString(felts[0]);
  if (felts.length !== n + 3) return shortString(felts[0]);
  // gather every word's bytes first, then decode once: a multi-byte character can span two 31-byte words
  const parts: Uint8Array[] = [];
  for (let k = 0; k < n; k++) parts.push(feltBytes(felts[1 + k], 31));
  const len = Number(BigInt(felts[n + 2]));
  if (len) parts.push(feltBytes(felts[n + 1], len));
  const all = new Uint8Array(parts.reduce((t, b) => t + b.length, 0));
  let o = 0;
  for (const b of parts) { all.set(b, o); o += b.length; }
  return new TextDecoder().decode(all).replace(/\u0000/g, "");
}

function feltBytes(felt: string, len: number): Uint8Array {
  const h = BigInt(felt).toString(16).padStart(len * 2, "0").slice(-len * 2);
  const b = new Uint8Array(len);
  for (let k = 0; k < len; k++) b[k] = parseInt(h.slice(2 * k, 2 * k + 2), 16);
  return b;
}

function shortString(felt: string, len?: number): string {
  let h = BigInt(felt).toString(16);
  if (h.length % 2) h = "0" + h;
  if (len !== undefined) h = h.padStart(len * 2, "0");
  const b = new Uint8Array(h.length / 2);
  for (let k = 0; k < b.length; k++) b[k] = parseInt(h.slice(2 * k, 2 * k + 2), 16);
  return new TextDecoder().decode(b).replace(/\u0000/g, "");
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** A canonical Starknet address (0x + 64 lowercase hex, below 2^251), or "". */
export function snAddress(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const n = BigInt(s);
  if (n === 0n || n >= 1n << 251n) return "";
  return "0x" + n.toString(16).padStart(64, "0");
}

export const sameAddress = (a: string, b: string) => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

/** A wallet call (the Starknet wallet API's shape). */
export interface SnCall {
  contract_address: string;
  entry_point: string;
  calldata: string[];
}
