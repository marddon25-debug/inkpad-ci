import "server-only";
import { LruMap } from "@/lib/lruMap";
import { kvLoad, kvSave } from "../kv";
import { fromU256, sameAddress, snAddress } from "../../starknet/encode";
import { EKUBO } from "../../starknet/constants";
import { V2 } from "../../starknet/v2";
import { snCall } from "./rpc";
import { tokenMeta } from "./tokens";

/**
 * StarkPadVault reads: a wallet's locks (tokens and LP positions) and its Ekubo LP positions
 * that could be locked, and the locks on a token (for its page). Nothing here signs anything.
 */
export interface VaultLock {
  id: number;
  kind: "token" | "nft";
  asset: string;
  amount: string; // raw amount, or the NFT id
  owner: string;
  lockedAt: number;
  unlockAt: number;
  withdrawn: boolean;
  token?: { symbol: string; decimals: number };
  position?: LpPosition;
}
export interface LpPosition {
  id: string;
  poolKey: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string };
  bounds: { lower: number; upper: number };
  symbols: [string, string];
  feePct: number;
  liquidity: string;
}

const SN_CHAIN = "23448594291968334";
const sym = async (a: string) => (await tokenMeta(a).catch(() => null))?.symbol ?? a.slice(0, 6);

async function readLock(id: number): Promise<VaultLock> {
  // Lock: kind u8, asset, amount u256, owner, locked_at, unlock_at, withdrawn
  const r = await snCall(V2.vault, "lock", [id]);
  const kind = Number(BigInt(r[0])) === 0 ? "token" : "nft";
  const asset = snAddress(r[1]);
  const l: VaultLock = { id, kind, asset, amount: String(fromU256(r[2], r[3])), owner: snAddress(r[4]), lockedAt: Number(BigInt(r[5])), unlockAt: Number(BigInt(r[6])), withdrawn: BigInt(r[7]) !== 0n };
  if (kind === "token") {
    const m = await tokenMeta(asset).catch(() => null);
    if (m) l.token = { symbol: m.symbol, decimals: m.decimals };
  }
  return l;
}

/** A wallet's Ekubo positions (Ekubo's own index of owners), with pool key and range. The index
 *  is paged (50 a page by default): every page is read, 100 at a time, up to 2,000 positions. */
type EkPos = { id: string; positions_address: string; pool_key: { token0: string; token1: string; fee: string; tick_spacing: string; extension: string }; bounds: { lower: number; upper: number }; liquidity: string };
// Ekubo's index answers 429 ("Your IP has been temporarily blocked") when asked too often: after one, nobody here
// asks it again for EKUBO_BACKOFF_MS, and one owner's pages are reused for EKUBO_FRESH_MS (the page polls every minute).
const EKUBO_BACKOFF_MS = 120_000;
const EKUBO_FRESH_MS = 45_000;
let ekuboBlockedUntil = 0;
const ekuboPages = new LruMap<string, { at: number; rows: EkPos[] }>(500);
const ekuboBusy = () => Object.assign(new Error("couldn't read your LP positions right now"), { status: 503, expose: true });

export async function lpPositions(owner: string, opts: { withEmpty?: boolean; max?: number; only?: Set<string> } = {}): Promise<LpPosition[]> {
  const key = snAddress(owner);
  const hit = ekuboPages.get(key);
  const all: EkPos[] = hit && Date.now() - hit.at < EKUBO_FRESH_MS ? hit.rows : [];
  if (!(hit && Date.now() - hit.at < EKUBO_FRESH_MS)) {
  if (Date.now() < ekuboBlockedUntil) throw ekuboBusy();
  for (let page = 1; page <= 20; page++) {
    const r = await fetch(`https://prod-api.ekubo.org/positions/${snAddress(owner)}?chainId=${SN_CHAIN}&pageSize=100&page=${page}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) {
      if (r.status === 429) ekuboBlockedUntil = Date.now() + EKUBO_BACKOFF_MS;
      if (page === 1) throw ekuboBusy();
      break;
    }
    const j = (await r.json()) as { data?: EkPos[]; pagination?: { totalPages?: number } };
    all.push(...(j.data ?? []));
    if (!j.data?.length || page >= (j.pagination?.totalPages ?? 1)) break;
  }
  ekuboPages.set(key, { at: Date.now(), rows: all });
  }
  const rows = all.filter((p) => sameAddress(p.positions_address, EKUBO.positions) && (opts.withEmpty || BigInt(p.liquidity || "0") > 0n) && (!opts.only || opts.only.has(String(BigInt(p.id))))).slice(0, opts.max ?? 200);
  return Promise.all(rows.map(async (p) => ({
    id: String(BigInt(p.id)),
    poolKey: { token0: snAddress(p.pool_key.token0), token1: snAddress(p.pool_key.token1), fee: String(BigInt(p.pool_key.fee)), tickSpacing: Number(BigInt(p.pool_key.tick_spacing)), extension: snAddress(p.pool_key.extension) || "0x0" },
    bounds: { lower: p.bounds.lower, upper: p.bounds.upper },
    symbols: [await sym(p.pool_key.token0), await sym(p.pool_key.token1)] as [string, string],
    feePct: Number((BigInt(p.pool_key.fee) * 1_000_000n) >> 128n) / 10_000,
    liquidity: p.liquidity,
  })));
}

const posCache = new LruMap<string, LpPosition>(5000); // bounded, LRU (2026-12-07 perf audit)
// A locked position's pool key and range never change, so they are kept on disk: the "Collect fees" button needs them,
// and keeping them only in memory hid that button after every restart whenever Ekubo's index was refusing us (429).
const POS_KV = "starknet:lp-positions:v1";
let posLoaded: Promise<void> | null = null;
const loadPositions = () => (posLoaded ??= kvLoad<Record<string, LpPosition>>(POS_KV, {})
  .then((saved) => { for (const [id, p] of Object.entries(saved ?? {})) if (!posCache.has(id)) posCache.set(id, p); })
  .catch(() => { posLoaded = null; }));
let posSaving: Promise<void> = Promise.resolve();
function savePositions(found: LpPosition[]): void {
  if (!found.length) return;
  posSaving = posSaving.then(async () => {
    const saved = await kvLoad<Record<string, LpPosition>>(POS_KV, {});
    for (const p of found) saved[p.id] = p;
    await kvSave(POS_KV, saved);
  }).catch(() => {});
}
export async function locksOf(owner: string): Promise<VaultLock[]> {
  const o = snAddress(owner);
  // Locks the wallet made itself (nobody else can add to that list), then the newest 100 that
  // others made for it or handed to it.
  const [own, giftsN] = await Promise.all([snCall(V2.vault, "locks_of", [o]), snCall(V2.vault, "gift_count", [o])]);
  const n = Number(BigInt(giftsN[0]));
  const gifts = n ? await snCall(V2.vault, "gifts_of", [o, Math.max(0, n - 100), 100]) : ["0x0"];
  const ids = [...own.slice(1), ...gifts.slice(1)].map((x) => Number(BigInt(x)));
  const all: VaultLock[] = [];
  const uniq = [...new Set(ids)].reverse().slice(0, 300);
  for (let i = 0; i < uniq.length; i += 25) all.push(...(await Promise.all(uniq.slice(i, i + 25).map(readLock))));
  const locks = all;
  // A lock handed on stays in the old owner's index: only what they own now.
  const mine = locks.filter((l) => sameAddress(l.owner, owner));
  // LP locks: the position's pool and range, from Ekubo's index of the vault's positions.
  if (mine.some((l) => l.kind === "nft" && sameAddress(l.asset, EKUBO.positionsNft))) {
    await loadPositions();
    const want = new Set(mine.filter((l) => l.kind === "nft" && !posCache.has(String(BigInt(l.amount)))).map((l) => String(BigInt(l.amount))));
    const held = want.size ? await lpPositions(V2.vault, { withEmpty: true, max: 2000, only: want }).catch(() => []) : [];
    for (const p of held) posCache.set(p.id, p);
    savePositions(held);
    for (const l of mine) if (l.kind === "nft") l.position = posCache.get(String(BigInt(l.amount)));
  }
  return mine;
}

/** Locks on one token (its page): the ones still locked (date ahead, not withdrawn), newest 400
 *  read, dust (under 0.001% of the supply) left out so 1-wei locks can't crowd out real ones. */
const assetCache = new Map<string, { at: number; v: { locks: VaultLock[]; lockedRaw: string } }>();
export async function locksOnAsset(asset: string): Promise<{ locks: VaultLock[]; lockedRaw: string }> {
  const a = snAddress(asset);
  const hit = assetCache.get(a);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const [cnt, total] = await Promise.all([snCall(V2.vault, "asset_lock_count", [a]), snCall(V2.vault, "locked_total", [a])]);
  const c = Number(BigInt(cnt[0]));
  const recent = c ? (await snCall(V2.vault, "locks_of_asset", [a, Math.max(0, c - 400), 400])).slice(1).map((x) => Number(BigInt(x))) : [];
  const read: VaultLock[] = [];
  for (let i = 0; i < recent.length; i += 25) read.push(...(await Promise.all(recent.slice(i, i + 25).map(readLock))));
  const supply = await snCall(a, "total_supply").then((r) => fromU256(r[0], r[1])).catch(() => 0n);
  const now = Math.floor(Date.now() / 1000);
  const locks = read.filter((l) => !l.withdrawn && l.unlockAt > now && (l.kind !== "token" || !supply || BigInt(l.amount) * 100_000n >= supply));
  // The amount comes from the vault's own running total (spam can't hide it); the list is what
  // can be shown. (Includes locks past their date not yet withdrawn: still in the vault.)
  const v = { locks, lockedRaw: String(fromU256(total[0], total[1])) };
  assetCache.set(a, { at: Date.now(), v });
  if (assetCache.size > 500) assetCache.delete(assetCache.keys().next().value!);
  return v;
}
