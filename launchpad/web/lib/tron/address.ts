// Tron addresses in their three spellings, and the conversions between them.
//
//   T-address  "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR"  base58check of 0x41 ++ 20 bytes (what people see)
//   hex41      "41891cdb91d149f23b1a45d9c5ca78a88d0cb44c18"  what TronGrid's /wallet/* takes with visible:false
//   evm        "0x891cdb91d149f23b1a45d9c5ca78a88d0cb44c18"  what the ABI encodes (TVM addresses are 20 bytes)
//
// Converted at the edges only: everything that talks ABI (viem) holds the 0x form, everything
// that is shown or put in a URL holds the T form. Base58 is implemented here (BigInt, ~20 lines)
// and the checksum uses viem's sha256, so no transitive package is relied on.
import { keccak256, sha256, type Hex } from "viem";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

export function base58Decode(s: string): Uint8Array | null {
  if (!s) return null;
  let n = 0n;
  for (const c of s) {
    const v = INDEX.get(c);
    if (v === undefined) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

const hexToBytes = (h: string): Uint8Array => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function checksum(payload: Uint8Array): Uint8Array {
  return hexToBytes(sha256(hexToBytes(sha256(payload)))).slice(0, 4);
}

/** A T-address: base58check, 21-byte payload starting 0x41. */
export function isTronAddress(s: unknown): s is string {
  if (typeof s !== "string" || !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) return false;
  const raw = base58Decode(s);
  if (!raw || raw.length !== 25 || raw[0] !== 0x41) return false;
  const want = checksum(raw.slice(0, 21));
  return want.every((b, i) => b === raw[21 + i]);
}

/** T-address -> "41" + 40 hex (lower case). Throws on an invalid address. */
export function tronToHex41(t: string): string {
  if (!isTronAddress(t)) throw new Error(`Not a Tron address: ${String(t).slice(0, 48)}`);
  return bytesToHex(base58Decode(t)!.slice(0, 21));
}

/** T-address -> 0x 20-byte hex (lower case), the ABI form. */
export function tronToEvm(t: string): Hex {
  return `0x${tronToHex41(t).slice(2)}` as Hex;
}

/** 0x 20-byte hex, 41-prefixed hex (with or without 0x) -> T-address. Throws on bad input. */
export function hexToTron(h: string): string {
  let s = h.trim().toLowerCase();
  if (s.startsWith("0x")) s = s.slice(2);
  if (/^[0-9a-f]{40}$/.test(s)) s = `41${s}`;
  // A 32-byte ABI word holding an address (left-padded) is accepted too.
  else if (/^0{24}[0-9a-f]{40}$/.test(s)) s = `41${s.slice(24)}`;
  if (!/^41[0-9a-f]{40}$/.test(s)) throw new Error(`Not a Tron hex address: ${h.slice(0, 70)}`);
  const payload = hexToBytes(s);
  const full = new Uint8Array(25);
  full.set(payload, 0);
  full.set(checksum(payload), 21);
  return base58Encode(full);
}

/** Any of the three spellings -> T-address, or null. */
export function normalizeTron(a: unknown): string | null {
  if (typeof a !== "string") return null;
  const s = a.trim();
  if (isTronAddress(s)) return s;
  try { return hexToTron(s); } catch { return null; }
}

export const sameTron = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = normalizeTron(a);
  return !!x && x === normalizeTron(b);
};

/** The zero address (0x41 ++ 20 zero bytes) and the 0x…dEaD burn sink, as T-addresses. */
export const TRON_ZERO = hexToTron("0x0000000000000000000000000000000000000000");
export const TRON_DEAD = hexToTron("0x000000000000000000000000000000000000dead");

export const shortTron = (a: string) => (a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a);

/** SunSwap v2 (a Uniswap v2 fork) pair init code hashes. They DIFFER per network (measured
 *  2026-10-12); TronConfig.sunswapV2InitCodeHash carries the right one. */
export const SUNSWAP_V2_INIT_CODE_HASH_MAINNET: Hex = "0x6d3f89421f83e4b62e628de8fc7ff2b014a79bf8fd8e8b0ea46e4a1d9409b67d";
export const SUNSWAP_V2_INIT_CODE_HASH_NILE: Hex = "0x9dd9bfc2f6c1103a6c01d9c6a4044e4b8a9361f92df2728cdc3729922d56748e";

/** Sort two token addresses the way a v2 factory does (by their 20 bytes). */
export function sortTokens(a: string, b: string): [string, string] {
  const x = tronToEvm(a);
  const y = tronToEvm(b);
  if (x === y) throw new Error("Identical tokens.");
  return BigInt(x) < BigInt(y) ? [a, b] : [b, a];
}

/** TVM CREATE2: the EVM rule with 0x41 in place of 0xff, i.e.
 *  keccak256(0x41 ++ deployer20 ++ salt ++ initCodeHash)[12:]. A v2 pair's salt is
 *  keccak256(token0 ++ token1) (20 bytes each, packed). Returns a T-address. */
export function tvmCreate2(deployer: string, salt: Hex, initCodeHash: Hex): string {
  const data = `0x41${tronToEvm(deployer).slice(2)}${salt.slice(2)}${initCodeHash.slice(2)}` as Hex;
  return hexToTron(`0x${keccak256(data).slice(26)}`);
}

/** Only for checks and display: the UI reads the pair from the pad (poolOf / getLaunch.pool). */
export function sunswapV2PairFor(factory: string, tokenA: string, tokenB: string, initCodeHash: Hex): string {
  const [t0, t1] = sortTokens(tokenA, tokenB);
  const salt = keccak256(`0x${tronToEvm(t0).slice(2)}${tronToEvm(t1).slice(2)}` as Hex);
  return tvmCreate2(factory, salt, initCodeHash);
}
