import "server-only";
import { hiddenFromFeeds } from "@/lib/feedHidden";
import { getAddress } from "viem";
import { clientsFor } from "./client";
import { getTrades, listTokens, type TokenSummary } from "./read";
import { marketData } from "./marketdata";
import { mapLimited, swrCache } from "./cache";
import { UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_TRADES } from "../unread";
import { compareTrend, trendScore, walletMix, type TrendGate, type TrendInput, type TrendPartOut, type TrendPenaltyOut, type TrendTerm } from "../trendScore";

// Featured + trending listings. Ranking runs off the SAME data the token page shows
// (listTokens + marketData + the decoded trade history), so a token's rail numbers and
// its detail page can never disagree.

// The score itself lives in lib/trendScore.ts (pure, shared with Discover's Trending sort, so
// every list called "Trending" ranks the same way on every chain).
export type PartKey = TrendTerm;
export type TrendPart = TrendPartOut;
export type TrendPenalty = TrendPenaltyOut & { key: TrendGate };

export interface TrendingToken {
  rank: number;
  address: string;
  name: string;
  symbol: string;
  logo: string;
  sector: string;
  mode: "V3LP" | "CURVE" | "V2PAIR";
  graduated: boolean;
  kyc: boolean;
  devHoldsBps: number;
  priceUsd: number;
  priceBase: number;
  quoteSymbol: string;
  mcapUsd: number;
  progressBps: number;
  vol1hUsd: number;
  volume24hUsd: number;
  liquidityUsd: number;
  /**
   * THE FOUR USD FIGURES ABOVE ARE EACH `<a base figure> * quoteUsd`, AND THIS PAYLOAD COULD
   * NOT SAY SO.
   *
   * It carried `quoteSymbol` and nothing else - no `unread` channel and no base twins - which
   * is precisely the shape `MarketData` and `TokenSummary` both had before they were fixed.
   * A payload that cannot state the case forces every consumer to invent one, and the rail
   * invented `$`. Measured on one fork, in one second, with CoinGecko refused, on ONE launch
   * whose real market cap was 4.47005 WBNB and whose real 24h volume was 1 WBNB:
   *
   *     /board card                       4.47 WBNB              the payload could say it
   *     / TrendingRail   MCAP $2.7K  24H VOL $600.00  LIQ $1.2K  this one could not
   *     / TokenCard, 150 lines lower      4.47 WBNB              the payload could say it
   *
   * `$600.00` is `1 x 600`: ./server/prices' anchor constant itself, to the cent, published
   * as a dollar volume, on the site's front door, beside the same launch printed correctly.
   *
   * So the base twins ride along - what was actually READ - and `unread` names the half that
   * did not, in the shared vocabulary of `lib/unread.ts`. `lib/usd.ts` is the consumer-side
   * decision; this is the producer half it needs to be able to make it.
   */
  mcapBase: number;
  vol1hBase: number;
  volume24hBase: number;
  liquidityBase: number;
  /** USD value of one quote unit. The rate itself, so a consumer branches on the RATE rather
   *  than on the product - `usd == 0` is also what a genuinely empty pool produces against a
   *  perfectly good reference, and "$0" is the right answer to that one. */
  quoteUsd: number;
  /** The reads that did not come back, by name - see lib/unread.ts. Union of the launch
   *  record's own list and the market payload's, because either can lose the USD reference. */
  unread: string[];
  txns24h: number;
  traders24h: number;
  priceChange24hPct: number;
  holders: number;
  /** false = market data could not be read for this token. Its metrics are UNKNOWN,
   *  not zero - the UI must render "-" rather than "$0" or it states a falsehood. */
  enriched: boolean;
  /** 0..100, or null when too little was read to rank (ranked after every scored token). */
  score: number | null;
  parts: TrendPart[];
  penalties: TrendPenalty[];
  /** 24h volume ÷ market cap, when both read. */
  turnover: number | null;
  /** Market cap ÷ launch market cap, when both read. */
  sinceLaunch?: number | null;
  /** The hover line: "$84K vol 24h · 312 holders · 1.9× turnover". */
  why: string;
}

export interface TrendingResult {
  chain: string;
  at: number;
  trending: TrendingToken[];
  featured: TrendingToken[];
  /** "curated" = FEATURED_TOKENS matched on this chain; "score" = top-ranked fallback. */
  featuredSource: "curated" | "score";
  scanned: number; // tokens launched on this chain
  enriched: number; // how many got live market data this pass
}

/** Coerce anything a failed read can produce (NaN/Infinity/undefined) to a finite number. */
function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

interface Metrics {
  vol1hUsd: number;
  volume24hUsd: number;
  liquidityUsd: number;
  // The same three in the quote asset's own units, so a surface whose USD reference did not
  // read can print what it DID read instead of a laundered dollar sign. See TrendingToken.
  vol1hBase: number;
  volume24hBase: number;
  liquidityBase: number;
  txns24h: number;
  traders24h: number;
  priceChange24hPct: number;
  holders: number;
}

const ZERO_METRICS: Metrics = {
  vol1hUsd: 0, volume24hUsd: 0, liquidityUsd: 0,
  vol1hBase: 0, volume24hBase: 0, liquidityBase: 0,
  txns24h: 0, traders24h: 0, priceChange24hPct: 0, holders: 0,
};

/** Curated featured addresses from the environment. Bounded + validated; junk is dropped
 *  silently so one typo can't empty the strip. */
const FEATURED_ENV_MAX = 32;
function curatedAddresses(): string[] {
  const raw = process.env.FEATURED_TOKENS ?? "";
  const out: string[] = [];
  for (const piece of raw.split(",").slice(0, FEATURED_ENV_MAX)) {
    const s = piece.trim();
    if (!s) continue;
    try {
      out.push(getAddress(s).toLowerCase());
    } catch {
      /* not an address - ignore */
    }
  }
  return out;
}

const ENRICH_MAX = 32; // hard ceiling on marketData calls per refresh
const ENRICH_BY_MCAP = 25; // the "top N by market cap" slice everything else is judged against
const TRENDING_MAX = 20; // how many ranked tokens the rail gets
const FEATURED_MAX = 6;
const FEATURED_FALLBACK = 3;

/** The short-window and wallet-level evidence from the already-decoded (and cached) trade
 *  history: 1h volume, distinct traders, the biggest wallet's share of the volume, the share
 *  from wallets cycling (bought and sold), first-time buyers in 6h and the last trade's time.
 *  marketData has just consumed the same getTrades cache entry, so this is a cache hit. A tape
 *  that did not read returns null: its figures are unknown, not zero. */
interface Window {
  vol1hUsd: number;
  vol1hBase: number;
  traders24h: number;
  topTraderShare: number | null;
  roundTripShare: number | null;
  newBuyers6h: number;
  lastTradeAt: number;
  /** Market cap at the first fill, in quote units (null: no trade to read it from). */
  launchMcapBase: number | null;
}
async function shortWindow(chainKey: string, address: string, quoteUsd: number, supplyOf: number): Promise<Window | null> {
  const trades = await getTrades(chainKey, address).catch(() => null);
  if (!trades) return null;
  const now = Date.now() / 1000;
  let vol1hBase = 0;
  const firstBuy = new Map<string, number>();
  for (const t of trades) {
    const ts = num(t.time);
    if (t.side === "buy") {
      const k = t.trader.toLowerCase();
      const prev = firstBuy.get(k);
      if (prev === undefined || ts < prev) firstBuy.set(k, ts);
    }
    const age = now - ts;
    if (age >= 0 && age <= 3600) vol1hBase += Math.max(0, num(t.baseAmount));
  }
  let newBuyers6h = 0;
  for (const ts of firstBuy.values()) if (now - ts <= 6 * 3600) newBuyers6h++;
  let first: (typeof trades)[number] | null = null;
  for (const t of trades) if (num(t.time) > 0 && num(t.priceBase) > 0 && (!first || t.time < first.time)) first = t;
  const mix = walletMix(trades.map((t) => ({ time: t.time, side: t.side, base: t.baseAmount, trader: t.trader })), now);
  // Both halves published, not just the product: the multiplication is where the reading
  // and the reference become indistinguishable, so the reading survives it here.
  return {
    vol1hUsd: vol1hBase * Math.max(0, num(quoteUsd)),
    vol1hBase,
    traders24h: mix.traders24h,
    topTraderShare: mix.topTraderShare,
    roundTripShare: mix.roundTripShare,
    newBuyers6h,
    lastTradeAt: mix.lastTradeAt,
    // supply = this token's own mcap ÷ price, so no supply constant is assumed
    launchMcapBase: first && supplyOf > 0 ? num(first.priceBase) * supplyOf : null,
  };
}

function toTrending(t: TokenSummary, m: Metrics, enriched: boolean, quoteUsd: number, unread: string[], w: Window | null = null): Omit<TrendingToken, "rank"> {
  // Unknown is null, never 0: an unread figure is dropped from the score, not scored as zero.
  const usd = enriched && num(quoteUsd) > 0;
  const tradesRead = enriched && !unread.includes(UNREAD_TRADES);
  const input: TrendInput = {
    vol24hUsd: usd && tradesRead ? num(m.volume24hUsd) : null,
    vol1hUsd: usd && w ? num(m.vol1hUsd) : null,
    mcapUsd: num(quoteUsd) > 0 && num(t.mcapUsd) > 0 ? num(t.mcapUsd) : null,
    liquidityUsd: usd && !unread.includes(UNREAD_LIQUIDITY) ? num(m.liquidityUsd) : null,
    holders: enriched && !unread.includes(UNREAD_HOLDERS) ? num(m.holders) : null,
    newBuyers6h: w ? w.newBuyers6h : null,
    txns24h: tradesRead ? num(m.txns24h) : null,
    traders24h: w ? w.traders24h : tradesRead && num(m.txns24h) === 0 ? 0 : null,
    topTraderShare: w ? w.topTraderShare : null,
    roundTripShare: w ? w.roundTripShare : null,
    lastTradeAt: w ? w.lastTradeAt : null,
    launchMcapUsd: w?.launchMcapBase && num(quoteUsd) > 0 ? w.launchMcapBase * num(quoteUsd) : null,
    devHoldsBps: num(t.devHoldsBps),
    topHolderPct: null,
  };
  const { score, parts, penalties, turnover, sinceLaunch, why } = trendScore(input, Date.now() / 1000);
  return {
    address: t.address,
    name: t.name,
    symbol: t.symbol,
    logo: t.logo,
    sector: t.sector,
    mode: t.mode,
    graduated: t.graduated,
    kyc: t.kyc,
    devHoldsBps: t.devHoldsBps,
    priceUsd: num(t.priceUsd),
    priceBase: num(t.priceBase),
    quoteSymbol: t.quoteSymbol,
    mcapUsd: num(t.mcapUsd),
    progressBps: num(t.progressBps),
    vol1hUsd: m.vol1hUsd,
    volume24hUsd: m.volume24hUsd,
    liquidityUsd: m.liquidityUsd,
    mcapBase: num(t.mcapBase),
    vol1hBase: num(m.vol1hBase),
    volume24hBase: num(m.volume24hBase),
    liquidityBase: num(m.liquidityBase),
    quoteUsd: Math.max(0, num(quoteUsd)),
    unread,
    txns24h: m.txns24h,
    traders24h: m.traders24h,
    priceChange24hPct: m.priceChange24hPct,
    holders: m.holders,
    enriched,
    score,
    parts,
    penalties: penalties as TrendPenalty[],
    turnover,
    sinceLaunch,
    why,
  };
}

async function compute(chainKey: string): Promise<TrendingResult> {
  // the owner's own tokens are hidden from feeds for now (lib/feedHidden.ts): off the rails and the featured row
  const tokens = (await listTokens(chainKey)).filter((t) => !hiddenFromFeeds(chainKey, t.address, t.creator));
  const curated = curatedAddresses();

  // Enrich anything hand-picked FIRST, then fill with the top slice by market cap: a
  // curated feature must never render with empty numbers just because it sits outside
  // the top 25, and the ENRICH_MAX ceiling has to cut the tail, not the picks.
  const curatedSet = new Set(curated);
  const picked = new Map<string, TokenSummary>();
  if (curatedSet.size) for (const t of tokens) if (curatedSet.has(t.address.toLowerCase())) picked.set(t.address.toLowerCase(), t);
  const byMcap = [...tokens].sort((a, b) => num(b.mcapUsd) - num(a.mcapUsd)).slice(0, ENRICH_BY_MCAP);
  for (const t of byMcap) {
    if (picked.size >= ENRICH_MAX) break;
    picked.set(t.address.toLowerCase(), t);
  }
  const targets = [...picked.values()].slice(0, ENRICH_MAX);

  let enrichedCount = 0;
  const ranked = await mapLimited(targets, 4, async (t) => {
    try {
      const md = await marketData(chainKey, t.address);
      const sw =
        md.txns24h > 0
          ? await shortWindow(chainKey, t.address, md.quoteUsd, num(t.priceBase) > 0 ? num(t.mcapBase) / num(t.priceBase) : 0)
          : { vol1hUsd: 0, vol1hBase: 0, traders24h: 0, topTraderShare: null, roundTripShare: null, newBuyers6h: 0, lastTradeAt: 0, launchMcapBase: null }; // no 24h trades ⇒ no 1h trades; skip the scan
      enrichedCount++;
      return toTrending(
        t,
        {
          vol1hUsd: sw?.vol1hUsd ?? 0,
          volume24hUsd: num(md.volume24hUsd),
          liquidityUsd: num(md.liquidityUsd),
          vol1hBase: sw?.vol1hBase ?? 0,
          volume24hBase: num(md.volume24hBase),
          liquidityBase: num(md.liquidityBase),
          txns24h: num(md.txns24h),
          traders24h: sw?.traders24h ?? 0,
          priceChange24hPct: num(md.priceChange24hPct),
          holders: num(md.holders),
        },
        true,
        num(md.quoteUsd),
        // BOTH lists, deduped. The launch record and the market payload each resolve the
        // quote asset's USD price on their own path, so either one can be the half that
        // came back as the anchor - and a rail row prints figures derived from both.
        [...new Set([...(t.unread ?? []), ...(md.unread ?? [])])],
        sw,
      );
    } catch {
      // One unreadable token must never blank the rail - it ranks last with its metrics
      // flagged unknown rather than being silently reported as a dead $0 token.
      //
      // The MARKET metrics are what was lost; the launch record survived, so its own market
      // cap, its quote rate and its `unread` list are still the readings this row has and
      // they are carried through rather than zeroed. `enriched: false` says which half fell
      // over, and it says it about the metrics only.
      //
      // AND THE THREE SOURCES ARE NAMED, not left to a boolean. `marketData` is the one call
      // that reads the reserves, sweeps the trades and asks the holder index, so when it
      // throws, all three failed to answer - which is a statement `lib/unread.ts` already has
      // the words for. Naming them is what lets `lib/usd.ts` render this row through the same
      // branch as every other unreadable figure on the site instead of a second `enriched`
      // rule that would drift from it.
      const rate = t.priceBase > 0 && t.priceUsd > 0 ? t.priceUsd / t.priceBase : 0;
      return toTrending(t, ZERO_METRICS, false, rate, [
        ...new Set([...(t.unread ?? []), UNREAD_LIQUIDITY, UNREAD_TRADES, UNREAD_HOLDERS]),
      ]);
    }
  });

  const key = (x: Omit<TrendingToken, "rank">) => ({ trend: { score: x.score }, vol: x.enriched ? x.volume24hUsd : null, mcap: x.mcapUsd || null });
  ranked.sort((a, b) => compareTrend(key(a), key(b)) || a.address.localeCompare(b.address));
  const trending: TrendingToken[] = ranked.slice(0, TRENDING_MAX).map((t, i) => ({ ...t, rank: i + 1 }));

  const byAddr = new Map(trending.map((t) => [t.address.toLowerCase(), t]));
  const curatedHits = curated.map((a) => byAddr.get(a)).filter((t): t is TrendingToken => t !== undefined);
  const featured = curatedHits.length ? curatedHits.slice(0, FEATURED_MAX) : trending.slice(0, FEATURED_FALLBACK);

  return {
    chain: chainKey,
    at: Date.now(),
    trending,
    featured,
    featuredSource: curatedHits.length ? "curated" : "score",
    scanned: tokens.length,
    enriched: enrichedCount,
  };
}

// The rail is polled by every viewer, but a refresh costs up to 32 marketData calls, so it
// is served stale-while-revalidate. One entry per chain; capped anyway so it cannot creep.
// KV-backed: a cold serverless instance seeds the rail from the last instance's snapshot and
// serves it instantly instead of paying the full compute (listTokens + up to 32 marketData
// enrichments), which is what made Trending slow to appear on Robinhood's first load.
const cached = swrCache<[], TrendingResult>((key) => compute(key), {
  fresh: 60_000,
  stale: 300_000,
  max: 50,
  // A past-stale refresh that throws (an enumeration throttle, an RPC blip) must serve the
  // last good rail, not 500 it away - the crawler feeds already do this; the live rail is
  // the one surface where a transient failure was still reaching the viewer.
  serveStaleOnError: true,
  // Bump the version tag whenever TrendingResult's shape changes, so a deploy never seeds a
  // cold instance from a previous build's snapshot that's missing new fields.
  kv: { key: (k) => `trending:v3:${k}`, maxAgeMs: 600_000 },
});

export async function trendingFor(chainKey: string): Promise<TrendingResult> {
  return cached(clientsFor(chainKey).cfg.key); // STRICT - an unknown chain throws here
}
