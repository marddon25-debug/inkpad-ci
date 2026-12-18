// TWAP: a total split into N equal slices over a duration, each slice a normal market swap with its own minimum received.
// It is the DCA condition, generalised (owner 2026-11-11 "make a TWAP alongside swap"): any interval from 1 minute to
// 7 days, 2 to 100 slices, an optional per-slice price limit (skip a slice when the price is worse), random timing
// ±jitter, pause / resume, and a fill list where a slice counts only once its success receipt has been read on chain.
// PURE (no network): the server's CAS actions (lib/server/live/conditions.ts) and the tickets share these rules.
import type { ConditionOrder } from "./conditionTypes";

export { TWAP_MIN_INTERVAL_MS, TWAP_MAX_INTERVAL_MS, TWAP_MAX_DURATION_MS, TWAP_MIN_SLICES, TWAP_MAX_SLICES, TWAP_MAX_JITTER_PCT, validateTwap } from "./twapRules";
import { TWAP_MAX_JITTER_PCT } from "./twapRules";
/** A slice that comes due while the tab is closed waits this long past its time before the runner treats it as missed
 *  and skips it (so a tab reopened hours later doesn't fire a burst of old slices at one moment). */
export const TWAP_LATE_MS = (everyMs: number) => Math.max(everyMs, 5 * 60_000);

export interface TwapFill {
  round: number;
  hash: string;
  /** tokens bought or sold in this slice, as a decimal string in whole tokens (from the receipt's Transfer logs) */
  tokens: string;
  /** the watched USD price when the fill was recorded */
  priceUsd: number;
  at: number;
}
export interface TwapSkip { round: number; reason: string; at: number }

/** The DCA fields a TWAP adds (all optional: a plain DCA order has none of them). */
export interface TwapFields {
  /** per-slice price limit, USD: a buy skips when the price is ABOVE it, a sell when it is BELOW */
  limitPrice?: number;
  /** random timing: each next slice at interval × (1 ± jitterPct/100) */
  jitterPct?: number;
  paused?: boolean;
  /** slices that ran with no fill (price past the limit, missed, failed twice) */
  skipped?: number;
  skips?: TwapSkip[];
  fills?: TwapFill[];
  /** the round the watcher last pushed a "slice due" alert for (exactly once per round) */
  alertedRound?: number;
  /** the price when the TWAP was placed (the progress view compares the average to it) */
  startPrice?: number;
}

/** Slice size and interval from what the user typed: a total over N slices across a duration. */
export function twapPlan(total: number, slices: number, durationMs: number): { slice: number; everyMs: number } {
  const n = Math.max(1, Math.floor(slices));
  return { slice: total / n, everyMs: Math.round(durationMs / n) };
}

/** When the next slice runs: one interval on, moved randomly by up to ±jitter, never sooner than half an interval. */
export function nextSliceAt(now: number, everyMs: number, jitterPct = 0, rand: () => number = Math.random): number {
  const j = Math.min(Math.max(jitterPct, 0), TWAP_MAX_JITTER_PCT) / 100;
  const k = 1 + j * (rand() * 2 - 1);
  return now + Math.max(Math.round(everyMs * k), Math.round(everyMs / 2));
}

/** A due slice: run it, or skip it (and why). The price is the watched USD price at the moment it runs. */
export function sliceDecision(o: Pick<ConditionOrder, "side"> & { dca?: Pick<TwapFields, "limitPrice"> }, priceUsd: number): { run: true } | { run: false; reason: string } {
  const lim = o.dca?.limitPrice;
  if (!lim) return { run: true };
  if (!(priceUsd > 0)) return { run: false, reason: "No live price to check the price limit against." };
  if (o.side === "buy" && priceUsd > lim) return { run: false, reason: `Price ${fmt(priceUsd)} is above your limit ${fmt(lim)}.` };
  if (o.side === "sell" && priceUsd < lim) return { run: false, reason: `Price ${fmt(priceUsd)} is below your limit ${fmt(lim)}.` };
  return { run: true };
}
const fmt = (n: number) => "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 4 });

type Dca = NonNullable<ConditionOrder["dca"]>;
/** Advance one round (a fill or a skip), scheduling the next with jitter, closing the order after the last round.
 *  Mutates `o` (the caller hands it a fresh snapshot inside the CAS). */
function advance(o: ConditionOrder, now: number, rand: () => number) {
  const d = o.dca as Dca;
  d.done += 1;
  d.nextAt = nextSliceAt(now, d.everyMs, d.jitterPct ?? 0, rand);
  o.updatedAt = now;
  delete o.reason;
  if (d.done >= d.rounds) o.status = "done";
}

/** Record a LANDED slice. Refuses a hash already recorded (a retried call never counts twice) and a closed order. */
export function applyFill(o: ConditionOrder, fill: Omit<TwapFill, "round" | "at">, now = Date.now(), rand: () => number = Math.random): { ok: true } | { ok: false; error: string } {
  if (o.kind !== "dca" || !o.dca) return { ok: false, error: "Not a TWAP / recurring order." };
  const d = o.dca as Dca;
  const fills = (d.fills ??= []);
  if (fills.some((f) => f.hash.toLowerCase() === fill.hash.toLowerCase())) return { ok: true }; // idempotent
  if (o.status !== "armed") return { ok: false, error: "This order is no longer running." };
  fills.push({ ...fill, round: d.done, at: now });
  advance(o, now, rand);
  return { ok: true };
}

/** Record a slice that ran with no fill. `round` must be the current one (a stale skip from another tab is ignored). */
export function applySkip(o: ConditionOrder, round: number, reason: string, now = Date.now(), rand: () => number = Math.random): boolean {
  if (o.kind !== "dca" || !o.dca || o.status !== "armed") return false;
  const d = o.dca as Dca;
  if (round !== d.done) return false;
  d.skipped = (d.skipped ?? 0) + 1;
  (d.skips ??= []).push({ round, reason: reason.slice(0, 160), at: now });
  if (d.skips.length > 100) d.skips.shift();
  advance(o, now, rand);
  return true;
}

/** Pause / resume. Resuming runs the next slice now (the schedule restarts from the resume, the slice count is kept). */
export function applyPause(o: ConditionOrder, paused: boolean, now = Date.now()): boolean {
  if (o.kind !== "dca" || !o.dca || o.status !== "armed") return false;
  const d = o.dca as Dca;
  if (!!d.paused === paused) return false;
  d.paused = paused;
  if (!paused) {
    d.nextAt = now;
    // The order's expiry moves with the pause: the remaining slices still fit.
    o.expiresAt = Math.max(o.expiresAt, now + d.everyMs * (d.rounds - d.done) * (1 + (d.jitterPct ?? 0) / 100) + 3_600_000);
  }
  o.updatedAt = now;
  return true;
}

/** Progress: landed / skipped / remaining, and the average fill price (token-weighted watched price at each fill). */
export function twapProgress(o: ConditionOrder): { filled: number; skipped: number; remaining: number; tokens: number; avgPrice: number | null; startPrice: number | null; vsStartPct: number | null } {
  const d = o.dca as (Dca | undefined);
  const fills = d?.fills ?? [];
  const tokens = fills.reduce((s, f) => s + Number(f.tokens || 0), 0);
  const w = fills.reduce((s, f) => s + Number(f.tokens || 0) * f.priceUsd, 0);
  const avg = tokens > 0 ? w / tokens : null;
  const start = d?.startPrice && d.startPrice > 0 ? d.startPrice : null;
  return {
    filled: fills.length,
    skipped: d?.skipped ?? 0,
    remaining: d ? Math.max(0, d.rounds - d.done) : 0,
    tokens,
    avgPrice: avg,
    startPrice: start,
    vsStartPct: avg != null && start ? ((avg - start) / start) * 100 : null,
  };
}

/** Is a TWAP order (a DCA order with any TWAP field, or an interval that isn't a DCA preset)? */
export const isTwap = (o: Pick<ConditionOrder, "kind" | "dca">, presets: readonly number[]): boolean =>
  o.kind === "dca" && !!o.dca && (!presets.includes(o.dca.everyMs) || (o.dca as TwapFields).limitPrice != null || (o.dca as TwapFields).jitterPct != null || (o.dca as TwapFields).startPrice != null);

// ---- the watcher's per-wallet slice upkeep (Arc's watcher and ShardWatch for Sui / Starknet share it) ----
/** A TWAP slice nobody signed (or no tab ran) within its late window: skipped, so the next slices still come. */
export const sliceOverdue = (o: ConditionOrder, now: number): boolean =>
  o.kind === "dca" && o.status === "armed" && !!o.dca && Array.isArray(o.dca.fills) && !o.dca.paused && now - o.dca.nextAt > TWAP_LATE_MS(o.dca.everyMs);
/** A DCA round / TWAP slice that came due and hasn't been alerted for this round yet (or an overdue one to skip). */
export const sliceNeedsAlert = (o: ConditionOrder, now: number): boolean =>
  sliceOverdue(o, now) || (o.kind === "dca" && o.status === "armed" && !!o.dca && !o.dca.paused && now >= o.dca.nextAt && now < o.expiresAt && o.dca.alertedRound !== o.dca.done);
/** One CAS's worth of upkeep on a wallet's orders (mutates `cur`): skip the overdue slices, mark the due ones alerted.
 *  `due` are copies to push once; `changed` says whether to persist. */
export function sliceUpkeep(cur: ConditionOrder[], now: number): { due: ConditionOrder[]; changed: boolean } {
  let skipped = 0;
  for (const o of cur) if (sliceOverdue(o, now) && applySkip(o, o.dca!.done, "Missed: not signed in time.", now)) skipped++;
  const due = cur.filter((o) => sliceNeedsAlert(o, now));
  for (const o of due) (o.dca as Dca).alertedRound = o.dca!.done;
  return { due: due.map((o) => ({ ...o, dca: { ...o.dca! } })), changed: due.length > 0 || skipped > 0 };
}
