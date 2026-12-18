import "server-only";
// The all-traders pump.fun leaderboard: every curve and PumpSwap trade on chain, streamed and
// scored in this process (no per-wallet reads), ranked with the same great-trader score as the
// scanned snapshot (components/copytrade/TopTraders.tsx). Owner-only through
// app/api/copytrade/traders.
//
// Measured 2026-10-28 from one IP on the keyless api.mainnet-beta websocket: a program-wide
// logsSubscribe is dropped every ~30-60 s and lags; two sockets per program reached ~85% of slots
// (~150 trades/s, the whole flow within those slots matched getBlock exactly); more sockets did
// not help. So coverage is high but not total, and is reported with every leaderboard: a trader's
// volume and P&L are counted from the trades seen, and a sell whose buy was not seen books no P&L.
//
// What is kept, per trader: open positions (coin → tokens, cost, first buy) and per-UTC-day stats
// (volume, closed round trips, wins, ≥2x calls, realized P&L, hold seconds). A round trip closes
// when the position is sold down below 1% of what was bought; its P&L is the SOL it returned minus
// its cost, fees included as the program reports them.
import fs from "node:fs";
import zlib from "node:zlib";
import { PUMP_AMM_PROGRAM, PUMP_PROGRAM, WSOL_MINT, decodeLogs, type TargetTrade } from "@/lib/copytrade/pumpEvents";
import { parsePool } from "@/lib/copytrade/pumpTx";
import { traderHistory } from "@/lib/server/copytrade/history";

const WS_URL = process.env.COPYTRADE_LB_WS_URL || "wss://api.mainnet-beta.solana.com";
const HTTP_URL = "https://api.mainnet-beta.solana.com";
const SOCKETS_PER_PROGRAM = 2;
const DAY = 86_400;
const KEEP_DAYS = 8;
// ~1.4 KB per wallet measured (2 days, 3 open bags): 120k ≈ 170 MB beside the app on a 2 GB machine.
// Everything else is bounded too (prod v190 grew ~230 MB in 50 min before these caps): the dedupe
// keeps 2 × 60k signature prefixes, the pool cache 40k pools, and a wallet at most 150 open bags
// (a bot touching thousands of coins would otherwise hold its own megabyte).
const MAX_USERS = 120_000;
const MAX_SEEN = 60_000;
const MAX_POOLS = 40_000;
const MAX_POS_PER_USER = 150;
const SAVE_PATH = process.env.COPYTRADE_LB_PATH || (fs.existsSync("/data") ? "/data/copytrade-leaderboard.json.gz" : "");

interface Pos { t: number; c: number; got: number; ret: number; at: number } // tokens (ui-free raw as number), cost SOL, tokens bought, SOL returned, first buy (s)
interface DayStat { v: number; n: number; w: number; x2: number; p: number; h: number; ws: number; ls: number; b: number; bs: number }
interface User { d: Record<number, DayStat>; pos: Record<string, Pos>; last: number }
export interface LiveTrader {
  wallet: string; score: number; pnlSol: number; volumeSol: number; roundTrips: number; wins: number; hitRate: number; share2x: number;
  winSol: number; lossSol: number; open: number; avgHoldS: number | null; avgBuySol: number | null; roiOnSpent: number | null; bot: boolean;
}
export interface WindowStats { trips: number; pnlSol: number; volumeSol: number; hitRate: number | null; share2x: number | null; avgHoldS: number | null; avgBuySol: number | null; buys: number; roiOnSpent: number | null }
export interface WalletStats { seen: boolean; last: number | null; open: number; "24h": WindowStats | null; "7d": WindowStats | null }
export interface LiveBoard { at: number; since: number; coverage: number; users: number; trades: number; windows: Record<"24h" | "7d", LiveTrader[]> }

export const emptyDay = (): DayStat => ({ v: 0, n: 0, w: 0, x2: 0, p: 0, h: 0, ws: 0, ls: 0, b: 0, bs: 0 });
export type { DayStat, Pos };

/** One trade into a wallet's per-day stats and open bags (shared with lib/server/copytrade/history.ts):
 *  volume on the trade's UTC day; a round trip books when the bag is sold below 1% of what was
 *  bought, on the day it closes. A sell whose buy was not seen books nothing. */
export function bookTrade(u: { d: Record<number, DayStat>; pos: Record<string, Pos> }, mint: string, side: "buy" | "sell", sol: number, tokens: number, ts: number) {
  if (!(sol > 0) || !(tokens > 0)) return;
  const day = Math.floor(ts / DAY);
  const d = (u.d[day] ??= emptyDay());
  d.v += sol;
  if (side === "buy") {
    d.b += 1; d.bs += sol;
    if (!u.pos[mint]) {
      const keys = Object.keys(u.pos);
      if (keys.length >= MAX_POS_PER_USER) { let old = keys[0]; for (const k of keys) if (u.pos[k].at < u.pos[old].at) old = k; delete u.pos[old]; }
    }
    const p = (u.pos[mint] ??= { t: 0, c: 0, got: 0, ret: 0, at: ts });
    p.t += tokens; p.c += sol; p.got += tokens;
    return;
  }
  const p = u.pos[mint];
  if (!p || p.t <= 0) return;
  const sold = Math.min(tokens, p.t);
  p.ret += sol * (sold / tokens);
  p.t -= sold;
  if (p.t > p.got * 0.01) return; // still holding
  const pnl = p.ret - p.c;
  d.n += 1; d.p += pnl; d.h += ts - p.at;
  if (pnl > 0) { d.w += 1; d.ws += pnl; } else d.ls += pnl;
  if (p.c > 0 && p.ret >= 2 * p.c) d.x2 += 1;
  delete u.pos[mint];
}

class Leaderboard {
  private users = new Map<string, User>();
  private seen = new Set<string>();
  private seenOld = new Set<string>();
  private poolMint = new Map<string, string | null>(); // pool → base mint (null = not a SOL pair / unreadable)
  private pending: { tr: TargetTrade; ts: number }[] = [];
  private socks: WebSocket[] = [];
  private slotsSeen = new Set<number>();
  private slotWindow: { first: number; last: number } | null = null;
  private coverage = 0;
  private trades = 0;
  private since = Math.floor(Date.now() / 1000);
  private board: LiveBoard | null = null;
  private started = false;

  start() {
    if (this.started) return;
    this.started = true;
    this.load();
    // Consistency history (lib/server/copytrade/history.ts): on with COPYTRADE_HISTORY=on until verified live.
    if (process.env.COPYTRADE_HISTORY === "on") traderHistory().start();
    for (const p of [PUMP_PROGRAM, PUMP_AMM_PROGRAM]) for (let i = 0; i < SOCKETS_PER_PROGRAM; i++) this.open(p, 500 + i * 700);
    setInterval(() => void this.resolvePools(), 1500).unref?.();
    setInterval(() => this.rank(), 60_000).unref?.();
    setInterval(() => this.prune(), 2 * 60_000).unref?.();
    if (SAVE_PATH) setInterval(() => this.save(), 15 * 60_000).unref?.();
  }

  private open(program: string, delay: number) {
    setTimeout(() => {
      let ws: WebSocket;
      try { ws = new WebSocket(WS_URL); } catch { this.open(program, 3000); return; }
      this.socks.push(ws);
      ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [program] }, { commitment: "confirmed" }] }));
      ws.onmessage = (ev) => {
        let m: { method?: string; params?: { result: { context: { slot: number }; value: { signature: string; err: unknown; logs: string[] | null } } } };
        try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.method !== "logsNotification" || !m.params) return;
        const { value: v, context } = m.params.result;
        // A 24-char signature prefix dedupes as well as the full 88 (both sockets of a program and
        // the two programs deliver the same tx) at a third of the memory.
        const key = v.signature.slice(0, 24);
        if (v.err || !v.logs || this.seen.has(key) || this.seenOld.has(key)) return;
        this.seen.add(key);
        if (this.seen.size > MAX_SEEN) { this.seenOld = this.seen; this.seen = new Set(); }
        this.slotsSeen.add(context.slot);
        const ts = Math.floor(Date.now() / 1000);
        const tap = (globalThis as { __copytradeTap?: (w: string, sig: string, slot: number, logs: readonly string[]) => void }).__copytradeTap;
        for (const tr of decodeLogs(v.logs)) {
          this.take(tr, ts);
          // The copytrade relay (lib/server/copytradeRelay.ts): a followed wallet's trade reaches its tabs from here too.
          if (tap) try { tap(tr.user, v.signature, context.slot, v.logs); } catch { /* the board never fails on the relay */ }
        }
      };
      ws.onclose = () => { this.socks = this.socks.filter((s) => s !== ws); this.open(program, 300); };
      ws.onerror = () => { /* onclose follows */ };
    }, delay);
  }

  private take(tr: TargetTrade, ts: number) {
    if (tr.venue === "curve") {
      if (tr.quoteMint && tr.quoteMint !== WSOL_MINT) return; // priced in another token: not counted
      this.apply(tr.user, tr.mint!, tr.side, Number(tr.solAmount) / 1e9, Number(tr.tokenAmount), ts);
      return;
    }
    const m = this.poolMint.get(tr.pool!);
    if (m === null) return;
    if (m) { this.apply(tr.user, m, tr.side, Number(tr.solAmount) / 1e9, Number(tr.tokenAmount), ts); return; }
    if (this.pending.length < 50_000) this.pending.push({ tr, ts });
  }

  /** Base mint of each pool (null: not a SOL pair / unreadable), from the cache or one batched read
   *  per 100 (lib/server/copytrade/history.ts replays old PumpSwap trades through it). */
  async poolMints(pools: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const want = [...new Set(pools)].filter((p) => { const m = this.poolMint.get(p); if (m !== undefined) { out.set(p, m); return false; } return true; });
    for (let i = 0; i < want.length; i += 100) {
      const chunk = want.slice(i, i + 100);
      try {
        const r = await fetch(HTTP_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [chunk, { encoding: "base64" }] }), signal: AbortSignal.timeout(8000) });
        const vals: ({ data: [string, string] } | null)[] = (await r.json())?.result?.value ?? [];
        if (vals.length !== chunk.length) continue;
        chunk.forEach((p, k) => {
          const a = vals[k];
          const info = a ? parsePool(p, Uint8Array.from(Buffer.from(a.data[0], "base64"))) : null;
          const m = info && info.quoteMint === WSOL_MINT ? info.baseMint : null;
          this.poolMint.set(p, m); out.set(p, m);
        });
      } catch { /* left unresolved */ }
    }
    return out;
  }

  /** PumpSwap events name the pool, not the coin: read unknown pools in batches. */
  private resolving = false;
  private async resolvePools() {
    if (this.resolving || !this.pending.length) return;
    this.resolving = true;
    try {
      const want = [...new Set(this.pending.map((p) => p.tr.pool!).filter((p) => !this.poolMint.has(p)))].slice(0, 100);
      if (want.length) {
        const r = await fetch(HTTP_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [want, { encoding: "base64" }] }), signal: AbortSignal.timeout(8000) });
        const j = await r.json();
        const vals: ({ data: [string, string] } | null)[] = j?.result?.value ?? [];
        if (vals.length === want.length) want.forEach((p, i) => {
          const a = vals[i];
          const info = a ? parsePool(p, Uint8Array.from(Buffer.from(a.data[0], "base64"))) : null;
          this.poolMint.set(p, info && info.quoteMint === WSOL_MINT ? info.baseMint : null);
        });
        if (this.poolMint.size > MAX_POOLS) for (const k of [...this.poolMint.keys()].slice(0, this.poolMint.size - MAX_POOLS)) this.poolMint.delete(k);
      }
      const still: typeof this.pending = [];
      for (const p of this.pending) {
        const m = this.poolMint.get(p.tr.pool!);
        if (m === undefined) still.push(p);
        else if (m) this.apply(p.tr.user, m, p.tr.side, Number(p.tr.solAmount) / 1e9, Number(p.tr.tokenAmount), p.ts);
      }
      this.pending = still;
    } catch { /* next tick */ } finally { this.resolving = false; }
  }

  private apply(wallet: string, mint: string, side: "buy" | "sell", sol: number, tokens: number, ts: number) {
    if (!(sol > 0) || !(tokens > 0)) return;
    this.trades++;
    let u = this.users.get(wallet);
    if (!u) { u = { d: {}, pos: {}, last: ts }; this.users.set(wallet, u); }
    u.last = ts;
    bookTrade(u, mint, side, sol, tokens, ts);
    // Wallets with a history (picks + top candidates) keep their own 31-day record too.
    traderHistory().onLiveTrade(wallet, mint, side, sol, tokens, ts);
  }

  private prune() {
    const now = Math.floor(Date.now() / 1000), minDay = Math.floor(now / DAY) - KEEP_DAYS;
    for (const [w, u] of this.users) {
      for (const k of Object.keys(u.d)) if (Number(k) < minDay) delete u.d[Number(k)];
      for (const [m, p] of Object.entries(u.pos)) if (now - p.at > KEEP_DAYS * DAY) delete u.pos[m];
      if (!Object.keys(u.d).length && !Object.keys(u.pos).length) this.users.delete(w);
    }
    if (this.users.size > MAX_USERS) {
      // Evict wallets that never closed a round trip first (they can't rank), oldest activity first.
      const ranked = [...this.users].map(([w, u]) => [w, Object.values(u.d).some((d) => d.n > 0) ? 1 : 0, u.last] as const);
      ranked.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
      for (const [w] of ranked.slice(0, this.users.size - MAX_USERS)) this.users.delete(w);
    }
  }

  /** Same formula as the scanned snapshot: P&L × (0.4 + hit) × (1 + 2 × ≥2x share) × log10(10 + volume); losers 0. */
  private rank() {
    const now = Math.floor(Date.now() / 1000), today = Math.floor(now / DAY);
    // Coverage: the share of slots in the last stretch that delivered at least one trade.
    const slots = [...this.slotsSeen];
    if (slots.length > 50) {
      const lo = Math.min(...slots), hi = Math.max(...slots);
      this.coverage = Math.min(1, slots.length / Math.max(1, hi - lo + 1));
    }
    if (this.slotsSeen.size > 20_000) this.slotsSeen = new Set(slots.sort((a, b) => a - b).slice(-5_000));
    const out = { "24h": [] as LiveTrader[], "7d": [] as LiveTrader[] };
    for (const [wallet, u] of this.users) {
      for (const [win, days] of [["24h", 1], ["7d", 7]] as const) {
        const a = emptyDay();
        for (let k = today - days + 1; k <= today; k++) {
          const d = u.d[k];
          if (!d) continue;
          a.v += d.v; a.n += d.n; a.w += d.w; a.x2 += d.x2; a.p += d.p; a.h += d.h; a.ws += d.ws; a.ls += d.ls; a.b += d.b; a.bs += d.bs;
        }
        if (a.n < 5 || a.p <= 0) continue;
        const hit = a.w / a.n, x2 = a.x2 / a.n;
        const score = a.p * (0.4 + hit) * (1 + 2 * x2) * Math.log10(10 + a.v);
        const avgHold = a.h / a.n;
        out[win].push({
          wallet, score: Math.round(score * 100) / 100, pnlSol: round(a.p, 3), volumeSol: round(a.v, 1), roundTrips: a.n, wins: a.w, hitRate: round(hit, 3), share2x: round(x2, 3),
          winSol: round(a.ws, 2), lossSol: round(a.ls, 2), open: Object.keys(u.pos).length, avgHoldS: Math.round(avgHold), avgBuySol: a.b ? round(a.bs / a.b, 3) : null,
          roiOnSpent: a.bs > 0 ? round(a.p / a.bs, 4) : null,
          // Bots: sub-5 s average holds, or hundreds of round trips a day.
          bot: avgHold < 5 || a.n / days > 300,
        });
      }
    }
    for (const k of ["24h", "7d"] as const) out[k] = out[k].sort((x, y) => y.score - x.score).slice(0, 300);
    // The best of the live board become history candidates (backfilled 30 days, then followed).
    traderHistory().setTop([...new Set([...out["7d"], ...out["24h"]].filter((x) => !x.bot).map((x) => x.wallet))].slice(0, 300));
    this.board = { at: Date.now(), since: this.since * 1000, coverage: round(this.coverage, 2), users: this.users.size, trades: this.trades, windows: out };
  }

  /** Per-wallet stats for a list of wallets (the owner's picks), whatever their rank: last trade,
   *  open bags, and 24h / 7d aggregates (null when no closed round trip in that window). */
  statsFor(wallets: string[]): Record<string, WalletStats> {
    const today = Math.floor(Date.now() / 1000 / DAY);
    const out: Record<string, WalletStats> = {};
    for (const w of wallets.slice(0, 200)) {
      const u = this.users.get(w);
      if (!u) { out[w] = { seen: false, last: null, open: 0, "24h": null, "7d": null }; continue; }
      const agg = (days: number): WindowStats | null => {
        const a = emptyDay();
        for (let k = today - days + 1; k <= today; k++) { const d = u.d[k]; if (d) { a.v += d.v; a.n += d.n; a.w += d.w; a.x2 += d.x2; a.p += d.p; a.h += d.h; a.ws += d.ws; a.ls += d.ls; a.b += d.b; a.bs += d.bs; } }
        if (!a.n && !a.b) return null;
        return { trips: a.n, pnlSol: round(a.p, 3), volumeSol: round(a.v, 1), hitRate: a.n ? round(a.w / a.n, 3) : null, share2x: a.n ? round(a.x2 / a.n, 3) : null,
          avgHoldS: a.n ? Math.round(a.h / a.n) : null, avgBuySol: a.b ? round(a.bs / a.b, 3) : null, buys: a.b, roiOnSpent: a.bs > 0 && a.n ? round(a.p / a.bs, 4) : null };
      };
      out[w] = { seen: true, last: u.last * 1000, open: Object.keys(u.pos).length, "24h": agg(1), "7d": agg(7) };
    }
    return out;
  }
  /** Sizes only (public counts, no wallet), for memory checks: GET /api/copytrade/stream?stats=1. */
  sizes() {
    let pos = 0;
    for (const u of this.users.values()) pos += Object.keys(u.pos).length;
    return { started: this.started, users: this.users.size, openBags: pos, seen: this.seen.size + this.seenOld.size, pools: this.poolMint.size, pending: this.pending.length, trades: this.trades, coverage: round(this.coverage, 2), sockets: this.socks.length };
  }
  get(): LiveBoard | null {
    if (!this.board && this.users.size) this.rank();
    return this.board;
  }

  private save() {
    try {
      const minDay = Math.floor(Date.now() / 1000 / DAY) - 7;
      const users: Record<string, User> = {};
      for (const [w, u] of this.users) if (Object.keys(u.d).some((k) => Number(k) >= minDay && u.d[Number(k)].n > 0) || Object.keys(u.pos).length) users[w] = u;
      const tmp = `${SAVE_PATH}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify({ v: 1, since: this.since, trades: this.trades, users })));
      fs.renameSync(tmp, SAVE_PATH);
    } catch { /* next time */ }
  }
  private load() {
    if (!SAVE_PATH || !fs.existsSync(SAVE_PATH)) return;
    try {
      const j = JSON.parse(zlib.gunzipSync(fs.readFileSync(SAVE_PATH)).toString());
      if (j?.v !== 1) return;
      this.since = j.since ?? this.since; this.trades = j.trades ?? 0;
      for (const [w, u] of Object.entries(j.users as Record<string, User>)) this.users.set(w, u);
    } catch { /* start fresh */ }
  }
}

const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;

const g = globalThis as { __pumpLeaderboard?: Leaderboard };
export function pumpLeaderboard(): Leaderboard {
  g.__pumpLeaderboard ??= new Leaderboard();
  return g.__pumpLeaderboard;
}
/** Started from instrumentation.ts in production (or with COPYTRADE_LEADERBOARD=on). */
export function bootPumpLeaderboard() {
  if (process.env.COPYTRADE_LEADERBOARD === "off") return;
  if (process.env.NODE_ENV !== "production" && process.env.COPYTRADE_LEADERBOARD !== "on") return;
  pumpLeaderboard().start();
}
