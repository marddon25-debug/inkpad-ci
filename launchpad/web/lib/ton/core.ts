// UniPad TON pad (contracts/ton): network config, curve math that mirrors UniPadCurve exactly, and
// the message bodies the app asks TonConnect to sign. Client-safe (no server imports).
//
// TON is kept OUT of CHAINS for the same reason as Solana/Stellar: its own wallet (TonConnect),
// reads (toncenter) and surfaces (/ton, /ton/create, /token/<curve>?chain=<key>), offered only
// where `tonLive`.
import { Address, beginCell, Cell, toNano } from "@ton/core";

export { TON_CHAINS, TON_LIVE, tonChain, tonExplorer, tonLive, type TonConfig } from "./config";
import type { TonConfig } from "./config";

/** A user-friendly or raw TON address. */
export function isTonAddress(s: string): boolean {
  try { Address.parse(s); return true; } catch { return false; }
}

// ── Curve constants (contracts/ton/src/curve.tact) ───────────────────────────────────────────
export const TON_DECIMALS = 9;
export const TOKEN = 1_000_000_000n;
export const CURVE_SUPPLY = 790_000_000n * TOKEN;
export const POOL_SUPPLY = 200_000_000n * TOKEN;
export const VIRTUAL_TOKENS = (CURVE_SUPPLY * CURVE_SUPPLY) / (CURVE_SUPPLY - POOL_SUPPLY);
export const BUY_GAS = toNano("0.12");
export const SELL_FWD = toNano("0.1"); // forward_ton_amount a sell carries (curve needs >= 0.08)
export const SELL_VALUE = toNano("0.2"); // what the wallet sends to its jetton wallet for a sell
export const CREATE_GAS = toNano("0.6");
export const MIGRATION_GAS = toNano("1");
export const OP_SELL = 0x554e0022;

export interface TonCurveState {
  curve: string;
  index: number;
  creator: string;
  treasury: string;
  minter: string;
  locker: string;
  name: string;
  symbol: string;
  uri: string;
  ready: boolean;
  graduated: boolean;
  migrated: boolean;
  virtualTon: bigint;
  sold: bigint;
  tonReserve: bigint;
  tradeFeeBps: number;
  creatorShareBps: number;
  gradFeeBps: number;
  platformSupply: bigint;
  creatorFees: bigint;
  platformFees: bigint;
  createdAt: number;
  graduatedAt: number;
  lockSeconds: number;
}

const divc = (a: bigint, b: bigint) => (a + b - 1n) / b;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export interface TonBuyQuote { tokensOut: bigint; tonUsed: bigint; fee: bigint; refund: bigint }
export interface TonSellQuote { tonOut: bigint; fee: bigint; gross: bigint }
/** `kCut`: the platform share the curve counts as sold from launch (curve v2: 0.5% delivered at
 *  launch, x·y = V·(T0 − cut)); 0 for v1 curves (share held until graduation, x·y = V·T0). */
type CurvePos = Pick<TonCurveState, "virtualTon" | "sold" | "tonReserve" | "tradeFeeBps"> & { kCut?: bigint };

/** UniPadCurve.quoteBuyFor, to the nanoTON. */
export function quoteBuy(s: CurvePos, tonIn: bigint): TonBuyQuote {
  const bps = BigInt(s.tradeFeeBps);
  const cut = s.kCut ?? 0n;
  const fee = (tonIn * bps) / 10000n;
  const net = tonIn - fee;
  const k = s.virtualTon * (VIRTUAL_TOKENS - cut);
  const x = s.virtualTon + s.tonReserve;
  const y = VIRTUAL_TOKENS - s.sold;
  let out = y - divc(k, x + net);
  const left = CURVE_SUPPLY + cut - s.sold;
  if (out > left) {
    out = left;
    const used = divc(k, y - out) - x;
    const usedFee = divc(used * bps, 10000n - bps);
    return { tokensOut: out, tonUsed: used, fee: usedFee, refund: tonIn - used - usedFee };
  }
  return { tokensOut: max(0n, out), tonUsed: net, fee, refund: 0n };
}

/** UniPadCurve.quoteSellFor, to the nanoTON. */
export function quoteSell(s: CurvePos, amount: bigint): TonSellQuote {
  const k = s.virtualTon * (VIRTUAL_TOKENS - (s.kCut ?? 0n));
  const x = s.virtualTon + s.tonReserve;
  const y = VIRTUAL_TOKENS - s.sold;
  const gross = min(max(x - divc(k, y + amount), 0n), s.tonReserve);
  const fee = divc(gross * BigInt(s.tradeFeeBps), 10000n);
  return { tonOut: gross - fee, fee, gross };
}

/** The k-cut a curve uses, from its network's curve version. */
export const kCutFor = (curveVersion: 1 | 2, platformSupply: bigint) => (curveVersion === 2 ? platformSupply : 0n);

/** Spot price in TON per whole token. */
export function spotPrice(s: Pick<TonCurveState, "virtualTon" | "sold" | "tonReserve">): number {
  return Number(s.virtualTon + s.tonReserve) / Number(VIRTUAL_TOKENS - s.sold); // x / y, any k
}

/** Fully diluted market cap in TON (1B supply at the default 1% platform cut). */
export function marketCapTon(s: Pick<TonCurveState, "virtualTon" | "sold" | "tonReserve" | "platformSupply">): number {
  const supply = Number(CURVE_SUPPLY + POOL_SUPPLY + s.platformSupply) / 1e9;
  return spotPrice(s) * supply;
}

/** Share of the curve sold, 0..1 (graduation at 1). */
export const curveProgress = (s: Pick<TonCurveState, "sold">, kCut = 0n) => Number(((s.sold - kCut) * 10000n) / CURVE_SUPPLY) / 10000;

/** TON the whole curve raises before graduation: 2.95 x virtual TON. */
export const graduationRaise = (virtualTon: bigint) => (virtualTon * (CURVE_SUPPLY - POOL_SUPPLY)) / POOL_SUPPLY;

// ── Message bodies (layouts from contracts/ton/build/*.ts) ───────────────────────────────────
export function createLaunchBody(p: { name: string; symbol: string; uri: string; virtualTon: bigint; openBuyTon: bigint; referrer?: string | null }): Cell {
  return beginCell()
    .storeUint(0x554e0001, 32).storeUint(0, 64)
    .storeStringRefTail(p.name).storeStringRefTail(p.symbol).storeStringRefTail(p.uri)
    .storeCoins(p.virtualTon).storeCoins(p.openBuyTon)
    .storeAddress(p.referrer ? Address.parse(p.referrer) : null)
    .endCell();
}

export function buyBody(p: { tonIn: bigint; minTokensOut: bigint; deadline: number; referrer?: string | null }): Cell {
  return beginCell()
    .storeUint(0x554e0021, 32).storeUint(0, 64)
    .storeCoins(p.tonIn).storeCoins(p.minTokensOut).storeUint(p.deadline, 32)
    .storeAddress(p.referrer ? Address.parse(p.referrer) : null)
    .endCell();
}

export function claimFeesBody(): Cell {
  return beginCell().storeUint(0x554e0023, 32).storeUint(0, 64).endCell();
}

/** The jetton transfer (sent to the seller's own jetton wallet) that sells into the curve. */
export function sellTransferBody(p: { amount: bigint; curve: string; owner: string; minTonOut: bigint; deadline: number; referrer?: string | null }): Cell {
  const payload = beginCell().storeUint(OP_SELL, 32).storeCoins(p.minTonOut).storeUint(p.deadline, 32)
    .storeAddress(p.referrer ? Address.parse(p.referrer) : null).endCell();
  return beginCell()
    .storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(p.amount)
    .storeAddress(Address.parse(p.curve)).storeAddress(Address.parse(p.owner))
    .storeUint(0, 1).storeCoins(SELL_FWD)
    .storeUint(1, 1).storeRef(payload)
    .endCell();
}

/** TradeEvent (external out message of a curve), or null for any other body. */
export interface TonTrade { trader: string; isBuy: boolean; tonAmount: bigint; tokenAmount: bigint; fee: bigint; tonReserve: bigint; sold: bigint }
export function parseTradeEvent(body: Cell): TonTrade | null {
  try {
    const s = body.beginParse();
    if (s.remainingBits < 32 || s.loadUint(32) !== 0x554e0f02) return null;
    return {
      trader: s.loadAddress().toString(),
      isBuy: s.loadBit(),
      tonAmount: s.loadCoins(),
      tokenAmount: s.loadCoins(),
      fee: s.loadCoins(),
      tonReserve: s.loadCoins(),
      sold: s.loadCoins(),
    };
  } catch {
    return null;
  }
}

// ── Owner messages (factory) ─────────────────────────────────────────────────────────────────
export interface TonFees { tradeFeeBps: number; creatorShareBps: number; gradFeeBps: number; platformSupplyBps: number; createFee: bigint }
export interface TonBounds { defaultVirtualTon: bigint; minVirtualTon: bigint; maxVirtualTon: bigint; lockSeconds: number }

export function setFeesBody(f: TonFees): Cell {
  return beginCell().storeUint(0x554e0010, 32).storeUint(0, 64)
    .storeUint(f.tradeFeeBps, 16).storeUint(f.creatorShareBps, 16).storeUint(f.gradFeeBps, 16).storeUint(f.platformSupplyBps, 16)
    .storeCoins(f.createFee).endCell();
}
export function setBoundsBody(b: TonBounds): Cell {
  return beginCell().storeUint(0x554e0011, 32).storeUint(0, 64)
    .storeCoins(b.defaultVirtualTon).storeCoins(b.minVirtualTon).storeCoins(b.maxVirtualTon).storeUint(b.lockSeconds, 32).endCell();
}
export function setTreasuryBody(treasury: string): Cell {
  return beginCell().storeUint(0x554e0013, 32).storeUint(0, 64).storeAddress(Address.parse(treasury)).endCell();
}
export function setPausedBody(paused: boolean): Cell {
  return beginCell().storeUint(0x554e0014, 32).storeUint(0, 64).storeBit(paused).endCell();
}
