import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Durable key-value for the off-chain stores (referrals / comments / prelaunch / KYC).
//
// When KV_REST_API_URL + KV_REST_API_TOKEN are set (Vercel KV / Upstash Redis over REST),
// blobs persist to that shared store - so data SURVIVES restarts and is consistent across
// serverless instances. Only local development may fall back to .data; a production or
// serverless deployment without valid KV configuration fails closed. No extra dependency: the Upstash REST API accepts a
// simple ["GET"|"SET", key, ...] command array. A tiny per-instance TTL cache coalesces
// reads so we don't hit KV on every request.
//
// CONCURRENCY: kvLoad + kvSave is a read-modify-write, and on Vercel there is no single
// process to serialize it - two lambdas both read, both modify, and the second SET wipes
// the first one's change. For anything that credits value (referral rewards) or must happen
// once (a KYC fee payment) use kvMutate/kvClaim below instead, which push the atomicity
// down to the store itself (Lua compare-and-set / SET NX) rather than trusting the process.
const KV_URL = process.env.KV_REST_API_URL?.trim();
const KV_TOKEN = process.env.KV_REST_API_TOKEN?.trim();
const validEndpoint = (() => {
  try {
    const url = new URL(KV_URL ?? "");
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch { return false; }
})();
export const KV_ENABLED = validEndpoint && !!KV_TOKEN && !/[\r\n]/.test(KV_TOKEN);
// Partial or invalid configuration is an error, never permission to switch databases.
// LOCAL_KV=1 (self-hosted on one machine, 2026-12-06): an explicit opt-in to the file store in production.
const LOCAL_STORAGE_ALLOWED = !process.env.VERCEL && (process.env.NODE_ENV !== "production" || process.env.LOCAL_KV === "1")
  && !KV_URL && !KV_TOKEN;
export const KV_STORAGE_AVAILABLE = KV_ENABLED || LOCAL_STORAGE_ALLOWED;

const DIR = process.env.VERCEL ? "/tmp/ignite-data" : path.join(process.cwd(), ".data");
const TTL = 3000; // ms - reads within this window reuse the cached blob (bounds KV traffic)

type Cached = { at: number; data: unknown };
const cache = new Map<string, Cached>();
// Bounded: keys can come from request input (a launch record per token address asked for), so an
// unbounded map grew with every distinct address anyone requested. Oldest entries go first.
const CACHE_MAX = 5_000;
function remember(key: string, entry: Cached) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of cache) if (now - v.at >= TTL) cache.delete(k);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
}

const fileFor = (key: string) => path.join(DIR, `${key}.json`);
// Unique temp name per write: writeFileSync is not atomic, so two writers sharing one
// `<key>.json.tmp` can interleave into a corrupt file that rename then publishes.
const tmpFor = (f: string) => `${f}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;

// ── expiry on the file store (LOCAL_KV, launch-flow audit 2026-12-07 #2) ─────────────────────────────────────────
// Upstash drops a key at its TTL (SET ... EX); the file store used to keep it forever, so a TTL'd row written per
// request grew the self-host's data dir without bound. A TTL'd write now leaves `<key>.json.exp` (the expiry, ms)
// next to the value; every local read / CAS treats an expired value as absent (and removes both files), a write
// without a TTL clears the sidecar (as SET without EX does on Upstash), and sweepExpiredLocal() removes expired
// rows nobody reads again (at most every SWEEP_EVERY_MS, from a TTL'd write; only the sidecars are listed).
const expFor = (f: string) => `${f}.exp`;
function expireIfDue(f: string, now = Date.now()): void {
  let exp: number;
  try { exp = Number(fs.readFileSync(expFor(f), "utf8")); } catch { return; } // no sidecar: never expires
  if (!(Number.isFinite(exp) && exp <= now)) return;
  for (const x of [f, expFor(f)]) { try { fs.unlinkSync(x); } catch { /* already gone */ } }
}
function clearExpiry(f: string): void {
  try { fs.unlinkSync(expFor(f)); } catch { /* none */ }
}
const SWEEP_EVERY_MS = 10 * 60_000;
let sweptAt = 0;
/** Removes every expired TTL'd row of the file store; returns how many. Exported for tests. */
export function sweepExpiredLocal(now = Date.now()): number {
  if (KV_ENABLED || !LOCAL_STORAGE_ALLOWED) return 0;
  sweptAt = now;
  let n = 0;
  let names: string[];
  try { names = fs.readdirSync(DIR); } catch { return 0; }
  for (const name of names) {
    if (!name.endsWith(".json.exp")) continue;
    const f = path.join(DIR, name.slice(0, -4));
    const had = fs.existsSync(f);
    expireIfDue(f, now);
    if (had && !fs.existsSync(f)) n++;
  }
  return n;
}

const unavailable = () => Object.assign(new Error("durable store could not confirm the operation"), { status: 503 });
const requireLocalStorage = () => { if (!LOCAL_STORAGE_ALLOWED) throw unavailable(); };
const isAbsent = (error: unknown) => (error as { code?: string })?.code === "ENOENT";

// ONE shared circuit breaker for every Upstash caller (2026-12-05: prod answered "Your database has been temporarily
// rate-limited" to every command while watchers, warmers and snapshot writers kept retrying into it). A rate-limit answer
// (HTTP 429, or an error naming a limit) opens the breaker: every command then fails at once, locally, without a request,
// until the window passes; one command probes, and another rate-limit answer doubles the window (10 s -> 5 min). Callers
// already treat a throw as "the store did not answer", so they degrade exactly as they do on a network error.
const BREAKER_MIN_MS = 10_000, BREAKER_MAX_MS = 300_000;
type Breaker = { openUntil: number; windowMs: number; probing: boolean; opened: number; skipped: number };
const GK = globalThis as { __unipadKvBreaker?: Breaker; __unipadKvCount?: KvCounts };
const breaker = (): Breaker => (GK.__unipadKvBreaker ??= { openUntil: 0, windowMs: 0, probing: false, opened: 0, skipped: 0 });
const RATE_LIMITED = /rate.?limit|max requests|limit exceeded|too many requests/i;

// Commands per caller, by key prefix (the text before the second ':' or a hex/address tail), logged once every 5 minutes so
// prod shows who spends the quota. Process-wide (globalThis): Next bundles routes separately.
type KvCounts = { since: number; total: number; byPrefix: Map<string, number>; timer: boolean };
const prefixOf = (key: unknown) => String(key ?? "").replace(/(0x)?[0-9a-fA-F]{16,}.*$/, "*").split(":").slice(0, 2).join(":").slice(0, 48);
function count(cmd: (string | number)[]) {
  const c = (GK.__unipadKvCount ??= { since: Date.now(), total: 0, byPrefix: new Map(), timer: false });
  const p = `${cmd[0]} ${prefixOf(cmd[0] === "EVAL" ? cmd[3] : cmd[1])}`;
  c.total++;
  c.byPrefix.set(p, (c.byPrefix.get(p) ?? 0) + 1);
  if (!c.timer) {
    c.timer = true;
    const t = setInterval(() => {
      const min = Math.max(1, (Date.now() - c.since) / 60_000);
      const top = [...c.byPrefix].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k}=${(n / min).toFixed(1)}`).join(" ");
      const b = breaker();
      console.log(`[kv] ${(c.total / min).toFixed(1)} cmds/min over ${min.toFixed(0)} min; breaker opened ${b.opened}x, ${b.skipped} skipped; per min: ${top}`);
      c.since = Date.now(); c.total = 0; c.byPrefix.clear(); b.opened = 0; b.skipped = 0;
    }, 300_000);
    (t as unknown as { unref?: () => void }).unref?.();
  }
}

/** Test hook: the breaker's state (and a reset). Not used by the app. */
export function kvBreakerState(reset = false): Readonly<Breaker> {
  if (reset) GK.__unipadKvBreaker = undefined;
  return { ...breaker() };
}

function tripBreaker() {
  const b = breaker();
  b.windowMs = b.windowMs ? Math.min(BREAKER_MAX_MS, b.windowMs * 2) : BREAKER_MIN_MS;
  b.openUntil = Date.now() + b.windowMs;
  b.opened++;
  console.warn(`[kv] store rate-limited: every KV command fails fast for ${Math.round(b.windowMs / 1000)} s`);
}

async function upstash(cmd: (string | number)[]): Promise<any> {
  const b = breaker();
  if (Date.now() < b.openUntil || (b.probing && b.windowMs)) { b.skipped++; throw unavailable(); }
  const probe = b.windowMs > 0; // the first command after an open window: alone, until it answers
  if (probe) b.probing = true;
  count(cmd);
  let limited = false;
  try {
    const r = await fetch(KV_URL!, {
      method: "POST",
      headers: { authorization: `Bearer ${KV_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
    });
    if (r.status === 429) { limited = true; throw unavailable(); }
    if (!r.ok) { limited = RATE_LIMITED.test(await r.text().catch(() => "")); throw unavailable(); }
    const body: unknown = await r.json();
    if (body && typeof body === "object" && RATE_LIMITED.test(String((body as { error?: unknown }).error ?? ""))) { limited = true; throw unavailable(); }
    // Redis can report a command failure in an HTTP-200 envelope. Missing results and
    // errors must never mean "absent" (GET) or "saved" (SET/CAS).
    if (!body || typeof body !== "object" || Array.isArray(body)
      || !Object.hasOwn(body, "result") || Object.hasOwn(body, "error")) throw unavailable();
    const result = (body as { result: unknown }).result;
    if (cmd[0] === "GET" && result !== null && typeof result !== "string") throw unavailable();
    if (cmd[0] === "SET" && result !== "OK" && !(cmd[3] === "NX" && result === null)) throw unavailable();
    if (cmd[0] === "EVAL" && result !== 0 && result !== 1) throw unavailable();
    if (cmd[0] === "MGET" && (!Array.isArray(result) || result.length !== cmd.length - 1 || result.some((x) => x !== null && typeof x !== "string"))) throw unavailable();
    if (probe) b.windowMs = 0; // the store answered: closed
    return result;
  } catch {
    if (limited) tripBreaker();
    // Provider URLs, credentials, response bodies and filesystem paths stay private.
    throw unavailable();
  } finally {
    if (probe) b.probing = false;
  }
}

/**
 * A BLOB, AND WHETHER THE STORE ANSWERED.
 *
 * `readRaw` below already carries this doctrine, in one line: "NOT swallowed: a failed read
 * must not look empty". This function was the place it did not hold. Every failure - a 5xx
 * from Upstash, a socket reset, a `fs` read that is not "no such file" - came back as the
 * CALLER'S FALLBACK, and a fallback is a fully-formed value: `{}` for the KYC registry, `[]`
 * for a comment thread. Nothing downstream could tell it from an answer.
 *
 * That is not an abstract worry, and `lib/unread.ts` names the consequence: an empty KYC
 * registry says every creator on the feed is anonymous, which is a claim about a person made
 * out of a network error. `read.ts` was already written for this - `kycUnread` on both paths,
 * `verifiedSet()` returning `null`, `UNREAD_KYC` carried to three surfaces - and NONE of it
 * could ever fire, because the throw it catches could not happen. A shipped signal with no
 * producer.
 *
 * ABSENT IS NOT UNREAD, and the distinction is the whole value here:
 *   • KV `GET` -> `null`, or `fs` ENOENT   the store answered: there is no blob yet. `read`.
 *   • anything else                        the store did not answer. NOT `read`.
 * Corrupt JSON counts as not-read for the same reason: "the bytes are unparseable" is not
 * "nobody is verified".
 */
export type KvRead<T> = { v: T; read: boolean };

const readFailAt = new Map<string, number>();
function warnReadFail(key: string, e: unknown) {
  const now = Date.now();
  if (now - (readFailAt.get(key) ?? 0) < 60_000) return;
  readFailAt.set(key, now);
  if (readFailAt.size > 500) readFailAt.delete(readFailAt.keys().next().value!);
  console.warn("[kv] read failed", JSON.stringify({ key: key.slice(0, 80), error: String((e as Error)?.message ?? e).slice(0, 200) }));
}

async function readBlob<T>(key: string, fallback: T): Promise<KvRead<T>> {
  if (KV_ENABLED) {
    try {
      const v = await upstash(["GET", key]);
      // A KV miss IS an answer: the key has never been written.
      return v == null ? { v: fallback, read: true } : { v: JSON.parse(v as string) as T, read: true };
    } catch (e) {
      // the store's own words (e.g. Upstash "temporarily rate-limited", 2026-12-05), never the value: once a minute per key
      warnReadFail(key, e);
      return { v: fallback, read: false };
    }
  }
  if (!LOCAL_STORAGE_ALLOWED) return { v: fallback, read: false };
  let raw: string;
  try {
    expireIfDue(fileFor(key));
    raw = fs.readFileSync(fileFor(key), "utf8");
  } catch (e: unknown) {
    // ENOENT is the local equivalent of a KV miss - nothing has been written yet, and that
    // is an answer. EACCES / EIO / EISDIR are the store failing, and are not.
    const code = (e as { code?: string })?.code;
    return { v: fallback, read: code === "ENOENT" };
  }
  try {
    return { v: JSON.parse(raw) as T, read: true };
  } catch {
    return { v: fallback, read: false };
  }
}

async function writeBlob<T>(key: string, value: T, ttlSec?: number): Promise<void> {
  if (KV_ENABLED) {
    // Let a KV SET failure PROPAGATE so the caller (API route) can surface a 5xx -
    // otherwise a failed durable write is silently reported as success and the value
    // is lost on the next cold start / other instance.
    await upstash(ttlSec && ttlSec > 0 ? ["SET", key, JSON.stringify(value), "EX", Math.floor(ttlSec)] : ["SET", key, JSON.stringify(value)]);
    return;
  }
  requireLocalStorage();
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const f = fileFor(key);
    const tmp = tmpFor(f);
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, f);
    if (ttlSec && ttlSec > 0) fs.writeFileSync(expFor(f), String(Date.now() + Math.floor(ttlSec) * 1000));
    else clearExpiry(f);
  } catch {
    throw unavailable();
  }
  if (ttlSec && ttlSec > 0 && Date.now() - sweptAt >= SWEEP_EVERY_MS) sweepExpiredLocal();
}

/** Load a JSON blob (cached for TTL ms), from KV or development-only filesystem storage. */
// Single-flight per key: the TTL cache alone still let N concurrent callers on a cold
// entry each issue their own KV round trip (the feed and the DAO board both fan out).
const loading = new Map<string, Promise<KvRead<unknown>>>();

/**
 * The blob, and whether the store answered - see `readBlob`.
 *
 * A read that did NOT answer is deliberately not cached: caching it would serve the
 * fallback to every caller for the next TTL without so much as attempting the store, which
 * turns one dropped request into three seconds of a confident wrong answer.
 */
export async function kvRead<T>(key: string, fallback: T, opts?: { maxAgeMs?: number }): Promise<KvRead<T>> {
  const c = cache.get(key);
  // `maxAgeMs` (shorter than TTL): a reader that shows another process's progress live (a stock order's timeline)
  const ttl = opts?.maxAgeMs !== undefined && opts.maxAgeMs >= 0 && opts.maxAgeMs < TTL ? opts.maxAgeMs : TTL;
  if (c && Date.now() - c.at < ttl) return { v: c.data as T, read: true };
  const running = loading.get(key);
  if (running) return running as Promise<KvRead<T>>;
  // Compare entry identity: millisecond timestamps cannot distinguish a save that lands
  // in the same tick as this read. A pre-write snapshot must never replace that save.
  const job = readBlob(key, fallback)
    .then((got) => {
      // Never cache a failure as if it were the store's answer. But when this process holds an older copy, hand that back
      // (still `read: false`, so a caller that must know says "unread"): for kvLoad's callers the last copy beats the
      // empty fallback, and a load-modify-save built on it cannot wipe the blob the way the fallback would.
      if (!got.read) return c ? { v: c.data as T, read: false } : got;
      const cur = cache.get(key);
      if (cur === c) remember(key, { at: Date.now(), data: got.v });
      return got;
    })
    .finally(() => loading.delete(key));
  loading.set(key, job);
  return job as Promise<KvRead<T>>;
}

/**
 * The blob, with a failed read served as `fallback`.
 *
 * KEPT, and kept deliberately: for a comment thread or a referral tally, degrading to the
 * empty value is the right trade and the surfaces say nothing about it either way. Use
 * `kvRead` wherever the DEFAULT WOULD BE A CLAIM - `verify.ts` is the worked example, and
 * `lib/unread.ts` is the vocabulary for saying so out loud.
 */
export async function kvLoad<T>(key: string, fallback: T, opts?: { maxAgeMs?: number }): Promise<T> {
  return (await kvRead(key, fallback, opts)).v;
}

/**
 * Several blobs in ONE store command (MGET), each served from the per-process cache when fresh. For a caller that reads
 * the same kind of blob under many keys (a wallet's orders on every chain: ~20 GETs per poll before 2026-12-05). A key
 * that failed or did not parse comes back as `fallback`, like kvLoad.
 */
export async function kvLoadMany<T>(keys: string[], fallback: T): Promise<T[]> {
  const now = Date.now();
  const out = new Array<T>(keys.length);
  const miss: number[] = [];
  keys.forEach((k, i) => { const c = cache.get(k); if (c && now - c.at < TTL) out[i] = c.data as T; else miss.push(i); });
  if (!miss.length) return out;
  if (!KV_ENABLED || miss.length === 1) {
    await Promise.all(miss.map(async (i) => { out[i] = await kvLoad(keys[i], fallback); }));
    return out;
  }
  try {
    const before = miss.map((i) => cache.get(keys[i]));
    const vals = (await upstash(["MGET", ...miss.map((i) => keys[i])])) as (string | null)[];
    miss.forEach((i, j) => {
      const raw = vals[j];
      let v: T;
      try { v = raw == null ? fallback : (JSON.parse(raw) as T); } catch { out[i] = (before[j]?.data as T) ?? fallback; return; }
      out[i] = v;
      if (cache.get(keys[i]) === before[j]) remember(keys[i], { at: Date.now(), data: v });
    });
  } catch {
    for (const i of miss) out[i] = (cache.get(keys[i])?.data as T) ?? fallback; // the last copy, as kvRead does
  }
  return out;
}

/** Persist a JSON blob (write-through: updates the cache + the durable store). */
/** `ttlSec`: the row expires on KV (SET ... EX) and on the file store (a `.exp` sidecar, see expireIfDue). */
export async function kvSave<T>(key: string, value: T, ttlSec?: number): Promise<void> {
  await writeBlob(key, value, ttlSec); // durable write FIRST - if it throws, don't poison the cache
  remember(key, { at: Date.now(), data: value });
}

// ---------------------------------------------------------------------------
// Atomic primitives
// ---------------------------------------------------------------------------

// Upstash's REST transport is stateless, so there is no WATCH/MULTI/EXEC to lean on
// (a connectionless request cannot hold a watch between round trips). EVAL is available
// and IS a single round trip that runs atomically on the server, so every read-modify-write
// below is a Lua compare-and-set against the exact bytes we read.
const CAS_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if (ARGV[1] == '0' and cur == false) or (ARGV[1] == '1' and cur == ARGV[2]) then
  redis.call('SET', KEYS[1], ARGV[3])
  return 1
end
return 0`;

const UNCLAIM_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

/** Current, uncached bytes of a blob - CAS needs the exact value it is comparing against. */
async function readRaw(key: string): Promise<string | null> {
  if (KV_ENABLED) {
    const v = await upstash(["GET", key]); // NOT swallowed: a failed read must not look empty
    return v == null ? null : String(v);
  }
  requireLocalStorage();
  try {
    expireIfDue(fileFor(key));
    return fs.readFileSync(fileFor(key), "utf8");
  } catch (error) {
    if (isAbsent(error)) return null;
    throw unavailable();
  }
}

/** Store `next` only if the blob still holds `expected`. False means someone else wrote. */
async function casBlob(key: string, expected: string | null, next: string): Promise<boolean> {
  if (KV_ENABLED) {
    // Atomicity is required for ledgers and one-use payments. A store refusing EVAL
    // cannot safely be replaced with a last-write-wins SET.
    const r = await upstash(["EVAL", CAS_SCRIPT, 1, key, expected == null ? "0" : "1", expected ?? "", next]);
    return r === 1;
  }
  requireLocalStorage();
  const f = fileFor(key);
  let cur: string | null = null;
  try {
    expireIfDue(f);
    cur = fs.readFileSync(f, "utf8");
  } catch (error) {
    if (!isAbsent(error)) throw unavailable();
  }
  if (cur !== expected) return false;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = tmpFor(f);
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, f);
    clearExpiry(f); // a CAS write carries no TTL (EVAL SET on Upstash drops it too)
  } catch {
    throw unavailable();
  }
  return true;
}

// Per-key in-process serialization. This is NOT the safety guarantee (CAS is); it just
// stops one instance from racing itself and burning retries on its own concurrent handlers.
const chains = new Map<string, Promise<unknown>>();
function serialize<R>(key: string, job: () => Promise<R>): Promise<R> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(job, job); // a failed predecessor must not stall the queue
  chains.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

const ATTEMPTS = 6;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Mutation<T, R> = {
  /** Omit to store nothing (a read-only outcome, e.g. "duplicate" or "nothing to do"). */
  next?: T;
  result: R;
};

/**
 * Read-modify-write a blob atomically: load, apply, compare-and-set, retry on contention.
 *
 * `apply` MUST be re-runnable - it is called again on a fresh snapshot whenever another
 * writer beat us to the store, so it may mutate the snapshot it is handed but must not
 * depend on anything it did on a previous attempt.
 */
// The bytes this process last wrote or read for a key, for one-round-trip read-modify-writes: kvMutate first tries its
// compare-and-set against these bytes without a GET (the CAS itself proves they are still current; a stale hint just
// fails the CAS and falls back to GET + CAS). Placing an order and firing it each went from 2 Upstash round trips to 1.
const RAW_HINT_MS = 30_000;
const rawHint = new Map<string, { raw: string | null; at: number }>();
function hintRaw(key: string, raw: string | null) {
  rawHint.delete(key);
  rawHint.set(key, { raw, at: Date.now() });
  if (rawHint.size > CACHE_MAX) rawHint.delete(rawHint.keys().next().value!);
}

export async function kvMutate<T, R>(key: string, empty: () => T, apply: (cur: T) => Mutation<T, R>): Promise<R> {
  return serialize(key, async () => {
    // Fast path: apply to the hinted bytes and CAS straight away. Only a CAS that LANDS is trusted: a read-only outcome
    // or a refusal computed from a hint may be stale, so those (and a lost CAS) take the normal GET path below.
    const h = rawHint.get(key);
    if (h && Date.now() - h.at < RAW_HINT_MS) {
      rawHint.delete(key);
      let parsed: T | undefined;
      try { parsed = h.raw == null ? empty() : (JSON.parse(h.raw) as T); } catch { parsed = undefined; }
      if (parsed !== undefined) {
        let m: Mutation<T, R> | undefined;
        try { m = apply(parsed); } catch { m = undefined; }
        if (m && m.next !== undefined) {
          const body = JSON.stringify(m.next);
          if (await casBlob(key, h.raw, body)) {
            remember(key, { at: Date.now(), data: m.next });
            hintRaw(key, body);
            return m.result;
          }
          cache.delete(key);
        }
      }
    }
    for (let i = 0; i < ATTEMPTS; i++) {
      const raw = await readRaw(key);
      let cur: T;
      try {
        cur = raw == null ? empty() : (JSON.parse(raw) as T);
      } catch {
        // Corruption is not an empty ledger. Preserve the original bytes for recovery.
        throw unavailable();
      }
      const { next, result } = apply(cur);
      if (next === undefined) { hintRaw(key, raw); return result; }
      const body = JSON.stringify(next);
      if (await casBlob(key, raw, body)) {
        remember(key, { at: Date.now(), data: next });
        hintRaw(key, body);
        return result;
      }
      // Lost the race - drop the stale cache entry and replay against the winner's value.
      cache.delete(key);
      await sleep(15 + Math.floor(Math.random() * 45)); // jitter so retries don't re-collide
    }
    throw Object.assign(new Error(`kv contention on ${key}`), { status: 503 });
  });
}

// Claims (single-use keys). The CLAIM ITSELF is the mutex: SET NX either creates the key or
// it doesn't, atomically and store-side, so of N concurrent submits of the same txHash
// exactly one proceeds. Checking a "seen" map inside a blob first cannot do this - both
// readers see it absent and both then record.
const claimFile = (key: string) =>
  path.join(DIR, "claims", `${crypto.createHash("sha1").update(key).digest("hex")}.claim`);

/** Take `key` for `id`. True if it is ours (including a retry by the same id). */
export async function kvClaim(key: string, id: string, ttlSec?: number): Promise<boolean> {
  if (KV_ENABLED) {
    const cmd: (string | number)[] = ["SET", key, id, "NX"];
    if (ttlSec && ttlSec > 0) cmd.push("EX", Math.floor(ttlSec));
    if (await upstash(cmd)) return true;
    return (await upstash(["GET", key])) === id; // already held - ours only if the same id
  }
  requireLocalStorage();
  const f = claimFile(key);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, id, { flag: "wx" }); // O_EXCL: the create is the lock, cross-process
    return true;
  } catch (e: any) {
    if (e?.code === "EEXIST") {
      return (await kvClaimOwner(key)) === id;
    }
    // A process-local claim cannot protect against another instance or a restart.
    throw unavailable();
  }
}

/** Who holds `key`, if anyone. A cheap pre-check; kvClaim is what actually decides. */
export async function kvClaimOwner(key: string): Promise<string | null> {
  if (KV_ENABLED) {
    const v = await upstash(["GET", key]);
    return v == null ? null : String(v);
  }
  requireLocalStorage();
  try {
    return fs.readFileSync(claimFile(key), "utf8");
  } catch (error) {
    if (isAbsent(error)) return null;
    throw unavailable();
  }
}

/** Release a claim we took but could not use. Only if it is still ours, and never throws -
 *  this runs on failure paths, where a throw would mask the real error. */
export async function kvUnclaim(key: string, id: string): Promise<void> {
  try {
    if (KV_ENABLED) {
      // Never replace compare-and-delete with GET + DEL: another owner can acquire
      // an expired claim between those commands.
      await upstash(["EVAL", UNCLAIM_SCRIPT, 1, key, id]);
      return;
    }
    requireLocalStorage();
    const f = claimFile(key);
    if (fs.readFileSync(f, "utf8") === id) fs.unlinkSync(f);
  } catch {
    /* best effort - a stranded claim only ever blocks a retry of the same tx */
  }
}
