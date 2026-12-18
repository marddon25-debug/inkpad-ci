// UniPad on Solana: the client side of contracts/solana/pad_launch (a native program, no Anchor
// IDL). Everything a page or a script needs to talk to it, in plain TypeScript that runs in the
// browser and in node:
//   • PDAs (config, market, vault, allowlist) and Token-2022 ATAs;
//   • byte-exact Borsh encoders for each instruction (byte 0 = the enum index, then the args);
//   • decoders for the Config / Market / Allowlist accounts, the BuyQuote / SellQuote return data,
//     the events, and the Token-2022 mint (supply, decimals, on-mint metadata);
//   • an exact BigInt replay of src/math.rs and the processor's compute_buy / compute_sell /
//     graduate, used to cross-check every quote the chain returns;
//   • transaction builders (create + ATA + opening buy in one transaction, allowlist staging,
//     buy, sell, claim) and quotes through simulateTransaction return data;
//   • a minimal JSON-RPC client and the program's error codes as plain sentences.
//
// Dependencies: @solana/kit (addresses, PDAs, transaction compile/encode, signing) only. No wallet
// code lives here (see lib/sol/wallet.ts), so this module is testable in node against fixtures
// generated from the Rust crate (scripts/sol-pad.test.mjs) and against a local validator
// (scripts/sol-local-e2e.mjs).

import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import { solCurve, type CurveShape } from "../dev/curve";

// ── Programs and constants (src/constants.rs) ─────────────────────────────────────────────────

export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const INSTRUCTIONS_SYSVAR = address("Sysvar1nstructions1111111111111111111111111");
export const LOADER_V3_PROGRAM = address("BPFLoaderUpgradeab1e11111111111111111111111");

export const DECIMALS = 6;
export const SOL_DECIMALS = 9;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const TOTAL_SUPPLY = 1_000_000_000_000_000n;
export const CURVE_SUPPLY = 793_100_000_000_000n;
export const POOL_SUPPLY = 206_900_000_000_000n;
export const VIRTUAL_TOKEN = 1_073_000_000_000_000n;
/** Platform supply (owner rule 2026-10-29): this share of the TOTAL supply is minted to the
 *  treasury's Token-2022 ATA inside `create`. Config `platform_supply_bps`: default 0.5%, max 1%. */
export const DEFAULT_PLATFORM_SUPPLY_BPS = 50n;
export const MAX_PLATFORM_SUPPLY_BPS = 100n;
export const MIN_VIRTUAL_SOL = 9n * LAMPORTS_PER_SOL;
export const DEFAULT_VIRTUAL_SOL = 30n * LAMPORTS_PER_SOL;
export const MAX_VIRTUAL_SOL = 5_000n * LAMPORTS_PER_SOL;
export const BPS = 10_000n;
export const MAX_FEE_BPS = 500n;
export const MAX_CREATE_FEE = LAMPORTS_PER_SOL / 10n;
export const MAX_GRADUATION_FEE = 2n * LAMPORTS_PER_SOL;
export const MAX_ANTI_SNIPE_BPS = 9_990n; // 99.9% (owner request 2026-11-11), buy-only, decays to 0
export const MAX_ANTI_SNIPE_DURATION_S = 600n; // 10-minute hard window cap
export const MAX_RULE_WINDOW_S = 86_400n;
export const MAX_ALLOWLIST_LEN = 500;
/** Allowlist modes (Market.allowlistMode bitmask, mirrors the Rust constants). */
export const ALLOWLIST_GATE = 0b01; // only listed wallets may buy during the allowlist window
export const ALLOWLIST_EXEMPT = 0b10; // listed wallets skip the anti-snipe premium
export const MIN_MAX_BUY_BPS = 10n;
/** Addresses per AllowlistAppend transaction (the program's measured 1,232-byte fit). */
export const ALLOWLIST_CHUNK = 27;
export const U64_MAX = (1n << 64n) - 1n;
/** BuyQuote.max_tokens when no cap applies. */
export const UNLIMITED = U64_MAX;
export const MAX_NAME_LEN = 32;
export const MAX_SYMBOL_LEN = 10;
export const MAX_URI_LEN = 200;
/** Solana's packet limit for a serialized transaction. */
export const MAX_TX_BYTES = 1232;

export interface SupplySplit { platform: bigint; curve: bigint; pool: bigint; virtualToken: bigint }
/** src/constants.rs `supply_split` + `virtual_token_for`: the platform's share of the total, then
 *  the curve, pool and virtual token reserve scaled by (1 − bps), so the total stays 1,000,000,000,
 *  the raise to graduate is unchanged and the pool still opens at the last curve price. */
export function supplySplit(platformBps: bigint = DEFAULT_PLATFORM_SUPPLY_BPS): SupplySplit {
  if (platformBps < 0n || platformBps > BPS) throw new Error(`platform supply bps out of range: ${String(platformBps)}`);
  const platform = (TOTAL_SUPPLY / BPS) * platformBps;
  const curve = (CURVE_SUPPLY / BPS) * (BPS - platformBps);
  return { platform, curve, pool: TOTAL_SUPPLY - platform - curve, virtualToken: (VIRTUAL_TOKEN / BPS) * (BPS - platformBps) };
}
/** Curve allocation and virtual tokens of a launch under the default config (0.5% platform supply). */
export const DEFAULT_CURVE_SUPPLY = supplySplit(DEFAULT_PLATFORM_SUPPLY_BPS).curve;
export const DEFAULT_VIRTUAL_TOKEN = supplySplit(DEFAULT_PLATFORM_SUPPLY_BPS).virtualToken;

/** The create-page line for the platform supply, e.g. "0.5% of supply (5,000,000 tokens) goes to
 *  UniPad at launch". Empty when the config takes none. */
export function platformSupplyDisclosure(platformBps: bigint): string {
  if (platformBps <= 0n) return "";
  const { platform } = supplySplit(platformBps);
  const pct = Number(platformBps) / 100;
  return `${pct}% of supply (${(platform / 10n ** BigInt(DECIMALS)).toLocaleString("en-US")} tokens) goes to UniPad at launch.`;
}

/** Instruction indices (byte 0 of the data): the order of `LaunchInstruction`. */
export const IX = {
  InitializeConfig: 0, UpdateConfig: 1, ProposeAdmin: 2, AcceptAdmin: 3, AllowlistInit: 4, AllowlistAppend: 5,
  AllowlistClose: 6, Create: 7, Buy: 8, Sell: 9, ClaimFees: 10, QuoteBuy: 11, QuoteSell: 12,
} as const;

export const CONFIG_LEN = 147;
export const MARKET_LEN = 396;
export const ALLOWLIST_HEADER_LEN = 80;

// ── Small byte helpers ─────────────────────────────────────────────────────────────────────────

const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();
const utf8 = new TextEncoder();

export const addressBytes = (a: Address | string): Uint8Array => new Uint8Array(addrEnc.encode(address(a)));
export const addressFromBytes = (b: Uint8Array): Address => addrDec.decode(b);
export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(h: string): Uint8Array {
  if (h.length % 2) throw new Error("odd hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}
export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** True when `s` is a base58 string that decodes to exactly 32 bytes. */
export function isSolAddress(s: string): boolean {
  try { address(s); return true; } catch { return false; }
}

/** Borsh writer for the instruction arguments. */
function borsh() {
  const parts: number[] = [];
  const w = {
    u8(n: number) { if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`u8 out of range: ${n}`); parts.push(n); return w; },
    u32(n: number) { if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) throw new Error(`u32 out of range: ${n}`); for (let i = 0; i < 4; i++) parts.push((n >>> (8 * i)) & 0xff); return w; },
    u64(v: bigint) {
      if (typeof v !== "bigint" || v < 0n || v > U64_MAX) throw new Error(`u64 out of range: ${String(v)}`);
      for (let i = 0n; i < 8n; i++) parts.push(Number((v >> (8n * i)) & 0xffn));
      return w;
    },
    bool(b: boolean) { parts.push(b ? 1 : 0); return w; },
    bytes(b: Uint8Array) { for (const x of b) parts.push(x); return w; },
    key(a: Address | string) { return w.bytes(addressBytes(a)); },
    str(s: string) { const b = utf8.encode(s); w.u32(b.length); return w.bytes(b); },
    opt<T>(v: T | undefined | null, f: (v: T) => void) { if (v === undefined || v === null) parts.push(0); else { parts.push(1); f(v); } return w; },
    done: () => new Uint8Array(parts),
  };
  return w;
}

/** Little-endian reader over account data / return data. Throws past the end. */
function reader(data: Uint8Array, start = 0) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = start;
  const need = (n: number) => { if (o + n > data.length) throw new Error("account data too short"); };
  const r = {
    get offset() { return o; },
    u8() { need(1); return data[o++]; },
    bool() { need(1); const v = data[o++]; if (v > 1) throw new Error("bad bool"); return v === 1; },
    u32() { need(4); const v = dv.getUint32(o, true); o += 4; return v; },
    u64() { need(8); const v = dv.getBigUint64(o, true); o += 8; return v; },
    i64() { need(8); const v = dv.getBigInt64(o, true); o += 8; return v; },
    u128() { const lo = r.u64(); const hi = r.u64(); return lo + (hi << 64n); },
    key() { need(32); const v = addressFromBytes(data.subarray(o, o + 32)); o += 32; return v; },
    str() { const n = r.u32(); need(n); const v = new TextDecoder().decode(data.subarray(o, o + n)); o += n; return v; },
    skip(n: number) { need(n); o += n; },
  };
  return r;
}

// ── PDAs ───────────────────────────────────────────────────────────────────────────────────────

export async function configPda(programId: Address): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress: programId, seeds: ["config"] }))[0];
}
export async function marketPda(programId: Address, mint: Address): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress: programId, seeds: ["market", addressBytes(mint)] }))[0];
}
export async function vaultPda(programId: Address, mint: Address): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress: programId, seeds: ["vault", addressBytes(mint)] }))[0];
}
export async function allowlistPda(programId: Address, mint: Address): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress: programId, seeds: ["allowlist", addressBytes(mint)] }))[0];
}
/** The loader-v3 ProgramData account InitializeConfig reads the upgrade authority from. */
export async function programDataPda(programId: Address): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress: LOADER_V3_PROGRAM, seeds: [addressBytes(programId)] }))[0];
}
/** Token-2022 associated token account (getAssociatedTokenAddressSync(mint, owner, false, T22)). */
export async function ataFor(owner: Address, mint: Address): Promise<Address> {
  return (await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [addressBytes(owner), addressBytes(TOKEN_2022_PROGRAM), addressBytes(mint)],
  }))[0];
}

export interface MarketAddresses { mint: Address; market: Address; vault: Address; allowlist: Address }
export async function marketAddresses(programId: Address, mint: Address): Promise<MarketAddresses> {
  const [market, vault, allowlist] = await Promise.all([marketPda(programId, mint), vaultPda(programId, mint), allowlistPda(programId, mint)]);
  return { mint, market, vault, allowlist };
}

// ── Instruction data (src/instruction.rs, Borsh) ──────────────────────────────────────────────

export interface CreateArgs {
  name: string;
  symbol: string;
  uri: string;
  /** Lamports; 0 = the 30 SOL default. */
  virtualSol: bigint;
  maxCreateFee: bigint;
  antiSnipeBps: bigint;
  antiSnipeDurationS: bigint;
  allowlistDurationS: bigint;
  /** How the sealed allowlist acts: bitmask of ALLOWLIST_GATE | ALLOWLIST_EXEMPT. 0 with an
   *  allowlist present defaults to GATE on-chain; must be 0 when allowlistDurationS is 0. */
  allowlistMode?: number;
  maxBuyBps: bigint;
  maxBuyDurationS: bigint;
}

export interface UpdateConfigArgs {
  treasury?: Address;
  feeBps?: bigint;
  creatorShareBps?: bigint;
  createFee?: bigint;
  graduationFee?: bigint;
  paused?: boolean;
  /** Platform supply of new launches, bps of the total (<= 100). */
  platformSupplyBps?: bigint;
}

export const encode = {
  initializeConfig: (treasury: Address) => borsh().u8(IX.InitializeConfig).key(treasury).done(),
  updateConfig: (a: UpdateConfigArgs) => {
    const w = borsh().u8(IX.UpdateConfig);
    w.opt(a.treasury, (v) => w.key(v)).opt(a.feeBps, (v) => w.u64(v)).opt(a.creatorShareBps, (v) => w.u64(v))
      .opt(a.createFee, (v) => w.u64(v)).opt(a.graduationFee, (v) => w.u64(v)).opt(a.paused, (v) => w.bool(v))
      .opt(a.platformSupplyBps, (v) => w.u64(v));
    return w.done();
  },
  allowlistInit: () => borsh().u8(IX.AllowlistInit).done(),
  allowlistAppend: (addresses: readonly Address[]) => {
    const w = borsh().u8(IX.AllowlistAppend).u32(addresses.length);
    for (const a of addresses) w.key(a);
    return w.done();
  },
  allowlistClose: () => borsh().u8(IX.AllowlistClose).done(),
  create: (a: CreateArgs) => borsh().u8(IX.Create).str(a.name).str(a.symbol).str(a.uri).u64(a.virtualSol).u64(a.maxCreateFee)
    .u64(a.antiSnipeBps).u64(a.antiSnipeDurationS).u64(a.allowlistDurationS).u8(a.allowlistMode ?? 0).u64(a.maxBuyBps).u64(a.maxBuyDurationS).done(),
  buy: (amountIn: bigint, minTokensOut: bigint, maxSolCost: bigint) => borsh().u8(IX.Buy).u64(amountIn).u64(minTokensOut).u64(maxSolCost).done(),
  sell: (amount: bigint, minSolOut: bigint) => borsh().u8(IX.Sell).u64(amount).u64(minSolOut).done(),
  claimFees: () => borsh().u8(IX.ClaimFees).done(),
  quoteBuy: (amountIn: bigint, buyer: Address) => borsh().u8(IX.QuoteBuy).u64(amountIn).key(buyer).done(),
  quoteSell: (amount: bigint) => borsh().u8(IX.QuoteSell).u64(amount).done(),
};

// ── Instructions (account lists from src/instruction.rs and tests/common/mod.rs) ──────────────

const meta = (a: Address, role: AccountRole) => ({ address: a, role });
const W = AccountRole.WRITABLE;
const R = AccountRole.READONLY;
const WS = AccountRole.WRITABLE_SIGNER;
const RS = AccountRole.READONLY_SIGNER;

export type SolInstruction = Instruction;

export async function initializeConfigIx(programId: Address, authority: Address, treasury: Address): Promise<Instruction> {
  return {
    programAddress: programId,
    accounts: [meta(authority, WS), meta(await configPda(programId), W), meta(await programDataPda(programId), R), meta(SYSTEM_PROGRAM, R)],
    data: encode.initializeConfig(treasury),
  };
}

export async function updateConfigIx(programId: Address, admin: Address, args: UpdateConfigArgs): Promise<Instruction> {
  return { programAddress: programId, accounts: [meta(admin, RS), meta(await configPda(programId), W)], data: encode.updateConfig(args) };
}

export async function allowlistInitIx(programId: Address, creator: Address, mint: Address): Promise<Instruction> {
  return {
    programAddress: programId,
    accounts: [meta(creator, WS), meta(mint, RS), meta(await allowlistPda(programId, mint), W), meta(SYSTEM_PROGRAM, R)],
    data: encode.allowlistInit(),
  };
}

export async function allowlistAppendIx(programId: Address, creator: Address, mint: Address, addresses: readonly Address[]): Promise<Instruction> {
  return {
    programAddress: programId,
    accounts: [meta(creator, WS), meta(await allowlistPda(programId, mint), W), meta(SYSTEM_PROGRAM, R)],
    data: encode.allowlistAppend(addresses),
  };
}

export async function allowlistCloseIx(programId: Address, creator: Address, mint: Address): Promise<Instruction> {
  return { programAddress: programId, accounts: [meta(creator, WS), meta(await allowlistPda(programId, mint), W)], data: encode.allowlistClose() };
}

/** `create`. `treasury` must be the config's treasury: the platform supply is minted to its
 *  Token-2022 ATA (created idempotently by the program, rent paid by the creator). */
export async function createIx(programId: Address, creator: Address, mint: Address, args: CreateArgs, treasury: Address): Promise<Instruction> {
  const a = await marketAddresses(programId, mint);
  return {
    programAddress: programId,
    accounts: [
      meta(creator, WS), meta(mint, WS), meta(await configPda(programId), W), meta(a.market, W), meta(a.vault, W),
      // The allowlist is read (and sealed) only when the launch has an allowlist window.
      meta(a.allowlist, args.allowlistDurationS > 0n ? W : R),
      meta(treasury, R), meta(await ataFor(treasury, mint), W),
      meta(TOKEN_2022_PROGRAM, R), meta(ATA_PROGRAM, R), meta(SYSTEM_PROGRAM, R),
    ],
    data: encode.create(args),
  };
}

/** ATA program CreateIdempotent (data [1]) for a Token-2022 account. */
export async function createAtaIdempotentIx(payer: Address, owner: Address, mint: Address): Promise<Instruction> {
  return {
    programAddress: ATA_PROGRAM,
    accounts: [meta(payer, WS), meta(await ataFor(owner, mint), W), meta(owner, R), meta(mint, R), meta(SYSTEM_PROGRAM, R), meta(TOKEN_2022_PROGRAM, R)],
    data: new Uint8Array([1]),
  };
}

export async function buyIx(programId: Address, buyer: Address, mint: Address, amountIn: bigint, minTokensOut: bigint, maxSolCost: bigint): Promise<Instruction> {
  const a = await marketAddresses(programId, mint);
  return {
    programAddress: programId,
    accounts: [
      meta(buyer, WS), meta(a.market, W), meta(mint, W), meta(a.vault, W), meta(await ataFor(buyer, mint), W),
      meta(a.allowlist, R), meta(INSTRUCTIONS_SYSVAR, R), meta(TOKEN_2022_PROGRAM, R), meta(SYSTEM_PROGRAM, R),
    ],
    data: encode.buy(amountIn, minTokensOut, maxSolCost),
  };
}

export async function sellIx(programId: Address, seller: Address, mint: Address, amount: bigint, minSolOut: bigint): Promise<Instruction> {
  const a = await marketAddresses(programId, mint);
  return {
    programAddress: programId,
    accounts: [meta(seller, WS), meta(a.market, W), meta(mint, R), meta(a.vault, W), meta(await ataFor(seller, mint), W), meta(TOKEN_2022_PROGRAM, R)],
    data: encode.sell(amount, minSolOut),
  };
}

/** Permissionless: pays the market's unclaimed fees to its own creator and treasury. */
export function claimFeesIx(programId: Address, market: Address, creator: Address, treasury: Address): Instruction {
  return { programAddress: programId, accounts: [meta(market, W), meta(creator, W), meta(treasury, W)], data: encode.claimFees() };
}

export async function quoteBuyIx(programId: Address, mint: Address, amountIn: bigint, buyer: Address): Promise<Instruction> {
  const a = await marketAddresses(programId, mint);
  return { programAddress: programId, accounts: [meta(a.market, R), meta(a.allowlist, R)], data: encode.quoteBuy(amountIn, buyer) };
}

export async function quoteSellIx(programId: Address, mint: Address, amount: bigint): Promise<Instruction> {
  return { programAddress: programId, accounts: [meta(await marketPda(programId, mint), R)], data: encode.quoteSell(amount) };
}

// ── Accounts (src/state.rs) ────────────────────────────────────────────────────────────────────

export interface SolConfig {
  bump: number;
  paused: boolean;
  admin: Address;
  pendingAdmin: Address;
  treasury: Address;
  feeBps: bigint;
  creatorShareBps: bigint;
  createFee: bigint;
  graduationFee: bigint;
  launchCount: bigint;
  platformSupplyBps: bigint;
}

export function decodeConfig(data: Uint8Array): SolConfig {
  if (data.length < CONFIG_LEN || data[0] !== 1) throw new Error("not a UniPad config account");
  const r = reader(data, 1);
  return {
    bump: r.u8(), paused: r.bool(), admin: r.key(), pendingAdmin: r.key(), treasury: r.key(),
    feeBps: r.u64(), creatorShareBps: r.u64(), createFee: r.u64(), graduationFee: r.u64(), launchCount: r.u64(),
    platformSupplyBps: r.u64(),
  };
}

export interface SolMarket {
  bump: number;
  vaultBump: number;
  graduated: boolean;
  mint: Address;
  creator: Address;
  treasury: Address;
  vault: Address;
  index: bigint;
  feeBps: bigint;
  creatorShareBps: bigint;
  graduationFee: bigint;
  virtualSol: bigint;
  virtualToken: bigint;
  curveSupply: bigint;
  poolSupply: bigint;
  totalSupply: bigint;
  vN: bigint;
  vT: bigint;
  realSol: bigint;
  realTokens: bigint;
  poolReserve: bigint;
  circulating: bigint;
  burned: bigint;
  kLast: bigint;
  creatorFees: bigint;
  treasuryFees: bigint;
  creatorFeesUnclaimed: bigint;
  treasuryFeesUnclaimed: bigint;
  startTs: bigint;
  antiSnipeBps: bigint;
  antiSnipeDurationS: bigint;
  allowlistUntil: bigint;
  allowlistLen: bigint;
  maxBuyBps: bigint;
  maxBuyUntil: bigint;
  /** Tokens minted to the treasury at creation; they count as sold (in `circulating`). */
  platformSupply: bigint;
  /** How the sealed allowlist acts: bitmask of ALLOWLIST_GATE | ALLOWLIST_EXEMPT (0 = no allowlist). */
  allowlistMode: number;
}

export function decodeMarket(data: Uint8Array): SolMarket {
  if (data.length < MARKET_LEN || data[0] !== 2) throw new Error("not a UniPad market account");
  const r = reader(data, 1);
  return {
    bump: r.u8(), vaultBump: r.u8(), graduated: r.bool(), mint: r.key(), creator: r.key(), treasury: r.key(), vault: r.key(),
    index: r.u64(), feeBps: r.u64(), creatorShareBps: r.u64(), graduationFee: r.u64(), virtualSol: r.u64(), virtualToken: r.u64(),
    curveSupply: r.u64(), poolSupply: r.u64(), totalSupply: r.u64(), vN: r.u64(), vT: r.u64(), realSol: r.u64(), realTokens: r.u64(),
    poolReserve: r.u64(), circulating: r.u64(), burned: r.u64(), kLast: r.u128(), creatorFees: r.u64(), treasuryFees: r.u64(),
    creatorFeesUnclaimed: r.u64(), treasuryFeesUnclaimed: r.u64(), startTs: r.i64(), antiSnipeBps: r.u64(), antiSnipeDurationS: r.u64(),
    allowlistUntil: r.i64(), allowlistLen: r.u64(), maxBuyBps: r.u64(), maxBuyUntil: r.i64(), platformSupply: r.u64(),
    allowlistMode: r.u8(),
  };
}

export interface SolAllowlist {
  bump: number;
  sealed: boolean;
  len: number;
  until: bigint;
  authority: Address;
  mint: Address;
  entries: Address[];
}

export function decodeAllowlist(data: Uint8Array): SolAllowlist {
  if (data.length < ALLOWLIST_HEADER_LEN || data[0] !== 3) throw new Error("not a UniPad allowlist account");
  const r = reader(data, 1);
  const bump = r.u8();
  const sealed = r.bool();
  r.skip(1);
  const len = r.u32();
  const until = r.i64();
  const authority = r.key();
  const mint = r.key();
  if (data.length < ALLOWLIST_HEADER_LEN + 32 * len) throw new Error("allowlist account shorter than its length");
  const entries: Address[] = [];
  for (let i = 0; i < len; i++) entries.push(addressFromBytes(data.subarray(ALLOWLIST_HEADER_LEN + 32 * i, ALLOWLIST_HEADER_LEN + 32 * (i + 1))));
  return { bump, sealed, len, until, authority, mint, entries };
}

/** Return data of Buy / QuoteBuy. `amountIn == solIn + fee + premium + refund`. */
export interface BuyQuote {
  tokensOut: bigint;
  solIn: bigint;
  fee: bigint;
  premium: bigint;
  refund: bigint;
  graduates: boolean;
  premiumBps: bigint;
  allowed: boolean;
  maxTokens: bigint;
}
export interface SellQuote { solOut: bigint; fee: bigint }

export function decodeBuyQuote(data: Uint8Array): BuyQuote {
  if (data.length !== 58) throw new Error(`BuyQuote is 58 bytes, got ${data.length}`);
  const r = reader(data);
  return { tokensOut: r.u64(), solIn: r.u64(), fee: r.u64(), premium: r.u64(), refund: r.u64(), graduates: r.bool(), premiumBps: r.u64(), allowed: r.bool(), maxTokens: r.u64() };
}
export function decodeSellQuote(data: Uint8Array): SellQuote {
  if (data.length !== 16) throw new Error(`SellQuote is 16 bytes, got ${data.length}`);
  const r = reader(data);
  return { solOut: r.u64(), fee: r.u64() };
}

// ── Token-2022 mint and token accounts ─────────────────────────────────────────────────────────

export interface SolMint {
  supply: bigint;
  decimals: number;
  mintAuthority: Address | null;
  freezeAuthority: Address | null;
  metadata: { updateAuthority: Address | null; mint: Address; name: string; symbol: string; uri: string } | null;
}

/** A Token-2022 mint: base layout (82 bytes), account type at 165, then TLV extensions
 *  (u16 type, u16 length). Type 19 is TokenMetadata (stored in the mint by UniPad). */
export function decodeMint(data: Uint8Array): SolMint {
  if (data.length < 82) throw new Error("not a mint account");
  const r = reader(data);
  const coption = () => { const tag = r.u32(); const k = r.key(); return tag === 1 ? k : null; };
  const mintAuthority = coption();
  const supply = r.u64();
  const decimals = r.u8();
  r.bool();
  const freezeAuthority = coption();
  let metadata: SolMint["metadata"] = null;
  if (data.length > 166 && data[165] === 1) {
    let o = 166;
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    while (o + 4 <= data.length) {
      const type = dv.getUint16(o, true);
      const len = dv.getUint16(o + 2, true);
      if (type === 0 || o + 4 + len > data.length) break;
      if (type === 19) {
        const m = reader(data.subarray(o + 4, o + 4 + len));
        const ua = m.key();
        const mint = m.key();
        metadata = { updateAuthority: ua === SYSTEM_PROGRAM ? null : ua, mint, name: m.str(), symbol: m.str(), uri: m.str() };
      }
      o += 4 + len;
    }
  }
  return { supply, decimals, mintAuthority, freezeAuthority, metadata };
}

/** Amount held by a Token-2022 (or SPL) token account: u64 at byte 64. */
export function decodeTokenAmount(data: Uint8Array): bigint {
  if (data.length < 72) throw new Error("not a token account");
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true);
}

// ── Events (src/events.rs): `Program data: base64(disc8 || borsh)` ─────────────────────────────

export const EVENT_DISCRIMINATORS = {
  Launched: "d17f1d9881d4bdb7",
  LaunchRulesSet: "33b9d78b76a1841e",
  Trade: "18feda98fd2b1251",
  Graduated: "33f142328cf59cc0",
  ConfigUpdated: "28f1e67a0b13c6c2",
  FeesClaimed: "16686ede269d0e3e",
} as const;

export interface TradeEvent { market: Address; trader: Address; isBuy: boolean; solAmount: bigint; tokenAmount: bigint; fee: bigint; premium: bigint; vN: bigint; vT: bigint; realSol: bigint; realTokens: bigint; graduated: boolean; timestamp: bigint }
export interface GraduatedEvent { market: Address; poolSol: bigint; poolTokens: bigint; burned: bigint; graduationFee: bigint }
export interface FeesClaimedEvent { market: Address; creatorAmount: bigint; treasuryAmount: bigint }
export interface LaunchedEvent { market: Address; mint: Address; creator: Address; tokenName: string; symbol: string; uri: string; index: bigint; virtualSol: bigint; virtualToken: bigint; feeBps: bigint; creatorShareBps: bigint; graduationFee: bigint; treasury: Address; createFee: bigint; timestamp: bigint; platformSupply: bigint }
export interface ConfigUpdatedEvent { config: Address; admin: Address; pendingAdmin: Address; treasury: Address; feeBps: bigint; creatorShareBps: bigint; createFee: bigint; graduationFee: bigint; paused: boolean; platformSupplyBps: bigint }
export interface LaunchRulesSetEvent { market: Address; startTs: bigint; antiSnipeBps: bigint; antiSnipeDurationS: bigint; allowlistUntil: bigint; allowlistLen: bigint; maxBuyBps: bigint; maxBuyUntil: bigint }

export type SolEvent =
  | ({ name: "Trade" } & TradeEvent)
  | ({ name: "Graduated" } & GraduatedEvent)
  | ({ name: "FeesClaimed" } & FeesClaimedEvent)
  | ({ name: "Launched" } & LaunchedEvent)
  | ({ name: "LaunchRulesSet" } & LaunchRulesSetEvent)
  | ({ name: "ConfigUpdated" } & ConfigUpdatedEvent);

/** Decode one event buffer (discriminator + Borsh). Unknown discriminators return null. */
export function decodeEvent(buf: Uint8Array): SolEvent | null {
  if (buf.length < 8) return null;
  const disc = toHex(buf.subarray(0, 8));
  const r = reader(buf, 8);
  switch (disc) {
    case EVENT_DISCRIMINATORS.Trade:
      return { name: "Trade", market: r.key(), trader: r.key(), isBuy: r.bool(), solAmount: r.u64(), tokenAmount: r.u64(), fee: r.u64(), premium: r.u64(), vN: r.u64(), vT: r.u64(), realSol: r.u64(), realTokens: r.u64(), graduated: r.bool(), timestamp: r.i64() };
    case EVENT_DISCRIMINATORS.Graduated:
      return { name: "Graduated", market: r.key(), poolSol: r.u64(), poolTokens: r.u64(), burned: r.u64(), graduationFee: r.u64() };
    case EVENT_DISCRIMINATORS.FeesClaimed:
      return { name: "FeesClaimed", market: r.key(), creatorAmount: r.u64(), treasuryAmount: r.u64() };
    case EVENT_DISCRIMINATORS.Launched: {
      const market = r.key(); const mint = r.key(); const creator = r.key();
      const tokenName = r.str(); const symbol = r.str(); const uri = r.str();
      return { name: "Launched", market, mint, creator, tokenName, symbol, uri, index: r.u64(), virtualSol: r.u64(), virtualToken: r.u64(), feeBps: r.u64(), creatorShareBps: r.u64(), graduationFee: r.u64(), treasury: r.key(), createFee: r.u64(), timestamp: r.i64(), platformSupply: r.u64() };
    }
    case EVENT_DISCRIMINATORS.LaunchRulesSet:
      return { name: "LaunchRulesSet", market: r.key(), startTs: r.i64(), antiSnipeBps: r.u64(), antiSnipeDurationS: r.u64(), allowlistUntil: r.i64(), allowlistLen: r.u64(), maxBuyBps: r.u64(), maxBuyUntil: r.i64() };
    case EVENT_DISCRIMINATORS.ConfigUpdated:
      return { name: "ConfigUpdated", config: r.key(), admin: r.key(), pendingAdmin: r.key(), treasury: r.key(), feeBps: r.u64(), creatorShareBps: r.u64(), createFee: r.u64(), graduationFee: r.u64(), paused: r.bool(), platformSupplyBps: r.u64() };
    default:
      return null;
  }
}

/** Every UniPad event in a transaction's log lines, in order. Only lines inside `programId`'s
 *  own invocation count, so another program cannot forge one. */
export function eventsFromLogs(logs: readonly string[] | null | undefined, programId: Address): SolEvent[] {
  const out: SolEvent[] = [];
  const stack: string[] = [];
  for (const line of logs ?? []) {
    const inv = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (inv) { stack.push(inv[1]); continue; }
    if (/^Program (\w+) (success|failed)/.test(line)) { stack.pop(); continue; }
    if (stack[stack.length - 1] !== programId) continue;
    const m = /^Program data: (.+)$/.exec(line);
    if (!m) continue;
    try {
      const ev = decodeEvent(fromBase64(m[1].trim()));
      if (ev) out.push(ev);
    } catch { /* not ours */ }
  }
  return out;
}

// ── Exact math replay (src/math.rs + processor/trade.rs) ──────────────────────────────────────

/** A LaunchError code raised by the replay, the same code the program would return. */
export class SolMathError extends Error {
  code: number;
  constructor(code: number) {
    super(`UniPad error ${code}`);
    this.code = code;
  }
}
const E = { Invariant: 13, InsufficientLiquidity: 10, DivideByZero: 100, Overflow: 101, FeeRate: 102, EmptyReserve: 103, OutputTooLarge: 104 } as const;

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new SolMathError(E.DivideByZero);
  return a === 0n ? 0n : (a - 1n) / b + 1n;
}
export function toU64(v: bigint): bigint {
  if (v < 0n || v > U64_MAX) throw new SolMathError(E.Overflow);
  return v;
}
export function mulDiv(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new SolMathError(E.DivideByZero);
  return (a * b) / c;
}
export function feeOn(amount: bigint, bps: bigint): bigint {
  if (bps >= BPS) throw new SolMathError(E.FeeRate);
  return ceilDiv(amount * bps, BPS);
}
export const netOf = (gross: bigint, bps: bigint) => gross - feeOn(gross, bps);
export function grossForNet(net: bigint, bps: bigint): bigint {
  if (bps >= BPS) throw new SolMathError(E.FeeRate);
  return toU64(ceilDiv(net * BPS, BPS - bps));
}
/** [amountOut, newReserveIn, newReserveOut]. */
export function swapOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint): [bigint, bigint, bigint] {
  if (reserveIn === 0n || reserveOut === 0n) throw new SolMathError(E.EmptyReserve);
  const k = reserveIn * reserveOut;
  const newIn = reserveIn + amountIn;
  const newOut = ceilDiv(k, newIn);
  return [reserveOut - newOut, newIn, newOut];
}
/** [amountIn, newReserveIn]. */
export function inputForOutput(reserveIn: bigint, reserveOut: bigint, amountOut: bigint): [bigint, bigint] {
  if (reserveIn === 0n || reserveOut === 0n) throw new SolMathError(E.EmptyReserve);
  if (amountOut >= reserveOut) throw new SolMathError(E.OutputTooLarge);
  const newIn = ceilDiv(reserveIn * reserveOut, reserveOut - amountOut);
  return [newIn - reserveIn, newIn];
}
export function linearDecay(start: bigint, elapsed: bigint, duration: bigint): bigint {
  if (elapsed >= duration) return 0n;
  return ceilDiv(start * (duration - elapsed), duration);
}

export interface ComputedBuy { tokensOut: bigint; solIn: bigint; fee: bigint; premium: bigint; refund: bigint; newVN: bigint; newVT: bigint; graduates: boolean }
export interface ComputedSell { solOut: bigint; gross: bigint; fee: bigint; newVN: bigint; newVT: bigint }

type Pricing = Pick<SolMarket, "feeBps" | "vN" | "vT" | "realTokens" | "graduated">;

/** compute_buy: fee from the payment, premium from what the fee leaves, the rest buys. On the buy
 *  that takes the last curve token: exactly the remaining tokens for the minimal input, refund. */
export function computeBuy(m: Pricing, payment: bigint, premiumBps: bigint): ComputedBuy {
  const fee = feeOn(payment, m.feeBps);
  const premium = feeOn(payment - fee, premiumBps);
  const solIn = payment - fee - premium;
  const [tokensOut, newN, newT] = swapOut(m.vN, m.vT, solIn);
  const left = m.realTokens;
  if (!m.graduated && tokensOut >= left) {
    const [needWide, needN] = inputForOutput(m.vN, m.vT, left);
    const need = toU64(needWide);
    const afterFee = grossForNet(need, premiumBps);
    const gross = grossForNet(afterFee, m.feeBps);
    if (need > solIn || gross > payment) throw new SolMathError(E.Invariant);
    return { tokensOut: left, solIn: need, fee: gross - afterFee, premium: afterFee - need, refund: payment - gross, newVN: toU64(needN), newVT: m.vT - left, graduates: true };
  }
  return { tokensOut, solIn, fee, premium, refund: 0n, newVN: toU64(newN), newVT: toU64(newT), graduates: false };
}

/** compute_sell: the curve price, paid at most the real SOL reserve (the platform supply entered
 *  circulation without SOL, so selling everything back would otherwise ask for more). */
export function computeSell(m: Pick<SolMarket, "feeBps" | "vN" | "vT" | "realSol">, amount: bigint): ComputedSell {
  const [curveGross, newT] = swapOut(m.vT, m.vN, amount);
  const gross = curveGross < m.realSol ? curveGross : m.realSol;
  const fee = feeOn(gross, m.feeBps);
  return { solOut: gross - fee, gross, fee, newVN: m.vN - gross, newVT: toU64(newT) };
}

export const hasRules = (m: Pick<SolMarket, "antiSnipeBps" | "allowlistUntil" | "maxBuyUntil">) =>
  m.antiSnipeBps > 0n || m.allowlistUntil > 0n || m.maxBuyUntil > 0n;

export interface Terms { premiumBps: bigint; allowed: boolean | null; maxTokens: bigint }

/** The launch-rule terms for `buyer` at unix time `now`. `allowlisted` answers the allowlist
 *  lookup (null = unknown, so `allowed` is null while a GATE window is open). Mirrors `terms` in
 *  the Rust trade processor: GATE restricts who may buy; EXEMPT waives the premium for members. */
export function termsFor(m: SolMarket, buyer: Address | string, now: bigint, allowlisted: boolean | null = null): Terms {
  if (!hasRules(m) || buyer === m.creator) return { premiumBps: 0n, allowed: true, maxTokens: UNLIMITED };
  const elapsed = now > m.startTs ? now - m.startTs : 0n;
  let premiumBps = linearDecay(m.antiSnipeBps, elapsed, m.antiSnipeDurationS);
  const gateActive = (m.allowlistMode & ALLOWLIST_GATE) !== 0 && now < m.allowlistUntil;
  const exemptActive = (m.allowlistMode & ALLOWLIST_EXEMPT) !== 0 && premiumBps > 0n;
  let allowed: boolean | null = true;
  if (gateActive) allowed = allowlisted; // null while the membership lookup is unresolved
  if (exemptActive && allowlisted === true) premiumBps = 0n; // whitelisted: no anti-snipe premium
  const maxTokens = now >= m.maxBuyUntil ? UNLIMITED : mulDiv(m.totalSupply, m.maxBuyBps, BPS);
  return { premiumBps, allowed, maxTokens };
}

function creditFee(m: SolMarket, fee: bigint) {
  const creatorPart = mulDiv(fee, m.creatorShareBps, BPS);
  m.creatorFees += creatorPart;
  m.creatorFeesUnclaimed += creatorPart;
  m.treasuryFees += fee - creatorPart;
  m.treasuryFeesUnclaimed += fee - creatorPart;
}

export interface GraduationResult { poolSol: bigint; poolTokens: bigint; burned: bigint; graduationFee: bigint }

/** The market after a buy (a pure copy), with graduation applied when the buy sold out the curve. */
export function applyBuy(m0: SolMarket, q: ComputedBuy): { market: SolMarket; graduation: GraduationResult | null } {
  const m = { ...m0 };
  m.realSol += q.solIn;
  m.realTokens -= q.tokensOut;
  m.circulating += q.tokensOut;
  const k = q.newVN * q.newVT;
  if (k < m.kLast) throw new SolMathError(E.Invariant);
  m.vN = q.newVN;
  m.vT = q.newVT;
  m.kLast = k;
  creditFee(m, q.fee);
  m.treasuryFees += q.premium;
  m.treasuryFeesUnclaimed += q.premium;
  if (!q.graduates) return { market: m, graduation: null };
  const fee = m.graduationFee;
  m.realSol -= fee;
  m.treasuryFees += fee;
  m.treasuryFeesUnclaimed += fee;
  const poolSol = m.realSol;
  const allocation = m.poolReserve;
  const atLastPrice = mulDiv(poolSol, m.vT, m.vN);
  const poolTokens = atLastPrice < allocation ? atLastPrice : allocation;
  if (poolSol <= 0n || poolTokens <= 0n) throw new SolMathError(E.Invariant);
  const burned = allocation - poolTokens;
  m.realTokens = poolTokens;
  m.poolReserve = 0n;
  m.burned = burned;
  m.graduated = true;
  m.vN = poolSol;
  m.vT = poolTokens;
  m.kLast = poolSol * poolTokens;
  return { market: m, graduation: { poolSol, poolTokens, burned, graduationFee: fee } };
}

export function applySell(m0: SolMarket, amount: bigint, q: ComputedSell): SolMarket {
  const m = { ...m0 };
  if (amount > m.circulating) throw new SolMathError(E.Invariant);
  m.realTokens += amount;
  m.circulating -= amount;
  m.realSol -= q.gross;
  const k = q.newVN * q.newVT;
  if (k < m.kLast) throw new SolMathError(E.Invariant);
  m.vN = q.newVN;
  m.vT = q.newVT;
  m.kLast = k;
  creditFee(m, q.fee);
  return m;
}

/** The program's own buy checks, in its order: the error code a buy would fail with, or null. */
export function buyRefusal(q: ComputedBuy, t: Terms, minTokensOut: bigint, maxSolCost: bigint): number | null {
  if (t.allowed === false) return 20;
  if (q.tokensOut === 0n) return 8;
  if (q.tokensOut < minTokensOut) return 9;
  if (q.solIn + q.fee + q.premium > maxSolCost) return 14;
  if (t.maxTokens !== UNLIMITED && q.tokensOut > t.maxTokens) return 21;
  return null;
}

/** A fresh market as `create` writes it (for the opening-buy quote and previews). The platform
 *  supply (config `platformSupplyBps`, default 0.5%) starts in `circulating`; the reserves open at
 *  (virtual SOL, VIRTUAL_TOKEN·(1 − bps)). */
export function freshMarket(p: { virtualSol: bigint; feeBps: bigint; creatorShareBps?: bigint; graduationFee?: bigint; platformSupplyBps?: bigint; creator?: Address; treasury?: Address; mint?: Address; startTs?: bigint }): SolMarket {
  const vs = p.virtualSol === 0n ? DEFAULT_VIRTUAL_SOL : p.virtualSol;
  const nobody = SYSTEM_PROGRAM;
  const split = supplySplit(p.platformSupplyBps ?? DEFAULT_PLATFORM_SUPPLY_BPS);
  return {
    bump: 0, vaultBump: 0, graduated: false, mint: p.mint ?? nobody, creator: p.creator ?? nobody, treasury: p.treasury ?? nobody, vault: nobody,
    index: 0n, feeBps: p.feeBps, creatorShareBps: p.creatorShareBps ?? 0n, graduationFee: p.graduationFee ?? 0n, virtualSol: vs,
    virtualToken: split.virtualToken, curveSupply: split.curve, poolSupply: split.pool, totalSupply: TOTAL_SUPPLY, vN: vs, vT: split.virtualToken,
    realSol: 0n, realTokens: split.curve, poolReserve: split.pool, circulating: split.platform, burned: 0n, kLast: vs * split.virtualToken,
    creatorFees: 0n, treasuryFees: 0n, creatorFeesUnclaimed: 0n, treasuryFeesUnclaimed: 0n, startTs: p.startTs ?? 0n,
    antiSnipeBps: 0n, antiSnipeDurationS: 0n, allowlistUntil: 0n, allowlistLen: 0n, maxBuyBps: 0n, maxBuyUntil: 0n,
    platformSupply: split.platform, allowlistMode: 0,
  };
}

/** Net SOL the curve raises when it sells out its `curveSupply` (the graduation target), exact.
 *  Pass the market's own `curveSupply` and `virtualToken`; the defaults are a launch at the
 *  default 0.5% supply. A platform supply sold back before graduation only adds to it. */
export function graduationRaise(virtualSol: bigint, curveSupply: bigint = DEFAULT_CURVE_SUPPLY, virtualToken: bigint = DEFAULT_VIRTUAL_TOKEN): bigint {
  const vs = virtualSol === 0n ? DEFAULT_VIRTUAL_SOL : virtualSol;
  return inputForOutput(vs, virtualToken, curveSupply)[0];
}

/** Curve progress in basis points: real SOL raised versus the graduation raise. */
export function curveProgressBps(m: Pick<SolMarket, "graduated" | "realSol" | "virtualSol" | "curveSupply" | "virtualToken">): number {
  if (m.graduated) return 10_000;
  const target = graduationRaise(m.virtualSol, m.curveSupply, m.virtualToken);
  if (target === 0n) return 0;
  const bps = Number((m.realSol * 10_000n) / target);
  return bps > 9_999 ? 9_999 : bps;
}

/** SOL per whole token at the current reserves (display only). */
export const priceSolPerToken = (m: Pick<SolMarket, "vN" | "vT">) => (m.vT === 0n ? 0 : (Number(m.vN) / Number(m.vT)) * 10 ** (DECIMALS - SOL_DECIMALS));

/** create's `valid_virtual_sol`: within [9, 5,000] SOL and the smallest raise of a curve of
 *  `curveSupply` tokens covers 2x the graduation fee. */
export function validVirtualSol(virtualSol: bigint, graduationFee: bigint, curveSupply: bigint = DEFAULT_CURVE_SUPPLY, virtualToken: bigint = DEFAULT_VIRTUAL_TOKEN): boolean {
  if (virtualSol < MIN_VIRTUAL_SOL || virtualSol > MAX_VIRTUAL_SOL || curveSupply >= virtualToken) return false;
  return graduationFee * 2n <= mulDiv(virtualSol, curveSupply, virtualToken - curveSupply);
}

/** The /dev preview shape for this market's curve (lib/dev/curve.ts), whole SOL and whole tokens:
 *  solCurve's opening reserves with this launch's curve allocation (the platform supply comes out
 *  of the curve and pool; the total stays 1,000,000,000). */
export const curveShape = (virtualSolLamports: bigint, feeBps = 100n, platformSupplyBps: bigint = DEFAULT_PLATFORM_SUPPLY_BPS): CurveShape =>
  ({
    ...solCurve(Number(virtualSolLamports === 0n ? DEFAULT_VIRTUAL_SOL : virtualSolLamports) / 1e9),
    feeBps: Number(feeBps),
    curveSupply: Number(supplySplit(platformSupplyBps).curve) / 10 ** DECIMALS,
    virtualToken: Number(supplySplit(platformSupplyBps).virtualToken) / 10 ** DECIMALS,
  });

// ── Client-side mirrors of the on-chain metadata and rule checks (src/validate.rs, create.rs) ──

export function validSymbol(s: string): boolean {
  return s.length >= 1 && s.length <= MAX_SYMBOL_LEN && /^[A-Za-z0-9]+$/.test(s);
}
export function validName(s: string): boolean {
  const b = utf8.encode(s);
  if (b.length === 0 || b.length > MAX_NAME_LEN || b.length !== s.length) return false;
  if (s.startsWith(" ") || s.endsWith(" ") || s.includes("  ")) return false;
  return /^[\x20-\x7e]+$/.test(s);
}
export function validUri(s: string): boolean {
  const b = utf8.encode(s);
  if (b.length === 0 || b.length > MAX_URI_LEN || b.length !== s.length) return false;
  if (!/^[\x21-\x7e]+$/.test(s) || /[@\\"'<>^`{|}]/.test(s)) return false;
  return ["https://", "ipfs://", "ar://"].some((p) => s.length > p.length && s.startsWith(p));
}

/** create's rule checks: a plain sentence for the first rule out of range, or null. */
export function rulesProblem(a: Pick<CreateArgs, "antiSnipeBps" | "antiSnipeDurationS" | "allowlistDurationS" | "allowlistMode" | "maxBuyBps" | "maxBuyDurationS">, allowlistLen = 0): string | null {
  const as = (a.antiSnipeBps === 0n && a.antiSnipeDurationS === 0n)
    || (a.antiSnipeBps > 0n && a.antiSnipeBps <= MAX_ANTI_SNIPE_BPS && a.antiSnipeDurationS > 0n && a.antiSnipeDurationS <= MAX_ANTI_SNIPE_DURATION_S);
  if (!as) return "Anti-snipe: a premium of up to 99.9% needs a decay time of 1 second to 10 minutes (or set both to 0).";
  if (a.allowlistDurationS > MAX_RULE_WINDOW_S) return "The allowlist window is at most one day (1,440 minutes).";
  if (a.allowlistDurationS > 0n && allowlistLen === 0) return "An allowlist window needs at least one address.";
  if (allowlistLen > MAX_ALLOWLIST_LEN) return `The allowlist holds at most ${MAX_ALLOWLIST_LEN} addresses.`;
  // A tax-exempt allowlist is read for the whole anti-snipe window, so it must run at least that long.
  if (((a.allowlistMode ?? 0) & ALLOWLIST_EXEMPT) !== 0 && (a.antiSnipeBps === 0n || a.allowlistDurationS < a.antiSnipeDurationS))
    return "A tax-exempt allowlist must have a premium set and run at least as long as the anti-snipe window.";
  const mb = (a.maxBuyBps === 0n && a.maxBuyDurationS === 0n)
    || (a.maxBuyBps >= MIN_MAX_BUY_BPS && a.maxBuyBps <= BPS && a.maxBuyDurationS > 0n && a.maxBuyDurationS <= MAX_RULE_WINDOW_S);
  if (!mb) return "Max buy: 0.1% to 100% of supply for 1 minute to 1 day (or set both to 0).";
  return null;
}

/** Parse, de-duplicate and sort an allowlist the way the program stores it (raw byte order).
 *  Returns the sorted addresses and the entries that are not Solana addresses. */
export function sortAllowlist(input: readonly string[]): { sorted: Address[]; invalid: string[] } {
  const invalid: string[] = [];
  const seen = new Map<string, Uint8Array>();
  for (const raw of input) {
    const s = raw.trim();
    if (!s) continue;
    if (!isSolAddress(s)) { invalid.push(s); continue; }
    seen.set(s, addressBytes(s));
  }
  const sorted = [...seen.entries()].sort((x, y) => compareBytes(x[1], y[1])).map(([s]) => address(s));
  return { sorted, invalid };
}
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** The AllowlistAppend chunks still to send, given what the staged account already holds.
 *  Refuses (null) when the stored prefix is not the start of `sorted`. */
export function allowlistPlan(sorted: readonly Address[], stored: readonly Address[]): Address[][] | null {
  if (stored.length > sorted.length) return null;
  for (let i = 0; i < stored.length; i++) if (stored[i] !== sorted[i]) return null;
  const rest = sorted.slice(stored.length);
  const chunks: Address[][] = [];
  for (let i = 0; i < rest.length; i += ALLOWLIST_CHUNK) chunks.push(rest.slice(i, i + ALLOWLIST_CHUNK));
  return chunks;
}

// ── Transactions ───────────────────────────────────────────────────────────────────────────────

export interface Lifetime { blockhash: string; lastValidBlockHeight: bigint }
/** A placeholder lifetime for simulations run with replaceRecentBlockhash. */
export const SIMULATION_LIFETIME: Lifetime = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n };

/** Compile a legacy transaction (every Solana wallet signs legacy) with null signature slots. */
export function compileTx(feePayer: Address, instructions: readonly Instruction[], lifetime: Lifetime): Transaction {
  const msg = pipe(
    createTransactionMessage({ version: "legacy" }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime.blockhash as Blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return compileTransaction(msg) as Transaction;
}

export const txWireBytes = (tx: Transaction): Uint8Array => new Uint8Array(getTransactionEncoder().encode(tx));
export const txFromWire = (bytes: Uint8Array): Transaction => getTransactionDecoder().decode(bytes) as Transaction;
export const txBase64 = (tx: Transaction): string => getBase64EncodedWireTransaction(tx);
export const txSignature = (tx: Transaction, signer: Address): Uint8Array | null => (tx.signatures[signer] as Uint8Array | null | undefined) ?? null;
/** The transaction id: the base58 fee payer signature. */
export function txId(tx: Transaction): string {
  const first = Object.values(tx.signatures)[0] as Uint8Array | null | undefined;
  if (!first) throw new Error("the transaction is not signed by its fee payer");
  return base58(first);
}
export async function addKeyPairSignatures(tx: Transaction, keyPairs: CryptoKeyPair[]): Promise<Transaction> {
  return (await partiallySignTransaction(keyPairs, tx)) as Transaction;
}
/** A wallet must sign exactly the message we built: same bytes, and its own signature present. */
export function assertWalletSigned(built: Transaction, signedBytes: Uint8Array, wallet: Address): Transaction {
  const signed = txFromWire(signedBytes);
  const a = new Uint8Array(built.messageBytes);
  const b = new Uint8Array(signed.messageBytes);
  if (a.length !== b.length || compareBytes(a, b) !== 0) throw new Error("The wallet changed the transaction before signing it. Nothing was sent.");
  const sig = txSignature(signed, wallet);
  if (!sig || sig.every((x) => x === 0)) throw new Error("The wallet did not sign the transaction. Nothing was sent.");
  return signed;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}

/** Slippage floor: `amount` less `bps`, rounded down; never below 1 for a positive amount. */
export function withSlippage(amount: bigint, bps: number): bigint {
  if (amount <= 0n) return 0n;
  const v = (amount * (10_000n - BigInt(bps))) / 10_000n;
  return v > 0n ? v : 1n;
}

export interface BuyBounds { amountIn: bigint; minTokensOut: bigint; maxSolCost: bigint }
/** README's buy recipe: min out = quote less slippage; a graduating buy bounds the spend at the
 *  quoted cost plus slippage; a normal buy at the payment. Capped at the payment. */
export function buyBounds(q: BuyQuote | ComputedBuy, amountIn: bigint, slipBps: number): BuyBounds {
  const spend = q.solIn + q.fee + q.premium;
  const max = q.graduates ? (spend * (10_000n + BigInt(slipBps))) / 10_000n : amountIn;
  return { amountIn, minTokensOut: withSlippage(q.tokensOut, slipBps), maxSolCost: max < amountIn ? max : amountIn };
}

export interface LaunchPlan {
  instructions: Instruction[];
  market: MarketAddresses;
  /** The local quote of the creator's opening buy (exact: nothing can interleave). */
  opening: ComputedBuy | null;
  openingBounds: BuyBounds | null;
}

/** Create + creator ATA + opening buy, in one transaction (the README's recipe). */
export async function buildLaunch(p: {
  programId: Address; creator: Address; mint: Address; args: CreateArgs;
  config: Pick<SolConfig, "feeBps" | "creatorShareBps" | "graduationFee" | "treasury" | "platformSupplyBps">;
  openingBuyLamports?: bigint; slipBps?: number;
}): Promise<LaunchPlan> {
  const market = await marketAddresses(p.programId, p.mint);
  const ixs: Instruction[] = [await createIx(p.programId, p.creator, p.mint, p.args, p.config.treasury)];
  let opening: ComputedBuy | null = null;
  let openingBounds: BuyBounds | null = null;
  if (p.openingBuyLamports && p.openingBuyLamports > 0n) {
    const fresh = freshMarket({ virtualSol: p.args.virtualSol, feeBps: p.config.feeBps, creatorShareBps: p.config.creatorShareBps, graduationFee: p.config.graduationFee, platformSupplyBps: p.config.platformSupplyBps });
    opening = computeBuy(fresh, p.openingBuyLamports, 0n); // the creator is exempt from every rule
    if (opening.tokensOut === 0n) throw new SolMathError(8);
    openingBounds = buyBounds(opening, p.openingBuyLamports, p.slipBps ?? 100);
    ixs.push(await createAtaIdempotentIx(p.creator, p.creator, p.mint));
    ixs.push(await buyIx(p.programId, p.creator, p.mint, openingBounds.amountIn, openingBounds.minTokensOut, openingBounds.maxSolCost));
  }
  return { instructions: ixs, market, opening, openingBounds };
}

/** Allowlist staging: [init] then append chunks of up to 27 sorted addresses, one transaction each. */
export async function buildAllowlistStaging(programId: Address, creator: Address, mint: Address, chunks: readonly (readonly Address[])[], includeInit: boolean): Promise<Instruction[][]> {
  const txs: Instruction[][] = [];
  if (includeInit) txs.push([await allowlistInitIx(programId, creator, mint)]);
  for (const c of chunks) txs.push([await allowlistAppendIx(programId, creator, mint, c)]);
  return txs;
}

export async function buildBuy(programId: Address, buyer: Address, mint: Address, b: BuyBounds): Promise<Instruction[]> {
  return [await createAtaIdempotentIx(buyer, buyer, mint), await buyIx(programId, buyer, mint, b.amountIn, b.minTokensOut, b.maxSolCost)];
}
export async function buildSell(programId: Address, seller: Address, mint: Address, amount: bigint, minSolOut: bigint): Promise<Instruction[]> {
  return [await sellIx(programId, seller, mint, amount, minSolOut)];
}

// ── JSON-RPC (just the methods used here) ──────────────────────────────────────────────────────

export interface RpcAccount { lamports: bigint; owner: Address; data: Uint8Array; executable: boolean }
export interface SimResult { err: unknown; logs: string[]; returnData: Uint8Array | null; returnProgram: Address | null; unitsConsumed: number | null }
export interface TxStatus { slot: number; err: unknown; confirmationStatus: string | null }
export interface FetchedTx { slot: number; blockTime: number | null; err: unknown; logs: string[]; returnData: Uint8Array | null; fee: bigint; preBalances: bigint[]; postBalances: bigint[]; accountKeys: Address[] }

export class SolRpcError extends Error {
  code: number;
  data: unknown;
  constructor(message: string, code: number, data: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function solRpc(url: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  let id = 0;
  async function call<T>(method: string, params: unknown[]): Promise<T> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
    const post = () => fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => null);
    // a rate limit, a busy gateway or a dropped connection is temporary: wait and ask again (6 more times, ~25 s in
    // all, honouring Retry-After), so a busy moment never surfaces as "HTTP 429"
    const busy = (r: Response | null) => !r || r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504;
    let res = await post();
    for (let wait = 500; busy(res) && wait <= 12_000; wait *= 1.8) {
      const after = Number(res?.headers.get("retry-after"));
      await new Promise((r) => setTimeout(r, (after > 0 && after < 30 ? after * 1000 : wait) + Math.random() * 300));
      res = await post();
    }
    if (!res) throw new SolRpcError(`${method}: Solana could not be reached; check your connection and try again`, 0, null);
    if (!res.ok) throw new SolRpcError(res.status === 429 ? `${method}: Solana is busy right now; try again in a minute` : `${method}: HTTP ${res.status}`, res.status, null);
    const j = await res.json() as { result?: T; error?: { code: number; message: string; data?: unknown } };
    if (j.error) throw new SolRpcError(j.error.message, j.error.code, j.error.data);
    return j.result as T;
  }
  const commitment = "confirmed";
  type RawAcct = { lamports: number; owner: string; data: [string, string]; executable: boolean } | null;
  const acct = (v: RawAcct): RpcAccount | null => (v ? { lamports: BigInt(v.lamports), owner: address(v.owner), data: fromBase64(v.data[0]), executable: v.executable } : null);
  return {
    url,
    call,
    async getAccount(a: Address): Promise<RpcAccount | null> {
      const r = await call<{ value: RawAcct }>("getAccountInfo", [a, { encoding: "base64", commitment }]);
      return acct(r.value);
    },
    async getAccounts(list: readonly Address[]): Promise<(RpcAccount | null)[]> {
      const r = await call<{ value: RawAcct[] }>("getMultipleAccounts", [list, { encoding: "base64", commitment }]);
      return r.value.map(acct);
    },
    async getBalance(a: Address): Promise<bigint> {
      return BigInt((await call<{ value: number }>("getBalance", [a, { commitment }])).value);
    },
    async getLatestBlockhash(): Promise<Lifetime> {
      const r = await call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment }]);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: BigInt(r.value.lastValidBlockHeight) };
    },
    async getBlockHeight(): Promise<bigint> {
      return BigInt(await call<number>("getBlockHeight", [{ commitment }]));
    },
    async simulate(tx: Transaction, opts: { sigVerify?: boolean } = {}): Promise<SimResult> {
      const r = await call<{ value: { err: unknown; logs: string[] | null; returnData: { programId: string; data: [string, string] } | null; unitsConsumed?: number } }>(
        "simulateTransaction",
        [txBase64(tx), { encoding: "base64", commitment, sigVerify: opts.sigVerify ?? false, replaceRecentBlockhash: !(opts.sigVerify ?? false) }],
      );
      const v = r.value;
      return {
        err: v.err, logs: v.logs ?? [], unitsConsumed: v.unitsConsumed ?? null,
        returnData: v.returnData ? fromBase64(v.returnData.data[0]) : null, returnProgram: v.returnData ? address(v.returnData.programId) : null,
      };
    },
    async send(tx: Transaction): Promise<string> {
      return call<string>("sendTransaction", [txBase64(tx), { encoding: "base64", preflightCommitment: commitment, skipPreflight: false, maxRetries: 5 }]);
    },
    async getStatus(sig: string): Promise<TxStatus | null> {
      const r = await call<{ value: (TxStatus | null)[] }>("getSignatureStatuses", [[sig], { searchTransactionHistory: true }]);
      return r.value[0] ?? null;
    },
    async getTransaction(sig: string): Promise<FetchedTx | null> {
      type Raw = { slot: number; blockTime: number | null; meta: { err: unknown; logMessages: string[] | null; returnData?: { data: [string, string] } | null; fee: number; preBalances: number[]; postBalances: number[] } | null; transaction: { message: { accountKeys: string[] } } } | null;
      const r = await call<Raw>("getTransaction", [sig, { encoding: "json", commitment, maxSupportedTransactionVersion: 0 }]);
      if (!r || !r.meta) return null;
      return {
        slot: r.slot, blockTime: r.blockTime, err: r.meta.err, logs: r.meta.logMessages ?? [],
        returnData: r.meta.returnData ? fromBase64(r.meta.returnData.data[0]) : null, fee: BigInt(r.meta.fee),
        preBalances: r.meta.preBalances.map((x) => BigInt(x)), postBalances: r.meta.postBalances.map((x) => BigInt(x)),
        accountKeys: r.transaction.message.accountKeys.map((k) => address(k)),
      };
    },
  };
}
export type SolRpc = ReturnType<typeof solRpc>;

// ── Reads ──────────────────────────────────────────────────────────────────────────────────────

export async function readConfig(rpc: SolRpc, programId: Address): Promise<SolConfig | null> {
  const a = await rpc.getAccount(await configPda(programId));
  if (!a) return null;
  if (a.owner !== programId) throw new Error("The config account is not owned by the UniPad program.");
  return decodeConfig(a.data);
}

export async function readMarket(rpc: SolRpc, programId: Address, mint: Address): Promise<SolMarket | null> {
  const a = await rpc.getAccount(await marketPda(programId, mint));
  if (!a) return null;
  if (a.owner !== programId) throw new Error("That address is not a UniPad market on this network.");
  return decodeMarket(a.data);
}

export interface MarketView { market: SolMarket; mint: SolMint | null; addresses: MarketAddresses; allowlist: SolAllowlist | null }

/** Market, mint (metadata) and, while an allowlist window is open, the allowlist: one RPC call. */
export async function readMarketView(rpc: SolRpc, programId: Address, mint: Address): Promise<MarketView | null> {
  const addresses = await marketAddresses(programId, mint);
  const [m, mi, al] = await rpc.getAccounts([addresses.market, mint, addresses.allowlist]);
  if (!m) return null;
  if (m.owner !== programId) throw new Error("That address is not a UniPad market on this network.");
  const market = decodeMarket(m.data);
  if (market.mint !== mint) throw new Error("The market does not belong to this mint.");
  return {
    market, addresses,
    mint: mi && mi.owner === TOKEN_2022_PROGRAM ? decodeMint(mi.data) : null,
    allowlist: al && al.owner === programId ? decodeAllowlist(al.data) : null,
  };
}

export async function readTokenBalance(rpc: SolRpc, owner: Address, mint: Address): Promise<bigint> {
  const a = await rpc.getAccount(await ataFor(owner, mint));
  return a && a.owner === TOKEN_2022_PROGRAM ? decodeTokenAmount(a.data) : 0n;
}

// ── Quotes (simulateTransaction return data) ──────────────────────────────────────────────────

/** The chain's own quote for `amountIn` lamports by `buyer`, rules included (premium, allowlist,
 *  max buy). `payer` is any existing system account to pay for the simulation (the buyer, or the
 *  market's creator when no wallet is connected); nothing is signed or sent. */
export async function quoteBuyOnChain(rpc: SolRpc, programId: Address, mint: Address, amountIn: bigint, buyer: Address, payer: Address = buyer): Promise<BuyQuote> {
  const tx = compileTx(payer, [await quoteBuyIx(programId, mint, amountIn, buyer)], SIMULATION_LIFETIME);
  const sim = await rpc.simulate(tx);
  if (sim.err) throw new SolTxError(sim.err, sim.logs, programId);
  if (!sim.returnData || sim.returnProgram !== programId) throw new Error("The quote returned no data.");
  return decodeBuyQuote(sim.returnData);
}

export async function quoteSellOnChain(rpc: SolRpc, programId: Address, mint: Address, amount: bigint, payer: Address): Promise<SellQuote> {
  const tx = compileTx(payer, [await quoteSellIx(programId, mint, amount)], SIMULATION_LIFETIME);
  const sim = await rpc.simulate(tx);
  if (sim.err) throw new SolTxError(sim.err, sim.logs, programId);
  if (!sim.returnData || sim.returnProgram !== programId) throw new Error("The quote returned no data.");
  return decodeSellQuote(sim.returnData);
}

// ── Sending ────────────────────────────────────────────────────────────────────────────────────

export interface Executed { signature: string; slot: number; blockTime: number | null; logs: string[]; returnData: Uint8Array | null; events: SolEvent[]; fee: bigint }

/** Send a fully signed transaction and wait until it is confirmed (or its blockhash expires).
 *  Throws SolTxError on an on-chain failure. */
export async function sendAndConfirm(rpc: SolRpc, tx: Transaction, lifetime: Lifetime, programId: Address, opts: { pollMs?: number; onSent?: (sig: string) => void } = {}): Promise<Executed> {
  const sig = await rpc.send(tx).catch((e: unknown) => {
    // Preflight failures carry the simulation (err + logs) in error.data.
    if (e instanceof SolRpcError && e.data && typeof e.data === "object" && "err" in (e.data as object)) {
      const d = e.data as { err: unknown; logs?: string[] };
      throw new SolTxError(d.err, d.logs ?? [], programId);
    }
    throw e;
  });
  opts.onSent?.(sig);
  const poll = opts.pollMs ?? 500;
  for (;;) {
    // a failed READ (HTTP 429/403, a dropped connection) says nothing about the transaction: poll again
    const st = await rpc.getStatus(sig).catch(() => null);
    if (st && st.err) {
      const t = await rpc.getTransaction(sig).catch(() => null);
      throw new SolTxError(st.err, t?.logs ?? [], programId, sig);
    }
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) break;
    const height = await rpc.getBlockHeight().catch(() => null);
    if (height !== null && height > lifetime.lastValidBlockHeight) {
      // "expired" only on SUCCESSFUL reads that still do not know it (a rate-limited read proves nothing)
      let unknown = 0;
      for (let i = 0; i < 8 && unknown < 3; i++) {
        let again: TxStatus | null = null, read = true;
        try { again = await rpc.getStatus(sig); } catch { read = false; }
        if (again && !again.err && again.confirmationStatus) { unknown = -1; break; }
        if (again?.err) throw new SolTxError(again.err, [], programId, sig);
        if (read) unknown++;
        await new Promise((r) => setTimeout(r, 1_000));
      }
      if (unknown === -1) break;
      throw new Error(unknown >= 3 ? `The transaction expired before it landed (${sig}). Nothing was spent.` : `Sent, not confirmed yet (${sig}); check the link.`);
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  let t: FetchedTx | null = null;
  for (let i = 0; i < 20 && !t; i++) {
    t = await rpc.getTransaction(sig).catch(() => null);
    if (!t) await new Promise((r) => setTimeout(r, poll));
  }
  if (!t) throw new Error(`Confirmed, but the transaction could not be read back yet (${sig}).`);
  if (t.err) throw new SolTxError(t.err, t.logs, programId, sig);
  return { signature: sig, slot: t.slot, blockTime: t.blockTime, logs: t.logs, returnData: t.returnData, events: eventsFromLogs(t.logs, programId), fee: t.fee };
}

// ── Errors as plain sentences (src/error.rs) ───────────────────────────────────────────────────

export const ERROR_TEXT: Record<number, string> = {
  1: "This wallet is not allowed to do that.",
  2: "Launching is paused on this launchpad right now. Trading is not affected.",
  3: "The launch fee changed since you opened this page. Review the new fee and try again.",
  5: "The launchpad configuration refused that value.",
  6: "The ticker must be 1 to 10 letters or digits (A-Z, 0-9).",
  7: "Enter an amount above zero.",
  8: "That amount is too small: it would buy or return nothing.",
  9: "The price moved past your slippage limit before the trade landed. Nothing was traded; get a fresh quote and try again.",
  10: "The market does not hold enough SOL to pay for that sell.", // no longer raised: sells are capped at the reserve
  13: "The market's safety check refused this trade. Nothing was traded.",
  14: "This buy would cost more than the most you allowed (the market moved or graduated meanwhile). Get a fresh quote.",
  15: "The name must be 1 to 32 plain characters, with no leading, trailing or double spaces.",
  17: "The metadata link must start with https://, ipfs:// or ar://, be at most 200 characters, and contain no spaces or @ \\ \" ' < > ^ ` { | }.",
  19: "A launch rule is out of range: anti-snipe up to 99.9% over 1 second to 10 minutes; max buy 0.1% to 100% for up to a day; an allowlist window of up to a day with a staged, non-empty list.",
  20: "This market is allowlist-only for now, and this wallet is not on the list.",
  21: "That buy is larger than this market's max buy per transaction right now. Buy less.",
  22: "The starting virtual liquidity must be between 9 and 5,000 SOL.",
  30: "An account in the transaction is not the one the program expects (wrong market, mint or token account).",
  31: "That allowlist is already sealed by a launch and cannot change.",
  32: "The allowlist must be sorted, without duplicates, and hold at most 500 addresses.",
  33: "While the max-buy window is open, a buy must be the only buy of this market in its transaction (and not routed through another program).",
  34: "That account already exists: this mint was used before. Start the launch again with a new mint.",
  35: "The program did not understand the instruction (the app and the program versions differ).",
  36: "The allowlist window has not ended yet.",
  100: "Math error: division by zero.",
  101: "That amount is too large.",
  102: "The fee rate is invalid.",
  103: "The market has no reserves.",
  104: "That would take more tokens than the market holds.",
};

/** A failed transaction or simulation, with the failing program found from the logs. */
export class SolTxError extends Error {
  err: unknown;
  logs: string[];
  signature: string | null;
  code: number | null;
  program: string | null;
  constructor(err: unknown, logs: string[], programId: Address, signature: string | null = null) {
    const f = describeFailure(err, logs, programId);
    super(f.text);
    this.err = err;
    this.logs = logs;
    this.signature = signature;
    this.code = f.code;
    this.program = f.program;
  }
}

function describeFailure(err: unknown, logs: readonly string[], programId: Address): { text: string; code: number | null; program: string | null } {
  // The innermost failing program is the first "failed" line (CPI errors bubble up unchanged).
  const failed = logs.map((l) => /^Program (\w+) failed: (.*)$/.exec(l)).find(Boolean) ?? null;
  const program = failed ? failed[1] : null;
  const custom = (() => {
    if (err && typeof err === "object" && "InstructionError" in err) {
      const ie = (err as { InstructionError: [number, unknown] }).InstructionError[1];
      if (ie && typeof ie === "object" && "Custom" in ie) return Number((ie as { Custom: number }).Custom);
    }
    return null;
  })();
  const joined = logs.join("\n");
  if (/insufficient lamports/i.test(joined)) return { text: "Not enough SOL in this wallet for this amount plus fees and rent.", code: custom, program };
  if (program === TOKEN_2022_PROGRAM || program === ATA_PROGRAM) {
    if (/insufficient funds/i.test(joined)) return { text: "This wallet holds fewer tokens than that.", code: custom, program };
    if (/CPI Guard|cpi guard/i.test(joined)) return { text: "Your token account has CPI Guard on. Turn it off in your wallet to sell here.", code: custom, program };
    return { text: `The token program refused the transaction${custom !== null ? ` (error ${custom})` : ""}.`, code: custom, program };
  }
  if (custom !== null && (program === programId || program === null)) {
    return { text: ERROR_TEXT[custom] ?? `The launchpad refused the transaction (error ${custom}).`, code: custom, program };
  }
  if (typeof err === "string") {
    if (err === "AccountNotFound") return { text: "This wallet has no SOL on this network yet. Fund it first.", code: null, program };
    if (err === "InsufficientFundsForFee") return { text: "Not enough SOL to pay the network fee.", code: null, program };
    if (err === "BlockhashNotFound") return { text: "The transaction's blockhash expired. Try again.", code: null, program };
    return { text: `The network refused the transaction: ${err}.`, code: null, program };
  }
  if (err && typeof err === "object" && "InsufficientFundsForRent" in err) return { text: "Not enough SOL left to keep the accounts rent-exempt. Use a smaller amount.", code: null, program };
  return { text: `The transaction failed: ${JSON.stringify(err)}`, code: custom, program };
}

/** Any error from this module, the RPC or a wallet as one plain sentence. */
export function explainSolError(e: unknown): string {
  if (e instanceof SolTxError) return e.message;
  if (e instanceof SolMathError) return ERROR_TEXT[e.code] ?? e.message;
  const msg = e instanceof Error ? e.message : String(e);
  if (/user rejected|rejected the request|declined|cancel/i.test(msg)) return "You declined in your wallet. Nothing was sent.";
  if (/failed to fetch|network|ECONNREFUSED/i.test(msg)) return "Could not reach the Solana RPC. Check your connection and try again.";
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}

// ── Formatting ─────────────────────────────────────────────────────────────────────────────────

/** Integer base units as a decimal string, trimmed (no float rounding). */
export function formatUnits(v: bigint, decimals: number, maxFrac = decimals): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  let frac = (a % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  if (maxFrac === 0) frac = "";
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/** A typed decimal amount to base units; null when it does not parse or has too many decimals. */
export function parseUnits(text: string, decimals: number): bigint | null {
  const t = text.trim().replace(/,/g, "");
  const m = /^(\d*)(?:\.(\d*))?$/.exec(t);
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  const v = BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  return v > U64_MAX ? null : v;
}
