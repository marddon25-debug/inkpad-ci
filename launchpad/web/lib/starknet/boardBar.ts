// The trending bar's own cut of the board (2026-12-08 speed pass): token, docs and terms pages polled the whole board
// (378 KB raw, 103 KB gzip, every 30 s) only to draw the bar's 10 chips. GET /api/starknet/launches?live=1&bar=1
// answers this instead: the SAME shape (launches / external / older / featured / stats.strkUsd, so the bar's code path
// is one), holding only the first BAR_KEEP tokens of the bar's own ordering (trendingTop: the grid's trending sort,
// never a "Not effectively locked" or look-alike row) and, of each row, what the bar reads: each price history cut to
// its last point (the price), no 5m / 1h / 6h changes, no creator / pool / profile text. The margin over the bar's 10
// is for the reader's clock: the "traded in the last hour" step of the score can move a row a few places between the
// server's cut and the browser's sort. Rows keep their served order (ties sort by it). Pure: no fetch, no React.
import { boardRows, type ExtIn, type OlderIn, type OwnIn } from "./boardRows";
import { marketItems, tokenKey, trendingTop, type MarketItem } from "./marketGrid";
import { lookalikeOf } from "./lookalike";
import { isPinnedFeatured } from "./featuredTokens";

/** Rows kept (the bar shows TRENDING_TOP = 10). */
export const BAR_KEEP = 16;

/** The bar's "never shown" rule besides the lock check: a ticker or name that reads like a protected token. */
export const barFlagged = (i: MarketItem) => !!lookalikeOf({ token: i.token, symbol: i.symbol, name: i.name, official: i.official });

/** What the bar reads of a board answer: the full board (Discover's shared poll) and this cut both fit. */
export interface BarBoard {
  launches: readonly OwnIn[]; external?: readonly ExtIn[]; older?: readonly OlderIn[]; featured?: readonly string[];
  stats?: { strkUsd?: number } | null;
}

export function barBoard(b: BarBoard, keep = BAR_KEEP, nowMs = Date.now()): { launches: OwnIn[]; external: ExtIn[]; older: OlderIn[]; featured: string[]; stats: { strkUsd: number } } {
  const ext = b.external ?? [], own = b.launches ?? [], older = b.older ?? [], featured = [...(b.featured ?? [])];
  const strkUsd = b.stats?.strkUsd ?? 0;
  const rows = boardRows(ext, own, featured, strkUsd, Math.floor(nowMs / 1000), older);
  const top = new Set(trendingTop(marketItems({ rows }), keep, barFlagged, nowMs).map((i) => tokenKey(i.token)));
  // the pinned tokens ($STARKPAD + the promoted ones, featuredTokens.ts) ride along: the bar pins them, tagged "Featured"
  const kept = (t: string) => top.has(tokenKey(t)) || isPinnedFeatured(t);
  return {
    launches: own.filter((l) => kept(l.token)).map((l) => ({
      token: l.token, name: l.name, symbol: l.symbol, quoteSymbol: l.quoteSymbol, createdAt: l.createdAt,
      ...(l.official ? { official: true } : {}),
      live: l.live ? { priceUsd: l.live.priceUsd, mcapUsd: l.live.mcapUsd, liquidityUsd: l.live.liquidityUsd, soldPct: l.live.soldPct } : null,
      ...(l.profile?.image ? { profile: { image: l.profile.image } } : {}),
      activity: l.activity ? { lastTradeAt: l.activity.lastTradeAt, trades24h: l.activity.trades24h, vol24Usd: l.activity.vol24Usd } : null,
      ...(l.lpLock ? { lpLock: l.lpLock } : {}),
    })),
    external: ext.filter((t) => kept(t.token)).map((t) => ({
      token: t.token, name: t.name, symbol: t.symbol, logo: t.logo, quoteSymbol: t.quoteSymbol,
      mcapUsd: t.mcapUsd, volume24hUsd: t.volume24hUsd, change24hPct: t.change24hPct, holders: t.holders, trades24h: t.trades24h,
      createdAt: t.createdAt, lastTradeAt: t.lastTradeAt, spark: Array.isArray(t.spark) && t.spark.length ? [t.spark[t.spark.length - 1]] : [],
    })),
    older: older.filter((o) => o?.token && kept(o.token)).map((o) => ({ token: o.token, symbol: o.symbol, name: o.name, createdAt: o.createdAt })),
    featured,
    stats: { strkUsd },
  };
}
