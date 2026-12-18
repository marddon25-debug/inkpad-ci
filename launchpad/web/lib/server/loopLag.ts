// The server's event-loop lag, for the watchdog (GET /api/starknet/tape-health `loop`). 2026-12-14: quotes timed out at
// 8 s while the RPC lane was idle (slots inflight 6, nothing waiting) and next-server sat at 90% of a core: the single
// JS thread was busy, and nothing said so. perf_hooks' own histogram (no timers of ours, ~zero cost), rotated every
// WINDOW_MS: the last whole window's percentiles, the current window's max, and the share of time the loop was busy.
// Node only, no Next imports.
import { monitorEventLoopDelay, performance, type EventLoopUtilization, type IntervalHistogram } from "node:perf_hooks";

export const LOOP_WINDOW_MS = 30_000;
export type LoopLag = { p50Ms: number; p99Ms: number; maxMs: number; meanMs: number; nowMaxMs: number; elu: number; windowS: number };

type S = { h: IntervalHistogram; last: LoopLag | null; elu: EventLoopUtilization; at: number; timer: ReturnType<typeof setInterval> };
const G = globalThis as { __snLoopLag?: S };

const ms = (ns: number) => Math.round((Number.isFinite(ns) ? ns : 0) / 1e5) / 10; // ns -> ms, one decimal

/** One window's figures from a histogram (ns) and the loop utilization over it (0-1). */
export function lagOf(h: { percentile(p: number): number; max: number; mean: number; count?: number }, elu: number, windowMs: number): LoopLag {
  const empty = !(h.max > 0);
  return {
    p50Ms: empty ? 0 : ms(h.percentile(50)),
    p99Ms: empty ? 0 : ms(h.percentile(99)),
    maxMs: empty ? 0 : ms(h.max),
    meanMs: empty ? 0 : ms(h.mean),
    nowMaxMs: 0,
    elu: Math.round(Math.max(0, Math.min(1, elu)) * 1000) / 1000,
    windowS: Math.round(windowMs / 1000),
  };
}

/** Starts the monitor once per process (idempotent). */
export function startLoopLag(): void {
  if (G.__snLoopLag) return;
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  const s: S = { h, last: null, elu: performance.eventLoopUtilization(), at: Date.now(), timer: setInterval(() => rotate(s), LOOP_WINDOW_MS) };
  (s.timer as unknown as { unref?: () => void }).unref?.();
  G.__snLoopLag = s;
}
function rotate(s: S): void {
  const elu = performance.eventLoopUtilization(s.elu);
  s.last = lagOf(s.h, elu.utilization, Date.now() - s.at);
  s.h.reset();
  s.elu = performance.eventLoopUtilization();
  s.at = Date.now();
}

/** The last whole window's lag (null until one has passed), with the current window's max so far. Starts the
 *  monitor on first use. */
export function loopLag(): LoopLag | null {
  startLoopLag();
  const s = G.__snLoopLag!;
  if (!s.last) return null;
  return { ...s.last, nowMaxMs: s.h.max > 0 ? ms(s.h.max) : 0 };
}
