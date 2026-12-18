"use client";
/**
 * Order lines shared between an order form and the chart on the same page, keyed by token: the form publishes its
 * draft triggers (limit / stop / TP / SL) and the wallet's open orders as horizontal lines; the chart draws them, and
 * dragging one calls back into the form that published it (which moves the input, or re-prices the open order).
 * Prices are USD per token; the chart scales them to whatever unit it shows. A `cancel` line (an open order) also shows
 * a small × on the chart, and dragging it off the chart cancels it: both call the publisher's onCancel.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";

import type { LineGuard, LinePos } from "@/lib/chartLineRules";

/** `guard`: where the line must sit against the current price (sl below / tp above), checked before a move is offered
 *  for saving. `confirm`: a dropped or typed price is only OFFERED (a Save / Cancel chip on the chart); the owner's
 *  onMove runs on Save, never on the drag alone. `pos`: the position it closes, for the estimated profit or loss. */
export interface ChartLine { id: string; price: number; color: string; title: string; drag?: boolean; cancel?: boolean; guard?: LineGuard; confirm?: boolean; pos?: LinePos }
/** A button drawn on the chart that adds a line ("+ SL", "+ TP"). */
export interface ChartLineTool { key: string; label: string; title?: string; color: string }
/** onMove may answer false (or reject) when the move was not saved: the chart then puts the line back. */
type Src = { lines: ChartLine[]; onMove?: (id: string, priceUsd: number) => void | boolean | Promise<void | boolean>; onCancel?: (id: string) => void; tools?: ChartLineTool[]; onAdd?: (key: string) => void };

const store = new Map<string, Map<string, Src>>();
const subs = new Set<() => void>();
let version = 0;
const ping = () => { version++; subs.forEach((f) => f()); };
const norm = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return t.toLowerCase(); } };

export function publishChartLines(token: string, source: string, lines: ChartLine[], onMove?: Src["onMove"], onCancel?: Src["onCancel"], tools?: ChartLineTool[], onAdd?: Src["onAdd"]): void {
  const k = norm(token);
  let m = store.get(k);
  if (!m) store.set(k, (m = new Map()));
  if (!lines.length && !tools?.length) { if (m.delete(source)) ping(); return; }
  m.set(source, { lines, onMove, onCancel, tools, onAdd });
  ping();
}

/** A form's lines for as long as it is mounted (removed on unmount). */
export function useChartLinesPublisher(token: string, source: string, lines: ChartLine[], onMove?: Src["onMove"], onCancel?: Src["onCancel"], tools?: ChartLineTool[], onAdd?: Src["onAdd"]): void {
  const key = JSON.stringify([lines, tools ?? []]);
  useEffect(() => { publishChartLines(token, source, lines, onMove, onCancel, tools, onAdd); }, [token, source, key, onMove, onCancel, onAdd]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => publishChartLines(token, source, []), [token, source]);
}

/** Everything published for `token`, and `move(id, price)` routed to the line's owner. */
export function useChartLines(token: string | null | undefined): { lines: ChartLine[]; move: (id: string, priceUsd: number) => void | boolean | Promise<void | boolean>; cancel: (id: string) => void; tools: ChartLineTool[]; add: (key: string) => void } {
  const v = useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => version, () => 0);
  return useMemo(() => {
    const m = token ? store.get(norm(token)) : undefined;
    const lines = m ? [...m.values()].flatMap((s) => s.lines) : [];
    const owner = (id: string) => [...(m?.values() ?? [])].find((s) => s.lines.some((l) => l.id === id));
    const move = (id: string, p: number) => owner(id)?.onMove?.(id, p);
    const cancel = (id: string) => owner(id)?.onCancel?.(id);
    const tools = m ? [...m.values()].flatMap((s) => s.tools ?? []) : [];
    const add = (key: string) => [...(m?.values() ?? [])].find((s) => s.tools?.some((t) => t.key === key))?.onAdd?.(key);
    return { lines, move, cancel, tools, add };
  }, [token, v]); // eslint-disable-line react-hooks/exhaustive-deps
}
