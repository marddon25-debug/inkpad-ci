import "server-only";
import { hiddenLaunches, stageBuyRefusal, syncCurveStages } from "./launchStage";
import { onlyListed } from "../../starknet/launchStage";
import { checkVanitySalt } from "@/lib/starknet/vanity/salt";
import { LruMap } from "@/lib/lruMap";
import crypto from "node:crypto";
import { hash } from "starknet";
import {
  CURVE, MAX_ALLOWLIST, MAX_BUNDLE_WALLETS, MAX_INITIAL_VIRTUAL_QUOTE, MAX_LAUNCH_FEE_BPS, MAX_OPENING_PCT, MAX_WINDOW_SECS, MIN_MAX_BUY_BPS,
  TOTAL_SUPPLY, adminSetCommunityCall, adminSetCreatorCall, adminSetLockBeneficiaryCall, approveCall, buyExactInBreakdown, buyExactInCall, capsFor, claimCall,
  collectLpFeesCall, initialCurve, afterBuy, sellCall, tokenCtorCalldata, type CurveState,
  CURVE_BUNDLE_PER_TX, bundleCall, premiumBps, progress as progressOf,
} from "../../starknet/curvePad";
import { CURVE_V2, CURVE_V3, MAX_PLATFORM_SUPPLY_BPS, setPlatformSupplyBpsCall, supplySplit } from "../../starknet/curvePad";
import { CURVE_V4, createCall } from "../../starknet/curvePad";
import { checkPremiumFree, decodePremiumExemptSet } from "../../starknet/curveV4";
import {
  checkMaxWalletBody, curveMcapRaw, decodeStatus, decodeTiers, effectiveCap, rowsFromWire, statusFromWire,
  buyRoom, maxWalletRevertText, openingBuysProblem, pctOfBps, roomUnder, rowsToWire, statusToWire, strkForRoom, tokens6,
  type MaxWalletWire, type TierRow,
} from "../../starknet/maxWallet";
import { EKUBO, STRK } from "../../starknet/constants";
import type { PoolKey } from "../../starknet/ekubo";
import { decodeString, fromU256, hexFelt, sameAddress, snAddress, type SnCall } from "../../starknet/encode";
import { protectedLookalike } from "../../starknet/tokenSearch";
import { STARKPAD_LOCKERS, V2, V5 } from "../../starknet/v2";
import { kvLoad, kvSave } from "../kv";
import { bundleAppFee, bundleAppFeeFor, isPlatformOwner } from "./fees";
import { quoteUsd } from "./prices";
import { selector, snCall, snNonce, snRpc, StarknetRpcError } from "./rpc";
import { simulateCalls, tokenDeltas } from "./sim";
import { communityLeaf, merkle } from "../../starknet/curveMerkle";
export { communityLeaf, merkle };

/**
 * STARKPad bonding-curve launches (cairo/starkpad_curve): planning (launch, trade, claim, owner
 * tools), reads (curve, receivers, epochs) and the pad's events (launches, trades). Every plan is
 * dry-run on current chain state before the wallet opens; nothing is signed or sent here.
 */
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const PAD = CURVE.pad;
/** Curve pad v2 (on-chain platform fee per launch, before and after graduation), once deployed. */
const PAD_V2 = CURVE_V2?.pad ?? "";
/** Curve pad v3 (v2 + the platform's share of supply paid in the launch tx), once curvePad.json has `v3`. */
const PAD_V3 = CURVE_V3?.pad ?? "";
/** Curve pad v4 (v3 + the premium-free list, premium window <= 300 s), once curvePad.json has `v4`. */
const PAD_V4 = CURVE_V4?.pad ?? "";
/** Event scans start at the deploy block (written by deploy-curve.mjs), or a block before the pad
 *  could exist (it was built on 2026-10-15). */
const FIRST_BLOCK = Math.max(CURVE.deployBlock || 0, 16_430_000);
const DEAD = "0x000000000000000000000000000000000000000000000000000000000000dead";

// ── live? ────────────────────────────────────────────────────────────────────────────────────
let liveMemo: { at: number; live: boolean } | null = null;
/** The pad deployed at its predicted address with its class (self-activating, like locker v5). */
export async function curveLive(): Promise<boolean> {
  if (liveMemo && Date.now() - liveMemo.at < (liveMemo.live ? 600_000 : 30_000)) return liveMemo.live;
  let live = false;
  try {
    live = BigInt(await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: hexFelt(BigInt(PAD)) })) === BigInt(CURVE.padClass);
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) {
      if (liveMemo) return liveMemo.live;
      throw Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503, expose: true });
    }
  }
  liveMemo = { at: Date.now(), live };
  return live;
}
async function needLive() {
  if (!(await curveLive()) && !(await curveV2Live()) && !(await curveV3Live()) && !(await curveV4Live())) throw bad("bonding-curve launches aren't live on Starknet yet", 503);
}

let liveV2Memo: { at: number; live: boolean } | null = null;
/** Curve pad v2 deployed at curvePad.json's `v2.pad` with its class (self-activating). */
export async function curveV2Live(): Promise<boolean> {
  if (!PAD_V2 || !CURVE_V2) return false;
  if (liveV2Memo && Date.now() - liveV2Memo.at < (liveV2Memo.live ? 600_000 : 30_000)) return liveV2Memo.live;
  let live = false;
  try {
    live = BigInt(await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: hexFelt(BigInt(PAD_V2)) })) === BigInt(CURVE_V2.padClass);
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) return liveV2Memo?.live ?? false;
  }
  liveV2Memo = { at: Date.now(), live };
  return live;
}

let liveV3Memo: { at: number; live: boolean } | null = null;
/** Curve pad v3 deployed at curvePad.json's `v3.pad` with its class (self-activating, like v2). */
export async function curveV3Live(): Promise<boolean> {
  if (!PAD_V3 || !CURVE_V3) return false;
  if (liveV3Memo && Date.now() - liveV3Memo.at < (liveV3Memo.live ? 600_000 : 30_000)) return liveV3Memo.live;
  let live = false;
  try {
    live = BigInt(await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: hexFelt(BigInt(PAD_V3)) })) === BigInt(CURVE_V3.padClass);
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) return liveV3Memo?.live ?? false;
  }
  liveV3Memo = { at: Date.now(), live };
  return live;
}

let liveV4Memo: { at: number; live: boolean } | null = null;
/** Curve pad v4 deployed at curvePad.json's `v4.pad` with its class (self-activating, like v2 / v3). No `v4` key: false,
 *  with no read at all. */
export async function curveV4Live(): Promise<boolean> {
  if (!PAD_V4 || !CURVE_V4) return false;
  if (liveV4Memo && Date.now() - liveV4Memo.at < (liveV4Memo.live ? 600_000 : 30_000)) return liveV4Memo.live;
  let live = false;
  try {
    live = BigInt(await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: hexFelt(BigInt(PAD_V4)) })) === BigInt(CURVE_V4.padClass);
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) return liveV4Memo?.live ?? false;
  }
  liveV4Memo = { at: Date.now(), live };
  return live;
}

const padMemo = new Map<string, { at: number; pad: string }>();
/** The pad a token was launched on: v4, v3 or v2 when that pad knows it, else v1 (a v2/v3/v4 answer is
 *  kept for good: a token never moves pads). */
export async function padFor(tokenIn: string): Promise<string> {
  const token = snAddress(tokenIn);
  const hit = padMemo.get(token);
  if (hit && (isFeePad(hit.pad) || Date.now() - hit.at < 60_000)) return hit.pad;
  let pad = PAD;
  for (const [p, live] of [[PAD_V4, curveV4Live], [PAD_V3, curveV3Live], [PAD_V2, curveV2Live]] as const) {
    if (!p || !(await live().catch(() => false))) continue;
    const f = await snCall(p, "get_launch", [token]).catch(() => null);
    if (f && BigInt(f[0] ?? "0x0") !== 0n) { pad = p; break; }
  }
  padMemo.set(token, { at: Date.now(), pad });
  return pad;
}
export const isCurveV2Pad = (pad: string) => !!PAD_V2 && sameAddress(pad, PAD_V2);
export const isCurveV3Pad = (pad: string) => !!PAD_V3 && sameAddress(pad, PAD_V3);
export const isCurveV4Pad = (pad: string) => !!PAD_V4 && sameAddress(pad, PAD_V4);
/** v2, v3 or v4: the pads with the on-chain platform fee per launch (fee_terms, lp_position, no Positions NFT). */
export const isFeePad = (pad: string) => isCurveV2Pad(pad) || isCurveV3Pad(pad) || isCurveV4Pad(pad);
/** v3 or v4: the pads that pay the platform a share of each launch's supply at create (platform_supply*). */
export const isSupplyPad = (pad: string) => isCurveV3Pad(pad) || isCurveV4Pad(pad);
/** Every curve pad address the app knows (v1, then v2 / v3 / v4 when configured). */
export const curvePads = (): string[] => [PAD, PAD_V2, PAD_V3, PAD_V4].filter(Boolean);

/** STARKPad's platform fee on every trade of a curve-pad-v2/v3 token, on chain (bps: in the pad on
 *  the curve, inside the pool fee after graduation), or null for any other token. */
export async function curveV2FeeBps(token: string): Promise<number | null> {
  if (!PAD_V2 && !PAD_V3 && !PAD_V4) return null;
  const pad = await padFor(token);
  if (!isFeePad(pad)) return null;
  const t = await snCall(pad, "fee_terms", [snAddress(token)]);
  return Number(BigInt(t[1]));
}

/** A v3 launch's platform share of supply, from its on-chain stamp (`platform_supply` = the wallet it
 *  went to + the cut, at create; immutable, kept for good). v1 / v2 launches: 0, no cut. */
const supplyMemo = new Map<string, { bps: number; to: string; amount: bigint }>();
export async function launchSupply(tokenIn: string, pad?: string): Promise<{ bps: number; to: string; amount: bigint }> {
  const token = snAddress(tokenIn);
  const p = pad ?? (await padFor(token));
  if (!isSupplyPad(p)) return { bps: 0, to: "", amount: 0n };
  const hit = supplyMemo.get(token);
  if (hit) return hit;
  const f = await snCall(p, "platform_supply", [token]);
  const amount = fromU256(f[1], f[2]);
  const bps = supplyBpsOf(amount);
  const v = { bps, to: snAddress(f[0]), amount };
  if (supplyMemo.size > 5_000) supplyMemo.clear();
  supplyMemo.set(token, v);
  return v;
}
/** The supply share (bps) a cut amount stands for: supply_split's cut is exact, so this inverts it
 *  exactly (and refuses anything else). */
export function supplyBpsOf(cut: bigint): number {
  const bps = Number((cut * 10_000n) / TOTAL_SUPPLY);
  if (bps < 0 || bps > MAX_PLATFORM_SUPPLY_BPS || supplySplit(bps).cut !== cut) throw bad("unexpected platform supply on chain", 502);
  return bps;
}
/** The rate a v3 / v4 launch created NOW is stamped with (platform_supply_terms), or 0 off those pads. */
export async function currentSupplyBps(pad: string): Promise<number> {
  if (!isSupplyPad(pad)) return 0;
  const t = await snCall(pad, "platform_supply_terms");
  const bps = Number(BigInt(t[0]));
  if (!(bps >= 0 && bps <= MAX_PLATFORM_SUPPLY_BPS) || supplySplit(bps).cut !== fromU256(t[1], t[2])) throw bad("unexpected platform supply terms on chain", 502);
  return bps;
}

/** v2/v3 LP fees (`_settle_lp`): the platform takes exactly its protocol fee's share of the pool fee,
 *  floor(fees * floor(bps * 2^128 / 10_000) / pool_fee); the rest is the creator side's. */
const Q128 = 1n << 128n;
export function feePadLpSplit(fees: bigint, protocolBps: number, poolFeeX128: bigint): { platform: bigint; creator: bigint } {
  const platform = poolFeeX128 > 0n ? (fees * ((BigInt(protocolBps) * Q128) / 10_000n)) / poolFeeX128 : 0n;
  return { platform, creator: fees - platform };
}
/** A graduated v2/v3 launch's uncollected LP fees (lp_position: straight from Ekubo Core, no Positions
 *  NFT and none of its 20%), split as collect_lp_fees will pay them. null: not a fee pad / not graduated. */
export async function feePadLpFees(tokenIn: string, pad: string, protocolBps: number) {
  if (!isFeePad(pad)) return null;
  const token = snAddress(tokenIn);
  const [pos, key] = await Promise.all([snCall(pad, "lp_position", [token]), snCall(pad, "pool_key", [token])]);
  const tokenIs0 = sameAddress(key[0], token);
  const f0 = BigInt(pos[1]), f1 = BigInt(pos[2]);
  const tokenFees = tokenIs0 ? f0 : f1, quoteFees = tokenIs0 ? f1 : f0;
  const poolFee = BigInt(key[2]);
  const t = feePadLpSplit(tokenFees, protocolBps, poolFee), q = feePadLpSplit(quoteFees, protocolBps, poolFee);
  return { liquidity: BigInt(pos[0]), tokenFees, quoteFees, platformToken: t.platform, platformQuote: q.platform, creatorToken: t.creator, creatorQuote: q.creator };
}

/** Graduated curve-pad-v2/v3 launches with uncollected LP fees, for the keeper: `pendingUsd` values the
 *  quote side only (the token side is paid out with it), `collect` is the permissionless
 *  collect_lp_fees(token) (it can only pay the launch's own receivers). v1 launches are left to the
 *  owner's fees page (their Positions NFT stays the pad's either way). */
let curveWaitingMemo: { at: number; p: Promise<{ token: string; pad: string; pendingUsd: number; collect: SnCall[] }[]> } | null = null;
export function curveFeesWaiting(limit = 200) {
  if (curveWaitingMemo && Date.now() - curveWaitingMemo.at < 60_000) return curveWaitingMemo.p;
  const p = (async () => {
    if (!PAD_V2 && !PAD_V3 && !PAD_V4) return [];
    const idx = (await curveIndex()).filter((e) => !!e.pad && isFeePad(e.pad)).slice(0, limit);
    const px = await quoteUsd(STRK.address, 18).catch(() => 0);
    const out: { token: string; pad: string; pendingUsd: number; collect: SnCall[] }[] = [];
    for (const e of idx) {
      const r = await readCurve(e.token).catch(() => null);
      if (!r?.curve.migrated) continue;
      const f = await feePadLpFees(e.token, r.pad, r.launch.protocolFeeBps).catch(() => null);
      if (!f || f.tokenFees + f.quoteFees === 0n) continue;
      out.push({ token: e.token, pad: r.pad, pendingUsd: (Number(f.quoteFees) / 1e18) * px, collect: [collectLpFeesCall(r.pad, e.token)] });
    }
    return out.sort((a, b) => b.pendingUsd - a.pendingUsd);
  })();
  curveWaitingMemo = { at: Date.now(), p };
  p.catch(() => { if (curveWaitingMemo?.p === p) curveWaitingMemo = null; });
  return p;
}

// ── decoding ─────────────────────────────────────────────────────────────────────────────────
class Felts {
  i = 0;
  f: string[];
  constructor(f: string[]) { this.f = f; }
  felt = () => BigInt(this.f[this.i++] ?? "0x0");
  num = () => Number(this.felt());
  bool = () => this.felt() !== 0n;
  addr = () => "0x" + this.felt().toString(16).padStart(64, "0");
  u256 = () => { const lo = this.f[this.i++] ?? "0x0"; const hi = this.f[this.i++] ?? "0x0"; return fromU256(lo, hi); };
  bytes = () => { const n = Number(BigInt(this.f[this.i] ?? "0x0")); const s = this.f.slice(this.i, this.i + n + 3); this.i += n + 3; return decodeString(s); };
}

export interface CurveLaunch {
  token: string; creator: string; quote: string; createdAt: number;
  protocolFeeBps: number; creatorFeeBps: number; lpCreatorShareBps: number; initialVirtualQuote: string;
  launchFeeBps: number; launchFeeWindow: number; maxBuyTokens: string; maxBuyWindow: number; allowlistWindow: number; allowlistCount: number;
  lpPositionId: number; launcher: string;
}
export interface CurveView {
  virtualTokenReserves: string; virtualQuoteReserves: string; realTokenReserves: string; realQuoteReserves: string; complete: boolean; migrated: boolean;
}
export interface Receivers { creator: string; creatorCommunity: boolean; lockBeneficiary: string; lockPinned: boolean; lpCommunity: boolean; epoch: number }
export interface EpochInfo { epoch: number; root: string; totalWeight: string; accrued: string; claimed: string; snapshotRef: string; startedAt: number }

const parseLaunch = (token: string, f: string[]): CurveLaunch | null => {
  const r = new Felts(f);
  if (!r.bool()) return null;
  return {
    token: snAddress(token), creator: r.addr(), quote: r.addr(), createdAt: r.num(), protocolFeeBps: r.num(), creatorFeeBps: r.num(), lpCreatorShareBps: r.num(),
    initialVirtualQuote: String(r.u256()), launchFeeBps: r.num(), launchFeeWindow: r.num(), maxBuyTokens: String(r.u256()), maxBuyWindow: r.num(),
    allowlistWindow: r.num(), allowlistCount: r.num(), lpPositionId: r.num(), launcher: r.addr(),
  };
};
const parseCurve = (f: string[]): CurveView => {
  const r = new Felts(f);
  const v = { virtualTokenReserves: String(r.u256()), virtualQuoteReserves: String(r.u256()), realTokenReserves: String(r.u256()), realQuoteReserves: String(r.u256()) };
  r.u256();
  return { ...v, complete: r.bool(), migrated: r.bool() };
};
const parseReceivers = (f: string[]): Receivers => {
  const r = new Felts(f);
  return { creator: r.addr(), creatorCommunity: r.bool(), lockBeneficiary: r.addr(), lockPinned: r.bool(), lpCommunity: r.bool(), epoch: r.num() };
};
const parseEpoch = (epoch: number, f: string[]): EpochInfo => {
  const r = new Felts(f);
  return { epoch, root: hexFelt(r.felt()), totalWeight: String(r.felt()), accrued: String(r.u256()), claimed: String(r.u256()), snapshotRef: String(r.felt()), startedAt: r.num() };
};
export const curveState = (c: CurveView): CurveState => ({
  virtualTokenReserves: BigInt(c.virtualTokenReserves), virtualQuoteReserves: BigInt(c.virtualQuoteReserves), realTokenReserves: BigInt(c.realTokenReserves),
  realQuoteReserves: BigInt(c.realQuoteReserves), tokenTotalSupply: TOTAL_SUPPLY, complete: c.complete, migrated: c.migrated,
});

/** A token's launch, curve and receivers, or null when the pad never launched it. */
export async function readCurve(tokenIn: string): Promise<{ launch: CurveLaunch; curve: CurveView; receivers: Receivers; pad: string } | null> {
  const token = snAddress(tokenIn);
  if (!token) return null;
  const pad = await padFor(token);
  if (!(isFeePad(pad) || (await curveLive()))) return null;
  const launch = parseLaunch(token, await snCall(pad, "get_launch", [token]));
  if (!launch) return null;
  const [curve, receivers] = await Promise.all([snCall(pad, "get_curve", [token]).then(parseCurve), snCall(pad, "receivers", [token]).then(parseReceivers)]);
  return { launch, curve, receivers, pad };
}
export const isCurveToken = async (token: string) => !!(await readCurve(token).catch(() => null));

const notCurve = new LruMap<string, number>(5000); // bounded, LRU (2026-12-07 perf audit)
/** The graduated pool's key (extension = the pad), for swaps after graduation. */
export async function curvePoolFor(a: string, b: string): Promise<PoolKey | null> {
  if (!PAD || !((await curveLive().catch(() => false)) || (await curveV2Live().catch(() => false)) || (await curveV3Live().catch(() => false)) || (await curveV4Live().catch(() => false)))) return null;
  for (const [tok, other] of [[a, b], [b, a]]) {
    if (!sameAddress(other, CURVE.quote)) continue;
    // not ours (most swaps): remembered 10 min, so the swap planner pays one read per token
    const k0 = snAddress(tok);
    const nm = notCurve.get(k0);
    if (nm && Date.now() - nm < 600_000) continue;
    const r = await readCurve(tok).catch(() => null);
    if (r === null) notCurve.set(k0, Date.now());
    if (!r?.curve.migrated) continue;
    const k = new Felts(await snCall(r.pad, "pool_key", [tok]));
    return { token0: k.addr(), token1: k.addr(), fee: k.felt(), tickSpacing: k.num(), extension: k.addr() };
  }
  return null;
}

/** A curve launch's graduated Ekubo pool (extension = its pad), or null while it is still on the curve: get_curve, then
 *  pool_key once migrated (a graduated pool never changes: the caller keeps it). For the public token list's background
 *  refresh (lib/server/starknet/tokenList.ts), never a visitor's request. */
export async function graduatedPoolKey(tokenIn: string, padIn: string): Promise<PoolKey | null> {
  const token = snAddress(tokenIn), pad = snAddress(padIn);
  if (!token || !pad) return null;
  if (!parseCurve(await snCall(pad, "get_curve", [token])).migrated) return null;
  const k = new Felts(await snCall(pad, "pool_key", [token]));
  return { token0: k.addr(), token1: k.addr(), fee: k.felt(), tickSpacing: k.num(), extension: k.addr() };
}

// ── events ───────────────────────────────────────────────────────────────────────────────────
interface RawEvent { keys: string[]; data: string[]; block_number?: number; transaction_hash?: string }
async function padEvents(keys: string[][], fromBlock = FIRST_BLOCK, max = 5_000, pad: string = PAD, toBlock?: number): Promise<RawEvent[]> {
  const out: RawEvent[] = [];
  let continuation: string | undefined;
  do {
    const page = await snRpc<{ events: RawEvent[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { address: hexFelt(BigInt(pad)), keys, from_block: { block_number: Math.max(0, fromBlock) }, to_block: toBlock === undefined ? "latest" : { block_number: toBlock }, chunk_size: 1000, ...(continuation ? { continuation_token: continuation } : {}) },
    });
    out.push(...page.events);
    continuation = page.continuation_token;
  } while (continuation && out.length < max);
  return out;
}
const SEL = { created: selector("Created"), trade: selector("Trade"), migrated: selector("Migrated"), exempt: selector("PremiumExemptSet") };

/** `premiumExempt`: a v4 launch's premium-free list size (its PremiumExemptSet event; 0 = none set). Absent off v4.
 *  `quote` / `txHash`: the Created event's quote asset and launch transaction (the public token list, tokenList.ts). */
export interface CurveIndexEntry { token: string; creator: string; name: string; symbol: string; virtualQuote: string; createdAt: number; block: number; antiSnipe: boolean; allowlist: boolean; pad?: string; premiumExempt?: number; quote?: string; txHash?: string }
let indexMemo: { at: number; v: CurveIndexEntry[] } | null = null;
let indexJob: Promise<CurveIndexEntry[]> | null = null;

// ── the pads' Created events, scanned incrementally (audit M3) ─────────────────────────────────────
// A full scan from the deploy block was ~268 sequential getEvents pages (the node pages empty block ranges) for 0
// launches, on every 15 s memo miss and after every public ?tx= read. Now each pad keeps the Created events seen so
// far and the last block scanned (in memory, and in the store so a restart resumes): a read scans only new blocks.
interface PadScan { block: number; events: RawEvent[] }
const padScans = new Map<string, PadScan>();
const padScanKey = (pad: string) => `starknet:curve:created:v1:${snAddress(pad)}`;
/** Saved when a launch is found, else at most this often (the block only moved: a restart rescans that much). */
const PAD_SCAN_SAVE_MS = 10 * 60_000;
const padSavedAt = new Map<string, number>();
/** Test hook: the scan state of every pad (and the in-memory index) forgotten. */
export function resetCurveIndexForTests() { padScans.clear(); padSavedAt.clear(); indexMemo = null; indexJob = null; }
async function padCreated(pad: string, firstBlock: number): Promise<RawEvent[]> {
  let st = padScans.get(pad);
  if (!st) {
    const saved = await kvLoad<PadScan | null>(padScanKey(pad), null).catch(() => null);
    st = saved && Number.isSafeInteger(saved.block) && saved.block >= firstBlock - 1 && Array.isArray(saved.events) ? saved : { block: firstBlock - 1, events: [] };
    padScans.set(pad, st);
  }
  const head = Number(await snRpc<number>("starknet_blockNumber", {}));
  if (!(Number.isSafeInteger(head) && head > st.block)) return st.events;
  // v4: its PremiumExemptSet events in the same scan (emitted in the launch transaction, right after Created)
  const fresh = await padEvents([isCurveV4Pad(pad) ? [SEL.created, SEL.exempt] : [SEL.created]], st.block + 1, 5_000, pad, head);
  const evKey = (e: RawEvent) => `${e.transaction_hash}|${e.keys[0]}|${e.keys[1]}`;
  const seen = new Set(st.events.map(evKey));
  const added = fresh.filter((e) => !seen.has(evKey(e))).map((e) => ({ keys: e.keys, data: e.data, block_number: e.block_number, transaction_hash: e.transaction_hash }));
  const next: PadScan = { block: head, events: [...st.events, ...added] };
  padScans.set(pad, next);
  if (added.length || Date.now() - (padSavedAt.get(pad) ?? 0) > PAD_SCAN_SAVE_MS) {
    padSavedAt.set(pad, Date.now());
    await kvSave(padScanKey(pad), next).catch(() => {});
  }
  return next.events;
}

/** Every curve launch, newest first, from the pad's Created events (cached 15 s; new blocks only). */
export async function curveIndex(): Promise<CurveIndexEntry[]> {
  const [v1, v2, v3, v4] = await Promise.all([curveLive().catch(() => false), curveV2Live().catch(() => false), curveV3Live().catch(() => false), curveV4Live().catch(() => false)]);
  if (!PAD || !(v1 || v2 || v3 || v4)) return [];
  if (indexMemo && Date.now() - indexMemo.at < 15_000) return indexMemo.v;
  // one scan at a time: a burst of readers shares it
  indexJob ??= buildCurveIndex(v1, v2, v3, v4).finally(() => { indexJob = null; });
  return indexJob;
}
/** v4 launches' premium-free lists, from the index's PremiumExemptSet events (token -> accounts, canonical hex). */
const exemptIdx = new Map<string, string[]>();
async function buildCurveIndex(v1: boolean, v2: boolean, v3: boolean, v4 = false): Promise<CurveIndexEntry[]> {
  // v1's launches, then v2's, v3's and v4's (the same Created layout), newest first after the sort below
  const tag = (pad: string) => (es: RawEvent[]) => es.map((e) => ({ ...e, pad }));
  const all = [
    ...(v1 ? tag(PAD)(await padCreated(PAD, FIRST_BLOCK)) : []),
    ...(v2 ? tag(PAD_V2)(await padCreated(PAD_V2, Math.max(CURVE_V2!.deployBlock || 0, FIRST_BLOCK))) : []),
    ...(v3 ? tag(PAD_V3)(await padCreated(PAD_V3, Math.max(CURVE_V3!.deployBlock || 0, FIRST_BLOCK))) : []),
    ...(v4 ? tag(PAD_V4)(await padCreated(PAD_V4, Math.max(CURVE_V4!.deployBlock || 0, FIRST_BLOCK))) : []),
  ].sort((x, y) => (x.block_number ?? 0) - (y.block_number ?? 0));
  // v4's PremiumExemptSet events ride in the same scan: decoded into the list per token, never read as a launch
  const isSel = (e: RawEvent, sel: string) => { try { return BigInt(e.keys[0] ?? "0x0") === BigInt(sel); } catch { return false; } };
  for (const e of all) {
    if (!isSel(e, SEL.exempt) || !isCurveV4Pad(e.pad)) continue;
    const d = decodePremiumExemptSet(e.keys, e.data);
    if (d) exemptIdx.set(snAddress(d.token), d.accounts);
  }
  const evs = all.filter((e) => isSel(e, SEL.created));
  const v = evs.map((e) => {
    const r = new Felts(e.data);
    const quote = r.addr();
    const name = r.bytes(), symbol = r.bytes();
    r.bytes(); // uri
    const vq = r.u256();
    r.u256(); r.u256(); r.u256(); r.num(); r.num(); r.num();
    const lfb = r.num(); r.num(); const mbt = r.u256(); r.num(); const alw = r.num(); r.num();
    const ts = r.num();
    const token = snAddress(e.keys[1]);
    const txHash = /^0x[0-9a-fA-F]{1,64}$/.test(e.transaction_hash ?? "") ? "0x" + BigInt(e.transaction_hash!).toString(16).padStart(64, "0") : undefined;
    return { token, creator: snAddress(e.keys[2]), name, symbol, virtualQuote: String(vq), createdAt: ts, block: e.block_number ?? 0, antiSnipe: lfb > 0 || mbt > 0n, allowlist: alw > 0, pad: snAddress(e.pad), ...(isCurveV4Pad(e.pad) ? { premiumExempt: exemptIdx.get(token)?.length ?? 0 } : {}), ...(quote ? { quote } : {}), ...(txHash ? { txHash } : {}) };
  }).reverse();
  indexMemo = { at: Date.now(), v };
  return v;
}

export interface CurveTrade { tx: string; block: number; time: number; user: string; recipient: string; isBuy: boolean; quote: string; tokens: string; curveQuote: string; priceQuote: number; vq: string; vt: string; fees: string }
/** The token's curve trades, oldest first (from the pad's Trade events). */
export async function curveTrades(token: string, fromBlock?: number): Promise<CurveTrade[]> {
  const evs = await padEvents([[SEL.trade], [hexFelt(BigInt(token))]], fromBlock, 5_000, await padFor(token));
  return evs.map((e) => {
    const r = new Felts(e.data);
    const recipient = r.addr(), isBuy = r.bool(), quote = r.u256(), tokens = r.u256(), curveQuote = r.u256(), pf = r.u256(), cf = r.u256(), prem = r.u256(), vq = r.u256(), vt = r.u256();
    r.u256(); r.u256();
    const time = r.num();
    return { tx: e.transaction_hash ?? "", block: e.block_number ?? 0, time, user: snAddress(e.keys[2]), recipient, isBuy, quote: String(quote), tokens: String(tokens), curveQuote: String(curveQuote), priceQuote: Number(vq) / 1e18 / (Number(vt) / 1e6), vq: String(vq), vt: String(vt), fees: String(pf + cf + prem) };
  });
}

/** The token page's live poll (every 3 s while looked at): only the pad's trade events from
 *  `fromBlock` (the newest trade the page already shows), one read per token and block for 2 s
 *  whoever polls. A full curvePage per poll re-read the curve, the epochs and every trade. */
const liveTradesMemo = new Map<string, { at: number; p: Promise<CurveTrade[]> }>();
export function curveTradesSince(token: string, fromBlock: number): Promise<CurveTrade[]> {
  const t = snAddress(token);
  if (!t) throw bad("bad token");
  const k = `${t}|${fromBlock}`;
  const hit = liveTradesMemo.get(k);
  if (hit && Date.now() - hit.at < 2000) return hit.p;
  const p = curveTrades(t, fromBlock);
  if (liveTradesMemo.size > 500) liveTradesMemo.clear();
  liveTradesMemo.set(k, { at: Date.now(), p });
  p.catch(() => liveTradesMemo.delete(k));
  return p;
}

// ── board & token page ────────────────────────────────────────────────────────────────────────
export interface CurveCard extends CurveIndexEntry { progress: number; mcapUsd: number; migrated: boolean; realQuote: string; supplyBps: number; maxWalletBps?: number | null }
const cardMemo = new LruMap<string, { at: number; v: CurveCard }>(2000); // bounded, LRU (2026-12-07 perf audit)
export async function curveBoard(limit = 60): Promise<{ live: boolean; strkUsd: number; launches: CurveCard[]; config: ReturnType<typeof publicConfig> }> {
  const live = await curveLive().catch(() => false);
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  const v2 = await curveV2Live().catch(() => false);
  const v3 = await curveV3Live().catch(() => false);
  const v4 = await curveV4Live().catch(() => false);
  // the share of supply a launch made now pays (on the pad new launches go to: v4, else v3): read, so the owner's
  // setter shows at once
  const supplyNow = v4 ? await currentSupplyBps(PAD_V4).catch(() => CURVE_V4!.platformSupplyBps) : v3 ? await currentSupplyBps(PAD_V3).catch(() => CURVE_V3!.platformSupplyBps) : 0;
  if (!live && !v2 && !v3 && !v4) return { live, strkUsd, launches: [], config: publicConfig(strkUsd) };
  // staged launch access: launches since STARKPAD_CURVE_STAGED_FROM start "dev"; only public ones are on the board
  const all = await curveIndex();
  await syncCurveStages(all).catch(() => {});
  const idx = onlyListed(all, await hiddenLaunches()).slice(0, limit);
  const launches = await Promise.all(idx.map(async (e) => {
    const hit = cardMemo.get(e.token);
    if (hit && Date.now() - hit.at < 10_000) return hit.v;
    const pad = e.pad ?? (await padFor(e.token));
    const [c, sup] = await Promise.all([snCall(pad, "get_curve", [e.token]).then(parseCurve), launchSupply(e.token, pad)]);
    const s = curveState(c);
    const progress = c.migrated ? 1 : curveProgress(s.realTokenReserves, sup.bps);
    const mcapQ = (Number(s.virtualQuoteReserves) / 1e18 / (Number(s.virtualTokenReserves) / 1e6)) * 1e9;
    // v4: the max per wallet in force now (absent: no rule; null: unread, the card shows "-")
    const mw = !c.migrated ? await readMaxWallet(e.token, pad) : undefined;
    const mwBps = mw === null ? null : mw && !mw.status.removed && BigInt(mw.status.maxTokens) > 0n ? mw.status.maxBps : undefined;
    const v: CurveCard = { ...e, progress, mcapUsd: mcapQ * strkUsd, migrated: c.migrated, realQuote: c.realQuoteReserves, supplyBps: sup.bps, ...(mwBps !== undefined ? { maxWalletBps: mwBps } : {}) };
    cardMemo.set(e.token, { at: Date.now(), v });
    return v;
  }));
  return { live: live || v2 || v3 || v4, strkUsd, launches, config: publicConfig(strkUsd, v2, v3, supplyNow, v4) };
}

/** Share of a launch's curve sold, 0..1, against its own allocation (v3: scaled by its supply stamp). */
export const curveProgress = (realTokenReserves: bigint, supplyBps = 0) => progressOf({ realTokenReserves }, supplyBps);

/** The launch pad's public terms. `v2`: the on-chain-fee pad NEW launches go to (v4 once live, else v3,
 *  else v2), whose fee range the launch form offers; `platformSupplyBps`: the share of supply a launch made
 *  now pays the platform at create (v3 / v4 only; 0 otherwise). `v3`: that supply pad (v4 is v3 plus the
 *  premium-free list); `v4`: the v4 caps the form's anti-snipe options and premium-free box use (null off v4). */
export function publicConfig(strkUsd: number, v2Live = false, v3Live = false, supplyBps = CURVE_V3?.platformSupplyBps ?? 0, v4Live = false) {
  const floor = BigInt(CURVE.virtualQuoteFloor), def = BigInt(CURVE.defaultVirtualQuote);
  const supplyPad = v4Live && CURVE_V4 ? CURVE_V4 : v3Live && CURVE_V3 ? CURVE_V3 : null;
  const bps = supplyPad ? supplyBps : 0;
  const f = capsFor(floor, bps), d = capsFor(def, bps);
  const feePad = supplyPad ?? (v2Live && CURVE_V2 ? CURVE_V2 : null);
  return {
    pad: feePad?.pad ?? PAD, owner: CURVE.owner, quote: CURVE.quote, floor: CURVE.virtualQuoteFloor, defaultVirtualQuote: CURVE.defaultVirtualQuote,
    protocolFeeBps: CURVE.protocolFeeBps, creatorFeeBps: CURVE.creatorFeeBps, lpCreatorShareBps: CURVE.lpCreatorShareBps,
    floorOpenUsd: f.openQuote * strkUsd, defaultOpenUsd: d.openQuote * strkUsd, defaultGradUsd: d.gradQuote * strkUsd, strkUsd,
    // The on-chain fee pad (v3 once live, else v2): STARKPad's fee on every trade ON CHAIN, chosen per
    // launch in this range, on the curve and inside the pool fee (LP base + platform) after graduation.
    v2: feePad ? { pad: feePad.pad, defaultPlatformBps: feePad.protocolFeeBps, minPlatformBps: feePad.protocolFeeMinBps, maxPlatformBps: Math.min(600, feePad.protocolFeeMaxBps), lpBaseBps: Math.round((Number(BigInt(feePad.lpBaseFee)) / 2 ** 128) * 10_000) } : null,
    platformSupplyBps: bps,
    v3: supplyPad ? { pad: supplyPad.pad, platformSupplyBps: bps, maxPlatformSupplyBps: MAX_PLATFORM_SUPPLY_BPS } : null,
    v4: v4Live && CURVE_V4 ? { pad: CURVE_V4.pad, maxLaunchFeeBps: CURVE_V4.maxLaunchFeeBps, maxLaunchFeeWindow: CURVE_V4.maxLaunchFeeWindow, maxPremiumExempt: CURVE_V4.maxPremiumExempt } : null,
  };
}

/** Holders from the token's Transfer events, labelled (curve, pool, lock addresses). */
export async function curveHolders(token: string, _fromBlock?: number) {
  // A curve launch only, scanned from its own launch block (never a caller's block: a public endpoint must not
  // start scans of arbitrary tokens from arbitrary blocks).
  const e = (await curveIndex()).find((x) => sameAddress(x.token, token));
  if (!e) throw bad("not a STARKPad bonding-curve token", 404);
  const { scanHolders } = await import("./tokens");
  const h = await scanHolders(e.token, e.block);
  const label = (a: string) => (curvePads().some((p) => sameAddress(a, p)) ? "Bonding curve" : sameAddress(a, EKUBO.core) ? "Ekubo pool" : sameAddress(a, DEAD) ? "Burned" : "");
  return { ...h, holders: h.holders.map((x) => ({ ...x, label: label(x.address) })) };
}

/** One launch's page. `stored`: the token's trades from the trade store (lib/server/tradeStore.ts),
 *  used instead of reading the pad's events (the route passes them; nothing else reads them here). */
export async function curvePage(tokenIn: string, stored?: CurveTrade[]) {
  const token = snAddress(tokenIn);
  if (!token) throw bad("bad token");
  const r = await readCurve(token);
  if (!r) throw bad("not a STARKPad bonding-curve token", 404);
  const idx = (await curveIndex()).find((e) => sameAddress(e.token, token));
  const [strkUsd, trades, epochs, chainNow] = await Promise.all([
    quoteUsd(STRK.address, 18).catch(() => 0),
    stored ?? curveTrades(token, idx?.block),
    readEpochs(token, r.receivers.epoch, r.pad),
    snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).then((x) => Number(x.timestamp)).catch(() => Math.floor(Date.now() / 1000)),
  ]);
  const s = curveState(r.curve);
  const spot = Number(s.virtualQuoteReserves) / 1e18 / (Number(s.virtualTokenReserves) / 1e6);
  const vq0 = BigInt(r.launch.initialVirtualQuote);
  // v3: the platform's share of supply paid at create (the launch's own stamp); v1/v2: none
  const sup = await launchSupply(token, r.pad);
  const caps = capsFor(vq0, sup.bps);
  // Paid for by the launcher's wallet (dev buy + bundle, in the launch transaction or after it):
  // disclosed on the page, however it was split across transactions or recipients.
  const opening = trades.filter((t) => t.isBuy && sameAddress(t.user, r.launch.launcher)).reduce((a, t) => a + BigInt(t.tokens), 0n);
  const pool = r.curve.migrated ? new Felts(await snCall(r.pad, "pool_key", [token])) : null;
  // v2/v3: STARKPad's fee on every trade, on chain (pool fee fixed at create; protocol fee now / at launch)
  const v2Terms = isFeePad(r.pad) ? await snCall(r.pad, "fee_terms", [token]) : null;
  const onchainFee = v2Terms ? { platformBps: Number(BigInt(v2Terms[1])), launchPlatformBps: Number(BigInt(v2Terms[2])), poolFeeBps: Math.round((Number(BigInt(v2Terms[0])) / 2 ** 128) * 10_000) } : null;
  // v4: the launch's premium-free list (fixed at create; null = unread, the page shows "-"); null off v4
  const premiumFree = isCurveV4Pad(r.pad) ? { list: r.launch.launchFeeBps > 0 ? await premiumFreeList(token, r.pad).catch(() => null) : [] } : null;
  // v4: the tiered max wallet (absent: no rule; null: unread). Over after graduation.
  const maxWallet = !r.curve.migrated ? await readMaxWallet(token, r.pad) : undefined;
  return {
    token, name: idx?.name ?? "", symbol: idx?.symbol ?? "", block: idx?.block ?? 0,
    launch: r.launch, curve: r.curve, receivers: r.receivers, epochs,
    progress: r.curve.migrated ? 1 : curveProgress(s.realTokenReserves, sup.bps),
    priceUsd: spot * strkUsd, mcapUsd: spot * 1e9 * strkUsd, strkUsd,
    openUsd: caps.openQuote * strkUsd, gradUsd: caps.gradQuote * strkUsd, raiseStrk: caps.raiseQuote,
    openingPct: Number((opening * 10_000n) / TOTAL_SUPPLY) / 100,
    pool: pool ? { token0: pool.addr(), token1: pool.addr(), fee: String(pool.felt()), tickSpacing: pool.num(), extension: pool.addr() } : null,
    trades: trades.slice(-300).reverse(),
    pad: r.pad, owner: CURVE.owner, chainNow, onchainFee,
    // v3 / v4: the share of supply the platform was paid in the launch transaction (null: v1/v2, none)
    platformSupply: isSupplyPad(r.pad) ? { bps: sup.bps, to: sup.to, amount: String(sup.amount), pct: sup.bps / 100 } : null,
    premiumFree,
    ...(maxWallet !== undefined ? { maxWallet } : {}),
  };
}

/**
 * A v4 launch's tiered max wallet (curve_pad_v4.cairo `max_wallet_tiers`, `max_wallet_status`; docs/
 * STARKPAD_TIERED_MAX_WALLET.md). undefined = no rule (off v4, or a v4 launch made without one); null = unread (the
 * buy boxes then show "-" and block the buy). The rows never change (cached for good); the status is read fresh, with
 * the chain's clock when a tier change is pending (the view already counts a matured hold).
 */
const mwRowsMemo = new LruMap<string, TierRow[]>(2000);
export async function readMaxWallet(tokenIn: string, padIn?: string): Promise<MaxWalletWire | null | undefined> {
  const token = snAddress(tokenIn);
  if (!token) return undefined;
  const pad = padIn ?? (await padFor(token).catch(() => ""));
  if (!pad || !isCurveV4Pad(pad)) return undefined;
  try {
    let rows = mwRowsMemo.get(token);
    if (!rows) {
      rows = decodeTiers(await snCall(pad, "max_wallet_tiers", [token]));
      mwRowsMemo.set(token, rows);
    }
    if (!rows.length) return undefined;
    const st = decodeStatus(await snCall(pad, "max_wallet_status", [token]));
    const chainNow = st.pendingTier
      ? await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).then((x) => Number(x.timestamp))
      : Math.floor(Date.now() / 1000);
    return { rows: rowsToWire(rows), status: statusToWire(st), chainNow };
  } catch {
    return null;
  }
}

/** The largest STRK input (raw) whose buy keeps the tokens at or under `room` at this curve and fees (maxWallet.ts). */
function strkForTokens(state: ReturnType<typeof curveState>, fees: { protocolBps: number; creatorBps: number; premiumBps: number }, room: bigint, hi: bigint): bigint {
  return strkForRoom((x) => buyExactInBreakdown(state, x, fees).tokens, room, hi);
}

/** A v4 launch's premium-free list (canonical hex, in the pad's order): the curve index's PremiumExemptSet event when it
 *  has one, else the pad's `premium_exempt_list` view. Cached briefly (60 s; an unread answer 10 s and returned as null,
 *  never as an empty list). Off v4: [] (no list exists there). */
const exemptMemo = new LruMap<string, { at: number; list: string[] | null }>(2000);
export async function premiumFreeList(tokenIn: string, pad?: string): Promise<string[] | null> {
  const token = snAddress(tokenIn);
  if (!token) return null;
  const p = pad ?? (await padFor(token));
  if (!isCurveV4Pad(p)) return [];
  const indexed = exemptIdx.get(token);
  if (indexed) return indexed;
  const hit = exemptMemo.get(token);
  if (hit && Date.now() - hit.at < (hit.list ? 60_000 : 10_000)) return hit.list;
  let list: string[] | null = null;
  try {
    const f = await snCall(p, "premium_exempt_list", [token]);
    const n = Number(BigInt(f[0] ?? "0x0"));
    if (Number.isSafeInteger(n) && n >= 0 && n <= (CURVE_V4?.maxPremiumExempt ?? 50) && f.length === n + 1) list = f.slice(1).map((a) => snAddress(a));
  } catch { list = null; }
  exemptMemo.set(token, { at: Date.now(), list });
  return list;
}

async function readEpochs(token: string, current: number, pad: string = PAD): Promise<EpochInfo[]> {
  const ids = Array.from({ length: Math.min(current, 24) }, (_, i) => current - i);
  return Promise.all(ids.map(async (e) => parseEpoch(e, await snCall(pad, "epoch", [token, e]))));
}

// ── launch planning ─────────────────────────────────────────────────────────────────────────
const toRaw = (s: unknown, decimals = 18): bigint => {
  const v = String(s ?? "").trim();
  if (!v) return 0n;
  if (!/^\d{1,24}(\.\d{0,18})?$/.test(v)) throw bad(`not an amount: ${v.slice(0, 24)}`);
  const [w, f = ""] = v.split(".");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};
/** A name or ticker exactly as typed (trimmed), or refused: non-ASCII (accents, emoji) and < > were silently STRIPPED
 *  before, deploying a token under a name the creator never typed (audit L2). The direct launch refuses them too. */
export const cleanName = (s: unknown, max: number, what: string) => {
  const v = String(s ?? "").trim();
  if (/[^\x20-\x7e]|[<>]/.test(v)) throw bad(`${what}: plain ASCII letters, digits, spaces or punctuation only (no accents, emoji or < >)`);
  if (!v || v.length > max) throw bad(`${what}: 1-${max} printable characters`);
  return v;
};

export interface CurveLaunchPlan {
  calls: SnCall[]; token: string; salt: string;
  /** The name and ticker deployed on chain, exactly (the toast shows these, never a re-typed copy). */
  name: string; symbol: string;
  terms: { protocolFeeBps: number; creatorFeeBps: number; lpCreatorShareBps: number; virtualQuote: string };
  buys: { to: string; strk: string; tokens: string; pct: number }[];
  openingPct: number; spendRaw: string;
  /** Buys in the launch transaction; the rest (`followUps`) are planned live after it lands. */
  inTx: number; followUps: { to: string; strk: string }[];
  caps: { openUsd: number; gradUsd: number; raiseStrk: number; strkUsd: number };
  takeover: true;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number; events?: number };
  serverTime: number;
  /** The pad this launch is made on (v3 once live, else v2 once live, else v1). */
  pad?: string;
  /** v3 / v4: the platform's share of supply this launch pays at create (bps of the 1B, and the tokens);
   *  null on v1/v2. Counted as already sold: the curve is pump.fun's scaled by (1 - share). */
  platformSupply?: { bps: number; tokens: string } | null;
  /** v4 only: the premium-free payers this launch is created with (`create_with_exempt`; empty = `create`). */
  premiumFree?: string[];
  /** v4 only: the max-wallet rows (`create_with_limits`; empty = no rule), thresholds in raw STRK. */
  maxWallet?: { fromMcap: string; maxBps: number }[];
  /** Pad v2: what EVERY trade pays on chain, on any app: the platform fee (bps; on the curve and
   *  inside the pool fee after graduation), the creator's curve fee, the pool's LP base and the
   *  whole pool fee after graduation. null = pad v1. */
  onchainFee?: { platformBps: number; creatorCurveBps: number; lpBaseBps: number; poolFeeBps: number; range: [number, number] } | null;
  /** The app swap fee (0.3%) on the OTHER wallets' bundle buys, sent ON TOP of them in STRK in the
   *  same transaction (`amount`, raw, for the buys in the launch transaction; `later`: what the
   *  follow-up chunks will add, each planned live). The creator's own dev buy is a curve trade and
   *  pays none. null = no bundle, fee off, or dust. */
  appFee?: { bps: number; amount: string; later: string; to: string } | null;
}

/** An optional launch salt (StarkTools vanity): absent = null; present = hex below 2^248, else refused. */
export function vanitySalt(v: unknown): string | null {
  const r = checkVanitySalt(v);
  if (r.error !== undefined) throw bad(r.error);
  return r.salt;
}

/** StarkTools vanity: what the browser needs to grind a launch salt for this creator, name and ticker. The token's
 *  address is calculateContractAddressFromHash(poseidon([creator, salt]), tokenClass, ctor, pad) (curve_pad*.cairo
 *  `create`), so the grinder gets the pad, the class and the constructor's hash. Name, ticker, pad and class are
 *  chosen exactly as planCurveLaunch chooses them (the pad lines are a verbatim copy, pinned by
 *  scripts/starknetVanity.test.mjs), so a ground salt gives the same address at launch. Reads only. */
export async function curveVanityParams(b: Record<string, unknown>) {
  await needLive();
  const creator = snAddress(b.creator);
  if (!creator) throw bad("connect a Starknet wallet first");
  const name = cleanName(b.name, 32, "name");
  const symbol = cleanName(b.symbol, 11, "ticker").toUpperCase();
  if (!/^[A-Z0-9]+$/.test(symbol)) throw bad("ticker: letters and digits");
  const useV4 = await curveV4Live();
  const useV3 = !useV4 && (await curveV3Live());
  // v3 and v4: the platform's share of supply paid at create (v4 is v3 here)
  const supplyPad = useV4 || useV3;
  const useV2 = supplyPad || (await curveV2Live());
  const pad = useV4 ? PAD_V4 : useV3 ? PAD_V3 : useV2 ? PAD_V2 : PAD;
  const tokenClass = useV4 ? CURVE_V4!.tokenClass : useV3 ? CURVE_V3!.tokenClass : useV2 ? CURVE_V2!.tokenClass : CURVE.tokenClass;
  const uri = "https://starkpad.fun";
  const ctor = tokenCtorCalldata(name, symbol, uri, pad, creator);
  return { kind: "poseidon" as const, caller: creator, deployer: pad, classHash: tokenClass, ctorHash: hash.computeHashOnElements(ctor), name, symbol };
}

export async function planCurveLaunch(b: Record<string, unknown>): Promise<CurveLaunchPlan> {
  await needLive();
  const creator = snAddress(b.creator);
  if (!creator) throw bad("connect a Starknet wallet first");
  const name = cleanName(b.name, 32, "name");
  const symbol = cleanName(b.symbol, 11, "ticker").toUpperCase();
  if (!/^[A-Z0-9]+$/.test(symbol)) throw bad("ticker: letters and digits");
  // reads as $STARKPAD / a core token: refused (audit 2026-12-07 M3); the platform owner is exempt
  const lookalike = isPlatformOwner(creator) ? "" : protectedLookalike(symbol, name);
  if (lookalike) throw bad(`reserved: this reads like $${lookalike}, a ticker STARKPad protects. Pick another name and ticker.`);
  const floor = BigInt(CURVE.virtualQuoteFloor);
  let vq: bigint;
  try { vq = BigInt(String(b.virtualQuote ?? CURVE.defaultVirtualQuote)); } catch { throw bad("bad curve"); }
  if (vq < floor) throw bad(`the curve can't start below the floor (${Number(floor / 10n ** 18n).toLocaleString("en-US")} STRK virtual)`);
  if (vq > MAX_INITIAL_VIRTUAL_QUOTE) throw bad("that curve is too deep");
  const int = (v: unknown, lo: number, hi: number, what: string) => { const n = Number(v ?? 0); if (!Number.isInteger(n) || n < lo || n > hi) throw bad(`${what}: ${lo}-${hi}`); return n; };
  // New launches go to pad v4 once it is live (curvePad.json `v4` + the class on chain), else as before. v4 caps a NEW
  // launch's premium window at 300 s (curve_pad_v4.cairo MAX_LAUNCH_FEE_WINDOW_V4); launches on v1-v3 keep their 3600.
  const useV4 = await curveV4Live();
  const launchFeeBps = int(b.antiSnipeBps, 0, useV4 ? CURVE_V4!.maxLaunchFeeBps : MAX_LAUNCH_FEE_BPS, "anti-snipe fee (bps)");
  const launchFeeWindow = int(b.antiSnipeSecs, 0, useV4 ? CURVE_V4!.maxLaunchFeeWindow : MAX_WINDOW_SECS, "anti-snipe window (s)");
  if ((launchFeeBps === 0) !== (launchFeeWindow === 0)) throw bad("anti-snipe: set both the fee and the window, or neither");
  // v4's premium-free list: refused exactly as the pad refuses it (more than 50, zero, the creator, a duplicate, a list
  // without a premium); a list off v4 is refused, never silently dropped
  const pf = checkPremiumFree(b.premiumFree, creator, launchFeeBps);
  if (pf.error !== undefined) throw bad(pf.error);
  const premiumFree = pf.value;
  if (premiumFree.length && !useV4) throw bad("the premium-free list needs curve pad v4, which isn't live yet", 409);
  // v4's tiered max wallet: refused exactly as the pad refuses it; rows off v4 are refused, never silently dropped
  const mwIn = checkMaxWalletBody(b.maxWallet);
  if (mwIn.error !== undefined) throw bad(mwIn.error);
  const maxWallet = mwIn.value;
  if (maxWallet.length && !useV4) throw bad("max per wallet needs curve pad v4, which isn't live yet", 409);
  const maxBuyBps = int(b.maxBuyBps, 0, 10_000, "max buy (bps)");
  const maxBuyWindow = int(b.maxBuySecs, 0, MAX_WINDOW_SECS, "max-buy window (s)");
  if ((maxBuyBps === 0) !== (maxBuyWindow === 0)) throw bad("max buy: set both the cap and the window, or neither");
  if (maxBuyBps && maxBuyBps < MIN_MAX_BUY_BPS) throw bad("max buy: at least 0.1% of the supply");
  const allowlist = [...new Set((Array.isArray(b.allowlist) ? b.allowlist : []).map((a) => snAddress(a)))];
  if (allowlist.some((a) => !a)) throw bad("an allowlist address isn't a Starknet address");
  if (allowlist.length > MAX_ALLOWLIST) throw bad(`allowlist: at most ${MAX_ALLOWLIST} wallets`);
  const allowlistWindow = allowlist.length ? int(b.allowlistSecs, 1, MAX_WINDOW_SECS, "allowlist window (s)") : 0;
  // Opening buys in the launch transaction: the dev buy (to the creator) + the bundle wallets.
  const dev = toRaw(b.devBuy);
  const bundleIn = Array.isArray(b.bundle) ? b.bundle : [];
  if (bundleIn.length > MAX_BUNDLE_WALLETS) throw bad(`bundle: at most ${MAX_BUNDLE_WALLETS} wallets`);
  const bundle = bundleIn.map((x) => {
    const o = x as { to?: unknown; strk?: unknown };
    const to = snAddress(o.to);
    if (!to) throw bad("a bundle wallet isn't a Starknet address");
    const strk = toRaw(o.strk);
    if (strk <= 0n) throw bad("every bundle wallet needs a STRK amount");
    return { to, strk };
  });
  const buys = [...(dev > 0n ? [{ to: creator, strk: dev }] : []), ...bundle];

  // New launches go to pad v4 (v3 + the premium-free list) once it is live, else to pad v3 (v2's on-chain fee + the
  // platform's share of supply at create) once live, else to pad v2 (STARKPad's fee on chain on every trade) once
  // live; until then to v1.
  const useV3 = !useV4 && (await curveV3Live());
  // v3 and v4: the platform's share of supply paid at create (v4 is v3 here)
  const supplyPad = useV4 || useV3;
  const useV2 = supplyPad || (await curveV2Live());
  const pad = useV4 ? PAD_V4 : useV3 ? PAD_V3 : useV2 ? PAD_V2 : PAD;
  const tokenClass = useV4 ? CURVE_V4!.tokenClass : useV3 ? CURVE_V3!.tokenClass : useV2 ? CURVE_V2!.tokenClass : CURVE.tokenClass;
  const cfg = new Felts(await snCall(pad, "get_config"));
  cfg.addr(); cfg.addr(); cfg.felt(); const lpBaseFee = cfg.felt(); cfg.felt(); const feeRecipient = cfg.addr();
  const terms = { protocolFeeBps: cfg.num(), creatorFeeBps: cfg.num(), lpCreatorShareBps: cfg.num() };
  if (cfg.bool()) throw bad("new curve launches are paused", 503);
  // v3 / v4: the share the launch will be stamped with (the pad's rate now), cross-checked against the
  // initial reserves get_config reports for a launch made now
  const supplyBps = supplyPad ? await currentSupplyBps(pad) : 0;
  if (supplyPad) {
    if (cfg.u256() !== TOTAL_SUPPLY) throw bad("unexpected pad config", 502);
    const vt0 = cfg.u256(), rt0 = cfg.u256();
    const sp = supplySplit(supplyBps);
    if (vt0 !== sp.virtualToken || rt0 !== sp.curve) throw bad("the platform supply share just changed - try again", 409);
  }
  let onchainFee: CurveLaunchPlan["onchainFee"] = null;
  if (useV2) {
    // v2: the creator picks the platform fee inside the pad's range (hard cap 6%), default the pad's
    const range = (await snCall(pad, "protocol_fee_range")).map((x) => Number(BigInt(x)));
    const asked = b.platformFeePct === undefined || b.platformFeePct === "" ? terms.protocolFeeBps : Math.round(Number(b.platformFeePct) * 100);
    if (!Number.isInteger(asked) || asked < range[0] || asked > Math.min(range[1], 600)) throw bad(`platform fee: ${range[0] / 100}% to ${Math.min(range[1], 600) / 100}% of every trade`);
    terms.protocolFeeBps = asked;
    const poolFeeBps = Math.round((Number(lpBaseFee) / 2 ** 128) * 10_000) + asked;
    onchainFee = { platformBps: asked, creatorCurveBps: terms.creatorFeeBps, lpBaseBps: poolFeeBps - asked, poolFeeBps, range: [range[0], Math.min(range[1], 600)] };
  }

  // Projected in multicall order: each buy meets the curve the previous left (exact: nothing else
  // can trade a token that doesn't exist before this transaction).
  let state = initialCurve(vq, supplyBps);
  const fees = { protocolBps: terms.protocolFeeBps, creatorBps: terms.creatorFeeBps, premiumBps: 0 };
  const rows = buys.map((x) => {
    const br = buyExactInBreakdown(state, x.strk, fees);
    if (br.tokens <= 0n) throw bad("a buy is too small to get any tokens");
    if (state.realTokenReserves - br.tokens === 0n) throw bad("the opening buys would complete the whole curve: buy less at launch");
    state = afterBuy(state, br);
    return { ...x, tokens: br.tokens, total: br.total };
  });
  // The opening share counts EVERY wallet of the bundle (in the launch transaction or after).
  const openingTokens = rows.reduce((a, r) => a + r.tokens, 0n);
  const openingPct = Number((openingTokens * 10_000n) / TOTAL_SUPPLY) / 100;
  if (!isPlatformOwner(creator) && openingPct > MAX_OPENING_PCT) throw bad(`dev buy + bundle: at most ${MAX_OPENING_PCT}% of the supply at launch (this is ${openingPct}%)`);
  // Max per wallet: every opening buy's recipient (the creator's dev buy included) is checked by the pad against the tier
  // the launch starts in; the fee recipient is exempt. Wallets after the launch transaction meet the tier of their time.
  if (maxWallet.length) {
    const over = openingBuysProblem(maxWallet, curveMcapRaw(vq, supplySplit(supplyBps).virtualToken), rows, [feeRecipient]);
    if (over) throw bad(over.perBuy
      ? `max per buy at launch: ${over.to.slice(0, 10)}… would get ${tokens6(over.tokens)} tokens in one buy, the first row allows ${tokens6(over.cap)} per buy. Buy less for that wallet, raise the row's max per buy, or turn the limit off.`
      : `max per wallet at launch: ${over.to.slice(0, 10)}… would hold ${tokens6(over.tokens)} tokens, the first row allows ${tokens6(over.cap)}. Buy less for that wallet, raise the first row, or turn the limit off.`);
  }
  const devRow = dev > 0n ? rows[0] : null;
  const bundleRows = dev > 0n ? rows.slice(1) : rows;
  const inTx = bundleRows.slice(0, CURVE_BUNDLE_PER_TX);
  const later = bundleRows.slice(CURVE_BUNDLE_PER_TX);
  // Only the launch transaction is exempt from the launch's own anti-snipe and max buy: wallets
  // that don't fit would pay the premium and count against the creator's cap (fair, but surprising).
  if (later.length && (launchFeeBps || maxBuyBps || allowlist.length)) throw bad(`${inTx.length} bundle wallets fit in the launch transaction; the other ${later.length} would buy after it, under your own anti-snipe / max buy / allowlist. Turn those off or bundle fewer wallets.`);

  // optional: a salt from the StarkTools vanity tool (public data, it only picks the address); absent = random, as before
  const salt = vanitySalt(b.salt) ?? "0x" + crypto.randomBytes(30).toString("hex");
  const uri = "https://starkpad.fun";
  const ctor = tokenCtorCalldata(name, symbol, uri, pad, creator);
  const token = snAddress(hash.calculateContractAddressFromHash(hash.computePoseidonHashOnElements([creator, salt]), tokenClass, ctor, pad));
  const spendNow = [...(devRow ? [devRow] : []), ...inTx].reduce((a, r) => a + r.strk, 0n);
  const spend = rows.reduce((a, r) => a + r.strk, 0n);
  // The app swap fee on the bundle wallets' buys (not on the creator's dev buy: a curve trade),
  // ON TOP of them: one STRK transfer to the fee wallet in the same multicall; none when 0.
  const bundleFee = await bundleAppFeeFor(inTx.reduce((a, r) => a + r.strk, 0n), creator);
  const laterFee = await bundleAppFeeFor(later.reduce((a, r) => a + r.strk, 0n), creator);
  const calls: SnCall[] = [
    // `create` exactly as before; v4 with a premium-free list: `create_with_exempt` (the same calldata + the list)
    createCall(pad, { name, symbol, metadataUri: uri, quote: CURVE.quote, salt, virtualQuote: vq, launchFeeBps, launchFeeWindow, maxBuyBps, maxBuyWindow, allowlistWindow, terms, allowlist }, premiumFree, maxWallet),
    ...(spendNow > 0n ? [approveCall(CURVE.quote, pad, spendNow)] : []),
    // min out = the exact projection: inside the launch transaction nothing can move the curve
    ...(devRow ? [buyExactInCall(pad, token, devRow.strk, devRow.tokens, devRow.to)] : []),
    ...(inTx.length ? [bundleCall(pad, token, inTx.map((r) => ({ to: r.to, quoteIn: r.strk, minOut: r.tokens })))] : []),
    ...(bundleFee ? [appFeeTransfer(bundleFee.to, bundleFee.amount)] : []),
  ];
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  const caps = capsFor(vq, supplyBps);
  let sim: CurveLaunchPlan["sim"] = { ok: true, simulated: false, feeStrk: 0 };
  if ((await snNonce(creator)) !== null) {
    const s = await simulateCalls(creator, calls);
    sim = { ok: s.ok, simulated: true, revertReason: s.revertReason, feeStrk: Number(s.feeFri) / 1e18 };
    if (s.ok) {
      // the dry run must deploy exactly the predicted token and deliver every projected buy
      for (const r of [...(devRow ? [devRow] : []), ...inTx]) {
        const got = tokenDeltas(s.events, r.to).get(snAddress(token)) ?? 0n;
        // v3 / v4: `create` pays the platform's cut to the fee recipient in the same transaction
        const cut = supplyPad && sameAddress(r.to, feeRecipient) ? supplySplit(supplyBps).cut : 0n;
        const want = [...(devRow ? [devRow] : []), ...inTx].filter((x) => sameAddress(x.to, r.to)).reduce((a, x) => a + x.tokens, 0n) + cut;
        if (got !== want) { sim = { ...sim, ok: false, revertReason: `the dry run delivered ${got} instead of ${want} to ${r.to.slice(0, 10)}…` }; break; }
      }
      sim = { ...sim, events: s.events.length } as typeof sim;
    }
  }
  return {
    calls, token, salt, name, symbol, terms: { ...terms, virtualQuote: String(vq) },
    buys: rows.map((r) => ({ to: r.to, strk: String(r.strk), tokens: String(r.tokens), pct: Number((r.tokens * 10_000n) / TOTAL_SUPPLY) / 100 })),
    // (spendRaw: every buy's STRK plus the app fee on the bundle wallets' buys)
    openingPct, spendRaw: String(spend + (bundleFee?.amount ?? 0n) + (laterFee?.amount ?? 0n)),
    inTx: (devRow ? 1 : 0) + inTx.length,
    followUps: later.map((r) => ({ to: r.to, strk: String(r.strk) })),
    caps: { openUsd: caps.openQuote * strkUsd, gradUsd: caps.gradQuote * strkUsd, raiseStrk: caps.raiseQuote, strkUsd },
    takeover: true, sim, serverTime: Date.now(), pad, onchainFee,
    platformSupply: supplyPad ? { bps: supplyBps, tokens: String(supplySplit(supplyBps).cut) } : null,
    ...(useV4 ? { premiumFree, maxWallet: rowsToWire(maxWallet) } : {}),
    appFee: bundleFee || laterFee ? { bps: (bundleFee ?? laterFee)!.bps, amount: String(bundleFee?.amount ?? 0n), later: String(laterFee?.amount ?? 0n), to: (bundleFee ?? laterFee)!.to } : null,
  };
}

/** A landed launch transaction -> the token it created (Created event from the pad). A public read: the answer per
 *  transaction is kept (a found launch for good, "none" 30 s: it may not have landed yet), and the index is refreshed
 *  only when the receipt really holds a pad Created event (any tx used to force a full rescan, audit M3). */
const launchedMemo = new Map<string, { at: number; token: string | null }>();
export async function launchedToken(txHash: string): Promise<string | null> {
  const k = hexFelt(BigInt(txHash));
  const hit = launchedMemo.get(k);
  if (hit && (hit.token || Date.now() - hit.at < 30_000)) return hit.token;
  const rc = await snRpc<{ events?: RawEvent[] & { from_address?: string }[]; execution_status?: string }>("starknet_getTransactionReceipt", { transaction_hash: k });
  const ev = (rc.events as (RawEvent & { from_address?: string })[] | undefined)?.find((e) => curvePads().some((p) => sameAddress(e.from_address ?? "0x0", p)) && BigInt(e.keys[0]) === BigInt(SEL.created));
  const token = ev ? snAddress(ev.keys[1]) : null;
  if (token && !(indexMemo?.v.some((x) => sameAddress(x.token, token)))) indexMemo = null; // new blocks only (padCreated)
  if (launchedMemo.size > 2_000) launchedMemo.delete(launchedMemo.keys().next().value!);
  launchedMemo.set(k, { at: Date.now(), token });
  return token;
}

// ── trading ──────────────────────────────────────────────────────────────────────────────────
export interface CurveTradePlan {
  route: "curve"; calls: SnCall[]; side: "buy" | "sell"; amountIn: string; out: string; minOut: string;
  fees?: { protocol: string; creator: string; premium: string }; priceImpactPct?: number; completes?: boolean;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number };
  /** v4 buys while the launch's premium window runs (absent otherwise): the rate this quote charges (`bps`, at the
   *  chain's `now`), the launch's rate at open, when it reaches 0 (`endsAt`, chain seconds), whether the taker is on the
   *  premium-free list and whether the quote assumes the taker's own transaction (`ownTx`: a listed taker is quoted 0
   *  only then). */
  premium?: { bps: number; startBps: number; endsAt: number; now: number; listed: boolean; ownTx: boolean };
  /** v4 buys on a launch with an active max per wallet (absent otherwise): the cap this buy must fit (the stricter of now
   *  and a tier change landing within 90 s), the taker's balance, what it may still buy (tokens, and the STRK that buys
   *  about that much now), whether this buy is over it, and when a stricter tier takes over. Raw amounts as strings. */
  /** `cap` max per wallet ("0" = none), `txCap` max per buy ("0" = none), `room` = what this one buy may deliver,
   *  `perBuy` = the max per buy is the binding limit, `txPct` its percent */
  maxWallet?: { cap: string; txCap: string; held: string; room: string; roomStrk: string; pct: string; txPct: string; perBuy: boolean; over: boolean; tightening: boolean; changesAt: number | null };
}

export async function planCurveTrade(b: Record<string, unknown>): Promise<CurveTradePlan> {
  await needLive();
  const taker = snAddress(b.taker);
  if (!taker) throw bad("connect a Starknet wallet first");
  const token = snAddress(b.token);
  const side = b.side === "sell" ? "sell" : b.side === "buy" ? "buy" : null;
  if (!token || !side) throw bad("token and side (buy / sell) required");
  const slip = b.slippageBps === undefined ? 200 : Number(b.slippageBps);
  if (!Number.isInteger(slip) || slip < 10 || slip > 2_000) throw bad("slippage: 0.1% to 20%");
  const r = await readCurve(token);
  if (!r) throw bad("not a STARKPad bonding-curve token", 404);
  // staged launch access: a buy of a launch not yet open to this wallet is not planned (selling never is gated); a
  // launch the board hasn't shown yet is staged here first
  if (side === "buy") {
    await syncCurveStages([{ token, creator: r.launch.creator, createdAt: r.launch.createdAt }]).catch(() => {});
    const why = await stageBuyRefusal(token, taker);
    if (why) throw bad(why, 403);
  }
  const pad = r.pad;
  const amount = toRaw(b.amount, side === "buy" ? 18 : 6);
  if (amount <= 0n) throw bad("amount must be above zero");

  // Graduated: the token trades on its locked Ekubo pool (the swap planner's routes, SwapBox).
  if (r.curve.migrated) throw bad("this token graduated: it trades on its Ekubo pool now", 409);

  // the chain's clock (the contract's), not this server's
  const now = await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).then((x) => Number(x.timestamp)).catch(() => Math.floor(Date.now() / 1000));
  let calls: SnCall[], out: bigint, fees: CurveTradePlan["fees"], completes = false;
  let premium: CurveTradePlan["premium"];
  let mwPlan: CurveTradePlan["maxWallet"];
  if (side === "buy") {
    const l = r.launch;
    const opening = sameAddress(taker, l.launcher) && now === l.createdAt;
    // v4: a premium-free payer pays no premium only when it sends its own transaction; the pad's quote views assume
    // that. `ownTx: false` (a paymaster / SNIP-9 group / router will carry the buy): quoted as a stranger (0x0 is never
    // on a list and never the launcher), so the floor holds whatever the chain charges.
    const v4Window = isCurveV4Pad(pad) && l.launchFeeBps > 0 && now < l.createdAt + l.launchFeeWindow && !opening;
    const ownTx = b.ownTx !== false;
    const listed = v4Window ? BigInt((await snCall(pad, "is_premium_exempt", [token, taker]))[0] ?? "0x0") !== 0n : false;
    const quoteAs = listed && !ownTx ? "0x0" : taker;
    // the pad's own quote for THIS buyer (anti-snipe premium included)
    const q = new Felts(await snCall(pad, "quote_buy_exact_in", [token, amount & ((1n << 128n) - 1n), amount >> 128n, quoteAs]));
    const tokens = q.u256(), curveCost = q.u256(), pf = q.u256(), cf = q.u256(), prem = q.u256(), total = q.u256();
    void curveCost; void total;
    if (tokens <= 0n) throw bad("too small to buy any tokens");
    if (v4Window) premium = { bps: listed && ownTx ? 0 : premiumBps(l.launchFeeBps, l.launchFeeWindow, l.createdAt, now), startBps: l.launchFeeBps, endsAt: l.createdAt + l.launchFeeWindow, now, listed, ownTx };
    if (l.allowlistWindow && now < l.createdAt + l.allowlistWindow && !opening) {
      const ok = BigInt((await snCall(pad, "is_allowlisted", [token, taker]))[0]) !== 0n;
      if (!ok) throw bad(`allowlist only for ${Math.ceil((l.createdAt + l.allowlistWindow - now) / 60)} more min: this wallet isn't on it`);
    }
    if (BigInt(l.maxBuyTokens) > 0n && now < l.createdAt + l.maxBuyWindow && !opening) {
      const bought = new Felts(await snCall(pad, "bought_in_window", [token, taker])).u256();
      const room = BigInt(l.maxBuyTokens) - bought;
      if (tokens > room) throw bad(`max buy per wallet during the launch window: ${(Number(room > 0n ? room : 0n) / 1e6).toLocaleString("en-US")} more tokens for this wallet`);
    }
    // v4: the tiered max wallet, from the pad's views and the taker's balance (never guessed): unread = no plan
    if (isCurveV4Pad(pad)) {
      const mw = await readMaxWallet(token, pad);
      if (mw === null) throw bad("couldn't read this token's max per wallet: try again in a moment", 503);
      if (mw) {
        const st = statusFromWire(mw.status);
        // every row between the confirmed tier and the pending one counts (audit L1)
        const eff = effectiveCap(st, now, rowsFromWire(mw.rows));
        if (eff.cap !== null || eff.txCap !== null) {
          const held = new Felts(await snCall(token, "balance_of", [taker])).u256();
          const room = buyRoom(eff.cap, eff.txCap, held)!;
          const walletRoom = roomUnder(eff.cap, held);
          const usedPrem = premium ? premium.bps : 0;
          const roomStrk = strkForTokens(curveState(r.curve), { protocolBps: l.protocolFeeBps, creatorBps: l.creatorFeeBps, premiumBps: usedPrem }, room, amount);
          // the percentages of the caps counted (the tier in force, or a stricter middle / pending row)
          const bps = eff.bps;
          const txBps = eff.txBps;
          mwPlan = {
            cap: String(eff.cap ?? 0n), txCap: String(eff.txCap ?? 0n), held: String(held), room: String(room), roomStrk: String(tokens > room ? roomStrk : amount),
            pct: pctOfBps(bps), txPct: pctOfBps(txBps), perBuy: eff.txCap !== null && (walletRoom === null || eff.txCap < walletRoom), over: tokens > room, tightening: eff.tightening, changesAt: eff.changesAt,
          };
        }
      }
    }
    out = tokens;
    fees = { protocol: String(pf), creator: String(cf), premium: String(prem) };
    completes = tokens === BigInt(r.curve.realTokenReserves);
    const min = (tokens * BigInt(10_000 - slip)) / 10_000n;
    calls = [approveCall(CURVE.quote, pad, amount), buyExactInCall(pad, token, amount, min, taker)];
  } else {
    const q = new Felts(await snCall(pad, "quote_sell", [token, amount & ((1n << 128n) - 1n), amount >> 128n]));
    q.u256();
    const gross = q.u256(), pf = q.u256(), cf = q.u256(), net = q.u256();
    void gross;
    if (net <= 0n) throw bad("too small to sell");
    out = net;
    fees = { protocol: String(pf), creator: String(cf), premium: "0" };
    const min = (net * BigInt(10_000 - slip)) / 10_000n;
    calls = [approveCall(token, pad, amount), sellCall(pad, token, amount, min)];
  }
  const minOut = (out * BigInt(10_000 - slip)) / 10_000n;
  // price impact: this fill vs a 1/1000 probe at the same spot
  const s = curveState(r.curve);
  const spot = Number(s.virtualQuoteReserves) / Number(s.virtualTokenReserves); // raw quote per raw token
  const fill = side === "buy" ? Number(amount) / Number(out) : Number(out) / Number(amount);
  const priceImpactPct = spot > 0 ? Math.round(Math.abs(fill / spot - 1) * 10_000) / 100 : undefined;
  let sim: CurveTradePlan["sim"] = { ok: true, simulated: false, feeStrk: 0 };
  if (mwPlan?.over) {
    // over the max per wallet: never signed (the pad would revert MAX_WALLET_EXCEEDED); no dry run needed
    sim = { ok: false, simulated: false, revertReason: mwPlan.perBuy
      ? `Max per buy ${mwPlan.txPct}: one buy can get up to ${tokens6(BigInt(mwPlan.room))} tokens.`
      : `Max per wallet ${mwPlan.pct}: this wallet can buy up to ${tokens6(BigInt(mwPlan.room))} more tokens.`, feeStrk: 0 };
  } else if ((await snNonce(taker)) !== null) {
    const x = await simulateCalls(taker, calls);
    sim = { ok: x.ok, simulated: true, revertReason: maxWalletRevertText(x.revertReason) ?? x.revertReason, feeStrk: Number(x.feeFri) / 1e18 };
    if (x.ok) {
      const got = tokenDeltas(x.events, taker).get(snAddress(side === "buy" ? token : CURVE.quote)) ?? 0n;
      if (side === "buy" && got < minOut) sim = { ...sim, ok: false, revertReason: "the dry run delivered less than the minimum" };
    }
  }
  return { route: "curve", calls, side, amountIn: String(amount), out: String(out), minOut: String(minOut), fees, priceImpactPct, completes, sim, ...(premium ? { premium } : {}), ...(mwPlan ? { maxWallet: mwPlan } : {}) };
}

// ── bundle buys (one payer, up to 200 recipients, chunked per transaction) ──────────────────
export interface BundlePlan {
  route: "curve" | "ekubo"; calls: SnCall[];
  /** this chunk's recipients, each with its quote and the floor the chain enforces */
  rows: { to: string; strk: string; tokens: string; minOut: string; pct: number }[];
  done: number; remaining: number; total: number; perTx: number;
  spend: string; premiumBps: number;
  /** v4 curve bundles only: the payer is on the launch's premium-free list and sends its own transaction (premium 0). */
  premiumExempt?: boolean;
  /** The app swap fee (0.3%) on this chunk: "top" = an extra STRK transfer ON TOP of the legs (curve
   *  bundles), "input" = taken out of each leg's STRK before its Ekubo swap. null = fee off or dust
   *  (then no fee call at all). */
  appFee: { bps: number; amount: string; to: string; on: "top" | "input" } | null;
  /** What this chunk costs the payer in STRK: the legs plus an on-top fee (gas aside). */
  cost: string;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number; l2Gas?: number; events?: number };
}

/** Dry run with the resources used (L2 gas, events): the measured per-transaction capacity. */
async function simulateMeasured(sender: string, calls: SnCall[]) {
  const s = await simulateCalls(sender, calls);
  return { ...s, eventCount: s.events.length };
}

/**
 * The NEXT chunk of a bundle buy, quoted against live state: `entries` is the whole list (≤ 200),
 * `done` how many already landed. Curve tokens: one buy_exact_in_bundle call (exact sequential
 * projection, each recipient its own floor). Graduated / Ekubo tokens: a swap + payout per
 * recipient through Ekubo's router (floors from a dry run of the chunk). Nothing is signed here.
 */
/** `o.holderAuth`: the payer's own wallet signature was verified for this request (app/api/starknet/curve x-sn-cond-auth).
 *  Only then does the $STARKPAD holder rate apply: a bundle's calls are not bound to `payer` (anyone can sign them and
 *  send the buys to their own wallets), so an unproven payer pays the normal rate (audit 2026-12-07 #2). */
export async function planBundle(b: Record<string, unknown>, o: { holderAuth?: boolean } = {}): Promise<BundlePlan> {
  const payer = snAddress(b.payer);
  if (!payer) throw bad("connect a Starknet wallet first");
  const token = snAddress(b.token);
  if (!token) throw bad("token required");
  const slip = b.slippageBps === undefined ? 300 : Number(b.slippageBps);
  if (!Number.isInteger(slip) || slip < 10 || slip > 2_000) throw bad("slippage: 0.1% to 20%");
  const list = Array.isArray(b.entries) ? b.entries : [];
  if (!list.length || list.length > MAX_BUNDLE_WALLETS) throw bad(`bundle: 1-${MAX_BUNDLE_WALLETS} wallets`);
  const entries = list.map((x) => {
    const o = x as { to?: unknown; strk?: unknown };
    const to = snAddress(o.to);
    if (!to) throw bad("a bundle wallet isn't a Starknet address");
    const strk = toRaw(o.strk);
    if (strk <= 0n) throw bad("every bundle wallet needs a STRK amount");
    return { to, strk };
  });
  const done = Math.max(0, Math.min(entries.length, Number(b.done) || 0));
  if (done >= entries.length) throw bad("every wallet of this bundle is filled");
  const anyLive = (await curveLive().catch(() => false)) || (await curveV2Live().catch(() => false)) || (await curveV3Live().catch(() => false)) || (await curveV4Live().catch(() => false));
  const r = anyLive ? await readCurve(token) : null;
  // staged launch access: the payer must be allowed to buy (the creator bundling his own wallets in the dev stage)
  if (r) await syncCurveStages([{ token, creator: r.launch.creator, createdAt: r.launch.createdAt }]).catch(() => {});
  { const why = await stageBuyRefusal(token, payer); if (why) throw bad(why, 403); }
  // (`ownTx: false`: the payer's transaction goes through a paymaster / SNIP-9: a v4 premium-free payer pays the premium)
  if (r && !r.curve.migrated) return planCurveBundle(payer, token, r, entries, done, slip, o.holderAuth === true, b.ownTx !== false);
  return planEkuboBundle(payer, token, entries, done, slip, o.holderAuth === true);
}

async function planCurveBundle(payer: string, token: string, r: NonNullable<Awaited<ReturnType<typeof readCurve>>>, entries: { to: string; strk: bigint }[], done: number, slip: number, holderOk = false, ownTx = true): Promise<BundlePlan> {
  const l = r.launch;
  const pad = r.pad;
  const now = await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).then((x) => Number(x.timestamp));
  // The next block is at least `now`: the launch-second exemption never applies to a later chunk.
  let prem = premiumBps(l.launchFeeBps, l.launchFeeWindow, l.createdAt, now + 1);
  // v4: the premium is the PAYER's (whoever the recipients are): 0 for a listed payer sending its own transaction
  const v4 = isCurveV4Pad(pad);
  let premiumExempt = false;
  if (v4 && prem > 0 && ownTx && BigInt((await snCall(pad, "is_premium_exempt", [token, payer]))[0] ?? "0x0") !== 0n) { prem = 0; premiumExempt = true; }
  if (l.allowlistWindow && now < l.createdAt + l.allowlistWindow && BigInt((await snCall(pad, "is_allowlisted", [token, payer]))[0]) === 0n)
    throw bad("this token is allowlist-only right now and your wallet isn't on the list");
  const chunk = entries.slice(done, done + CURVE_BUNDLE_PER_TX);
  let state = curveState(r.curve);
  const fees = { protocolBps: l.protocolFeeBps, creatorBps: l.creatorFeeBps, premiumBps: prem };
  const rows = chunk.map((e) => {
    const br = buyExactInBreakdown(state, e.strk, fees);
    if (br.tokens <= 0n) throw bad(`${e.to.slice(0, 10)}…: too small to get any tokens`);
    state = afterBuy(state, br);
    if (state.complete) throw bad("this bundle would buy the last curve tokens: graduation is a normal buy - bundle less");
    return { ...e, tokens: br.tokens, minOut: (br.tokens * BigInt(10_000 - slip)) / 10_000n };
  });
  const sum = rows.reduce((a, x) => a + x.tokens, 0n);
  // v4: every recipient's balance after its buys must fit the max per wallet (the pad checks each entry); unread = no plan
  if (v4) {
    const mw = await readMaxWallet(token, pad);
    if (mw === null) throw bad("couldn't read this token's max per wallet: try again in a moment", 503);
    if (mw) {
      const st = statusFromWire(mw.status);
      const eff = effectiveCap(st, now, rowsFromWire(mw.rows));
      if (eff.cap !== null || eff.txCap !== null) {
        const per = new Map<string, bigint>();
        for (const x of rows) per.set(snAddress(x.to), (per.get(snAddress(x.to)) ?? 0n) + x.tokens);
        // get_config: core, positions, token class, LP base fee, tick spacing, fee recipient (exempt), ...
        const feeTo = snAddress((await snCall(pad, "get_config"))[5] ?? "0x0");
        // max per buy: every entry is its own buy
        for (const x of rows) {
          if (eff.txCap !== null && x.tokens > eff.txCap && !sameAddress(snAddress(x.to), feeTo)) {
            throw bad(`max per buy ${pctOfBps(eff.txBps)}: one entry for ${snAddress(x.to).slice(0, 10)}… gets ${tokens6(x.tokens)} tokens, one buy can get up to ${tokens6(eff.txCap)}. Lower that entry's STRK or split it.`);
          }
        }
        for (const [to, add] of per) {
          if (eff.cap === null) break;
          if (sameAddress(to, feeTo)) continue;
          const held = new Felts(await snCall(token, "balance_of", [to])).u256();
          if (held + add > eff.cap) throw bad(`max per wallet ${pctOfBps(eff.bps)}: ${to.slice(0, 10)}… holds ${tokens6(held)} and can get up to ${tokens6(roomUnder(eff.cap, held)!)} more tokens, this bundle gives it ${tokens6(add)}. Lower that wallet's STRK.`);
        }
      }
    }
  }
  if (BigInt(l.maxBuyTokens) > 0n && now < l.createdAt + l.maxBuyWindow) {
    const bought = new Felts(await snCall(pad, "bought_in_window", [token, payer])).u256();
    if (bought + sum > BigInt(l.maxBuyTokens)) throw bad(`the launch's max buy counts every bundle buy against YOUR wallet (the payer): ${fmt6(BigInt(l.maxBuyTokens) - bought)} tokens left for ${Math.ceil((l.createdAt + l.maxBuyWindow - now) / 60)} more min`);
  }
  const spend = chunk.reduce((a, e) => a + e.strk, 0n);
  // A bundle is the app's product, not a trade on the pad by hand: it pays the app swap fee, ON TOP
  // of the legs (the pad approval stays exactly the legs), in the same multicall; none when 0.
  // the holder rate only for a payer proven by signature (planBundle): else the normal rate
  const appFee = holderOk ? await bundleAppFeeFor(spend, payer) : bundleAppFee(spend, payer);
  const calls = [approveCall(CURVE.quote, pad, spend), bundleCall(pad, token, rows.map((x) => ({ to: x.to, quoteIn: x.strk, minOut: x.minOut }))), ...(appFee ? [appFeeTransfer(appFee.to, appFee.amount)] : [])];
  let sim: BundlePlan["sim"] = { ok: true, simulated: false, feeStrk: 0 };
  if ((await snNonce(payer)) !== null) {
    const s = await simulateMeasured(payer, calls);
    sim = { ok: s.ok, simulated: true, revertReason: s.revertReason, feeStrk: Number(s.feeFri) / 1e18, events: s.eventCount };
    if (s.ok) for (const x of rows) {
      const got = tokenDeltas(s.events, x.to).get(token) ?? 0n;
      if (got < x.minOut) { sim = { ...sim, ok: false, revertReason: `the dry run delivered less than the floor to ${x.to.slice(0, 10)}…` }; break; }
    }
  }
  return {
    route: "curve", calls, rows: rows.map((x) => ({ to: x.to, strk: String(x.strk), tokens: String(x.tokens), minOut: String(x.minOut), pct: Number((x.tokens * 10_000n) / TOTAL_SUPPLY) / 100 })),
    done, remaining: entries.length - done - chunk.length, total: entries.length, perTx: CURVE_BUNDLE_PER_TX, spend: String(spend), premiumBps: prem,
    ...(v4 ? { premiumExempt } : {}),
    appFee: appFee ? { bps: appFee.bps, amount: String(appFee.amount), to: appFee.to, on: "top" } : null, cost: String(spend + (appFee?.amount ?? 0n)), sim,
  };
}

async function planEkuboBundle(payer: string, token: string, entries: { to: string; strk: bigint }[], done: number, slip: number, holderOk = false): Promise<BundlePlan> {
  const { EKUBO_BUNDLE_PER_TX } = await import("../../starknet/curvePad");
  const { swapCalls } = await import("../../starknet/ekubo");
  const { feeOf, swapFeeFor } = await import("./fees");
  const { getLaunch } = await import("./launches");
  const { bestEkuboPool } = await import("./swap");
  const chunk = entries.slice(done, done + EKUBO_BUNDLE_PER_TX);
  const spend = chunk.reduce((a, e) => a + e.strk, 0n);
  // The app swap fee (0.3%), on top of any on-chain platform fee the token pays in its pool: taken
  // from each leg's input; the transfer is exactly the legs' fees, so the chunk spends `spend`.
  const fee = await swapFeeFor([token], holderOk ? payer : undefined); // holder rate only for a proven payer (planBundle)
  const feeRaw = (e: bigint) => (fee.starknet ? feeOf(e, fee.bps) : 0n);
  const feeTotal = chunk.reduce((a, e) => a + feeRaw(e.strk), 0n);
  // the token's own pool: its pinned pool (lib/starknet/poolPolicy.json, live on chain: the ONLY pool its STARKPad trades
  // use), else a graduated curve's, a STARKPad launch's, else the best Ekubo pool
  const { activePolicy } = await import("./poolPolicy");
  const pin = await activePolicy(token).catch(() => null);
  if (pin && !sameAddress(pin.quote, CURVE.quote)) throw bad("this token trades through one pool only, and it is not paired with STRK: buy it from the swap box");
  const l = pin ? null : await getLaunch(token).catch(() => null);
  const key: PoolKey | null = pin ? pin.key : (await curvePoolFor(token, CURVE.quote)) ?? (l && sameAddress(l.quote, CURVE.quote) ? { ...l.pool, fee: BigInt(l.pool.fee) } : null) ?? (await bestEkuboPool(CURVE.quote, token, spend - feeRaw(spend)).catch(() => null))?.key ?? null;
  if (!key) throw bad("no Ekubo pool with STRK for this token");
  const build = (mins: bigint[]) => [
    ...(feeTotal > 0n ? [appFeeTransfer(fee.starknet, feeTotal)] : []),
    ...chunk.flatMap((e, i) => swapCalls({ key, tokenIn: CURVE.quote, tokenOut: token, amountIn: e.strk - feeRaw(e.strk), minOut: mins[i], recipient: e.to, refundIn: i === chunk.length - 1 })),
  ];
  // Floors from a dry run of the chunk at zero floors (the in-batch price walk is priced in).
  const probe = await simulateMeasured(payer, build(chunk.map(() => 0n)));
  if (!probe.ok) throw bad(`dry run failed: ${probe.revertReason ?? "unknown"}`);
  const fills = chunk.map((e) => tokenDeltas(probe.events, e.to).get(token) ?? 0n);
  if (fills.some((f) => f <= 0n)) throw bad("a wallet's buy fills nothing at this size");
  const mins = fills.map((f) => (f * BigInt(10_000 - slip)) / 10_000n);
  const calls = build(mins);
  const s = await simulateMeasured(payer, calls);
  return {
    route: "ekubo", calls, rows: chunk.map((e, i) => ({ to: e.to, strk: String(e.strk), tokens: String(fills[i]), minOut: String(mins[i]), pct: 0 })),
    done, remaining: entries.length - done - chunk.length, total: entries.length, perTx: EKUBO_BUNDLE_PER_TX, spend: String(spend), premiumBps: 0,
    appFee: feeTotal > 0n ? { bps: fee.bps, amount: String(feeTotal), to: fee.starknet, on: "input" } : null, cost: String(spend),
    sim: { ok: s.ok, simulated: true, revertReason: s.revertReason, feeStrk: Number(s.feeFri) / 1e18, events: s.eventCount },
  };
}
const u256Pair = (v: bigint): [string, string] => [hexFelt(v & ((1n << 128n) - 1n)), hexFelt(v >> 128n)];
/** The app fee's STRK transfer (the curve's quote token) to the fee wallet. */
function appFeeTransfer(to: string, amount: bigint): SnCall {
  return { contract_address: CURVE.quote, entry_point: "transfer", calldata: [hexFelt(BigInt(to)), ...u256Pair(amount)] };
}
const fmt6 = (raw: bigint) => (Number(raw > 0n ? raw : 0n) / 1e6).toLocaleString("en-US");

/** What a landed transaction delivered of `token` to each recipient (Transfer events in its receipt). */
export async function fillsOf(txHash: string, tokenIn: string): Promise<{ state: string; fills: Record<string, string> }> {
  const token = snAddress(tokenIn);
  const rc = await snRpc<{ execution_status?: string; events?: { from_address: string; keys: string[]; data: string[] }[] }>("starknet_getTransactionReceipt", { transaction_hash: hexFelt(BigInt(txHash)) });
  const T = BigInt(selector("Transfer"));
  const fills: Record<string, bigint> = {};
  for (const e of rc.events ?? []) {
    if (!sameAddress(e.from_address, token) || BigInt(e.keys[0]) !== T || e.keys.length !== 3) continue;
    const to = snAddress(e.keys[2]);
    if (!to) continue;
    fills[to] = (fills[to] ?? 0n) + fromU256(e.data[0], e.data[1]);
  }
  return { state: rc.execution_status ?? "", fills: Object.fromEntries(Object.entries(fills).map(([k, v]) => [k, String(v)])) };
}

// ── community snapshots, proofs and claims ──────────────────────────────────────────────────
export interface Snapshot { token: string; epoch: number; root: string; total: string; block: number; at: number; holders: { holder: string; weight: string; proof: string[] }[] }
const snapKey = (token: string, root: string) => `starknet:curve:snap:${snAddress(token)}:${BigInt(root).toString(16)}`;
/** Addresses never in a snapshot: the pad, Ekubo, routers/aggregators, STARKPad's lockers and
 *  vault, burn addresses. */
const excluded = () => [PAD, PAD_V2, PAD_V3, PAD_V4, EKUBO.core, EKUBO.positions, EKUBO.router, V2.avnuExchange, V2.vault, ...STARKPAD_LOCKERS, ...(V5 ? [V5.locker, V5.taxPool] : []), V2.taxPool, DEAD, "0x1"]
  .filter(Boolean).map((a) => BigInt(a));

/** Builds the next epoch's snapshot of current holders (weights = balances) and stores it with its
 *  proofs under its root. Public data: anyone may build one; only the pad owner can commit a root
 *  on chain, and proofs are only ever served for roots the chain holds. */
export async function buildSnapshot(tokenIn: string): Promise<Omit<Snapshot, "holders"> & { count: number; top: { holder: string; weight: string }[] }> {
  await needLive();
  const token = snAddress(tokenIn);
  const r = token ? await readCurve(token) : null;
  if (!r) throw bad("not a STARKPad bonding-curve token", 404);
  const idx = (await curveIndex()).find((e) => sameAddress(e.token, token));
  const { scanHolders } = await import("./tokens");
  const scan = await scanHolders(token, idx?.block ?? FIRST_BLOCK, 200_000);
  if (!scan.complete) throw bad("too many transfers to snapshot in one read", 503);
  const ex = new Set(excluded().map(String));
  // scanHolders keeps the top 100: re-read every holder for a full snapshot
  const all = await fullHolders(token, idx?.block ?? 0);
  const rows = all.filter((h) => !ex.has(String(BigInt(h.address))) && !sameAddress(h.address, token) && BigInt(h.raw) > 0n);
  if (!rows.length) throw bad("no holders to snapshot");
  const epoch = r.receivers.epoch + 1;
  const leaves = rows.map((h) => communityLeaf(token, epoch, h.address, BigInt(h.raw)));
  const { root, proofs } = merkle(leaves);
  const total = rows.reduce((a, h) => a + BigInt(h.raw), 0n);
  const snap: Snapshot = { token, epoch, root, total: String(total), block: scan.toBlock, at: Date.now(), holders: rows.map((h, i) => ({ holder: h.address, weight: h.raw, proof: proofs[i] })) };
  await kvSave(snapKey(token, root), snap);
  return { token, epoch, root, total: String(total), block: scan.toBlock, at: snap.at, count: rows.length, top: rows.slice(0, 10).map((h) => ({ holder: h.address, weight: h.raw })) };
}

async function fullHolders(token: string, fromBlock: number): Promise<{ address: string; raw: string }[]> {
  const bal = new Map<string, bigint>();
  let continuation: string | undefined;
  const T = hexFelt(BigInt(selector("Transfer")));
  do {
    const page = await snRpc<{ events: RawEvent[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { address: token, keys: [[T]], from_block: { block_number: Math.max(0, fromBlock) }, to_block: "latest", chunk_size: 1000, ...(continuation ? { continuation_token: continuation } : {}) },
    });
    for (const e of page.events) {
      if (e.keys.length !== 3 || e.data.length !== 2) continue;
      const amt = fromU256(e.data[0], e.data[1]);
      const f = snAddress(e.keys[1]), t = snAddress(e.keys[2]);
      if (f) bal.set(f, (bal.get(f) ?? 0n) - amt);
      if (t) bal.set(t, (bal.get(t) ?? 0n) + amt);
    }
    continuation = page.continuation_token;
  } while (continuation);
  return [...bal.entries()].filter(([, v]) => v > 0n).sort((a, b) => (b[1] > a[1] ? 1 : -1)).map(([address, v]) => ({ address, raw: String(v) }));
}

/** A stored snapshot for an on-chain root, re-verified (its leaves must hash to that root). */
async function snapshotFor(token: string, epoch: EpochInfo): Promise<Snapshot | null> {
  if (BigInt(epoch.root) === 0n) return null;
  const s = await kvLoad<Snapshot | null>(snapKey(token, epoch.root), null);
  if (!s || s.epoch !== epoch.epoch || String(BigInt(s.total)) !== epoch.totalWeight) return null;
  const { root } = merkle(s.holders.map((h) => communityLeaf(token, epoch.epoch, h.holder, BigInt(h.weight))));
  return BigInt(root) === BigInt(epoch.root) ? s : null;
}

/** The token's receivers, epochs and (with `holder`) that holder's claims per epoch. */
export async function communityInfo(tokenIn: string, holderIn?: string) {
  const token = snAddress(tokenIn);
  const r = token ? await readCurve(token) : null;
  if (!r) throw bad("not a STARKPad bonding-curve token", 404);
  const holder = holderIn ? snAddress(holderIn) : "";
  const epochs = await readEpochs(token, r.receivers.epoch, r.pad);
  const claims = holder
    ? (await Promise.all(epochs.map(async (e) => {
      const s = await snapshotFor(token, e);
      const row = s?.holders.find((h) => sameAddress(h.holder, holder));
      if (!row) return null;
      const claimable = new Felts(await snCall(r.pad, "claimable", [token, e.epoch, holder, BigInt(row.weight)])).u256();
      const claimed = new Felts(await snCall(r.pad, "claimed", [token, e.epoch, holder])).u256();
      return { epoch: e.epoch, weight: row.weight, sharePct: Number((BigInt(row.weight) * 1_000_000n) / BigInt(e.totalWeight)) / 10_000, claimable: String(claimable), claimed: String(claimed), proof: row.proof };
    }))).filter((x) => !!x)
    : [];
  return { token, receivers: r.receivers, migrated: r.curve.migrated, epochs: epochs.map((e) => ({ ...e, published: false })), claims, owner: CURVE.owner, pad: r.pad };
}

export async function planClaim(b: Record<string, unknown>) {
  await needLive();
  const holder = snAddress(b.holder);
  if (!holder) throw bad("connect a Starknet wallet first");
  const info = await communityInfo(String(b.token ?? ""), holder);
  const due = info.claims.filter((c) => c && BigInt(c.claimable) > 0n);
  if (!due.length) throw bad("nothing to claim for this wallet");
  const calls = due.map((c) => claimCall(info.pad, info.token, c!.epoch, holder, BigInt(c!.weight), c!.proof));
  const s = (await snNonce(holder)) !== null ? await simulateCalls(holder, calls) : null;
  return { calls, total: String(due.reduce((a, c) => a + BigInt(c!.claimable), 0n)), sim: s ? { ok: s.ok, simulated: true, revertReason: s.revertReason, feeStrk: Number(s.feeFri) / 1e18 } : { ok: true, simulated: false, feeStrk: 0 } };
}

/** The pad owner's tools (wallet or community receivers, collect): calls for the owner's wallet,
 *  dry-run as the owner. Refused for anyone else (the chain refuses them anyway). */
export async function planAdmin(b: Record<string, unknown>) {
  await needLive();
  if (b.op === "supply") return planSupplyBps(b);
  const sender = snAddress(b.sender);
  const token = snAddress(b.token);
  if (!sender || !token) throw bad("sender and token required");
  const r = await readCurve(token);
  if (!r) throw bad("not a STARKPad bonding-curve token", 404);
  const op = String(b.op ?? "");
  if (op === "collect") {
    if (!r.curve.migrated) throw bad("nothing to collect before graduation");
  } else {
    const owner = snAddress((await snCall(r.pad, "owner"))[0]);
    if (!sameAddress(owner, sender)) throw bad("only the platform owner can change receivers", 403);
  }
  let calls: SnCall[];
  let snapshot: Omit<Snapshot, "holders"> | null = null;
  if (op === "creator") {
    const to = snAddress(b.to);
    if (!to) throw bad("new creator: a Starknet address");
    calls = [adminSetCreatorCall(r.pad, token, to)];
  } else if (op === "lock") {
    const to = b.to ? snAddress(b.to) : "0x0";
    if (to === "") throw bad("beneficiary: a Starknet address, or empty to follow the creator");
    calls = [adminSetLockBeneficiaryCall(r.pad, token, to)];
  } else if (op === "community") {
    const creatorShare = b.creatorShare !== false, lpShare = b.lpShare !== false;
    if (!creatorShare && !lpShare) calls = [adminSetCommunityCall(r.pad, token, false, false, "0x0", 0n, 0)];
    else {
      const root = String(b.root ?? "");
      const s = root ? await kvLoad<Snapshot | null>(snapKey(token, root), null) : null;
      if (!s || s.epoch !== r.receivers.epoch + 1) throw bad("build a fresh snapshot first (it must be for the next epoch)");
      snapshot = { token, epoch: s.epoch, root: s.root, total: s.total, block: s.block, at: s.at };
      calls = [adminSetCommunityCall(r.pad, token, creatorShare, lpShare, s.root, BigInt(s.total), s.block)];
    }
  } else if (op === "collect") {
    calls = [collectLpFeesCall(r.pad, token)];
  } else throw bad("op: creator | lock | community | collect | supply");
  const sim = await simulateCalls(sender, calls).catch((e) => ({ ok: false, revertReason: String((e as Error).message), feeFri: 0n, events: [] }));
  return { calls, snapshot, sim: { ok: sim.ok, simulated: true, revertReason: sim.revertReason, feeStrk: Number(sim.feeFri) / 1e18 } };
}

/** v3 / v4 owner: the share of supply FUTURE launches pay the platform at create (0..1%; existing launches
 *  keep their stamp), on the pad new launches go to (v4 once live, else v3). Pad-wide, no token. Refused for
 *  anyone but that pad's owner, and off v3 / v4. */
async function planSupplyBps(b: Record<string, unknown>) {
  const sender = snAddress(b.sender);
  if (!sender) throw bad("sender required");
  const target = (await curveV4Live()) ? PAD_V4 : PAD_V3;
  if (!target || (target === PAD_V3 && !(await curveV3Live()))) throw bad("the platform supply share needs curve pad v3, which isn't live yet", 409);
  const bps = Number(b.bps);
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_PLATFORM_SUPPLY_BPS) throw bad(`platform supply: 0 to ${MAX_PLATFORM_SUPPLY_BPS} bps (0-1%)`);
  const owner = snAddress((await snCall(target, "owner"))[0]);
  if (!sameAddress(owner, sender)) throw bad("only the platform owner can set the platform supply share", 403);
  const calls = [setPlatformSupplyBpsCall(target, bps)];
  const sim = await simulateCalls(sender, calls).catch((e) => ({ ok: false, revertReason: String((e as Error).message), feeFri: 0n, events: [] }));
  return { calls, snapshot: null, current: await currentSupplyBps(target), next: bps, sim: { ok: sim.ok, simulated: true, revertReason: sim.revertReason, feeStrk: Number(sim.feeFri) / 1e18 } };
}

export const _test = { parseLaunch, parseCurve, parseReceivers, parseEpoch, Felts, planCurveBundle };
