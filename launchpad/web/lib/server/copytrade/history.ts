import "server-only";
// Trader history: 31 days of per-day stats for a bounded set of candidate wallets (the owner's
// picks, then the live board's best), so "good trader" can mean CONSISTENT - active and profitable
// on most days - instead of lucky for a few hours.
//
// Each candidate is backfilled once from chain: its own pump trades only, read from the signatures
// of its pump + PumpSwap user_volume_accumulator PDAs (every buy_v3 / sell_v3 / v2 AMM trade
// carries it; a famous wallet's own address drowns in spam), replayed oldest-first through the same
// event parser and bookkeeping as the live board (bookTrade). From the moment it is queued, its
// live trades are buffered and applied after the replay, so nothing is counted twice.
//
// Bounded: ≤ MAX_WALLETS wallets × 31 days, ≤ MAX_TX transactions read per wallet (a capped wallet
// shows how many days its history covers), ~6 RPC reads/s over two keyless endpoints (more with a keyed one), all
// cached on /data. Owner-only through app/api/copytrade/traders.
import fs from "node:fs";
import zlib from "node:zlib";
import { PUMP_AMM_PROGRAM, PUMP_PROGRAM, WSOL_MINT, decodeLogs } from "@/lib/copytrade/pumpEvents";
import { userVolumePda } from "@/lib/copytrade/pumpTx";
import { PICK_WALLETS } from "@/lib/copytrade/picks";
import { bookTrade, emptyDay, pumpLeaderboard, type DayStat, type Pos } from "@/lib/server/copytrade/leaderboard";

const DAY = 86_400;
const KEEP_DAYS = 31;
// Memory (2 GB machine): ≤ 400 wallets × (≤150 open positions + 31 days + ≤1,000 buffered live trades) ≈ 50 MB worst case.
const MAX_WALLETS = 400;
const MAX_BUF = 1000;
/** Picks get the deep read; the live board's other candidates a lighter one, so more of them get scored. */
const MAX_TX = { pick: 2000, top: 800 };
/** A wallet gets at most this long; what was read by then (newest first) is what it is scored on. */
const WALLET_BUDGET_MS = { pick: 15 * 60_000, top: 5 * 60_000 };
/** A keyed endpoint (COPYTRADE_HIST_RPC, else SOLANA_RPC_URL; comma-separated) is used first for everything: the
 *  keyless archive below answers getTransaction about once per 4-8 s from one IP (measured 2026-10-29), so 30 days
 *  of an active trader only fits a wallet's budget with one. Without it the read is keyless and shallower. */
const KEYED = String(process.env.COPYTRADE_HIST_RPC || process.env.SOLANA_RPC_URL || "").split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u));
/** publicnode keeps ~1.5 days of signatures and answers an older read with a short list or null, no error
 *  (measured 2026-10-29: CPnK 573 sigs to 10-28 vs 1,000 to 10-17), so signature lists come only from an archive
 *  endpoint (a keyed one or mainnet-beta) and a transaction publicnode returns empty is re-read there. */
const MAINNET_BETA = "https://api.mainnet-beta.solana.com";
const RPCS = [...new Set([...KEYED, MAINNET_BETA, "https://solana-rpc.publicnode.com"])];
const ARCHIVES = new Set([...KEYED, MAINNET_BETA]);
/** Reads per second per endpoint (a keyed one more). A 429 (mainnet-beta limits getTransaction per method) cools
 *  that endpoint for 10 s and the read moves to another, instead of backing off the whole job. */
const RPS = (url: string) => (KEYED.includes(url) ? 8 : 3);
/** One read never takes longer than this, whatever the socket does (a stuck read froze a whole backfill). */
const READ_MS = 20_000;
const SAVE_PATH = process.env.COPYTRADE_HIST_PATH || (fs.existsSync("/data") ? "/data/copytrade-history.json.gz" : "");

type Live = [string, "buy" | "sell", number, number, number]; // mint, side, sol, tokens, ts
interface Hist {
  d: Record<number, DayStat>;
  pos: Record<string, Pos>;
  /** When it was queued: live trades from here on are its own; the backfill replays only before. */
  liveFrom: number;
  /** Backfill: null = not yet, else what it covered. */
  bf: { fromTs: number; txs: number; capped: boolean; at: number; unread?: number } | null;
  pick: boolean;
  buf?: Live[];
}

export interface DayPoint { day: string; pnl: number; trips: number; active: boolean }
export interface ConsistencyStats {
  trips: number; pnlSol: number; volumeSol: number; hitRate: number | null; share2x: number | null; avgHoldS: number | null; avgBuySol: number | null; roiOnSpent: number | null;
  coverageDays: number; activeDays: number; profitDays: number; requiredDays: number; longestLosingStreak: number; maxDrawdownSol: number; tradesPerDay: number | null;
  /** Share of the window's P&L made on its single best day (a one-day spike reads ~1). */
  topDayShare: number | null;
  score: number; pass: boolean; why: string; daily: DayPoint[];
}
export interface WalletHistory { wallet: string; status: "queued" | "backfilling" | "ready"; progress?: { done: number; total: number }; covered: { fromDay: string | null; txs: number; capped: boolean } | null; "7d": ConsistencyStats | null; "30d": ConsistencyStats | null }

const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
const dayStr = (k: number) => new Date(k * DAY * 1000).toISOString().slice(0, 10);

class History {
  private h = new Map<string, Hist>();
  private queue: string[] = [];
  private running = false;
  private current: string | null = null;
  private started = false;
  private eps = RPCS.map((url) => ({ url, next: 0, cool: 0, rps: RPS(url) }));
  private progress = { done: 0, total: 0 };

  start() {
    if (this.started) return;
    this.started = true;
    this.load();
    for (const [w, x] of this.h) if (!x.bf) this.queue.push(w);
    this.queue.sort((a, b) => Number(this.h.get(b)!.pick) - Number(this.h.get(a)!.pick));
    // The owner's picks first, without waiting for the picks dashboard to be opened.
    for (const w of [...PICK_WALLETS].reverse()) this.track(w, true);
    setInterval(() => void this.work(), 2000).unref?.();
    if (SAVE_PATH) setInterval(() => this.save(), 10 * 60_000).unref?.();
    setInterval(() => this.prune(), 30 * 60_000).unref?.();
  }

  private track(w: string, pick: boolean) {
    if (!this.started) return; // off (COPYTRADE_HISTORY): track nothing, buffer nothing
    const x = this.h.get(w);
    if (x) { if (pick && !x.pick) { x.pick = true; if (!x.bf) { this.queue = [w, ...this.queue.filter((q) => q !== w)]; } } return; }
    if (this.h.size >= MAX_WALLETS) {
      // Make room: drop the oldest non-pick candidate.
      let drop: string | null = null;
      for (const [k, v] of this.h) if (!v.pick && k !== this.current && (!drop || v.liveFrom < this.h.get(drop)!.liveFrom)) drop = k;
      if (!drop) return;
      this.h.delete(drop); this.queue = this.queue.filter((q) => q !== drop);
    }
    this.h.set(w, { d: {}, pos: {}, liveFrom: Math.floor(Date.now() / 1000), bf: null, pick, buf: [] });
    if (pick) this.queue.unshift(w); else this.queue.push(w);
  }
  /** The owner's picks: backfilled first, never dropped. */
  addPicks(wallets: string[]) { for (const w of wallets.slice(0, 200)) this.track(w, true); }
  /** The live board's best (re-ranked every minute). */
  setTop(wallets: string[]) { for (const w of wallets) this.track(w, false); }

  onLiveTrade(w: string, mint: string, side: "buy" | "sell", sol: number, tokens: number, ts: number) {
    const x = this.h.get(w);
    if (!x || ts < x.liveFrom) return;
    if (!x.bf) { if (x.buf && x.buf.length < MAX_BUF) x.buf.push([mint, side, sol, tokens, ts]); return; }
    bookTrade(x, mint, side, sol, tokens, ts);
  }

  /** A read on whichever endpoint is free soonest (not cooling), paced per endpoint. */
  /** null = the node answered null; undefined = no answer after 6 tries (never read as "nothing there"). */
  private async rpc<T>(method: string, params: unknown[], archive?: boolean): Promise<T | null | undefined> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const now = Date.now();
      const eps = archive ? this.eps.filter((e) => ARCHIVES.has(e.url)) : this.eps;
      const ep = eps.filter((e) => e.cool <= now).sort((a, b) => a.next - b.next)[0] ?? [...eps].sort((a, b) => a.cool - b.cool)[0];
      const at = Math.max(ep.next, ep.cool, now);
      ep.next = at + 1000 / ep.rps;
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const { status, text } = await Promise.race([
          fetch(ep.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) }).then(async (r) => ({ status: r.status, text: await r.text() })),
          new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("read timed out")), READ_MS); }),
        ]).finally(() => clearTimeout(timer));
        if (status === 429 || /"code":\s*(429|-32005|-32429)|Too many requests|rate limit/i.test(text)) { ep.cool = Date.now() + 10_000; continue; }
        const j = JSON.parse(text);
        if (j?.result !== undefined) return j.result as T | null;
      } catch { ep.cool = Date.now() + 3_000; }
    }
    return undefined;
  }

  private async work() {
    if (this.running || !this.queue.length) return;
    this.running = true;
    const w = this.queue.shift()!;
    const x = this.h.get(w);
    if (!x || x.bf) { this.running = false; return; }
    this.current = w;
    try {
      const cutoff = x.liveFrom - KEEP_DAYS * DAY;
      const sigs: { s: string; t: number }[] = [];
      let capped = false;
      for (const program of [PUMP_PROGRAM, PUMP_AMM_PROGRAM]) {
        const pda = await userVolumePda(program, w);
        let before: string | undefined;
        for (let page = 0; page < 6; page++) {
          const r = await this.rpc<{ signature: string; err: unknown; blockTime: number | null }[]>("getSignaturesForAddress", [pda, { limit: 1000, ...(before ? { before } : {}) }], true);
          if (r === undefined) throw new Error("signature list unread"); // requeued, never scored on a partial list
          if (!r?.length) break;
          for (const s of r) if (!s.err && s.blockTime && s.blockTime >= cutoff && s.blockTime < x.liveFrom) sigs.push({ s: s.signature, t: s.blockTime });
          before = r[r.length - 1].signature;
          if ((r[r.length - 1].blockTime ?? 0) < cutoff || r.length < 1000) break;
        }
      }
      // Newest MAX_TX when a wallet trades too much to read whole (its covered days say so).
      // Newest first: a read cut short by the cap or the time budget still covers the latest days.
      const uniq = [...new Map(sigs.map((s) => [s.s, s])).values()].sort((a, b) => b.t - a.t);
      const tier = x.pick ? "pick" : "top";
      if (uniq.length > MAX_TX[tier]) { capped = true; uniq.length = MAX_TX[tier]; }
      const deadline = Date.now() + WALLET_BUDGET_MS[tier];
      const events: { mint: string | null; pool: string | null; side: "buy" | "sell"; sol: number; tokens: number; ts: number }[] = [];
      this.progress = { done: 0, total: uniq.length };
      // Two reads in flight (one per endpoint); results kept in signature order.
      const txs: ({ meta: { err: unknown; logMessages?: string[] } | null; blockTime: number | null } | null)[] = new Array(uniq.length).fill(null);
      let next = 0, unread = 0;
      await Promise.all(this.eps.map(async () => {
        while (next < uniq.length) {
          if (Date.now() > deadline) { capped = true; break; }
          const i = next++;
          const params = [uniq[i].s, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }];
          // Older than publicnode keeps: straight to an archive endpoint, not a wasted null first.
          const recent = uniq[i].t > Date.now() / 1000 - 1.25 * DAY;
          let t = recent ? await this.rpc<NonNullable<(typeof txs)[number]>>("getTransaction", params) : undefined;
          if (!t) t = await this.rpc<NonNullable<(typeof txs)[number]>>("getTransaction", params, true);
          txs[i] = t ?? null;
          if (!t) unread++;
          this.progress.done++;
        }
      }));
      const readTo = Math.min(next, uniq.length); // uniq[0..readTo) were attempted, newest first
      for (let i = readTo - 1; i >= 0; i--) { // replay oldest first
        const s = uniq[i], t = txs[i];
        if (!t?.meta || t.meta.err) continue;
        for (const tr of decodeLogs(t.meta.logMessages ?? [])) {
          if (tr.user !== w) continue;
          if (tr.venue === "curve" && tr.quoteMint && tr.quoteMint !== WSOL_MINT) continue;
          events.push({ mint: tr.venue === "curve" ? tr.mint : null, pool: tr.pool, side: tr.side, sol: Number(tr.solAmount) / 1e9, tokens: Number(tr.tokenAmount), ts: t.blockTime ?? s.t });
        }
      }
      const pools = await pumpLeaderboard().poolMints(events.filter((e) => !e.mint && e.pool).map((e) => e.pool!));
      x.d = {}; x.pos = {};
      for (const e of events) { const m = e.mint ?? (e.pool ? pools.get(e.pool) : null); if (m) bookTrade(x, m, e.side, e.sol, e.tokens, e.ts); }
      for (const [m, side, sol, tokens, ts] of x.buf ?? []) bookTrade(x, m, side, sol, tokens, ts);
      x.buf = undefined;
      x.bf = { fromTs: readTo ? uniq[readTo - 1].t : x.liveFrom, txs: readTo, capped, at: Date.now(), unread };
    } catch {
      this.queue.push(w); // retried later
    } finally { this.current = null; this.running = false; }
  }

  private prune() {
    const minDay = Math.floor(Date.now() / 1000 / DAY) - KEEP_DAYS;
    for (const x of this.h.values()) for (const k of Object.keys(x.d)) if (Number(k) < minDay) delete x.d[Number(k)];
  }

  /** Consistency over the last `days` days the history covers. */
  private stats(x: Hist, days: 7 | 30): ConsistencyStats | null {
    if (!x.bf) return null;
    const today = Math.floor(Date.now() / 1000 / DAY);
    const firstDay = Math.floor(x.bf.fromTs / DAY);
    const from = Math.max(today - days + 1, x.bf.capped ? firstDay : today - days + 1);
    const coverage = today - from + 1;
    const a = emptyDay();
    const daily: DayPoint[] = [];
    let active = 0, green = 0, streak = 0, worstStreak = 0, cum = 0, peak = 0, dd = 0, best = 0;
    for (let k = from; k <= today; k++) {
      const d = x.d[k];
      const on = !!d && (d.b > 0 || d.n > 0);
      if (d) { a.v += d.v; a.n += d.n; a.w += d.w; a.x2 += d.x2; a.p += d.p; a.h += d.h; a.ws += d.ws; a.ls += d.ls; a.b += d.b; a.bs += d.bs; }
      const p = d?.p ?? 0;
      if (on) { active++; if (p > 0) green++; }
      if (on && p < 0) { streak++; worstStreak = Math.max(worstStreak, streak); } else if (on && p > 0) streak = 0;
      cum += p; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); best = Math.max(best, p);
      daily.push({ day: dayStr(k), pnl: round(p, 3), trips: d?.n ?? 0, active: on });
    }
    const required = Math.ceil(coverage * (days === 7 ? 5 / 7 : 20 / 30));
    const minTrips = days === 7 ? 5 : 10;
    const hit = a.n ? a.w / a.n : 0, x2 = a.n ? a.x2 / a.n : 0;
    const topShare = a.p > 0 ? best / a.p : null;
    // Consistency: profitable share of active days × how much of the window it was active, and a
    // spike penalty once one day made over half the profit.
    const consistency = (active ? green / active : 0) * Math.min(1, active / Math.max(1, coverage));
    const spike = topShare !== null && topShare > 0.5 ? Math.max(0.25, 1.5 - topShare) : 1;
    const base = a.p > 0 ? a.p * (0.4 + hit) * (1 + 2 * x2) * Math.log10(10 + a.v) : 0;
    const unread = x.bf.unread ?? 0, unreadShare = x.bf.txs ? unread / x.bf.txs : 0;
    const spiky = topShare !== null && topShare > 0.6;
    const why = unreadShare > 0.05 ? `${unread} of ${x.bf.txs} transactions could not be read: history incomplete`
      : coverage < days / 2 ? `new: only ${coverage} day${coverage === 1 ? "" : "s"} of history`
      : active < required ? `not enough history: active ${active} of ${coverage} days (needs ${required})`
      : a.n < minTrips ? `only ${a.n} closed trades`
      : a.p <= 0 ? "lost money over the window"
      : green * 2 < active ? `profitable on only ${green} of ${active} active days`
      : spiky ? `one day made ${Math.round(topShare! * 100)}% of the profit`
      : `active ${active}/${coverage} days, green ${green}`;
    // Consistent = enough history, active most days, profitable overall AND on at least half the days it traded,
    // and not one lucky day (the 2026-10-29 run passed a wallet green on 1 of 6 days whose best day was 198% of P&L).
    const pass = unreadShare <= 0.05 && coverage >= days / 2 && active >= required && a.n >= minTrips && a.p > 0 && green * 2 >= active && !spiky;
    return {
      trips: a.n, pnlSol: round(a.p, 3), volumeSol: round(a.v, 1), hitRate: a.n ? round(hit, 3) : null, share2x: a.n ? round(x2, 3) : null, avgHoldS: a.n ? Math.round(a.h / a.n) : null,
      avgBuySol: a.b ? round(a.bs / a.b, 3) : null, roiOnSpent: a.bs > 0 && a.n ? round(a.p / a.bs, 4) : null,
      coverageDays: coverage, activeDays: active, profitDays: green, requiredDays: required, longestLosingStreak: worstStreak, maxDrawdownSol: round(dd, 3),
      tradesPerDay: active ? round(a.n / active, 1) : null, topDayShare: topShare === null ? null : round(topShare, 3),
      score: pass ? round(base * consistency * spike, 2) : 0, pass, why, daily,
    };
  }

  metricsFor(wallets: string[]): Record<string, WalletHistory> {
    const out: Record<string, WalletHistory> = {};
    for (const w of wallets.slice(0, 200)) {
      const x = this.h.get(w);
      if (!x) continue;
      out[w] = {
        wallet: w, status: x.bf ? "ready" : this.current === w ? "backfilling" : "queued",
        ...(this.current === w ? { progress: { ...this.progress } } : {}),
        covered: x.bf ? { fromDay: x.bf.txs ? dayStr(Math.floor(x.bf.fromTs / DAY)) : null, txs: x.bf.txs, capped: x.bf.capped } : null,
        "7d": this.stats(x, 7), "30d": this.stats(x, 30),
      };
    }
    return out;
  }
  /** Counts only (no wallet), for GET /api/copytrade/stream?stats=1. */
  sizes() { return { started: this.started, tracked: this.h.size, queued: this.queue.length, running: this.running, progress: this.current ? { ...this.progress } : null, ready: [...this.h.values()].filter((x) => x.bf).length }; }
  /** Every ready wallet that passes, best first, per window. */
  board(): { tracked: number; ready: number; queued: number; windows: Record<"7d" | "30d", (ConsistencyStats & { wallet: string })[]> } {
    const out = { "7d": [] as (ConsistencyStats & { wallet: string })[], "30d": [] as (ConsistencyStats & { wallet: string })[] };
    let ready = 0;
    for (const [w, x] of this.h) {
      if (!x.bf) continue;
      ready++;
      for (const k of ["7d", "30d"] as const) { const s = this.stats(x, k === "7d" ? 7 : 30); if (s?.pass) out[k].push({ ...s, wallet: w }); }
    }
    for (const k of ["7d", "30d"] as const) out[k].sort((a, b) => b.score - a.score);
    return { tracked: this.h.size, ready, queued: this.queue.length, windows: out };
  }

  private save() {
    try {
      const data: Record<string, Omit<Hist, "buf">> = {};
      for (const [w, x] of this.h) data[w] = { d: x.d, pos: x.pos, liveFrom: x.liveFrom, bf: x.bf, pick: x.pick };
      const tmp = `${SAVE_PATH}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify({ v: 1, data })));
      fs.renameSync(tmp, SAVE_PATH);
    } catch { /* next time */ }
  }
  private load() {
    if (!SAVE_PATH || !fs.existsSync(SAVE_PATH)) return;
    try {
      const j = JSON.parse(zlib.gunzipSync(fs.readFileSync(SAVE_PATH)).toString());
      if (j?.v !== 1) return;
      for (const [w, x] of Object.entries(j.data as Record<string, Hist>)) this.h.set(w, { ...x, buf: x.bf ? undefined : [] });
    } catch { /* start fresh */ }
  }
}

const g = globalThis as { __traderHistory?: History };
export function traderHistory(): History {
  g.__traderHistory ??= new History();
  return g.__traderHistory;
}
