import "server-only";
// The bundle desk's tab-closed alerts (lib/starknet/deskPush.ts is the pure part): one pass over every wallet that turned
// "Push to this device when the tab is closed" on. Run by the leader's pinger (lib/server/starknet/deskPushBoot.ts ->
// POST /api/starknet/desk-push {action:"tick"}) every DESK_PUSH_TICK_MS while STARKPAD_DESK_PUSH=1.
//
// Reads ONLY what the server already holds (2026-12-12/13 RPC incidents: no new Starknet RPC load):
//  - the wallet's saved rules: the desk prefs blob the desk already syncs (desk-prefs:v1:<id>), its push record and its
//    tab presence (KV);
//  - each watched token's STORED tape (snStoredActivity / snStoredBook: the store only, no stream started, no chain read;
//    a token the indexer no longer ingests simply has no new trades);
//  - STRK/USD from this server's own /api/starknet/strk-chart?tf=1m (the shared coalesced Binance read every viewer uses).
// State (tape keys, gates, STRK history) lives on globalThis: the first pass after a restart is history, never an alert.
import { kvLoadMany, kvMutate } from "@/lib/server/kv";
import { sendPush } from "@/lib/server/push/push";
import { snStoredActivity, snStoredBook } from "@/lib/server/tradeIndexer";
import { isIntermediary } from "@/lib/starknet/realTrader";
import { deskPrefsKey, parseDeskPrefs, type DeskPrefs } from "@/lib/starknet/deskPrefs";
import { GATE0, parseAlertSettings, type AlertRule, type GateState } from "@/lib/starknet/holderAlerts";
import { pushPrice, type PricePoint } from "@/lib/starknet/strkAlerts";
import {
  DESK_PUSH_LIST, deskPushAliveKey, deskPushRecordKey, deskPushRegistryKey, freshTrades, groupTrades, heldPush, holderPushes,
  parseDeskPushRecord, strkPushes, tabOpen, tapeRows, watchedTokens, withFired, type DeskPushMsg, type StrkFiredState, type TapeTrade,
} from "@/lib/starknet/deskPush";

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";
export const deskPushOn = (): boolean => process.env.STARKPAD_DESK_PUSH === "1";

interface State {
  running: boolean;
  tapes: Map<string, { keys: Set<string>; last: number | null }>;
  gates: Map<string, GateState>;
  heldAt: Map<string, number>;
  strk: { prev: number | null; hist: PricePoint[]; lastAt: number };
  fired: Map<string, StrkFiredState>;
  stats: { at: number; wallets: number; tokens: number; sent: number; quiet: number; err: string };
}
const G = globalThis as { __snDeskPush?: State };
const S = (): State => (G.__snDeskPush ??= {
  running: false, tapes: new Map(), gates: new Map(), heldAt: new Map(),
  strk: { prev: null, hist: [], lastAt: 0 }, fired: new Map(),
  stats: { at: 0, wallets: 0, tokens: 0, sent: 0, quiet: 0, err: "" },
});
export const deskPushStats = () => ({ ...S().stats, tapes: S().tapes.size });

async function push(id: string, m: DeskPushMsg): Promise<number> {
  return sendPush(id, m, DESK_PUSH_LIST);
}

/** This server's own cached STRK feed (no Binance read of its own). */
async function strkNow(origin: string): Promise<{ price: number | null; at: number } | null> {
  try {
    const r = await fetch(new URL(`${BASE}/api/starknet/strk-chart?tf=1m`, origin), { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const d = (await r.json()) as { price?: unknown; stale?: unknown; at?: unknown };
    const p = typeof d.price === "number" && d.price > 0 && !d.stale ? d.price : null;
    return { price: p, at: Number(d.at) || 0 };
  } catch { return null; }
}

/** The stored tape of a token when something may be new (the cheap newest-trade read decides); null = nothing to do. */
function tapeOf(token: string, st: State, nowMs: number): { fresh: TapeTrade[]; all: TapeTrade[]; snap: ReturnType<typeof snStoredBook>["snap"] } | null {
  const seen = st.tapes.get(token);
  const act = snStoredActivity(token);
  const last = act?.lastTradeAt ?? null;
  // unchanged newest trade and nothing in the last 2 min: no full read
  if (seen && act && last === seen.last && (last === null || nowMs - last * 1000 > 120_000)) return null;
  const book = snStoredBook(token);
  if (!book.ready) return null;
  const all = book.trades as TapeTrade[];
  const { fresh, keys } = freshTrades(seen?.keys ?? null, all);
  st.tapes.set(token, { keys, last });
  return fresh.length ? { fresh, all, snap: book.snap } : null;
}

/** One pass. `origin`: this server (for its STRK feed). */
export async function runDeskPushTick(origin: string): Promise<State["stats"]> {
  const st = S();
  if (st.running) return st.stats;
  st.running = true;
  const now = Date.now();
  const stats = { at: now, wallets: 0, tokens: 0, sent: 0, quiet: 0, err: "" };
  try {
    const [reg] = await kvLoadMany<unknown>([deskPushRegistryKey], []);
    const ids = Array.isArray(reg) ? reg.filter((x): x is string => typeof x === "string").slice(0, 50) : [];
    stats.wallets = ids.length;
    if (!ids.length) return (st.stats = stats);
    const blobs = await kvLoadMany<unknown>(ids.flatMap((id) => [deskPrefsKey(id), deskPushRecordKey(id), deskPushAliveKey(id)]), null);
    const wallets = ids.map((id, i) => {
      const p = parseDeskPrefs(blobs[i * 3]);
      return { id, prefs: p.ok ? p.prefs : null as DeskPrefs | null, rec: parseDeskPushRecord(blobs[i * 3 + 1]), open: tabOpen(blobs[i * 3 + 2], now) };
    });

    // ── STRK price alerts ──
    const strkWanted = wallets.some((w) => w.prefs?.strkAlerts.some((a) => a.on && !a.done));
    if (strkWanted || st.strk.prev === null) {
      const q = await strkNow(origin);
      if (q && q.at !== st.strk.lastAt) {
        st.strk.lastAt = q.at;
        for (const w of wallets) {
          if (!w.prefs?.strkAlerts.length) continue;
          const fired = st.fired.get(w.id) ?? {};
          const r = strkPushes(withFired(w.prefs.strkAlerts, fired), st.strk.prev, q.price, st.strk.hist, now, BASE);
          if (!r.pushes.length) continue;
          st.fired.set(w.id, { ...fired, ...r.fired });
          if (w.open) { stats.quiet += r.pushes.length; continue; } // the open tab fires its own
          for (const m of r.pushes) stats.sent += await push(w.id, m);
          await saveFired(w.id, r.fired);
        }
        st.strk.hist = pushPrice(st.strk.hist, q.price, now);
        if (q.price !== null) st.strk.prev = q.price;
      }
    }

    // ── holder alerts ──
    const byToken = new Map<string, { id: string; rules: AlertRule[]; open: boolean; devs: Set<string>; mine: Set<string>; perMin: number }[]>();
    for (const w of wallets) {
      if (!w.prefs) continue;
      const perMin = (w.prefs.alertSettings ?? parseAlertSettings(null)).perMin;
      for (const [t, rules] of watchedTokens(w.prefs.alerts, w.rec)) {
        const ctx = w.rec.tokens[t];
        const l = byToken.get(t) ?? [];
        l.push({ id: w.id, rules, open: w.open, devs: new Set(ctx?.devs ?? []), mine: new Set(ctx?.mine ?? []), perMin });
        byToken.set(t, l);
      }
    }
    stats.tokens = byToken.size;
    for (const [token, watchers] of byToken) {
      const tape = tapeOf(token, st, now);
      if (!tape) continue;
      const quoteIsStrk = tape.snap?.pair?.quoteSymbol === "STRK";
      const priceUsd = tape.snap?.stats?.priceUsd || tape.all.at(-1)?.priceUsd || 0;
      const supply = tape.snap?.info?.totalSupply || 0;
      // the book BEFORE these trades (the tab's Holder book lags them too)
      const freshKeys = new Set(tape.fresh);
      const rows = tapeRows(tape.all.filter((t) => !freshKeys.has(t)), supply, quoteIsStrk, isIntermediary);
      const trades = groupTrades(tape.fresh, quoteIsStrk, st.strk.prev ?? 0);
      for (const w of watchers) {
        const r = holderPushes({ token, rules: w.rules, trades, rows, priceUsd, devs: w.devs, mine: w.mine, gate: st.gates.get(w.id) ?? GATE0, perMin: w.perMin, nowMs: now, base: BASE });
        st.gates.set(w.id, r.gate);
        if (w.open) { stats.quiet += r.pushes.length; continue; }
        for (const m of r.pushes) stats.sent += await push(w.id, m);
        if (r.throttled && !st.heldAt.has(w.id)) st.heldAt.set(w.id, now + 60_000);
      }
    }
    // "+X more" once the minute has passed
    for (const [id, at] of st.heldAt) {
      if (at > now) continue;
      st.heldAt.delete(id);
      const r = heldPush(st.gates.get(id) ?? GATE0, BASE);
      st.gates.set(id, r.gate);
      if (r.push && !wallets.find((w) => w.id === id)?.open) stats.sent += await push(id, r.push);
    }
  } catch (e) {
    stats.err = e instanceof Error ? e.message.slice(0, 200) : "error";
    console.warn("[desk push] tick failed:", stats.err);
  } finally {
    st.running = false;
  }
  return (st.stats = stats);
}

/** What the server fired goes into the wallet's saved STRK alerts (a spent one-shot shows spent when the desk opens). */
async function saveFired(id: string, fired: StrkFiredState): Promise<void> {
  await kvMutate<unknown, void>(deskPrefsKey(id), () => null, (cur) => {
    const p = parseDeskPrefs(cur);
    if (!p.ok) return { result: undefined };
    const next = { ...p.prefs, strkAlerts: withFired(p.prefs.strkAlerts, fired) };
    return { next, result: undefined };
  }).catch(() => {});
}
