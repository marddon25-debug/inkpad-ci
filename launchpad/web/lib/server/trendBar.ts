import "server-only";
import { discoverAnswer, type DiscoverToken } from "./discover";
import { scamAddresses } from "./scanner";
import { swrCache } from "./cache";
import { kvLoad, kvSave } from "./kv";
import {
  dedupeByTicker, excludeReason, isRising, momentumOf, pruneHistory, rankKey,
  type BarWindow, type Sample,
} from "../trendBar";

// The trending bar under the nav: every chain's launches ranked together off the shared Discover
// answer (already one server read for every visitor - this adds no RPC per viewer), with
// momentum from a server-side score/price history. Pure ranking rules live in lib/trendBar.ts.

export interface BarItem {
  id: string; // chain:address
  chain: string;
  address: string;
  symbol: string;
  name: string;
  logo: string;
  href: string;
  priceUsd: number;
  /** USD market cap (0 = unread), shown when the window has no price change yet. */
  mcapUsd: number;
  score: number | null;
  why: string;
  isNew: boolean;
  graduated: boolean;
  /** Same-ticker copies on other contracts that this entry absorbed. */
  copies: number;
  /** Up to 16 points of the recent price line. */
  spark: number[];
  /** Per window: price change %, score gain, rising (null = not measurable yet). */
  w: Record<BarWindow, { pct: number | null; gain: number | null; rising: boolean }>;
}

export interface BarResult {
  at: number;
  items: BarItem[];
  /** Ranked ids per window (each list already de-duplicated by ticker). */
  order: Record<BarWindow, string[]>;
  /** Chains that have at least one ranked item, for the filter. */
  chains: string[];
  /** Tokens kept off for honeypot/rug signs, by reason (counts only). */
  excluded: Record<string, number>;
}

const WINDOWS: BarWindow[] = ["5m", "1h", "24h"];
const PER_WINDOW = 40;
const SAMPLE_EVERY_S = 60;
const HIST_KEY = "trendbar:hist:v1";
const HIST_MAX_TOKENS = 400;

// token id -> samples. Process memory, snapshotted to KV so a deploy does not reset momentum.
const hist = new Map<string, Sample[]>();
let histLoaded = false;
let lastSave = 0;

async function loadHistory() {
  if (histLoaded) return;
  histLoaded = true;
  const snap = await kvLoad<Record<string, Sample[]>>(HIST_KEY, {}).catch(() => ({}) as Record<string, Sample[]>);
  for (const [k, v] of Object.entries(snap ?? {})) if (Array.isArray(v) && !hist.has(k)) hist.set(k, v);
}

function record(id: string, now: number, s: number | null, p: number) {
  const h = hist.get(id) ?? [];
  const last = h[h.length - 1];
  if (!last || now - last.t >= SAMPLE_EVERY_S) h.push({ t: now, s, p });
  hist.set(id, pruneHistory(h, now));
}

async function maybeSave(now: number) {
  if (now - lastSave < 300) return;
  lastSave = now;
  // the most recently sampled tokens only, so the snapshot stays small
  const keep = [...hist.entries()].sort((a, b) => (b[1].at(-1)?.t ?? 0) - (a[1].at(-1)?.t ?? 0)).slice(0, HIST_MAX_TOKENS);
  const kept = new Set(keep.map(([k]) => k));
  for (const k of [...hist.keys()]) if (!kept.has(k)) hist.delete(k);
  await kvSave(HIST_KEY, Object.fromEntries(keep)).catch(() => {});
}

function downsample(xs: number[], n: number): number[] {
  const v = xs.filter((x) => Number.isFinite(x) && x > 0);
  if (v.length <= n) return v;
  return Array.from({ length: n }, (_, i) => v[Math.round((i * (v.length - 1)) / (n - 1))]);
}

async function build(): Promise<BarResult> {
  await loadHistory();
  const [feed, scam] = await Promise.all([discoverAnswer(), scamAddresses().catch(() => new Set<string>())]);
  const now = Math.floor(Date.now() / 1000);
  const excluded: Record<string, number> = {};
  const rows: { t: DiscoverToken; item: BarItem; keys: Record<BarWindow, number> }[] = [];

  for (const t of feed.tokens) {
    const id = `${t.chain}:${t.address.toLowerCase()}`;
    const score = t.trend?.score ?? null;
    const price = Number.isFinite(t.priceUsd) && t.priceUsd > 0 ? t.priceUsd : 0;
    record(id, now, score, price);
    const reason = excludeReason({
      blocklisted: scam.has(t.address.toLowerCase()) || (!!t.creator && scam.has(t.creator.toLowerCase())),
      taxBps: Number(t.taxBps) || 0,
      devSoldPct: t.stats?.devSold ? t.stats.devSold.pctSupply : null,
      liquidityUsd: t.stats?.liquidityUsd ?? null,
      mcapUsd: Number(t.mcapUsd) || 0,
      onCurve: t.mode === "CURVE" && !t.graduated,
    });
    if (reason) { excluded[reason] = (excluded[reason] ?? 0) + 1; continue; }
    // Unscored (stats not read yet) stays listed but always ranks after every scored token, so
    // a cold server shows the launches it has instead of an empty strip.
    const h = hist.get(id) ?? [];
    const w = {} as BarItem["w"];
    const keys = {} as Record<BarWindow, number>;
    for (const win of WINDOWS) {
      const m = momentumOf(h, now, win, { s: score, p: price });
      w[win] = { pct: m.pricePct === null ? null : Math.round(m.pricePct * 10) / 10, gain: m.scoreGain, rising: isRising(score, m) };
      keys[win] = rankKey(score, m, win);
    }
    const created = t.createdAt || t.stats?.createdAt || 0;
    rows.push({
      t,
      keys,
      item: {
        id, chain: t.chain, address: t.address, symbol: t.symbol, name: t.name, logo: t.logo, href: t.href,
        priceUsd: price, mcapUsd: t.stats?.quoteUsd && Number.isFinite(t.mcapUsd) && t.mcapUsd > 0 ? t.mcapUsd : 0, score, why: t.trend?.why ?? "",
        isNew: created > 0 && now - created < 86_400, graduated: !!t.graduated, copies: 0,
        spark: downsample(t.spark ?? [], 16), w,
      },
    });
  }

  const order = {} as BarResult["order"];
  const used = new Map<string, BarItem>();
  for (const win of WINDOWS) {
    const ranked = [...rows].sort((a, b) =>
      (b.keys[win] === a.keys[win] ? 0 : b.keys[win] > a.keys[win] ? 1 : -1) || (Number(b.t.mcapUsd) || 0) - (Number(a.t.mcapUsd) || 0) || b.item.id.localeCompare(a.item.id));
    const deduped = dedupeByTicker(ranked.map((r) => ({ symbol: r.item.symbol, createdAt: r.t.createdAt || 0, key: r.keys[win], item: r.item })))
      .slice(0, PER_WINDOW);
    order[win] = deduped.map((d) => d.item.id);
    for (const d of deduped) used.set(d.item.id, { ...d.item, copies: Math.max(used.get(d.item.id)?.copies ?? 0, d.copies) });
  }
  void maybeSave(now);
  const items = [...used.values()];
  return { at: Date.now(), items, order, chains: [...new Set(items.map((i) => i.chain))].sort(), excluded };
}

// One answer for every visitor: fresh 15 s, served stale up to 2 min while one refresh runs.
const cached = swrCache<[], BarResult>(() => build(), { fresh: 15_000, stale: 120_000, max: 1, serveStaleOnError: true });

export function trendBar(): Promise<BarResult> {
  return cached("all");
}
