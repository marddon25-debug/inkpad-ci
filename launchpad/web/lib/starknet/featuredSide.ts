// The two compact blocks beside the featured $STARKPAD card on STARKPad's home (owner 2026-12-08: "use the empty space
// for Qubyt launches and launchpad things"): "Qubyt launches" (tokens launched on qubyt.fun, labelled as such on the
// block and on every row) and "Launchpad" (STARKPad's own launch activity: newest, closest to graduating, graduated).
// Both read the board answer the page already polls (lib/starknet/boardRows.ts rows; Qubyt's rows come from the one
// server reader, lib/server/starknet/qubyt.ts) and the curve board: no fetch of their own. Real data only: an empty
// pick is an empty list (the block says so), an unknown figure is null ("-"). No platform-wide totals here.
// Pure (no React, no fetch): scripts/starknet-featured-side.test.mjs.
import { trendScore, type BoardRow } from "./boardRows";

/** A bonding-curve launch as the curve board serves it (the same shape as marketGrid.ts CurveIn). */
export interface SideCurveIn { token: string; name: string; symbol: string; createdAt: number; progress: number; mcapUsd: number; migrated: boolean }

export interface SideRow {
  token: string; symbol: string; name: string; logo?: string;
  priceUsd: number | null; ch24h: number | null; mcapUsd: number | null;
  /** ms, 0 = unknown */ createdAt: number;
  /** bonding-curve progress 0-100 while on the curve; null otherwise / unknown */
  curvePct: number | null;
}

export const SIDE_ROWS = 5;
export type QubytMode = "active" | "new";
export const QUBYT_MODES: { k: QubytMode; label: string }[] = [{ k: "active", label: "Most active" }, { k: "new", label: "Newest" }];
export type PadMode = "new" | "graduating" | "graduated";
export const PAD_MODES: { k: PadMode; label: string; empty: string }[] = [
  { k: "new", label: "Newest", empty: "No STARKPad launches yet." },
  { k: "graduating", label: "Graduating", empty: "Nothing on the bonding curve right now." },
  { k: "graduated", label: "Graduated", empty: "No graduations yet." },
];

const key = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };
const fin = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const side = (r: BoardRow): SideRow => ({ token: r.token, symbol: r.symbol, name: r.name, logo: r.logo, priceUsd: fin(r.priceUsd), ch24h: fin(r.ch24h), mcapUsd: fin(r.mcapUsd), createdAt: r.createdAt > 0 ? r.createdAt : 0, curvePct: null });

/** Qubyt's tokens from the board rows (source "qubyt" only: never a STARKPad launch, never $STARKPAD). "active": the
 *  board's on-chain activity score (24h volume, trades, recency), tokens with no landed activity left out; "new": by
 *  launch time. `skip` drops flagged rows (look-alikes, failed token checks). Ties keep the board's order. */
export function qubytPicks(rows: readonly BoardRow[] | null | undefined, mode: QubytMode = "active", n = SIDE_ROWS, nowMs = Date.now(), skip?: (r: BoardRow) => boolean): SideRow[] {
  const now = Math.floor(nowMs / 1000);
  const seen = new Set<string>();
  const list = (rows ?? []).filter((r) => {
    if (r?.source !== "qubyt" || skip?.(r)) return false;
    const k = key(r.token);
    if (seen.has(k)) return false;
    seen.add(k);
    return mode === "new" ? r.createdAt > 0 : (r.volUsd ?? 0) > 0 || (r.txns ?? 0) > 0;
  });
  return list
    .map((r, i) => ({ r, i, v: mode === "new" ? r.createdAt : trendScore(r, now) }))
    .sort((a, b) => b.v - a.v || a.i - b.i)
    .slice(0, Math.max(0, n))
    .map((x) => side(x.r));
}

/** STARKPad's own launch activity. "new": direct-pool launches (board rows, source "starkpad") and curve launches, by
 *  launch time, newest first (an unknown time is left out). "graduating": curve launches still on the curve, closest to
 *  graduation first. "graduated": migrated curve launches, newest launch first (the curve board carries no graduation
 *  time, so none is shown). Never a "Not effectively locked" launch. A curve market cap needs a STRK price. */
export function launchpadPicks(rows: readonly BoardRow[] | null | undefined, curve: readonly SideCurveIn[] | null | undefined, mode: PadMode = "new", o: { n?: number; curveStrkUsd?: number } = {}): SideRow[] {
  const n = Math.max(0, o.n ?? SIDE_ROWS);
  const own = (rows ?? []).filter((r) => r?.source === "starkpad");
  const bad = new Set(own.filter((r) => r.lpLock === "not-effective").map((r) => key(r.token)));
  const byKey = new Map(own.map((r) => [key(r.token), r] as const));
  const seen = new Set<string>();
  const curves = (curve ?? []).filter((c) => {
    const k = c?.token ? key(c.token) : "";
    if (!k || bad.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const ofCurve = (c: SideCurveIn): SideRow => {
    const r = byKey.get(key(c.token));
    const p = Number.isFinite(c.progress) ? Math.max(0, Math.min(1, c.progress)) : null;
    return {
      token: c.token, symbol: c.symbol, name: c.name, logo: r?.logo, priceUsd: fin(r?.priceUsd), ch24h: fin(r?.ch24h),
      mcapUsd: (o.curveStrkUsd ?? 0) > 0 && c.mcapUsd >= 1 ? c.mcapUsd : fin(r?.mcapUsd),
      createdAt: c.createdAt > 0 ? c.createdAt * 1000 : 0, curvePct: c.migrated || p === null ? null : p * 100,
    };
  };
  if (mode === "graduating") {
    return curves.filter((c) => !c.migrated && Number.isFinite(c.progress) && c.progress < 1)
      .map((c, i) => ({ c, i })).sort((a, b) => b.c.progress - a.c.progress || a.i - b.i).slice(0, n).map((x) => ofCurve(x.c));
  }
  if (mode === "graduated") {
    return curves.filter((c) => c.migrated).map((c, i) => ({ c, i })).sort((a, b) => b.c.createdAt - a.c.createdAt || a.i - b.i).slice(0, n).map((x) => ofCurve(x.c));
  }
  const all: SideRow[] = [...own.filter((r) => !bad.has(key(r.token)) && !seen.has(key(r.token))).map(side), ...curves.map(ofCurve)];
  return all.filter((r) => r.createdAt > 0).map((r, i) => ({ r, i })).sort((a, b) => b.r.createdAt - a.r.createdAt || a.i - b.i).slice(0, n).map((x) => x.r);
}

/** A row's right-hand figure in the Launchpad block: curve progress while on the curve, else market cap (null = "-"). */
export function padFigure(r: SideRow): { kind: "curve"; pct: number } | { kind: "mcap"; usd: number | null } {
  return r.curvePct !== null ? { kind: "curve", pct: r.curvePct } : { kind: "mcap", usd: r.mcapUsd };
}

// One block instead of two (owner 2026-12-08: "qubyt launches and starkpad launches separated shouldn't be like
// that"): STARKPad's own launches and Qubyt's in ONE list beside the featured card, every row carrying its source so a
// Qubyt token is never read as a STARKPad launch. Same rules as the two pickers above; nothing new is fetched.
export type LaunchSource = "starkpad" | "qubyt" | "other";
export interface LaunchRow extends SideRow { source: LaunchSource }
export type LaunchMode = "trending" | "active" | "new" | "graduating" | "graduated";
export const LAUNCH_MODES: { k: LaunchMode; label: string; empty: string }[] = [
  // Newest leads and is the block's default (measured 2026-12-08: "Most active" was six Qubyt rows, because no
  // STARKPad launch had 24 h volume; newest-first mixes both pads, which is what the one block is for)
  // Owner 2026-12-09: "it needs to show trending ... i mean trending tokens". The block opens on the board's trending
  // tokens (any source, the grid's own activity score, no paid boosts); the launch orders stay one tap away.
  { k: "trending", label: "Trending", empty: "No token traded in the last 24h." },
  { k: "new", label: "Newest launches", empty: "No launches yet." },
  { k: "active", label: "Active launches", empty: "No launch traded in the last 24h." },
  { k: "graduating", label: "Graduating", empty: "Nothing on the bonding curve right now." },
  { k: "graduated", label: "Graduated", empty: "No graduations yet." },
];
/** rows the one block shows (it has the height of the featured card: a header and six 48 px rows) */
export const LAUNCH_ROWS = 6;
/** the order the block opens in */
export const LAUNCH_DEFAULT: LaunchMode = "trending";
const ALL = 1_000_000;

/** The one launches list. "active": STARKPad's direct launches and Qubyt's tokens with landed activity in the last
 *  24 h, by the board's activity score. "new": both pads' launches (curve launches included), newest first.
 *  "graduating" / "graduated": STARKPad's bonding-curve launches (Qubyt has no curve here). `skip` drops flagged Qubyt
 *  rows (look-alikes, failed checks); `exclude` drops tokens shown elsewhere in the row (the featured $STARKPAD card).
 *  Never a "Not effectively locked" launch. One row per token. */
export function launchPicks(rows: readonly BoardRow[] | null | undefined, curve: readonly SideCurveIn[] | null | undefined, mode: LaunchMode = "active",
  o: { n?: number; curveStrkUsd?: number; nowMs?: number; skip?: (r: BoardRow) => boolean; exclude?: (token: string) => boolean } = {}): LaunchRow[] {
  const n = Math.max(0, o.n ?? LAUNCH_ROWS);
  const nowMs = o.nowMs ?? Date.now();
  const shown = (r: { token: string }) => !o.exclude?.(r.token);
  const seen = new Set<string>();
  const once = (r: { token: string }) => { const k = key(r.token); if (seen.has(k)) return false; seen.add(k); return true; };
  const pad = (m: PadMode) => launchpadPicks(rows, curve, m, { n: ALL, curveStrkUsd: o.curveStrkUsd }).map((r): LaunchRow => ({ ...r, source: "starkpad" }));
  if (mode === "graduating" || mode === "graduated") return pad(mode).filter(shown).filter(once).slice(0, n);
  if (mode === "new") {
    const qubyt = qubytPicks(rows, "new", ALL, nowMs, o.skip).map((r): LaunchRow => ({ ...r, source: "qubyt" }));
    return [...pad("new"), ...qubyt].filter(shown).filter(once)
      .map((r, i) => ({ r, i })).sort((a, b) => b.r.createdAt - a.r.createdAt || a.i - b.i).slice(0, n).map((x) => x.r);
  }
  const now = Math.floor(nowMs / 1000);
  if (mode === "trending") {
    return (rows ?? [])
      .filter((r) => !!r && r.lpLock !== "not-effective" && !o.skip?.(r))
      .filter((r) => (r.volUsd ?? 0) > 0 || (r.txns ?? 0) > 0)
      .filter(shown).filter(once)
      .map((r, i) => ({ r, i, v: trendScore(r, now) }))
      .sort((a, b) => b.v - a.v || a.i - b.i)
      .slice(0, n)
      .map((x): LaunchRow => ({ ...side(x.r), source: x.r.source === "starkpad" || x.r.source === "qubyt" ? x.r.source : "other" }));
  }
  return (rows ?? [])
    .filter((r) => (r?.source === "qubyt" ? !o.skip?.(r) : r?.source === "starkpad" ? r.lpLock !== "not-effective" : false))
    .filter((r) => (r.volUsd ?? 0) > 0 || (r.txns ?? 0) > 0)
    .filter(shown).filter(once)
    .map((r, i) => ({ r, i, v: trendScore(r, now) }))
    .sort((a, b) => b.v - a.v || a.i - b.i)
    .slice(0, n)
    .map((x): LaunchRow => ({ ...side(x.r), source: x.r.source as LaunchSource }));
}
