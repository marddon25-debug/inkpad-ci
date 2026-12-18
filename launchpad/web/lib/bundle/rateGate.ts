// PER-USER REQUEST BUDGET for bundle RPC traffic (owner 2026-10-30: "make sure it has the capacity to deal with lots of
// bundlers from users"). The site's Arc proxy (/api/arc/rpc) allows 600 JSON-RPC items per IP per sliding minute and
// batches of at most 100. A 300-wallet bundle (nonces, balances, receipts) can ask for more than that in a burst; past
// the limit every read 429s and spills onto Arc's public endpoints, which throttle browsers - so one big bundle used to
// starve itself and everything else on the page.
//
// The gate mirrors the server's own window: in any `windowMs`, at most `perWindow` items leave this user (all tabs:
// a tab tells the others what it spent through `debit`). A request that would overshoot WAITS, first come first
// served, instead of being sent to fail. A 429 anyway (another page on the same IP, a second device) pauses the
// whole queue with jittered exponential backoff (`penalize`), shared the same way; a success resets the streak.
//
// PURE: clock and sleep are injectable, so scripts/bundle-rate-gate.test.mjs drives it on a fake clock and
// scripts/bundle-load.mjs measures it against a local copy of the proxy's limiter.

export interface RateGateOptions {
  /** Items allowed per window (the proxy's 600, minus room for the page's own reads). */
  perWindow: number;
  windowMs?: number;
  /** Most requests in flight at once (0 = unbounded). */
  concurrency?: number;
  /** Largest single request (the proxy's batch cap). */
  maxCost?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Extra time a spend is held past the window: the server stamps a request when it ARRIVES, later than the client
   *  admitted it, so without this a request sent the instant an old one "expired" here could still be refused. */
  marginMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface RateGateStats { spent: number; waitedMs: number; waits: number; penalties: number; overflows: number; inFlight: number; queued: number }

/** Thrown by `run` when the budget wouldn't free up within `maxWaitMs`: nothing was sent and nothing was spent. */
export class GateOverflow extends Error {
  readonly waitMs: number;
  constructor(waitMs: number) { super(`rate budget busy for ${Math.round(waitMs)} ms`); this.waitMs = waitMs; }
}

export interface RateGate {
  /** Wait for `cost` items of budget (and a concurrency slot), run `f`, release the slot. */
  run<T>(cost: number, f: () => Promise<T>, opts?: { maxWaitMs?: number }): Promise<T>;
  /** Items still spendable right now. */
  available(): number;
  /** Record items spent elsewhere (another tab of this user). */
  debit(cost: number, at?: number): void;
  /** A refusal for capacity: pause everyone for the next backoff step (or `ms`). Returns the pause end. */
  penalize(ms?: number): number;
  /** Pause until `until` (a penalty announced by another tab). */
  pauseUntil(until: number): void;
  /** A request went through: the backoff streak starts over. */
  ok(): void;
  stats(): RateGateStats;
}

export function createRateGate(o: RateGateOptions): RateGate {
  const windowMs = o.windowMs ?? 60_000;
  const perWindow = Math.max(1, o.perWindow | 0);
  const maxCost = Math.max(1, Math.min(o.maxCost ?? 100, perWindow));
  const concurrency = o.concurrency ?? 0;
  const base = o.baseBackoffMs ?? 500;
  const cap = o.maxBackoffMs ?? 20_000;
  const now = o.now ?? (() => Date.now());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = o.random ?? Math.random;
  const hold = windowMs + Math.max(0, o.marginMs ?? 1_000);

  const spends: { at: number; cost: number }[] = []; // in time order
  let streak = 0;
  let pausedUntil = 0;
  let inFlight = 0;
  const st = { spent: 0, waitedMs: 0, waits: 0, penalties: 0, overflows: 0 };
  // FIFO: each request waits for the one before it to be admitted, so a 100-item batch isn't starved by singles.
  let tail: Promise<void> = Promise.resolve();
  let queued = 0;
  const slotWaiters: (() => void)[] = [];

  const prune = (t: number) => { while (spends.length && spends[0].at <= t - hold) spends.shift(); };
  const used = (t: number) => { prune(t); let n = 0; for (const s of spends) n += s.cost; return n; };
  /** ms until `cost` fits in the window (0 = now). */
  const waitFor = (cost: number, t: number) => {
    if (pausedUntil > t) return pausedUntil - t;
    let over = used(t) + cost - perWindow;
    if (over <= 0) return 0;
    for (const s of spends) { over -= s.cost; if (over <= 0) return Math.max(1, s.at + hold - t); }
    return hold;
  };

  async function admit(cost: number, deadline: number) {
    for (;;) {
      const t = now();
      const w = waitFor(cost, t);
      if (w <= 0) { spends.push({ at: t, cost }); st.spent += cost; return; }
      if (t + w > deadline) { st.overflows++; throw new GateOverflow(w); }
      st.waits++; st.waitedMs += w;
      await sleep(w);
    }
  }

  return {
    async run(cost, f, opts) {
      const c = Math.max(1, Math.min(Math.ceil(cost), maxCost));
      queued++;
      const prev = tail;
      let release!: () => void;
      tail = new Promise<void>((r) => { release = r; });
      try {
        await prev;
        await admit(c, opts?.maxWaitMs != null ? now() + opts.maxWaitMs : Infinity);
      } finally { queued--; release(); }
      if (concurrency > 0 && inFlight >= concurrency) await new Promise<void>((r) => slotWaiters.push(r));
      inFlight++;
      try { return await f(); } finally { inFlight--; slotWaiters.shift()?.(); }
    },
    available() { const t = now(); return pausedUntil > t ? 0 : Math.max(0, perWindow - used(t)); },
    debit(cost, at) { const t = at ?? now(); spends.push({ at: t, cost: Math.max(0, cost) }); spends.sort((a, b) => a.at - b.at); },
    penalize(ms) {
      st.penalties++;
      // Many requests in flight refuse together: only the first of a burst escalates; the rest join that pause.
      if (ms === undefined && pausedUntil > now()) return pausedUntil;
      const step = ms ?? Math.min(cap, base * 2 ** streak) * (0.75 + random() * 0.5);
      streak = Math.min(streak + 1, 16);
      pausedUntil = Math.max(pausedUntil, now() + step);
      return pausedUntil;
    },
    pauseUntil(until) { pausedUntil = Math.max(pausedUntil, until); },
    ok() { streak = 0; },
    stats() { return { ...st, inFlight, queued }; },
  };
}

/** How many JSON-RPC items a request body carries (a batch array counts each item, as the proxy does). */
export function rpcCost(body: unknown): number {
  if (typeof body === "string") { try { return rpcCost(JSON.parse(body)); } catch { return 1; } }
  return Array.isArray(body) ? Math.max(1, body.length) : 1;
}

/** A refusal that never touched the network: the budget is spoken for, so the transport fails over to its next
 *  endpoint at once instead of the proxy refusing it (a refused batch still eats the budget: the route charges items
 *  until it refuses). 425, not 429: viem retries a 429 on the same endpoint first; a 425 goes straight to the next. */
export const OVERFLOW_STATUS = 425;
export const overflowResponse = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: "bundle rate budget busy" } }),
  { status: OVERFLOW_STATUS, headers: { "content-type": "application/json", "x-bundle-gate": "overflow" } });

/** A fetch that spends `gate` budget per item. A request that would wait longer than `maxWaitMs` for budget is handed
 *  back as an `overflowResponse` (the transport then fails over); a real 429 from the proxy backs every request off
 *  and resends, `retries` times, before handing it back. */
export function gatedFetch(gate: RateGate, fetchImpl: typeof fetch, retries = 3, onSpend?: (cost: number) => void, onPenalty?: (until: number) => void, maxWaitMs?: number): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const cost = rpcCost(init?.body);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try { res = await gate.run(cost, () => { onSpend?.(cost); return fetchImpl(input, init); }, { maxWaitMs }); }
      catch (e) { if (e instanceof GateOverflow) return overflowResponse(); throw e; }
      if (res.status !== 429 || attempt >= retries) { if (res.status !== 429) gate.ok(); return res; }
      const ra = Number(res.headers.get("retry-after"));
      const until = gate.penalize(Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
      onPenalty?.(until);
    }
  }) as typeof fetch;
}

/** A JSON-RPC BATCH body over `maxBytes` goes out as several smaller batches (each through `fetchImpl`, so each is
 *  gated), and their answers come back merged in the original order as ONE response. 2026-11-08: viem's transport
 *  batches up to 100 requests, and 100 Multicall3 reads of 4 KB calldata (~8.3 KB each in JSON) made 356 KB bodies:
 *  the Arc proxy's 256 KB cap refused them (413) and the unlock-time Recover of 400 derived wallets read nothing.
 *  Anything else (not a batch, small enough, unparseable) passes through untouched; a part that fails is returned as
 *  is, so the caller sees the real status. */
export function splitBatchFetch(fetchImpl: typeof fetch, maxBytes: number): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : null;
    if (!body || body.length <= maxBytes || body.trimStart()[0] !== "[") return fetchImpl(input, init);
    let reqs: unknown;
    try { reqs = JSON.parse(body); } catch { return fetchImpl(input, init); }
    if (!Array.isArray(reqs) || reqs.length < 2) return fetchImpl(input, init);
    const chunks: unknown[][] = [];
    let cur: unknown[] = [], size = 2;
    for (const r of reqs) {
      const s = JSON.stringify(r).length + 1;
      if (cur.length && size + s > maxBytes) { chunks.push(cur); cur = []; size = 2; }
      cur.push(r); size += s;
    }
    if (cur.length) chunks.push(cur);
    const parts = await Promise.all(chunks.map((c) => fetchImpl(input, { ...init, body: JSON.stringify(c) })));
    const bad = parts.find((r) => !r.ok);
    if (bad) return bad;
    const out = (await Promise.all(parts.map((r) => r.json() as Promise<unknown>))).flatMap((x) => (Array.isArray(x) ? x : [x]));
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
