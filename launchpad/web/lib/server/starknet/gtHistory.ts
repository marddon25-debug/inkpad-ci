import "server-only";
import { LruMap } from "@/lib/lruMap";
import { kvLoad, kvSave } from "../kv";
import { GT_OHLCV_TF, gtOhlcvPath, parseGtOhlcv, type OhlcvTf } from "../../terminalChains";

/**
 * A Starknet token's older candles from GeckoTerminal, fetched by the SERVER and kept in the shared
 * store: before our own first recorded fill, our candles are Ekubo's bucket VWAPs (flat, wicks
 * clamped), and the browser-side GT backfill failed whenever GT refused the visitor (429). Old
 * candles never change, so a stored answer is served for good and refreshed at most every 30 min,
 * in the background, through one throttled queue (GT allows ~30 requests a minute per IP).
 */
export interface GtCandle { time: number; open: number; high: number; low: number; close: number; volume: number }

const GT = "https://api.geckoterminal.com/api/v2";
const NET = "starknet-alpha";
const REFRESH_MS = 30 * 60_000;
const GAP_MS = 2_500;

const mem = new LruMap<string, { at: number; v: GtCandle[] }>(1000); // bounded, LRU (2026-12-07 perf audit)
const poolMem = new LruMap<string, { at: number; pool: string | null }>(2000); // bounded, LRU (2026-12-07 perf audit)
let chain: Promise<unknown> = Promise.resolve();
let queued = 0;

/** One GT request at a time, GAP_MS apart; a long queue drops new work (the stored answer stands). */
let pausedUntil = 0;
function gtGet(path: string): Promise<unknown | null> {
  // GT refuses this server's IP in bursts (429 even on single requests): after a refusal nothing is asked for 10
  // minutes; the stored candles stand and the Ekubo history + on-chain fills draw the chart meanwhile.
  if (queued > 20 || Date.now() < pausedUntil) return Promise.resolve(null);
  queued++;
  const run = chain.then(async () => {
    try {
      const r = await fetch(`${GT}${path}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (r?.status === 429) pausedUntil = Date.now() + 10 * 60_000;
      return r?.ok ? await r.json().catch(() => null) : null;
    } finally {
      await new Promise((res) => setTimeout(res, GAP_MS));
      queued--;
    }
  });
  chain = run.catch(() => null);
  return run;
}

/** GT's id of the token's deepest pool (kept a day). */
async function gtPool(token: string): Promise<string | null> {
  const hit = poolMem.get(token);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.pool;
  const key = `starknet:gtpool:v1:${token}`;
  const stored = hit ? null : await kvLoad<{ at: number; pool: string | null } | null>(key, null).catch(() => null);
  if (stored && Date.now() - stored.at < 86_400_000) {
    poolMem.set(token, stored);
    return stored.pool;
  }
  const j = (await gtGet(`/networks/${NET}/tokens/${token}/pools?page=1`)) as { data?: { attributes?: { address?: string; reserve_in_usd?: string } }[] } | null;
  if (!j?.data) return stored?.pool ?? hit?.pool ?? null;
  const best = [...j.data].sort((a, b) => Number(b.attributes?.reserve_in_usd ?? 0) - Number(a.attributes?.reserve_in_usd ?? 0))[0];
  const v = { at: Date.now(), pool: best?.attributes?.address ?? null };
  poolMem.set(token, v);
  void kvSave(key, v).catch(() => {});
  return v.pool;
}

const refreshing = new Set<string>();
async function refresh(token: string, tf: OhlcvTf, k: string): Promise<GtCandle[] | null> {
  const pool = await gtPool(token);
  if (!pool) return null;
  const list = parseGtOhlcv(await gtGet(gtOhlcvPath(NET, pool, token, tf, 1000)));
  const step = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 }[tf];
  if (!list?.length || !list.every((c) => c.time % step === 0)) return null;
  const v = { at: Date.now(), v: list };
  mem.set(k, v);
  void kvSave(`starknet:gthist:v1:${k}`, v).catch(() => {});
  return list;
}

/** Stored GT candles at once (never waits on GT unless nothing is stored, then at most `waitMs`). */
export async function gtHistory(token: string, tf: OhlcvTf, waitMs = 1_200): Promise<GtCandle[]> {
  if (!(tf in GT_OHLCV_TF)) return [];
  const k = `${token}:${tf}`;
  let hit = mem.get(k);
  if (!hit) {
    const stored = await Promise.race([kvLoad<{ at: number; v: GtCandle[] } | null>(`starknet:gthist:v1:${k}`, null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
    if (stored?.v?.length) mem.set(k, (hit = stored));
  }
  if (hit && Date.now() - hit.at < REFRESH_MS) return hit.v;
  let p: Promise<GtCandle[] | null> | null = null;
  if (!refreshing.has(k)) {
    refreshing.add(k);
    p = refresh(token, tf, k).catch(() => null).finally(() => refreshing.delete(k));
  }
  if (hit) return hit.v;
  if (!p) return [];
  return (await Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), waitMs))])) ?? [];
}

/** GT's candles in front of ours: every bucket before our first fill comes from GT where GT has it
 *  (real wicks from every swap), ours elsewhere; one continuous series sorted by time. */
export function withGtHistory<C extends GtCandle>(ours: C[], gt: GtCandle[], fillFrom: number, step: number): C[] {
  if (!gt.length) return ours;
  const edge = Number.isFinite(fillFrom) ? Math.floor(fillFrom / step) * step : Infinity;
  const g = new Map(gt.filter((c) => c.time < edge && c.close > 0).map((c) => [c.time, c]));
  if (!g.size) return ours;
  const kept = ours.filter((c) => !(c.time < edge && g.has(c.time)));
  return [...([...g.values()] as C[]), ...kept].sort((a, b) => a.time - b.time);
}
