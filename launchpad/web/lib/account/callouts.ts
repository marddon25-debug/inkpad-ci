// Framework-free core of callouts: a user publicly calls a token; the server records the entry price,
// market cap and time FROM ITS OWN READ (never the client's), and performance is measured from there.
// Pure: the store, the reads and the routes live in lib/server/account/callouts.ts.
// Unit-tested in scripts/callouts-core.test.mjs.

export const CALLS_PER_DAY = 5;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** A single call's ROI is clamped here for averages, so one 1000x cannot own a leaderboard alone. */
export const ROI_CLAMP_PCT = 100_000;
export const LEADERBOARD_MIN_CALLS = 3;

export interface Callout {
  id: string;
  caller: string; // lowercase wallet
  chain: string;
  token: string; // lowercase
  symbol: string;
  name: string;
  note: string;
  at: number; // ms
  entryPriceUsd: number;
  entryMcapUsd: number;
  /** Highest price seen since the call that has been written back (reads add newer trades on top). */
  peakPriceUsd: number;
  peakAt: number;
  /** Set when the caller closes it: the ROI freezes at the exit read. */
  closedAt?: number;
  exitPriceUsd?: number;
  /** The caller created this token. Shown as a DEV CALL label, never hidden. */
  dev?: boolean;
  /** Hidden by the platform owner (moderation): left out of every list and the board. */
  hidden?: boolean;
}

export const isActive = (c: Callout): boolean => !c.closedAt;

/** null when this caller may post a new call on (chain, token) now, else why not. */
export function checkNewCall(mine: Callout[], chain: string, token: string, now = Date.now()): string | null {
  const t = token.toLowerCase();
  if (mine.some((c) => isActive(c) && c.chain === chain && c.token === t)) return "You already have an active call on this token. Close it before calling it again.";
  const recent = mine.filter((c) => now - c.at < DAY_MS).length;
  if (recent >= CALLS_PER_DAY) return `You can post ${CALLS_PER_DAY} calls a day. Try again later.`;
  return null;
}

export const roiPct = (entry: number, price: number): number => (entry > 0 && price > 0 ? (price / entry - 1) * 100 : 0);

/** Highest observed price since the call: the stored peak, the given trade prints after `at`, and
 *  the current read. Never below entry (a call that only fell has a peak of 0%, not a negative). */
export function peakSince(c: Callout, trades: { time: number; priceUsd: number }[], currentUsd: number): { price: number; at: number } {
  let price = Math.max(c.entryPriceUsd, c.peakPriceUsd || 0);
  let at = c.peakAt || c.at;
  const end = c.closedAt ?? Infinity;
  for (const t of trades) {
    const ms = t.time * 1000;
    if (ms < c.at || ms > end) continue;
    if (t.priceUsd > price) {
      price = t.priceUsd;
      at = ms;
    }
  }
  if (!c.closedAt && currentUsd > price) {
    price = currentUsd;
    at = Date.now();
  }
  return { price, at };
}

export interface CalloutView extends Callout {
  priceUsd: number; // current (or exit, once closed)
  mcapUsd: number;
  roiPct: number;
  peakRoiPct: number;
  /** The live read failed: ROI is shown as unknown, never as 0%. */
  unread: boolean;
}

export function viewOf(c: Callout, live: { priceUsd: number; mcapUsd: number } | null, trades: { time: number; priceUsd: number }[]): CalloutView {
  const closed = !!c.closedAt;
  const price = closed ? c.exitPriceUsd || 0 : live?.priceUsd || 0;
  const unread = !(price > 0);
  const peak = peakSince(c, trades, closed ? 0 : price);
  return {
    ...c,
    peakPriceUsd: peak.price,
    peakAt: peak.at,
    priceUsd: price,
    mcapUsd: closed ? (c.entryMcapUsd > 0 && c.entryPriceUsd > 0 ? (c.entryMcapUsd * price) / c.entryPriceUsd : 0) : live?.mcapUsd || 0,
    roiPct: unread ? 0 : roiPct(c.entryPriceUsd, price),
    peakRoiPct: roiPct(c.entryPriceUsd, peak.price),
    unread,
  };
}

export interface CallerRow {
  caller: string;
  calls: number;
  active: number;
  avgRoiPct: number;
  avgPeakRoiPct: number;
  winRatePct: number; // share of read calls currently (or at exit) above entry
  bestPeakRoiPct: number;
  bestToken: string;
  bestSymbol: string;
}

export type BoardSort = "peak" | "roi" | "winrate";

/** Rank callers over `views` (already filtered to the window). Calls whose live read failed are
 *  left out of the ROI averages instead of counting as 0%. */
export function leaderboard(views: CalloutView[], opts: { minCalls?: number; sort?: BoardSort; limit?: number } = {}): CallerRow[] {
  const min = opts.minCalls ?? LEADERBOARD_MIN_CALLS;
  const clamp = (x: number) => Math.max(-100, Math.min(ROI_CLAMP_PCT, x));
  const by = new Map<string, CalloutView[]>();
  for (const v of views) {
    const k = v.caller;
    const arr = by.get(k);
    if (arr) arr.push(v);
    else by.set(k, [v]);
  }
  const rows: CallerRow[] = [];
  for (const [caller, vs] of by) {
    if (vs.length < min) continue;
    const read = vs.filter((v) => !v.unread);
    const best = vs.reduce((b, v) => (v.peakRoiPct > b.peakRoiPct ? v : b), vs[0]);
    rows.push({
      caller,
      calls: vs.length,
      active: vs.filter(isActive).length,
      avgRoiPct: read.length ? read.reduce((s, v) => s + clamp(v.roiPct), 0) / read.length : 0,
      avgPeakRoiPct: vs.reduce((s, v) => s + clamp(v.peakRoiPct), 0) / vs.length,
      winRatePct: read.length ? (read.filter((v) => v.roiPct > 0).length / read.length) * 100 : 0,
      bestPeakRoiPct: best.peakRoiPct,
      bestToken: best.token,
      bestSymbol: best.symbol,
    });
  }
  const key: Record<BoardSort, (r: CallerRow) => number> = { peak: (r) => r.avgPeakRoiPct, roi: (r) => r.avgRoiPct, winrate: (r) => r.winRatePct };
  const f = key[opts.sort ?? "peak"] ?? key.peak;
  rows.sort((a, b) => f(b) - f(a) || b.calls - a.calls);
  return rows.slice(0, opts.limit ?? 100);
}
