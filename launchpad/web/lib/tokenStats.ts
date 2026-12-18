// Token card statistics: the shape every network's adapter fills (lib/server/tokenStats.ts), and
// the PURE arithmetic behind it - dev-sold detection, the 24h tape window, the Hot score and the
// discover sort orders. No I/O and no path aliases here, so `scripts/token-stats.test.mjs` can
// import it directly.
//
// THE ONE RULE: a figure this module cannot measure is `null`, never 0. `why` carries the reason a
// field is null, and the UI renders null as "–" with that reason as its tooltip. A 0 here is a
// MEASURED zero (a tape that read and holds no sells by the dev is "dev sold nothing"); a tape that
// did not read makes `devSold` null. See the memory note "untested is not clean": a check that did
// not run must never render as a check that came back clean.

import { canonical } from "./devWallets";
export { canonical, linkedFromLaunchTransfers } from "./devWallets";

/** Fields that can be unknown, keyed for `why`. */
export type StatKey = "liquidity" | "volume" | "txns" | "buyers" | "holders" | "devHolds" | "devSold" | "age" | "hot";

export interface DevSold {
  /** Tokens the dev wallets sold, whole tokens. 0 = they have not sold (a measured zero). */
  tokens: number;
  /** As a share of the total supply, percent. */
  pctSupply: number;
  /** Sell transactions by the dev wallets. */
  txs: number;
  /** Unix seconds of the latest dev sell (0 when none). */
  lastAt: number;
  /** Quote received for those sells, in quote units. */
  base: number;
}

export interface TokenStats {
  /** ms epoch the figures were computed at. */
  at: number;
  /** Where the figures came from, for the tooltip ("pad events + Blockscout", "Ekubo swaps"...). */
  source: string;
  /** USD per ONE quote unit when a live reference read; null otherwise (figures fall back to base units). */
  quoteUsd: number | null;
  quoteSymbol: string;
  /** The LP pair asset (what the pool trades the token against), for its logo. */
  pair: { symbol: string; address: string; logo: string };
  liquidityUsd: number | null;
  liquidityBase: number | null;
  volume24hUsd: number | null;
  volume24hBase: number | null;
  /** The tape read only the newest N trades and all of them fall inside 24h: the volume is a
   *  lower bound. The UI prints it with a "+" and says so. */
  volumePartial?: boolean;
  vol1hUsd: number | null;
  vol1hBase: number | null;
  buys24h: number | null;
  sells24h: number | null;
  /** Distinct buying wallets in the last 24h. */
  buyers24h: number | null;
  /** Wallets whose first buy on the tape landed in the last 6h: the holder-growth signal. */
  newBuyers6h: number | null;
  /** Unix seconds of the newest trade (0 = no trades). null when the tape did not read. */
  lastTradeAt: number | null;
  holders: number | null;
  /** Largest non-system holder, percent of supply. */
  topHolderPct: number | null;
  /** Creator + dev-linked wallets' current balance, bps of supply. */
  devHoldsBps: number | null;
  devSold: DevSold | null;
  /** How many wallets count as "dev" (the creator plus wallets it funded in the launch tx). */
  devWallets: number;
  /** The linked wallets could not be read: only the creator itself was checked. */
  devLinkedUnread?: boolean;
  /** Launch time, unix seconds (null = this network does not expose it). */
  createdAt: number | null;
  /** Market cap at launch: the first trade's price × supply, in quote units and USD. Only set
   *  when the tape is the whole history (a newest-N tape's oldest trade is not the launch). */
  launchMcapBase?: number | null;
  launchMcapUsd?: number | null;
  /** Reason each null field is null. */
  why: Partial<Record<StatKey, string>>;
}

export const SUPPLY = 1_000_000_000;

/** A trade as every network's tape can provide it. */
export interface TapeTrade {
  time: number; // unix seconds
  side: "buy" | "sell";
  /** Quote amount, quote units. */
  base: number;
  /** Token amount, whole tokens. */
  tokens: number;
  trader: string;
}

const fin = (n: unknown): number => {
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
};

/**
 * DEV SOLD: every sell on the tape whose trader is a dev wallet (the creator, or a wallet the
 * creator funded in the launch transaction). `dev` holds lowercase addresses; Starknet felts are
 * compared canonically (leading zeros stripped) so a padded and an unpadded felt match.
 */
export function devSoldFrom(trades: readonly TapeTrade[], dev: ReadonlySet<string>, supply = SUPPLY): DevSold {
  const norm = (a: string) => canonical(a);
  const devN = new Set([...dev].map(norm));
  let tokens = 0;
  let base = 0;
  let txs = 0;
  let lastAt = 0;
  for (const t of trades) {
    if (t.side !== "sell" || !devN.has(norm(t.trader))) continue;
    tokens += Math.max(0, fin(t.tokens));
    base += Math.max(0, fin(t.base));
    txs++;
    if (t.time > lastAt) lastAt = t.time;
  }
  return { tokens, pctSupply: supply > 0 ? (tokens / supply) * 100 : 0, txs, lastAt, base };
}

/** Market cap at the first trade on a tape, in quote units (price × supply), or null. */
export function launchMcapFrom(trades: readonly TapeTrade[], supply = SUPPLY): number | null {
  let first: TapeTrade | null = null;
  for (const t of trades) if (t.time > 0 && fin(t.tokens) > 0 && fin(t.base) > 0 && (!first || t.time < first.time)) first = t;
  return first ? (fin(first.base) / fin(first.tokens)) * supply : null;
}

export interface TapeWindow {
  volume24hBase: number;
  vol1hBase: number;
  buys24h: number;
  sells24h: number;
  buyers24h: number;
  newBuyers6h: number;
  lastTradeAt: number;
}

/** The 24h window off a tape (oldest-first or not - it does not matter). */
export function tapeWindow(trades: readonly TapeTrade[], nowSec: number): TapeWindow {
  const d1 = nowSec - 86_400;
  const h1 = nowSec - 3_600;
  const h6 = nowSec - 6 * 3_600;
  let volume24hBase = 0;
  let vol1hBase = 0;
  let buys24h = 0;
  let sells24h = 0;
  let lastTradeAt = 0;
  const buyers = new Set<string>();
  const firstBuy = new Map<string, number>();
  for (const t of trades) {
    const ts = fin(t.time);
    if (ts > lastTradeAt) lastTradeAt = ts;
    if (t.side === "buy") {
      const k = canonical(t.trader);
      const prev = firstBuy.get(k);
      if (prev === undefined || ts < prev) firstBuy.set(k, ts);
    }
    if (ts < d1 || ts > nowSec + 300) continue;
    volume24hBase += Math.max(0, fin(t.base));
    if (ts >= h1) vol1hBase += Math.max(0, fin(t.base));
    if (t.side === "buy") {
      buys24h++;
      if (buyers.size < 20_000) buyers.add(canonical(t.trader));
    } else sells24h++;
  }
  let newBuyers6h = 0;
  for (const ts of firstBuy.values()) if (ts >= h6) newBuyers6h++;
  return { volume24hBase, vol1hBase, buys24h, sells24h, buyers24h: buyers.size, newBuyers6h, lastTradeAt };
}

/* ──────────────────────────────── the Hot score ────────────────────────────────
 *
 *   hot = 100 × base × decay × devFactor × concentrationFactor
 *
 *   base = Σ wᵢ·termᵢ over the six terms below. An UNKNOWN term contributes 0 - it is not
 *          renormalised away, because "we could not read it" must never pay out like "it was
 *          great". If the known weight is under 0.5 the score itself is unknown (null) and the
 *          token sorts after every scored one.
 *
 *   term                     weight   what it measures
 *   velocity  ln(1+v1h)/ln(1+$2k)   0.30   volume RIGHT NOW: last-hour USD flow, log-compressed
 *   accel     clamp((v1h·24/v24h − 0.5)/2.5)  0.10   the hour's pace vs the day's average (>1 = speeding up)
 *   pressure  (buyShare − 0.5)·2, shrunk by n/(n+10)   0.15   buys vs sells, discounted on few trades
 *   breadth   ln(1+buyers24h)/ln(1+50)   0.20   DISTINCT buyers (a bot cannot fake many funded wallets cheaply)
 *   growth    ln(1+newBuyers6h)/ln(1+20) 0.15   wallets buying for the FIRST time in the last 6h (holder growth)
 *   recency   exp(−age / 72h)            0.10   young launches get a head start that fades over three days
 *
 *   decay     = exp(−(now − lastTrade) / 6h)   a token stops being hot when it stops trading; with
 *                                              no trade at all the factor is 0.15 (recency only)
 *   devFactor = 1 if the dev never sold, else max(0.3, 0.6 − soldPctOfSupply/50)
 *               (sold 5% of supply → 0.5, 15% → 0.3): a dev exiting is the strongest rug signal
 *   concentrationFactor = 0.6 when one wallet (top holder or the dev bag) holds ≥ 20% of supply,
 *               0.8 at ≥ 10%, else 1 - one wallet that can dump into every bid is not "hot"
 *
 *   USD terms fall back to nothing (unknown) when the quote's USD reference did not read; a token
 *   on a network with no USD reference is ranked by its non-money terms only.
 * ─────────────────────────────────────────────────────────────────────────────── */

export const HOT_WEIGHT = { velocity: 0.3, accel: 0.1, pressure: 0.15, breadth: 0.2, growth: 0.15, recency: 0.1 } as const;
export const HOT_REF = { vol1hUsd: 2_000, buyers24h: 50, newBuyers6h: 20, recencySec: 72 * 3_600, decaySec: 6 * 3_600 } as const;
export type HotTerm = keyof typeof HOT_WEIGHT;

export interface HotInput {
  vol1hUsd: number | null;
  volume24hUsd: number | null;
  buys24h: number | null;
  sells24h: number | null;
  buyers24h: number | null;
  newBuyers6h: number | null;
  lastTradeAt: number | null;
  createdAt: number | null;
  devSold: DevSold | null;
  topHolderPct: number | null;
  devHoldsBps: number | null;
}

export interface HotScore {
  /** 0..100, or null when too little was read to rank honestly. */
  score: number | null;
  /** Known weight, 0..1. */
  coverage: number;
  terms: Partial<Record<HotTerm, number>>;
  decay: number;
  penalties: { key: "devSold" | "concentration"; factor: number; note: string }[];
}

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);
const logNorm = (x: number, ref: number) => clamp01(Math.log1p(Math.max(0, x)) / Math.log1p(ref));

export function hotScore(m: HotInput, nowSec: number): HotScore {
  const terms: Partial<Record<HotTerm, number>> = {};
  if (m.vol1hUsd !== null) terms.velocity = logNorm(m.vol1hUsd, HOT_REF.vol1hUsd);
  if (m.vol1hUsd !== null && m.volume24hUsd !== null) {
    terms.accel = m.volume24hUsd > 0 ? clamp01(((m.vol1hUsd * 24) / m.volume24hUsd - 0.5) / 2.5) : 0;
  }
  if (m.buys24h !== null && m.sells24h !== null) {
    const n = m.buys24h + m.sells24h;
    terms.pressure = n > 0 ? clamp01((m.buys24h / n - 0.5) * 2) * (n / (n + 10)) : 0;
  }
  if (m.buyers24h !== null) terms.breadth = logNorm(m.buyers24h, HOT_REF.buyers24h);
  if (m.newBuyers6h !== null) terms.growth = logNorm(m.newBuyers6h, HOT_REF.newBuyers6h);
  if (m.createdAt !== null && m.createdAt > 0) terms.recency = Math.exp(-Math.max(0, nowSec - m.createdAt) / HOT_REF.recencySec);

  let base = 0;
  let coverage = 0;
  for (const k of Object.keys(HOT_WEIGHT) as HotTerm[]) {
    const v = terms[k];
    if (v === undefined) continue;
    coverage += HOT_WEIGHT[k];
    base += HOT_WEIGHT[k] * v;
  }
  const decay =
    m.lastTradeAt === null ? 1 : m.lastTradeAt > 0 ? Math.exp(-Math.max(0, nowSec - m.lastTradeAt) / HOT_REF.decaySec) : 0.15;

  const penalties: HotScore["penalties"] = [];
  if (m.devSold && m.devSold.tokens > 0) {
    const f = Math.max(0.3, 0.6 - m.devSold.pctSupply / 50);
    penalties.push({ key: "devSold", factor: f, note: `Dev sold ${m.devSold.pctSupply.toFixed(2)}% of supply` });
  }
  const bag = Math.max(m.topHolderPct ?? 0, (m.devHoldsBps ?? 0) / 100);
  if (bag >= 20) penalties.push({ key: "concentration", factor: 0.6, note: `One wallet holds ${bag.toFixed(1)}% of supply` });
  else if (bag >= 10) penalties.push({ key: "concentration", factor: 0.8, note: `One wallet holds ${bag.toFixed(1)}% of supply` });

  coverage = Math.round(coverage * 1000) / 1000;
  if (coverage < 0.5) return { score: null, coverage, terms, decay, penalties };
  const factor = penalties.reduce((f, p) => f * p.factor, 1);
  return { score: Math.round(base * decay * factor * 1000) / 10, coverage, terms, decay, penalties };
}

/** The inputs the Hot score needs, out of a stats record. */
export function hotInputOf(s: TokenStats | null | undefined, createdAt: number): HotInput {
  return {
    vol1hUsd: s?.vol1hUsd ?? null,
    volume24hUsd: s?.volume24hUsd ?? null,
    buys24h: s?.buys24h ?? null,
    sells24h: s?.sells24h ?? null,
    buyers24h: s?.buyers24h ?? null,
    newBuyers6h: s?.newBuyers6h ?? null,
    lastTradeAt: s ? s.lastTradeAt : null,
    createdAt: (s?.createdAt ?? createdAt) || null,
    devSold: s?.devSold ?? null,
    topHolderPct: s?.topHolderPct ?? null,
    devHoldsBps: s?.devHoldsBps ?? null,
  };
}

/* ──────────────────────────────── discover sorts ──────────────────────────────── */

export type DiscoverSort = "trending" | "hot" | "new" | "top" | "kyc";

export interface Sortable {
  address: string;
  chain?: string;
  createdAt: number;
  mcapUsd: number;
  mcapBase: number;
  kyc: boolean;
  stats?: TokenStats | null;
  hot?: HotScore | null;
  /** lib/trendScore.ts's score, attached by the server. */
  trend?: { score: number | null } | null;
}

/** A value that can be unknown sorts AFTER every known one, whichever way the column runs. */
function byKnownDesc(a: number | null | undefined, b: number | null | undefined): number {
  const ka = a !== null && a !== undefined && Number.isFinite(a);
  const kb = b !== null && b !== undefined && Number.isFinite(b);
  if (ka && kb) return (b as number) - (a as number);
  if (ka) return -1;
  if (kb) return 1;
  return 0;
}

const created = (t: Sortable) => (t.stats?.createdAt ?? t.createdAt) || 0;

/**
 * Trending: lib/trendScore.ts's score (volume, turnover vs market cap, holders, traders,
 * recency, with wash/thin-activity gates), unknown last; ties by 24h USD volume, then 1h.
 * Hot: the Hot score (null last). New: launch time. Top: USD market cap. KYC: KYC tokens only,
 * by Hot score.
 */
export function sortTokens<T extends Sortable>(list: readonly T[], sort: DiscoverSort): T[] {
  const src = sort === "kyc" ? list.filter((t) => t.kyc) : [...list];
  const tie = (a: T, b: T) => created(b) - created(a) || a.address.localeCompare(b.address);
  return src.sort((a, b) => {
    if (sort === "trending") return byKnownDesc(a.trend?.score, b.trend?.score) || byKnownDesc(a.stats?.volume24hUsd, b.stats?.volume24hUsd) || byKnownDesc(a.stats?.vol1hUsd, b.stats?.vol1hUsd) || tie(a, b);
    if (sort === "hot" || sort === "kyc") return byKnownDesc(a.hot?.score, b.hot?.score) || tie(a, b);
    if (sort === "top") return byKnownDesc(a.mcapUsd || null, b.mcapUsd || null) || (b.mcapBase || 0) - (a.mcapBase || 0) || tie(a, b);
    return tie(a, b);
  });
}

/* ──────────────────────────────── formatting ──────────────────────────────── */

/** "3m", "5h", "2d", "3mo" since launch; "" when unknown. */
export function ageShort(createdAt: number | null | undefined, nowSec: number): string {
  if (!createdAt || createdAt <= 0) return "";
  const d = Math.max(0, nowSec - createdAt);
  if (d < 60) return "<1m";
  if (d < 3_600) return `${Math.floor(d / 60)}m`;
  if (d < 86_400) return `${Math.floor(d / 3_600)}h`;
  if (d < 60 * 86_400) return `${Math.floor(d / 86_400)}d`;
  if (d < 730 * 86_400) return `${Math.floor(d / (30 * 86_400))}mo`;
  return `${Math.floor(d / (365 * 86_400))}y`;
}

export const isNewLaunch = (createdAt: number | null | undefined, nowSec: number) => !!createdAt && createdAt > 0 && nowSec - createdAt < 86_400;

/** Buy share 0..1 of the 24h trades, or null (unknown / nothing traded). */
export function buyShare(s: Pick<TokenStats, "buys24h" | "sells24h"> | null | undefined): number | null {
  if (!s || s.buys24h === null || s.sells24h === null) return null;
  const n = s.buys24h + s.sells24h;
  return n > 0 ? s.buys24h / n : null;
}
