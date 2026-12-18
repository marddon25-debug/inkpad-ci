#!/usr/bin/env node
// STARKPAD'S VISIT COUNTS (lib/visits.ts, lib/server/visits.ts, POST /api/visit): visitors, views, pages, referring
// sites, countries and connected wallets for the owner page. Pins the counting AND what is never stored: an IP, a
// browser name, a wallet address, a full referring address, or last week's visitor hashes.
// Offline: a temporary SQLite file, no server, no network.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, next) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return next(s === "next/server" ? "next/server.js" : s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visits-"));
const file = path.join(dir, "visits.sqlite");
process.env.VISITS_STORE_PATH = file;
process.env.TRADE_STORE_PATH = path.join(dir, "trades.sqlite");
delete process.env.FLY_APP_NAME; delete process.env.VISITS;
const V = await import("../lib/visits.ts");
const S = await import("../lib/server/visits.ts");
test.after(() => { clearTimeout(globalThis.__visits?.timer); fs.rmSync(dir, { recursive: true, force: true }); });
const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/605";
const req = (ip, over = {}) => new Request("http://127.0.0.1/api/visit", { method: "POST", headers: { origin: "https://starkpad.fun", "user-agent": UA, "cf-connecting-ip": ip, "cf-ray": "r", "cf-ipcountry": "DE", ...over } });
const MON = Date.UTC(2026, 11, 14, 10), DAY = 86_400_000; // a Monday
const W1 = "0x00000000000000000000000000000000000000000000000000000000000abc12", W2 = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";

test("pages, referring sites, crawlers", () => {
  assert.equal(V.countedPage("/starknet/stocks/?x=1#y"), "/starknet/stocks");
  assert.equal(V.countedPage(`/terminal/${W1}`), "/terminal/:address");
  assert.equal(V.countedPage("/"), "/");
  for (const p of ["/owner", "/owner/stats", "starknet", "", null, "/" + "a".repeat(400)]) assert.equal(V.countedPage(p), "");
  assert.equal(V.countedPage("/a/<script>"), "/a/:other");
  const own = (h) => h === "starkpad.fun";
  assert.equal(V.referringSite("https://t.co/abc?user=me", own), "x.com");
  assert.equal(V.referringSite("https://www.google.com/search?q=secret", own), "google.com");
  for (const r of ["https://starkpad.fun/launchpad", "javascript:1", "http://10.0.0.1/x", "junk", undefined]) assert.equal(V.referringSite(r, own), "");
  assert.ok(V.isBotAgent("Mozilla/5.0 (compatible; Googlebot/2.1)") && V.isBotAgent("") && !V.isBotAgent(UA));
  assert.equal(V.visitWeek(V.visitDay(MON)), V.visitWeek(V.visitDay(MON + 6 * DAY)));
  assert.equal(V.weekFirstDay(V.visitWeek(V.visitDay(MON + 3 * DAY))), V.visitDay(MON));
  assert.equal(V.visitWeek(V.visitDay(MON - DAY)), V.visitWeek(V.visitDay(MON)) - 1);
});

test("nothing counted yet is unknown, never zero", () => assert.equal(S.visitStats(MON), null));

test("views, unique and returning visitors, wallets new and returning", () => {
  assert.ok(S.recordVisit(req("9.9.9.1"), { p: "/starknet", r: "https://t.co/x" }, MON));
  assert.ok(S.recordVisit(req("9.9.9.1"), { p: `/terminal/${W1}` }, MON + 1000));
  assert.ok(S.recordVisit(req("9.9.9.2", { "cf-ipcountry": "FR" }), { p: "/starknet" }, MON));
  assert.ok(S.recordVisit(req("9.9.9.1"), { w: W1 }, MON));
  assert.ok(S.recordVisit(req("9.9.9.1"), { w: "0xABC12" }, MON), "the same wallet, spelled otherwise");
  S.flushVisits();
  for (const d of [1, 2]) S.recordVisit(req("9.9.9.1"), { p: "/starknet" }, MON + d * DAY); // back on two more days
  S.recordVisit(req("9.9.9.1"), { w: W1 }, MON + 2 * DAY);
  S.recordVisit(req("9.9.9.1"), { w: W2 }, MON + 2 * DAY);
  const r = S.visitStats(MON + 2 * DAY);
  assert.equal(r.since, V.visitDay(MON));
  assert.deepEqual(r.views, { 1: 1, 7: 5, 30: 5 });
  assert.deepEqual([r.visitorsToday, r.visitorsYesterday, r.visitorsWeek, r.returningWeek, r.visitorsLastWeek], [1, 1, 2, 1, null]);
  assert.deepEqual(r.pages, [{ name: "/starknet", n: 4 }, { name: "/terminal/:address", n: 1 }]);
  assert.deepEqual(r.referrers, [{ name: "x.com", n: 1 }]);
  assert.deepEqual(r.countries, [{ name: "DE", n: 3 }, { name: "FR", n: 1 }]);
  assert.deepEqual(r.wallets, { active: { 1: 2, 7: 2, 30: 2 }, fresh: { 1: 1, 7: 2, 30: 2 }, total: 2 });
  assert.deepEqual(r.days.map((d) => [d.views, d.visitors, d.wallets, d.newWallets]), [[1, 1, 2, 1], [1, 1, 0, 0], [3, 2, 1, 1]]);
});

test("not counted: other hosts, no origin, crawlers, the owner's pages, junk; an untrusted country is unknown", () => {
  const before = S.visitStats(MON + 2 * DAY).views[30];
  assert.ok(!S.recordVisit(req("1.1.1.1", { origin: "https://evil.example" }), { p: "/x" }, MON));
  assert.ok(!S.recordVisit(new Request("http://x/", { headers: { "user-agent": UA } }), { p: "/x" }, MON));
  assert.ok(!S.recordVisit(req("1.1.1.1", { "user-agent": "curl/8.0 aaaaaaaaaaaaaaaaaaaa" }), { p: "/x" }, MON));
  for (const b of [{ p: "/owner/stats" }, { w: "hello" }, { w: "0x0" }, {}]) assert.ok(!S.recordVisit(req("1.1.1.1"), b, MON));
  assert.equal(S.visitStats(MON + 2 * DAY).views[30], before);
  process.env.VISITS = "off";
  assert.ok(!S.recordVisit(req("1.1.1.1"), { p: "/x" }, MON));
  delete process.env.VISITS;
  S.recordVisit(req("9.9.9.3", { "cf-ray": "" }), { p: "/starknet" }, MON + 2 * DAY);
  assert.ok(S.visitStats(MON + 2 * DAY).countries.some((c) => c.name === "unknown"));
});

test("a locked store keeps the waiting views for the next write", () => {
  const before = S.visitStats(MON + 2 * DAY).views[30];
  const other = new DatabaseSync(file);
  other.exec("BEGIN IMMEDIATE");
  S.recordVisit(req("9.9.9.1"), { p: "/starknet" }, MON + 2 * DAY);
  S.flushVisits();
  other.exec("ROLLBACK");
  other.close();
  assert.equal(S.visitStats(MON + 2 * DAY).views[30], before + 1);
});

test("a new week: last week's hashes and salt are gone, its counts stay", () => {
  S.recordVisit(req("9.9.9.1"), { p: "/starknet" }, MON + 7 * DAY);
  const r = S.visitStats(MON + 7 * DAY);
  assert.equal(r.visitorsWeek, 1);
  assert.equal(r.visitorsLastWeek, 3);
  const db = new DatabaseSync(file, { readOnly: true });
  const wk = V.visitWeek(V.visitDay(MON + 7 * DAY));
  assert.deepEqual(db.prepare("SELECT DISTINCT wk FROM visitors").all().map((x) => x.wk), [wk]);
  assert.deepEqual(db.prepare("SELECT k FROM meta ORDER BY k").all().map((x) => x.k), [`visitor:${wk}`, "wallet"]);
  // nothing personal in any table
  const all = JSON.stringify(["meta", "counts", "visitors", "wallets"].map((t) => db.prepare(`SELECT * FROM ${t}`).all())).toLowerCase();
  for (const x of ["9.9.9.", "iphone", "safari", "abc12", W2.slice(2).toLowerCase(), "t.co/"]) assert.ok(!all.includes(x), x);
  db.close();
});

test("made-up pages cannot grow the store without bound", () => {
  for (let i = 0; i < 700; i++) S.recordVisit(req("9.9.9.1"), { p: `/p${i}` }, MON + 8 * DAY);
  S.flushVisits();
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM counts WHERE k = 'page' AND d = ?").get(V.visitDay(MON + 8 * DAY)).n, 501);
  assert.equal(db.prepare("SELECT n FROM counts WHERE k = 'page' AND d = ? AND name = 'other'").get(V.visitDay(MON + 8 * DAY)).n, 200);
  db.close();
});

test("wiring: no boot work, no interval, no cookie; the figures leave only through the owner's route", () => {
  const server = src("lib/server/visits.ts"), beacon = src("components/VisitBeacon.tsx"), route = src("app/api/visit/route.ts");
  assert.doesNotMatch(server + beacon + route, /setInterval|localStorage|document\.cookie|set-cookie|usePoll/i);
  assert.doesNotMatch(route, /visitStats/);
  assert.match(route, /rateLimit\(/);
  assert.match(beacon, /isStarkpadHost\(location\.hostname\)/);
  assert.match(src("app/(site)/layout.tsx"), /<VisitBeacon \/>/);
  assert.match(src("lib/server/ownerStats.ts"), /visitStats\(now\)/);
});
