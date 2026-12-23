// lib/inkpad/swap/receipt.ts: what became of a transaction that was sent. Nodes made up here; time is played.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { carriedFor, firstReceipt, GIVE_UP_MS, isNotSeenYet, landed, moved, pace } = await import("../lib/inkpad/swap/receipt.ts");

const HASH = `0x${"ab".repeat(32)}`, ME = "0x1111111111111111111111111111111111111111", ROUTER = "0x112908dac86e20e7241b0927479ea3bf935d1fa0", TOKEN = "0x27a9165a216545191ae86caaa7eb2fd9e51a3ca4";
const word = (a) => `0x${a.slice(2).padStart(64, "0")}`, TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const raw = (o = {}) => ({ transactionHash: HASH, status: "0x1", blockNumber: "0x10", from: ME, to: ROUTER, gasUsed: "0x5208", logs: [], ...o });

/** A clock that only moves when somebody waits, and nodes that answer by it. */
function world(answers) {
  let t = 0; const waiting = [], asked = {};
  const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const pause = (ms) => new Promise((r) => waiting.push({ at: t + ms, r }));
  const run = async (p, max = 400_000) => {
    let done = false, out; p.then((v) => { done = true; out = { v }; }, (e) => { done = true; out = { e }; });
    for (await tick(); !done && t < max; await tick()) { waiting.sort((a, b) => a.at - b.at); const n = waiting.shift(); if (!n) break; t = Math.max(t, n.at); n.r(); }
    return { ...out, at: t, done };
  };
  const nodes = Object.entries(answers).map(([name, f]) => ({ name, everyMs: 100, ask: async (method, params) => { (asked[name] ??= []).push(method); return f(t, method, params); } }));
  return { nodes, pause, run, asked, now: () => t };
}

test("the first node that has it decides, and nobody is asked again", async () => {
  const w = world({ early: (t) => (t >= 300 ? raw() : null), late: (t) => (t >= 900 ? raw() : null) });
  const r = await w.run(firstReceipt(HASH, w.nodes, w));
  assert.equal(r.v.status, "success"); assert.equal(r.v.blockNumber, 16n); assert.equal(r.v.gasUsed, 21000n);
  assert.ok(r.at >= 300 && r.at < 420, `${r.at} ms`);
  const n = w.asked.early.length + w.asked.late.length;
  await w.run(w.pause(3_000)); // (time goes on)
  assert.equal(w.asked.early.length + w.asked.late.length, n);
});

test("a line that breaks is not a failed trade: it is asked again, and the receipt is found when the line is back", async () => {
  const down = (t) => { if (t > 150 && t < 9_000) throw new TypeError("Failed to fetch"); return t >= 1_000 ? raw() : null; };
  const w = world({ a: down, b: down });
  const r = await w.run(firstReceipt(HASH, w.nodes, w));
  assert.equal(r.v?.status, "success"); assert.ok(r.at < 11_500, `${r.at} ms`);
  assert.ok(w.asked.a.length < 25, `a node that breaks is given room (${w.asked.a.length} questions in 9 s)`);
});

test("one node that lies or talks of something else changes nothing", async () => {
  const w = world({ other: () => raw({ transactionHash: `0x${"cd".repeat(32)}` }), half: () => ({ transactionHash: HASH, blockNumber: "0x10" }), good: (t) => (t >= 500 ? raw({ status: "0x0" }) : null) });
  const r = await w.run(firstReceipt(HASH, w.nodes, w));
  assert.equal(r.v.status, "reverted"); assert.ok(r.at >= 500);
});

test("nobody ever has it: said as what it is, not as a failure, and not for ever", async () => {
  const w = world({ a: () => null, b: () => { throw new Error("x"); } });
  const r = await w.run(firstReceipt(HASH, w.nodes, w));
  assert.ok(isNotSeenYet(r.e)); assert.equal(r.e.hash, HASH); assert.equal(r.e.replaced, false);
  assert.ok(r.at >= GIVE_UP_MS && r.at < GIVE_UP_MS + 3_000, `${r.at}`);
  assert.ok(w.asked.a.length < 170, `${w.asked.a.length} questions in two minutes`);
});

test("its place was taken by another transaction of the wallet: told, instead of two minutes of waiting", async () => {
  const w = world({ a: (t, m) => (m === "eth_getTransactionCount" ? (t > 3_000 ? "0x8" : "0x7") : null) });
  const r = await w.run(firstReceipt(HASH, w.nodes, { ...w, from: ME, nonce: 7 }));
  assert.ok(isNotSeenYet(r.e)); assert.equal(r.e.replaced, true); assert.ok(r.at < 20_000, `${r.at}`);
  // its own number used, and the receipt a moment behind: no false alarm
  const v = world({ a: (t, m) => (m === "eth_getTransactionCount" ? "0x8" : t > 7_000 ? raw() : null) });
  assert.equal((await v.run(firstReceipt(HASH, v.nodes, { ...v, from: ME, nonce: 7 }))).v.status, "success");
});

test("asked quickly at first, then less and less", () => {
  assert.deepEqual([0, 5_999, 6_000, 20_000, 60_000].map((t) => pace(120, t)), [120, 120, 400, 1_000, 2_500]);
});

const log = (from, to, n, address = TOKEN) => ({ address, topics: [TRANSFER, word(from), word(to)], data: `0x${n.toString(16).padStart(64, "0")}` });
test("what landed is what was asked for: the plain case, and a smart account's, which somebody else carries", () => {
  const r = (o) => ({ status: "success", from: ME, to: ROUTER, logs: [], ...o });
  landed(r({}), HASH, ME, ROUTER, () => false);
  const carried = r({ from: "0x4337000000000000000000000000000000000001", to: "0x0000000071727de22e5e9d8baf0edac6f37da032", logs: [log(ROUTER, ME, 500n)] });
  landed(carried, HASH, ME, ROUTER, (x) => moved(x, TOKEN, ME).got > 0n);
  assert.throws(() => landed({ ...carried, logs: [] }, HASH, ME, ROUTER, (x) => moved(x, TOKEN, ME).got > 0n), /did not happen/);
  // the carrier's own word: this wallet's part of the bundle failed, although the bundle itself landed
  const verdict = (ok, who = ME) => ({ address: "0x0000000071727de22e5e9d8baf0edac6f37da032", topics: ["0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f", word(ROUTER), word(who), word(TOKEN)], data: `0x${[5, ok ? 1 : 0, 9, 9].map((n) => n.toString(16).padStart(64, "0")).join("")}` });
  assert.equal(carriedFor({ logs: [log(ROUTER, ME, 5n), verdict(true)] }, ME), true);
  assert.equal(carriedFor({ logs: [log(ROUTER, ME, 5n), verdict(false)] }, ME), false);
  assert.equal(carriedFor({ logs: [log(ROUTER, ME, 5n), verdict(false, TOKEN)] }, ME), true, "somebody else's part of the bundle is not ours");
  assert.equal(carriedFor({ logs: [verdict(true)] }, ME), false, "nothing but the carrier speaks of the wallet: nothing was done");
  assert.throws(() => landed(r({ status: "reverted" }), HASH, ME, ROUTER, () => true, "The price moved."), /The price moved\./);
});

test("the tokens a wallet got and gave, from the transaction's own events", () => {
  const logs = [log(ROUTER, ME, 500n), log(ME, ROUTER, 20n), log(ROUTER, ROUTER, 9n), log(ROUTER, ME, 7n, ROUTER), { address: TOKEN, topics: [TRANSFER], data: "0x" }];
  assert.deepEqual(moved({ logs }, TOKEN, ME), { got: 500n, gave: 20n });
});
