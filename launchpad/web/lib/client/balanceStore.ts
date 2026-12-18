// The ONE live-balance store every bridge, swap and portfolio panel shares. Framework-free (no
// React, no imports) so node --test can drive it with fake timers; lib/client/liveBalance.ts is
// the React + wallet-event layer on top.
//
//   - one entry per read (chain + owner [+ token]); every subscriber to it shares ONE flight;
//   - a subscriber can ask for extra tokens (`want`): the entry reads the union, and a token the
//     last read did not cover triggers a read at once;
//   - polls at the shortest subscriber period while the tab is visible, nothing while hidden;
//     wake() (visible again, window focus, a wallet event) reads at once, throttled;
//   - refresh() during a flight never returns the pre-transaction answer: it queues a follow-up
//     read and resolves after it;
//   - a failed read keeps the last value, marks it stale and retries with exponential backoff.
//     The value is never replaced by 0 or null because a read failed;
//   - an entry can start from its last-known value (`seed`): shown at once, marked `cached`, and read at once;
//   - a transaction sent with its receipt promise leaves the entry `settling` until a read STARTED after the receipt
//     holds it (`settles`), re-read every SETTLE_RETRY_MS meanwhile.

export interface BalanceSnap<T> {
  /** Last good value (null = never read for this key). */
  value: T | null;
  /** When `value` was read, ms epoch (0 = never). */
  at: number;
  /** A read is in flight (the value shown is the previous one). */
  refreshing: boolean;
  /** The last read failed: `value` is the last good one, not the current one. */
  stale: boolean;
  error: string;
  /** `value` is the last-known copy for this key (SubOpts.seed) and no read has confirmed it yet: show it, never
   *  size a trade from it. */
  cached?: boolean;
  /** A transaction we sent may have changed it, and no read made after its receipt holds it yet. */
  settling?: boolean;
}

export interface StoreEnv {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  hidden: () => boolean;
}

export interface SubOpts<T> {
  /** Reads the value. `want` is the sorted union of every subscriber's `want`. `ctx.forced`: someone is waiting on
   *  this read (the entry's first one, refresh(), after a transaction, a newly needed token), not a routine poll. */
  read: (want: string[], ctx?: { forced: boolean }) => Promise<T>;
  /** Poll period while visible, ms. The shortest among subscribers wins. */
  every: number;
  /** Extra items this subscriber needs in the read (Starknet token addresses). */
  want?: string[];
  /** Labels refresh()/afterTx() can match on: "evm", "starknet", "solana", an owner address… */
  tags?: string[];
  /** Same value? Then the previous object is kept (no re-render). Default: JSON equality. */
  equal?: (a: T, b: T) => boolean;
  /** The last-known value for this key (memory, sessionStorage): painted at once, marked `cached`, while the first
   *  read is out. It must belong to this key (same wallet): the store shows whatever this returns. */
  seed?: () => { value: T; at: number } | null;
  /** Called with every value a read returned, so `seed` has it next time. */
  saved?: (value: T, at: number) => void;
  /** After afterTx(match, confirmed): does this answer, from a read started after the receipt, already hold the
   *  transaction? Default: yes. `before`: the value when it was sent (null = none confirmed then); `since`: ms from
   *  the receipt to this read's start; `receipt`: what `confirmed` resolved to. */
  settles?: (value: T, ctx: { before: T | null; since: number; receipt: unknown }) => boolean;
}

const EMPTY: BalanceSnap<never> = Object.freeze({ value: null, at: 0, refreshing: false, stale: false, error: "" });
const MAX_BACKOFF_MS = 60_000;
/** An event-triggered read (focus, visible, wallet event) within this long of the last one is skipped. */
export const WAKE_GAP_MS = 1_500;
/** After a transaction: read now, when it confirms, then again after these delays (nodes and
 *  indexers lag the receipt by a block or two). */
export const AFTER_TX_FOLLOWUPS_MS = [3_000, 10_000];
/** While an entry is settling after a receipt it is re-read this often (never slower than its own period). */
export const SETTLE_RETRY_MS = 700;
/** `settling` ends this long after the receipt whatever the reads said (or failed to say)... */
export const SETTLE_MAX_MS = 15_000;
/** ...and this long after the send when the receipt promise never settled. */
export const SETTLE_PENDING_MAX_MS = 200_000;
const MAX_IDLE_ENTRIES = 48;

interface Sub { every: number; want: string[]; notify: () => void }
interface Entry {
  key: string;
  read: (want: string[], ctx?: { forced: boolean }) => Promise<unknown>;
  saved?: (value: unknown, at: number) => void;
  settles?: (value: unknown, ctx: { before: unknown; since: number; receipt: unknown }) => boolean;
  /** the next read is one someone is waiting on (ctx.forced) */
  force: boolean;
  /** 0 = not settling; Infinity = a receipt is still awaited; else the time the last receipt came in */
  settleAfter: number;
  /** the value when the (first unsettled) transaction was sent, its receipt, and this settle's number */
  before: unknown;
  receipt: unknown;
  settleSeq: number;
  equal: (a: unknown, b: unknown) => boolean;
  tags: Set<string>;
  subs: Set<Sub>;
  snap: BalanceSnap<unknown>;
  flight: Promise<void> | null;
  again: boolean;
  fails: number;
  tried: number;
  timer: unknown;
  readWant: string;
  idleSince: number;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const jsonEqual = (a: unknown, b: unknown) => a === b || json(a) === json(b);

const browserEnv = (): StoreEnv => ({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  hidden: () => typeof document !== "undefined" && document.hidden,
});

export function createBalanceStore(envIn: Partial<StoreEnv> = {}) {
  const env: StoreEnv = { ...browserEnv(), ...envIn };
  const entries = new Map<string, Entry>();

  const wantOf = (e: Entry) => [...new Set([...e.subs].flatMap((s) => s.want))].sort();
  const periodOf = (e: Entry) => {
    let p = Infinity;
    e.subs.forEach((s) => { if (s.every < p) p = s.every; });
    return Number.isFinite(p) ? Math.max(1_000, p) : 10_000;
  };
  const set = (e: Entry, patch: Partial<BalanceSnap<unknown>>) => {
    const next = { ...e.snap, ...patch };
    if (next.value === e.snap.value && next.at === e.snap.at && next.refreshing === e.snap.refreshing && next.stale === e.snap.stale && next.error === e.snap.error && !!next.cached === !!e.snap.cached && !!next.settling === !!e.snap.settling) return;
    e.snap = next;
    e.subs.forEach((s) => s.notify());
  };

  function schedule(e: Entry) {
    if (e.timer != null) { env.clearTimeout(e.timer); e.timer = null; }
    if (!e.subs.size || env.hidden()) return; // wake() resumes it
    const p = periodOf(e);
    // the receipt is in and no read holds the transaction yet: again soon, as a read someone is waiting on
    const settling = e.settleAfter > 0 && Number.isFinite(e.settleAfter);
    const wait = e.fails ? Math.min(p * 2 ** e.fails, MAX_BACKOFF_MS) : settling ? Math.min(p, SETTLE_RETRY_MS) : p;
    e.timer = env.setTimeout(() => { e.timer = null; void run(e, settling && !e.fails); }, Math.max(0, e.tried + wait - env.now()));
  }

  function endSettle(e: Entry) {
    e.settleAfter = 0;
    e.before = null;
    e.receipt = undefined;
    e.settleSeq++;
    set(e, { settling: false });
  }

  async function once(e: Entry) {
    const started = (e.tried = env.now());
    const want = wantOf(e);
    const forced = e.force;
    e.force = false;
    set(e, { refreshing: true });
    try {
      const v = await e.read(want, { forced });
      e.fails = 0;
      e.readWant = want.join(",");
      const keep = e.snap.value !== null && e.equal(e.snap.value, v);
      set(e, { value: keep ? e.snap.value : v, at: env.now(), stale: false, error: "", cached: false });
      // Only a read started after the receipt can settle a transaction (one already on its way may predate it), and
      // only if the entry's own rule says this answer holds it.
      if (e.settleAfter > 0 && started >= e.settleAfter) {
        let ok = !e.settles;
        try { if (e.settles) ok = e.settles(v, { before: e.before, since: started - e.settleAfter, receipt: e.receipt }); } catch { /* not yet: SETTLE_MAX_MS ends it */ }
        if (ok) endSettle(e);
      }
      try { e.saved?.(v, env.now()); } catch { /* remembering it is optional */ }
    } catch (err) {
      e.fails++;
      // Keep the last good value; only say it is no longer current.
      set(e, { stale: e.snap.value !== null, error: String((err as Error)?.message ?? err).slice(0, 200) || "read failed" });
    }
  }

  /** One flight per entry. A forced call during a flight queues ONE follow-up read and resolves
   *  after it, so a refresh asked for after a transaction never settles on the earlier answer. */
  function run(e: Entry, force = false): Promise<void> {
    if (force) e.force = true;
    if (e.flight) {
      if (force) e.again = true;
      return e.flight;
    }
    if (e.timer != null) { env.clearTimeout(e.timer); e.timer = null; }
    e.flight = (async () => {
      do {
        e.again = false;
        await once(e);
      } while (e.again && e.subs.size);
    })().finally(() => {
      e.flight = null;
      set(e, { refreshing: false });
      schedule(e);
    });
    return e.flight;
  }

  function evict() {
    const idle = [...entries.values()].filter((e) => !e.subs.size).sort((a, b) => a.idleSince - b.idleSince);
    while (idle.length > MAX_IDLE_ENTRIES) entries.delete(idle.shift()!.key);
  }

  function subscribe<T>(key: string, opts: SubOpts<T>, notify: () => void): () => void {
    let e = entries.get(key);
    if (!e) {
      // The last-known value, if the caller keeps one: on screen at once (cached); the first read counts as forced.
      let sd: { value: T; at: number } | null = null;
      try { sd = opts.seed?.() ?? null; } catch { /* no copy */ }
      const snap: BalanceSnap<unknown> = sd && sd.value !== null && sd.value !== undefined ? { value: sd.value, at: sd.at, refreshing: false, stale: false, error: "", cached: true } : EMPTY;
      e = { key, read: opts.read as Entry["read"], equal: (opts.equal ?? jsonEqual) as Entry["equal"], tags: new Set(), subs: new Set(), snap, flight: null, again: false, fails: 0, tried: 0, timer: null, readWant: "", idleSince: 0, force: true, settleAfter: 0, before: null, receipt: undefined, settleSeq: 0 };
      entries.set(key, e);
    }
    e.read = opts.read as Entry["read"]; // the newest closure (same key = same read)
    if (opts.saved) e.saved = opts.saved as Entry["saved"];
    if (opts.settles) e.settles = opts.settles as Entry["settles"];
    (opts.tags ?? []).forEach((t) => e!.tags.add(t.toLowerCase()));
    const sub: Sub = { every: opts.every, want: [...new Set(opts.want ?? [])], notify };
    e.subs.add(sub);
    const covered = sub.want.every((w) => e!.readWant.split(",").includes(w));
    if (e.snap.value === null || e.snap.cached || !covered) void run(e, !covered);
    else if (env.now() - e.snap.at >= periodOf(e) && !env.hidden()) void run(e);
    else if (!e.flight) schedule(e);
    const entry = e;
    return () => {
      entry.subs.delete(sub);
      if (!entry.subs.size) {
        if (entry.timer != null) { env.clearTimeout(entry.timer); entry.timer = null; }
        entry.idleSince = env.now();
        evict();
      }
    };
  }

  const matches = (e: Entry, m?: string) => !m || e.key.toLowerCase().includes(m.toLowerCase()) || e.tags.has(m.toLowerCase());

  /** Read every subscribed entry matching `match` (key substring or tag) now. */
  function refresh(match?: string | string[]): Promise<void> {
    const ms = Array.isArray(match) ? match.filter(Boolean) : [match];
    const hit = [...entries.values()].filter((e) => e.subs.size && ms.some((m) => matches(e, m)));
    return Promise.all(hit.map((e) => run(e, true))).then(() => {});
  }

  /** After a transaction we sent: read now, again once `confirmed` settles (either way), then
   *  the follow-ups. With `confirmed` the matching entries are `settling` from now until a read started after the
   *  receipt holds the transaction (SubOpts.settles), at most SETTLE_MAX_MS after the receipt. */
  function afterTx(match: string | string[], confirmed?: Promise<unknown>): void {
    const who = Array.isArray(match) ? match.filter(Boolean) : [match];
    const sent: { e: Entry; seq: number }[] = [];
    if (confirmed) entries.forEach((e) => {
      if (!e.subs.size || !who.some((m) => matches(e, m))) return;
      if (!(e.settleAfter > 0)) e.before = e.snap.cached ? null : e.snap.value; // (a second send before the first settled keeps the first's)
      e.settleAfter = Infinity;
      const seq = ++e.settleSeq;
      sent.push({ e, seq });
      set(e, { settling: true });
      env.setTimeout(() => { if (e.settleSeq === seq) endSettle(e); }, SETTLE_PENDING_MAX_MS);
    });
    void refresh(match);
    const later = (receipt?: unknown) => {
      sent.forEach(({ e, seq }) => {
        // ended already, or a later send is still awaited: its receipt ends the wait (one account's transactions land in order)
        if (e.settleSeq !== seq) return;
        e.settleAfter = env.now();
        e.receipt = receipt;
        env.setTimeout(() => { if (e.settleSeq === seq) endSettle(e); }, SETTLE_MAX_MS);
      });
      void refresh(match);
      AFTER_TX_FOLLOWUPS_MS.forEach((ms) => env.setTimeout(() => void refresh(match), ms));
    };
    if (confirmed) confirmed.then(later, () => later());
    else AFTER_TX_FOLLOWUPS_MS.forEach((ms) => env.setTimeout(() => void refresh(match), ms));
  }

  /** The tab became visible, the window got focus, or a wallet changed something. Hidden: stop. */
  function wake(): void {
    if (env.hidden()) {
      entries.forEach((e) => { if (e.timer != null) { env.clearTimeout(e.timer); e.timer = null; } });
      return;
    }
    entries.forEach((e) => {
      if (!e.subs.size || e.flight) return;
      if (env.now() - e.tried >= WAKE_GAP_MS) void run(e);
      else schedule(e);
    });
  }

  function get<T>(key: string): BalanceSnap<T> {
    return (entries.get(key)?.snap ?? EMPTY) as BalanceSnap<T>;
  }

  return { subscribe, refresh, afterTx, wake, get, entries };
}

export type BalanceStore = ReturnType<typeof createBalanceStore>;
export const EMPTY_SNAP = EMPTY;
