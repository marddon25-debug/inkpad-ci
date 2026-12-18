// STARKPad's Trending score (owner 2026-12-12: "here needs a good algo for trending"): one pure function behind every
// Starknet board that says "Trending" (Discover's grid, list and table, the phone list, the side block, the strip under
// the nav). Organic and hard to game, computed from what the board already holds (no per-row chain call). Promotion is
// NOT in here: $STARKPAD and STARKPerps are pinned above the lists as "Featured" (lib/starknet/featuredTokens.ts) and
// rank here exactly like any other token. Pure, no imports: scripts/starkpad-trending-score.test.mjs.
//
//   score = 100 x base x confidence x gates x newness            (null = too little read: ranked last)
//
//   base       = sum(w x norm) over the KNOWN terms / sum(w) of those terms. A term whose input was not read is
//                dropped (never scored as 0), and `unread` names it.
//   confidence = 0.6 + 0.4 x coverage (coverage = known weight / all weight; a stand-in counts its reduced weight).
//                Under MIN_COVERAGE (0.15): null.
//
//   term       w     measures                                            norm
//   vol1h     0.20   last-hour volume (weighted above the day)           ln(1+v)/ln(1+$25k)
//   vol24h    0.12   24h volume                                          ln(1+v)/ln(1+$250k)
//   buyers    0.20   DISTINCT buying wallets in 24h (never trade count)  ln(1+n)/ln(1+150)
//              (unread: the 24h trade count stands in at 1/4 of the weight, and buyers stays in `unread`)
//   pressure  0.10   net buy pressure (buy-sell)/(buy+sell) USD          (p+1)/2
//   momentum  0.10   price change, 1h else 24h, CAPPED (-90%..+100%)     0.5 + 0.5 tanh(ch/50)
//   liquidity 0.06   pool depth                                          ln(1+l)/ln(1+$50k)
//   holders   0.12   holder growth when the previous count is known, else the holder count
//   recency   0.10   time since the last trade                           exp(-age/2h)
//
//   newness    1 + 0.3 x exp(-age/24h): a new token gets up to +30%, gone in a few days. Unknown age: 1.
//
//   gates (multiplied in, each named in `gates`):
//   thin        under MIN_TRADERS distinct traders (the trade count stands in: traders <= trades): x0.3 + 0.2/trader
//   noLiquidity liquidity read and under MIN_LIQ_USD: x0.3
//   oneWallet   one wallet over 40% of the volume: down to x0.35
//   cycling     over 30% of the volume round-tripped by the same wallets within ROUND_TRIP_SEC: down to x0.4
//   depth       24h volume over 25x liquidity: x0.4
//   unlocked    liquidity not effectively locked: x0.15 (the boards also list these last)
//   lookalike   a ticker or name copying a protected token: x0.2
//   redFlag     a failed token check or another red flag: x0.3
//
// Anti-wash on a trade tape (`trades`, when a caller has one): self-trades are dropped, a wallet's buy and sell within
// ROUND_TRIP_SEC cancel (both legs), and each wallet counts for at most WALLET_CAP of the cleaned volume. The tape's
// figures then replace the board's (volume, buyers, pressure, top wallet share, round-trip share).

export const TREND_W = { vol1h: 0.2, vol24h: 0.12, buyers: 0.2, pressure: 0.1, momentum: 0.1, liquidity: 0.06, holders: 0.12, recency: 0.1 } as const;
export type TrendTerm = keyof typeof TREND_W;
export type TrendGate = "thin" | "noLiquidity" | "oneWallet" | "cycling" | "depth" | "unlocked" | "lookalike" | "redFlag";

export const MIN_COVERAGE = 0.15;
export const MIN_TRADERS = 3;
export const MIN_LIQ_USD = 1_000;
export const WALLET_CAP = 0.25;
export const ROUND_TRIP_SEC = 600;
export const PUMP_CAP_PCT = 100;
const REF = { vol1h: 25_000, vol24h: 250_000, buyers: 150, txns: 600, liquidity: 50_000, holders: 1_000, growth: 0.5, recencySec: 7_200, newSec: 86_400 } as const;

/** One landed trade (USD). `to` = the counterparty when the tape knows it (a self-trade has to === wallet). */
export interface TrendTrade { wallet: string; side: "buy" | "sell"; usd: number; t: number; to?: string }

/** Every figure: null / undefined = not read. 0 = measured zero. */
export interface TrendingIn {
  vol1hUsd?: number | null; vol24hUsd: number | null;
  /** distinct buying wallets in 24h */ buyers24h?: number | null;
  /** distinct wallets that traded in 24h (falls back to buyers) */ traders24h?: number | null;
  txns24h: number | null;
  buyUsd24h?: number | null; sellUsd24h?: number | null;
  ch1h?: number | null; ch24h: number | null;
  liqUsd: number | null; holders: number | null; holdersPrev?: number | null;
  /** ms; 0 = unknown */ createdAtMs: number;
  /** unix sec */ lastTradeAt: number | null;
  /** the largest wallet's share of the volume, 0..1 */ topWalletShare?: number | null;
  /** volume round-tripped by the same wallets, 0..1 */ roundTripShare?: number | null;
  trades?: readonly TrendTrade[] | null;
  flags?: { unlocked?: boolean; lookalike?: boolean; redFlag?: boolean };
}

export interface TrendingOut {
  /** 0..100+, null = too little read to rank honestly (ranked last) */
  score: number | null;
  coverage: number;
  terms: Partial<Record<TrendTerm, number>>;
  gates: { key: TrendGate; factor: number }[];
  unread: TrendTerm[];
}

const known = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);
const logNorm = (x: number, ref: number) => clamp01(Math.log1p(Math.max(0, x)) / Math.log1p(ref));

export interface CleanTape { vol1hUsd: number; vol24hUsd: number; buyers: number; traders: number; buyUsd: number; sellUsd: number; topShare: number | null; roundTripShare: number | null; rawUsd: number }

/** The wash filter for a trade tape (24h window ending `nowSec`): self-trades out, same-wallet round trips within
 *  ROUND_TRIP_SEC cancelled on both legs, each wallet capped at WALLET_CAP of the cleaned volume. */
export function cleanTape(trades: readonly TrendTrade[], nowSec: number): CleanTape {
  const edge = nowSec - 86_400;
  const tape = trades
    .filter((x) => x && typeof x.wallet === "string" && x.wallet && known(x.usd) && x.usd > 0 && known(x.t) && x.t >= edge && x.t <= nowSec + 300 && (x.side === "buy" || x.side === "sell"))
    .map((x) => ({ w: x.wallet.toLowerCase(), side: x.side, usd: x.usd, t: x.t, self: !!x.to && x.to.toLowerCase() === x.wallet.toLowerCase() }))
    .sort((a, b) => a.t - b.t);
  const rawUsd = tape.reduce((s, x) => s + x.usd, 0);
  const legs = tape.filter((x) => !x.self).map((x) => ({ ...x, left: x.usd }));
  // round trips: each leg cancels against the same wallet's opposite legs inside the window (oldest first)
  let cycled = 0;
  for (let i = 0; i < legs.length; i++) {
    const a = legs[i];
    for (let j = i + 1; j < legs.length && a.left > 0; j++) {
      const b = legs[j];
      if (b.t - a.t > ROUND_TRIP_SEC) break;
      if (b.w !== a.w || b.side === a.side || b.left <= 0) continue;
      const m = Math.min(a.left, b.left);
      a.left -= m; b.left -= m; cycled += 2 * m;
    }
  }
  const kept = legs.filter((x) => x.left > 1e-9);
  const total = kept.reduce((s, x) => s + x.left, 0);
  const byWallet = new Map<string, number>();
  for (const x of kept) byWallet.set(x.w, (byWallet.get(x.w) ?? 0) + x.left);
  const cap = total * WALLET_CAP;
  const scale = new Map([...byWallet].map(([w, v]) => [w, v > cap ? cap / v : 1] as const));
  let vol24 = 0, vol1 = 0, buyUsd = 0, sellUsd = 0;
  const buyers = new Set<string>();
  for (const x of kept) {
    const v = x.left * (scale.get(x.w) ?? 1);
    vol24 += v;
    if (x.t >= nowSec - 3_600) vol1 += v;
    if (x.side === "buy") { buyUsd += v; buyers.add(x.w); } else sellUsd += v;
  }
  const top = total > 0 ? Math.max(...byWallet.values()) / total : null;
  return { vol1hUsd: vol1, vol24hUsd: vol24, buyers: buyers.size, traders: byWallet.size, buyUsd, sellUsd, topShare: top, roundTripShare: rawUsd > 0 ? (cycled + (rawUsd - legs.reduce((s, x) => s + x.usd, 0))) / rawUsd : null, rawUsd };
}

/** The score. Nothing unread is ever treated as zero: it is left out of the base and named in `unread`. */
export function trendingScore(m: TrendingIn, nowSec: number): TrendingOut {
  let vol1h = m.vol1hUsd ?? null, vol24h = m.vol24hUsd, buyers = m.buyers24h ?? null, traders = m.traders24h ?? m.buyers24h ?? null;
  let buyUsd = m.buyUsd24h ?? null, sellUsd = m.sellUsd24h ?? null, top = m.topWalletShare ?? null, cyc = m.roundTripShare ?? null;
  if (Array.isArray(m.trades) && m.trades.length) {
    const c = cleanTape(m.trades, nowSec);
    vol1h = c.vol1hUsd; vol24h = c.vol24hUsd; buyers = c.buyers; traders = c.traders; buyUsd = c.buyUsd; sellUsd = c.sellUsd; top = c.topShare; cyc = c.roundTripShare;
  }
  const terms: Partial<Record<TrendTerm, number>> = {};
  const unread: TrendTerm[] = [];
  let wSum = 0, sum = 0, covered = 0;
  const add = (k: TrendTerm, norm: number | null, wScale = 1) => {
    if (norm === null) { unread.push(k); return; }
    const w = TREND_W[k] * wScale;
    terms[k] = norm; wSum += w; sum += w * norm;
    covered += w; // a stand-in (the trade count for buyers) covers only its own reduced weight
  };
  add("vol1h", known(vol1h) ? logNorm(vol1h, REF.vol1h) : null);
  add("vol24h", known(vol24h) ? logNorm(vol24h, REF.vol24h) : null);
  if (known(buyers)) add("buyers", logNorm(buyers, REF.buyers));
  else if (known(m.txns24h)) { add("buyers", logNorm(m.txns24h, REF.txns), 0.25); unread.push("buyers"); }
  else unread.push("buyers");
  add("pressure", known(buyUsd) && known(sellUsd) && buyUsd + sellUsd > 0 ? (clamp01(((buyUsd - sellUsd) / (buyUsd + sellUsd) + 1) / 2)) : null);
  const ch = known(m.ch1h) ? m.ch1h : known(m.ch24h) ? m.ch24h : null;
  add("momentum", ch === null ? null : 0.5 + 0.5 * Math.tanh(Math.max(-90, Math.min(PUMP_CAP_PCT, ch)) / 50));
  add("liquidity", known(m.liqUsd) ? logNorm(m.liqUsd, REF.liquidity) : null);
  add("holders", known(m.holders) ? (known(m.holdersPrev) && m.holdersPrev > 0 ? clamp01(Math.max(0, m.holders / m.holdersPrev - 1) / REF.growth) : logNorm(m.holders, REF.holders)) : null);
  add("recency", known(m.lastTradeAt) ? (m.lastTradeAt <= 0 ? 0 : Math.exp(-Math.max(0, nowSec - m.lastTradeAt) / REF.recencySec)) : null);

  const all = Object.values(TREND_W).reduce((s, w) => s + w, 0);
  const coverage = covered / all;
  const gates: { key: TrendGate; factor: number }[] = [];
  const gate = (key: TrendGate, factor: number) => { if (factor < 1) gates.push({ key, factor: Math.max(0, factor) }); };
  const nTraders = known(traders) ? traders : null;
  const upper = nTraders ?? (known(m.txns24h) ? m.txns24h : null); // trades bound distinct traders from above
  if (upper !== null && upper < MIN_TRADERS) gate("thin", 0.3 + 0.2 * Math.max(0, upper));
  if (known(m.liqUsd) && m.liqUsd < MIN_LIQ_USD) gate("noLiquidity", 0.3);
  if (known(top) && top > 0.4) gate("oneWallet", 1 - 0.65 * clamp01((top - 0.4) / 0.6));
  if (known(cyc) && cyc > 0.3) gate("cycling", 1 - 0.6 * clamp01((cyc - 0.3) / 0.4));
  if (known(vol24h) && known(m.liqUsd) && m.liqUsd > 0 && vol24h > 25 * m.liqUsd) gate("depth", 0.4);
  if (m.flags?.unlocked) gate("unlocked", 0.15);
  if (m.flags?.lookalike) gate("lookalike", 0.2);
  if (m.flags?.redFlag) gate("redFlag", 0.3);
  if (coverage < MIN_COVERAGE || wSum <= 0) return { score: null, coverage, terms, gates, unread };
  const base = sum / wSum;
  const newness = m.createdAtMs > 0 ? 1 + 0.3 * Math.exp(-Math.max(0, nowSec - m.createdAtMs / 1000) / REF.newSec) : 1;
  const g = gates.reduce((p, x) => p * x.factor, 1);
  return { score: 100 * base * (0.6 + 0.4 * coverage) * g * newness, coverage, terms, gates, unread };
}

/** The ranking order: score high to low; an unscored token (null) after every scored one; ties keep the given order. */
export function rankByTrending<T>(items: readonly T[], inputOf: (i: T) => TrendingIn, nowSec: number): T[] {
  return items
    .map((i, n) => ({ i, n, s: trendingScore(inputOf(i), nowSec).score }))
    .sort((a, b) => (a.s === null ? (b.s === null ? a.n - b.n : 1) : b.s === null ? -1 : b.s - a.s || a.n - b.n))
    .map((x) => x.i);
}

/** The board row / market card a Starknet board holds, as the score's input (no tape, no wallet split on the board:
 *  those terms stay unread, and the 24h trade count stands in for buyers at a quarter of the weight). */
export function boardTrendInput(r: { volUsd: number | null; txns: number | null; ch1h?: number | null; ch24h: number | null; liqUsd?: number | null; holders: number | null; createdAt: number; lastTradeAt: number | null; lpLock?: string }, flags: { lookalike?: boolean; redFlag?: boolean } = {}): TrendingIn {
  return {
    vol24hUsd: r.volUsd, txns24h: r.txns, ch1h: r.ch1h ?? null, ch24h: r.ch24h, liqUsd: r.liqUsd ?? null, holders: r.holders,
    createdAtMs: r.createdAt, lastTradeAt: r.lastTradeAt, flags: { unlocked: r.lpLock === "not-effective", ...flags },
  };
}

/** "How Trending works", the tooltip every Trending list carries (honest, short). */
export const TRENDING_HOW =
  "How Trending works: tokens are ranked by landed on-chain activity only, never paid boosts. Recent volume counts most (the last hour above the day), then distinct wallets, net buying, holders, liquidity and how recently it traded. Price moves are capped so one pump can't top the list. Self-trades and quick same-wallet round trips are dropped, one wallet's share of volume is capped, and thin, unlocked or look-alike tokens are pushed down. New tokens get a small boost that fades within days. Anything we couldn't read is left out, never counted as zero. Featured tokens are pinned above the list and labelled; they are not ranked by it.";
