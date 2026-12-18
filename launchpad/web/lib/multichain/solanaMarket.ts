// The Solana copy's MARKET: contracts/solana/uni_oracle_market, one price everywhere (the oracle-market spec v1, the
// same rules as UniOracleHook / UniOraclePool on EVM). The keeper pushes the home pool's reserves (in copies and
// lamports); buys and sells fill at once against them plus every fill here the push does not include yet, from the
// keeper treasury's inventory. It settles in wrapped SOL (token accounts both ways), which is what lets an aggregator
// route through it. Pure: encoders, the account decoder and the SAME pricing and refusals as the program's src/math.rs
// + processor.rs (pinned by scripts/multichain-solana-market.test.mjs against fills the program made). IDL:
// contracts/solana/uni_oracle_market/IDL.md.
import { AccountRole, address, getProgramDerivedAddress, type Address, type Instruction } from "@solana/kit";
import type { HubNet } from "./core";
import { ATA_PROGRAM, SYSTEM, TOKEN_2022, keyBytes, keyFromBytes } from "./solana";

export const MARKET_PROGRAM: Record<HubNet, Address | null> = {
  testnet: address("8mW6cFtNau6azcYZ24RjoanTrBBHwUfsuNsQCWrvf248"), // devnet v3 (spec v1), 2026-10-30; v2 29n2Ngh4… closed
  mainnet: null, // not deployed: the owner sends it (MULTICHAIN_PLAN.md, "Solana market")
};
export const RING = 32;
const FILL_LEN = 33;
/** Market::HEADER (borsh) + the fill ring. */
export const MARKET_HEADER = 442;
export const MARKET_LEN = MARKET_HEADER + RING * FILL_LEN;
export const WSOL = address("So11111111111111111111111111111111111111112");
export const SPL_TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const BPS = 10_000n;

/** The spec's limits in this market's units (copies' base units, lamports); time in slots. */
export interface Limits {
  maxFillTokens: bigint; maxFillQuote: bigint; minFillQuote: bigint; windowTokensOut: bigint; windowQuoteOut: bigint; windowSlots: bigint; maxAgeSlots: bigint;
  maxImpactBps: number; minFeeBps: number;
}
/** side 1 = buy (copies out), 2 = sell; `quote` = the home-reserve move (in - fee on buys, gross on sells). */
export interface Fill { id: bigint; side: 1 | 2; tokens: bigint; quote: bigint; slot: bigint }
export interface MarketState {
  bump: number; mint: Address; decimals: number; vault: Address; quoteVault: Address; owner: Address; pendingOwner: Address;
  pusher: Address; keeper: Address; guardian: Address; treasury: Address; paused: boolean; limits: Limits;
  /** the last push: home reserves, the last local fill id inside them, the fee, its slot, pushes counted */
  tokenReserve: bigint; quoteReserve: bigint; mirrored: bigint; feeBps: number; pushedSlot: bigint; seq: bigint;
  /** the last fill id (0 = none) */
  fills: bigint; windowTokens: bigint; windowQuote: bigint; windowAt: bigint; ring: Fill[];
}

export const marketPda = async (program: Address, mint: Address) =>
  (await getProgramDerivedAddress({ programAddress: program, seeds: [new TextEncoder().encode("market"), keyBytes(mint)] }))[0];
export const ataOf = async (owner: Address, mint: Address) =>
  (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [keyBytes(owner), keyBytes(TOKEN_2022), keyBytes(mint)] }))[0];

// ───────────────────────────── decoding ─────────────────────────────

export function decodeMarket(data: Uint8Array): MarketState {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 0;
  const u8 = () => data[o++];
  const u16 = () => { const v = dv.getUint16(o, true); o += 2; return v; };
  const u64 = () => { const v = dv.getBigUint64(o, true); o += 8; return v; };
  const u128 = () => { const lo = u64(); return (u64() << 64n) | lo; };
  const key = () => { const v = keyFromBytes(data.subarray(o, o + 32)); o += 32; return v; };
  if (data.length < MARKET_LEN || u8() !== 1) throw new Error("not a v1 market");
  const bump = u8(), mint = key(), decimals = u8(), vault = key(), quoteVault = key(), owner = key(), pendingOwner = key();
  const pusher = key(), keeper = key(), guardian = key(), treasury = key();
  const paused = u8() === 1;
  const limits: Limits = {
    maxFillTokens: u64(), maxFillQuote: u64(), minFillQuote: u64(), windowTokensOut: u64(), windowQuoteOut: u64(), windowSlots: u64(), maxAgeSlots: u64(),
    maxImpactBps: u16(), minFeeBps: u16(),
  };
  const tokenReserve = u128(), quoteReserve = u128(), mirrored = u64(), feeBps = u16(), pushedSlot = u64(), seq = u64();
  const fills = u64(), windowTokens = u64(), windowQuote = u64(), windowAt = u64();
  if (o !== MARKET_HEADER) throw new Error("market layout mismatch");
  const ring: Fill[] = [];
  for (let i = 0; i < RING; i++) {
    const id = u64(), side = u8(), tokens = u64(), quote = u64(), slot = u64();
    if (id > 0n && (side === 1 || side === 2)) ring.push({ id, side, tokens, quote, slot });
  }
  return {
    bump, mint, decimals, vault, quoteVault, owner, pendingOwner, pusher, keeper, guardian, treasury, paused, limits,
    tokenReserve, quoteReserve, mirrored, feeBps, pushedSlot, seq, fills, windowTokens, windowQuote, windowAt,
    ring: ring.sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
}

/** The fills the keeper still has to mirror onto home, oldest first. */
export const unmirrored = (m: MarketState) => m.ring.filter((f) => f.id > m.mirrored);

// ───────────────────────────── pricing (src/math.rs, processor.rs price_fill) ─────────────────────────────

export type QuoteError = "paused" | "stale" | "mirror-lag" | "too-large" | "too-small" | "window" | "impact" | "inventory" | "empty" | "zero" | "slippage";
export type FillKind = "buyExactIn" | "buyExactOut" | "sellExactIn" | "sellExactOut";
/** One priced fill: amounts in base units / lamports. `out` = amountOut (kept for the exact-in callers). */
export interface Quote { amountIn: bigint; amountOut: bigint; out: bigint; fee: bigint; feeBps: number; error: QuoteError | null }

/** T and Q now: the pushed reserves with the not-yet-mirrored local fills applied. */
export function effectiveReserves(m: MarketState): { t: bigint; q: bigint } | null {
  let t = m.tokenReserve, q = m.quoteReserve;
  for (const f of unmirrored(m)) {
    if (f.side === 1) { t -= f.tokens; q += f.quote; } else { t += f.tokens; q -= f.quote; }
  }
  return t > 0n && q > 0n ? { t, q } : null;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The spec's four formulas. null = refused by the math (empty reserves / zero out). */
export function priceOn(t: bigint, q: bigint, kind: FillKind, amount: bigint, f: number) {
  const fb = BigInt(f);
  if (kind === "buyExactIn") {
    const fee = (amount * fb) / BPS, net = amount - fee, out = (t * net) / (q + net);
    return out > 0n ? { amountIn: amount, amountOut: out, fee, tokenSide: out, quoteDelta: net } : null;
  }
  if (kind === "buyExactOut") {
    if (amount === 0n || amount >= t) return null;
    const net = ceilDiv(q * amount, t - amount), amountIn = ceilDiv(net * BPS, BPS - fb);
    return { amountIn, amountOut: amount, fee: amountIn - net, tokenSide: amount, quoteDelta: net };
  }
  if (kind === "sellExactIn") {
    const gross = (q * amount) / (t + amount), fee = (gross * fb) / BPS, out = gross - fee;
    return out > 0n ? { amountIn: amount, amountOut: out, fee, tokenSide: amount, quoteDelta: gross } : null;
  }
  if (amount === 0n) return null;
  const gross = ceilDiv(amount * BPS, BPS - fb);
  if (gross >= q) return null;
  const amountIn = ceilDiv(t * gross, q - gross);
  return { amountIn, amountOut: amount, fee: gross - amount, tokenSide: amountIn, quoteDelta: gross };
}

/** The spec's leaky bucket: the level decays to zero over `window` slots, then the outflow is added. */
const bucketFits = (level: bigint, at: bigint, now: bigint, window: bigint, amount: bigint, cap: bigint) => {
  const elapsed = now > at ? now - at : 0n;
  const keep = window > elapsed ? window - elapsed : 0n;
  return (level * keep) / (window > 0n ? window : 1n) + amount <= cap;
};

/** A fill priced exactly as the program would at `slot`, with its refusals in the program's order. `inventory` = the
 *  copy vault's balance for buys, the wSOL vault's for sells. `limit` = min out (exact in) / max in (exact out). */
export function quoteFill(m: MarketState, kind: FillKind, amount: bigint, slot: bigint, inventory: bigint, limit?: bigint): Quote {
  const none = (error: QuoteError): Quote => ({ amountIn: 0n, amountOut: 0n, out: 0n, fee: 0n, feeBps: m.feeBps, error });
  if (m.paused) return none("paused");
  if (m.seq === 0n || slot > m.pushedSlot + m.limits.maxAgeSlots) return none("stale");
  if (m.fills - m.mirrored >= BigInt(RING)) return none("mirror-lag");
  if (amount === 0n) return none("zero");
  const r = effectiveReserves(m);
  if (!r) return none("empty");
  const x = priceOn(r.t, r.q, kind, amount, m.feeBps);
  if (!x) return none(kind === "buyExactIn" || kind === "sellExactIn" ? "zero" : "empty");
  const q: Quote = { amountIn: x.amountIn, amountOut: x.amountOut, out: x.amountOut, fee: x.fee, feeBps: m.feeBps, error: null };
  const err = (error: QuoteError) => ({ ...q, error });
  const exactIn = kind === "buyExactIn" || kind === "sellExactIn";
  if (limit != null && (exactIn ? x.amountOut < limit : x.amountIn > limit)) return err("slippage");
  const isBuy = kind.startsWith("buy");
  const l = m.limits;
  const quoteSide = isBuy ? x.amountIn : x.amountOut;
  if (x.tokenSide > l.maxFillTokens || quoteSide > l.maxFillQuote) return err("too-large");
  if (quoteSide < l.minFillQuote) return err("too-small");
  if (x.tokenSide * BPS > r.t * BigInt(l.maxImpactBps)) return err("impact");
  // Solana's band: after the fill the marginal price stays within max_impact of the PUSHED price
  const t2 = isBuy ? r.t - x.amountOut : r.t + x.amountIn, q2 = isBuy ? r.q + x.quoteDelta : r.q - x.quoteDelta;
  if (t2 <= 0n || q2 < 0n) return err("empty");
  const lhs = q2 * m.tokenReserve * BPS, base = m.quoteReserve * t2, mb = BigInt(Math.min(l.maxImpactBps, 10_000));
  if (lhs > base * (BPS + mb) || lhs < base * (BPS - mb)) return err("impact");
  if (inventory < x.amountOut) return err("inventory");
  if (!bucketFits(m.windowTokens, m.windowAt, slot, l.windowSlots, isBuy ? x.amountOut : 0n, l.windowTokensOut)) return err("window");
  if (!bucketFits(m.windowQuote, m.windowAt, slot, l.windowSlots, isBuy ? 0n : x.amountOut, l.windowQuoteOut)) return err("window");
  return q;
}

/** What a buy of `lamportsIn` (wSOL) gets right now. */
export const quoteBuy = (m: MarketState, lamportsIn: bigint, slot: bigint, vaultTokens: bigint) => quoteFill(m, "buyExactIn", lamportsIn, slot, vaultTokens);
/** `solInventory` = the quote (wSOL) vault's balance. */
export const quoteSell = (m: MarketState, tokensIn: bigint, slot: bigint, solInventory: bigint) => quoteFill(m, "sellExactIn", tokensIn, slot, solInventory);

/** The marginal price in lamports per whole copy (what a 0-size trade pays, before the fee). */
export function spotLamportsPerCopy(m: MarketState): number | null {
  const r = effectiveReserves(m);
  return r ? (Number(r.q) / Number(r.t)) * 10 ** m.decimals : null;
}

// ───────────────────────────── instructions (src/instruction.rs) ─────────────────────────────

const w = () => {
  const b: number[] = [];
  const o = {
    u8: (n: number) => { b.push(n & 0xff); return o; },
    u16: (n: number) => { b.push(n & 0xff, (n >> 8) & 0xff); return o; },
    u64: (v: bigint) => { for (let i = 0n; i < 8n; i++) b.push(Number((v >> (8n * i)) & 0xffn)); return o; },
    u128: (v: bigint) => o.u64(v & 0xffff_ffff_ffff_ffffn).u64(v >> 64n),
    key: (a: Address) => { b.push(...keyBytes(a)); return o; },
    done: () => Uint8Array.from(b),
  };
  return o;
};
const R = AccountRole;
const acc = (a: Address, role: AccountRole) => ({ address: a, role });
export interface Roles { pusher: Address; keeper: Address; guardian: Address; treasury: Address }
const limitsBytes = (x: ReturnType<typeof w>, l: Limits) =>
  x.u64(l.maxFillTokens).u64(l.maxFillQuote).u64(l.minFillQuote).u64(l.windowTokensOut).u64(l.windowQuoteOut).u64(l.windowSlots).u64(l.maxAgeSlots).u16(l.maxImpactBps).u16(l.minFeeBps);
const rolesBytes = (x: ReturnType<typeof w>, r: Roles) => x.key(r.pusher).key(r.keeper).key(r.guardian).key(r.treasury);

export interface MarketKeys { program: Address; market: Address; vault: Address; quoteVault: Address; mint: Address }
export const wsolAtaOf = async (owner: Address) =>
  (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [keyBytes(owner), keyBytes(SPL_TOKEN), keyBytes(WSOL)] }))[0];
export async function marketKeys(program: Address, mint: Address): Promise<MarketKeys> {
  const market = await marketPda(program, mint);
  return { program, market, vault: await ataOf(market, mint), quoteVault: await wsolAtaOf(market), mint };
}
/** The ten trade accounts: `signer` signs, `to` owns the copy / wSOL accounts (the signer, or the treasury on Withdraw). */
const tradeAccounts = async (k: MarketKeys, signer: Address, to = signer) => [
  acc(signer, R.READONLY_SIGNER), acc(k.market, R.WRITABLE), acc(k.vault, R.WRITABLE), acc(await ataOf(to, k.mint), R.WRITABLE), acc(k.mint, R.READONLY),
  acc(TOKEN_2022, R.READONLY), acc(k.quoteVault, R.WRITABLE), acc(await wsolAtaOf(to), R.WRITABLE), acc(WSOL, R.READONLY), acc(SPL_TOKEN, R.READONLY),
];
const fillIx = (tag: number) => async (k: MarketKeys, user: Address, amount: bigint, limit: bigint): Promise<Instruction> => ({
  programAddress: k.program, accounts: await tradeAccounts(k, user), data: w().u8(tag).u64(amount).u64(limit).done(),
});
const adminIx = (k: MarketKeys, who: Address, data: Uint8Array): Instruction => ({ programAddress: k.program, accounts: [acc(who, R.READONLY_SIGNER), acc(k.market, R.WRITABLE)], data });

export const marketIx = {
  init: (k: MarketKeys, authority: Address, programData: Address, owner: Address, roles: Roles, l: Limits): Instruction => ({
    programAddress: k.program,
    accounts: [
      acc(authority, R.WRITABLE_SIGNER), acc(programData, R.READONLY), acc(k.market, R.WRITABLE), acc(k.mint, R.READONLY), acc(k.vault, R.WRITABLE), acc(TOKEN_2022, R.READONLY),
      acc(ATA_PROGRAM, R.READONLY), acc(SYSTEM, R.READONLY), acc(WSOL, R.READONLY), acc(k.quoteVault, R.WRITABLE), acc(SPL_TOKEN, R.READONLY),
    ],
    data: limitsBytes(rolesBytes(w().u8(0).key(owner), roles), l).done(),
  }),
  push: (k: MarketKeys, pusher: Address, p: { tokenReserve: bigint; quoteReserve: bigint; mirrored: bigint; feeBps: number }): Instruction =>
    adminIx(k, pusher, w().u8(1).u128(p.tokenReserve).u128(p.quoteReserve).u64(p.mirrored).u16(p.feeBps).done()),
  /** (amount_in lamports, min_out copies) */
  buyExactIn: fillIx(2),
  /** (amount_out copies, max_in lamports) */
  buyExactOut: fillIx(3),
  /** (amount_in copies, min_out lamports) */
  sellExactIn: fillIx(4),
  /** (amount_out lamports, max_in copies) */
  sellExactOut: fillIx(5),
  buy: fillIx(2),
  sell: fillIx(4),
  deposit: async (k: MarketKeys, from: Address, tokens: bigint, lamports: bigint): Promise<Instruction> => ({
    programAddress: k.program, accounts: await tradeAccounts(k, from), data: w().u8(6).u64(tokens).u64(lamports).done(),
  }),
  /** keeper or owner signs; it always lands in the treasury's accounts */
  withdraw: async (k: MarketKeys, signer: Address, treasury: Address, tokens: bigint, lamports: bigint): Promise<Instruction> => ({
    programAddress: k.program, accounts: await tradeAccounts(k, signer, treasury), data: w().u8(7).u64(tokens).u64(lamports).done(),
  }),
  setPaused: (k: MarketKeys, who: Address, paused: boolean): Instruction => adminIx(k, who, w().u8(8).u8(paused ? 1 : 0).done()),
  setLimits: (k: MarketKeys, owner: Address, l: Limits): Instruction => adminIx(k, owner, limitsBytes(w().u8(9), l).done()),
  setRoles: (k: MarketKeys, owner: Address, r: Roles): Instruction => adminIx(k, owner, rolesBytes(w().u8(10), r).done()),
  transferOwnership: (k: MarketKeys, owner: Address, next: Address): Instruction => adminIx(k, owner, w().u8(11).key(next).done()),
  acceptOwnership: (k: MarketKeys, next: Address): Instruction => adminIx(k, next, w().u8(12).done()),
  quoteExactIn: (k: MarketKeys, isBuy: boolean, amountIn: bigint): Instruction => ({
    programAddress: k.program, accounts: [acc(k.market, R.READONLY), acc(k.vault, R.READONLY), acc(k.quoteVault, R.READONLY)], data: w().u8(13).u8(isBuy ? 1 : 0).u64(amountIn).done(),
  }),
};

/** Custom error codes of src/error.rs, as fixed sentences for the UI. */
export const MARKET_ERRORS: Record<number, string> = {
  7: "Trading on Solana is paused right now.",
  8: "The price is being refreshed; try again in a second.",
  9: "Solana's trades are catching up with the home market; try again in a few seconds.",
  10: "That trade is larger than this market takes at once. Trade less, or on the home chain.",
  11: "This market has reached its limit for the next few minutes. Trade less, or on the home chain.",
  12: "That trade would move the price too much here. Trade less, or on the home chain.",
  13: "The price moved before your trade landed. Nothing was traded; try again.",
  14: "The market does not hold enough for that trade right now. Trade less.",
  20: "That trade is below this market's minimum size.",
};
