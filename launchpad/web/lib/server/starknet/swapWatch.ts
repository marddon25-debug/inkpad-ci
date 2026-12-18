import "server-only";
import { EKUBO } from "../../starknet/constants";
import { selector } from "./rpc";
import { tapeRpc } from "./tapeRpc";
import { swapTokensOf, type SwapEvent } from "@/lib/starknet/swapTokens";
import { advanceCursor, planRanges, startCursor } from "@/lib/starknet/tapeLive";

// Which Starknet tokens just traded, and their trades (owner 2026-12-07: "prices needs to be updated in real time";
// 2026-12-08: the tape ran 10-17 min behind). ONE chain-wide read, whatever the number of viewers or tokens: every new
// ACCEPTED block's Ekubo Swapped events (the core contract, one key), read on the tape's own RPC lane (tapeRpc.ts:
// per-call timeout, hedged, failover), never queued behind the terminal computes. The events go to `onSwaps` (the trade
// indexer ingests the trades of the tokens it follows straight from them) and each traded token to `onTraded`.
// Accepted blocks only: never a pending trade.
//
// Self-healing: the cursor only moves past blocks that were read (a failed range is read again on the next step, never
// skipped); a gap is read in parallel ranges; a fresh process reads back BOOT_BACK blocks; a cursor more than MAX_BACK
// behind (a long outage) jumps forward and hands the skipped span to `onGap` (the per-token catch-up).

const WATCH_MS = 1_000;
const CHUNK = 15; // blocks per getEvents range (~250 Swapped events at today's ~12 a block)
const PARALLEL = 3; // ranges read at once
const MAX_RANGES = 12; // per step: 180 blocks (~5 min of chain) caught up per second while behind
const BOOT_BACK = 180; // ~5 min at ~1.7 s a block
const MAX_BACK = 2_400; // ~70 min
const SWAPPED = selector("Swapped");
/** 2026-12-09: a step awaited its ingest with no deadline. One read queued behind a full lane never came back, `busy`
 *  stayed set, and the watch stood still for hours (no trade stored from 00:34 UTC on, the page's price with it).
 *  `ingestMs`: the ingest hook's share of a step; past it the step ends (the cursor already moved; the ingest
 *  finishes behind, rows are deduplicated by transaction, and what it never stores the per-token catch-up reads).
 *  `stepMaxMs`: every read has its own time-out, so a step still busy after this never comes back: it is given up
 *  (its generation ends: it may no longer move the cursor) and the next one starts. (An object: the test shortens it.) */
export const WATCH_LIMITS = { ingestMs: 20_000, stepMaxMs: 90_000 };

export interface SwapBatch { events: SwapEvent[]; from: number; to: number; head: number }
export interface SwapWatchHooks {
  onTraded: (tokens: string[]) => void;
  onSwaps?: (b: SwapBatch) => Promise<void> | void;
  onGap?: (from: number, to: number) => void;
}

type W = { timer: ReturnType<typeof setInterval> | null; cursor: number; head: number; busy: boolean; reads: number; swaps: number; err: string; lastAt: number; fails: number; skipped: number; stepMs: number; gen: number; busyAt: number; abandoned: number; lateIngests: number };
const g = globalThis as { __snSwapWatch?: W };
const w = (): W => (g.__snSwapWatch ??= { timer: null, cursor: 0, head: 0, busy: false, reads: 0, swaps: 0, err: "", lastAt: 0, fails: 0, skipped: 0, stepMs: 0, gen: 0, busyAt: 0, abandoned: 0, lateIngests: 0 });

/** The ingest hook, at most WATCH_LIMITS.ingestMs of the step. A late one goes on behind (its failure is nobody's
 *  unhandled rejection). */
async function runIngest(h: SwapWatchHooks, b: SwapBatch): Promise<void> {
  if (!h.onSwaps) return;
  const run = Promise.resolve().then(() => h.onSwaps!(b));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => { late = true; rej(new Error(`still running after ${Math.round(WATCH_LIMITS.ingestMs / 1000)} s (it finishes behind)`)); }, WATCH_LIMITS.ingestMs); });
  try {
    await Promise.race([run, deadline]);
  } catch (e) {
    if (late) { w().lateIngests++; run.catch(() => {}); }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function readRange(lo: number, hi: number): Promise<SwapEvent[]> {
  const out: SwapEvent[] = [];
  let cont: string | undefined;
  let pages = 0;
  do {
    const page = await tapeRpc<{ events: SwapEvent[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { address: EKUBO.core, keys: [[SWAPPED]], from_block: { block_number: lo }, to_block: { block_number: hi }, chunk_size: 1000, ...(cont ? { continuation_token: cont } : {}) },
    });
    out.push(...page.events);
    cont = page.continuation_token;
    w().reads++;
    if (cont && ++pages >= 20) throw new Error(`range ${lo}-${hi}: over 20 pages`);
  } while (cont);
  return out;
}

/** One step (exported for the liveness test): reads every accepted block after the cursor that it can. */
export async function swapWatchStep(h: SwapWatchHooks): Promise<void> {
  const s = w();
  if (s.busy && Date.now() - s.busyAt >= WATCH_LIMITS.stepMaxMs) {
    s.err = `a step never came back: given up after ${Math.round((Date.now() - s.busyAt) / 1000)} s`;
    s.busy = false;
    s.gen++;
    s.abandoned++;
  }
  if (s.busy) return;
  s.busy = true;
  s.busyAt = Date.now();
  const gen = ++s.gen;
  const mine = () => s.gen === gen; // (a step that was given up wakes later: it must not move the cursor back)
  const t0 = Date.now();
  try {
    const head = Number(await tapeRpc<number>("starknet_blockNumber", []));
    if (!mine() || !(head > 0)) return;
    s.head = Math.max(s.head, head);
    const st = startCursor(s.cursor, head, BOOT_BACK, MAX_BACK);
    if (st.skipped) { s.skipped += st.skipped[1] - st.skipped[0] + 1; try { h.onGap?.(st.skipped[0], st.skipped[1]); } catch { /* the catch-up's own problem */ } }
    s.cursor = st.cursor;
    // (no new block: the hook still runs, so an earlier step's failed receipt reads are retried and the watchdog looks)
    if (head <= s.cursor) { s.lastAt = Date.now(); await runIngest(h, { events: [], from: s.cursor + 1, to: s.cursor, head }).catch(() => {}); return; }
    const ranges = planRanges(s.cursor + 1, head, CHUNK, MAX_RANGES);
    const got: (SwapEvent[] | null)[] = new Array(ranges.length).fill(null);
    for (let i = 0; i < ranges.length; i += PARALLEL) {
      await Promise.all(ranges.slice(i, i + PARALLEL).map(async ([lo, hi], k) => {
        try { got[i + k] = await readRange(lo, hi); } catch (e) { s.fails++; s.err = String((e as Error)?.message ?? e).slice(0, 160); }
      }));
      if (got.slice(i, i + PARALLEL).some((x) => x === null)) break; // the rest waits for the failed range
    }
    if (!mine()) return;
    const next = advanceCursor(s.cursor, ranges, got.map((x) => x !== null));
    if (next === s.cursor) return;
    const events = got.slice(0, ranges.findIndex(([, hi]) => hi === next) + 1).flat() as SwapEvent[];
    const batch: SwapBatch = { events, from: s.cursor + 1, to: next, head };
    s.cursor = next;
    s.swaps += events.length;
    s.lastAt = Date.now();
    if (next === head) s.err = "";
    await runIngest(h, batch).catch((e) => { s.err = `ingest: ${String((e as Error)?.message ?? e).slice(0, 150)}`; });
    const tokens = swapTokensOf(events);
    if (tokens.length) h.onTraded(tokens);
  } catch (e) {
    s.fails++;
    if (mine()) s.err = String((e as Error)?.message ?? e).slice(0, 160);
  } finally {
    if (mine()) {
      s.stepMs = Date.now() - t0;
      s.busy = false;
    }
  }
}

/** Starts the chain-wide watch once per process (the trade indexer calls it). */
export function startSwapWatch(h: SwapWatchHooks): void {
  const s = w();
  if (s.timer) return;
  s.timer = setInterval(() => void swapWatchStep(h), WATCH_MS);
  (s.timer as unknown as { unref?: () => void }).unref?.();
}

/** For tests: forget the cursor (a fresh process). */
export function resetSwapWatch(): void { const s = w(); if (s.timer) clearInterval(s.timer); g.__snSwapWatch = undefined; }

export const swapWatchStats = () => {
  const s = w();
  return { cursor: s.cursor, head: s.head, behindBlocks: s.head > s.cursor && s.cursor ? s.head - s.cursor : 0, reads: s.reads, swaps: s.swaps, fails: s.fails, skipped: s.skipped, stepMs: s.stepMs, err: s.err, lastAt: s.lastAt, busyForMs: s.busy ? Date.now() - s.busyAt : 0, abandoned: s.abandoned, lateIngests: s.lateIngests };
};
