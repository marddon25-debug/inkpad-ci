// Live price ticks (lib/starknet/priceBus.ts, pushed by /api/starknet/prices/stream) laid over what a page last polled.
// A tick wins only when it is at least as new as the polled figure (its last landed trade is not older), so a slow
// poll never undoes a push and a stale push never undoes a fresh poll. Pure: scripts/sn-price-bus.test.mjs.
import type { PriceTick } from "./priceBus";

export const liveKey = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };

type Card = { token: string; mcapUsd: number | null; ch24h: number | null; lastTradeAt: number | null };

/** The card with the tick's market cap, 24 h change and last trade, when the tick is not older than the card. */
export function applyTick<T extends Card>(i: T, x: PriceTick | undefined): T {
  if (!x) return i;
  if (i.lastTradeAt && x.at && x.at < i.lastTradeAt) return i;
  const mcapUsd = x.m > 0 ? x.m : i.mcapUsd;
  const ch24h = x.c !== null && Number.isFinite(x.c) ? x.c : i.ch24h;
  const lastTradeAt = x.at ? Math.max(x.at, i.lastTradeAt ?? 0) : i.lastTradeAt;
  if (mcapUsd === i.mcapUsd && ch24h === i.ch24h && lastTradeAt === i.lastTradeAt) return i;
  return { ...i, mcapUsd, ch24h, lastTradeAt };
}

/** Every card through applyTick; the same array back when nothing changed (no re-render). */
export function applyTicks<T extends Card>(items: readonly T[] | null, get: (key: string) => PriceTick | undefined): T[] | null {
  if (!items) return null;
  let changed = false;
  const out = items.map((i) => { const n = applyTick(i, get(liveKey(i.token))); if (n !== i) changed = true; return n; });
  return changed ? out : (items as T[]);
}

/** A price / market cap header: the tick's figures when they are not older than the polled ones (`polledAt` = the
 *  polled read's newest landed trade, unix s; 0 = unknown, the tick wins). */
export function liveFigures(polled: { priceUsd: number; mcapUsd: number }, polledAt: number, x: PriceTick | undefined): { priceUsd: number; mcapUsd: number; live: boolean } {
  if (!x || !(x.p > 0) || (polledAt && x.at && x.at < polledAt)) return { ...polled, live: false };
  return { priceUsd: x.p, mcapUsd: x.m > 0 ? x.m : polled.mcapUsd, live: true };
}

/** How far before the stats' own read a fill may have landed and still not be in them: a trade's block timestamp is
 *  up to ~6 s older than the moment "latest" first shows its block (measured p50 6.4 s on publicnode). */
export const FILL_MARGIN_MS = 8_000;
/** Stored stats with the newest landed fill's after-trade price laid over them, when that fill is not older than the
 *  stats (`statsAt`: when they were READ from the chain, ms). 2026-12-09: a token's stats stopped being recomputed for
 *  80 minutes while its fills kept landing in the store, and the page showed $46,964 for a $40.7K token: the header
 *  is now never older than the newest stored fill. Market cap and FDV move by the same ratio as the price (the supply
 *  did not change); a jump of 50x either way is not a price and is left alone. Pure: scripts/sn-fill-figures.test.mjs. */
export function fillFigures<S extends { priceUsd: number; mcapUsd: number; fdvUsd: number; priceNative?: number }>(
  stats: S, statsAt: number, fills: readonly { time: number; priceAfterUsd?: number; pending?: boolean }[],
): S {
  if (!(stats.priceUsd > 0)) return stats;
  let newest: { time: number; priceAfterUsd?: number } | undefined;
  for (const f of fills) {
    const px = f.priceAfterUsd;
    if (f.pending || px === undefined || !(px > 0) || !Number.isFinite(px)) continue;
    if (!newest || f.time >= newest.time) newest = f;
  }
  if (!newest || newest.time * 1000 <= statsAt - FILL_MARGIN_MS) return stats;
  const k = newest.priceAfterUsd! / stats.priceUsd;
  if (!(k > 0.02 && k < 50) || k === 1) return stats;
  return { ...stats, priceUsd: newest.priceAfterUsd!, mcapUsd: stats.mcapUsd * k, fdvUsd: stats.fdvUsd * k, ...(typeof stats.priceNative === "number" ? { priceNative: stats.priceNative * k } : {}) };
}
