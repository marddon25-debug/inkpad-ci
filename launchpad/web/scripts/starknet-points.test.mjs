// STARKPad trading points (owner 2026-12-07 "rewarding users"): fee-weighted, receipt-only, round trips void, daily cap,
// sybil clusters excluded, bounded store, owner-signed season reset that can't be replayed.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-points-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
delete process.env.STARKPAD_POINTS_DAY_CAP;
process.chdir(TMP);
globalThis.fetch = async () => new Response("offline", { status: 503 });

const P = await import("../lib/starknet/points.ts");
const S = await import("../lib/server/starknet/points.ts");
const { V2 } = await import("../lib/starknet/v2.ts");
const { LAUNCH_QUOTES } = await import("../lib/starknet/constants.ts");
const SYBIL = JSON.parse(src("lib/starknet/sybil.json"));

const STRK = P.addrKey(LAUNCH_QUOTES.find((q) => q.symbol === "STRK").address);
const USDC = P.addrKey(LAUNCH_QUOTES.find((q) => q.symbol === "USDC").address);
const QUOTES = new Set(LAUNCH_QUOTES.map((q) => P.addrKey(q.address)));
const PLAT = P.addrKey(V2.platformRecipient);
const PLATS = new Set([PLAT]);
const ME = "0xabc1", POOL = "0x9001", TOK = "0x7777", TOK2 = "0x7778";
const E18 = 10n ** 18n;
const T0 = Date.UTC(2026, 11, 8, 12); // a Tuesday
const buy = (fee = 3n * E18 / 10n, tok = TOK) => [
  { token: STRK, from: ME, to: POOL, amount: 100n * E18 },
  { token: STRK, from: ME, to: PLAT, amount: fee },
  { token: tok, from: POOL, to: ME, amount: 5000n * E18 },
];
const sell = (fee = 3n * E18 / 10n, tok = TOK) => [
  { token: tok, from: ME, to: POOL, amount: 5000n * E18 },
  { token: STRK, from: POOL, to: ME, amount: 100n * E18 },
  { token: STRK, from: ME, to: PLAT, amount: fee },
];

test("points = fee USD x 100, floored; volume never counts", () => {
  assert.equal(P.pointsForFee(0.3), 30);
  assert.equal(P.pointsForFee(0.009), 0);
  assert.equal(P.pointsForFee(-5), 0);
  assert.equal(P.pointsForFee("junk"), 0);
  assert.equal(P.pointsForFee(Infinity), 0);
  assert.equal(P.dayCap(undefined), P.POINTS_DAY_CAP_DEFAULT);
  assert.equal(P.dayCap("abc"), P.POINTS_DAY_CAP_DEFAULT);
  assert.equal(P.dayCap("0"), P.POINTS_DAY_CAP_DEFAULT);
  assert.equal(P.dayCap("1200"), 1200);
});

test("trade shape: fee from the receipt, subjects, and non-trades refused", () => {
  const b = P.tradeShape(buy(), ME, QUOTES, PLATS);
  assert.ok(b.ok);
  assert.equal(b.fees[STRK], 3n * E18 / 10n);
  assert.deepEqual(b.subjects, [{ token: TOK, dir: 1 }]);
  const s = P.tradeShape(sell(), ME, QUOTES, PLATS);
  assert.deepEqual(s.subjects, [{ token: TOK, dir: -1 }]);
  // a plain transfer to the platform account is not a trade
  assert.equal(P.tradeShape([{ token: STRK, from: ME, to: PLAT, amount: E18 }], ME, QUOTES, PLATS).ok, false);
  // a swap with no STARKPad fee earns nothing
  assert.equal(P.tradeShape(buy().filter((m) => m.to !== PLAT), ME, QUOTES, PLATS).reason, "no STARKPad fee in this transaction");
  // buy + sell of the same token in one transaction: the token nets to zero, only STRK moves out: not a trade
  assert.equal(P.tradeShape([...buy(), ...sell()], ME, QUOTES, PLATS).ok, false);
  // a fee paid in a non-quote token doesn't count as fee
  assert.equal(P.tradeShape([{ token: STRK, from: ME, to: POOL, amount: E18 }, { token: TOK, from: ME, to: PLAT, amount: E18 }, { token: TOK2, from: POOL, to: ME, amount: E18 }], ME, QUOTES, PLATS).ok, false);
  // a quote-for-quote swap: the quotes are the subjects
  const qq = P.tradeShape([{ token: STRK, from: ME, to: POOL, amount: E18 }, { token: STRK, from: ME, to: PLAT, amount: E18 / 100n }, { token: USDC, from: POOL, to: ME, amount: 10n ** 5n }], ME, QUOTES, PLATS);
  assert.ok(qq.ok);
  assert.equal(qq.subjects.length, 2);
});

const leg = (tx, t, dir, feeUsd = 0.3, token = TOK, trader = ME) => ({ trader, tx, t, subjects: [{ token, dir }], feeUsd });

test("round trip within 10 minutes voids BOTH legs, in either reporting order; a rotation does not", () => {
  const st = P.emptyPoints(0);
  assert.equal(P.applyLeg(st, leg("0x1", T0, 1), 5000, T0).points, 30);
  assert.equal(st.wallets[ME].s, 30);
  const r = P.applyLeg(st, leg("0x2", T0 + 5 * 60_000, -1), 5000, T0 + 5 * 60_000);
  assert.equal(r.counted, false);
  assert.match(r.reason, /round trip/);
  assert.equal(st.wallets[ME].s, 0, "the earlier buy's points are taken back");
  assert.equal(st.wallets[ME].w, 0);
  assert.equal(st.tokens[P.addrKey(TOK)]?.u ?? 0, 0, "creator stats lose the voided fee too");

  // reported out of order: the sell lands first in the ledger, the earlier buy is reported later
  const st2 = P.emptyPoints(0);
  P.applyLeg(st2, leg("0x3", T0 + 6 * 60_000, -1), 5000, T0 + 7 * 60_000);
  const late = P.applyLeg(st2, leg("0x4", T0, 1), 5000, T0 + 20 * 60_000);
  assert.equal(late.counted, false);
  assert.equal(st2.wallets[ME].s, 0);

  // 11 minutes apart: both count
  const st3 = P.emptyPoints(0);
  P.applyLeg(st3, leg("0x5", T0, 1), 5000, T0);
  assert.equal(P.applyLeg(st3, leg("0x6", T0 + 11 * 60_000, -1), 5000, T0 + 11 * 60_000).points, 30);
  // sell A then buy B (rotation): both count
  const st4 = P.emptyPoints(0);
  P.applyLeg(st4, leg("0x7", T0, -1, 0.3, TOK), 5000, T0);
  assert.equal(P.applyLeg(st4, leg("0x8", T0 + 60_000, 1, 0.3, TOK2), 5000, T0 + 60_000).points, 30);
  // the same direction twice: both count
  assert.equal(P.applyLeg(st4, leg("0x9", T0 + 120_000, 1, 0.3, TOK2), 5000, T0 + 120_000).points, 30);
});

test("wash loop earns nothing net; the same tx never counts twice; late reports refused", () => {
  const st = P.emptyPoints(0);
  let t = T0;
  for (let i = 0; i < 20; i++) { P.applyLeg(st, leg(`0xa${i}`, t, i % 2 ? -1 : 1), 5000, t); t += 60_000; }
  assert.equal(st.wallets[ME].s, 0, "buy/sell/buy/sell inside 10 minutes: zero points");
  const st2 = P.emptyPoints(0);
  P.applyLeg(st2, leg("0xb1", T0, 1), 5000, T0);
  assert.equal(P.applyLeg(st2, leg("0xb1", T0, 1), 5000, T0 + 1000).reason, "already counted");
  assert.equal(st2.wallets[ME].s, 30);
  assert.match(P.applyLeg(st2, leg("0xb2", T0, 1), 5000, T0 + P.RECORD_MAX_AGE_MS + 1).reason, /too late/);
  assert.match(P.applyLeg(st2, leg("0xb3", T0 + 3_600_000, 1), 5000, T0).reason, /bad time/);
});

test("daily cap per wallet per UTC day; resets the next day; weekly board resets Monday", () => {
  const st = P.emptyPoints(0);
  const r1 = P.applyLeg(st, leg("0xc1", T0, 1, 40), 5000, T0); // 4000
  assert.equal(r1.points, 4000);
  const r2 = P.applyLeg(st, leg("0xc2", T0 + 60_000, 1, 40, TOK2), 5000, T0 + 60_000);
  assert.equal(r2.points, 1000);
  assert.equal(r2.capped, true);
  assert.equal(P.applyLeg(st, leg("0xc3", T0 + 120_000, 1, 40, "0x7779"), 5000, T0 + 120_000).points, 0);
  const next = T0 + 86_400_000;
  assert.equal(P.applyLeg(st, leg("0xc4", next, 1, 1, "0x777a"), 5000, next).points, 100);
  assert.equal(st.wallets[ME].dp, 100);
  assert.equal(P.walletView(st, ME, next).weekPoints, 5100);
  const monday = Date.UTC(2026, 11, 14, 0, 0, 1);
  assert.equal(P.weekIdx(monday), P.weekIdx(T0) + 1);
  assert.equal(P.weekIdx(Date.UTC(2026, 11, 13, 23, 59, 59)), P.weekIdx(T0));
  assert.equal(P.walletView(st, ME, monday).weekPoints, 0);
  assert.equal(P.weeklyBoard(st, monday).length, 0);
  assert.equal(P.walletView(st, ME, monday).seasonPoints, 5100);
});

test("sybil clusters (wallets and funders) from the airdrop analysis never earn nor rank", () => {
  assert.equal(SYBIL.wallets.length, 158);
  assert.equal(SYBIL.funders.length, 5);
  const csv = fs.readFileSync(new URL("../../../starkpad-token-kit/airdrop/targets.csv", import.meta.url), "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
  for (const r of csv) if (r[12] === "yes") assert.ok(P.isSybil(r[0]), `${r[0]} flagged`);
  const clean = csv.find((r) => r[12] === "no");
  assert.equal(P.isSybil(clean[0]), false);
  const s = SYBIL.wallets[0], f = SYBIL.funders[0];
  const st = P.emptyPoints(0);
  assert.match(P.applyLeg(st, leg("0xd1", T0, 1, 1, TOK, s), 5000, T0).reason, /excluded/);
  assert.match(P.applyLeg(st, leg("0xd2", T0, 1, 1, TOK, f), 5000, T0).reason, /excluded/);
  // padded spelling is the same wallet
  assert.ok(P.isSybil("0x" + s.slice(2).padStart(64, "0")));
  // even if a flagged wallet were in the store, the board and CSV mark it out
  st.wallets[s] = { s: 999, w: 999, wk: P.weekIdx(T0), dp: 0, d: 0, n: 1, legs: [] };
  assert.equal(P.weeklyBoard(st, T0).length, 0);
  assert.match(P.pointsCsv(st, T0), new RegExp(`${s},1,999,999,1,yes`));
});

test("bounded: wallets, legs per wallet, tokens; board top 100", () => {
  const st = P.emptyPoints(0);
  for (let i = 1; i <= P.POINTS_MAX_WALLETS + 50; i++) P.applyLeg(st, leg(`0xe${i.toString(16)}`, T0, 1, (i % 7) + 0.01, TOK, "0x" + (0x100000 + i).toString(16)), 5000, T0);
  assert.equal(Object.keys(st.wallets).length, P.POINTS_MAX_WALLETS);
  assert.equal(P.weeklyBoard(st, T0).length, 100);
  assert.ok(P.weeklyBoard(st, T0)[0].points >= P.weeklyBoard(st, T0)[99].points);
  const st2 = P.emptyPoints(0);
  for (let i = 0; i < 100; i++) P.applyLeg(st2, leg(`0xf${i}`, T0 + i, 1, 0.01, "0x" + (0x900000 + i).toString(16)), 1e9, T0 + i);
  assert.ok(st2.wallets[ME].legs.length <= P.POINTS_LEGS_MAX);
  for (let i = 0; i < P.POINTS_MAX_TOKENS + 20; i++) P.applyLeg(st2, leg(`0x1f${i}`, T0, 1, 0.01, "0x" + (0xa00000 + i).toString(16), "0x" + (0x200000 + i).toString(16)), 1e9, T0);
  assert.ok(Object.keys(st2.tokens).length <= P.POINTS_MAX_TOKENS);
});

test("top creators this week: per creator, from counted fees only", () => {
  const st = P.emptyPoints(0);
  P.applyLeg(st, leg("0x11", T0, 1, 2, TOK), 5000, T0);
  P.applyLeg(st, leg("0x12", T0, 1, 1, TOK2, "0xbeef"), 5000, T0);
  const rows = P.topCreators(st, [{ token: TOK, symbol: "A", creator: "0xc1" }, { token: TOK2, symbol: "B", creator: "0xc1" }, { token: "0x5555", symbol: "C", creator: "0xc2" }], T0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].creator, "0xc1");
  assert.ok(Math.abs(rows[0].feesUsd - 3) < 1e-9);
  assert.equal(P.topCreators(st, [{ token: TOK, symbol: "A", creator: "0xc1" }], Date.UTC(2026, 11, 15)).length, 0, "next week starts empty");
});

test("tier progress in BigInt", () => {
  const h = 1_000_000n * E18, k = 2_500_000n * E18;
  assert.deepEqual(P.tierProgress(null, h, k).tier, "unknown");
  const none = P.tierProgress(500_000n * E18, h, k);
  assert.equal(none.tier, "none"); assert.equal(none.next, "holder"); assert.equal(none.missing, String(500_000n * E18)); assert.equal(none.pct, 50);
  assert.equal(P.tierProgress(h, h, k).tier, "holder");
  assert.equal(P.tierProgress(h - 1n, h, k).tier, "none");
  assert.equal(P.tierProgress(k, h, k).tier, "tek");
  assert.equal(P.tierProgress(k, h, k).next, null);
});

// ── server ledger, with a fake chain ──
const receipts = new Map();
const deps = (now) => ({
  readTx: async (tx) => receipts.get(tx) ?? { sender: "", ok: false, moves: [], time: null },
  price: async (token) => (token && P.addrKey(token) === STRK ? 1 : 0),
  platform: () => PLATS,
  now: () => now,
});

test("server: credits the transaction's SENDER from its receipt, once; failed / foreign / unpriced refused", async () => {
  receipts.set("0x501", { sender: ME, ok: true, moves: buy(5n * E18 / 10n), time: T0 }); // 0.5 STRK fee @ $1 = 50 points
  const r = await S.recordPoints("0x501", deps(T0 + 1000));
  assert.deepEqual(r, { ok: true, points: 50, capped: false });
  assert.equal((await S.recordPoints("0x501", deps(T0 + 2000))).reason, "already counted");
  assert.equal((await S.recordPoints("0x0501", deps(T0 + 2000))).reason, "already counted", "padded hash spelling is the same tx");
  receipts.set("0x502", { sender: ME, ok: false, moves: buy(), time: T0 });
  assert.equal((await S.recordPoints("0x502", deps(T0))).ok, false);
  receipts.set("0x503", { sender: PLAT, ok: true, moves: buy(), time: T0 });
  assert.match((await S.recordPoints("0x503", deps(T0))).reason, /platform/);
  // fee only in an unpriced quote: no guess, and a retry can still count it later
  receipts.set("0x504", { sender: ME, ok: true, moves: [{ token: USDC, from: ME, to: POOL, amount: 10n ** 6n }, { token: USDC, from: ME, to: PLAT, amount: 10n ** 4n }, { token: TOK2, from: POOL, to: ME, amount: E18 }], time: T0 });
  assert.match((await S.recordPoints("0x504", deps(T0))).reason, /price/);
  const priced = { ...deps(T0), price: async () => 1 };
  assert.equal((await S.recordPoints("0x504", priced)).points, 1);
  assert.equal((await S.pointsOf(ME, T0)).weekPoints, 51);
  // sell back inside 10 minutes: both legs voided in the stored ledger
  receipts.set("0x505", { sender: ME, ok: true, moves: sell(5n * E18 / 10n), time: T0 + 4 * 60_000 });
  assert.match((await S.recordPoints("0x505", deps(T0 + 5 * 60_000))).reason, /round trip/);
  assert.equal((await S.pointsOf(ME, T0 + 5 * 60_000)).weekPoints, 1);
  assert.equal((await S.recordPoints("0x505", deps(T0 + 5 * 60_000))).reason, "already counted");
});

test("server: season reset is owner-signed, for the current season only, never replayed", async () => {
  const yes = { verify: async (acct) => (P.addrKey(acct) === PLAT ? true : false), now: () => T0 };
  const no = { verify: async () => false, now: () => T0 };
  await assert.rejects(S.resetPointsSeason({ season: 1, at: T0, signature: ["1"] }, no), /owner/);
  await assert.rejects(S.resetPointsSeason({ season: 1, at: T0 - 3_600_000, signature: ["1"] }, yes), /clock/);
  const csvBefore = await S.pointsCsvExport(T0);
  assert.match(csvBefore, new RegExp(`${ME},1,`));
  assert.deepEqual(await S.resetPointsSeason({ season: 1, at: T0, signature: ["1"] }, yes), { season: 2 });
  await assert.rejects(S.resetPointsSeason({ season: 1, at: T0 + 1, signature: ["1"] }, yes), /older season/);
  await assert.rejects(S.resetPointsSeason({ season: 2, at: T0, signature: ["1"] }, yes), /older season/, "same time: a replay");
  assert.equal((await S.pointsOf(ME, T0)).seasonPoints, 0);
  assert.equal((await S.pointsBoard(T0)).prev.top[0].wallet, ME);
  // a trade from before the new season can't count into it
  receipts.set("0x506", { sender: ME, ok: true, moves: buy(), time: T0 - 1000 });
  assert.match((await S.recordPoints("0x506", deps(T0))).reason, /before this season/);
});

test("wiring: the client sends only the hash; the route never takes a trader; owner CSV and reset gated; no promises", () => {
  const ref = src("lib/client/starknetReferral.ts");
  assert.match(ref, /api\/starknet\/points".*JSON\.stringify\(\{ action: "record", txHash \}\)/);
  const route = src("app/api/starknet/points/route.ts");
  assert.match(route, /recordPoints\(b\.txHash\)/);
  assert.doesNotMatch(route, /recordPoints\([^)]*trader/);
  assert.match(route, /snConditionAuthorized\(req, V2\.platformRecipient\)/);
  const page = src("app/(site)/starknet/rewards/page.tsx");
  for (const s of [page, src("components/owner/OwnerStarknetPoints.tsx"), src("components/starknet/TopCreatorsWeek.tsx")]) {
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u, "no emojis");
    assert.doesNotMatch(s, /Pad|guarantee|will be worth|airdrop value/i);
  }
  assert.match(page, /no promised value/);
  assert.match(src("app/(site)/starknet/page.tsx"), /href="\/starknet\/rewards"/);
  assert.match(src("app/(site)/starknet/creator/page.tsx"), /<TopCreatorsWeek me=\{address\} \/>/);
});
