// Bundle desk alerts by Web Push while the tab is closed (lib/starknet/deskPush.ts): the server's evaluator runs the
// tab's own rules (holder rules + STRK alerts), one push per transaction (dedupe), the per-minute cap with one "+X more",
// the first look at a tape is history, the book is the one BEFORE the new trades, an open tab silences the server, and
// the server pass reads stored data only (no chain read, no stream).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/starknet/deskPush.ts");
const { newRule, GATE0 } = await import("../lib/starknet/holderAlerts.ts");
const { newStrkAlert } = await import("../lib/starknet/strkAlerts.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const TOKEN = "0xabc";
const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const tr = (p = {}) => ({ txHash: "0x1", trader: "0xa1", side: "buy", time: 1_000, tokenAmount: 100, quoteAmount: 50, valueUsd: 10, priceUsd: 0.1, ...p });
const ev = (p = {}) => ({ token: TOKEN, rules: [newRule("r", { name: "Any trade" })], trades: [], rows: new Map(), priceUsd: 0.1, devs: new Set(), mine: new Set(), gate: GATE0, perMin: 6, nowMs: 2_000_000, base: "/launchpad", ...p });

test("the first look at a tape is history; later looks return only the new rows", () => {
  const a = [tr({ txHash: "0x1" }), tr({ txHash: "0x2" })];
  const first = P.freshTrades(null, a);
  assert.equal(first.fresh.length, 0);
  const next = P.freshTrades(first.keys, [...a, tr({ txHash: "0x3" })]);
  assert.deepEqual(next.fresh.map((t) => t.txHash), ["0x3"]);
  assert.equal(P.freshTrades(next.keys, [...a, tr({ txHash: "0x3" })]).fresh.length, 0);
  // two wallets with equal legs in one bundle tx are two rows (the tape key carries the wallet)
  assert.equal(P.freshTrades(next.keys, [...a, tr({ txHash: "0x3" }), tr({ txHash: "0x3", trader: "0xa2" })]).fresh.length, 1);
});

test("legs of one wallet in one tx merge; STRK side from the pool, else USD / STRK price", () => {
  const g = P.groupTrades([
    tr({ txHash: "0x9", pool: `${STRK}:${TOKEN}:1:2`, quoteAmount: 40, valueUsd: 4 }),
    tr({ txHash: "0x9", pool: `${STRK}:${TOKEN}:1:2`, quoteAmount: 60, valueUsd: 6 }),
    tr({ txHash: "0x8", trader: "0xb", pool: "0xeth:0xabc:1:2", valueUsd: 20 }),
  ], false, 0.5);
  assert.equal(g.length, 2);
  const m = g.find((x) => x.txHash === "0x9");
  assert.equal(m.tokenAmount, 200); assert.equal(m.valueUsd, 10); assert.equal(m.valueStrk, 100);
  assert.equal(g.find((x) => x.txHash === "0x8").valueStrk, 40);
});

test("one push per matching transaction, the tab's text, linked to the desk; no match = no push", () => {
  const trades = P.groupTrades([tr({ txHash: "0xaa", valueUsd: 250 })], false, 0);
  const r = P.holderPushes(ev({ trades, rules: [newRule("r", { name: "Others' buys above $100", side: "buy", size: { min: 100, max: null, unit: "usd" } })] }));
  assert.equal(r.pushes.length, 1);
  assert.match(r.pushes[0].body, /^Others' buys above \$100: 0xa1\S* bought \$250/);
  assert.equal(r.pushes[0].title, "STARKPad holder alert");
  assert.equal(r.pushes[0].url, "/launchpad/bundle?chain=starknet&token=0xabc");
  assert.equal(r.pushes[0].tag, "0xaa");
  const none = P.holderPushes(ev({ trades, rules: [newRule("r", { side: "sell" })] }));
  assert.equal(none.pushes.length, 0);
  assert.equal(P.holderPushes(ev({ trades, rules: [newRule("r", { on: false })] })).pushes.length, 0);
});

test("dedupe: the same transaction never pushes twice (two wallets in one tx = one push, +N wallets)", () => {
  const trades = P.groupTrades([tr({ txHash: "0xbb", trader: "0xa1", valueUsd: 5 }), tr({ txHash: "0xbb", trader: "0xa2", valueUsd: 50 })], false, 0);
  const a = P.holderPushes(ev({ trades }));
  assert.equal(a.pushes.length, 1);
  assert.match(a.pushes[0].body, /0xa2\S* bought \$50(\.00)? \(\+1 wallets in this tx\)/);
  const b = P.holderPushes(ev({ trades, gate: a.gate, nowMs: 2_000_500 }));
  assert.equal(b.pushes.length, 0);
});

test("per-minute cap: past perMin the rest are held, then one '+X more' push once the minute passed", () => {
  const trades = P.groupTrades(Array.from({ length: 5 }, (_, i) => tr({ txHash: `0x${i + 10}`, trader: `0xc${i}` })), false, 0);
  const r = P.holderPushes(ev({ trades, perMin: 2 }));
  assert.equal(r.pushes.length, 2);
  assert.equal(r.throttled, 3);
  const h = P.heldPush(r.gate, "/launchpad");
  assert.match(h.push.body, /^\+3 more holder alerts in the last minute/);
  assert.equal(P.heldPush(h.gate, "/launchpad").push, null);
  // a minute later the cap is free again
  const later = P.holderPushes(ev({ trades: P.groupTrades([tr({ txHash: "0xff" })], false, 0), perMin: 2, gate: h.gate, nowMs: 2_000_000 + 61_000 }));
  assert.equal(later.pushes.length, 1);
});

test("the tab's context counts: DEV wallets for the insider tag, our desk wallets excluded", () => {
  const trades = P.groupTrades([tr({ txHash: "0xd1", trader: "0x0d", side: "sell" })], false, 0);
  const insider = [newRule("r", { name: "DEV sells", side: "sell", tags: ["insider"] })];
  assert.equal(P.holderPushes(ev({ trades, rules: insider })).pushes.length, 0);
  assert.equal(P.holderPushes(ev({ trades, rules: insider, devs: new Set(["0xd"]) })).pushes.length, 1);
  const others = [newRule("r", { excludeDesk: true })];
  assert.equal(P.holderPushes(ev({ trades, rules: others, mine: new Set(["0xd"]) })).pushes.length, 0);
});

test("facts come from the book BEFORE the new trades: a first buy is a new holder, selling the whole bag is 'sold all'", () => {
  const history = [tr({ txHash: "0x01", trader: "0xe1", side: "buy", tokenAmount: 1000, valueUsd: 100, time: 100 })];
  const rows = P.tapeRows(history, 1_000_000, false);
  const sell = P.groupTrades([tr({ txHash: "0x02", trader: "0xe1", side: "sell", tokenAmount: 1000, valueUsd: 150, time: 200 })], false, 0);
  const soldAll = [newRule("r", { name: "Sold all", side: "sell", tags: ["soldAll"] })];
  assert.equal(P.holderPushes(ev({ trades: sell, rows, rules: soldAll })).pushes.length, 1);
  const half = P.groupTrades([tr({ txHash: "0x03", trader: "0xe1", side: "sell", tokenAmount: 400, time: 200 })], false, 0);
  assert.equal(P.holderPushes(ev({ trades: half, rows, rules: soldAll })).pushes.length, 0);
  const fresh = P.groupTrades([tr({ txHash: "0x04", trader: "0xe2", side: "buy", time: 300 })], false, 0);
  const newHolder = [newRule("r", { side: "buy", tags: ["newBuyer"] })];
  assert.equal(P.holderPushes(ev({ trades: fresh, rows, rules: newHolder })).pushes.length, 1);
  const again = P.groupTrades([tr({ txHash: "0x05", trader: "0xe1", side: "buy", time: 300 })], false, 0);
  assert.equal(P.holderPushes(ev({ trades: again, rows, rules: newHolder })).pushes.length, 0);
  // invested filter reads the book (unknown never matches a set bound)
  const inv = [newRule("r", { invested: { min: 50, max: null } })];
  assert.equal(P.holderPushes(ev({ trades: again, rows, rules: inv })).pushes.length, 1);
  assert.equal(P.holderPushes(ev({ trades: fresh, rows, rules: inv })).pushes.length, 0);
});

test("STRK alerts: fire on the crossing, a one-shot stays spent (also across ticks via the fired state), unknown never fires", () => {
  const a = [newStrkAlert("s1", { kind: "crossUp", lo: 0.1, name: "Breakout" })];
  const r = P.strkPushes(a, 0.09, 0.11, [], 5_000, "/launchpad");
  assert.equal(r.pushes.length, 1);
  assert.match(r.pushes[0].body, /^Breakout: STRK goes above \$0\.1.* \(now \$0\.11/);
  assert.equal(r.fired.s1.done, true);
  const after = P.withFired(a, r.fired);
  assert.equal(P.strkPushes(after, 0.09, 0.12, [], 9_000, "").pushes.length, 0);
  assert.equal(P.strkPushes(a, 0.09, null, [], 5_000, "").pushes.length, 0);
  assert.equal(P.strkPushes(a, null, 0.11, [], 5_000, "").pushes.length, 0);
  // repeating: cooldown honoured
  const rep = [newStrkAlert("s2", { kind: "crossDown", lo: 0.1, repeat: true, cooldownMin: 5 })];
  const f1 = P.strkPushes(rep, 0.11, 0.09, [], 0, "");
  assert.equal(f1.pushes.length, 1);
  assert.equal(P.strkPushes(P.withFired(rep, f1.fired), 0.11, 0.09, [], 60_000, "").pushes.length, 0);
  assert.equal(P.strkPushes(P.withFired(rep, f1.fired), 0.11, 0.09, [], 301_000, "").pushes.length, 1);
});

test("which tokens a wallet's pass watches: saved rules win, a desk-opened token uses the defaults, all-off is skipped", () => {
  const rec = P.parseDeskPushRecord({ tokens: { "0xaa": { devs: [], mine: [], at: 1 }, "0xbb": { devs: [], mine: [], at: 1 }, "bad": {} } });
  assert.deepEqual(Object.keys(rec.tokens).sort(), ["0xaa", "0xbb"]);
  const w = P.watchedTokens({ "0xbb": [newRule("x", { on: false })], "0xcc": [newRule("y")] }, rec);
  assert.deepEqual([...w.keys()].sort(), ["0xaa", "0xcc"]);
  assert.equal(w.get("0xaa").length, 4); // the desk's default rules
});

test("the tab's context: cleaned, capped, written only when it changed", () => {
  const r0 = P.parseDeskPushRecord(null);
  const a = P.mergeDeskPushCtx(r0, "0xAA", ["0x1", "junk", "0x1"], ["0x2"], 1000);
  assert.equal(a.changed, true);
  assert.deepEqual(a.rec.tokens["0xaa"].devs, ["0x1"]);
  assert.equal(P.mergeDeskPushCtx(a.rec, "0xaa", ["0x1"], ["0x2"], 2000).changed, false);
  assert.equal(P.mergeDeskPushCtx(a.rec, "0xaa", ["0x1", "0x3"], ["0x2"], 2000).changed, true);
  assert.equal(P.mergeDeskPushCtx(a.rec, "not a token", [], [], 2000).changed, false);
  let rec = r0;
  for (let i = 0; i < 30; i++) rec = P.mergeDeskPushCtx(rec, `0x${(i + 1).toString(16)}`, [], [], i).rec;
  assert.equal(Object.keys(rec.tokens).length, P.DESK_PUSH_MAX_TOKENS);
});

test("an open desk tab silences the server for its wallet (no double alert)", () => {
  assert.equal(P.tabOpen(10_000 + P.DESK_PUSH_ALIVE_MS, 10_000), true);
  assert.equal(P.tabOpen(9_999, 10_000), false);
  assert.equal(P.tabOpen(null, 10_000), false);
  assert.ok(P.DESK_PUSH_ALIVE_MS > P.DESK_PUSH_HEARTBEAT_MS * 2);
  const srv = read("lib/server/starknet/deskPush.ts");
  assert.match(srv, /if \(w\.open\) \{ stats\.quiet/);
  for (const f of ["components/bundle/DeskAlerts.tsx", "components/bundle/StrkAlerts.tsx"]) assert.match(read(f), /useDeskPushPresence\(/);
  const cli = read("lib/client/deskPush.ts");
  assert.match(cli, /pagehide/);
  assert.match(cli, /action: "bye" \}, true\)/); // keepalive on close
});

test("the server pass reads stored data only: no chain read, no stream, no holder scan; tick behind the internal secret and the flag", () => {
  const srv = read("lib/server/starknet/deskPush.ts");
  const imports = srv.split("\n").filter((l) => l.startsWith("import"));
  assert.ok(imports.some((l) => /snStoredActivity, snStoredBook/.test(l)));
  for (const bad of [/holderBook/, /scanHolders/, /provider/i, /\bwatch\b/, /rpc/i, /terminalLiveAnswer/]) assert.ok(!imports.some((l) => bad.test(l)), `imports ${bad}`);
  const route = read("app/api/starknet/desk-push/route.ts");
  assert.match(route, /sameSecret\(req\.headers\.get\("x-internal-tick"\)/);
  assert.match(route, /if \(!deskPushOn\(\)\)/);
  assert.match(read("lib/server/starknet/deskPushBoot.ts"), /STARKPAD_DESK_PUSH !== "1"/);
  // the order alerts' devices are a separate list (sendPush default unchanged)
  const push = read("lib/server/push/push.ts");
  assert.match(push, /const subsKey = \(a: string, list = "v1"\)/);
});
