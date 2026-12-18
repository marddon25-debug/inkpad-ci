// HOLDER ALERTS on the bundle desk (owner 2026-12-12: "we need to get alerts on wallets sold and we can filter them by
// amount they bought or pnl, or wallet size.. or avg holding, and we can set a trigger of the buys that we receive
// notifications for, or sells.. like a threshold, needs to be flexi"). Pure: the rules, their matching against one
// trade + that wallet's Holder book facts, the per-transaction dedupe and the per-minute throttle. No imports, so
// node --test reads it directly (scripts/starknet-desk-alerts.test.mjs). The desk feeds it the receipt-only live trades
// it already has in memory and the Holder book rows (components/bundle/DeskAlerts.tsx): no chain read per trade.
//
// Matching rules:
//  - every numeric filter is a range, both ends INCLUSIVE, either end optional (null = open);
//  - a value that is unknown (null) NEVER matches a filter that has a bound set (a wallet whose P&L is unknown is not
//    "P&L >= 0", nor "P&L <= 0");
//  - the filters of a rule combine with AND; the tag group ("only" tags) matches a wallet that has ANY of the chosen
//    tags, and "exclude our desk wallets" is its own AND condition.

import { ALERT_SOUNDS, type AlertSoundId } from "./alertSounds";
export type AlertSide = "buy" | "sell" | "either";
export interface Range { min: number | null; max: number | null }
export type AlertTag = "insider" | "allocation" | "exited" | "soldAll" | "newBuyer";
export const ALERT_TAGS: readonly AlertTag[] = ["insider", "allocation", "exited", "soldAll", "newBuyer"];
export const ALERT_TAG_NAMES: Record<AlertTag, string> = { insider: "Insider / DEV", allocation: "Launch allocation", exited: "Exited investor", soldAll: "Sold all", newBuyer: "New buyer" };

export interface AlertRule {
  id: string;
  name: string;
  on: boolean;
  side: AlertSide;
  /** the trade's size, USD or STRK */
  size: Range & { unit: "usd" | "strk" };
  /** what the wallet invested in all (USD of every buy) */
  invested: Range;
  /** the wallet's total P&L, USD or % of invested */
  pnl: Range & { unit: "usd" | "pct" };
  /** the wallet's size: its balance in tokens, or % of supply */
  wallet: Range & { unit: "tokens" | "pct" };
  /** hold time, hours (current hold; for an exited wallet, how long it held before exiting) */
  holdH: Range;
  /** only wallets with any of these tags (empty = any wallet) */
  tags: AlertTag[];
  excludeDesk: boolean;
  /** this alert's sound (owner 2026-12-12: every alert sounds, each kind different); "auto" picks by what happened */
  sound: AlertSoundId;
}

/** One trade (one wallet's side of one transaction, legs merged). */
export interface AlertTrade { txHash: string; trader: string; side: "buy" | "sell"; time: number; tokenAmount: number; valueUsd: number | null; valueStrk: number | null }

/** What the desk knows about the trade's wallet (the Holder book row; null = unknown). */
export interface WalletFacts {
  investedUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  balance: number | null;
  pctSupply: number | null;
  holdSec: number | null;
  insider: boolean;
  allocation: boolean;
  desk: boolean;
  exited: boolean;
  soldAll: boolean;
  newBuyer: boolean;
}

const open: Range = { min: null, max: null };
export function newRule(id: string, p: Partial<AlertRule> = {}): AlertRule {
  return { id, name: "New alert", on: true, sound: "auto", side: "either", size: { ...open, unit: "usd" }, invested: { ...open }, pnl: { ...open, unit: "usd" }, wallet: { ...open, unit: "tokens" }, holdH: { ...open }, tags: [], excludeDesk: false, ...p };
}

/** Ready-made rules (the editor's "Add preset"). */
export const ALERT_PRESETS: { name: string; rule: Partial<AlertRule> }[] = [
  // owner 2026-12-12: "alerts on others buys and sells, alert for new holder, new buys above a threshold"
  { name: "Others' buys", rule: { side: "buy", excludeDesk: true, sound: "buy" } },
  { name: "Others' sells", rule: { side: "sell", excludeDesk: true, sound: "sell" } },
  { name: "New holder", rule: { side: "buy", tags: ["newBuyer"], excludeDesk: true, sound: "newHolder" } },
  { name: "Others' buys above $100", rule: { side: "buy", size: { min: 100, max: null, unit: "usd" }, excludeDesk: true, sound: "bigBuy" } },
  { name: "Whale sells > $500", rule: { side: "sell", size: { min: 500, max: null, unit: "usd" } } },
  { name: "DEV or allocation wallet sells anything", rule: { side: "sell", tags: ["insider", "allocation"] } },
  { name: "New buyer > $200", rule: { side: "buy", size: { min: 200, max: null, unit: "usd" }, tags: ["newBuyer"] } },
  { name: "Holder in profit sells all", rule: { side: "sell", pnl: { min: 0, max: null, unit: "usd" }, tags: ["soldAll"], excludeDesk: true } },
  { name: "Big buys (> 1,000 STRK)", rule: { side: "buy", size: { min: 1000, max: null, unit: "strk" }, excludeDesk: true } },
];

/** Inclusive range test; a set bound never matches an unknown value; no bound = always true. */
export function inRange(v: number | null | undefined, r: Range | undefined): boolean {
  if (!r || (r.min === null && r.max === null)) return true;
  if (v === null || v === undefined || !Number.isFinite(v)) return false;
  if (r.min !== null && v < r.min) return false;
  if (r.max !== null && v > r.max) return false;
  return true;
}

/** Whether one rule fires for one trade of a wallet with these facts. */
export function matchRule(r: AlertRule, t: AlertTrade, f: WalletFacts): boolean {
  if (!r.on) return false;
  if (r.side !== "either" && r.side !== t.side) return false;
  if (!inRange(r.size.unit === "usd" ? t.valueUsd : t.valueStrk, r.size)) return false;
  if (!inRange(f.investedUsd, r.invested)) return false;
  if (!inRange(r.pnl.unit === "usd" ? f.pnlUsd : f.pnlPct, r.pnl)) return false;
  if (!inRange(r.wallet.unit === "tokens" ? f.balance : f.pctSupply, r.wallet)) return false;
  if (!inRange(f.holdSec === null ? null : f.holdSec / 3600, r.holdH)) return false;
  if (r.excludeDesk && f.desk) return false;
  if (r.tags.length && !r.tags.some((k) => f[k])) return false;
  return true;
}

/** The rules a trade fires (in order). */
export const matching = (rules: readonly AlertRule[], t: AlertTrade, f: WalletFacts): AlertRule[] => rules.filter((r) => matchRule(r, t, f));

// ── dedupe + throttle ──
export interface GateState { seen: string[]; sent: number[]; held: number }
export const GATE0: GateState = { seen: [], sent: [], held: 0 };
const SEEN_MAX = 2000;
/** One alert key (a transaction hash) through the gate at `nowMs`: "dup" once seen; "throttled" past `perMin` deliveries in
 *  the last 60 s (counted in `held`, for a "+X more" line); else "show". */
export function gate(s: GateState, key: string, nowMs: number, perMin: number): { s: GateState; verdict: "show" | "dup" | "throttled" } {
  const k = key.toLowerCase();
  if (s.seen.includes(k)) return { s, verdict: "dup" };
  const seen = [...s.seen, k].slice(-SEEN_MAX);
  const sent = s.sent.filter((t) => nowMs - t < 60_000);
  if (sent.length >= Math.max(1, perMin)) return { s: { seen, sent, held: s.held + 1 }, verdict: "throttled" };
  return { s: { seen, sent: [...sent, nowMs], held: s.held }, verdict: "show" };
}
/** Takes the held count (for the "+X more" summary) and clears it. */
export const drainHeld = (s: GateState): { s: GateState; held: number } => ({ s: { ...s, held: 0 }, held: s.held });

// ── storage (per token, this browser) ──
export const ALERTS_KEY = (token: string) => `starkpad.sn-desk-alerts.v1:${token.toLowerCase()}`;
export const ALERT_SETTINGS_KEY = "starkpad.sn-desk-alert-settings.v1";
export interface AlertSettings { notify: boolean; sound: boolean; voice: boolean; perMin: number }
export const ALERT_SETTINGS0: AlertSettings = { notify: false, sound: true, voice: true, perMin: 6 };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const range = (v: unknown): Range => { const o = (v ?? {}) as Record<string, unknown>; return { min: num(o.min), max: num(o.max) }; };
const oneOf = <T extends string>(v: unknown, all: readonly T[], d: T): T => ((all as readonly unknown[]).includes(v) ? (v as T) : d);

/** What a token's alerts start with before the user saved any (owner 2026-12-12): others' buys and sells, a new
 *  holder, and others' buys above $100 (the threshold is editable). Everything is still per browser and can be removed. */
export function defaultRules(): AlertRule[] {
  return ALERT_PRESETS.slice(0, 4).map((p, i) => newRule(`default-${i + 1}`, { ...p.rule, name: p.name }));
}

export function parseRules(raw: string | null | undefined): AlertRule[] {
  if (raw === null || raw === undefined || raw === "") return defaultRules();
  try {
    const j = JSON.parse(raw) as unknown;
    if (!Array.isArray(j)) return [];
    return j.slice(0, 50).flatMap((x): AlertRule[] => {
      if (!x || typeof x !== "object") return [];
      const o = x as Record<string, unknown>;
      const id = typeof o.id === "string" && o.id ? o.id.slice(0, 40) : "";
      if (!id) return [];
      return [{
        id, name: typeof o.name === "string" ? o.name.slice(0, 60) : "Alert", on: o.on !== false,
        side: oneOf(o.side, ["buy", "sell", "either"] as const, "either"),
        size: { ...range(o.size), unit: oneOf((o.size as Record<string, unknown> | undefined)?.unit, ["usd", "strk"] as const, "usd") },
        invested: range(o.invested),
        pnl: { ...range(o.pnl), unit: oneOf((o.pnl as Record<string, unknown> | undefined)?.unit, ["usd", "pct"] as const, "usd") },
        wallet: { ...range(o.wallet), unit: oneOf((o.wallet as Record<string, unknown> | undefined)?.unit, ["tokens", "pct"] as const, "tokens") },
        holdH: range(o.holdH),
        tags: Array.isArray(o.tags) ? [...new Set(o.tags.filter((t): t is AlertTag => (ALERT_TAGS as readonly unknown[]).includes(t)))] : [],
        excludeDesk: o.excludeDesk === true,
        sound: oneOf(o.sound, ALERT_SOUNDS, "auto"),
      }];
    });
  } catch { return []; }
}

export function parseAlertSettings(raw: string | null | undefined): AlertSettings {
  try {
    const o = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
    if (!o) return ALERT_SETTINGS0;
    const per = num(o.perMin);
    return { notify: o.notify === true, sound: o.sound !== false, voice: o.voice !== false, perMin: per !== null ? Math.max(1, Math.min(60, Math.round(per))) : ALERT_SETTINGS0.perMin };
  } catch { return ALERT_SETTINGS0; }
}

/** The Holder book row fields the facts need (lib/starknet/holderPnl.ts HolderRow, structurally). */
export interface FactRow { balance: number; pct: number | null; investedUsd: number | null; buys: number; allocation: number; exited?: boolean; since: number | null; firstBuy: number | null; lastTrade: number | null }

/** A wallet's facts for one trade from its Holder book row (undefined = not in the book yet: a new wallet) and its total
 *  P&L figures (rowFigures). The book can be up to a minute behind the trade: "sold all" is a sell of at least the
 *  wallet's whole known balance (2% slack), or a wallet the book already lists as exited; "new buyer" is a buy by a
 *  wallet with no earlier buy in the book. */
export function walletFacts(row: FactRow | undefined, fig: { totalUsd: number | null; totalPct: number | null } | null, t: AlertTrade, o: { nowSec: number; insider: boolean; desk: boolean }): WalletFacts {
  const hold = !row ? null : row.since !== null && row.balance > 0 ? o.nowSec - row.since : row.exited && row.firstBuy !== null && row.lastTrade !== null ? row.lastTrade - row.firstBuy : null;
  return {
    investedUsd: row ? row.investedUsd : null,
    pnlUsd: fig?.totalUsd ?? null,
    pnlPct: fig?.totalPct ?? null,
    balance: row ? row.balance : null,
    pctSupply: row ? row.pct : null,
    holdSec: hold !== null && hold >= 0 ? hold : null,
    insider: o.insider,
    allocation: !!row && row.allocation > 0,
    desk: o.desk,
    exited: !!row?.exited,
    soldAll: t.side === "sell" && (!!row?.exited || (!!row && t.tokenAmount >= row.balance * 0.98)),
    newBuyer: t.side === "buy" && (!row || row.buys === 0 || (row.buys === 1 && row.firstBuy !== null && row.firstBuy >= t.time - 5)),
  };
}

const rangeText = (r: Range, unit: (n: number) => string): string =>
  r.min !== null && r.max !== null ? `${unit(r.min)} to ${unit(r.max)}` : r.min !== null ? `at least ${unit(r.min)}` : r.max !== null ? `at most ${unit(r.max)}` : "";
const plain = (n: number) => (Math.abs(n) >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : String(+n.toFixed(6)));
/** One line saying what a rule fires on, for the rules list. */
export function describeRule(r: AlertRule): string {
  const parts: string[] = [r.side === "buy" ? "Buys" : r.side === "sell" ? "Sells" : "Buys or sells"];
  const sz = rangeText(r.size, (n) => (r.size.unit === "usd" ? `$${plain(n)}` : `${plain(n)} STRK`));
  parts[0] += sz ? ` of ${sz}` : " of any size";
  const inv = rangeText(r.invested, (n) => `$${plain(n)}`); if (inv) parts.push(`invested ${inv}`);
  const pnl = rangeText(r.pnl, (n) => (r.pnl.unit === "usd" ? `${n < 0 ? "-" : ""}$${plain(Math.abs(n))}` : `${plain(n)}%`)); if (pnl) parts.push(`P&L ${pnl}`);
  const w = rangeText(r.wallet, (n) => (r.wallet.unit === "tokens" ? `${plain(n)} tokens` : `${plain(n)}% of supply`)); if (w) parts.push(`holding ${w}`);
  const h = rangeText(r.holdH, (n) => `${plain(n)} h`); if (h) parts.push(`held ${h}`);
  if (r.tags.length) parts.push(`only ${r.tags.map((t) => ALERT_TAG_NAMES[t]).join(" or ")}`);
  if (r.excludeDesk) parts.push("not our wallets");
  return parts.join(" · ");
}
