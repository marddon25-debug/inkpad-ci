"use client";
// THE TRADE LIST, LIVE (pump.fun-fast): the page's full tape (`base`, from its regular, slower poll)
// plus a short poll for ONLY the trades newer than the newest one seen, merged without duplicates.
//
//   - every `every` ms (3 s) while the tab is visible; nothing while it is hidden, one read the moment
//     it shows again;
//   - `since` = the newest trade's time minus a small overlap (block times are seconds; a trade in the
//     same second as the newest must not be missed), duplicates dropped by `key`;
//   - `kick(true)` right after the viewer's own trade confirmed: an immediate read that asks the
//     server for a sweep of the newest blocks (`fresh`), again 1.5 s and 4 s later (RPC head lag);
//   - on failure: x2 back-off up to 30 s (RPC / GeckoTerminal budgets), the trades already shown kept.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bgTimeout } from "./poll";

/** Fired (window event) after this page sends a trade: every live tape/chart reads the newest blocks now. */
export const TRADES_KICK = "unipad:trades-kick";
let kickAt = 0, kickTimer: ReturnType<typeof setTimeout> | null = null;
/** Coalesced: a bulk run finishing 20 legs at once kicks the tape once a second, not 20 times. */
export function kickTrades(): void {
  if (typeof window === "undefined") return;
  const fire = () => { kickAt = Date.now(); kickTimer = null; window.dispatchEvent(new Event(TRADES_KICK)); };
  const wait = 1_000 - (Date.now() - kickAt);
  if (wait <= 0) fire();
  else kickTimer ??= setTimeout(fire, wait);
}

/** A trade this page just MADE, shown on the chart and the tape the moment its transaction is mined - before the
 *  indexer has read it. Replaced by the indexed trade (same tx) as soon as that arrives; dropped after 30 s anyway. */
export type OptimisticTrade = { time: number; side: "buy" | "sell"; priceBase: number; baseAmount: number; tokenAmount: number; trader: string; txHash: string; venue: "pool"; fromChain?: number };
export const TRADES_OPTIMISTIC = "unipad:trades-optimistic";
/** Token keys compare without case or leading zeros (Starknet writes 0x04718… and 0x4718… for one address). */
const tokenKey = (t: string) => { const s = t.toLowerCase(); return /^0x[0-9a-f]+$/.test(s) ? "0x" + (s.slice(2).replace(/^0+/, "") || "0") : s; };
export function postOptimisticTrades(token: string, trades: OptimisticTrade[]): void {
  if (typeof window === "undefined" || !trades.length) return;
  window.dispatchEvent(new CustomEvent(TRADES_OPTIMISTIC, { detail: { token: tokenKey(token), trades } }));
}

/** Take back a trade shown optimistically whose transaction reverted. */
export const TRADES_OPTIMISTIC_DROP = "unipad:trades-optimistic-drop";
export function dropOptimisticTx(token: string, txHash: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(TRADES_OPTIMISTIC_DROP, { detail: { token: tokenKey(token), txHash: tokenKey(txHash) } }));
}

/** One live answer into the stored live rows. `authoritative`: the answer is the whole truth from `since` on (rows it
 *  no longer has are dropped, rows it has again replace the stored ones); else only rows with new keys are added.
 *  Bounded to the last 500 (the base tape carries the older ones). */
export function mergeLiveAnswer<T>(prev: readonly T[], got: readonly T[], since: number, key: (t: T) => string, time: (t: T) => number, authoritative: boolean): T[] {
  if (authoritative) {
    const gk = new Set(got.map(key));
    return [...prev.filter((t) => time(t) < since && !gk.has(key(t))), ...got].slice(-500);
  }
  const have = new Set(prev.map(key));
  const add = got.filter((t) => !have.has(key(t)));
  return add.length ? [...prev, ...add].slice(-500) : (prev as T[]);
}

export interface LiveTradesOptions<T> {
  /** The live URL for trades at or after `since` (unix s); `fresh` = after the viewer's own trade.
   *  null = no live feed (not applicable yet). Must be stable for a token (memoize it). */
  url: ((since: number, fresh: boolean) => string) | null;
  /** The page's full tape (any order). */
  base: readonly T[];
  /** Keep reading while the tab is hidden, every HIDDEN_MS on a worker timer (alert feeds: owner 2026-12-13). */
  background?: boolean;
  key: (t: T) => string;
  time: (t: T) => number;
  /** Trades out of the live answer (default `json.trades`). */
  pick?: (json: unknown) => T[] | null;
  every?: number;
  /** Show this page's own just-mined trades for `token` at once (pad-shaped tapes as they are; others via `optimisticMap`). */
  optimisticToken?: string;
  optimisticMap?: (t: OptimisticTrade) => T;
  /** Each live answer is the whole truth from its `since` on: a row it no longer has is dropped, a row it has again
   *  replaces the stored one (a multi-chain token's remote fill: pending, then in its replay's place, the replay never
   *  left beside it as the keeper's trade). For feeds that answer the full window (this app's trades route). */
  authoritative?: boolean;
}

const OVERLAP = 5;
/** The live poll's wait after `quiet` reads in a row brought no newer trade: `every` while the tape moves, stretched
 *  (x2 after 20 quiet reads, x3 after 40) but never past 4.5 s (or `every`, if longer). Any new trade, a kick or the
 *  tab coming back resets it. Measured 2026-12-07: an idle STARKPad terminal tab sent 40 live reads a minute. */
/** A hidden tab's alert feed reads this often (the visible page keeps its fast cadence). */
export const HIDDEN_MS = 5_000;

export function liveWait(every: number, quiet: number): number {
  const k = quiet >= 40 ? 3 : quiet >= 20 ? 2 : 1;
  return Math.max(every, Math.min(every * k, 4_500));
}
/** One live read may take this long before it is dropped and the next poll goes ahead. */
const READ_TIMEOUT_MS = 8_000;

export function useLiveTrades<T>({ url, base, key, time, pick, every = 3000, optimisticToken, optimisticMap, authoritative = false, background = false }: LiveTradesOptions<T>): { trades: T[]; kick: (fresh?: boolean) => void; liveAt: number; pending: boolean; stale: boolean } {
  const [extra, setExtra] = useState<{ url: unknown; list: T[] }>({ url: null, list: [] });
  const bgRef = useRef(background);
  bgRef.current = background;
  const [opt, setOpt] = useState<{ at: number; list: OptimisticTrade[] }[]>([]);
  useEffect(() => {
    if (!optimisticToken) return;
    const want = tokenKey(optimisticToken);
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ token: string; trades: OptimisticTrade[] }>).detail;
      if (d?.token === want && d.trades?.length) setOpt((o) => [...o.filter((x) => Date.now() - x.at < 30_000), { at: Date.now(), list: d.trades }]);
    };
    const off = (e: Event) => {
      const d = (e as CustomEvent<{ token: string; txHash: string }>).detail;
      if (d?.token === want) setOpt((o) => o.map((x) => ({ ...x, list: x.list.filter((t) => tokenKey(t.txHash) !== d.txHash) })).filter((x) => x.list.length));
    };
    window.addEventListener(TRADES_OPTIMISTIC, on);
    window.addEventListener(TRADES_OPTIMISTIC_DROP, off);
    return () => { window.removeEventListener(TRADES_OPTIMISTIC, on); window.removeEventListener(TRADES_OPTIMISTIC_DROP, off); };
  }, [optimisticToken]);
  // the 30 s limit on this page's own rows is checked when the list recomputes: on a quiet tape nothing else changes,
  // so an own row the indexer never confirmed stayed on the chart for good (2026-11-08). Tick while any is held.
  const [optTick, setOptTick] = useState(0);
  useEffect(() => {
    if (!opt.length) return;
    const iv = setInterval(() => { setOptTick((n) => n + 1); setOpt((o) => { const keep = o.filter((x) => Date.now() - x.at < 30_000); return keep.length === o.length ? o : keep; }); }, 5_000);
    return () => clearInterval(iv);
  }, [opt.length]);
  const [liveAt, setLiveAt] = useState(0);
  const [pending, setPending] = useState(false);
  // the feed said its own source is behind (ElysPad's indexer: `stale`), so the page can say "updating…"
  const [stale, setStale] = useState(false);
  const live = extra.url === url ? extra.list : [];
  const trades = useMemo(() => {
    const seen = new Set<string>();
    const out: T[] = [];
    // this page's own just-mined trades, until the indexer has the same transaction (then the indexed rows win)
    const realTx = new Set<string>();
    for (const t of [...live, ...base]) { const h = (t as { txHash?: string; tx?: string }).txHash ?? (t as { tx?: string }).tx; if (h) realTx.add(tokenKey(h)); }
    const own = opt.filter((x) => Date.now() - x.at < 30_000).flatMap((x) => x.list).filter((t) => !realTx.has(tokenKey(t.txHash)));
    const mine = (optimisticMap ? own.map(optimisticMap) : own) as unknown as T[];
    // live first: a trade both report keeps its newest read (the chain's, over an indexer's)
    for (const t of [...live, ...base, ...mine]) {
      const k = key(t);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    for (let i = 1; i < out.length; i++) {
      if (time(out[i]) < time(out[i - 1])) return out.sort((a, b) => time(a) - time(b));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, base, opt, optTick]);
  const newestRef = useRef(0);
  newestRef.current = trades.length ? time(trades[trades.length - 1]) : 0;
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const keyRef = useRef(key);
  keyRef.current = key;
  const timeRef = useRef(time);
  timeRef.current = time;
  const kickRef = useRef<(fresh: boolean) => void>(() => {});

  useEffect(() => {
    if (!url) return;
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let bgStop: (() => void) | null = null;
    let ctrl: AbortController | null = null;
    let fails = 0;
    let quiet = 0;
    let busy = false;
    const read = async (fresh: boolean) => {
      if (dead || busy) return;
      busy = true;
      ctrl = new AbortController();
      try {
        const since = Math.max(0, newestRef.current - OVERLAP);
        // never wait on one request for long (2026-11-09: a hung request kept `busy` set, every later poll was skipped
        // and the Elysium tape froze until the browser gave up, minutes later)
        const tmo = setTimeout(() => ctrl?.abort(), READ_TIMEOUT_MS);
        const r = await fetch(url(since, fresh), { cache: "no-store", signal: ctrl.signal }).finally(() => clearTimeout(tmo));
        if (!r.ok) throw new Error(String(r.status));
        const j: unknown = await r.json();
        if (dead) return;
        const notReady = !!(j as { pending?: boolean } | null)?.pending;
        setPending(notReady);
        setStale(!!(j as { stale?: boolean } | null)?.stale);
        const got = (pickRef.current ? pickRef.current(j) : ((j as { trades?: T[] } | null)?.trades ?? null)) ?? [];
        fails = 0;
        // a newer trade than the tape's newest: the tape moves, poll at full speed again
        const before = newestRef.current;
        quiet = got.some((t) => timeRef.current(t) > before) ? 0 : quiet + 1;
        setLiveAt(Date.now());
        if ((authoritative && !notReady) || got.length) {
          setExtra((x) => {
            const prev = x.url === url ? x.list : [];
            const list = mergeLiveAnswer(prev, got, since, keyRef.current, timeRef.current, authoritative && !notReady);
            return list === prev && x.url === url ? x : { url, list };
          });
        }
      } catch (e) {
        // a timed-out read counts as a failure (backoff), an unmount's abort does not
        if ((e as { name?: string })?.name !== "AbortError" || !dead) fails++;
      } finally {
        busy = false;
      }
    };
    const loop = () => {
      if (dead) return;
      const wait = fails ? Math.min(30_000, every * 2 ** fails) : liveWait(every, quiet);
      if (document.hidden && bgRef.current) {
        // an alert feed in a hidden tab: a slower read on a worker timer (not throttled by the browser)
        bgStop = bgTimeout(async () => { bgStop = null; if (dead) return; await read(false); loop(); }, Math.max(wait, HIDDEN_MS));
        return;
      }
      timer = setTimeout(async () => {
        if (!document.hidden) await read(false);
        loop();
      }, wait);
    };
    const onVis = () => { if (!document.hidden) { quiet = 0; void read(false); } };
    document.addEventListener("visibilitychange", onVis);
    // Any trade sent from this page (bundle legs, desk, auto orders) announces itself: read the newest
    // blocks at once, so the user's own buys land on the chart and the tape without waiting for the poll.
    const onKick = () => kickRef.current(true);
    window.addEventListener(TRADES_KICK, onKick);
    kickRef.current = (fresh) => {
      quiet = 0;
      void read(fresh);
      if (fresh) {
        setTimeout(() => void read(true), 1500);
        setTimeout(() => void read(true), 4000);
      }
    };
    void read(false);
    loop();
    return () => {
      dead = true;
      if (timer) clearTimeout(timer);
      bgStop?.();
      ctrl?.abort();
      document.removeEventListener("visibilitychange", onVis); window.removeEventListener(TRADES_KICK, onKick);
      kickRef.current = () => {};
    };
  }, [url, every]);

  const kick = useCallback((fresh = false) => kickRef.current(fresh), []);
  return { trades, kick, liveAt, pending, stale };
}
