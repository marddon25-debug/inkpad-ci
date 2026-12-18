"use client";
// Starknet live prices in the browser (owner 2026-12-07: "prices needs to be updated in real time"): ONE EventSource per
// tab on /api/starknet/prices/stream for the union of the tokens every mounted component asked for. Landed prices only
// (the server publishes after accepted blocks). A hidden tab closes it; it reopens when the tab is shown. If the
// stream drops twice in a row, a 5 s poll of the same answer (?once=1) runs while the tab is visible, and the stream is
// tried again every 30 s. The same connection carries the big-buy toasts' `bigbuy` events (useSnBigBuys).
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { withBase } from "@/lib/basePath";
import type { BigBuyEvent, PriceTick, TradeEvent } from "@/lib/starknet/priceBus";
import { admitFlash, flashAttr, flashMs } from "@/lib/starknet/tradeFlash";
import { liveKey } from "@/lib/starknet/liveApply";

const URL_BASE = "/api/starknet/prices/stream";
const POLL_MS = 5_000;
const RETRY_STREAM_MS = 30_000;

type St = {
  ticks: Map<string, PriceTick>; v: number; subs: Set<() => void>;
  want: Map<string, number>; // token -> how many components want it
  es: EventSource | null; esKey: string; fails: number; poll: ReturnType<typeof setInterval> | null; retry: ReturnType<typeof setTimeout> | null;
  sync: ReturnType<typeof setTimeout> | null; vis: boolean;
  big: Set<(b: BigBuyEvent) => void>; // big-buy listeners (the stream asks for `bigbuy` events while any)
};
const S: St = { ticks: new Map(), v: 0, subs: new Set(), want: new Map(), es: null, esKey: "", fails: 0, poll: null, retry: null, sync: null, vis: false, big: new Set() };

// ── trade flashes: every landed trade of a shown token flashes its card (lib/starknet/tradeFlash.ts) ──
const F = { on: new Map<string, string>(), amt: new Map<string, number>(), n: new Map<string, number>(), hist: new Map<string, number[]>(), timers: new Map<string, ReturnType<typeof setTimeout>>(), v: 0, subs: new Set<() => void>() };
const bumpF = () => { F.v++; for (const f of F.subs) f(); };
/** listeners for the landed trades themselves (the live swaps strip, useSnTrades); same events as the flashes */
const T = new Set<(batch: TradeEvent[]) => void>();
function takeTrades(list: unknown): void {
  if (!Array.isArray(list) || !visible()) return; // a hidden tab queues nothing
  if (T.size) {
    const ok = (list as TradeEvent[]).filter((x) => x && typeof x.t === "string" && typeof x.h === "string" && (x.s === "buy" || x.s === "sell"));
    if (ok.length) for (const f of T) f(ok);
  }
  const now = Date.now();
  let n = 0;
  for (const x of list as TradeEvent[]) {
    if (!x || typeof x.t !== "string" || (x.s !== "buy" && x.s !== "sell")) continue;
    if (!admitFlash(F.hist, x.t, now)) continue; // at most 3 per second per card
    const c = (F.n.get(x.t) ?? 0) + 1;
    F.n.set(x.t, c);
    F.on.set(x.t, flashAttr(x.s, c));
    // the landed buy's size, shown on its card while it flashes (a sell, or an unknown size, shows none)
    if (x.s === "buy" && Number.isFinite(x.v) && x.v > 0) F.amt.set(x.t, x.v); else F.amt.delete(x.t);
    clearTimeout(F.timers.get(x.t));
    F.timers.set(x.t, setTimeout(() => { F.timers.delete(x.t); F.on.delete(x.t); F.amt.delete(x.t); bumpF(); }, flashMs(x.s)));
    n++;
  }
  if (n) bumpF();
}

function takeBig(list: unknown): void {
  for (const b of (Array.isArray(list) ? list : [list]) as BigBuyEvent[]) {
    if (!b || typeof b.txHash !== "string" || !(b.valueUsd > 0)) continue;
    for (const f of S.big) f(b);
  }
}

function take(list: unknown): void {
  if (!Array.isArray(list)) return;
  let n = 0;
  for (const x of list as PriceTick[]) {
    if (!x || typeof x.t !== "string" || !(x.p > 0)) continue;
    const prev = S.ticks.get(x.t);
    if (prev && prev.at > x.at) continue; // never older over newer
    S.ticks.set(x.t, x);
    n++;
  }
  if (n) { S.v++; for (const f of S.subs) f(); }
}

const tokensParam = () => [...S.want.keys()].sort().join(",");
/** the stream's query: the wanted tokens, plus bigbuys=1 while a toast listener is mounted */
const query = () => { const t = tokensParam(); return t || S.big.size ? `tokens=${t}${S.big.size ? "&bigbuys=1" : ""}` : ""; };
const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

function stopAll(): void {
  S.es?.close();
  S.es = null;
  S.esKey = "";
  if (S.poll) clearInterval(S.poll);
  S.poll = null;
  if (S.retry) clearTimeout(S.retry);
  S.retry = null;
}

async function pollOnce(): Promise<void> {
  const key = query();
  if (!visible() || !key) return;
  try {
    const r = await fetch(withBase(`${URL_BASE}?once=1&${key}`), { cache: "no-store" });
    if (r.ok) { const j = (await r.json()) as { prices?: unknown; bigbuys?: unknown }; take(j.prices); if (j.bigbuys) takeBig(j.bigbuys); }
  } catch { /* the next poll */ }
}

function startPoll(): void {
  if (S.poll) return;
  void pollOnce();
  S.poll = setInterval(() => void pollOnce(), POLL_MS);
  if (!S.retry) S.retry = setTimeout(() => { S.retry = null; S.fails = 0; if (S.poll) clearInterval(S.poll); S.poll = null; sync(); }, RETRY_STREAM_MS);
}

/** Open / re-open / close the one connection for the current tokens and visibility. */
function sync(): void {
  S.sync = null;
  const key = query();
  if (!key || !visible()) { stopAll(); return; }
  if (S.fails >= 2 || typeof EventSource === "undefined") { S.es?.close(); S.es = null; S.esKey = ""; startPoll(); return; }
  if (S.es && S.esKey === key) return;
  S.es?.close();
  const es = new EventSource(withBase(`${URL_BASE}?${key}`));
  S.es = es;
  S.esKey = key;
  es.addEventListener("ready", () => { S.fails = 0; });
  es.addEventListener("p", (e) => { try { take(JSON.parse((e as MessageEvent).data)); } catch { /* a bad frame */ } });
  es.addEventListener("t", (e) => { try { takeTrades(JSON.parse((e as MessageEvent).data)); } catch { /* a bad frame */ } });
  es.addEventListener("bigbuy", (e) => { try { takeBig(JSON.parse((e as MessageEvent).data)); } catch { /* a bad frame */ } });
  es.onerror = () => {
    if (S.es !== es) return;
    // (the browser retries by itself while CONNECTING; CLOSED = it gave up)
    S.fails++;
    if (es.readyState === EventSource.CLOSED || S.fails >= 2) { es.close(); S.es = null; S.esKey = ""; sync(); }
  };
}
const syncSoon = () => { if (!S.sync) S.sync = setTimeout(sync, 250); };

if (typeof document !== "undefined" && !S.vis) {
  S.vis = true;
  document.addEventListener("visibilitychange", () => { if (visible()) { S.fails = 0; sync(); } else { stopAll(); clearFlashes(); } });
}

function clearFlashes(): void {
  for (const t of F.timers.values()) clearTimeout(t);
  F.timers.clear();
  if (F.on.size) { F.on.clear(); F.amt.clear(); bumpF(); }
}

function subscribe(f: () => void) { S.subs.add(f); return () => { S.subs.delete(f); }; }
const version = () => S.v;

/** The newest landed price of each token (lookup by any felt form), live while the component is mounted. */
export function useSnLivePrices(tokens: readonly string[] | null | undefined): (token: string) => PriceTick | undefined {
  const key = useMemo(() => [...new Set((tokens ?? []).map(liveKey).filter((t) => /^0x[0-9a-f]{1,64}$/.test(t)))].sort().slice(0, 100).join(","), [tokens]);
  useEffect(() => {
    if (!key) return;
    const list = key.split(",");
    for (const t of list) S.want.set(t, (S.want.get(t) ?? 0) + 1);
    syncSoon();
    return () => {
      for (const t of list) { const n = (S.want.get(t) ?? 1) - 1; if (n > 0) S.want.set(t, n); else S.want.delete(t); }
      syncSoon();
    };
  }, [key]);
  const v = useSyncExternalStore(subscribe, version, () => 0);
  return useMemo(() => { void v; return (t: string) => S.ticks.get(liveKey(t)); }, [v]);
}

/** Landed big buys ($500+, $STARKPAD and STARKPad launches) while `on`: `fn` gets each one as it arrives (and the last
 *  minute's when the stream opens; the caller dedupes by transaction). Shares the tab's one price stream. */
export function useSnBigBuys(on: boolean, fn: (b: BigBuyEvent) => void): void {
  const ref = useRef(fn);
  useEffect(() => { ref.current = fn; }, [fn]);
  useEffect(() => {
    if (!on) return;
    const f = (b: BigBuyEvent) => ref.current(b);
    S.big.add(f);
    syncSoon();
    return () => { S.big.delete(f); syncSoon(); };
  }, [on]);
}

/** The card's trade flash right now: "buy-0" / "sell-1" (green / red, the parity restarts the animation), "" when idle.
 *  Only tokens some mounted component asked for (useSnLivePrices) get `trade` events. */
export function useSnTradeFlash(): (token: string) => string {
  const v = useSyncExternalStore((f) => { F.subs.add(f); return () => { F.subs.delete(f); }; }, () => F.v, () => 0);
  return useMemo(() => { void v; return (t: string) => F.on.get(liveKey(t)) ?? ""; }, [v]);
}

/** The USD size of the landed buy a card is flashing for right now; 0 = no buy flash (idle, a sell, size unknown). */
export function useSnBuyAmount(): (token: string) => number {
  const v = useSyncExternalStore((f) => { F.subs.add(f); return () => { F.subs.delete(f); }; }, () => F.v, () => 0);
  return useMemo(() => { void v; return (t: string) => F.amt.get(liveKey(t)) ?? 0; }, [v]);
}

/** Each batch of LANDED trades of the tokens some mounted component asked for (useSnLivePrices), as the tab's one
 *  stream delivers them. Nothing is replayed and nothing is sent ahead of its receipt: an armed order or a sent
 *  transaction never appears here. The caller dedupes by transaction. */
export function useSnTrades(on: boolean, fn: (batch: TradeEvent[]) => void): void {
  const ref = useRef(fn);
  useEffect(() => { ref.current = fn; }, [fn]);
  useEffect(() => {
    if (!on) return;
    const f = (b: TradeEvent[]) => ref.current(b);
    T.add(f);
    return () => { T.delete(f); };
  }, [on]);
}
