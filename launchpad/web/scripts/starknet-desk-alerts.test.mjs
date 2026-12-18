// Holder alerts on the Starknet bundle desk (owner 2026-12-12: "alerts on wallets sold ... filter them by amount they
// bought or pnl, or wallet size.. or avg holding ... a threshold, needs to be flexi"): rule matching (inclusive
// thresholds, unknown never matches a numeric filter, AND logic, tags any-of), the wallet facts, dedupe per transaction
// and the per-minute throttle; the wiring (receipt-only live feed, the Holder book read, no chain read per trade).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ALERT_PRESETS, describeRule, drainHeld, gate, GATE0, inRange, matchRule, matching, newRule, parseAlertSettings, parseRules, walletFacts } = await import("../lib/starknet/holderAlerts.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const T = (p = {}) => ({ txHash: "0xabc", trader: "0xA", side: "sell", time: 1000, tokenAmount: 100, valueUsd: 500, valueStrk: 4000, ...p });
const F = (p = {}) => ({ investedUsd: 1000, pnlUsd: 50, pnlPct: 5, balance: 1000, pctSupply: 0.1, holdSec: 7200, insider: false, allocation: false, desk: false, exited: false, soldAll: false, newBuyer: false, ...p });
const R = (p = {}) => newRule("r1", { name: "x", ...p });

test("ranges are inclusive at both ends; an open range always matches; a set bound never matches an unknown", () => {
  assert.equal(inRange(500, { min: 500, max: null }), true);
  assert.equal(inRange(500, { min: null, max: 500 }), true);
  assert.equal(inRange(499.99, { min: 500, max: null }), false);
  assert.equal(inRange(500.01, { min: null, max: 500 }), false);
  assert.equal(inRange(null, { min: null, max: null }), true);
  assert.equal(inRange(null, { min: 0, max: null }), false);
  assert.equal(inRange(null, { min: null, max: 0 }), false);
  assert.equal(inRange(NaN, { min: 0, max: null }), false);
});

test("side and trade size (USD or STRK)", () => {
  assert.equal(matchRule(R({ side: "sell", size: { min: 500, max: null, unit: "usd" } }), T(), F()), true);
  assert.equal(matchRule(R({ side: "buy" }), T(), F()), false);
  assert.equal(matchRule(R({ side: "either" }), T({ side: "buy" }), F()), true);
  assert.equal(matchRule(R({ size: { min: 501, max: null, unit: "usd" } }), T(), F()), false);
  assert.equal(matchRule(R({ size: { min: 4000, max: 4000, unit: "strk" } }), T(), F()), true);
  // a trade with no USD value never passes a USD size filter
  assert.equal(matchRule(R({ size: { min: 1, max: null, unit: "usd" } }), T({ valueUsd: null }), F()), false);
  // an off rule never fires
  assert.equal(matchRule(R({ on: false }), T(), F()), false);
});

test("wallet filters combine with AND; unknown figures never pass a numeric filter", () => {
  const r = R({ side: "sell", invested: { min: 100, max: null }, pnl: { min: 0, max: null, unit: "usd" }, wallet: { min: null, max: 0.5, unit: "pct" }, holdH: { min: 1, max: 24 } });
  assert.equal(matchRule(r, T(), F()), true);
  assert.equal(matchRule(r, T(), F({ pnlUsd: -1 })), false);
  assert.equal(matchRule(r, T(), F({ pnlUsd: null })), false);
  assert.equal(matchRule(r, T(), F({ investedUsd: null })), false);
  assert.equal(matchRule(r, T(), F({ pctSupply: 0.51 })), false);
  assert.equal(matchRule(r, T(), F({ holdSec: 3600 })), true); // 1 h: inclusive
  assert.equal(matchRule(r, T(), F({ holdSec: 3599 })), false);
  assert.equal(matchRule(r, T(), F({ holdSec: null })), false);
  // P&L in %
  assert.equal(matchRule(R({ pnl: { min: null, max: -10, unit: "pct" } }), T(), F({ pnlPct: -10 })), true);
});

test("tags: any of the chosen; exclude desk is its own AND", () => {
  const r = R({ tags: ["insider", "allocation"] });
  assert.equal(matchRule(r, T(), F()), false);
  assert.equal(matchRule(r, T(), F({ insider: true })), true);
  assert.equal(matchRule(r, T(), F({ allocation: true })), true);
  const nd = R({ excludeDesk: true });
  assert.equal(matchRule(nd, T(), F({ desk: true })), false);
  assert.equal(matchRule(R({ tags: ["insider"], excludeDesk: true }), T(), F({ insider: true, desk: true })), false);
  assert.deepEqual(matching([R({ id: "a", side: "sell" }), R({ id: "b", side: "buy" })], T(), F()).map((x) => x.id), ["a"]);
});

test("presets do what their names say", () => {
  const p = Object.fromEntries(ALERT_PRESETS.map((x) => [x.name, newRule("p", x.rule)]));
  assert.equal(matchRule(p["Whale sells > $500"], T({ valueUsd: 500 }), F()), true);
  assert.equal(matchRule(p["Whale sells > $500"], T({ valueUsd: 499 }), F()), false);
  assert.equal(matchRule(p["DEV or allocation wallet sells anything"], T({ valueUsd: 0.01 }), F({ allocation: true })), true);
  assert.equal(matchRule(p["New buyer > $200"], T({ side: "buy", valueUsd: 250 }), F({ newBuyer: true })), true);
  assert.equal(matchRule(p["New buyer > $200"], T({ side: "buy", valueUsd: 250 }), F()), false);
  assert.match(describeRule(p["Whale sells > $500"]), /^Sells of at least \$500$/);
});

test("wallet facts from the Holder book row: sold all, new buyer, exited hold time, unknown wallet", () => {
  const row = { balance: 100, pct: 0.01, investedUsd: 40, buys: 2, allocation: 0, since: 1000, firstBuy: 900, lastTrade: 1500 };
  const f = walletFacts(row, { totalUsd: 10, totalPct: 25 }, T({ tokenAmount: 99 }), { nowSec: 4600, insider: false, desk: true });
  assert.equal(f.soldAll, true); // 99 of a known 100 (2% slack)
  assert.equal(f.holdSec, 3600);
  assert.equal(f.pnlUsd, 10);
  assert.equal(f.desk, true);
  assert.equal(walletFacts(row, null, T({ tokenAmount: 50 }), { nowSec: 0, insider: false, desk: false }).soldAll, false);
  const ex = walletFacts({ ...row, balance: 0, exited: true, since: null }, null, T(), { nowSec: 9999, insider: false, desk: false });
  assert.equal(ex.exited, true);
  assert.equal(ex.holdSec, 600); // held 900 -> 1500 before exiting
  const fresh = walletFacts(undefined, null, T({ side: "buy" }), { nowSec: 0, insider: false, desk: false });
  assert.equal(fresh.newBuyer, true);
  assert.equal(fresh.investedUsd, null);
  assert.equal(matchRule(R({ invested: { min: 0, max: null } }), T({ side: "buy" }), fresh), false);
});

test("dedupe per transaction (any case), throttle at N a minute, '+X more' held back", () => {
  let s = GATE0, v;
  ({ s, verdict: v } = gate(s, "0xAA", 0, 2)); assert.equal(v, "show");
  ({ s, verdict: v } = gate(s, "0xaa", 1, 2)); assert.equal(v, "dup");
  ({ s, verdict: v } = gate(s, "0xbb", 2, 2)); assert.equal(v, "show");
  ({ s, verdict: v } = gate(s, "0xcc", 3, 2)); assert.equal(v, "throttled");
  ({ s, verdict: v } = gate(s, "0xdd", 4, 2)); assert.equal(v, "throttled");
  ({ s, verdict: v } = gate(s, "0xcc", 5, 2)); assert.equal(v, "dup"); // a held one is still seen
  const d = drainHeld(s);
  assert.equal(d.held, 2);
  assert.equal(d.s.held, 0);
  // a minute later the window is open again
  ({ s, verdict: v } = gate(d.s, "0xee", 60_001, 2)); assert.equal(v, "show");
});

test("stored rules and settings read back safely", () => {
  assert.deepEqual(parseRules("nope"), []);
  const [r] = parseRules(JSON.stringify([{ id: "a", name: "W", side: "sell", size: { min: 5, unit: "strk" }, tags: ["insider", "bogus"], pnl: { max: "x" } }, { name: "no id" }]));
  assert.equal(r.side, "sell");
  assert.deepEqual(r.size, { min: 5, max: null, unit: "strk" });
  assert.deepEqual(r.tags, ["insider"]);
  assert.deepEqual(r.pnl, { min: null, max: null, unit: "usd" });
  assert.equal(r.on, true);
  assert.deepEqual(parseAlertSettings(JSON.stringify({ notify: true, perMin: 500 })), { notify: true, sound: true, voice: true, perMin: 60 });
  assert.deepEqual(parseAlertSettings(null), { notify: false, sound: true, voice: true, perMin: 6 });
});

test("wiring: the receipt-only live feed and the shared Holder book read, no chain read per trade; section on the desk", () => {
  const ui = read("components/bundle/DeskAlerts.tsx");
  const chart = read("components/bundle/DeskChart.tsx");
  assert.match(chart, /useHolderAlerts\(\{ token, trades: m\.allTrades, /);
  assert.match(chart, /title="Holder alerts"/);
  assert.match(ui, /usePoll<HolderBook>\(active \? withBase\(`\/api\/starknet\/holder-book\?token=\$\{token\}`\)/);
  assert.doesNotMatch(ui, /fetch\(|rpc|starknet\.js|optimistic/i);
  assert.match(ui, /Notification\.requestPermission\(\)/);
  assert.match(ui, /if \(!seen\.current\) \{ if \(trades\.length\) seen\.current = new Set\(trades\.map\(tapeKey\)\); return; \}/, "history never alerts");
  assert.doesNotMatch(ui, /[\u{1F300}-\u{1FAFF}]/u, "no emojis");
});

test("default alerts before any save: others' buys, others' sells, new holder, others' buys above $100 (owner 2026-12-12)", async () => {
  const A = await import("../lib/starknet/holderAlerts.ts");
  const d = A.parseRules(null);
  assert.deepEqual(d.map((r) => r.name), ["Others' buys", "Others' sells", "New holder", "Others' buys above $100"]);
  assert.ok(d.every((r) => r.on && r.excludeDesk));
  assert.equal(d[3].size.min, 100);
  assert.deepEqual(A.parseRules("[]"), [], "a saved empty list stays empty: removing every alert sticks");
});

test("alert sounds: on by default, each kind different, a rule's own sound wins (owner 2026-12-12)", async () => {
  const A = await import("../lib/starknet/holderAlerts.ts");
  const S = await import("../lib/starknet/alertSounds.ts");
  assert.equal(A.parseAlertSettings(null).sound, true);
  assert.equal(A.parseAlertSettings('{"sound":false}').sound, false, "turning sound off sticks");
  const sigs = Object.values(S.SOUND_NOTES).map((n) => JSON.stringify(n));
  assert.equal(new Set(sigs).size, sigs.length, "every sound is different");
  const auto = { sound: "auto", size: { min: null } };
  assert.equal(S.holderAlertSound(auto, { side: "buy", valueUsd: 20 }), "buy");
  assert.equal(S.holderAlertSound(auto, { side: "buy", newBuyer: true, valueUsd: 20 }), "newHolder");
  assert.equal(S.holderAlertSound(auto, { side: "buy", valueUsd: 300 }), "bigBuy");
  assert.equal(S.holderAlertSound(auto, { side: "sell", valueUsd: 20 }), "sell");
  assert.equal(S.holderAlertSound(auto, { side: "sell", valueUsd: 900 }), "whaleSell");
  assert.equal(S.holderAlertSound(auto, { side: "sell", insider: true, valueUsd: 5 }), "insider");
  assert.equal(S.holderAlertSound({ sound: "zone" }, { side: "buy", valueUsd: 1 }), "zone");
  assert.deepEqual(A.parseRules(null).map((r) => r.sound), ["buy", "sell", "newHolder", "bigBuy"]);
  assert.equal(A.parseRules('[{"id":"x","sound":"bogus"}]')[0].sound, "auto");
  assert.equal(S.strkAlertSound("enter", true), "zone");
  assert.equal(S.strkAlertSound("move", false), "strkDown");
});
