// The STARKPad trade tape's liveness rules (2026-12-08 tape-lag fix). Pure, so scripts/sn-tape-live.test.mjs pins them:
// how the chain-wide swap watch splits a gap into block ranges, how far its cursor may move after a read (never past a
// range that failed: a skipped block is a trade that never lands), and the watchdog's lag per token.

/** Block ranges [lo, hi] covering from..to in chunks of `chunk`, oldest first, at most `max` of them. */
export function planRanges(from: number, to: number, chunk: number, max: number): [number, number][] {
  const out: [number, number][] = [];
  if (!(to >= from) || chunk < 1) return out;
  for (let lo = from; lo <= to && out.length < max; lo += chunk) out.push([lo, Math.min(to, lo + chunk - 1)]);
  return out;
}

/** The cursor after a step: the end of the last range read with every range before it also read (oldest first). */
export function advanceCursor(cursor: number, ranges: readonly [number, number][], ok: readonly boolean[]): number {
  let c = cursor;
  for (let i = 0; i < ranges.length; i++) {
    if (!ok[i] || ranges[i][0] !== c + 1) break;
    c = ranges[i][1];
  }
  return c;
}

/** Where the watch starts: a fresh process reads back BOOT_BACK blocks (the trades made while it restarted); a cursor
 *  that fell more than MAX_BACK behind jumps forward, and the skipped span is handed to the per-token catch-up. */
export function startCursor(cursor: number, head: number, bootBack: number, maxBack: number): { cursor: number; skipped: [number, number] | null } {
  if (!(head > 0)) return { cursor, skipped: null };
  if (!cursor) return { cursor: Math.max(0, head - bootBack), skipped: null };
  if (head - cursor > maxBack) return { cursor: head - maxBack, skipped: [cursor + 1, head - maxBack] };
  return { cursor, skipped: null };
}

/** A token's tape lag in seconds: how far the newest trade the chain showed (accepted block time) is ahead of the newest
 *  one stored. 0 when the store has it (or nothing newer traded): a quiet pool is never "behind". */
export function tapeLagS(newestChainS: number, newestStoredS: number): number {
  if (!(newestChainS > 0)) return 0;
  return newestChainS > newestStoredS ? Math.round(newestChainS - newestStoredS) : 0;
}

/** When the watchdog forces a token's catch-up: its chain trade has been missing from the store for `graceS` or more
 *  (one failed ingest is retried by the next step first), at most once per `everyS`. */
export function needsCatchUp(x: { lagS: number; seenAgoS: number; lastForcedAgoS: number }, graceS = 20, everyS = 60): boolean {
  return x.lagS > 0 && x.seenAgoS >= graceS && x.lastForcedAgoS >= everyS;
}

// ── the curve pad's trade stream (2026-12-09: a non-curve token's stream read the pad from block 0 on every run) ──
/** Where a curve stream's next read starts: null = not a curve launch (nothing to read); never below the launch's
 *  Created block, whatever the stored `hi` says ("0" and "" are both "never read"). Pure (tested). */
export function curveScanPlan(hi: string | undefined | null, launchBlock: number | undefined): { from: number; first: boolean } | null {
  if (!(Number(launchBlock) > 0)) return null;
  const h = Number(hi || 0);
  const first = !(h > 0);
  return { from: Math.max(first ? 0 : h, Number(launchBlock)), first };
}
/** The stream's `hi` after a read: the newest trade's block, and after a COMPLETE read (under the page cap) at least the
 *  chain head known before the read minus 20 blocks (nodes answer a few blocks apart; rows are keyed, so the overlap
 *  costs nothing): a quiet launch's next read is then one page, not its whole life again. Never goes down. Pure. */
export function curveNextHi(from: number, blocks: readonly number[], complete: boolean, headBefore: number): number {
  let top = blocks.reduce((m, b) => Math.max(m, b), from);
  if (complete && headBefore > 0) top = Math.max(top, headBefore - 20);
  return top;
}
