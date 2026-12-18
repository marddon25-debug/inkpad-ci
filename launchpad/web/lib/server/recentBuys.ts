import "server-only";
import { clientsFor } from "./client";
import { listTokens, getTrades, type TokenSummary } from "./read";
import { quoteUsdInfo } from "./prices";
import { mapLimited, swrCache } from "./cache";
import { UNREAD_QUOTE_USD } from "../unread";

// Live buy ticker feed: the newest BUYs across a chain's tokens.
//
// getTrades() is a per-token full event scan (SWR-cached, but still the heaviest read in
// the app), so this NEVER fans out over the whole launchpad. It scans only the most
// recently launched tokens - that is where a "someone just bought" notification is
// actually interesting - and caches the merged result so N polling viewers cost one scan.

export interface RecentBuy {
  /** "buy" or "sell". recentBuys() returns only buys; recentTrades() returns both. */
  side: "buy" | "sell";
  token: string;
  symbol: string;
  name: string;
  logo: string;
  /** unix seconds, from the trade's block/event timestamp */
  time: number;
  /** buy size in USD (0 when the quote asset has no USD reference) */
  usd: number;
  /** buy size in the token's quote asset, for the 0-USD fallback */
  baseAmount: number;
  quoteSymbol: string;
  /** USD value of one quote unit - the RATE, not just the product. The ticker branches on
   *  it because `usd == 0` is also what a dust buy against a live reference produces. */
  quoteUsd: number;
  /** The reads that did not come back, by name - see lib/unread.ts. `usd` here is
   *  `baseAmount * quoteUsd`, so it can lose either half; this payload used to publish only
   *  the product and a `usd > 0` test, which passes just as happily on `baseAmount * <the
   *  anchor constant>` as on a real quote. See where it is set. */
  unread: string[];
  tokenAmount: number;
  buyer: string;
  txHash: string;
}

const MAX_BUYS = 30; // buys returned by recentBuys (the buy ticker)
const MAX_TRADES = 40; // trades returned by recentTrades (the live activity feed)
const PER_TOKEN = 40; // trades (both sides) collected per token per refresh
const MAX_CACHE = 80; // newest mixed buys+sells held per chain, feeding both consumers
const SCAN_TOKENS = 12; // how many (newest-first) tokens we are willing to scan per refresh
const SCAN_CONCURRENCY = 4;
const FRESH_MS = 15_000; // serve as-is (each refresh walks 12 tokens' trade tapes; the route is CDN-cached 10s too)
const STALE_MS = 60_000; // beyond this, block on a fresh scan instead of serving stale

// serveStaleOnError: a failed cold scan must not 500 the ticker when we already have
// something to show. Declared after scan() is defined, below.
const MAX_WINDOW_MS = 6 * 60 * 60 * 1000; // cap how far back `since` may reach


async function scan(chainKey: string): Promise<RecentBuy[]> {
  const tokens = await listTokens(chainKey);
  // listTokens is already newest-launch-first; take the head so the cost is bounded no
  // matter how large the launchpad grows.
  const head = tokens.slice(0, SCAN_TOKENS);

  // One USD rate lookup per distinct quote symbol (it is cached + single-flight, but this
  // keeps a 12-token scan to at most 3 calls).
  //
  // `quoteUsdInfo` AND NOT `quoteUsd`: the blind getter's own docstring says it "cannot say
  // where it came from", and where it came from is the whole question. With CoinGecko
  // refused it answers ./prices' fixed anchor, and every notification in the corner of the
  // screen then read "$600.00 buy" - the constant, to the cent - because the only test on
  // the far side was `usd > 0`. `!live && usd > 0` is the same gate `read.ts` and
  // `marketdata.ts` use; an asset with NO reference answers `usd: 0, live: true` and is not
  // a failure (see lib/server/prices.ts).
  const rates = new Map<string, { usd: number; live: boolean }>();
  await Promise.all(
    [...new Set(head.map((t) => t.quoteSymbol))].map(async (sym) => {
      rates.set(sym, await quoteUsdInfo(sym).catch(() => ({ usd: 0, live: false })));
    }),
  );

  // One tape at a time on a chain whose log RPC is rate-limited (Arc): its sweeps share a couple
  // of process-wide slots, and four tapes queued at once each ran out of their sweep budget.
  const perToken = await mapLimited(head, clientsFor(chainKey).cfg.logConcurrency ? 1 : SCAN_CONCURRENCY, async (t: TokenSummary) => {
    // One slow/failing token must not blank the whole ticker. A tape that is not in hand yet is
    // not waited for (`noWait`: its sweep runs on behind and the next scan has it): on Arc a scan
    // that waited on each of 12 cold tapes in turn never finished, and every ticker request sat
    // out its full 3 s budget for an empty answer (measured on production 2026-10-17).
    const trades = (await getTrades(chainKey, t.address, { noWait: true }).catch(() => null)) ?? [];
    // Prefer the token's OWN address-priced ratio (priceUsd/priceBase). It is set for every
    // GT-priced quote INCLUDING tokenized stocks (NVDA/TSLA/…) - the symbol map can't price
    // those (they're in neither PEGGED nor COIN_BY_SYMBOL) and would drop the buy to quote
    // units. Fall back to the symbol getter only when the token has no USD price yet.
    const ratio = t.priceBase > 0 && t.priceUsd > 0 ? t.priceUsd / t.priceBase : 0;
    const q = rates.get(t.quoteSymbol) ?? { usd: 0, live: false };
    const rate = ratio > 0 ? ratio : q.usd;
    const unread = ratio > 0 ? [] : !q.live && q.usd > 0 ? [UNREAD_QUOTE_USD] : [];
    const out: RecentBuy[] = [];
    // Trades come oldest-first; only the tail can be recent, so walk backwards and stop
    // early rather than filtering a full history per token. Both sides are collected: the
    // buy ticker filters to buys, the activity feed shows both.
    for (let i = trades.length - 1; i >= 0 && out.length < PER_TOKEN; i--) {
      const tr = trades[i];
      if (tr.side !== "buy" && tr.side !== "sell") continue;
      out.push({
        side: tr.side,
        token: t.address,
        symbol: t.symbol,
        name: t.name,
        logo: t.logo,
        time: tr.time,
        usd: tr.baseAmount * rate,
        baseAmount: tr.baseAmount,
        quoteSymbol: t.quoteSymbol,
        quoteUsd: rate,
        unread,
        tokenAmount: tr.tokenAmount,
        buyer: tr.trader,
        txHash: tr.txHash,
      });
    }
    return out;
  });

  const merged = perToken.flat();
  // Newest first. txHash is the tiebreak so equal timestamps (same block) order stably -
  // the client de-dupes on txHash and would otherwise see phantom "new" buys as the
  // order churned between polls.
  merged.sort((a, b) => b.time - a.time || a.txHash.localeCompare(b.txHash));
  return merged.slice(0, MAX_CACHE);
}


const lastBuys = new Map<string, RecentBuy[]>();
const cached = swrCache<[string], RecentBuy[]>((_key, chainKey) => scan(chainKey), {
  fresh: FRESH_MS,
  stale: STALE_MS,
  max: 50,
  serveStaleOnError: true,
});

/**
 * Newest buys AND sells across `chainKey`'s newest tokens, newest first, within a 6h window.
 * ONE scan per chain feeds both the buy ticker (buys only) and the activity feed (both sides),
 * so a chain's heavy getLogs budget is spent once however many surfaces poll it. `sinceMs`
 * (unix ms) filters to trades strictly after that moment; it is clamped to the 6h window so a
 * caller can't ask us to hand back an unbounded backlog.
 */
async function recentAll(chainKey: string, sinceMs: number): Promise<RecentBuy[]> {
  const cfg = clientsFor(chainKey).cfg; // STRICT: throws on an unknown chain
  const key = cfg.key;
  // A rate-limited log RPC (Arc: one paced getLogs slot) needs minutes for a cold 8-tape scan; the
  // ticker request hung past 60 s. Answer within 3 s from the last scan (or nothing yet) and let
  // the single-flight scan finish for the next poll.
  // Answer at once from the last scan when there is one (the refresh runs in the background); only a cold
  // chain waits, and then at most 3 s. (It waited up to 3 s on every page load before.)
  const last = lastBuys.get(key);
  if (last && cfg.logConcurrency) {
    void cached(key, chainKey).then((d) => { lastBuys.set(key, d); }, () => {});
  }
  const data = last && cfg.logConcurrency ? last : cfg.logConcurrency
    ? await Promise.race([
        cached(key, chainKey).then((d) => { lastBuys.set(key, d); return d; }, () => lastBuys.get(key) ?? []),
        new Promise<RecentBuy[]>((resolve) => { setTimeout(() => resolve(lastBuys.get(key) ?? []), 3_000).unref?.(); }),
      ])
    : await cached(key, chainKey);
  const floor = Math.max(Number(sinceMs) || 0, Date.now() - MAX_WINDOW_MS);
  return data.filter((b) => b.time * 1000 > floor);
}

/** Recent BUY trades across `chainKey`'s newest tokens, newest first, capped at 30. */
export async function recentBuys(chainKey: string, sinceMs = 0): Promise<RecentBuy[]> {
  const data = await recentAll(chainKey, sinceMs);
  return data.filter((b) => b.side === "buy").slice(0, MAX_BUYS);
}

/** Recent BUY and SELL trades across `chainKey`'s newest tokens, newest first, capped at 40. */
export async function recentTrades(chainKey: string, sinceMs = 0): Promise<RecentBuy[]> {
  return (await recentAll(chainKey, sinceMs)).slice(0, MAX_TRADES);
}
