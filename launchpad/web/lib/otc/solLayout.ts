// uni_otc (contracts/solana/uni_otc/src/lib.rs) account layouts and instruction encodings, by hand
// (borsh, fixed sizes). Pure: shared by the server reader, the browser builders and the tests.
import { b58decode, b58encode } from "./b58";

export const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM = "11111111111111111111111111111111";
export const SOL_PAY = SYSTEM; // all-zero pubkey = pay in SOL
export const LISTING_LEN = 337;
export const BUYER_LEN = 33;
export const VEST_LEN = 212;

export interface SolListing {
  address: string;
  kind: 0 | 1;
  partialOk: boolean;
  decimals: number;
  seller: string;
  nonce: bigint;
  mint: string;
  tokenProgram: string;
  vest: string;
  total: bigint;
  remaining: bigint;
  payMint: string; // SYSTEM = SOL
  price: bigint;
  minFill: bigint;
  expiry: number;
  buyerRoot: string; // 0x hex
  vestStart: number;
  vestCliff: number;
  vestDuration: number;
  fills: number;
  startTime: number;
  window: number;
  maxPerBuyer: bigint;
  maxPerBuyerWindow: bigint;
  maxPerWindow: bigint;
  anchor: number;
  windowIdx: bigint;
  windowSold: bigint;
}

export interface SolVest {
  address: string;
  listed: boolean;
  decimals: number;
  seedKey: string;
  seedN: bigint;
  rentPayer: string;
  beneficiary: string;
  mint: string;
  tokenProgram: string;
  total: bigint;
  released: bigint;
  start: number;
  cliff: number;
  duration: number;
}

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const pk = (b: Uint8Array, o: number) => b58encode(b.slice(o, o + 32));
const hex = (b: Uint8Array) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export function decodeListing(address: string, b: Uint8Array): SolListing | null {
  if (b.length !== LISTING_LEN || b[0] !== 1) return null;
  const v = dv(b);
  const u64 = (o: number) => v.getBigUint64(o, true);
  const i64 = (o: number) => Number(v.getBigInt64(o, true));
  return {
    address, kind: b[2] as 0 | 1, partialOk: b[3] === 1, decimals: b[4], seller: pk(b, 5), nonce: u64(37), mint: pk(b, 45),
    tokenProgram: pk(b, 77), vest: pk(b, 109), total: u64(141), remaining: u64(149), payMint: pk(b, 157), price: u64(189),
    minFill: u64(197), expiry: i64(205), buyerRoot: hex(b.slice(213, 245)), vestStart: i64(245), vestCliff: i64(253),
    vestDuration: i64(261), fills: v.getUint32(269, true),
    startTime: i64(273), window: i64(281), maxPerBuyer: u64(289), maxPerBuyerWindow: u64(297), maxPerWindow: u64(305),
    anchor: i64(313), windowIdx: u64(321), windowSold: u64(329),
  };
}

export function decodeVest(address: string, b: Uint8Array): SolVest | null {
  if (b.length !== VEST_LEN || b[0] !== 2) return null;
  const v = dv(b);
  const u64 = (o: number) => v.getBigUint64(o, true);
  const i64 = (o: number) => Number(v.getBigInt64(o, true));
  return {
    address, listed: b[2] === 1, decimals: b[3], seedKey: pk(b, 4), seedN: u64(36), rentPayer: pk(b, 44), beneficiary: pk(b, 76),
    mint: pk(b, 108), tokenProgram: pk(b, 140), total: u64(172), released: u64(180), start: i64(188), cliff: i64(196), duration: i64(204),
  };
}

/** Offset of Vest.beneficiary, for getProgramAccounts memcmp filters. */
export const VEST_BENEFICIARY_OFFSET = 76;
export const LISTING_SELLER_OFFSET = 5;

class W {
  b: number[] = [];
  u8(x: number) { this.b.push(x & 0xff); return this; }
  u32(x: number) { for (let i = 0; i < 4; i++) this.b.push((x >>> (8 * i)) & 0xff); return this; }
  u64(x: bigint) { let n = BigInt.asUintN(64, x); for (let i = 0; i < 8; i++) { this.b.push(Number(n & 0xffn)); n >>= 8n; } return this; }
  i64(x: number | bigint) { return this.u64(BigInt.asUintN(64, BigInt(x))); }
  key(a: string) { const k = b58decode(a); if (k.length !== 32) throw new Error("bad address"); this.b.push(...k); return this; }
  bytes32(h: string) { const s = h.replace(/^0x/, ""); if (s.length !== 64) throw new Error("bad bytes32"); for (let i = 0; i < 64; i += 2) this.b.push(parseInt(s.slice(i, i + 2), 16)); return this; }
  out() { return Uint8Array.from(this.b); }
}

export interface ListArgs {
  nonce: bigint; kind: 0 | 1; amount: bigint; payMint: string; price: bigint; minFill: bigint; partialOk: boolean;
  expiry: number; buyerRoot: string; vestStart: number; vestCliff: number; vestDuration: number;
  startTime?: number; window?: number; maxPerBuyer?: bigint; maxPerBuyerWindow?: bigint; maxPerWindow?: bigint;
}

/** Per-wallet counters for a capped listing (PDA ["buyer", listing, buyer]). */
export function decodeBuyer(b: Uint8Array): { bought: bigint; windowIdx: bigint; windowBought: bigint; anchor: number } | null {
  if (b.length !== BUYER_LEN || b[0] !== 3) return null;
  const v = dv(b);
  return { bought: v.getBigUint64(1, true), windowIdx: v.getBigUint64(9, true), windowBought: v.getBigUint64(17, true), anchor: Number(v.getBigInt64(25, true)) };
}

/** seed_n of the vest a listing's `fill`th fill creates (uni_otc::listing_vest_n). */
export function listingVestN(anchor: number, fill: number): bigint {
  return (BigInt(anchor) << 32n) | BigInt(fill);
}

/** Bytes the listing's terms hash covers (uni_otc::terms_hash): everything but the mutable counters. */
export const termsBytes = (b: Uint8Array): Uint8Array[] => [b.slice(0, 149), b.slice(157, 269), b.slice(273, 321)];

export const encodeList = (a: ListArgs) =>
  new W().u8(0).u64(a.nonce).u8(a.kind).u64(a.amount).key(a.payMint).u64(a.price).u64(a.minFill).u8(a.partialOk ? 1 : 0)
    .i64(a.expiry).bytes32(a.buyerRoot).i64(a.vestStart).i64(a.vestCliff).i64(a.vestDuration)
    .i64(a.startTime ?? 0).i64(a.window ?? 0).u64(a.maxPerBuyer ?? 0n).u64(a.maxPerBuyerWindow ?? 0n).u64(a.maxPerWindow ?? 0n).out();

/** `terms` = keccak256(listing data [0,149) ++ [157,269)): uni_otc::terms_hash, what the buyer saw. */
export function encodeFill(amount: bigint, maxPay: bigint, minOut: bigint, terms: string, proof: string[], referrer?: string): Uint8Array {
  const w = new W().u8(1).u64(amount).u64(maxPay).u64(minOut).bytes32(terms).u32(proof.length);
  for (const p of proof) w.bytes32(p);
  if (referrer) w.u8(1).key(referrer);
  else w.u8(0);
  return w.out();
}

export const encodeCancel = () => Uint8Array.of(2);
export const encodeCreateVest = (nonce: bigint, amount: bigint, beneficiary: string, start: number, cliff: number, duration: number) =>
  new W().u8(3).u64(nonce).u64(amount).key(beneficiary).i64(start).i64(cliff).i64(duration).out();
export const encodeRelease = () => Uint8Array.of(4);
export const encodeTransferVest = (to: string) => new W().u8(5).key(to).out();
export const encodeReleasePartial = (amount: bigint) => new W().u8(6).u64(amount).out();
