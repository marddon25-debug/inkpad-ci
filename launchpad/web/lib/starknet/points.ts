// STARKPad trading points (owner 2026-12-07: "rewarding users"). Pure and dependency-free: the server half
// (lib/server/starknet/points.ts) reads the chain and stores; scripts/starknet-points.test.mjs pins every rule here.
//
// Rules:
//   - points come only from a LANDED trade's own receipt: the transaction's sender is the trader (never a client
//     claim), and the points are its STARKPad platform fee in USD x 100 (1 point per $0.01 of fee). Volume never
//     counts, so wash trading only ever buys points at the fee rate (and the daily cap bounds even that);
//   - a round trip (the same wallet, the same token, opposite directions within 10 minutes) earns nothing: both legs
//     are voided, in whichever order they are reported;
//   - at most POINTS_DAY_CAP_DEFAULT points per wallet per UTC day (STARKPAD_POINTS_DAY_CAP);
//   - the flagged sybil clusters of the airdrop analysis (lib/starknet/sybil.json: wallets and their funders) and the
//     platform's own accounts never earn;
//   - the store is bounded: at most POINTS_MAX_WALLETS wallets, POINTS_LEGS_MAX recent legs each, POINTS_MAX_TOKENS
//     tokens of creator stats.
// Points are points: no token value is promised; the owner decides any payout later, by hand.
import SYBIL from "./sybil.json";

export const POINTS_PER_USD = 100;
export const POINTS_DAY_CAP_DEFAULT = 5_000;
export const ROUND_TRIP_MS = 10 * 60_000;
/** A trade must be reported within this long of landing (so a round trip can never hide by reporting late). */
export const RECORD_MAX_AGE_MS = 30 * 60_000;
/** Legs are kept this long: longer than the report window + the round-trip window. */
export const LEG_KEEP_MS = 60 * 60_000;
export const POINTS_LEGS_MAX = 40;
export const POINTS_MAX_WALLETS = 10_000;
export const POINTS_MAX_TOKENS = 3_000;
export const BOARD_SIZE = 100;
const DAY = 86_400_000, WEEK = 7 * DAY, MONDAY0 = 4 * DAY; // 1970-01-05 was a Monday

/** UTC day number and ISO-week number (weeks start Monday 00:00 UTC). */
export const dayIdx = (t: number) => Math.floor(t / DAY);
export const weekIdx = (t: number) => Math.floor((t - MONDAY0) / WEEK);
export const weekStart = (w: number) => w * WEEK + MONDAY0;

/** STARKPAD_POINTS_DAY_CAP: whole 1-10,000,000, default 5,000. */
export function dayCap(raw: string | undefined): number {
  const s = (raw ?? "").trim();
  return /^\d{1,8}$/.test(s) && Number(s) >= 1 ? Math.min(10_000_000, Number(s)) : POINTS_DAY_CAP_DEFAULT;
}

/** Points for a fee worth `usd`: floor(usd x 100); junk, negative or non-finite is 0. */
export function pointsForFee(usd: unknown): number {
  const n = Number(usd);
  return Number.isFinite(n) && n > 0 ? Math.floor(n * POINTS_PER_USD + 1e-9) : 0;
}

const FELT_MAX = 1n << 251n;
/** A Starknet address as "0x" + lowercase hex without padding, or "" (same canonical form as holder.ts holderKey). */
export function addrKey(a: unknown): string {
  if (typeof a !== "string" && typeof a !== "bigint") return "";
  try {
    if (typeof a === "string" && !/^0x[0-9a-fA-F]{1,64}$/.test(a.trim())) return "";
    const v = BigInt(typeof a === "string" ? a.trim() : a);
    return v > 0n && v < FELT_MAX ? "0x" + v.toString(16) : "";
  } catch {
    return "";
  }
}

const SYBIL_SET = new Set<string>([...(SYBIL as { wallets: string[]; funders: string[] }).wallets, ...(SYBIL as { funders: string[] }).funders].map(addrKey).filter(Boolean));
/** A wallet (or funder) of a flagged sybil cluster in the airdrop analysis. */
export const isSybil = (a: unknown) => SYBIL_SET.has(addrKey(a));
export const SYBIL_COUNT = SYBIL_SET.size;

export interface Move { token: string; from: string; to: string; amount: bigint }
export interface Subject { token: string; dir: 1 | -1 }
export type Shape = { ok: true; fees: Record<string, bigint>; subjects: Subject[] } | { ok: false; reason: string };

/**
 * What a receipt's transfers say about one trader's transaction: the platform fee per quote token (moves INTO a
 * platform account from anyone else, quote tokens only), and the trade's subjects (each token whose net balance for
 * the trader changed, and which way). Subjects are the non-quote tokens; a quote-for-quote swap's subjects are the
 * quotes. A trade must move something in AND something out of the trader, and must pay a platform fee.
 */
export function tradeShape(moves: readonly Move[], traderIn: string, quotes: ReadonlySet<string>, platform: ReadonlySet<string>): Shape {
  const trader = addrKey(traderIn);
  if (!trader) return { ok: false, reason: "bad trader" };
  const fees: Record<string, bigint> = {};
  const net = new Map<string, bigint>();
  for (const m of moves) {
    const token = addrKey(m.token), from = addrKey(m.from), to = addrKey(m.to);
    if (!token || typeof m.amount !== "bigint" || m.amount <= 0n) continue;
    if (platform.has(to) && !platform.has(from) && quotes.has(token)) fees[token] = (fees[token] ?? 0n) + m.amount;
    if (from === trader && to !== trader) net.set(token, (net.get(token) ?? 0n) - m.amount);
    if (to === trader && from !== trader) net.set(token, (net.get(token) ?? 0n) + m.amount);
  }
  if (!Object.values(fees).some((v) => v > 0n)) return { ok: false, reason: "no STARKPad fee in this transaction" };
  const changed = [...net].filter(([, v]) => v !== 0n);
  if (!changed.some(([, v]) => v > 0n) || !changed.some(([, v]) => v < 0n)) return { ok: false, reason: "not a trade" };
  const nonQuote = changed.filter(([t]) => !quotes.has(t));
  const subjects = (nonQuote.length ? nonQuote : changed).map(([token, v]) => ({ token, dir: (v > 0n ? 1 : -1) as 1 | -1 }));
  return { ok: true, fees, subjects };
}

export interface Leg { tx: string; t: number; s: Subject[]; p: number; u: number; v?: 1 }
export interface WalletPts { s: number; w: number; wk: number; dp: number; d: number; n: number; legs: Leg[] }
export interface PointsState {
  season: number;
  seasonStart: number;
  /** the last reset's signed time (a reset must be newer) */
  resetAt: number;
  wallets: Record<string, WalletPts>;
  /** fees STARKPad trades of each token paid this week (USD), for "Top creators this week" */
  tokens: Record<string, { wk: number; u: number }>;
  /** the previous season's top of the table, kept for the record */
  prev?: { season: number; start: number; end: number; top: { wallet: string; points: number }[] };
}
export const emptyPoints = (now = 0): PointsState => ({ season: 1, seasonStart: now, resetAt: 0, wallets: {}, tokens: {} });

export interface LegIn { trader: string; tx: string; t: number; subjects: Subject[]; feeUsd: number }
export type ApplyResult = { counted: true; points: number; capped: boolean } | { counted: false; reason: string; voided?: number };

function unCount(w: WalletPts, st: PointsState, leg: Leg) {
  if (leg.v) return;
  w.s -= leg.p;
  if (weekIdx(leg.t) === w.wk) w.w -= leg.p;
  if (dayIdx(leg.t) === w.d) w.dp -= leg.p;
  for (const sub of leg.s) {
    const k = st.tokens[sub.token];
    if (k && k.wk === weekIdx(leg.t)) k.u = Math.max(0, k.u - leg.u / leg.s.length);
  }
  w.n = Math.max(0, w.n - 1);
  leg.p = 0;
  leg.v = 1;
}

/** Applies one verified leg to the state (mutates it). Idempotent per tx hash within the kept legs. */
export function applyLeg(st: PointsState, leg: LegIn, cap: number = POINTS_DAY_CAP_DEFAULT, now: number = leg.t): ApplyResult {
  const who = addrKey(leg.trader);
  if (!who) return { counted: false, reason: "bad trader" };
  if (isSybil(who)) return { counted: false, reason: "this wallet is excluded from points" };
  if (!Number.isFinite(leg.t) || leg.t > now + 60_000) return { counted: false, reason: "bad time" };
  if (now - leg.t > RECORD_MAX_AGE_MS) return { counted: false, reason: "reported too late to count" };
  if (leg.t < st.seasonStart) return { counted: false, reason: "before this season" };
  let w = st.wallets[who];
  if (!w) {
    w = st.wallets[who] = { s: 0, w: 0, wk: weekIdx(leg.t), dp: 0, d: dayIdx(leg.t), n: 0, legs: [] };
    evictWallets(st, who);
  }
  w.legs = w.legs.filter((l) => now - l.t <= LEG_KEEP_MS);
  if (w.legs.some((l) => l.tx === leg.tx)) return { counted: false, reason: "already counted" };
  // round trip: the same token the other way within 10 minutes, either order: both legs earn nothing
  const opposite = w.legs.filter((l) => Math.abs(l.t - leg.t) <= ROUND_TRIP_MS && l.s.some((a) => leg.subjects.some((b) => a.token === b.token && a.dir !== b.dir)));
  const stored: Leg = { tx: leg.tx, t: leg.t, s: leg.subjects.slice(0, 4), p: 0, u: 0 };
  if (opposite.length) {
    let voided = 0;
    for (const l of opposite) if (!l.v) { unCount(w, st, l); voided++; }
    stored.v = 1;
    pushLeg(w, stored);
    return { counted: false, reason: "round trip within 10 minutes: no points", voided };
  }
  const wk = weekIdx(leg.t), d = dayIdx(leg.t);
  if (wk > w.wk) { w.wk = wk; w.w = 0; }
  if (d > w.d) { w.d = d; w.dp = 0; }
  const raw = pointsForFee(leg.feeUsd);
  const room = d === w.d ? Math.max(0, cap - w.dp) : Math.max(0, cap); // a late leg of an earlier day: its own day's cap is unknown, never above cap
  const pts = Math.min(raw, room);
  stored.p = pts;
  stored.u = Number.isFinite(leg.feeUsd) && leg.feeUsd > 0 ? leg.feeUsd : 0;
  w.s += pts;
  if (wk === w.wk) w.w += pts;
  if (d === w.d) w.dp += pts;
  w.n++;
  pushLeg(w, stored);
  for (const sub of stored.s) addTokenFee(st, sub.token, wk, stored.u / stored.s.length);
  return { counted: true, points: pts, capped: pts < raw };
}

function pushLeg(w: WalletPts, l: Leg) {
  w.legs.push(l);
  if (w.legs.length > POINTS_LEGS_MAX) w.legs.splice(0, w.legs.length - POINTS_LEGS_MAX);
}

function addTokenFee(st: PointsState, token: string, wk: number, usd: number) {
  const k = st.tokens[token];
  if (!k || k.wk < wk) st.tokens[token] = { wk, u: usd };
  else if (k.wk === wk) k.u += usd;
  const keys = Object.keys(st.tokens);
  if (keys.length > POINTS_MAX_TOKENS) {
    // drop the oldest week first, then the smallest
    keys.sort((a, b) => st.tokens[a].wk - st.tokens[b].wk || st.tokens[a].u - st.tokens[b].u);
    for (const x of keys.slice(0, keys.length - POINTS_MAX_TOKENS)) delete st.tokens[x];
  }
}

function evictWallets(st: PointsState, keep: string) {
  const keys = Object.keys(st.wallets);
  if (keys.length <= POINTS_MAX_WALLETS) return;
  let worst = "", lo = Infinity;
  for (const k of keys) {
    if (k === keep) continue;
    const v = st.wallets[k].s;
    if (v < lo) { lo = v; worst = k; }
  }
  if (worst) delete st.wallets[worst];
}

export interface BoardRow { rank: number; wallet: string; points: number; trades: number }
/** This week's top `n` (points earned this week, ties by wallet for a stable order). */
export function weeklyBoard(st: PointsState, now: number, n = BOARD_SIZE): BoardRow[] {
  const wk = weekIdx(now);
  return Object.entries(st.wallets)
    .filter(([a, w]) => w.wk === wk && w.w > 0 && !isSybil(a))
    .sort((a, b) => b[1].w - a[1].w || (a[0] < b[0] ? -1 : 1))
    .slice(0, Math.max(0, Math.min(BOARD_SIZE, n)))
    .map(([wallet, w], i) => ({ rank: i + 1, wallet, points: w.w, trades: w.n }));
}

export interface WalletView { wallet: string; season: number; seasonPoints: number; weekPoints: number; todayPoints: number; dayCap: number; rank: number | null; excluded: boolean }
export function walletView(st: PointsState, walletIn: string, now: number, cap: number = POINTS_DAY_CAP_DEFAULT): WalletView | null {
  const wallet = addrKey(walletIn);
  if (!wallet) return null;
  const w = st.wallets[wallet];
  const wk = weekIdx(now);
  const weekPoints = w && w.wk === wk ? w.w : 0;
  let rank: number | null = null;
  if (weekPoints > 0 && !isSybil(wallet)) {
    rank = 1;
    for (const [a, o] of Object.entries(st.wallets)) if (a !== wallet && o.wk === wk && !isSybil(a) && (o.w > weekPoints || (o.w === weekPoints && a < wallet))) rank++;
  }
  return { wallet, season: st.season, seasonPoints: w?.s ?? 0, weekPoints, todayPoints: w && w.d === dayIdx(now) ? w.dp : 0, dayCap: cap, rank, excluded: isSybil(wallet) };
}

/** Season points of every wallet as CSV (highest first): wallet,season_points,week_points,trades,sybil_excluded. */
export function pointsCsv(st: PointsState, now: number): string {
  const wk = weekIdx(now);
  const rows = Object.entries(st.wallets).sort((a, b) => b[1].s - a[1].s || (a[0] < b[0] ? -1 : 1));
  return ["wallet,season,season_points,week_points,trades,sybil_excluded", ...rows.map(([a, w]) => `${a},${st.season},${w.s},${w.wk === wk ? w.w : 0},${w.n},${isSybil(a) ? "yes" : "no"}`)].join("\n") + "\n";
}

/** Starts a new season (mutates): every wallet's points to zero, the old top kept as `prev`. */
export function resetSeason(st: PointsState, at: number): PointsState {
  const top = Object.entries(st.wallets).filter(([a, w]) => w.s > 0 && !isSybil(a)).sort((a, b) => b[1].s - a[1].s).slice(0, BOARD_SIZE).map(([wallet, w]) => ({ wallet, points: w.s }));
  return { season: st.season + 1, seasonStart: at, resetAt: at, wallets: {}, tokens: st.tokens, prev: { season: st.season, start: st.seasonStart, end: at, top } };
}

export interface CreatorRow { rank: number; creator: string; feesUsd: number; tokens: { token: string; symbol: string; feesUsd: number }[] }
/** "Top creators this week": fees paid on STARKPad by trades of each creator's launches this week, summed per creator. */
export function topCreators(st: PointsState, launches: readonly { token: string; symbol: string; creator: string }[], now: number, n = 20): CreatorRow[] {
  const wk = weekIdx(now);
  const by = new Map<string, CreatorRow>();
  for (const l of launches) {
    const token = addrKey(l.token), creator = addrKey(l.creator);
    const k = st.tokens[token];
    if (!token || !creator || !k || k.wk !== wk || k.u <= 0) continue;
    const r = by.get(creator) ?? { rank: 0, creator, feesUsd: 0, tokens: [] };
    if (r.tokens.some((t) => t.token === token)) continue;
    r.feesUsd += k.u;
    r.tokens.push({ token, symbol: l.symbol, feesUsd: k.u });
    by.set(creator, r);
  }
  return [...by.values()].sort((a, b) => b.feesUsd - a.feesUsd || (a.creator < b.creator ? -1 : 1)).slice(0, n).map((r, i) => ({ ...r, rank: i + 1, tokens: r.tokens.sort((a, b) => b.feesUsd - a.feesUsd) }));
}

/** What the platform account signs (SNIP-12) to start a new points season. */
export function seasonResetTypedData(season: number, at: number) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      PointsSeasonReset: [
        { name: "season", type: "u128" },
        { name: "at", type: "u128" },
      ],
    },
    primaryType: "PointsSeasonReset",
    domain: { name: "STARKPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { season: String(season), at: String(at) },
  } as const;
}

/** $STARKPAD tiers for the hub: next tier and how many raw units are still missing. Pure, BigInt. */
export function tierProgress(balance: bigint | null, holderMin: bigint, tekMin: bigint): { tier: "none" | "holder" | "tek" | "unknown"; next: "holder" | "tek" | null; missing: string; pct: number } {
  if (balance === null || balance < 0n) return { tier: "unknown", next: null, missing: "", pct: 0 };
  const tier = balance >= tekMin ? "tek" : balance >= holderMin ? "holder" : "none";
  const target = tier === "none" ? holderMin : tier === "holder" ? tekMin : 0n;
  if (!target) return { tier, next: null, missing: "0", pct: 100 };
  const pct = Number((balance * 10_000n) / target) / 100;
  return { tier, next: tier === "none" ? "holder" : "tek", missing: String(target - balance), pct: Math.min(100, pct) };
}
