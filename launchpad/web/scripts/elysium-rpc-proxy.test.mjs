import assert from "node:assert/strict";
import { test } from "node:test";
import { forward, refuse, UPSTREAM_BATCH } from "../lib/elysium/rpcProxy.ts";

// a stand-in node: answers every item with its own method name, records each upstream call
function node({ reorder = false, drop = -1 } = {}) {
  const calls = [];
  const post = async (_url, body) => {
    calls.push(body);
    if (!Array.isArray(body)) return { jsonrpc: "2.0", id: body.id, result: body.method };
    let out = body.filter((_, i) => i !== drop).map((b) => ({ jsonrpc: "2.0", id: b.id, result: b.method }));
    if (reorder) out = out.reverse();
    return out;
  };
  return { calls, post };
}

test("single reads pass and keep the caller's id", async () => {
  const n = node();
  assert.deepEqual(await forward({ jsonrpc: "2.0", id: "a", method: "eth_chainId" }, n.post), { jsonrpc: "2.0", id: "a", result: "eth_chainId" });
  assert.deepEqual(n.calls[0].params, []);
});

test("methods outside the read list are refused without an upstream call", async () => {
  const n = node();
  for (const method of ["debug_traceTransaction", "eth_sign", "eth_sendTransaction", "admin_peers", "eth_accounts"]) {
    const r = await forward({ jsonrpc: "2.0", id: 1, method, params: [] }, n.post);
    assert.equal(r.error.code, -32601, method);
  }
  assert.equal(n.calls.length, 0);
});

test("a signed send passes alone, never inside a batch", async () => {
  const n = node();
  const r = await forward({ jsonrpc: "2.0", id: 7, method: "eth_sendRawTransaction", params: ["0x02f8"] }, n.post);
  assert.equal(r.result, "eth_sendRawTransaction");
  const b = await forward([{ id: 1, method: "eth_chainId" }, { id: 2, method: "eth_sendRawTransaction", params: ["0x02f8"] }], n.post);
  assert.equal(b[1].error.code, -32600);
  assert.equal(b[0].result, "eth_chainId");
  assert.equal((await forward({ id: 3, method: "eth_sendRawTransaction", params: ["nothex"] }, n.post)).error.code, -32602);
});

test("getLogs over 10,000 blocks is refused here; tags pass", async () => {
  const n = node();
  const wide = await forward({ id: 1, method: "eth_getLogs", params: [{ fromBlock: "0x0", toBlock: "0x2710" }] }, n.post); // 10,001 blocks
  assert.equal(wide.error.code, -32005);
  const ok = await forward({ id: 2, method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x2710" }] }, n.post); // 10,000
  assert.equal(ok.result, "eth_getLogs");
  assert.equal((await forward({ id: 3, method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "latest" }] }, n.post)).result, "eth_getLogs");
});

test("batches go upstream in chunks of 20 and come back in the caller's order, even reordered", async () => {
  const n = node({ reorder: true });
  const items = Array.from({ length: 45 }, (_, i) => ({ jsonrpc: "2.0", id: `x${i}`, method: i % 2 ? "eth_blockNumber" : "eth_chainId" }));
  const out = await forward(items, n.post);
  assert.equal(n.calls.length, Math.ceil(45 / UPSTREAM_BATCH));
  assert.ok(n.calls.every((c) => c.length <= UPSTREAM_BATCH));
  out.forEach((a, i) => { assert.equal(a.id, `x${i}`); assert.equal(a.result, items[i].method); });
});

test("an item the node drops gets its own error, not a neighbour's answer", async () => {
  const n = node({ drop: 1 });
  const out = await forward([{ id: 10, method: "eth_chainId" }, { id: 11, method: "eth_blockNumber" }, { id: 12, method: "eth_gasPrice" }], n.post);
  assert.equal(out[0].result, "eth_chainId");
  assert.equal(out[1].error.code, -32603);
  assert.equal(out[2].result, "eth_gasPrice");
});

test("empty, oversized and malformed batches are refused", async () => {
  const n = node();
  assert.equal((await forward([], n.post)).error.code, -32600);
  assert.equal((await forward(Array.from({ length: 101 }, () => ({ id: 1, method: "eth_chainId" })), n.post)).error.code, -32600);
  assert.equal(refuse({ id: 1, method: "eth_call", params: "x" }, false).error.code, -32602);
  assert.equal(refuse(null, false).error.code, -32600);
  assert.equal(n.calls.length, 0);
});

test("a send goes to the relayer first; the read node only when the relayer does not answer", async () => {
  const { NotDelivered } = await import("../lib/elysium/rpcProxy.ts");
  const seen = [];
  const post = async (url, body) => { seen.push(url); if (url === "https://relay.test") throw new NotDelivered("down"); return { jsonrpc: "2.0", id: body.id, result: url }; };
  const r = await forward({ id: 1, method: "eth_sendRawTransaction", params: ["0x02f8"] }, post, "https://read.test", ["https://relay.test", "https://read.test"]);
  assert.equal(r.result, "https://read.test");
  assert.deepEqual(seen, ["https://relay.test", "https://read.test"]);
  // a relayer's refusal is its answer: not retried elsewhere (no double post)
  const seen2 = [];
  const refusing = async (url, body) => { seen2.push(url); return { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "Not enough HYPE" } }; };
  const r2 = await forward({ id: 2, method: "eth_sendRawTransaction", params: ["0x02f8"] }, refusing, "https://read.test", ["https://relay.test", "https://read.test"]);
  assert.equal(r2.error.message, "Not enough HYPE");
  assert.deepEqual(seen2, ["https://relay.test"]);
  // reads never touch the relayer
  const seen3 = [];
  await forward({ id: 3, method: "eth_chainId" }, async (url, body) => { seen3.push(url); return { jsonrpc: "2.0", id: body.id, result: "0x1863d" }; }, "https://read.test", ["https://relay.test"]);
  assert.deepEqual(seen3, ["https://read.test"]);
});

test("review 2026-11-03: a relayer that only QUEUED a send (needs-post) hands it to the next; a timeout never does", async () => {
  const { NotDelivered } = await import("../lib/elysium/rpcProxy.ts");
  const seen = [];
  const post = async (url, body) => { seen.push(url); return { jsonrpc: "2.0", id: body.id, result: "0x" + "ab".repeat(32) }; };
  const r = await forward({ id: 1, method: "eth_sendRawTransaction", params: ["0x02f8"] }, post, "https://read.test", ["https://relay.test/rpc", "https://read.test"], async () => "needs-post");
  assert.deepEqual(seen, ["https://relay.test/rpc", "https://read.test"]);
  assert.equal(r.id, 1);
  // delivered: stays with the relayer
  const seen1 = [];
  await forward({ id: 1, method: "eth_sendRawTransaction", params: ["0x02f8"] }, async (u, b) => { seen1.push(u); return { jsonrpc: "2.0", id: b.id, result: "0x" + "ab".repeat(32) }; }, "https://read.test", ["https://relay.test/rpc", "https://read.test"], async () => "posted");
  assert.deepEqual(seen1, ["https://relay.test/rpc"]);
  // a timeout (may be delivered): no second post, an error the wallet shows
  const seen2 = [];
  const t = await forward({ id: 2, method: "eth_sendRawTransaction", params: ["0x02f8"] }, async (u) => { seen2.push(u); throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); }, "https://read.test", ["https://relay.test/rpc", "https://read.test"]);
  assert.deepEqual(seen2, ["https://relay.test/rpc"]);
  assert.equal(t.error.code, -32603);
  // never reached it: the next one
  const seen3 = [];
  await forward({ id: 3, method: "eth_sendRawTransaction", params: ["0x02f8"] }, async (u, b) => { seen3.push(u); if (u.includes("relay")) throw new NotDelivered("ECONNREFUSED"); return { jsonrpc: "2.0", id: b.id, result: "0x1" }; }, "https://read.test", ["https://relay.test/rpc", "https://read.test"]);
  assert.deepEqual(seen3, ["https://relay.test/rpc", "https://read.test"]);
});

test("review 2026-11-03: batch chunks go upstream in parallel (at most 3 at once)", async () => {
  let live = 0, peak = 0;
  const post = async (_u, body) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 30)); live--; return body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: b.method })); };
  const items = Array.from({ length: 100 }, (_, i) => ({ id: i, method: "eth_chainId" }));
  const out = await forward(items, post);
  assert.equal(peak, 3);
  out.forEach((a, i) => assert.equal(a.id, i));
});

// ---- a lagging backend behind the read node (measured 2026-11-03: block 136,666 / 217,762 vs ~305,000) ----
import { withFreshHead, pinItem } from "../lib/elysium/rpcProxy.ts";
function twoNodes(laggingEvery = 2) {
  let n = 0; const seen = [];
  const FRESH = 305000, LAG = 217762;
  const post = async (_url, body) => {
    const lag = ++n % laggingEvery === 0;
    const head = lag ? LAG : FRESH;
    const one = (it) => {
      seen.push({ lag, it });
      if (it.method === "eth_blockNumber") return { jsonrpc: "2.0", id: it.id, result: "0x" + head.toString(16) };
      const tag = it.params?.[1];
      if (typeof tag === "string" && tag.startsWith("0x") && Number(BigInt(tag)) > head) return { jsonrpc: "2.0", id: it.id, error: { code: -32000, message: "header not found" } };
      return { jsonrpc: "2.0", id: it.id, result: lag ? "0x" : "0x6080" }; // the lagging node has no code yet
    };
    return Array.isArray(body) ? body.map(one) : one(body);
  };
  return { post, seen };
}

test("state reads are pinned to the highest head seen; a lagging node's answer is asked again", async () => {
  const { post, seen } = twoNodes(2);
  const st = { head: 0, at: 0 };
  const fresh = withFreshHead(post, st, 2_000, 6);
  for (let i = 0; i < 6; i++) {
    const r = await forward({ id: i, method: "eth_getCode", params: ["0x24b5bCB1791e5f5356e4F4C614F5731820373FBC", "latest"] }, fresh);
    assert.equal(r.result, "0x6080", `read ${i} came from the fresh node`);
  }
  assert.equal(st.head, 305000);
  assert.ok(seen.some((x) => x.it.method === "eth_getCode" && x.it.params[1] === "0x" + (305000).toString(16)), "pinned to the head");
});

test("a lagging eth_blockNumber never lowers the head and is asked again", async () => {
  const { post } = twoNodes(2);
  const st = { head: 0, at: 0 };
  const fresh = withFreshHead(post, st);
  for (let i = 0; i < 5; i++) assert.equal(Number(BigInt((await forward({ id: i, method: "eth_blockNumber" }, fresh)).result)), 305000);
});

test("batches are pinned item by item; sends pass untouched; explicit block numbers are kept", async () => {
  assert.deepEqual(pinItem({ method: "eth_getBalance", params: ["0xab"] }, 255).params, ["0xab", "0xff"]);
  assert.deepEqual(pinItem({ method: "eth_call", params: [{ to: "0x1" }, "0x10"] }, 255).params, [{ to: "0x1" }, "0x10"]);
  assert.deepEqual(pinItem({ method: "eth_chainId", params: [] }, 255).params, []);
  const { post, seen } = twoNodes(1000);
  const fresh = withFreshHead(post, { head: 0, at: 0 });
  await forward({ id: 1, method: "eth_sendRawTransaction", params: ["0x02f8"] }, fresh, "https://rpc-live.boxa.club", ["https://rpc-live.boxa.club"]);
  assert.equal(seen.filter((x) => x.it.method === "eth_blockNumber").length, 0, "a send learns nothing and is sent once");
  const out = await forward([{ id: "a", method: "eth_getCode", params: ["0x1"] }, { id: "b", method: "eth_chainId" }], fresh);
  assert.equal(out[0].result, "0x6080");
});

test("a caller's own past block is asked again when the lagging node has not reached it (server launch-block search)", async () => {
  const { withFreshHead } = await import("../lib/elysium/rpcProxy.ts");
  let n = 0;
  const post = async (_u, body) => {
    if (body.method === "eth_blockNumber") return { jsonrpc: "2.0", id: body.id, result: "0x4e440" };
    n++;
    return n === 1
      ? { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "missing trie node abc (path ) state 0x01" } }
      : { jsonrpc: "2.0", id: body.id, result: "0x6001" };
  };
  const fresh = withFreshHead(post, { head: 0, at: 0 });
  const out = await fresh("u", { jsonrpc: "2.0", id: 7, method: "eth_getCode", params: ["0x" + "11".repeat(20), "0x4d000"] });
  assert.equal(out.result, "0x6001");
  assert.equal(n, 2);
});
