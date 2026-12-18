import "server-only";
import fs from "node:fs";
import path from "node:path";
import { KV_ENABLED, kvLoadMany, kvRead } from "./kv";
import { storeInfo, storeReady } from "./tradeStore";
import { visitStats } from "./visits";
import { LAUNCH_QUOTES } from "../starknet/constants";
import { STARKPAD_TOKEN } from "../starknet/featuredScrub";
import {
  TRADE_STATS_WORKER, TRADE_USD_MAX, summarizeLaunches, summarizePoints, summarizeReferrals, summarizeStockOrders,
  type OwnerStats, type TradeStats,
} from "../ownerStats";

/**
 * THE OWNER DASHBOARD'S ONE READ (GET /api/owner/stats). Rules (owner 2026-12-15, after the quote incident):
 *   - computed ON REQUEST only: nothing at boot, no timer, nothing warms it;
 *   - one answer is kept OWNER_STATS_TTL_MS (10 minutes) and concurrent callers share one computation;
 *   - the trade index is read in a WORKER THREAD on its own READ-ONLY connection (node:sqlite is synchronous: a 30-day
 *     read on the serving thread would hold every request), with a time budget and a hard timeout;
 *   - only stored data: the trade index, the visit counts, three KV blobs, the stock order rows. No RPC, no HTTP, no chain scan.
 * A part that cannot be read is null (the page prints "-") with a line in `notes`.
 */
export const OWNER_STATS_TTL_MS = 10 * 60_000;
const WORKER_TIMEOUT_MS = 25_000;
const POINTS_KEY = "starknet:points:v1", REFERRALS_KEY = "starknet:referrals:v1", LAUNCH_INDEX_KEY = "starknet:launches:index:v2";
const STOCK_ORDERS_MAX = 2_000;

const g = globalThis as unknown as { __ownerStats?: { at: number; v: OwnerStats | null; run: Promise<OwnerStats> | null } };
const memo = () => (g.__ownerStats ??= { at: 0, v: null, run: null });

interface WorkerLike { on(e: string, f: (x: unknown) => void): void; terminate(): Promise<number> }
/** Runs the trade-index read (lib/ownerStats.ts TRADE_STATS_WORKER) in a worker thread; never throws. */
export function runTradeStats(file: string, nowSec: number, ours: string[]): Promise<TradeStats | null> {
  return new Promise((resolve) => {
    let done = false;
    const end = (v: TradeStats | null) => { if (!done) { done = true; resolve(v); } };
    try {
      const p = process as unknown as { getBuiltinModule?: (id: string) => unknown };
      const wt = p.getBuiltinModule?.("node:worker_threads") as { Worker: new (code: string, o: object) => WorkerLike } | undefined;
      if (!wt) return end(null);
      const w = new wt.Worker(TRADE_STATS_WORKER, {
        eval: true,
        workerData: { path: file, now: nowSec, ours, maxUsd: TRADE_USD_MAX, budgetMs: 15_000, maxStreams: 3_000 },
        resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
      const timer = setTimeout(() => { void w.terminate().catch(() => {}); end(null); }, WORKER_TIMEOUT_MS);
      w.on("message", (m) => { clearTimeout(timer); end(m && typeof m === "object" ? (m as TradeStats) : null); void w.terminate().catch(() => {}); });
      w.on("error", () => { clearTimeout(timer); end(null); });
      w.on("exit", () => { clearTimeout(timer); end(null); });
    } catch {
      end(null);
    }
  });
}

/** The stock order rows. The store has no list command, so they are listed only on the file store (this host). */
async function stockOrders(notes: string[]): Promise<unknown[] | null> {
  if (KV_ENABLED) { notes.push("Stock orders: not listed on this store."); return null; }
  try {
    const dir = path.join(/*turbopackIgnore: true*/ process.cwd(), ".data");
    const names = (await fs.promises.readdir(dir)).filter((n) => /^snb:order:0x[0-9a-f]+\.json$/.test(n));
    const keys = names.slice(-STOCK_ORDERS_MAX).map((n) => n.slice(0, -5));
    if (names.length > keys.length) notes.push(`Stock orders: the newest ${STOCK_ORDERS_MAX} of ${names.length} rows.`);
    const rows = keys.length ? await kvLoadMany<unknown>(keys, null) : [];
    return rows.filter(Boolean);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    notes.push("Stock orders: the store did not answer.");
    return null;
  }
}

async function blob<T>(key: string, label: string, notes: string[]): Promise<T | null> {
  try {
    const r = await kvRead<T | null>(key, null);
    if (!r.read) { notes.push(`${label}: the store did not answer.`); return null; }
    return r.v;
  } catch {
    notes.push(`${label}: the store did not answer.`);
    return null;
  }
}

async function compute(now: number): Promise<OwnerStats> {
  const notes: string[] = [];
  let trades: TradeStats | null = null;
  if (!storeReady()) notes.push("Trade index: not available on this server.");
  else {
    trades = await runTradeStats(storeInfo().path, Math.floor(now / 1000), [STARKPAD_TOKEN]);
    if (!trades) notes.push("Trade index: the read did not finish in time.");
    else if (!trades.ok) { notes.push(`Trade index: ${trades.error ?? "read failed"}.`); trades = null; }
    else if (trades.partial) notes.push("Trade index: the read stopped at its time budget, so the sums cover the most recently active tokens only.");
  }
  let visits: OwnerStats["visits"] = null;
  try { visits = visitStats(now); } catch { /* unread: "-" */ }
  if (!visits) notes.push("Visitors and wallets: nothing counted yet (counting starts with the first visit after the release), or the counter is off.");
  const [pts, refs, idx, orders] = await Promise.all([
    blob<unknown>(POINTS_KEY, "Points ledger", notes),
    blob<unknown>(REFERRALS_KEY, "Referral ledger", notes),
    blob<unknown>(LAUNCH_INDEX_KEY, "Launch index", notes),
    stockOrders(notes),
  ]);
  return {
    at: now, ttlMs: OWNER_STATS_TTL_MS, visits, trades,
    points: summarizePoints(pts, now),
    referrals: summarizeReferrals(refs, LAUNCH_QUOTES),
    launches: summarizeLaunches(idx, now),
    stocks: orders ? summarizeStockOrders(orders, now) : null,
    notes,
  };
}

/** The dashboard's numbers: the kept answer while it is younger than the TTL, else one shared fresh computation. */
export function ownerStats(now = Date.now()): Promise<OwnerStats> {
  const m = memo();
  if (m.v && now - m.at < OWNER_STATS_TTL_MS) return Promise.resolve(m.v);
  if (m.run) return m.run;
  m.run = compute(now).then((v) => { m.v = v; m.at = now; return v; }).finally(() => { m.run = null; });
  return m.run;
}
