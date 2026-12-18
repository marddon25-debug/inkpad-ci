// Which trades-tape rows flash as they land (owner 2026-12-07: "when buys land, it needs to be flashy"). Pure, so
// scripts/tape-flash.test.mjs runs it as is.
//
// Rules: the tape only ever holds landed trades (a row exists only after its success receipt: lib/client/liveTrades),
// and of those only rows that ARRIVE after the page has its first settled read animate. The history load, a partial /
// syncing backfill and anything older than `maxAgeS` just appear. A burst animates at most `cap` rows (the newest).
// A transaction seen once never flashes again (an own row replaced by the indexed one keeps its calm).

export type FlashKind = "buy" | "sell" | "big";
export interface FlashRow { key: string; txHash: string; side: "buy" | "sell"; valueUsd: number; time: number }
export interface FlashState { ready: boolean; seen: Set<string> }

export const FLASH_CAP = 5;
export const FLASH_MAX_AGE_S = 180;
export const BIG_BUY_USD = 500;

export const newFlashState = (): FlashState => ({ ready: false, seen: new Set() });

/** Top 10% by value of the visible tape (rows with a known value), or Infinity when none is known. */
export function bigThreshold(rows: readonly { valueUsd: number }[]): number {
  const v = rows.map((r) => r.valueUsd).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => b - a);
  if (!v.length) return Infinity;
  return v[Math.max(0, Math.ceil(v.length * 0.1) - 1)];
}

export function isBigBuy(r: { side: string; valueUsd: number }, threshold: number): boolean {
  return r.side === "buy" && Number.isFinite(r.valueUsd) && r.valueUsd > 0 && (r.valueUsd >= BIG_BUY_USD || r.valueUsd >= threshold);
}

/**
 * One tape render: which rows newly flash. `rows` newest first. `settled`: the page's read is complete (not partial,
 * not syncing): until then every row is only remembered. Mutates `state` (keep it in a ref, reset it per token).
 */
export function pickFlashes(state: FlashState, rows: readonly FlashRow[], nowSec: number, settled: boolean, cap = FLASH_CAP, maxAgeS = FLASH_MAX_AGE_S): Map<string, FlashKind> {
  const out = new Map<string, FlashKind>();
  const fresh: FlashRow[] = [];
  for (const r of rows) {
    const tx = r.txHash.toLowerCase();
    if (state.seen.has(r.key) || (tx && state.seen.has(`tx:${tx}`))) continue;
    state.seen.add(r.key);
    if (tx) state.seen.add(`tx:${tx}`);
    fresh.push(r);
  }
  // bounded memory on a long-open busy tab, also while the read is partial or still syncing (audit 2026-12-07 B3)
  if (state.seen.size > 4000) state.seen = new Set([...state.seen].slice(-2000));
  if (!state.ready) {
    if (settled) state.ready = true; // this read is the baseline: it appears, it does not flash
    return out;
  }
  if (!settled) return out;
  const th = bigThreshold(rows);
  let n = 0;
  for (const r of fresh) { // newest first: a burst animates its newest `cap`
    if (n >= cap) break;
    if (!(nowSec - r.time <= maxAgeS)) continue;
    out.set(r.key, isBigBuy(r, th) ? "big" : r.side);
    n++;
  }
  return out;
}
