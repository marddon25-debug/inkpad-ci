// The owner dashboard's numbers (app/(site)/owner/stats, GET /api/owner/stats), pure: no network, no server imports, so
// scripts/owner-stats.test.mjs runs every rule here offline.
//
// Sources, all of them things the site already stores (nothing here or in lib/server/ownerStats.ts scans a chain):
//   - the trade index (lib/server/tradeStore.ts, SQLite): the Starknet pool tapes ("term" streams: every on-chain trade
//     of a token the site follows, whichever app sent it) and the curve pad's trades ("sncurve" streams);
//   - the points ledger (starknet:points:v1): trades sent through STARKPad, counted from their own receipts by the
//     platform fee they paid;
//   - the referral ledger (starknet:referrals:v1), the launch index (starknet:launches:index:v2) and the stock orders
//     (snb:order:*).
// A number that no store holds is null and the page prints "-": nothing is estimated.

import type { VisitStats } from "./visits";

export const DAY_S = 86_400;
export const WINDOWS = [1, 7, 30] as const;
export type WindowDays = (typeof WINDOWS)[number];
/** A single stored trade above this is left out of the sums (a blended old fill read as one giant trade). */
export const TRADE_USD_MAX = 10_000_000;

export interface WinRow { trades: number; usd: number }
export interface PoolToken { token: string; symbol: string; ours: boolean; trades: number; usd1: number; usd7: number; usd30: number }
export interface CurveToken { token: string; trades: number; strk1: number; strk7: number; strk30: number }
export interface DayRow { day: number; trades: number; usd: number; curveTrades: number; curveStrk: number; curveFeesStrk: number; traders: number }
export interface TradeStats {
  ok: boolean;
  error?: string;
  /** the read stopped at its time budget or stream cap: the sums cover only part of the index */
  partial: boolean;
  streams: { pool: number; curve: number };
  /** unique wallets with a stored trade (pool or curve), any app */
  traders: Record<string, number>;
  /** the same, on STARKPad launches and $STARKPAD only */
  tradersOurs: Record<string, number>;
  pool: Record<string, WinRow>;
  poolOurs: Record<string, WinRow>;
  curve: Record<string, { trades: number; strk: number; feesStrk: number }>;
  days: DayRow[];
  topPool: PoolToken[];
  topCurve: CurveToken[];
  ms: number;
}

/**
 * The trade-index read, as SOURCE TEXT: it runs inside a worker thread (lib/server/ownerStats.ts), so a 30-day read
 * never holds the server's request thread, and the test runs the very same text. Plain JavaScript, no imports, no
 * closures: `tradeStats(DatabaseSync, input)` with input { path, now (unix s), ours: canonical token addresses always
 * counted as ours, maxUsd, budgetMs, maxStreams }. The database is opened READ-ONLY.
 *
 * Pool tapes: one row per transaction and token (a transaction stored twice, or as several legs, counts once, at its
 * largest leg), pending rows left out. Curve trades: every stored row (a bundle's buys are separate trades).
 */
export const TRADE_STATS_FN = String.raw`
function tradeStats(DatabaseSync, input) {
  var started = Date.now();
  var DAY = 86400, WINS = [1, 7, 30];
  var now = Math.floor(input.now), since = now - 30 * DAY;
  var canon = function (a) { try { return "0x" + BigInt(String(a)).toString(16); } catch (e) { return ""; } };
  var oursSet = new Set((input.ours || []).map(canon).filter(Boolean));
  var maxUsd = input.maxUsd > 0 ? input.maxUsd : 1e7;
  var win = function () { return { 1: { trades: 0, usd: 0 }, 7: { trades: 0, usd: 0 }, 30: { trades: 0, usd: 0 } }; };
  var cwin = function () { return { 1: { trades: 0, strk: 0, feesStrk: 0 }, 7: { trades: 0, strk: 0, feesStrk: 0 }, 30: { trades: 0, strk: 0, feesStrk: 0 } }; };
  var out = { ok: true, partial: false, streams: { pool: 0, curve: 0 }, traders: {}, tradersOurs: {}, pool: win(), poolOurs: win(), curve: cwin(), days: [], topPool: [], topCurve: [], ms: 0 };
  var db = new DatabaseSync(input.path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1; PRAGMA busy_timeout = 2000; PRAGMA cache_size = -2048; PRAGMA mmap_size = 0;");
    var streams = [];
    var srows = db.prepare("SELECT id, j FROM streams WHERE id LIKE 'term|starknet|%' OR id LIKE 'sncurve|starknet|%'").all();
    for (var i = 0; i < srows.length; i++) {
      try { var st = JSON.parse(String(srows[i].j)); if (st && st.chain === "starknet" && (st.kind === "term" || st.kind === "sncurve")) streams.push(st); } catch (e) { /* a corrupt row */ }
    }
    var curveTokens = new Set(streams.filter(function (s) { return s.kind === "sncurve" && s.ours; }).map(function (s) { return canon(s.token); }));
    var isOurs = function (s) { var t = canon(s.token); return !!s.ours || oursSet.has(t) || curveTokens.has(t); };
    // newest activity first, so a read that runs out of budget still covers the busiest tokens
    streams.sort(function (a, b) { return (b.synced || 0) - (a.synced || 0); });
    var maxStreams = input.maxStreams > 0 ? input.maxStreams : 3000, budget = input.budgetMs > 0 ? input.budgetMs : 15000;
    var last = new Map(), lastOurs = new Map(), dayTraders = new Map(), days = new Map();
    var day = function (d) { var r = days.get(d); if (!r) { r = { day: d, trades: 0, usd: 0, curveTrades: 0, curveStrk: 0, curveFeesStrk: 0, traders: 0 }; days.set(d, r); } return r; };
    var seen = function (who, t, ours) {
      var k = canon(who); if (!k) return;
      if ((last.get(k) || 0) < t) last.set(k, t);
      if (ours && (lastOurs.get(k) || 0) < t) lastOurs.set(k, t);
      var d = Math.floor(t / DAY), set = dayTraders.get(d); if (!set) { set = new Set(); dayTraders.set(d, set); } set.add(k);
    };
    var qPool = db.prepare("SELECT tx, MAX(t) AS t, MAX(v) AS v, MIN(w) AS w FROM (SELECT tx, t, json_extract(j, '$.valueUsd') AS v, json_extract(j, '$.trader') AS w FROM trades WHERE s = ? AND t >= ? AND COALESCE(json_extract(j, '$.pending'), 0) = 0) GROUP BY tx");
    var qCurve = db.prepare("SELECT t, json_extract(j, '$.user') AS w, json_extract(j, '$.quote') AS q, json_extract(j, '$.fees') AS f FROM trades WHERE s = ? AND t >= ?");
    var qSym = db.prepare("SELECT json_extract(j, '$.info.symbol') AS sym FROM snaps WHERE id = ?");
    var pools = [], curves = [];
    for (var n = 0; n < streams.length; n++) {
      if (n >= maxStreams || Date.now() - started > budget) { out.partial = true; break; }
      var s = streams[n], ours = isOurs(s);
      if (s.kind === "term") {
        out.streams.pool++;
        var tok = { token: s.token, id: s.id, symbol: "", ours: ours, trades: 0, usd1: 0, usd7: 0, usd30: 0 };
        var rows = qPool.all(s.id, since);
        for (var r = 0; r < rows.length; r++) {
          var t = Number(rows[r].t), v = Number(rows[r].v);
          if (!(t >= since) || t > now + 600 || !Number.isFinite(v) || v < 0 || v > maxUsd) continue;
          var age = now - t;
          for (var w = 0; w < 3; w++) if (age < WINS[w] * DAY) { out.pool[WINS[w]].trades++; out.pool[WINS[w]].usd += v; if (ours) { out.poolOurs[WINS[w]].trades++; out.poolOurs[WINS[w]].usd += v; } }
          tok.trades++; tok.usd30 += v; if (age < 7 * DAY) tok.usd7 += v; if (age < DAY) tok.usd1 += v;
          var dr = day(Math.floor(t / DAY)); dr.trades++; dr.usd += v;
          seen(rows[r].w, t, ours);
        }
        if (tok.trades) pools.push(tok);
      } else {
        out.streams.curve++;
        var ct = { token: s.token, trades: 0, strk1: 0, strk7: 0, strk30: 0 };
        var crow = qCurve.all(s.id, since);
        for (var c = 0; c < crow.length; c++) {
          var tt = Number(crow[c].t), q = Number(crow[c].q) / 1e18, f = Number(crow[c].f) / 1e18;
          if (!(tt >= since) || tt > now + 600 || !Number.isFinite(q) || q < 0) continue;
          if (!Number.isFinite(f) || f < 0) f = 0;
          var cage = now - tt;
          for (var cw = 0; cw < 3; cw++) if (cage < WINS[cw] * DAY) { var o = out.curve[WINS[cw]]; o.trades++; o.strk += q; o.feesStrk += f; }
          ct.trades++; ct.strk30 += q; if (cage < 7 * DAY) ct.strk7 += q; if (cage < DAY) ct.strk1 += q;
          var cd = day(Math.floor(tt / DAY)); cd.curveTrades++; cd.curveStrk += q; cd.curveFeesStrk += f;
          seen(crow[c].w, tt, true);
        }
        if (ct.trades) curves.push(ct);
      }
    }
    var count = function (m, d) { var k = 0, lim = now - d * DAY; m.forEach(function (t) { if (t > lim) k++; }); return k; };
    for (var x = 0; x < 3; x++) { out.traders[WINS[x]] = count(last, WINS[x]); out.tradersOurs[WINS[x]] = count(lastOurs, WINS[x]); }
    days.forEach(function (r, d) { r.traders = (dayTraders.get(d) || new Set()).size; });
    out.days = Array.from(days.values()).sort(function (a, b) { return b.day - a.day; });
    pools.sort(function (a, b) { return b.usd30 - a.usd30; });
    out.topPool = pools.slice(0, 15).map(function (p) {
      var sym = ""; try { var g = qSym.get(p.id); sym = g && typeof g.sym === "string" ? g.sym.slice(0, 24) : ""; } catch (e) { /* no snapshot */ }
      return { token: p.token, symbol: sym, ours: p.ours, trades: p.trades, usd1: p.usd1, usd7: p.usd7, usd30: p.usd30 };
    });
    curves.sort(function (a, b) { return b.strk30 - a.strk30; });
    out.topCurve = curves.slice(0, 15);
  } finally {
    try { db.close(); } catch (e) { /* closed */ }
  }
  out.ms = Date.now() - started;
  return out;
}
`;

/** The worker's whole program: the function above, run once on `workerData`, the answer posted back. */
export const TRADE_STATS_WORKER = `${TRADE_STATS_FN}
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
let res;
try { res = tradeStats(DatabaseSync, workerData); } catch (e) { res = { ok: false, error: String((e && e.message) || e).slice(0, 200) }; }
parentPort.postMessage(res);
`;

// ── the points ledger: trades sent through STARKPad (lib/starknet/points.ts PointsState) ─────────────────────────────
const DAY_MS = 86_400_000, WEEK_MS = 7 * DAY_MS, MONDAY0 = 4 * DAY_MS;
const dayIdx = (t: number) => Math.floor(t / DAY_MS);
const weekIdx = (t: number) => Math.floor((t - MONDAY0) / WEEK_MS);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export interface PointsSummary {
  season: number; seasonStart: number;
  /** wallets that paid a STARKPad fee: this season, this week (Monday 00:00 UTC), today (UTC) */
  wallets: number; walletsWeek: number; walletsToday: number;
  /** counted trades this season */
  trades: number;
  /** fees those trades paid STARKPad this week, USD at the time of each trade */
  feesWeekUsd: number;
  /** season points / 100: a FLOOR for the season's fees (points are capped per wallet per day) */
  feesSeasonFloorUsd: number;
  topFeeTokensWeek: { token: string; usd: number }[];
}
export function summarizePoints(s: unknown, nowMs: number): PointsSummary | null {
  const st = s as { season?: unknown; seasonStart?: unknown; wallets?: Record<string, { s?: unknown; wk?: unknown; d?: unknown; n?: unknown }>; tokens?: Record<string, { wk?: unknown; u?: unknown }> } | null;
  if (!st || typeof st !== "object" || typeof st.wallets !== "object" || !st.wallets) return null;
  const wk = weekIdx(nowMs), d = dayIdx(nowMs);
  let wallets = 0, walletsWeek = 0, walletsToday = 0, trades = 0, pts = 0;
  for (const w of Object.values(st.wallets)) {
    if (!w || num(w.n) <= 0) continue;
    wallets++;
    trades += num(w.n);
    pts += Math.max(0, num(w.s));
    if (num(w.wk) === wk) walletsWeek++;
    if (num(w.d) === d) walletsToday++;
  }
  const tokens = Object.entries(st.tokens ?? {}).filter(([, v]) => v && num(v.wk) === wk && num(v.u) > 0).map(([token, v]) => ({ token, usd: num(v.u) }));
  tokens.sort((a, b) => b.usd - a.usd);
  return {
    season: num(st.season), seasonStart: num(st.seasonStart), wallets, walletsWeek, walletsToday, trades,
    feesWeekUsd: tokens.reduce((a, t) => a + t.usd, 0), feesSeasonFloorUsd: pts / 100, topFeeTokensWeek: tokens.slice(0, 10),
  };
}

// ── the referral ledger (lib/server/starknet/referrals.ts State) ────────────────────────────────────────────────
export interface QuoteMeta { address: string; symbol: string; decimals: number }
export interface TokenAmount { token: string; symbol: string; decimals: number; raw: string; amount: number }
export interface ReferralSummary { referrers: number; referrersOwed: number; boundTraders: number; trades: number; owed: TokenAmount[]; paid: TokenAmount[] }
const canon = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
function addRaw(into: Map<string, bigint>, m: unknown) {
  if (!m || typeof m !== "object") return;
  for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
    try { const n = BigInt(String(v)); if (n > 0n) into.set(canon(k) || k, (into.get(canon(k) || k) ?? 0n) + n); } catch { /* not an amount */ }
  }
}
function amounts(m: Map<string, bigint>, quotes: readonly QuoteMeta[]): TokenAmount[] {
  const meta = new Map(quotes.map((q) => [canon(q.address), q]));
  return [...m].map(([token, raw]) => {
    const q = meta.get(token);
    return { token, symbol: q?.symbol ?? "", decimals: q?.decimals ?? 0, raw: raw.toString(), amount: q ? Number(raw) / 10 ** q.decimals : NaN };
  }).sort((a, b) => a.symbol.localeCompare(b.symbol));
}
export function summarizeReferrals(s: unknown, quotes: readonly QuoteMeta[]): ReferralSummary | null {
  const st = s as { bind?: Record<string, string>; books?: Record<string, { owed?: unknown; paid?: unknown; trades?: unknown }> } | null;
  if (!st || typeof st !== "object" || typeof st.books !== "object" || !st.books) return null;
  const owed = new Map<string, bigint>(), paid = new Map<string, bigint>();
  let trades = 0, referrersOwed = 0;
  const books = Object.values(st.books);
  for (const b of books) {
    if (!b) continue;
    const mine = new Map<string, bigint>();
    addRaw(mine, b.owed);
    if (mine.size) referrersOwed++;
    addRaw(owed, b.owed);
    addRaw(paid, b.paid);
    trades += num(b.trades);
  }
  return { referrers: books.length, referrersOwed, boundTraders: Object.keys(st.bind ?? {}).length, trades, owed: amounts(owed, quotes), paid: amounts(paid, quotes) };
}

// ── launches (the launch index rows: { token, symbol, name, createdAt }) ──────────────────────────────────────────
export interface LaunchSummary { total: number; new: Record<string, number>; latest: { token: string; symbol: string; createdAt: number }[] }
/** Seconds or milliseconds, as milliseconds. */
const toMs = (t: unknown) => { const n = num(t); return n > 0 && n < 1e12 ? n * 1000 : n; };
export function summarizeLaunches(index: unknown, nowMs: number): LaunchSummary | null {
  if (!Array.isArray(index)) return null;
  const rows = index.filter((r) => r && typeof r.token === "string").map((r) => ({ token: String(r.token), symbol: String(r.symbol ?? "").slice(0, 24), createdAt: toMs(r.createdAt) }));
  const fresh: Record<string, number> = {};
  for (const d of WINDOWS) fresh[d] = rows.filter((r) => r.createdAt > nowMs - d * DAY_MS && r.createdAt <= nowMs + 600_000).length;
  return { total: rows.length, new: fresh, latest: [...rows].sort((a, b) => b.createdAt - a.createdAt).slice(0, 8) };
}

// ── tokenized-stock orders (lib/server/starknet/stockRouteB.ts RouteBOrder rows) ───────────────────────────────────
export interface StockWin { orders: number; buys: number; sells: number; delivered: number; paidBuys: number; buyUsdc: number; feeUsdc: number }
export interface StockSummary {
  total: number;
  win: Record<string, StockWin>;
  /** per UTC day (unix day number), newest first: orders made, and the Starknet buy fee of buys whose payment landed */
  days: { day: number; orders: number; feeUsdc: number }[];
  byState: Record<string, number>;
  topTickers: { ticker: string; orders: number; buyUsdc: number }[];
  latest: { hash: string; side: string; ticker: string; state: string; created: number; usdc: number | null }[];
}
const usd6 = (v: unknown): number | null => { try { return typeof v === "string" && /^\d+$/.test(v) ? Number(BigInt(v)) / 1e6 : null; } catch { return null; } };
/**
 * A buy's money counts only once its payment was READ ON STARKNET by the keeper (`snTx` set): an order that was only
 * quoted or confirmed moved nothing. `buyUsdc` is the USDC sent on to the route (ls.amount6) plus the Starknet fee
 * (extraFee6, 2.5% of what the buyer paid, to the fee wallet in the same transaction). The route's own on-chain fee
 * is paid on the stock chain: it is counted in feeUsdc (not in buyUsdc) once the order is delivered.
 */
export function summarizeStockOrders(orders: readonly unknown[], nowMs: number): StockSummary {
  const win: Record<string, StockWin> = {};
  for (const d of WINDOWS) win[d] = { orders: 0, buys: 0, sells: 0, delivered: 0, paidBuys: 0, buyUsdc: 0, feeUsdc: 0 };
  const byState: Record<string, number> = {}, days = new Map<number, { day: number; orders: number; feeUsdc: number }>(), tick = new Map<string, { ticker: string; orders: number; buyUsdc: number }>();
  const rows: StockSummary["latest"] = [];
  for (const x of orders) {
    const o = x as { hash?: unknown; side?: unknown; ticker?: unknown; state?: unknown; created?: unknown; snTx?: unknown; extraFee6?: unknown; ls?: { amount6?: unknown }; quote?: { costs?: { feeUsdg?: unknown } } } | null;
    if (!o || typeof o !== "object" || (o.side !== "buy" && o.side !== "sell")) continue;
    const created = toMs(o.created), state = String(o.state ?? ""), ticker = String(o.ticker ?? "").slice(0, 12).toUpperCase();
    const paid = o.side === "buy" && typeof o.snTx === "string" && !!o.snTx;
    // owner 2026-12-15: the route's on-chain fee (0.5%, both sides) counts too, once the order was delivered (it is
    // taken when the order fills); the amount is the one the order saved with its quote (quote.costs.feeUsdg)
    const chainFee = state === "delivered" ? usd6(o.quote?.costs?.feeUsdg) ?? 0 : 0;
    const fee = (paid ? usd6(o.extraFee6) ?? 0 : 0) + chainFee, sent = paid ? usd6(o.ls?.amount6) ?? 0 : 0;
    byState[state] = (byState[state] ?? 0) + 1;
    const age = nowMs - created;
    for (const d of WINDOWS) {
      if (age < 0 || age >= d * DAY_MS) continue;
      const w = win[d];
      w.orders++;
      if (o.side === "buy") w.buys++; else w.sells++;
      if (state === "delivered") w.delivered++;
      if (paid) { w.paidBuys++; w.buyUsdc += sent + (fee - chainFee); }
      w.feeUsdc += fee;
    }
    if (age >= 0 && age < 30 * DAY_MS) {
      const d = dayIdx(created), r = days.get(d) ?? { day: d, orders: 0, feeUsdc: 0 };
      r.orders++; r.feeUsdc += fee; days.set(d, r);
      const t = tick.get(ticker) ?? { ticker, orders: 0, buyUsdc: 0 };
      t.orders++; t.buyUsdc += sent + (paid ? fee - chainFee : 0); tick.set(ticker, t);
    }
    rows.push({ hash: String(o.hash ?? ""), side: o.side, ticker, state, created, usdc: o.side === "buy" ? usd6(o.ls?.amount6) : null });
  }
  return {
    total: rows.length, win, byState,
    days: [...days.values()].sort((a, b) => b.day - a.day),
    topTickers: [...tick.values()].sort((a, b) => b.buyUsdc - a.buyUsdc || b.orders - a.orders).slice(0, 10),
    latest: rows.sort((a, b) => b.created - a.created).slice(0, 12),
  };
}

/** What GET /api/owner/stats answers. A null part = that store did not answer or holds nothing readable: "-". */
export interface OwnerStats {
  at: number;
  /** how long an answer is kept (ms): the page shows when the next fresh read is possible */
  ttlMs: number;
  /** the site's own visit and wallet counts (lib/visits.ts) */
  visits: VisitStats | null;
  trades: TradeStats | null;
  points: PointsSummary | null;
  referrals: ReferralSummary | null;
  launches: LaunchSummary | null;
  stocks: StockSummary | null;
  /** why a part is null, in plain words (owner-only page) */
  notes: string[];
}
