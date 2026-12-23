"use client";
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

/**
 * ONE polling client for every live panel in the app.
 *
 * Each page used to hand-roll `fetch` inside an effect on its own `setInterval`, so the
 * app ran a dozen independent timers, re-fetched whole payloads, and re-rendered its trees
 * even when the bytes came back byte-for-byte identical. Everything here is per-URL, and
 * every subscriber to the same URL shares one record, which:
 *
 *   - de-duplicates concurrent requests: one flight per URL, joined by every subscriber
 *     (Discover and Portfolio both read /api/tokens - that is now one request, not two);
 *   - skips the JSON.parse AND the re-render when the response body has not changed, so a
 *     quiet 8s tick costs one request and zero React work;
 *   - stops polling while the tab is hidden and catches up on return;
 *   - backs off exponentially on failure (x2 per failure, capped) while still serving the
 *     last good payload, so a flaky RPC degrades instead of hammering;
 *   - aborts the in-flight request when the last subscriber unmounts or its URL changes;
 *   - defers the first fetch by one macrotask, which collapses the mount-time double fetch
 *     (a page fetches with the default chain, then ChainProvider restores the saved chain
 *     one effect later - the first URL never leaves the browser);
 *   - can serve a short-lived sessionStorage copy on first paint, for list data where a
 *     90s-old market cap is better than a skeleton. That copy is rewritten at most once per
 *     15 s per URL (the newest body is flushed when the tab is hidden or left), and when the
 *     storage is full the expired, then the oldest, polled copies make room for it.
 */

export interface PollOptions {
  /** Base period in ms. With several subscribers on one URL, the shortest wins. */
  every: number;
  /** Keep polling while the tab is hidden (alert feeds only: owner 2026-12-13 "alerts even if I'm not in that tab"). */
  background?: boolean;
  /** Serve a sessionStorage copy on first paint. List data only - never prices to trade on. */
  persist?: boolean;
  /** How old a persisted copy may be and still be shown, ms. */
  persistTtl?: number;
  /** Set false to hold off entirely (unresolved params, panel not applicable yet). */
  enabled?: boolean;
  /** When the payload was computed (e.g. its `at`): an answer OLDER than the one shown (a stale
   *  cache copy from another server) is ignored instead of moving the page back in time. */
  stamp?: (data: any) => number;
}

export interface Polled<T> {
  data: T | null;
  error: string;
  /** No payload yet, and no error to show instead. */
  loading: boolean;
  /** What is shown came from the persisted copy and has not been revalidated yet. */
  stale: boolean;
  /** Last SUCCESSFUL fetch, ms epoch (0 = never). */
  updatedAt: number;
  /** Force an immediate refetch (after a trade, a claim, a manual refresh). Never rejects;
   *  resolves when the request settles, so a button can show a spinner for exactly that long. */
  refresh: () => Promise<void>;
}

type Sub = { every: number; notify: () => void; background?: boolean };

interface Rec {
  url: string;
  raw: string; // last response body, verbatim - the change detector
  data: unknown;
  at: number; // last success
  tried: number; // last attempt (success or not) - what the backoff schedules from
  err: string;
  fails: number;
  gone?: boolean; // the last failure was an answer all the same: there is nothing at this address
  stale: boolean;
  ctrl: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** cancels a hidden-tab (worker) timer, see `background` */
  bgCancel?: (() => void) | null;
  subs: Set<Sub>;
  persist: boolean;
  persistTtl: number;
  stored: number; // last write of the persisted copy, ms (0 = none yet)
  dirty: boolean; // a newer body than the persisted copy is waiting (the write throttle held it back)
  stamp?: (data: any) => number;
}

const recs = new Map<string, Rec>();
const MAX_RECS = 32;
const MAX_BACKOFF_MS = 60_000;
// (2026-12-08: 300,000 was under the STARKPad board's 377,728-char body, so `persist: true` never saved it)
const MAX_PERSIST_BYTES = 600_000;
/** A URL's persisted copy is rewritten at most this often. The first write is immediate; a newer body inside the gap
 *  waits for the next change past it, or for the tab to be hidden or left (flushPersisted). A 250 K-char answer polled
 *  every 5 s used to be rewritten every 5 s. */
const PERSIST_EVERY_MS = 15_000;
/** Storage full: copies older than this go first (the default persistTtl: no reader would show them any more). */
const PRUNE_AGE_MS = 90_000;
/** A body this long sweeps the other URLs' EXPIRED copies before it is written, without waiting for a quota error:
 *  the STARKPad board is ~378 K chars per URL and its URL changes (r=<n>) after each of the visitor's trades, so a
 *  dozen dead copies would otherwise fill the tab's storage and make every OTHER feature's writes fail first. */
const SWEEP_OVER_CHARS = 100_000;
const isBrowser = typeof window !== "undefined";

/* ------------------------------------------------------------------ record plumbing */

function evict() {
  if (recs.size <= MAX_RECS) return;
  const idle = [...recs.values()].filter((r) => r.subs.size === 0).sort((a, b) => a.at - b.at);
  for (const r of idle) {
    if (recs.size <= MAX_RECS) break;
    recs.delete(r.url);
  }
}

function hydrate(rec: Rec) {
  try {
    const s = sessionStorage.getItem(`poll:${rec.url}`);
    if (!s) return;
    const cut = s.indexOf("|");
    const at = Number(s.slice(0, cut));
    if (!Number.isFinite(at) || Date.now() - at > rec.persistTtl) return;
    const raw = s.slice(cut + 1);
    rec.data = JSON.parse(raw);
    rec.raw = raw;
    rec.at = at;
    rec.stale = true; // shown immediately, revalidated immediately
  } catch {
    /* private mode, quota, or a mangled entry - just start cold */
  }
}

function store(rec: Rec) {
  if (rec.raw.length > MAX_PERSIST_BYTES) {
    rec.dirty = false;
    return;
  }
  if (rec.stored && Date.now() - rec.stored < PERSIST_EVERY_MS) {
    rec.dirty = true;
    return;
  }
  write(rec);
}

function write(rec: Rec) {
  rec.stored = Date.now();
  rec.dirty = false;
  const key = `poll:${rec.url}`;
  const val = `${rec.at}|${rec.raw}`;
  if (val.length > SWEEP_OVER_CHARS) {
    try {
      prune(key, 0); // need 0 = the expired copies only; a live one is never dropped here
    } catch {
      /* storage blocked: the write below fails the same way and is dropped */
    }
  }
  try {
    sessionStorage.setItem(key, val);
  } catch {
    // Quota (or private mode). Make room among the OTHER polled copies and try once more; a second failure is
    // dropped - the cache is an optimisation, never a requirement.
    try {
      if (prune(key, key.length + val.length)) sessionStorage.setItem(key, val);
    } catch {
      /* still no room */
    }
  }
}

/** Removes other URLs' persisted copies, oldest first: every expired one (older than PRUNE_AGE_MS, or unreadable),
 *  then live ones only until `need` chars are freed. True when anything was removed. Only this module writes
 *  `poll:` keys; nothing else in the storage is touched. Called inside write()'s guard. */
function prune(keep: string, need: number): boolean {
  const found: { k: string; at: number; n: number }[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (!k || !k.startsWith("poll:") || k === keep) continue;
    const v = sessionStorage.getItem(k) ?? "";
    const at = Number(v.slice(0, v.indexOf("|")));
    found.push({ k, at: Number.isFinite(at) ? at : 0, n: k.length + v.length });
  }
  found.sort((a, b) => a.at - b.at);
  const now = Date.now();
  let freed = 0;
  let removed = false;
  for (const f of found) {
    if (now - f.at <= PRUNE_AGE_MS && freed >= need) break;
    sessionStorage.removeItem(f.k);
    freed += f.n;
    removed = true;
  }
  return removed;
}

/** Writes the copies the throttle held back: the tab is being hidden or left, so this is the last chance. */
function flushPersisted() {
  recs.forEach((r) => {
    if (r.dirty && r.persist) write(r);
  });
}

function getRec(url: string, persist: boolean, persistTtl: number): Rec {
  let rec = recs.get(url);
  if (!rec) {
    rec = { url, raw: "", data: null, at: 0, tried: 0, err: "", fails: 0, stale: false, ctrl: null, timer: null, subs: new Set(), persist, persistTtl, stored: 0, dirty: false };
    recs.set(url, rec);
    evict();
    if (persist) hydrate(rec);
  }
  if (persist) rec.persist = true;
  return rec;
}

// A timeout that still fires on time in a HIDDEN tab (owner 2026-12-13: "alerts sounded even if I'm not in that tab").
// Browsers throttle a hidden page's own timers (Chrome: once a minute after 5 hidden minutes); a dedicated worker's timers
// are not throttled that way, so one shared worker posts the tick and the page runs the callback. Falls back to a plain
// setTimeout where workers are unavailable. Only alert feeds use it (lib/client/poll.ts `background`, liveTrades).
type Pending = { fn: () => void };
let worker: Worker | null | undefined;
let seq = 0;
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    const src = "const t=new Map();onmessage=(e)=>{const d=e.data;if(d.c){clearTimeout(t.get(d.id));t.delete(d.id);return}t.set(d.id,setTimeout(()=>{t.delete(d.id);postMessage(d.id)},d.ms))}";
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    worker = new Worker(url);
    worker.onmessage = (e: MessageEvent<number>) => { const p = pending.get(e.data); pending.delete(e.data); p?.fn(); };
  } catch {
    worker = null;
  }
  return worker;
}

/** setTimeout that keeps its timing in a hidden tab. Returns a cancel function. */
export function bgTimeout(fn: () => void, ms: number): () => void {
  const w = typeof window !== "undefined" ? getWorker() : null;
  if (!w) { const t = setTimeout(fn, ms); return () => clearTimeout(t); }
  const id = ++seq;
  pending.set(id, { fn });
  w.postMessage({ id, ms: Math.max(0, ms) });
  return () => { if (pending.delete(id)) w.postMessage({ id, c: 1 }); };
}

/** Does any subscriber of this URL want it polled while the tab is hidden (an alert feed)? */
function wantsBackground(rec: Rec): boolean {
  for (const s of rec.subs) if (s.background) return true;
  return false;
}

function period(rec: Rec): number {
  let p = Infinity;
  rec.subs.forEach((s) => {
    if (s.every < p) p = s.every;
  });
  return Number.isFinite(p) ? Math.max(1000, p) : 8000;
}

function schedule(rec: Rec) {
  if (rec.timer) {
    clearTimeout(rec.timer);
    rec.timer = null;
  }
  if (rec.bgCancel) { rec.bgCancel(); rec.bgCancel = null; }
  if (!rec.subs.size) return;
  const hidden = typeof document !== "undefined" && document.hidden;
  if (hidden && !wantsBackground(rec)) return; // resumed by the visibility listener
  const backoff = rec.fails ? Math.min(2 ** rec.fails, 8) : 1;
  // (INK Launcher reads its lists twice a minute: one that failed is asked for again sooner than that, not later)
  const wait = INK && rec.fails && !rec.gone ? Math.min(2_500 * 2 ** Math.min(rec.fails, 5), MAX_BACKOFF_MS) : Math.min(period(rec) * backoff, MAX_BACKOFF_MS);
  if (hidden) {
    // an alert feed keeps polling in a hidden tab, on a worker timer the browser does not throttle
    rec.bgCancel = bgTimeout(() => { rec.bgCancel = null; void run(rec); }, Math.max(0, rec.tried + wait - Date.now()));
    return;
  }
  rec.timer = setTimeout(() => {
    rec.timer = null;
    void run(rec);
  }, Math.max(0, rec.tried + wait - Date.now()));
}

/** Fetch now if the data is older than the period (or was restored from cache); else wait. */
function kick(rec: Rec) {
  // A hidden tab does not POLL, but it must still load: a page opened in a background tab
  // (middle-click, restored session) has nothing to show, and "nothing" is not a saving.
  // Once there is something on the page, refreshing it can wait for the reader.
  if (typeof document !== "undefined" && document.hidden && rec.data != null && !wantsBackground(rec)) return;
  if (rec.stale || Date.now() - rec.at >= period(rec)) void run(rec);
  else schedule(rec);
}

/** Requests started by an inline head script (see components/EarlyFetch) while the app's JS was
 *  still downloading: `window.__pre[url]`, used once and only if under 20 s old. */
type Early = { ok: boolean; status: number; text: string };
function takePre(url: string): Promise<Early> | null {
  if (!isBrowser) return null;
  const pre = (window as unknown as { __pre?: Record<string, { at: number; p: Promise<Early> }> }).__pre;
  const hit = pre?.[url];
  if (!hit) return null;
  delete pre![url];
  return Date.now() - hit.at < 20_000 ? hit.p : null;
}

let INK = false; // INK Launcher's build (lib/inkpad/site.ts INKPAD_SITE)
try { INK = process.env.NEXT_PUBLIC_CHAINS === "ink-mainnet"; } catch { /* this file on its own, in its tests: no `process` */ }
/** INK Launcher: an answer that has not come after this long is given up like a refused one, and asked for again. Without an
 *  end to it that one figure stood still for good, for every later turn joins the read under way. */
const GIVE_UP_MS = INK ? 15_000 : 0;
/** Coming back to the tab, a read begun this long ago is not waited for: the phone has slept, its connection is gone. */
const SLEPT_MS = 5_000;

async function run(rec: Rec, force = false) {
  if (!rec.subs.size && !force) return;
  if (rec.ctrl) {
    if (!force) return; // join the flight already in progress
    rec.ctrl.abort(); // a forced refresh must not resolve with pre-trade data
  }
  const ctrl = new AbortController();
  rec.ctrl = ctrl;
  rec.tried = Date.now();
  let changed = false;
  let late = false;
  const limit = GIVE_UP_MS ? setTimeout(() => { late = true; ctrl.abort(); }, GIVE_UP_MS) : undefined;
  try {
    // A request the page's own head script started before any JS loaded (takePre), else a fetch.
    const early = force ? null : takePre(rec.url);
    const res = early ? await (GIVE_UP_MS ? Promise.race([early, new Promise<never>((_, no) => ctrl.signal.addEventListener("abort", () => no(new Error("aborted"))))]) : early) : await fetch(rec.url, { cache: "no-store", signal: ctrl.signal }).then(async (r) => ({ ok: r.ok, status: r.status, text: await r.text() }));
    const text = res.text;
    if (ctrl.signal.aborted) return;
    // Identical body: skip the parse entirely, keep the previous object identity, and
    // leave React alone. This is the common case on a quiet market.
    let body: any = rec.data;
    let unreadable = false;
    if (text !== rec.raw) {
      try {
        body = JSON.parse(text);
      } catch {
        // A truncated body or an HTML error page is a FAILURE, not an empty payload -
        // taking the success path here would wipe good data and hang on the skeleton.
        unreadable = true;
      }
    }
    const apiErr = body && typeof body.error === "string" && body.error ? (body.error as string) : "";
    if (!res.ok || apiErr || unreadable) {
      rec.fails++;
      rec.gone = res.status === 404;
      const msg = apiErr || (res.ok ? "unreadable response" : `HTTP ${res.status}`);
      if (rec.err !== msg) {
        rec.err = msg;
        changed = true;
      }
    } else {
      rec.fails = 0;
      rec.at = Date.now();
      if (rec.err) {
        rec.err = "";
        changed = true;
      }
      const older = !!rec.stamp && rec.data != null && !rec.stale && (rec.stamp(body) || 0) < (rec.stamp(rec.data) || 0);
      if (text !== rec.raw && !older) {
        rec.raw = text;
        rec.data = body;
        changed = true;
        if (rec.persist) store(rec);
      }
      if (rec.stale) {
        rec.stale = false;
        changed = true;
      }
    }
  } catch (e: any) {
    if (!late && (ctrl.signal.aborted || e?.name === "AbortError")) return;
    rec.fails++;
    rec.gone = false;
    const msg = late ? "no answer in time" : String(e?.message ?? e);
    if (rec.err !== msg) {
      rec.err = msg;
      changed = true;
    }
  } finally {
    clearTimeout(limit);
    // A newer flight (or an unsubscribe) already took ownership - it owns the schedule.
    if (rec.ctrl === ctrl) {
      rec.ctrl = null;
      if (changed) rec.subs.forEach((s) => s.notify());
      schedule(rec);
    }
  }
}

/** Load a URL into the shared store before anything subscribes (a hover on a link): the page
 *  that mounts next shows it at once instead of fetching again. */
export function prefetch(url: string, opts: { persist?: boolean; persistTtl?: number } = {}) {
  if (!isBrowser) return;
  const rec = getRec(url, !!opts.persist, opts.persistTtl ?? 90_000);
  if (rec.ctrl || (rec.data != null && !rec.stale && Date.now() - rec.at < 8000)) return;
  void run(rec, true);
}

let wired = false;
function wire() {
  if (wired || !isBrowser) return;
  wired = true;
  const resume = () => {
    if (document.hidden) {
      flushPersisted();
      // Drop pending timers rather than letting one fire into a hidden tab.
      recs.forEach((r) => {
        if (wantsBackground(r)) { schedule(r); return; } // alert feeds keep going (worker timer)
        if (r.timer) {
          clearTimeout(r.timer);
          r.timer = null;
        }
      });
      return;
    }
    recs.forEach((r) => {
      if (!r.subs.size) return;
      if (GIVE_UP_MS && r.ctrl && Date.now() - r.tried > SLEPT_MS) void run(r, true);
      else kick(r);
    });
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pagehide", flushPersisted);
}

/* ------------------------------------------------------------------------- the hook */

/* ------------------------------------------------------------------ server seed */

/** What the server already read for a URL: its response body verbatim and when it was read. A layout passes these
 *  down (<PollSeed>) so the server render AND the first client render paint the real numbers - the price is in the
 *  HTML instead of behind ~700 KB of JS and a client fetch (2026-11-11, throttled phone: price at 4.9-6.2 s). The
 *  seed is shown as `stale` (like a persisted copy) and revalidated by the first fetch right after hydration. */
export interface PollSeedEntry { body: string; at: number }
type Seeded = { data: unknown; body: string; at: number };
const SeedCtx = createContext<Record<string, Seeded> | null>(null);

export function PollSeed({ seed, children }: { seed: Record<string, PollSeedEntry>; children: ReactNode }) {
  const value = useMemo(() => {
    const out: Record<string, Seeded> = {};
    for (const [url, e] of Object.entries(seed)) {
      try { out[url] = { data: JSON.parse(e.body), body: e.body, at: e.at }; } catch { /* not JSON: no seed for it */ }
    }
    return out;
  }, [seed]);
  return createElement(SeedCtx.Provider, { value }, children);
}

/** The server's seed for one URL, if the page sent one (read-only; the same value on the server and the first client
 *  render). For a hook that must pick its first URL from seeded data (the chart's first timeframe). */
export function usePollSeed<T>(url: string | null): T | undefined {
  const seeds = useContext(SeedCtx);
  return url && seeds ? (seeds[url]?.data as T | undefined) : undefined;
}

type Snap<T> = Omit<Polled<T>, "refresh">;
const EMPTY: Snap<any> = { data: null, error: "", loading: true, stale: false, updatedAt: 0 };
const snapOf = <T,>(rec: Rec): Snap<T> => ({
  data: rec.data as T | null,
  error: rec.err,
  loading: rec.data == null && !rec.err,
  stale: rec.stale,
  updatedAt: rec.at,
});

/**
 * Subscribe to a polled JSON endpoint. `url` must already carry the chain (and the base
 * path); pass null to hold off. A changed `every` applies from the next scheduled read.
 */
export function usePoll<T>(url: string | null, opts: PollOptions): Polled<T> {
  const { every, persist = false, persistTtl = 90_000, enabled = true, stamp, background = false } = opts;
  const key = enabled && url ? url : "";
  // Starts from the server's seed when the layout sent one for this URL (the same value on the server and in the
  // first client render, so no hydration mismatch); otherwise empty: the server renders the skeleton, and seeding
  // from a client-side cache here would be a mismatch. The cached value lands one effect later.
  const seeds = useContext(SeedCtx);
  const seed = key && seeds ? seeds[key] : undefined;
  const seedRef = useRef(seed);
  seedRef.current = seed;
  const [snap, setSnap] = useState<Snap<T>>(() => (seed ? { data: seed.data as T, error: "", loading: false, stale: true, updatedAt: seed.at } : EMPTY));
  const everyRef = useRef(every);
  everyRef.current = every;
  const bgRef = useRef(background);
  bgRef.current = background;
  const subRef = useRef<Sub | null>(null);

  useEffect(() => {
    if (!key || !isBrowser) {
      setSnap(EMPTY);
      return;
    }
    wire();
    const rec = getRec(key, persist, persistTtl);
    // The server's read joins the shared record unless something newer is there already (a later fetch, a fresher
    // persisted copy): every subscriber starts from it and the first fetch below revalidates it.
    const sd = seedRef.current;
    if (sd && (!rec.raw || rec.at < sd.at)) { rec.data = sd.data; rec.raw = sd.body; rec.at = sd.at; rec.stale = true; }
    const sub: Sub = { every: everyRef.current, notify: () => setSnap(snapOf<T>(rec)), background: bgRef.current };
    subRef.current = sub;
    rec.subs.add(sub);
    setSnap(snapOf<T>(rec)); // whatever the shared/persisted cache already holds, instantly
    const first = setTimeout(() => kick(rec), 0);
    return () => {
      clearTimeout(first);
      rec.subs.delete(sub);
      if (!rec.subs.size) {
        if (rec.timer) {
          clearTimeout(rec.timer);
          rec.timer = null;
        }
        if (rec.bgCancel) { rec.bgCancel(); rec.bgCancel = null; }
        rec.ctrl?.abort();
        rec.ctrl = null;
      }
    };
  }, [key, persist, persistTtl]);

  // A new cadence (a page that polls faster while its data is still loading) without a resubscribe.
  useEffect(() => {
    if (subRef.current) subRef.current.every = every;
  }, [every]);
  // alerts switched on / off: the hidden-tab polling follows without a resubscribe
  useEffect(() => {
    if (!subRef.current || subRef.current.background === background) return;
    subRef.current.background = background;
    const rec = key ? recs.get(key) : undefined;
    if (rec && typeof document !== "undefined" && document.hidden) schedule(rec);
  }, [background, key]);

  // Keep an inline freshness selector current without tearing down the subscription,
  // aborting its request or restarting the timer whenever the parent renders.
  useEffect(() => {
    const rec = key && isBrowser ? recs.get(key) : undefined;
    if (rec && stamp) rec.stamp = stamp;
  }, [key, stamp]);

  const refresh = useCallback(() => {
    const rec = key ? recs.get(key) : undefined;
    return rec ? run(rec, true) : Promise.resolve();
  }, [key]);

  return { ...snap, refresh };
}

/** Force an immediate refetch of every mounted subscription whose URL contains `match`. */
export function refreshAll(match: string) {
  recs.forEach((rec) => {
    if (rec.subs.size && rec.url.includes(match)) void run(rec, true);
  });
}
