// Holes in a Starknet token's stored trade tape (2026-12-16, owner: "launchy token is not working in our dapp, make
// sure it works and its chart and trading history"). A token nobody follows (the $Launchy token is never on the board,
// so no price stream keeps its stream warm) is not read while nobody views it. When a page opens it again, the market
// read takes only the newest trades and the forced catch-up reads back at most ~3,000 blocks (~85 min), so everything
// between the last stored trade and those newest ones was never read: measured on $Launchy 0x03663d81…fd1, stored
// trades on Dec 8 up to 07:22 UTC, then nothing until Dec 15 12:03, while the pool traded all week (Ekubo's hourly
// prices moved 0.00033 -> 0.00055 USD on Dec 10). "Load more" pages only the store, so the hole stayed for good.
//
// This module only decides WHICH hole to read (pure: tested by scripts/sn-tape-hole.test.mjs); lib/server/
// tradeIndexer.ts snFillHole reads it from the chain, forward, a bounded block range per step, for viewed tokens only,
// and stores the trades it finds (no live price / flash publish: they are history). A hole read through once is
// remembered (its key) and never read again, so a token that was really quiet costs one sweep.

export interface HoleRow { time: number; txHash?: string; pending?: boolean }
export interface TapeHole { fromS: number; toS: number; fromTx: string; toTx: string; key: string }

/** A gap shorter than this between two stored trades is taken as a quiet spell, never read. */
export const HOLE_MIN_S = 6 * 3600;
/** Only holes ending within this window are read (older history is not what a page shows). */
export const HOLE_LOOKBACK_S = 30 * 86400;
/** At most this many read-through hole keys are remembered per stream. */
export const HOLE_DONE_MAX = 200;

export const holeKey = (fromTx: string, toTx: string) => `${String(fromTx).toLowerCase()}>${String(toTx).toLowerCase()}`;

/**
 * The newest hole worth reading in a stream's stored trades (any order; pending rows and rows without a transaction
 * are ignored): two consecutive stored trades at least `minGapS` apart, the later one inside the lookback, its key not
 * in `done`. null = nothing to read.
 */
export function tapeHole(rows: readonly HoleRow[], o: { nowS: number; minGapS?: number; lookbackS?: number; done?: readonly string[] }): TapeHole | null {
  const minGap = o.minGapS ?? HOLE_MIN_S;
  const floor = o.nowS - (o.lookbackS ?? HOLE_LOOKBACK_S);
  const done = new Set((o.done ?? []).map((k) => String(k).toLowerCase()));
  const r = rows
    .filter((x) => !x.pending && typeof x.txHash === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(x.txHash) && Number.isFinite(x.time) && x.time > 0)
    .slice()
    .sort((a, b) => a.time - b.time);
  for (let i = r.length - 1; i > 0; i--) {
    const a = r[i - 1], b = r[i];
    if (b.time < floor) break;
    if (b.time - a.time < minGap) continue;
    const key = holeKey(a.txHash!, b.txHash!);
    if (done.has(key)) continue;
    return { fromS: a.time, toS: b.time, fromTx: a.txHash!, toTx: b.txHash!, key };
  }
  return null;
}

/** The next block range of a hole's read: `lo` forward, at most `maxBlocks`; null once `lo` is past `hi`. */
export function holeStep(lo: number, hi: number, maxBlocks: number): [number, number] | null {
  if (!(lo <= hi) || !(maxBlocks > 0)) return null;
  return [lo, Math.min(hi, lo + maxBlocks - 1)];
}

/** Where the next step starts: past the range when every transaction in it was taken, else at the block of the first
 *  one left over (`taken` were the oldest `n` of the range's transactions, oldest first). */
export function holeNext(range: [number, number], txBlocks: readonly number[], taken: number): number {
  if (taken >= txBlocks.length) return range[1] + 1;
  return Math.max(range[0], txBlocks[taken]);
}

/** The remembered keys after one more hole was read through (newest last, bounded). */
export function holeDone(prev: readonly string[], key: string, max = HOLE_DONE_MAX): string[] {
  const k = String(key).toLowerCase();
  return [...prev.filter((x) => x !== k), k].slice(-max);
}
