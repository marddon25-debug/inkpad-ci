import "server-only";
import { LruMap } from "@/lib/lruMap";
import { after } from "next/server";
import { snAddress, sameAddress } from "../../starknet/encode";
import { EXTRA_QUOTES, USDC, USDT } from "../../starknet/constants";
import { lastMarket, tokenMarket } from "./market";
import { quoteUsd } from "./prices";
import { snCall } from "./rpc";
import { kvLoad, kvSave } from "../kv";
import { fillsForQuote, flatUnfilled, gtWins, mainPoolFills, mergeFills } from "../../starknet/chartMerge";
import { chartFills, poolSetOf } from "../../starknet/poolSet";
import { getLaunch } from "./launches";
import { launchMarket, launchStatus } from "./tape";
import { gtHistory } from "./gtHistory";

/**
 * A Starknet token's price chart, per timeframe, in USD: Ekubo's own price history (VWAP, min and
 * max per bucket, every pool of the pair, up to 30 days back) converted with the quote's USD
 * history for the same buckets, then the exact on-chain fills of the main pool for the recent
 * part; GeckoTerminal's candles of the main pool win wherever they reach. Ekubo's min/max include
 * tiny side pools whose fills can sit far from the market, so wicks past 2x of the body are dropped.
 */
export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }
export const CHART_TF = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 } as const;
export type ChartTf = keyof typeof CHART_TF;

const SN_CHAIN = "23448594291968334";
// Ekubo answers at most ~100 buckets per request (and 30 days back): two pages per timeframe.
const PAGE = 99;
// (1h: 29 days, Ekubo's limit, owner 2026-12-06 "charts need history": 1h and 1d back to Nov 11 like DexScreener)
const SPAN: Record<ChartTf, number> = { "1m": 3 * 3600, "5m": 16 * 3600, "15m": 4 * 86400, "1h": 29 * 86400, "4h": 29 * 86400, "1d": 29 * 86400 };
interface Bucket { start: string; vwap: number; min: number; max: number; k_volume?: string }

async function history(base: string, quote: string, interval: number, start: number): Promise<Map<number, Bucket>> {
  const now = Math.floor(Date.now() / 1000);
  const pages: [number, number][] = [];
  for (let end = now; end > start; end -= interval * PAGE) pages.push([Math.max(start, end - interval * PAGE), end]);
  const got = await Promise.all(pages.map(async ([a, b]) => {
    // One retry: a single refused page would otherwise cut the chart short.
    const get = () => fetch(`https://prod-api.ekubo.org/price/${SN_CHAIN}/${base}/${quote}/history?interval=${interval}&start=${a}&end=${b}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    let r = await get().catch(() => null);
    if (!r?.ok) r = await new Promise((res) => setTimeout(res, 400)).then(get);
    if (!r?.ok) throw new Error(`Ekubo history ${r?.status ?? "unreachable"}`);
    return ((await r.json()) as { data?: Bucket[] }).data ?? [];
  }));
  return new Map(got.flat().filter((b) => b.vwap > 0).map((b) => [Math.floor(Date.parse(b.start) / 1000), b]));
}

const memo = new Map<string, { at: number; v: Candle[] }>();
const decMemo = new LruMap<string, number>(2000); // bounded, LRU (2026-12-07 perf audit)
async function decimalsOf(token: string): Promise<number> {
  const hit = decMemo.get(token);
  if (hit !== undefined) return hit;
  const d = Number(BigInt((await snCall(token, "decimals"))[0]));
  decMemo.set(token, d);
  return d;
}

type Quote = { address: string; symbol: string; decimals: number };
const isStable = (a: string) => [USDC.address, USDT.address].some((x) => sameAddress(x, a));
/** The pair a token's chart is drawn against, per token: worked out once (it needs the slow
 *  on-chain market read) and kept, so later charts never wait on that read. */
const quoteMemo = new LruMap<string, Quote>(2000); // bounded, LRU (2026-12-07 perf audit)
// v2: v1 stored USDC for tokens whose USDC pairs had a few hours of history, so $STARKPAD was drawn from its 25%-fee
// USDC side pool (fee-inclusive prices, 2-3x the market) instead of its main STRK pool (2026-12-06).
const QUOTE_KEY = (token: string) => `starknet:chartquote:v2:${token}`;
async function storedQuote(token: string): Promise<Quote | null> {
  const hit = quoteMemo.get(token);
  if (hit) return hit;
  const q = await Promise.race([kvLoad<Quote | null>(QUOTE_KEY(token), null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
  if (q?.address) quoteMemo.set(token, q);
  return q?.address ? q : null;
}

/** The pair a token's chart is drawn against (once known): the page merges its trades in the same pair. */
export const chartQuoteOf = (token: string) => quoteMemo.get(snAddress(token))?.address;
/** The main pool the chart's fills come from (once the market read named it): the page folds only that pool's trades. */
const poolMemo = new LruMap<string, string>(2000); // bounded, LRU (2026-12-07 perf audit)
export const chartPoolOf = (token: string) => poolMemo.get(snAddress(token));
/** The real pools whose fills draw the chart (lib/starknet/poolSet.ts; once the market read measured them): the page
 *  folds the same pools' trades. */
const poolsMemo = new LruMap<string, string[]>(2000); // bounded, LRU
export const chartPoolsOf = (token: string) => poolsMemo.get(snAddress(token));
const refreshing = new Set<string>();
const rebuilding = new Set<string>();
/** Never slow: a chart under 30 s old is served as is; one under 10 minutes is served at once and
 *  rebuilt behind it. */
/** A launch's quote token (its symbol and decimals, on chain once). */
async function launchQuote(l: { quote: string; quoteSymbol: string }): Promise<Quote> {
  return { address: snAddress(l.quote), symbol: l.quoteSymbol, decimals: await decimalsOf(snAddress(l.quote)).catch(() => 18) };
}

/** Built charts in the shared store too: a restart, another instance or the first visit to a timeframe draws the
 *  stored chart at once and rebuilds behind it (a cold build reads 2-4 Ekubo pages and the market: 2-18 s measured). */
const STORE = (k: string) => `starknet:chart:v2:${k}`; // v2: v1 holds charts drawn from the wrong pair
const storedAt = new LruMap<string, number>(2000); // bounded, LRU (2026-12-07 perf audit)
function persist(k: string, v: Candle[]) {
  if (!v.length || Date.now() - (storedAt.get(k) ?? 0) < 60_000) return;
  storedAt.set(k, Date.now());
  void kvSave(STORE(k), { at: Date.now(), v }).catch(() => {});
}

/** Opening one timeframe builds the token's others behind it, one at a time, so switching is instant. */
const warmedAt = new LruMap<string, number>(2000); // bounded, LRU (2026-12-07 perf audit)
function warmSiblings(token: string, tf: ChartTf) {
  if (Date.now() - (warmedAt.get(token) ?? 0) < 300_000) return;
  warmedAt.set(token, Date.now());
  const run = (async () => {
    for (const t of ["15m", "5m", "1h", "4h", "1d", "1m"] as ChartTf[]) {
      if (t === tf) continue;
      const h = memo.get(`${token}:${t}`);
      if (h && Date.now() - h.at < 600_000) continue;
      await starknetCandles(token, t, false).catch(() => null);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  })();
  try { after(() => run); } catch { /* not in a request */ }
}

export async function starknetCandles(tokenIn: string, tf: ChartTf, warm = true): Promise<Candle[]> {
  const token = snAddress(tokenIn);
  const k = `${token}:${tf}`;
  if (warm) warmSiblings(token, tf);
  let hit = memo.get(k);
  if (!hit) {
    const stored = await Promise.race([kvLoad<{ at: number; v: Candle[] } | null>(STORE(k), null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
    // (served at once; older than 10 minutes it still beats a blank chart, and is rebuilt behind it)
    if (stored?.v?.length && !memo.get(k)) memo.set(k, (hit = { at: Math.min(stored.at, Date.now() - 30_001), v: stored.v }));
    else hit = memo.get(k);
  }
  if (hit && Date.now() - hit.at < 30_000) return hit.v;
  // any age: what we have now beats waiting on a cold build; the next poll gets the rebuilt one
  if (hit && hit.v.length) {
    if (!refreshing.has(k)) {
      refreshing.add(k);
      const p = build(token, tf).catch(() => {}).finally(() => refreshing.delete(k));
      try {
        after(() => p); // a serverless instance finishes it after the response
      } catch {
        /* not in a request */
      }
    }
    return hit.v;
  }
  // One cold build per chart at a time: a new token opened by many at once (each build reads
  // ~4-8 pages of Ekubo's history) would otherwise multiply into its rate limit and empty charts.
  let run = building.get(k);
  if (!run) {
    run = build(token, tf).finally(() => building.delete(k));
    building.set(k, run);
  }
  return run.catch(() => memo.get(k)?.v ?? hit?.v ?? []);
}
const building = new Map<string, Promise<Candle[]>>();

/** `finer` candles rolled up onto `step` buckets, used only where `own` has no candle (own buckets win). */
export function fillFromFiner(own: Candle[], finer: Candle[], step: number): Candle[] {
  const have = new Set(own.map((c) => c.time));
  const roll = new Map<number, Candle>();
  for (const c of [...finer].sort((a, b) => a.time - b.time)) {
    const t = Math.floor(c.time / step) * step;
    if (have.has(t) || !(c.close > 0)) continue;
    const r = roll.get(t);
    if (!r) roll.set(t, { time: t, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
    else { r.high = Math.max(r.high, c.high); r.low = Math.min(r.low, c.low); r.close = c.close; r.volume += c.volume; }
  }
  return roll.size ? [...own, ...roll.values()].sort((a, b) => a.time - b.time) : own;
}

/** Switch a token's chart to its USDC pair only when its own pair has almost no history and USDC has plenty. */
export const preferUsdc = (ownBuckets: number, usdcBuckets: number) => ownBuckets < 3 && usdcBuckets >= 10;

/** An Ekubo bucket's wicks around its body. Ekubo's min/max span every pool of the pair, dust and high-fee side pools
 *  included: an extreme more than 2x beyond the body is such a pool, not the market, and is dropped (it used to be
 *  clamped to exactly 2x, so every bucket a dust pool touched drew a 2x spike); a real wick within 2x stays. */
export function ekuboWicks(top: number, bottom: number, max: number, min: number): [number, number] {
  const high = max > top && max <= top * 2 ? max : top;
  const low = min < bottom && min >= bottom / 2 ? min : bottom;
  return [high, low];
}

/** A chart that is only partly drawn (Ekubo's history unread, or no trade yet): served, but kept
 *  as already stale, so the very next read draws it again instead of pinning it for 10 minutes. */
const PARTIAL_AGE = 30_000;

async function build(token: string, tf: ChartTf): Promise<Candle[]> {
  const k = `${token}:${tf}`;
  const interval = CHART_TF[tf];
  const start = Math.floor(Date.now() / 1000) - SPAN[tf];
  // The on-chain market (main pool + its exact recent fills): waited on only when the pair is
  // not yet known; otherwise history draws the chart and the fills join if they are ready in time.
  const tmP = tokenMarket(token, EXTRA_QUOTES).catch(() => null);
  const known = await storedQuote(token);
  // (a read slower than 1.5 s: the last market this server read, so the chart never alternates
  // between a drawing with the fills and one without them)
  let tm = known ? ((await Promise.race([tmP, new Promise<null>((r) => setTimeout(() => r(null), 1500))])) ?? lastMarket(token)) : await tmP;
  // A STARKPad launch the market read can't place yet (its pool not indexed, no trade to reveal
  // it): drawn from its own pool and tape, against its quote.
  const launch = !tm && !known ? await getLaunch(token).catch(() => null) : null;
  if (!tm && !known && !launch) return memo.get(k)?.v ?? [];
  let quote: Quote = known ?? tm?.quote ?? (await launchQuote(launch!));
  if (!known && !tm) quoteMemo.set(token, quote); // (in memory only: the market read decides for good)
  if (!known && tm) {
    // The main pool's quote, as DexScreener / GeckoTerminal draw it. Only a pair Ekubo keeps (almost) no history for
    // is drawn against USDC instead, when that pair has the history: a USDC side pool with a few hours of trades must
    // never replace the main pool (it did: $STARKPAD 2026-12-06, candles 3x the market).
    if (!isStable(quote.address)) {
      const [own, usd] = await Promise.all([
        history(token, quote.address, CHART_TF["1h"], Math.floor(Date.now() / 1000) - 4 * 86400).catch(() => new Map()),
        history(token, USDC.address, CHART_TF["1h"], Math.floor(Date.now() / 1000) - 4 * 86400).catch(() => new Map()),
      ]);
      if (preferUsdc(own.size, usd.size)) quote = USDC;
    }
    quoteMemo.set(token, quote);
    void kvSave(QUOTE_KEY(token), quote).catch(() => {});
  }
  const stable = isStable(quote.address);
  // Ekubo's history refused (it rate-limits bursts: production served EMPTY charts for 6 of the 20
  // busiest tokens on some timeframes, with their trades listed beside them): the last good chart
  // if there is one, else the on-chain fills alone (exact for the trades shown), marked partial.
  let partial = false;
  const [px, qUsd, nowUsd, tdec] = await Promise.all([
    // A token Ekubo hasn't indexed yet comes back as an empty list, and its on-chain fills are then
    // the whole chart.
    history(token, quote.address, interval, start).catch((e) => {
      if (memo.get(k)?.v.length) throw e;
      partial = true;
      return new Map<number, Bucket>();
    }),
    // (the quote's USD history unread: the last good chart if there is one; else today's quote
    // price for every bucket, marked partial so the next read draws it properly)
    stable ? Promise.resolve(null) : history(quote.address, USDC.address, interval, start).catch((e) => {
      if (memo.get(k)?.v.length) throw e;
      partial = true;
      return null;
    }),
    stable ? Promise.resolve(1) : quoteUsd(quote.address, quote.decimals).catch(() => tm?.quoteUsd ?? 0),
    decimalsOf(token).catch(() => 18),
  ]);
  // Nothing in Ekubo's history yet (a fresh launch): its fills are the whole chart, so wait for them.
  if (!tm && px.size < 2) tm = await tmP;
  const tape = !tm && launch ? await launchMarket(launch).catch(() => null) : null;
  // Ekubo's prices are RAW ratios (base units of quote per base unit of token): scale by decimals.
  const scaleP = 10 ** (tdec - quote.decimals);
  const scaleQ = 10 ** (quote.decimals - USDC.decimals);
  // The quote's USD price per bucket; a bucket with no quote trades uses the last one before it.
  const qKeys = qUsd ? [...qUsd.keys()].sort((a, b) => a - b) : [];
  let qi = 0, qLast = qKeys.length ? qUsd!.get(qKeys[0])!.vwap * scaleQ : nowUsd;
  const usdAt = (t: number) => {
    if (stable) return 1;
    while (qi < qKeys.length && qKeys[qi] <= t) qLast = qUsd!.get(qKeys[qi++])!.vwap * scaleQ;
    return qLast || nowUsd;
  };
  const out: Candle[] = [];
  let prev = 0;
  for (const t of [...px.keys()].sort((a, b) => a - b)) {
    const b = px.get(t)!;
    const u = usdAt(t) * scaleP;
    const close = b.vwap * u;
    const open = prev || close;
    const top = Math.max(open, close), bottom = Math.min(open, close);
    // Wicks always contain the body; Ekubo's min/max (every pool, tiny side pools included) count
    // only within 2x of it (ekuboWicks: beyond that it is a dust pool and dropped, not drawn at 2x).
    // (2x, not 15%: the 15% clamp flattened real meme moves into stubs, "wicks are missing", owner
    // 2026-12-06; GT's candles replace these wherever GT answered, fills after GT's span)
    const [high, low] = ekuboWicks(top, bottom, b.max * u, b.min * u);
    // k_volume = volume0 * volume1 (raw): the quote side is sqrt(k * price).
    const kv = Number(b.k_volume ?? 0);
    const volQuote = kv > 0 ? Math.sqrt(kv * b.vwap) / 10 ** quote.decimals : 0;
    out.push({ time: t, open, close, high, low, volume: Number.isFinite(volQuote) ? volQuote * usdAt(t) : 0 });
    prev = close;
  }
  // The exact on-chain fills, bucket by bucket (lib/starknet/chartMerge: the same rule the token
  // page applies to the trades it shows).
  if (tm?.poolId && fillsForQuote([{ time: 0, priceUsd: 1, valueUsd: 0, pool: tm.poolId }], quote.address).length) poolMemo.set(token, tm.poolId);
  // (every REAL pool's fills, each at its own pool's price after the trade; a dust pool never draws a candle. Before the
  // market read measured the pools: the main pool's fills in the chart's own pair, as before.)
  const pset = poolSetOf(tm?.pools);
  if (pset?.real?.length) poolsMemo.set(token, [...pset.real]);
  const raw = tm?.trades ?? tape?.trades ?? [];
  const fills = chartFills(raw, pset) ?? mainPoolFills(fillsForQuote(raw, quote.address), tm?.poolId);
  // (a bucket after the oldest fill with no fill of these pools is flat: Ekubo's VWAP there is a side pool's, chartMerge)
  if (fills.length) out.splice(0, out.length, ...flatUnfilled(mergeFills(out, fills, interval), fills, interval));
  // Older history from GeckoTerminal (fetched here, stored for good): every bucket before our first
  // fill, back to the pool's creation (1000 candles: 41 days at 1h). Owner 2026-12-06: "charts need history".
  const gt = await gtHistory(token, tf).catch(() => []);
  // GT draws the main pool (its deepest by reserve, lib/server/starknet/gtHistory): its candles win for every bucket it
  // covers, ours draw only what came after its last stored candle (ours: Ekubo's all-pool VWAP + fills).
  if (gt.length) out.splice(0, out.length, ...gtWins(out, gt, interval));
  // 4h / 1d never show less history than 1h: Ekubo has no 1d interval (0 buckets) and returns only buckets with swaps,
  // and GT's coarse candles may not be stored yet. Every bucket the 1h series covers and this one lacks is rolled up
  // from it (the 1h chart is built, or read from the store, first).
  if (tf === "4h" || tf === "1d") {
    const h1 = memo.get(`${token}:1h`)?.v ?? (await starknetCandles(token, "1h", false).catch(() => [] as Candle[]));
    if (h1.length) out.splice(0, out.length, ...fillFromFiner(out, h1, interval));
  }
  // No history and no trade yet (a launch minutes old): one candle at the pool's price now, so the
  // chart shows where it trades instead of nothing.
  // (2026-12-07 audit L1: the launch record was read only when neither the pair nor the market was known, so a known
  // pair with no trades had no price here, the chart came back empty and the page drew its "No trades yet" note over
  // an empty-pool message; it is read here whatever is known, and the page shows the note over this one flat candle)
  if (!out.length) {
    const ln = launch ?? (tm?.priceUsd || tape?.priceUsd ? null : await getLaunch(token).catch(() => null));
    const now = tm?.priceUsd || tape?.priceUsd || (ln ? (await launchStatus(ln).catch(() => null))?.priceUsd : 0) || 0;
    if (now > 0) {
      const t = Math.floor(Date.now() / 1000 / interval) * interval;
      out.push({ time: t, open: now, high: now, low: now, close: now, volume: 0 });
    }
    partial = true;
  }
  // A rebuild that came back much shorter than the chart already shown (part of the history
  // unread) does not replace it.
  const shown = memo.get(k);
  if (shown && out.length < shown.v.length * 0.6 && Date.now() - shown.at < 3_600_000) return shown.v;
  if (!out.length) return shown?.v ?? out; // nothing at all: never remembered
  memo.set(k, { at: partial ? Date.now() - PARTIAL_AGE : Date.now(), v: out });
  if (!partial) persist(k, out);
  // Drawn without the on-chain fills (their read was still running): redraw with them as soon as
  // they land, so the chart's last candles always agree with the trades list.
  if (!tm && !launch && !rebuilding.has(k)) {
    rebuilding.add(k);
    const p = tmP.then((t) => (t ? build(token, tf) : null)).catch(() => {}).finally(() => rebuilding.delete(k));
    try {
      after(() => p);
    } catch {
      /* not in a request */
    }
  }
  if (memo.size > 500) memo.delete(memo.keys().next().value!);
  return out;
}
