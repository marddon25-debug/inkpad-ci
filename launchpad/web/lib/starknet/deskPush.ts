// DESK ALERTS BY WEB PUSH, TAB CLOSED (owner 2026-12-13: holder alerts and STRK price alerts must reach the Mac while
// the bundle tab is closed and the browser still runs). Pure: no I/O, no React. The server tick
// (lib/server/starknet/deskPush.ts) feeds it ONLY data the server already holds: the stored trade tape (snStoredBook,
// receipt-only rows) and the shared cached STRK feed (/api/starknet/strk-chart). It never starts a stream and never
// reads the chain.
//
// Same rules as the tab (components/bundle/DeskAlerts.tsx, StrkAlerts.tsx), through the same pure code:
//  - holder rules: lib/starknet/holderAlerts.ts (matching, walletFacts, gate = one alert per transaction + per-minute cap)
//  - STRK alerts:  lib/starknet/strkAlerts.ts (stepStrkAlerts: cooldown, one-shot, unknown price never fires)
//  - the first look at a tape is history: only trades stored after it can alert (as the tab's first batch)
//  - the wallet's facts are the book BEFORE the new trades (the tab's Holder book is up to a minute behind as well)
// No double alert: while a desk tab of the wallet is open (its presence heartbeat is fresh) the server sends nothing for
// that wallet; the tab alerts by itself. Tests: scripts/starknet-desk-push.test.mjs.
import { defaultRules, drainHeld, gate, matching, walletFacts, type AlertRule, type AlertTrade, type FactRow, type GateState, type WalletFacts } from "./holderAlerts";
import { describeStrkAlert, stepStrkAlerts, type PricePoint, type StrkAlert } from "./strkAlerts";
import { exitedRows, holderRows, rowFigures, walletBooks, type BookTrade, type HolderRow } from "./holderPnl";
import { isOurs } from "./ourWallets";
import { tapeKey } from "../bundleDesk";
import { fmtUsd, fmtUsdCompact, shortAddr } from "../format";

/** How often the server looks (the tab polls the STRK feed every 15 s too). */
export const DESK_PUSH_TICK_MS = 15_000;
/** The open tab says it is there this often ... */
export const DESK_PUSH_HEARTBEAT_MS = 60_000;
/** ... and counts as open this long after its last word (a hidden tab's timers can run once a minute). */
export const DESK_PUSH_ALIVE_MS = 150_000;
/** wallets that may turn it on, tokens per wallet, addresses per token's context */
export const DESK_PUSH_MAX_WALLETS = 50;
export const DESK_PUSH_MAX_TOKENS = 20;
export const DESK_PUSH_MAX_ADDRS = 500;
/** the push subscription list of the desk (lib/server/push/push.ts), apart from the order alerts' list */
export const DESK_PUSH_LIST = "desk";

export const deskPushRegistryKey = "sn-desk-push:v1:wallets";
export const deskPushRecordKey = (id: string) => `sn-desk-push:v1:w:${id}`;
export const deskPushAliveKey = (id: string) => `sn-desk-push:v1:alive:${id}`;

// ── what the tab tells the server about a token (public addresses only) ──
/** The desk's view of a token that the server cannot know by itself: its DEV / insider wallets and our own desk wallets
 *  (the rules' "Insider / DEV" tag and "Exclude our wallets"). Sent by the open tab with its heartbeat. */
export interface DeskPushCtx { devs: string[]; mine: string[]; at: number }
export interface DeskPushRecord { tokens: Record<string, DeskPushCtx> }
const TOKEN = /^0x[0-9a-f]{1,64}$/;
const ADDR = /^0x[0-9a-f]{1,64}$/;
const addrList = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim().toLowerCase()).filter((x) => ADDR.test(x)))].sort().slice(0, DESK_PUSH_MAX_ADDRS) : [];

export function parseDeskPushRecord(raw: unknown): DeskPushRecord {
  const o = (raw && typeof raw === "object" ? (raw as { tokens?: unknown }).tokens : null) as Record<string, unknown> | null;
  const tokens: Record<string, DeskPushCtx> = {};
  if (o && typeof o === "object") {
    const ents = Object.entries(o).filter(([t]) => TOKEN.test(t))
      .map(([t, c]) => [t, { devs: addrList((c as DeskPushCtx)?.devs), mine: addrList((c as DeskPushCtx)?.mine), at: Number((c as DeskPushCtx)?.at) || 0 }] as const)
      .sort((a, b) => b[1].at - a[1].at).slice(0, DESK_PUSH_MAX_TOKENS);
    for (const [t, c] of ents) tokens[t] = c;
  }
  return { tokens };
}

/** The record with this token's context; `changed` false when nothing but the time moved less than 10 min (no write). */
export function mergeDeskPushCtx(rec: DeskPushRecord, tokenIn: string, devs: unknown, mine: unknown, now: number): { rec: DeskPushRecord; changed: boolean } {
  const token = String(tokenIn ?? "").trim().toLowerCase();
  if (!TOKEN.test(token)) return { rec, changed: false };
  const next: DeskPushCtx = { devs: addrList(devs), mine: addrList(mine), at: now };
  const cur = rec.tokens[token];
  if (cur && cur.devs.join() === next.devs.join() && cur.mine.join() === next.mine.join() && now - cur.at < 600_000) return { rec, changed: false };
  return { rec: parseDeskPushRecord({ tokens: { ...rec.tokens, [token]: next } }), changed: true };
}

/** A desk tab of this wallet said it is open recently enough: the server stays quiet for it. */
export const tabOpen = (aliveUntil: unknown, now: number): boolean => typeof aliveUntil === "number" && aliveUntil > now;

/** The tokens the server watches for a wallet, and their rules: a token with saved rules uses them; a token the desk
 *  opened with push on but never edited uses the desk's defaults (as the tab does). Only tokens with a rule on. */
export function watchedTokens(saved: Record<string, AlertRule[]>, rec: DeskPushRecord): Map<string, AlertRule[]> {
  const out = new Map<string, AlertRule[]>();
  const keys = [...new Set([...Object.keys(rec.tokens), ...Object.keys(saved ?? {})].map((t) => t.toLowerCase()))].filter((t) => TOKEN.test(t));
  for (const t of keys) {
    const rules = saved?.[t] ?? (rec.tokens[t] ? defaultRules() : []);
    if (rules.some((r) => r.on)) out.set(t, rules);
    if (out.size >= DESK_PUSH_MAX_TOKENS) break;
  }
  return out;
}

// ── the tape: what is new since the last look ──
export interface TapeTrade { txHash: string; trader: string; side: "buy" | "sell"; time: number; tokenAmount: number; quoteAmount: number; valueUsd: number; priceUsd?: number; pool?: string; via?: string }
/** The trades not in the last look's keys, and the keys for the next look. `prev` null = the first look: history. */
export function freshTrades<T extends TapeTrade>(prev: ReadonlySet<string> | null, all: readonly T[]): { fresh: T[]; keys: Set<string> } {
  const keys = new Set(all.map(tapeKey));
  if (!prev) return { fresh: [], keys };
  return { fresh: all.filter((t) => !prev.has(tapeKey(t))), keys };
}

const canon = (a: string): string => { try { return "0x" + BigInt(String(a ?? "").trim()).toString(16); } catch { return String(a ?? "").toLowerCase(); } };
const STRK_C = canon("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
const strkOf = (t: TapeTrade, quoteIsStrk: boolean): number | null =>
  t.pool ? (t.pool.split(":").slice(0, 2).map(canon).includes(STRK_C) && t.quoteAmount > 0 ? t.quoteAmount : null) : quoteIsStrk && t.quoteAmount > 0 ? t.quoteAmount : null;

/** One wallet's side of one transaction, legs merged (exactly the tab's grouping). */
export function groupTrades(fresh: readonly TapeTrade[], quoteIsStrk: boolean, strkUsd: number): AlertTrade[] {
  const groups = new Map<string, AlertTrade>();
  for (const t of fresh) {
    const k = `${t.txHash.toLowerCase()}|${canon(t.trader)}|${t.side}`;
    const s = strkOf(t, quoteIsStrk);
    const g = groups.get(k);
    if (!g) groups.set(k, { txHash: t.txHash, trader: t.trader, side: t.side, time: t.time, tokenAmount: t.tokenAmount, valueUsd: t.valueUsd > 0 ? t.valueUsd : null, valueStrk: s });
    else { g.tokenAmount += t.tokenAmount; g.valueUsd = g.valueUsd !== null && t.valueUsd > 0 ? g.valueUsd + t.valueUsd : null; g.valueStrk = g.valueStrk !== null && s !== null ? g.valueStrk + s : null; }
  }
  const out = [...groups.values()];
  for (const t of out) if (t.valueStrk === null && t.valueUsd !== null && strkUsd > 0) t.valueStrk = t.valueUsd / strkUsd;
  return out;
}

/** Every wallet's Holder book row from the stored tape alone (no Transfer scan): balance = what its trades net to.
 *  `skip` drops relayers / routers / pools from the books (lib/starknet/realTrader.ts isIntermediary). */
export function tapeRows(trades: readonly TapeTrade[], supply: number, quoteIsStrk: boolean, skip: (a: string) => boolean = () => false): Map<string, HolderRow> {
  const book: BookTrade[] = trades.filter((t) => t.trader && !skip(t.trader)).map((t) => ({ time: t.time, side: t.side, tokenAmount: t.tokenAmount, valueUsd: t.valueUsd, trader: t.trader, quoteStrk: strkOf(t, quoteIsStrk) }));
  const books = walletBooks(book, canon);
  const holders = [...books].map(([k, b]) => ({ address: k, balance: Math.max(0, b.bought - b.sold) })).filter((h) => h.balance > 0);
  const o = { supply: supply > 0 ? supply : 0, key: canon, slack: 0.02 };
  const rows = [...holderRows(holders, books, o), ...exitedRows(holders, books, { ...o, exact: false }).rows];
  return new Map(rows.map((r) => [canon(r.address), r]));
}

/** One push. `tag` = the alert's identity: the browser replaces, never stacks, a repeat. */
export interface DeskPushMsg { title: string; body: string; url: string; tag: string }

export interface HolderEval {
  token: string;
  rules: readonly AlertRule[];
  trades: readonly AlertTrade[];
  rows: ReadonlyMap<string, FactRow>;
  priceUsd: number;
  devs: ReadonlySet<string>;
  mine: ReadonlySet<string>;
  gate: GateState;
  perMin: number;
  nowMs: number;
  /** the site's base path ("/launchpad") */
  base: string;
}
/** The pushes one look at a token sends for one wallet: one per transaction that matched (dedupe), at most perMin a
 *  minute (the rest counted in gate.held for one "+X more" push). The same text as the tab's toast. */
export function holderPushes(e: HolderEval): { gate: GateState; pushes: DeskPushMsg[]; throttled: number } {
  if (!e.rules.some((r) => r.on) || !e.trades.length) return { gate: e.gate, pushes: [], throttled: 0 };
  const nowSec = Math.floor(e.nowMs / 1000);
  const byTx = new Map<string, { t: AlertTrade; f: WalletFacts; rules: AlertRule[] }[]>();
  for (const t of e.trades) {
    const k = canon(t.trader);
    const row = e.rows.get(k);
    const fig = row ? rowFigures(row as HolderRow, e.priceUsd, nowSec) : null;
    const f = walletFacts(row, fig, t, { nowSec, insider: e.devs.has(k), desk: isOurs(k, e.mine) });
    const hit = matching(e.rules, t, f);
    if (!hit.length) continue;
    const tx = t.txHash.toLowerCase();
    byTx.set(tx, [...(byTx.get(tx) ?? []), { t, f, rules: hit }]);
  }
  let g = e.gate, throttled = 0;
  const pushes: DeskPushMsg[] = [];
  for (const [tx, hits] of byTx) {
    const r = gate(g, tx, e.nowMs, e.perMin);
    g = r.s;
    if (r.verdict === "dup") continue;
    if (r.verdict === "throttled") { throttled++; continue; }
    const top = hits.reduce((a, b) => ((b.t.valueUsd ?? 0) > (a.t.valueUsd ?? 0) ? b : a));
    const names = [...new Set(hits.flatMap((h) => h.rules.map((x) => x.name)))];
    const others = hits.length - 1;
    pushes.push({
      title: "STARKPad holder alert",
      body: `${names[0]}: ${shortAddr(top.t.trader)} ${top.t.side === "buy" ? "bought" : "sold"} ${fmtUsdCompact(top.t.valueUsd)}${others ? ` (+${others} wallets in this tx)` : ""}`,
      url: `${e.base}/bundle?chain=starknet&token=${e.token}`,
      tag: tx,
    });
  }
  return { gate: g, pushes, throttled };
}

/** "+X more": once the minute after a throttled alert has passed, one push for every alert the cap held back. */
export function heldPush(g: GateState, base: string): { gate: GateState; push: DeskPushMsg | null } {
  const d = drainHeld(g);
  if (!d.held) return { gate: d.s, push: null };
  return { gate: d.s, push: { title: "STARKPad holder alert", body: `+${d.held} more holder alert${d.held === 1 ? "" : "s"} in the last minute (see the alert feed)`, url: `${base}/bundle?chain=starknet`, tag: "desk-held" } };
}

/** What a fired STRK alert changed (its fired time, a one-shot spent), kept by id. */
export type StrkFiredState = Record<string, { firedAt: number; done: boolean }>;
/** The alerts with what the server already fired applied (a one-shot it spent stays spent until the tab edits it). */
export function withFired(alerts: readonly StrkAlert[], fired: StrkFiredState): StrkAlert[] {
  return alerts.map((a) => {
    const f = fired[a.id];
    return f && (a.firedAt === null || f.firedAt > a.firedAt) ? { ...a, firedAt: f.firedAt, done: f.done } : a;
  });
}

/** One STRK price tick for one wallet: the pushes (one per alert that fired; cooldown and one-shot as the tab) and the
 *  fired states to keep. A stale or unknown price never fires. */
export function strkPushes(alerts: readonly StrkAlert[], prev: number | null, price: number | null, hist: readonly PricePoint[], nowMs: number, base: string): { pushes: DeskPushMsg[]; fired: StrkFiredState } {
  const { fired } = stepStrkAlerts(alerts, prev, price, hist, nowMs);
  const out: DeskPushMsg[] = [];
  const st: StrkFiredState = {};
  for (const a of fired) {
    st[a.id] = { firedAt: nowMs, done: a.done };
    const text = `${a.name ? `${a.name}: ` : ""}${describeStrkAlert(a, fmtUsd).replace(/, (once|repeats.*)$/, "")} (now ${fmtUsd(price!)})`;
    out.push({ title: "STARKPad STRK alert", body: text, url: `${base}/bundle?chain=starknet`, tag: `strk-${a.id}-${nowMs}` });
  }
  return { pushes: out, fired: st };
}
