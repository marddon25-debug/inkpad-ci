import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { callerIp, isCloudflareIp } from "./apiError";
import { storeInfo } from "./tradeStore";
import { isStarkpadHost } from "../site";
import { countedPage, isBotAgent, referringSite, visitDay, visitWeek, walletKey, weekFirstDay, type Named, type VisitDay, type VisitStats } from "../visits";

/**
 * STARKPad's visit counter (what is stored and what never is: lib/visits.ts). Its own small SQLite file beside the
 * trade index (VISITS_STORE_PATH overrides), so counts outlive a release.
 *
 * COST: a view is one hash and one push into a bounded buffer. The buffer is written in ONE transaction by a single
 * one-shot timer that only a view starts (FLUSH_MS after the first one waiting): no visitors, no work; nothing at boot.
 * synchronous = OFF: a commit never waits for the disk (a power cut may lose counts, never the site's speed). A locked
 * or failing store keeps the buffer for the next write. VISITS=off turns it all off.
 */
const FLUSH_MS = 30_000;
const BUFFER_MAX = 5_000;
const NAMES_PER_DAY = 500, VISITORS_PER_WEEK = 200_000, WALLETS_MAX = 200_000, KEEP_DAYS = 400;

interface Stmt { run(...a: unknown[]): unknown; get(...a: unknown[]): Record<string, unknown> | undefined; all(...a: unknown[]): Record<string, unknown>[] }
interface Db { exec(sql: string): void; prepare(sql: string): Stmt }
interface Hit { day: number; visitor: string; page: string; ref: string; cc: string; wallet: string }
interface State { db: Db | null; tried: number; buf: Hit[]; timer: ReturnType<typeof setTimeout> | null; salts: Map<string, string>; swept: number }
const g = globalThis as unknown as { __visits?: State };
const st = (): State => (g.__visits ??= { db: null, tried: 0, buf: [], timer: null, salts: new Map(), swept: -1 });
const off = () => process.env.VISITS === "off";

function open(): Db | null {
  const s = st();
  if (s.db || off()) return off() ? null : s.db;
  if (Date.now() - s.tried < 60_000) return null;
  s.tried = Date.now();
  try {
    const file = process.env.VISITS_STORE_PATH?.trim() || path.join(/*turbopackIgnore: true*/ path.dirname(storeInfo().path), "visits.sqlite");
    fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(file), { recursive: true });
    const mod = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as { DatabaseSync: new (p: string) => Db } | undefined;
    if (!mod) return null;
    const db = new mod.DatabaseSync(file);
    db.exec(`
      PRAGMA busy_timeout = 200; PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA secure_delete = ON; PRAGMA cache_size = -1024; PRAGMA mmap_size = 0;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS counts (k TEXT NOT NULL, d INTEGER NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (k, d, name)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS visitors (wk INTEGER NOT NULL, h TEXT NOT NULL, bits INTEGER NOT NULL, PRIMARY KEY (wk, h)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS wallets (h TEXT PRIMARY KEY, first INTEGER NOT NULL, last INTEGER NOT NULL) WITHOUT ROWID;
    `);
    s.db = db;
  } catch (e) {
    console.error("[visits] store unavailable:", String((e as Error)?.message ?? e).slice(0, 160));
  }
  return s.db;
}

/** A random salt, made once and shared by every process on this store. */
function salt(db: Db, k: string): string {
  const s = st(), have = s.salts.get(k);
  if (have) return have;
  db.prepare("INSERT OR IGNORE INTO meta VALUES (?, ?)").run(k, crypto.randomBytes(32).toString("hex"));
  const v = String(db.prepare("SELECT v FROM meta WHERE k = ?").get(k)!.v);
  if (s.salts.size > 8) s.salts.clear();
  s.salts.set(k, v);
  return v;
}
const digest = (...parts: string[]) => crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);

/** Cloudflare's country for the visitor, believed only where its other headers are (as callerIp does), else "". */
function countryOf(h: Headers): string {
  const c = h.get("cf-ipcountry")?.trim().toUpperCase() ?? "";
  if (!/^[A-Z][A-Z0-9]$/.test(c) || c === "XX" || !h.get("cf-ray") || !h.get("cf-connecting-ip")) return "";
  const fly = h.get("fly-client-ip")?.trim();
  return process.env.FLY_APP_NAME && !(fly && isCloudflareIp(fly)) ? "" : c;
}

/** Counts one view ({ p: path, r: referring address }) or one connected wallet ({ w }). Never throws; false = not counted. */
export function recordVisit(req: Request, body: { p?: unknown; r?: unknown; w?: unknown }, now = Date.now()): boolean {
  try {
    if (off()) return false;
    let host = "";
    try { host = new URL(req.headers.get("origin") ?? "").hostname; } catch { return false; }
    const ua = req.headers.get("user-agent");
    if (!isStarkpadHost(host) || isBotAgent(ua)) return false;
    const page = countedPage(body.p), wallet = walletKey(body.w);
    const s = st();
    if ((!page && !wallet) || s.buf.length >= BUFFER_MAX) return false;
    const db = open();
    if (!db) return false;
    const day = visitDay(now);
    s.buf.push({
      day, page,
      visitor: page ? digest(salt(db, `visitor:${visitWeek(day)}`), callerIp(req), ua!) : "",
      ref: page ? referringSite(body.r, isStarkpadHost) : "",
      cc: page ? countryOf(req.headers) : "",
      wallet: wallet ? digest(salt(db, "wallet"), wallet) : "",
    });
    if (!s.timer) {
      s.timer = setTimeout(() => { s.timer = null; flushVisits(); }, FLUSH_MS);
      (s.timer as unknown as { unref?: () => void }).unref?.();
    }
    return true;
  } catch {
    return false;
  }
}

/** Writes the waiting views in one transaction. A failure keeps them for the next write. */
export function flushVisits(): void {
  const s = st(), db = s.db;
  if (!db || !s.buf.length) return;
  const hits = s.buf;
  let begun = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    begun = true;
    const inc = db.prepare("INSERT INTO counts VALUES (?, ?, ?, ?) ON CONFLICT (k, d, name) DO UPDATE SET n = n + excluded.n");
    const known = db.prepare("SELECT 1 AS x FROM counts WHERE k = ? AND d = ? AND name = ?");
    const names = db.prepare("SELECT COUNT(*) AS n FROM counts WHERE k = ? AND d = ?");
    const add = (k: string, d: number, name = "") => {
      // a made-up page or site per request can't grow the file without bound
      const full = name && !known.get(k, d, name) && Number(names.get(k, d)!.n) >= NAMES_PER_DAY;
      inc.run(k, d, full ? "other" : name, 1);
    };
    const getV = db.prepare("SELECT bits FROM visitors WHERE wk = ? AND h = ?"), putV = db.prepare("INSERT OR REPLACE INTO visitors VALUES (?, ?, ?)");
    const getW = db.prepare("SELECT last FROM wallets WHERE h = ?"), newW = db.prepare("INSERT INTO wallets VALUES (?, ?, ?)"), putW = db.prepare("UPDATE wallets SET last = ? WHERE h = ?");
    const room = new Map<string, number>();
    const take = (k: string, sql: string, max: number, ...a: unknown[]) => {
      const left = room.get(k) ?? max - Number(db.prepare(sql).get(...a)!.n);
      room.set(k, left - 1);
      return left > 0;
    };
    for (const h of hits) {
      const wk = visitWeek(h.day), first = weekFirstDay(wk), bit = 1 << (h.day - first);
      if (h.page) {
        add("view", h.day);
        add("page", h.day, h.page);
        if (h.ref) add("ref", h.day, h.ref);
        const row = getV.get(wk, h.visitor), bits = Number(row?.bits ?? 0);
        if (!(bits & bit) && (row || take(`v${wk}`, "SELECT COUNT(*) AS n FROM visitors WHERE wk = ?", VISITORS_PER_WEEK, wk))) {
          putV.run(wk, h.visitor, bits | bit);
          add("visitor", h.day);
          add("country", h.day, h.cc || "unknown");
          if (!bits) add("week", first);
          else if (!(bits & (bits - 1))) add("weekagain", first); // the second day: counted once a week
        }
      }
      if (h.wallet) {
        const row = getW.get(h.wallet);
        if (!row) {
          if (!take("w", "SELECT COUNT(*) AS n FROM wallets", WALLETS_MAX)) continue;
          newW.run(h.wallet, h.day, h.day);
          add("wallet", h.day);
          add("walletnew", h.day);
        } else if (Number(row.last) < h.day) {
          putW.run(h.day, h.wallet);
          add("wallet", h.day);
        }
      }
    }
    // A new week: the past weeks' hashes and salts go, the counts stay.
    const last = hits[hits.length - 1].day, wkNow = visitWeek(last);
    if (s.swept !== last) {
      db.prepare("DELETE FROM visitors WHERE wk < ?").run(wkNow);
      db.prepare("DELETE FROM meta WHERE k LIKE 'visitor:%' AND k <> ?").run(`visitor:${wkNow}`);
      db.prepare("DELETE FROM counts WHERE d < ?").run(last - KEEP_DAYS);
    }
    db.exec("COMMIT");
    s.swept = last;
    s.buf = [];
  } catch {
    if (begun) try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
  }
}

/** The owner page's figures; null when the counter is off, unavailable, or has counted nothing yet. */
export function visitStats(now = Date.now()): VisitStats | null {
  const db = open();
  if (!db) return null;
  flushVisits();
  const today = visitDay(now), wk = weekFirstDay(visitWeek(today));
  const since = db.prepare("SELECT MIN(d) AS d FROM counts WHERE k IN ('view', 'wallet')").get()?.d;
  if (since === null || since === undefined) return null;
  const from = Number(since);
  const n = (sql: string, ...a: unknown[]) => Number(db.prepare(sql).get(...a)?.n ?? 0);
  const one = (k: string, d: number) => n("SELECT n FROM counts WHERE k = ? AND d = ? AND name = ''", k, d);
  const days = new Map<number, VisitDay>();
  const field = { view: "views", visitor: "visitors", wallet: "wallets", walletnew: "newWallets" } as const;
  for (const r of db.prepare("SELECT k, d, n FROM counts WHERE k IN ('view', 'visitor', 'wallet', 'walletnew') AND d > ? AND d <= ?").all(today - 30, today)) {
    const d = Number(r.d), row = days.get(d) ?? { day: d, views: 0, visitors: 0, wallets: 0, newWallets: 0 };
    row[field[r.k as keyof typeof field]] = Number(r.n);
    days.set(d, row);
  }
  const list = [...days.values()].sort((a, b) => b.day - a.day);
  const views = (w: number) => list.filter((r) => r.day > today - w).reduce((a, r) => a + r.views, 0);
  const top = (k: string): Named[] => db.prepare("SELECT name, SUM(n) AS n FROM counts WHERE k = ? AND d > ? AND d <= ? GROUP BY name ORDER BY 2 DESC, name LIMIT 12").all(k, today - 7, today).map((r) => ({ name: String(r.name), n: Number(r.n) }));
  const per = (col: "first" | "last") => Object.fromEntries([1, 7, 30].map((w) => [w, n(`SELECT COUNT(*) AS n FROM wallets WHERE ${col} > ?`, today - w)]));
  return {
    since: from,
    views: { 1: views(1), 7: views(7), 30: views(30) },
    visitorsToday: one("visitor", today), visitorsYesterday: one("visitor", today - 1),
    visitorsWeek: one("week", wk), returningWeek: one("weekagain", wk),
    visitorsLastWeek: from < wk ? one("week", wk - 7) : null,
    days: list, pages: top("page"), referrers: top("ref"), countries: top("country"),
    wallets: { active: per("last"), fresh: per("first"), total: n("SELECT COUNT(*) AS n FROM wallets") },
  };
}
