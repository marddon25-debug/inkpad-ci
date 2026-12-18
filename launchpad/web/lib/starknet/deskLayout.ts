// THE BUNDLE DESK'S LAYOUT (owner 2026-12-12: "a better ux for everything on that page to have it a perfect fit and even
// needs to be flexible to edit and fix things"). What the user arranged on this browser: the order of the sections in
// each column, which are collapsed, the height of the tables and charts, the columns shown in the Holder book and the
// Trade history, the STRK chart's view (TradingView / Simple), and the names + notes given to desk wallets. Settings
// only: addresses (public) at most, never a key. Pure, no imports: node --test reads it (scripts/starknet-desk-layout.test.mjs);
// the browser store is lib/client/deskLayout.ts.

/** Default homes: left = the wallets and what acts on them, right = the market (chart, STRK, holders, trades). Since the
 *  movable-sections pass (owner 2026-12-12: "make sections dynamic, like i can move them to places and so on") any
 *  section can sit in either column or in a full-width band above (top) or below (bottom) the two columns. */
export const LEFT_SECTIONS = ["fund", "trade", "wallets", "claims", "tools"] as const;
// Trades sit right under the chart (owner 2026-12-12: "move trades history under the chart").
export const RIGHT_SECTIONS = ["chart", "trades", "strk", "alerts", "holders"] as const;
export type LeftId = (typeof LEFT_SECTIONS)[number];
export type RightId = (typeof RIGHT_SECTIONS)[number];
export type SectionId = LeftId | RightId;
export const ALL_SECTIONS: readonly SectionId[] = [...LEFT_SECTIONS, ...RIGHT_SECTIONS];
/** Where a section sits: a full-width band (top / bottom) or one of the two columns. One column (under 1400 px) shows
 *  them in this order: top, left, right, bottom. */
export const PLACES = ["top", "left", "right", "bottom"] as const;
export type Place = (typeof PLACES)[number];
export type Column = "left" | "right";
export const PLACE_NAMES: Record<Place, string> = { top: "full width, top", left: "left column", right: "right column", bottom: "full width, bottom" };
/** the section's names (menus, announcements) */
export const SECTION_NAMES: Record<SectionId, string> = { fund: "Fund wallets", trade: "Buy and sell", wallets: "Wallets", claims: "Fees & rewards", tools: "Wallet tools", chart: "Chart", trades: "Trade history", strk: "STRK / USD", alerts: "Holder alerts", holders: "Holders and investors" };

/** Holder book and Trade history columns the user can hide (the wallet / address column always shows). */
export const HOLDER_COLUMNS = ["balance", "invested", "sold", "entry", "realized", "unrealized", "total", "totalPct", "firstBuy", "lastTrade", "held", "trades"] as const;
export const TRADE_COLUMNS = ["usd", "strk", "tokens", "mcap", "wallet", "tx"] as const;
export type HolderCol = (typeof HOLDER_COLUMNS)[number];
export type TradeCol = (typeof TRADE_COLUMNS)[number];
/** the Columns menus' names */
export const HOLDER_COLUMN_NAMES: Record<HolderCol, string> = { balance: "Balance", invested: "Invested", sold: "Sold", entry: "Avg entry", realized: "Realized", unrealized: "Unrealized", total: "Total P&L", totalPct: "P&L %", firstBuy: "First buy", lastTrade: "Last trade", held: "Held", trades: "Buys / sells" };
export const TRADE_COLUMN_NAMES: Record<TradeCol, string> = { usd: "USD", strk: "STRK", tokens: "Tokens", mcap: "Market cap / price", wallet: "Wallet", tx: "Transaction link" };

export type StrkView = "tv" | "simple";

export interface DeskLayout {
  /** 2 = any section in any place (v1 saves read back with their order, collapse, heights and columns kept) */
  v: 2;
  /** order revision: 2 = trades moved under the chart once for layouts saved before that default */
  ov?: 2;
  /** every section exactly once across the four places */
  order: Record<Place, SectionId[]>;
  /** collapsed sections */
  closed: SectionId[];
  /** px, per resizable section; absent = the section's default */
  heights: Partial<Record<SectionId, number>>;
  /** hidden columns */
  hide: { holders: HolderCol[]; trades: TradeCol[] };
  strk: StrkView;
  /** what the token chart card shows (owner 2026-12-12: "staknet chart can be moved inside"): the token chart, STRK /
   *  USD, both side by side, or "auto" = both on a wide screen, tabs (token first) on a narrow one */
  mix: ChartMix;
}
export const CHART_MIXES = ["auto", "token", "strk", "both"] as const;
export type ChartMix = (typeof CHART_MIXES)[number];
/** What the card shows now: "auto" resolves by the screen (wide = side by side). */
export const resolveMix = (m: ChartMix, wide: boolean): Exclude<ChartMix, "auto"> => (m === "auto" ? (wide ? "both" : "token") : m);

export const LAYOUT_KEY = "starkpad.sn-desk-layout.v1";
export const LABELS_KEY = "starkpad.sn-desk-labels.v1";
export const MIN_H = 160;
export const MAX_H = 2400;
/** a resizable section's height when the user never set one */
export const DEFAULT_H: Partial<Record<SectionId, number>> = { chart: 560, strk: 300, alerts: 420, holders: 640, trades: 560, wallets: 520 };
export const RESIZABLE: readonly SectionId[] = ["chart", "strk", "alerts", "holders", "trades", "wallets"];

/** The default layout; on a phone (`narrow`) the market cards start collapsed (nothing loads until one is opened). */
export function defaultLayout(narrow = false): DeskLayout {
  return {
    v: 2,
    ov: 2,
    order: { top: [], left: [...LEFT_SECTIONS], right: [...RIGHT_SECTIONS], bottom: [] },
    closed: narrow ? ["chart", "strk", "alerts", "holders", "trades"] : [],
    heights: {},
    // the Holder book opens with everything; phones and narrow screens can hide what they don't need
    hide: { holders: [], trades: [] },
    strk: "tv",
    mix: "auto",
  };
}

const pick = <T extends string>(v: unknown, all: readonly T[]): T[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is T => typeof x === "string" && (all as readonly string[]).includes(x)))] : []);
export const homeOf = (id: SectionId): Column => ((LEFT_SECTIONS as readonly string[]).includes(id) ? "left" : "right");
const HOME: Record<Column, readonly SectionId[]> = { left: LEFT_SECTIONS, right: RIGHT_SECTIONS };
/** Saved places, cleaned: unknown ids dropped, an id seen twice kept at its first place (top, left, right, bottom), a
 *  missing one put back in its default column at its default place (or at the end). Every section exactly once. */
export function cleanOrder(v: unknown): Record<Place, SectionId[]> {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const seen = new Set<SectionId>();
  const out = {} as Record<Place, SectionId[]>;
  for (const p of PLACES) out[p] = pick(o[p], ALL_SECTIONS).filter((id) => !seen.has(id) && !!seen.add(id));
  for (const id of ALL_SECTIONS) {
    if (seen.has(id)) continue;
    const col = homeOf(id), list = out[col];
    list.splice(Math.min(HOME[col].indexOf(id), list.length), 0, id);
    seen.add(id);
  }
  return out;
}
export const clampH = (h: number): number => Math.round(Math.max(MIN_H, Math.min(MAX_H, h)));

/** Reads a stored layout; anything unreadable or out of range falls back to the default (never throws). */
/** A layout saved before order revision 2: move Trades right under the chart once; later moves are kept. */
export function tradesUnderChart<T extends string>(right: T[]): T[] {
  const rest = right.filter((id) => id !== "trades");
  const at = rest.indexOf("chart" as T);
  if (at < 0 || !right.includes("trades" as T)) return right;
  return [...rest.slice(0, at + 1), "trades" as T, ...rest.slice(at + 1)];
}

export function parseLayout(raw: string | null | undefined, narrow = false): DeskLayout {
  const d = defaultLayout(narrow);
  if (!raw) return d;
  let j: Record<string, unknown>;
  try { j = JSON.parse(raw) as Record<string, unknown>; } catch { return d; }
  if (!j || typeof j !== "object" || (j.v !== 1 && j.v !== 2)) return d;
  // a v1 save has only left / right (each its own sections): read as is, so the user's order is kept
  const o = cleanOrder(j.order);
  const hs = (j.heights ?? {}) as Record<string, unknown>;
  const heights: DeskLayout["heights"] = {};
  for (const id of RESIZABLE) { const h = Number(hs[id]); if (Number.isFinite(h) && h > 0) heights[id] = clampH(h); }
  const hide = (j.hide ?? {}) as Record<string, unknown>;
  return {
    v: 2,
    ov: 2,
    order: j.ov === 2 ? o : { ...o, right: tradesUnderChart(o.right) },
    closed: pick(j.closed, ALL_SECTIONS),
    heights,
    hide: { holders: pick(hide.holders, HOLDER_COLUMNS), trades: pick(hide.trades, TRADE_COLUMNS) },
    strk: j.strk === "simple" ? "simple" : "tv",
    mix: (CHART_MIXES as readonly unknown[]).includes(j.mix) ? (j.mix as ChartMix) : "auto",
  };
}

/** Where a section is now: its place and index (every section is somewhere after cleanOrder). */
export function locate(l: DeskLayout, id: SectionId): { place: Place; index: number; size: number } {
  for (const p of PLACES) { const i = l.order[p].indexOf(id); if (i >= 0) return { place: p, index: i, size: l.order[p].length }; }
  return { place: homeOf(id), index: -1, size: 0 };
}
/** Puts a section in `place` before the item now at `index` (index = that list's length, or more, = at the end). A drop
 *  on itself or right after itself is no move (the same object comes back). */
export function moveTo(l: DeskLayout, id: SectionId, place: Place, index: number): DeskLayout {
  if (!(ALL_SECTIONS as readonly string[]).includes(id) || !(PLACES as readonly string[]).includes(place)) return l;
  const from = locate(l, id);
  let at = Math.max(0, Math.min(Number.isFinite(index) ? Math.trunc(index) : Infinity, l.order[place].length));
  if (from.place === place && from.index >= 0) {
    if (at === from.index || at === from.index + 1) return l;
    if (at > from.index) at--;
  }
  const order = { ...l.order };
  if (from.index >= 0) order[from.place] = order[from.place].filter((x) => x !== id);
  const list = order[place] === l.order[place] ? [...order[place]] : order[place];
  list.splice(at, 0, id);
  order[place] = list;
  return { ...l, order };
}

/** One place up (-1) or down (+1) in its column or band; at an end, unchanged. */
export function moveSection(l: DeskLayout, id: SectionId, dir: -1 | 1): DeskLayout {
  const { place, index } = locate(l, id);
  if (index < 0) return l;
  return moveTo(l, id, place, dir < 0 ? index - 1 : index + 2);
}

export type MoveCmd = "up" | "down" | "first" | "last" | Place;
/** The Move menu: up / down, to the top / bottom of where it is, or to the end of another place (a column or a band). */
export function moveCmd(l: DeskLayout, id: SectionId, cmd: MoveCmd): DeskLayout {
  const { place, index } = locate(l, id);
  switch (cmd) {
    case "up": return index > 0 ? moveSection(l, id, -1) : l;
    case "down": return moveSection(l, id, 1);
    case "first": return moveTo(l, id, place, 0);
    case "last": return moveTo(l, id, place, l.order[place].length);
    default: return cmd === place ? l : moveTo(l, id, cmd, l.order[cmd].length);
  }
}
/** Which Move menu entries do something now (the others are shown disabled). */
export function moveOptions(l: DeskLayout, id: SectionId): Record<MoveCmd, boolean> {
  const { place, index, size } = locate(l, id);
  return { up: index > 0, down: index < size - 1, first: index > 0, last: index < size - 1, top: place !== "top", left: place !== "left", right: place !== "right", bottom: place !== "bottom" };
}

export function toggleClosed(l: DeskLayout, id: SectionId, open?: boolean): DeskLayout {
  const isOpen = !l.closed.includes(id);
  const want = open ?? !isOpen;
  if (want === isOpen) return l;
  return { ...l, closed: want ? l.closed.filter((x) => x !== id) : [...l.closed, id] };
}

export function setHeight(l: DeskLayout, id: SectionId, h: number | null): DeskLayout {
  const heights = { ...l.heights };
  if (h === null || !Number.isFinite(h)) delete heights[id]; else heights[id] = clampH(h);
  return { ...l, heights };
}

export function toggleColumn(l: DeskLayout, table: "holders", col: HolderCol): DeskLayout;
export function toggleColumn(l: DeskLayout, table: "trades", col: TradeCol): DeskLayout;
export function toggleColumn(l: DeskLayout, table: "holders" | "trades", col: string): DeskLayout {
  const cur = l.hide[table] as string[];
  const next = cur.includes(col) ? cur.filter((c) => c !== col) : [...cur, col];
  return { ...l, hide: { ...l.hide, [table]: next } as DeskLayout["hide"] };
}

// ── wallet names + notes (this browser only; keyed by the canonical address, public) ──
export interface WalletLabel { name: string; note: string }
export type Labels = Record<string, WalletLabel>;
export const NAME_MAX = 32;
export const NOTE_MAX = 200;
/** One line, no control characters, trimmed to `max`. */
export const cleanLabel = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

export function parseLabels(raw: string | null | undefined): Labels {
  if (!raw) return {};
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const out: Labels = {};
    if (!j || typeof j !== "object") return out;
    for (const [k, v] of Object.entries(j)) {
      if (!/^0x[0-9a-f]{1,64}$/.test(k) || !v || typeof v !== "object") continue;
      const name = cleanLabel((v as WalletLabel).name, NAME_MAX), note = cleanLabel((v as WalletLabel).note, NOTE_MAX);
      if (name || note) out[k] = { name, note };
    }
    return out;
  } catch { return {}; }
}

/** Sets (or, when both are empty, removes) a wallet's name and note. `key` is the canonical lowercase address. */
export function setLabel(l: Labels, key: string, name: string, note: string): Labels {
  const n = cleanLabel(name, NAME_MAX), t = cleanLabel(note, NOTE_MAX);
  const out = { ...l };
  if (!n && !t) delete out[key]; else out[key] = { name: n, note: t };
  return out;
}

// ── "Hide our wallets" / "Hide our trades" (owner 2026-12-12: "make sure our wallets can be hidden"): our wallets are the
// desk's own and STARKPad's platform / owner wallets (lib/starknet/ourWallets.ts). Kept on this browser; not reset by
// "Reset layout" (a filter, not an arrangement). ──
export const HIDE_KEY = "starkpad.sn-desk-hide.v1";
export interface DeskHide { holders: boolean; trades: boolean }
export const HIDE0: DeskHide = { holders: false, trades: false };
export function parseHide(raw: string | null | undefined): DeskHide {
  try {
    const v = JSON.parse(raw ?? "null");
    return v && typeof v === "object" ? { holders: v.holders === true, trades: v.trades === true } : HIDE0;
  } catch { return HIDE0; }
}
