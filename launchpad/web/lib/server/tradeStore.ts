import "server-only";
import fs from "node:fs";
import path from "node:path";
import type { TradeHistory } from "../tradeHistory";

/**
 * THE TRADE STORE: every trade the indexer (lib/server/tradeIndexer.ts) has read, per chain and
 * token, append-only, on local disk (SQLite, Node's built-in `node:sqlite`). The trade routes read
 * ONLY this; nothing on a request path scans a chain for trades any more.
 *
 * WHY SQLITE ON A VOLUME, NOT THE KV (measured 2026-10-17): the KV is Upstash over REST, one HTTP
 * round trip per command (~40-120 ms from cdg), values are whole JSON blobs (an append is a
 * read-modify-write of the token's entire tape), and its plan bills per command. The indexer
 * appends every 2-3 s per chain and the live poll reads every 3 s per open page: on KV that is
 * thousands of commands an hour per watched token plus a blob that grows with every trade, and a
 * read that can never answer in "well under 200 ms" at the tail. A local SQLite file answers a
 * point read in ~0.1 ms, appends dedupe in the database (PRIMARY KEY), and a Fly volume keeps the
 * file across deploys. Cost: one volume (1 GB, a few cents a month) and one machine owning it,
 * which is what the app runs on anyway (one machine in cdg).
 *
 * Where: TRADE_STORE_PATH, else /data/trades.sqlite when /data exists (the Fly volume mount), else
 * .data/trades.sqlite (local development). In production with neither, an ephemeral /tmp file:
 * it still serves fast, but rebuilds after every deploy (the boot log says so).
 *
 * MEMORY (the machine has 1 GB): the page cache is capped (STORE_CACHE_KB), no mmap, and every read
 * is LIMITed; rows are parsed only for what an answer returns.
 *
 * DEDUP: a row's key is `tx:logIndex` when the source knows the log index. A source without one
 * (an indexer API) keys `tx:side:amount`, and such a row is dropped when the chain's own log for
 * the same transaction and side is (or later gets) stored: the chain's read wins.
 */

// ── node:sqlite, typed locally (@types/node 20 predates it), loaded without the bundler ──
interface Stmt {
  run(...a: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...a: unknown[]): Record<string, unknown> | undefined;
  all(...a: unknown[]): Record<string, unknown>[];
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

export type StreamKind = "evm" | "term" | "pad" | "sncurve";

/** What the store knows about one stream's history. Block numbers are decimal strings. */
export interface StreamState {
  id: string;
  kind: StreamKind;
  chain: string;
  token: string;
  /** one of our launches (indexed whether or not anyone looks) */
  ours: boolean;
  created: number;
  /** last request for it (ms) */
  viewed: number;
  /** last successful indexer run (ms) */
  synced: number;
  /** the stored history is the token's whole history up to `hi` */
  complete: boolean;
  /** fraction of the history read (0..1), null = the source cannot say (an indexer's recent page) */
  progress: number | null;
  /** first block of interest (the launch / pool creation), "" = unknown yet */
  start: string;
  /** the follower has read every block up to here for this stream ("" = not followed yet) */
  hi: string;
  /** block ranges still to read, newest first ([from, to], inclusive) */
  pending: [string, string][];
  /** source details (legs, decimals...), JSON the indexer owns */
  legs: string;
  /** the last error, if the last run failed */
  err: string;
  /** stored rows (kept by the indexer; capped) */
  rows: number;
  /** the backfill stopped at the row cap: coverage starts at the oldest stored trade */
  truncated: boolean;
}

/** One trade to append. `j` is the trade in the stream's own shape. */
export interface StoreRow {
  tx: string;
  /** log index within the block (or the event's index in its transaction), -1 = unknown */
  li: number;
  side: string;
  /** unix seconds */
  t: number;
  /** block number (0 = unknown) */
  b: number;
  /** a source-stable amount string, used for the key when li is unknown */
  amt: string;
  j: unknown;
}

const g = globalThis as unknown as { __tradeStore?: { db: Db | null; path: string; err: string; versions: Map<string, number>; streams: Map<string, StreamState> } };

export const STORE_CACHE_KB = 8_192;
export const MAX_ROWS_PER_STREAM = 100_000;

function storePath(): string {
  const env = process.env.TRADE_STORE_PATH?.trim();
  if (env) return env;
  try {
    if (fs.statSync(/*turbopackIgnore: true*/ "/data").isDirectory()) return "/data/trades.sqlite";
  } catch { /* no volume */ }
  if (process.env.NODE_ENV === "production" && !fs.existsSync(/*turbopackIgnore: true*/ path.join(process.cwd(), ".data"))) return "/tmp/trades.sqlite";
  return path.join(process.cwd(), ".data", "trades.sqlite");
}

function loadSqlite(): { DatabaseSync: new (p: string) => Db } {
  const p = process as unknown as { getBuiltinModule?: (id: string) => unknown };
  const mod = p.getBuiltinModule?.("node:sqlite");
  if (!mod) throw new Error("node:sqlite is unavailable (Node >= 22.13 needed)");
  return mod as { DatabaseSync: new (p: string) => Db };
}

function state() {
  if (g.__tradeStore) return g.__tradeStore;
  const s = { db: null as Db | null, path: storePath(), err: "", versions: new Map<string, number>(), streams: new Map<string, StreamState>() };
  g.__tradeStore = s;
  try {
    fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(s.path), { recursive: true });
    // (the experimental-feature warning node prints once is expected)
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(s.path);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;
      PRAGMA cache_size = -${STORE_CACHE_KB};
      PRAGMA mmap_size = 0;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS trades (
        s TEXT NOT NULL, k TEXT NOT NULL, tx TEXT NOT NULL, side TEXT NOT NULL, li INTEGER NOT NULL,
        t INTEGER NOT NULL, b INTEGER NOT NULL, j TEXT NOT NULL,
        PRIMARY KEY (s, k)
      ) WITHOUT ROWID;
      DROP INDEX IF EXISTS trades_st;
      CREATE INDEX IF NOT EXISTS trades_stbl ON trades (s, t, b, li);
      CREATE INDEX IF NOT EXISTS trades_stx ON trades (s, tx);
      CREATE INDEX IF NOT EXISTS trades_sttx ON trades (s, t, tx);
      CREATE TABLE IF NOT EXISTS streams (id TEXT PRIMARY KEY, j TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS snaps (id TEXT PRIMARY KEY, at INTEGER NOT NULL, j TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    s.db = db;
    checkpointOffThread(db, s.path);
    if (s.path.startsWith("/tmp/")) console.warn("[trades] store on /tmp (no volume at /data): history is rebuilt after each deploy");
    for (const r of db.prepare("SELECT j FROM streams").all()) {
      try {
        const v = JSON.parse(String(r.j)) as StreamState;
        s.streams.set(v.id, v);
      } catch { /* a corrupt row: the stream starts over */ }
    }
  } catch (e) {
    s.err = String((e as Error)?.message ?? e).slice(0, 200);
    console.error("[trades] store unavailable:", s.err);
  }
  return s;
}

/**
 * WAL CHECKPOINTS OFF THE REQUEST THREAD. SQLite's automatic checkpoint runs inside whichever write
 * crosses 1,000 WAL pages, synchronously, fsync included: measured here, a one-row stream update
 * took 2.2 s and held every request for it. The serving connection never checkpoints; a worker
 * thread with its own connection does (PASSIVE: never blocks the writer) every 15 s. Without a
 * worker (it failed to start), SQLite's own automatic checkpoint stays on.
 */
function checkpointOffThread(db: Db, file: string): void {
  try {
    const p = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    const wt = p.getBuiltinModule?.("node:worker_threads") as { Worker: new (code: string, o: object) => { unref(): void; on(e: string, f: (x: unknown) => void): void } } | undefined;
    if (!wt) return;
    const code = `const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { workerData } = process.getBuiltinModule("node:worker_threads");
const db = new DatabaseSync(workerData);
db.exec("PRAGMA busy_timeout = 5000");
setInterval(() => { try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {} }, 15000);`;
    const w = new wt.Worker(code, { eval: true, workerData: file, resourceLimits: { maxOldGenerationSizeMb: 16 } });
    w.on("error", () => { try { db.exec("PRAGMA wal_autocheckpoint = 1000"); } catch { /* closed */ } });
    w.unref();
    db.exec("PRAGMA wal_autocheckpoint = 0");
  } catch { /* SQLite's own checkpoints stay on */ }
}

/** The store answered (false = the routes say so; they never fall back to a chain scan). */
export function storeReady(): boolean {
  // TRADE_INDEXER=off: the kill switch. Nothing follows the chains, so nothing reads the store
  // either: every route and getTrades go back to their own chain reads.
  // (on Vercel nothing runs between requests: unless TRADE_INDEXER is set, the store and its follower stay off there)
  if (process.env.TRADE_INDEXER === "off" || (!process.env.TRADE_INDEXER && !!process.env.VERCEL)) return false;
  return !!state().db;
}
export function storeInfo(): { path: string; ready: boolean; err: string; streams: number; bytes: number } {
  const s = state();
  let bytes = 0;
  try { bytes = fs.statSync(/*turbopackIgnore: true*/ s.path).size + (fs.existsSync(/*turbopackIgnore: true*/ `${s.path}-wal`) ? fs.statSync(/*turbopackIgnore: true*/ `${s.path}-wal`).size : 0); } catch { /* none yet */ }
  return { path: s.path, ready: !!s.db, err: s.err, streams: s.streams.size, bytes };
}

const db = (): Db | null => state().db;

// ── prepared statements (lazily, once per process) ──
const stmts = new Map<string, Stmt>();
const DEBUG = process.env.TRADE_DEBUG === "1";
function q(sql: string): Stmt {
  let st = stmts.get(sql);
  if (!st) {
    st = db()!.prepare(sql);
    if (DEBUG) {
      // (TRADE_DEBUG=1: any statement over 30 ms is logged)
      const raw = st;
      const timed = (fn: "run" | "get" | "all") => (...a: unknown[]) => {
        const t = performance.now();
        const r = (raw[fn] as (...x: unknown[]) => unknown)(...a);
        const ms = performance.now() - t;
        if (ms > 30) console.warn(`[trades] sql ${Math.round(ms)} ms: ${sql.slice(0, 70)}`);
        return r;
      };
      st = { run: timed("run"), get: timed("get"), all: timed("all") } as Stmt;
    }
    stmts.set(sql, st);
  }
  return st;
}

export const streamId = (kind: StreamKind, chain: string, token: string) => `${kind}|${chain}|${token}`;

export function getStream(id: string): StreamState | null {
  return state().streams.get(id) ?? null;
}
export function allStreams(): StreamState[] {
  return [...state().streams.values()];
}

/** Create the stream if new (returns it); never overwrites indexer state. */
export function ensureStream(kind: StreamKind, chain: string, token: string, opts: { ours?: boolean; viewed?: boolean } = {}): StreamState {
  const s = state();
  const id = streamId(kind, chain, token);
  let st = s.streams.get(id);
  const now = Date.now();
  if (!st) {
    st = { id, kind, chain, token, ours: !!opts.ours, created: now, viewed: opts.viewed ? now : 0, synced: 0, complete: false, progress: 0, start: "", hi: "", pending: [], legs: "", err: "", rows: 0, truncated: false };
    s.streams.set(id, st);
    putStream(st);
    return st;
  }
  let dirty = false;
  if (opts.ours && !st.ours) { st.ours = true; dirty = true; }
  // (a view is kept in memory; persisted at most once a minute)
  if (opts.viewed) {
    if (now - st.viewed > 60_000) dirty = true;
    st.viewed = now;
  }
  if (dirty) putStream(st);
  return st;
}

export function putStream(st: StreamState): void {
  state().streams.set(st.id, st);
  if (!db()) return;
  try {
    q("INSERT INTO streams (id, j) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET j = excluded.j").run(st.id, JSON.stringify(st));
  } catch (e) {
    console.error("[trades] stream save failed:", (e as Error)?.message);
  }
}

/** Forget streams nobody asked for in `maxIdleMs` that are not ours (rows and all). Bounded disk. */
export function pruneStreams(maxIdleMs: number, keep = 2000): number {
  const s = state();
  if (!db()) return 0;
  const now = Date.now();
  const idle = [...s.streams.values()].filter((st) => !st.ours && now - Math.max(st.viewed, st.created) > maxIdleMs);
  const over = s.streams.size - keep;
  const extra = over > 0 ? [...s.streams.values()].filter((st) => !st.ours).sort((a, b) => a.viewed - b.viewed).slice(0, over) : [];
  const drop = [...new Set([...idle, ...extra])];
  for (const st of drop) {
    try {
      q("DELETE FROM trades WHERE s = ?").run(st.id);
      q("DELETE FROM streams WHERE id = ?").run(st.id);
      q("DELETE FROM snaps WHERE id = ?").run(st.id);
    } catch { /* next prune */ }
    s.streams.delete(st.id);
    s.versions.delete(st.id);
  }
  return drop.length;
}

/** Append trades (deduped). Returns how many were new. */
/** A Starknet transaction hash is a number: "0x0756…" and "0x756…" are ONE transaction. 2026-12-09: the watch stored the
 *  zero-padded spelling and the stream's own read the bare one, so every watched trade was stored (and shown) twice.
 *  Starknet streams keep ONE spelling (bare, lowercase), and a read never returns the same trade twice. */
const snStream = (id: string) => id.includes("|starknet|");
export const snTxSpelling = (tx: string): string => { const h = String(tx || "").toLowerCase(); return /^0x0+[0-9a-f]/.test(h) ? "0x" + h.slice(2).replace(/^0+(?=[0-9a-f])/, "") : h; };
/** Parsed rows of a Starknet stream, the same trade (transaction, side, pool, wallet, size) once, hashes in one spelling. */
export function snOnce<T>(id: string, rows: T[], lis?: readonly number[]): T[] {
  if (!snStream(id)) return rows;
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const x = r as { txHash?: unknown; tx?: unknown; side?: unknown; pool?: unknown; trader?: unknown; tokenAmount?: unknown; pending?: unknown; li?: unknown };
    const f = typeof x.txHash === "string" ? "txHash" : typeof x.tx === "string" ? "tx" : "";
    if (!f) { out.push(r); continue; }
    const h = snTxSpelling(String(x[f as "txHash" | "tx"]));
    const k = `${h}|${x.side}|${x.pool ?? ""}|${String(x.trader ?? "").toLowerCase().replace(/^0x0+/, "0x")}|${x.tokenAmount}|${x.li ?? ""}|${x.pending ? 1 : 0}`;
    // (a row read from the chain's own log, li >= 0, is one event: never folded into another)
    if (!(lis && lis[i] >= 0)) { if (seen.has(k)) continue; seen.add(k); }
    out.push(h === x[f as "txHash" | "tx"] ? r : ({ ...r, [f]: h } as T));
  }
  return out;
}

export function appendTrades(id: string, rows: StoreRow[]): number {
  if (!db() || !rows.length) return 0;
  let added = 0;
  let dropped = 0;
  const ins = q("INSERT OR IGNORE INTO trades (s, k, tx, side, li, t, b, j) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  // INDEXED BY: without index statistics SQLite read these through the primary key (s = ?), the WHOLE stream per row.
  // On the 221k-trade STRK stream that was 60-140 ms each on the main thread: one batch froze every page ~14 s (2026-12-17).
  const dropIndexed = q("DELETE FROM trades INDEXED BY trades_stx WHERE s = ? AND tx = ? AND side = ? AND li < 0");
  const hasChain = q("SELECT 1 AS x FROM trades INDEXED BY trades_stx WHERE s = ? AND tx = ? AND side = ? AND li >= 0 LIMIT 1");
  const d = db()!;
  d.exec("BEGIN");
  try {
    for (const r of rows) {
      const tx = snStream(id) ? snTxSpelling(r.tx) : String(r.tx || "").toLowerCase();
      if (!tx || !Number.isFinite(r.t)) continue;
      const side = String(r.side || "");
      if (r.li >= 0) {
        dropped += Number(dropIndexed.run(id, tx, side).changes);
        const res = ins.run(id, `${tx}:${r.li}`, tx, side, r.li, Math.floor(r.t), Math.floor(r.b || 0), JSON.stringify(r.j));
        added += Number(res.changes);
      } else {
        if (hasChain.get(id, tx, side)) continue;
        const res = ins.run(id, `${tx}:${side}:${r.amt}`, tx, side, -1, Math.floor(r.t), Math.floor(r.b || 0), JSON.stringify(r.j));
        added += Number(res.changes);
      }
    }
    d.exec("COMMIT");
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch { /* already closed */ }
    throw e;
  }
  if (added) {
    const v = state().versions;
    v.set(id, (v.get(id) ?? 0) + 1);
    // (kept as a running count: a COUNT(*) per append scanned a 100k-row stream every slice)
    const st = getStream(id);
    if (st) st.rows = Math.max(0, (st.rows || 0) + added - dropped);
  }
  return added;
}

/** The stream's transactions that still hold a `pending: true` row (see settlePendingTx), oldest first, each with its
 *  row's time: ONE indexed read, no row parsed in JS. null = the store could not say (not ready, the read failed). */
export function pendingTxs(id: string): { tx: string; time: number }[] | null {
  if (!db()) return null;
  try {
    const rows = q("SELECT tx, MAX(t) AS t FROM trades WHERE s = ? AND json_extract(j, '$.pending') = 1 GROUP BY tx ORDER BY t").all(id) as { tx: string; t: number }[];
    return rows.filter((r) => r.tx).map((r) => ({ tx: String(r.tx), time: Number(r.t) }));
  } catch {
    return null;
  }
}

/** A transaction's rows stored with `pending: true` (Starknet, read in the pre-confirmed block before 2026-12-07):
 *  `ok` (its receipt is accepted and succeeded) drops the flag, else the rows go. Returns how many rows changed. */
export function settlePendingTx(id: string, tx: string, ok: boolean): number {
  if (!db()) return 0;
  const t = tx.toLowerCase();
  // (either spelling of a Starknet hash: rows stored before 2026-12-09 keep the one they were written with)
  const rows = q("SELECT k, j FROM trades INDEXED BY trades_stx WHERE s = ? AND tx IN (?, ?)").all(id, t, snStream(id) ? snTxSpelling(t) : t) as { k: string; j: string }[];
  const upd = q("UPDATE trades SET j = ? WHERE s = ? AND k = ?");
  const del = q("DELETE FROM trades WHERE s = ? AND k = ?");
  let n = 0, gone = 0;
  for (const r of rows) {
    let v: Record<string, unknown>;
    try { v = JSON.parse(String(r.j)); } catch { continue; }
    if (!v || v.pending !== true) continue;
    if (ok) { delete v.pending; n += Number(upd.run(JSON.stringify(v), id, r.k).changes); }
    else { const c = Number(del.run(id, r.k).changes); n += c; gone += c; }
  }
  if (n) {
    state().versions.set(id, (state().versions.get(id) ?? 0) + 1);
    const st = getStream(id);
    if (st && gone) st.rows = Math.max(0, (st.rows || 0) - gone);
  }
  return n;
}

/** Drop a transaction's rows (indexed-by-amount, li < 0) except `keep` keys: a one-tx bundle swap first stored as ONE
 *  trade is replaced by its per-wallet trades. Returns how many rows went. */
export function dropTxRowsExcept(id: string, tx: string, side: string, keep: readonly string[]): number {
  if (!db()) return 0;
  const t = tx.toLowerCase();
  const rows = q("SELECT k FROM trades INDEXED BY trades_stx WHERE s = ? AND tx = ? AND side = ? AND li < 0").all(id, t, side) as { k: string }[];
  const del = q("DELETE FROM trades WHERE s = ? AND k = ?");
  let n = 0;
  for (const r of rows) if (!keep.includes(r.k)) n += Number(del.run(id, r.k).changes);
  if (n) {
    state().versions.set(id, (state().versions.get(id) ?? 0) + 1);
    const st = getStream(id);
    if (st) st.rows = Math.max(0, (st.rows || 0) - n);
  }
  return n;
}

/** A counter that moves whenever the stream gets a new row (answer caches key on it). */
export function streamVersion(id: string): number {
  return state().versions.get(id) ?? 0;
}

export function countTrades(id: string): number {
  if (!db()) return 0;
  return Number(q("SELECT COUNT(*) AS n FROM trades WHERE s = ?").get(id)?.n ?? 0);
}

/** Stored trades, OLDEST FIRST: the newest `limit` of them (from `since` unix seconds / `fromBlock`). */
/** One page of older trades, OLDEST FIRST: the newest `limit` stored at or before the cursor (time `t`, then
 *  transaction `tx`, both descending; index trades_sttx). The cursor's own transaction is included again, so a
 *  transaction cut by the previous page comes back whole (the caller de-duplicates); a page never ends inside a
 *  transaction (its rows past the limit are dropped and start the next page), unless one transaction fills it.
 *  `next`: the cursor for the page before this one, null when nothing older is stored. */
/** (tests: the cursor query's plan) */
export function __explainBefore(id: string): string {
  if (!db()) return "";
  return (q("EXPLAIN QUERY PLAN SELECT t, tx, j FROM trades WHERE s = ? AND (t, tx) <= (?, ?) ORDER BY t DESC, tx DESC LIMIT ?").all(id, 0, "", 1) as { detail: string }[]).map((r) => r.detail).join("\n");
}
export function readTradesBefore<T = unknown>(id: string, before: { t: number; tx: string }, limit = 200): { trades: T[]; next: { t: number; tx: string } | null } {
  if (!db()) return { trades: [], next: null };
  const n = Math.max(1, Math.min(limit, 1000));
  const tx = String(before.tx || "").toLowerCase();
  const rows = q("SELECT t, tx, li, j FROM trades WHERE s = ? AND (t, tx) <= (?, ?) ORDER BY t DESC, tx DESC LIMIT ?").all(id, Math.floor(before.t), tx, n + 1) as { t: number; tx: string; li: number; j: string }[];
  const more = rows.length > n;
  let page = rows.slice(0, n);
  if (more) {
    const last = page[page.length - 1];
    const whole = page.filter((r) => !(Number(r.t) === Number(last.t) && r.tx === last.tx));
    if (whole.length) page = whole;
  }
  const end = page[page.length - 1];
  // (one transaction filling a whole page at the cursor itself: no progress possible, stop there)
  const next = more && end && !(Number(end.t) === Math.floor(before.t) && end.tx === tx) ? { t: Number(end.t), tx: end.tx } : null;
  const out: T[] = [];
  const lis: number[] = [];
  for (let i = page.length - 1; i >= 0; i--) {
    try { out.push(JSON.parse(String(page[i].j)) as T); lis.push(Number(page[i].li)); } catch { /* skip a corrupt row */ }
  }
  return { trades: snOnce(id, out, lis), next };
}

export function readTrades<T = unknown>(id: string, opts: { since?: number; fromBlock?: number; limit?: number } = {}): T[] {
  if (!db()) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 2000, MAX_ROWS_PER_STREAM));
  let rows: Record<string, unknown>[];
  if (opts.fromBlock !== undefined) rows = q("SELECT li, j FROM trades WHERE s = ? AND b >= ? ORDER BY t DESC, b DESC, li DESC LIMIT ?").all(id, opts.fromBlock, limit);
  else if (opts.since !== undefined) rows = q("SELECT li, j FROM trades WHERE s = ? AND t >= ? ORDER BY t DESC, b DESC, li DESC LIMIT ?").all(id, opts.since, limit);
  else rows = q("SELECT li, j FROM trades WHERE s = ? ORDER BY t DESC, b DESC, li DESC LIMIT ?").all(id, limit);
  const out: T[] = [];
  const lis: number[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    try { out.push(JSON.parse(String(rows[i].j)) as T); lis.push(Number(rows[i].li)); } catch { /* skip a corrupt row */ }
  }
  return snOnce(id, out, lis);
}

/** The oldest stored trade's time (unix s), 0 = none. */
export function oldestTradeTime(id: string): number {
  if (!db()) return 0;
  return Number(q("SELECT MIN(t) AS t FROM trades WHERE s = ?").get(id)?.t ?? 0);
}

export function snapGet<T>(id: string): { at: number; v: T } | null {
  if (!db()) return null;
  const r = q("SELECT at, j FROM snaps WHERE id = ?").get(id);
  if (!r) return null;
  try { return { at: Number(r.at), v: JSON.parse(String(r.j)) as T }; } catch { return null; }
}
export function snapPut(id: string, v: unknown): void {
  if (!db()) return;
  try {
    q("INSERT INTO snaps (id, at, j) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at, j = excluded.j").run(id, Date.now(), JSON.stringify(v));
  } catch (e) {
    console.error("[trades] snapshot save failed:", (e as Error)?.message);
  }
}

export function metaGet(k: string): string | null {
  if (!db()) return null;
  const r = q("SELECT v FROM meta WHERE k = ?").get(k);
  return r ? String(r.v) : null;
}
export function metaPut(k: string, v: string): void {
  if (!db()) return;
  try { q("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v); } catch { /* next tick */ }
}

/** Coverage as the routes report it (the shape lives in lib/tradeHistory.ts, shared with pages). */
export type History = TradeHistory;

export function historyOf(st: StreamState | null, scope: "full" | "recent"): History {
  if (!st) return { complete: false, progress: 0, scope, since: 0, syncedAt: 0 };
  return {
    complete: st.complete && !st.truncated,
    progress: st.complete ? 1 : st.progress,
    scope,
    since: st.rows ? oldestTradeTime(st.id) : 0,
    syncedAt: st.synced,
    ...(st.truncated ? { truncated: true } : {}),
    ...(st.err ? { error: st.err } : {}),
  };
}

/** A launch's whole pad tape (oldest first, the read.ts Trade shape) when the indexer holds ALL of
 *  it (an EVM log stream that finished its backfill), else null: callers keep their own read. */
const tapeCache = new Map<string, { v: number; data: unknown[] }>();
export function storedEvmTape<T>(chain: string, token: string): T[] | null {
  if (!storeReady()) return null;
  const id = streamId("evm", chain, token.toLowerCase());
  const st = getStream(id);
  if (!st || !st.complete || st.truncated || !st.legs) return null;
  try {
    if ((JSON.parse(st.legs) as { mode?: string }).mode !== "logs") return null;
  } catch {
    return null;
  }
  const v = streamVersion(id);
  const hit = tapeCache.get(id);
  if (hit && hit.v === v) return hit.data as T[];
  type Raw = { time: number; side: string; priceQuote: number; quoteAmount: number; tokenAmount: number; trader: string; tx: string; venue: string };
  const data = readTrades<Raw>(id, { limit: MAX_ROWS_PER_STREAM }).map((r) => ({ time: r.time, side: r.side, priceBase: r.priceQuote, baseAmount: r.quoteAmount, tokenAmount: r.tokenAmount, trader: r.trader, txHash: r.tx, venue: r.venue }));
  // (bounded: 32 tapes of at most 20k trades each stay parsed; a bigger one is read per call)
  if (data.length <= 20_000) {
    if (tapeCache.size >= 32) tapeCache.delete(tapeCache.keys().next().value!);
    tapeCache.set(id, { v, data });
  }
  return data as T[];
}

/** Whatever the store holds of a launch's pad tape (oldest first, the read.ts Trade shape) and
 *  whether it is the whole history; null when the store has no log stream for it (yet). */
export function storedEvmRows<T>(chain: string, token: string): { trades: T[]; complete: boolean } | null {
  if (!storeReady()) return null;
  const id = streamId("evm", chain, token.toLowerCase());
  const st = getStream(id);
  if (!st || !st.legs) return null;
  try {
    if ((JSON.parse(st.legs) as { mode?: string }).mode !== "logs") return null;
  } catch {
    return null;
  }
  const whole = storedEvmTape<T>(chain, token);
  if (whole) return { trades: whole, complete: true };
  type Raw = { time: number; side: string; priceQuote: number; quoteAmount: number; tokenAmount: number; trader: string; tx: string; venue: string };
  const trades = readTrades<Raw>(id, { limit: 20_000 }).map((r) => ({ time: r.time, side: r.side, priceBase: r.priceQuote, baseAmount: r.quoteAmount, tokenAmount: r.tokenAmount, trader: r.trader, txHash: r.tx, venue: r.venue }));
  return { trades: trades as T[], complete: false };
}
