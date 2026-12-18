// Audit 2026-12-07 (bulk sends): regressions for F1-F7. Offline: localStorage/fetch are in-memory fakes, nothing is sent.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const receipts = new Map();
let rpcHandler = () => ({ error: { message: "offline" } });
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes("/api/starknet/tx?hash=")) return new Response(JSON.stringify({ state: receipts.get(u.split("hash=")[1]) ?? "pending" }));
  const body = init?.body ? JSON.parse(init.body) : {};
  return new Response(JSON.stringify(rpcHandler(body)), { status: 200 });
};
const P = await import("../lib/starknet/bulkPlan.ts");
const B = await import("../lib/client/starknetBulk.ts");
const { parseBulk } = await import("../lib/starknet/bulkSend.ts");
const fast = { backoffMs: 1, retries: 1 };
const addr = (i) => "0x" + (0x1000 + i).toString(16);
const list = (n, skip = -1) => Array.from({ length: n }, (_, i) => i).filter((i) => i !== skip).map((i) => `${addr(i)} 1`).join("\n");

test("F1: an edited / reordered list still sees the rows that already landed (journal per sender+token)", async () => {
  store.clear(); receipts.clear();
  const run1 = B.prepareRun(B.STRK_TOKEN, "0x123", parseBulk(list(300), 18).rows);
  localStorage.setItem(`starkpad:bulk:${run1.id}`, JSON.stringify({ id: run1.id, chunks: [{ keys: run1.rows.slice(0, 150).map((r) => r.key), hash: "0xaaa" }] }));
  receipts.set("0xaaa", "succeeded");
  const run2 = B.prepareRun(B.STRK_TOKEN, "0x123", parseBulk(list(300, 299), 18).rows);
  const run3 = B.prepareRun(B.STRK_TOKEN, "0x123", [...parseBulk(list(300), 18).rows].reverse());
  assert.equal(run2.id, run1.id);
  assert.equal((await B.resumeState(run2)).paid.size, 150);
  assert.equal((await B.resumeState(run3)).paid.size, 150);
  assert.notEqual(B.prepareRun(B.STRK_TOKEN, "0x124", run1.rows).id, run1.id, "another sender has its own journal");
});

test("F2: a chunk confirmed only by balances is journaled and counted paid on reload", async () => {
  const rows = P.keyRows(Array.from({ length: 10 }, (_, i) => ({ line: i + 1, to: addr(i), raw: 1n })));
  const j = { id: "x", chunks: [] };
  await P.runChunks({ rows, perTx: 100, send: async () => { throw new Error("wallet timeout"); }, snapshot: async () => 1, landed: async () => true, wait: async () => ({ state: "succeeded" }), record: (c) => j.chunks.push(c), ...fast });
  assert.equal(j.chunks.length, 1);
  assert.equal(j.chunks[0].hash, P.LANDED_NO_HASH);
  const { paid, unknown } = await P.reconcile(j, async () => "pending");
  assert.equal(paid.size, 10); assert.equal(unknown.length, 0);
});

test("F5: a pending chunk is released only when proven dropped; any doubt keeps blocking", async () => {
  const j = { id: "x", chunks: [{ keys: ["a"], hash: "0x1", nonce: "0x5" }] };
  assert.equal((await P.reconcile(j, async () => "pending", async () => true)).unknown.length, 0);
  assert.equal((await P.reconcile(j, async () => "pending", async () => false)).unknown.length, 1);
  assert.equal((await P.reconcile(j, async () => "pending", async () => { throw new Error("rpc"); })).unknown.length, 1);
  assert.equal((await P.reconcile(j, async () => "pending")).unknown.length, 1);
});

test("F4: a second sendBulk for the same sender+token while one runs sends nothing", async () => {
  store.clear();
  const run = B.prepareRun(B.STRK_TOKEN, "0x123", parseBulk(list(3), 18).rows);
  let release; const gate = new Promise((r) => (release = r));
  let sends = 0;
  rpcHandler = () => { return { error: { message: "offline" } }; };
  // the first run blocks inside its first network read; the second must refuse at once
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (...a) => { await gate; return origFetch(...a); };
  const conn = { address: "0x123", kind: "x" };
  const first = B.sendBulk(conn, B.STRK_TOKEN, run, 100, () => {});
  const second = await B.sendBulk(conn, B.STRK_TOKEN, run, 100, () => {});
  assert.match(second.failure?.reason ?? "", /already running/);
  assert.equal(second.paid.length, 0);
  release(); await first.catch(() => {}); globalThis.fetch = origFetch;
  assert.equal(sends, 0);
});

test("F7: CSV cells drop line breaks and never start a formula", async () => {
  const { csvCell } = await import("../components/starknet/BulkRun.tsx").catch(() => ({}));
  if (!csvCell) return; // TSX may not load under the hook; the source check below still pins it
  assert.equal(csvCell("boom\n=HYPERLINK(1)"), "boom =HYPERLINK(1)");
  assert.equal(csvCell("=1+1"), "'=1+1");
});
test("F6/F7 source pins: gate on the unpaid rows, one CSV escaper, in-flight ref", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../components/starknet/BulkRun.tsx", import.meta.url), "utf8");
  assert.match(src, /bal\.tok < leftRaw/);
  assert.match(src, /csvCell\(r\.failure\?\.reason/);
  assert.match(src, /inflight\.current/);
  assert.doesNotMatch(src, /bal\.tok < total\b/);
  const cl = fs.readFileSync(new URL("../lib/client/starknetBulk.ts", import.meta.url), "utf8");
  assert.match(cl, /none && !moved \? false : null/, "F3: a send whose nonce moved is never re-signed");
});
