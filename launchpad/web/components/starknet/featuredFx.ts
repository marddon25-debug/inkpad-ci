"use client";
// The live Featured row's hooks (rules: lib/starknet/featuredLive.ts). A flash starts only when a figure really
// changes between two renders (a landed trade's pushed tick, a new board poll), never on the first render and never
// on a timer; it clears itself. No request of their own: they read what the page already has.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { rowChanges, rowSnaps, ROW_MS, tickDir, TICK_MS, type RowIn, type RowSnap, type TickDir } from "@/lib/starknet/featuredLive";

const RM = "(prefers-reduced-motion: reduce)";
const hasMM = () => typeof window !== "undefined" && typeof window.matchMedia === "function";
function onRM(f: () => void) {
  if (!hasMM()) return () => {};
  const m = window.matchMedia(RM);
  m.addEventListener("change", f);
  return () => m.removeEventListener("change", f);
}
/** The visitor's prefers-reduced-motion, kept live. False on the server: the CSS module stops its animations on its
 *  own for the first paint (components/starknet/featured.module.css). */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(onRM, () => hasMM() && window.matchMedia(RM).matches, () => false);
}

export interface Tick { dir: TickDir | null; n: number }
/** A live figure's last move, flagged for TICK_MS. `n` counts the moves (the CSS restarts on a back-to-back one). */
export function useTick(value: number | null | undefined): Tick {
  const prev = useRef(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [t, setT] = useState<Tick>({ dir: null, n: 0 });
  useEffect(() => {
    const d = tickDir(prev.current, value);
    prev.current = value;
    if (!d) return;
    setT((x) => ({ dir: d, n: x.n + 1 }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setT((x) => ({ ...x, dir: null })), TICK_MS);
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return t;
}

/** A landed trade's flash value from the tab's one price stream ("buy-0" / "sell-1", "" idle): a new non-empty value
 *  is a new landed trade, so `n` counts them (for the hero's one ring per trade). */
export function useTradeCount(flash: string): number {
  const [n, setN] = useState(0);
  const last = useRef("");
  useEffect(() => {
    if (flash && flash !== last.current) setN((x) => x + 1);
    last.current = flash;
  }, [flash]);
  return n;
}

/** The Trending rows whose figures changed since the board's last read, each for ROW_MS (key: featuredLive rowKey).
 *  `scope` is the open tab: switching tabs starts a new comparison, so it never flashes. */
export function useRowFlashes(rows: readonly RowIn[] | null, scope: string): Map<string, Tick> {
  const prev = useRef<{ scope: string; snap: Map<string, RowSnap> } | null>(null);
  const counts = useRef(new Map<string, number>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [fl, setFl] = useState<Map<string, Tick>>(() => new Map());
  useEffect(() => {
    if (!rows) return;
    const same = prev.current?.scope === scope;
    const d = rowChanges(same ? prev.current!.snap : null, rows);
    prev.current = { scope, snap: rowSnaps(rows) };
    if (!same) {
      for (const id of timers.current.values()) clearTimeout(id);
      timers.current.clear();
      setFl((m) => (m.size ? new Map() : m));
      return;
    }
    if (!d.size) return;
    const add: [string, Tick][] = [];
    for (const [k, dir] of d) {
      const n = (counts.current.get(k) ?? 0) + 1;
      counts.current.set(k, n);
      add.push([k, { dir, n }]);
      clearTimeout(timers.current.get(k));
      timers.current.set(k, setTimeout(() => {
        timers.current.delete(k);
        setFl((m) => { const x = new Map(m); x.delete(k); return x; });
      }, ROW_MS));
    }
    setFl((m) => { const x = new Map(m); for (const [k, v] of add) x.set(k, v); return x; });
  }, [rows, scope]);
  useEffect(() => () => { for (const id of timers.current.values()) clearTimeout(id); }, []);
  return fl;
}

/** The clock for "Last trade 12s ago": re-read every `everyMs` while the tab is shown. */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, everyMs);
    const onVis = () => { if (!document.hidden) setNow(Date.now()); };
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, [everyMs]);
  return now;
}
