// STARKPad bulk planning (lib/starknet/bulkPlan.ts): measured per-account limits, fewest-chunk planning, duplicate
// merge, exact amounts, resume from receipts, stop-on-failure reports, simulate-first halving, bad-recipient
// isolation, retries that never pay twice, and strictly in-order receipts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const P = await import("../lib/starknet/bulkPlan.ts");
const B = await import("../lib/starknet/bulkSend.ts");

const addr = (i) => "0x" + (0x1000 + i).toString(16).padStart(64, "0");
const rowsN = (n, raw = 1n) => P.keyRows(Array.from({ length: n }, (_, i) => ({ line: i + 1, to: addr(i), raw })));
const fast = { backoffMs: 1 };

test("measured limits: Argent 149 → 135, others calldata 833 → 700, unknown uses Argent's", () => {
  assert.equal(P.SN_MEASURED.argentTransfers, 149);
  assert.equal(P.SN_MEASURED.calldataCapTransfers, Math.floor((P.SN_TX_LIMITS.calldataFelts - 1) / 6));
  assert.equal(P.accountFamily("0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f"), "argent");
  assert.equal(P.accountFamily("0x540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688"), "plain");
  assert.equal(P.accountFamily(null), "unknown");
  assert.equal(P.perTxFor("argent"), 135);
  assert.equal(P.perTxFor("plain"), 700);
  assert.equal(P.perTxFor("unknown"), 135);
  assert.equal(P.perTxFor("plain", 2), 698);
  assert.ok(P.perTxFor("argent") < P.SN_MEASURED.argentTransfers && P.perTxFor("plain") < P.SN_MEASURED.calldataCapTransfers);
  assert.equal(P.perTxFor("argent", 500), 1);
  assert.ok(P.isSizeRefusal("Exceeded the maximum data length, data length: 301, max data length: 300."));
  assert.ok(P.isSizeRefusal("Exceeded the maximum number of events, number events: 1001, max number events: 1000."));
  assert.ok(!P.isSizeRefusal("u256_sub Overflow"));
});

test("chunk planning: fewest transactions, even sizes, limit edges", () => {
  assert.deepEqual(P.chunkSizes(0, 135), []);
  assert.deepEqual(P.chunkSizes(1, 135), [1]);
  assert.deepEqual(P.chunkSizes(135, 135), [135]);
  assert.deepEqual(P.chunkSizes(136, 135), [68, 68]);
  assert.deepEqual(P.chunkSizes(271, 135), [91, 90, 90]);
  assert.deepEqual(P.chunkSizes(700, 700), [700]);
  assert.deepEqual(P.chunkSizes(701, 700), [351, 350]);
  assert.deepEqual(P.chunkSizes(5, 0), [1, 1, 1, 1, 1]);
  for (const [n, per] of [[1, 1], [999, 135], [2000, 700], [149, 135]]) {
    const s = P.chunkSizes(n, per);
    assert.equal(s.reduce((a, b) => a + b, 0), n);
    assert.equal(s.length, Math.ceil(n / per));
    assert.ok(Math.max(...s) <= per && Math.max(...s) - Math.min(...s) <= 1);
  }
  assert.deepEqual(P.chunkRows([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test("duplicate merge: one transfer per address, exact bigint sums, first line kept", () => {
  const big = 123456789012345678901234567890n;
  const m = P.mergeDuplicates([{ line: 1, to: addr(1), raw: big }, { line: 2, to: addr(2), raw: 5n }, { line: 3, to: "0x" + (0x1001).toString(16), raw: 1n }]);
  assert.equal(m.merged, 1);
  assert.equal(m.rows.length, 2);
  assert.equal(m.rows[0].raw, big + 1n);
  assert.equal(m.rows[0].line, 1);
  const k = P.keyRows([{ line: 1, to: addr(1), raw: 5n }, { line: 2, to: addr(1), raw: 5n }]);
  assert.notEqual(k[0].key, k[1].key, "a row deliberately listed twice is two rows");
});

test("exact amounts: decimals never pass through a float", () => {
  assert.equal(B.toRaw("0.1", 18) + B.toRaw("0.2", 18), B.toRaw("0.3", 18));
  assert.equal(B.toRaw("12345678901234567890.123456789012345678", 18), 12345678901234567890123456789012345678n);
  assert.equal(B.toRaw("9007199254740993", 0), 9007199254740993n);
  const p = B.parseBulk(`${addr(1)} 0.000000000000000001\n${addr(2)} 0.1\n${addr(3)} 0.2`, 18);
  assert.equal(p.total, 300000000000000001n);
});

test("resume: paid recipients (from receipts) are skipped, unknown chunks block", async () => {
  const rows = rowsN(10);
  const j = { id: "x", chunks: [{ keys: rows.slice(0, 4).map((r) => r.key), hash: "0xa" }, { keys: rows.slice(4, 6).map((r) => r.key), hash: "0xb" }, { keys: rows.slice(6, 7).map((r) => r.key), hash: "0xc" }] };
  const st = { "0xa": "succeeded", "0xb": "reverted", "0xc": "pending" };
  const { paid, unknown } = await P.reconcile(j, async (h) => st[h]);
  assert.equal(paid.size, 4);
  assert.deepEqual(unknown.map((c) => c.hash), ["0xc"]);
  const sent = [];
  const r = await P.runChunks({ rows, perTx: 100, paid, send: async (c) => { sent.push(...c.map((x) => x.key)); return "0xd"; }, wait: async () => ({ state: "succeeded" }), ...fast });
  assert.equal(sent.length, 6);
  assert.ok(!sent.some((k) => paid.has(k)), "nobody already paid is sent again");
  assert.equal(r.paid.length, 10);
  assert.equal(P.runId("0x1", "0x2", rows.map((x) => x.key)), P.runId("0x01", "0x002", rows.map((x) => x.key)));
});

test("stop on failure: a reverted chunk stops the run and names who was and wasn't paid", async () => {
  const rows = rowsN(30);
  let n = 0;
  const recorded = [];
  const r = await P.runChunks({ rows, perTx: 10, send: async () => `0x${++n}`, wait: async (h) => (h === "0x2" ? { state: "reverted", reason: "boom" } : { state: "succeeded" }), record: (c) => recorded.push(c.hash), ...fast });
  assert.equal(n, 2, "nothing after the failed chunk is signed");
  assert.deepEqual(recorded, ["0x1", "0x2"], "each hash recorded before its receipt");
  assert.equal(r.paid.length, 10);
  assert.equal(r.unpaid.length, 20);
  assert.deepEqual(r.unpaid.map((x) => x.key), rows.slice(10).map((x) => x.key));
  assert.match(r.failure.reason, /reverted: boom/);
  // cancelled in the wallet
  const c = await P.runChunks({ rows, perTx: 10, send: async () => { throw new Error("User rejected request"); }, wait: async () => ({ state: "succeeded" }), ...fast });
  assert.equal(c.failure.cancelled, true);
  assert.equal(c.unpaid.length, 30);
  // no receipt: those rows are unknown (maybe paid), never counted unpaid
  const t = await P.runChunks({ rows, perTx: 10, send: async () => "0xt", wait: async () => ({ state: "timeout" }), retries: 1, ...fast });
  assert.equal(t.unknown.length, 10);
  assert.equal(t.unpaid.length, 20);
  assert.equal(t.paid.length, 0);
});

test("simulate first: a size refusal halves the chunk until it passes, and the smaller size sticks", async () => {
  const rows = rowsN(200);
  const sims = [];
  const sizes = [];
  const r = await P.runChunks({
    rows, perTx: 200,
    simulate: async (c) => { sims.push(c.length); return c.length > 60 ? { ok: false, reason: "Exceeded the maximum data length, data length: 301, max data length: 300." } : { ok: true }; },
    send: async (c) => { sizes.push(c.length); return "0x" + sizes.length; },
    wait: async () => ({ state: "succeeded" }), ...fast,
  });
  assert.deepEqual(sims.slice(0, 3), [200, 100, 50]);
  assert.ok(sizes.every((s) => s <= 60));
  assert.equal(r.paid.length, 200);
  assert.equal(sizes.length, 4);
});

test("bad recipient isolation: the one transfer the network refuses is skipped and reported, the rest go in one tx", async () => {
  const rows = rowsN(100);
  const bad = new Set([rows[37].to, rows[81].to]);
  const sent = [];
  const r = await P.runChunks({
    rows, perTx: 135,
    simulate: async (c) => (c.some((x) => bad.has(x.to)) ? { ok: false, reason: "transfer refused by recipient" } : { ok: true }),
    send: async (c) => { sent.push(c.length); return "0x1"; },
    wait: async () => ({ state: "succeeded" }), ...fast,
  });
  assert.deepEqual(sent, [98], "everyone else in ONE transaction");
  assert.deepEqual(r.rejected.map((x) => x.row.to).sort(), [...bad].sort());
  assert.match(r.rejected[0].reason, /refused/);
  assert.equal(r.paid.length, 98);
  assert.equal(r.failure, undefined);
});

test("transient errors: simulations retry; a failed send is retried only when balances show it didn't land", async () => {
  const rows = rowsN(5);
  let simCalls = 0, sends = 0;
  const r = await P.runChunks({
    rows, perTx: 10,
    simulate: async () => (++simCalls < 3 ? { ok: false, reason: "429", transient: true } : { ok: true }),
    snapshot: async () => "before",
    landed: async () => false,
    send: async () => { if (++sends === 1) throw new Error("network timeout"); return "0xok"; },
    wait: async () => ({ state: "succeeded" }), ...fast,
  });
  assert.equal(simCalls, 3);
  assert.equal(sends, 2);
  assert.equal(r.paid.length, 5);
  // the failed send landed after all: counted paid, NOT sent again
  let s2 = 0;
  const r2 = await P.runChunks({ rows, perTx: 10, snapshot: async () => 1, landed: async () => true, send: async () => { s2++; throw new Error("socket hang up"); }, wait: async () => ({ state: "succeeded" }), ...fast });
  assert.equal(s2, 1);
  assert.equal(r2.paid.length, 5);
  // can't tell: stop, the rows are unknown, never re-sent
  let s3 = 0;
  const r3 = await P.runChunks({ rows, perTx: 10, snapshot: async () => 1, landed: async () => null, send: async () => { s3++; throw new Error("socket hang up"); }, wait: async () => ({ state: "succeeded" }), ...fast });
  assert.equal(s3, 1);
  assert.equal(r3.unknown.length, 5);
  assert.equal(r3.paid.length, 0);
  // a receipt wait that times out is retried on the SAME hash, never re-sent
  let waits = 0, s4 = 0;
  const r4 = await P.runChunks({ rows, perTx: 10, send: async () => { s4++; return "0xh"; }, wait: async () => (++waits < 3 ? { state: "timeout" } : { state: "succeeded" }), ...fast });
  assert.equal(s4, 1);
  assert.equal(r4.paid.length, 5);
});

test("in-order receipts: the next chunk is signed only after the previous receipt; a balance precheck can stop it", async () => {
  const rows = rowsN(40);
  const log = [];
  await P.runChunks({
    rows, perTx: 10,
    send: async (_c, i) => { log.push(`send${i}`); return `0x${i}`; },
    wait: async (h) => { log.push(`wait-start${h}`); await new Promise((r) => setTimeout(r, 5)); log.push(`landed${h}`); return { state: "succeeded" }; },
    ...fast,
  });
  assert.deepEqual(log, ["send0", "wait-start0x0", "landed0x0", "send1", "wait-start0x1", "landed0x1", "send2", "wait-start0x2", "landed0x2", "send3", "wait-start0x3", "landed0x3"]);
  let n = 0;
  const r = await P.runChunks({ rows, perTx: 10, precheck: async () => (++n === 3 ? "not enough balance" : null), send: async () => "0x1", wait: async () => ({ state: "succeeded" }), ...fast });
  assert.equal(r.paid.length, 20);
  assert.equal(r.unpaid.length, 20);
  assert.match(r.failure.reason, /not enough balance/);
});
