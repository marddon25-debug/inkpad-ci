// lib/inkpad/nodes.ts: Ink's public nodes read as one. A real viem client on top of it, and a network made up here in which
// each node refuses, breaks, stays silent or answers as the case wants it.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { register } from "node:module";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
const { createPublicClient, keccak256, parseAbi } = await import("viem");
const { asOfNow, INK_EARLY, INK_SPARE, inkNodes, nodeIsOut, nodesOf, ownNode, wakeAll } = await import("../lib/inkpad/nodes.ts");
const { chainSaidNo } = await import("../lib/server/chainAnswer.ts");

const NODES = ["https://one.test", "https://two.test", "https://three.test"];
/** node -> what it does: a number (its block), "429", "500", "html", "cut", "silent", "revert", { code, message } or { after, block } */
let world = {};
let asked = [], open = 0; // open: questions a node has not answered yet, nor been given up on
globalThis.fetch = async (input, init) => { open++; try { return await answer(input, init); } finally { open--; } };
const deaf = async (work) => { const was = globalThis.fetch; globalThis.fetch = (input, init) => { asked.push(`${new URL(String(input)).host.split(".")[0]}:${JSON.parse(String(init.body)).method}`); return new Promise(() => {}); }; try { return await work(); } finally { globalThis.fetch = was; } }; // (no node ever ends, nor hears its time limit)
const answer = async (input, init) => {
  const host = new URL(String(input)).host.split(".")[0], q = JSON.parse(String(init.body)), does = world[host];
  asked.push(`${host}:${q.method}`);
  const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
  const block = (n) => json({ jsonrpc: "2.0", id: q.id, result: `0x${n.toString(16)}` });
  const quiet = (ms) => new Promise((ok, no) => { const t = ms ? setTimeout(ok, ms) : null; init.signal?.addEventListener("abort", () => { clearTimeout(t); no(Object.assign(new Error("aborted"), { name: "AbortError" })); }); });
  if (typeof does === "number") return block(does);
  if (does === "429") return json({ error: "too many requests" }, 429);
  if (does === "500") return json({}, 500);
  if (does === "html") return new Response("<html>checking your browser</html>", { status: 403, headers: { "content-type": "text/html" } });
  if (does === "cut") throw new TypeError("fetch failed");
  if (does === "silent") { await quiet(0); return block(0); }
  if (does === "revert") return json({ jsonrpc: "2.0", id: q.id, error: { code: 3, message: "execution reverted", data: "0x" } });
  if (does?.after) { await quiet(does.after); return block(does.block); }
  return json({ jsonrpc: "2.0", id: q.id, error: does });
};
const client = (o = {}) => createPublicClient({ transport: nodesOf(NODES, { moveOnMs: 40, restMs: 200, timeoutMs: 150, ...o }) });
const height = (c) => c.getBlockNumber({ cacheTime: 0 });
const who = () => asked.map((a) => a.split(":")[0]);
// (a silent node's question is given up on after 150 ms, which sends the node back: not in the middle of the next case)
beforeEach(async () => { while (open) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 5)); wakeAll(); asked = []; });

test("all is well: only the first node is asked", async () => {
  world = { one: 11, two: 22, three: 33 };
  assert.equal(await height(client()), 11n);
  assert.deepEqual(who(), ["one"]);
});

test("a node that refuses, breaks or sends a web page: the next one answers, and it is not asked first again for a while", async () => {
  for (const bad of ["429", "500", "html", "cut"]) {
    wakeAll(); asked = []; world = { one: bad, two: 22, three: 33 };
    const c = client();
    assert.equal(await height(c), 22n, bad);
    assert.deepEqual(who(), ["one", "two"], bad);
    asked = [];
    assert.equal(await height(c), 22n);
    assert.deepEqual(who(), ["two"], `${bad}: straight to the one that answers`);
  }
  world = { one: 11, two: 22, three: 33 };
  await new Promise((r) => setTimeout(r, 210));
  asked = [];
  assert.equal(await height(client()), 11n, "rested: first in the line again");
});

test("a silent node is waited for once: the next is asked as well, and later reads go past it", async () => {
  world = { one: "silent", two: 22, three: 33 };
  const c = client(), t = Date.now();
  assert.equal(await height(c), 22n);
  assert.ok(Date.now() - t < 120, `${Date.now() - t} ms, far less than its time limit`);
  asked = []; const t2 = Date.now();
  assert.equal(await height(c), 22n);
  assert.ok(Date.now() - t2 < 35, `${Date.now() - t2} ms`);
  assert.deepEqual(who(), ["two"]);
});

test("a node overtaken by the third is sent back, one that had answered in between is not", async () => {
  world = { one: "silent", two: { code: -32601, message: "the method does not exist" }, three: 33 };
  const c = client();
  assert.equal(await height(c), 33n);
  world.two = 22; asked = [];
  assert.equal(await height(c), 22n);
  assert.deepEqual(who(), ["two"]);
});

test("a slow answer is still an answer: nothing is thrown away when the others are worse", async () => {
  world = { one: { after: 90, block: 11 }, two: "429", three: "500" };
  assert.equal(await height(client()), 11n);
  assert.deepEqual(who(), ["one", "two", "three"]);
});

test("the chain's own no is believed at once, and is no reason to rest", async () => {
  world = { one: "revert", two: 22, three: 33 };
  const c = client(), read = () => c.readContract({ address: `0x${"11".repeat(20)}`, abi: parseAbi(["function router() view returns (address)"]), functionName: "router" });
  const e = await read().then(() => null, (x) => x);
  assert.ok(chainSaidNo(e), String(e));
  assert.deepEqual(who(), ["one"]);
  world.one = 11; asked = [];
  await height(c);
  assert.deepEqual(who(), ["one"]);
});

test("a question one node does not serve goes to the next; the node keeps its place", async () => {
  world = { one: { code: -32602, message: "block range greater than 1000 max" }, two: 22, three: 33 };
  const c = client();
  assert.equal(await height(c), 22n);
  world.one = 11; asked = [];
  assert.equal(await height(c), 11n);
  assert.deepEqual(who(), ["one"]);
  assert.equal(nodeIsOut({ code: -32005, message: "Log response size exceeded. Maximum allowed number of requested blocks is 1000" }), false);
  assert.equal(nodeIsOut({ code: -32005, message: "rate limit exceeded" }), true);
});

test("everybody refuses: asked again twice, then the refusal is passed on; one that comes back in time is used", async () => {
  world = { one: "429", two: "429", three: "429" };
  await assert.rejects(height(client()), /429|too many/i);
  assert.equal(who().length, 9);
  asked = [];
  setTimeout(() => { world.three = 33; }, 100);
  assert.equal(await height(client()), 33n);
});

test("everybody is silent: an error after one round, not three", async () => {
  world = { one: "silent", two: "silent", three: "silent" };
  const t = Date.now();
  await assert.rejects(height(client()));
  assert.equal(who().length, 3);
  assert.ok(Date.now() - t < 400, `${Date.now() - t} ms`);
});

test("no node ever ends, nor hears its time limit: the read is over all the same, and whoever asks for the newest block later does not wait with it", async () => {
  const c = client(), t = Date.now(), late = (read, ms) => Promise.race([read.then((n) => n, (e) => e.name), new Promise((r) => setTimeout(() => r("still waiting"), ms))]);
  assert.equal(await deaf(() => late(height(c), 3_000)), "TimeoutError"); assert.ok(Date.now() - t < 2_000, `${Date.now() - t} ms`); assert.deepEqual(who(), ["one", "two", "three"]);
  world = { one: 11, two: 22, three: 33 }; assert.ok([11n, 22n, 33n].includes(await late(height(c), 3_000)), "the next one waits for ever");
  // (and what is signed goes to the next one: the first may have it, and says so)
  asked = []; wakeAll(); world = { one: 11, two: 22, three: 33 }; const sent = deaf(() => late(c.request({ method: "eth_sendRawTransaction", params: ["0x02"] }), 6_000)); assert.equal(await sent, "TimeoutError"); assert.deepEqual(who(), ["one", "two", "three"]);
});

test("a signed transaction goes to one node at a time, and to the next when that one is out", async () => {
  world = { one: { after: 90, block: 7 }, two: 22, three: 33 };
  const c = client(), send = () => c.request({ method: "eth_sendRawTransaction", params: ["0x02"] });
  assert.equal(await send(), "0x7");
  assert.deepEqual(who(), ["one"], "slow, but nobody else was sent it");
  world = { one: "cut", two: 22, three: 33 }; asked = [];
  assert.equal(await send(), "0x16");
  assert.deepEqual(who(), ["one", "two"]);
});

test("what a node says about the transaction itself is final: a node lagging behind is not asked for a better word", async () => {
  for (const message of ["nonce too low: next nonce 8, tx nonce 7", "insufficient funds for gas * price + value", "replacement transaction underpriced"]) {
    wakeAll(); asked = []; world = { one: { code: -32000, message }, two: 22, three: 33 };
    const e = await client().request({ method: "eth_sendRawTransaction", params: ["0x02"] }).then(() => null, (x) => x);
    assert.ok(e && `${e.details} ${e.message}`.includes(message.slice(0, 12)), String(e));
    assert.deepEqual(who(), ["one"], message);
  }
});

test("sent, but the answer got lost: the next node knows it already, and its hash is the answer", async () => {
  world = { one: "silent", two: { code: -32000, message: "already known" }, three: 33 };
  assert.equal(await client().request({ method: "eth_sendRawTransaction", params: ["0x02c0"] }), keccak256("0x02c0"));
  assert.deepEqual(who(), ["one", "two"]);
});

test("Ink's line: the build's own node first, history from the two that keep it, a test's node alone", async () => {
  world = { "rpc-gel": "429", "rpc-qnd": "429", ink: "429", "127": "429", three: 3 };
  const first = (t) => createPublicClient({ transport: t }).getBlockNumber({ cacheTime: 0 }).catch(() => {});
  const hosts = () => [...new Set(who())];
  await first(inkNodes("https://rpc-gel.inkonchain.com"));
  assert.deepEqual(hosts(), ["rpc-gel", "rpc-qnd", "ink"]); // (two of them are called ink.<provider>)
  wakeAll(); asked = [];
  await first(inkNodes("https://rpc-qnd.inkonchain.com", true));
  assert.deepEqual(hosts(), ["rpc-qnd", "ink"]);
  asked = [];
  await first(inkNodes("http://127.0.0.1:8641"));
  assert.deepEqual(hosts(), ["127"]);
});

test("a test's own node is told apart from a public one", () => {
  for (const u of ["http://127.0.0.1:8641", "http://localhost:8641/rpc", "http://localhost", "http://[::1]:8641"]) assert.equal(ownNode(u), true, u);
  for (const u of ["https://rpc-gel.inkonchain.com", "https://localhost.example.com", "https://127.example.com"]) assert.equal(ownNode(u), false, u);
});

test("how things stand now is asked of the block being built, at the node that has one, and nowhere else", () => {
  const call = { method: "eth_call", params: [{ to: "0x1" }, "latest"] };
  assert.deepEqual(asOfNow(INK_EARLY, call).params, [{ to: "0x1" }, "pending"]);
  assert.deepEqual(call.params, [{ to: "0x1" }, "latest"], "the question handed in is not changed: another node may get it next");
  assert.deepEqual(asOfNow(INK_EARLY, { method: "eth_estimateGas", params: [{ to: "0x1" }] }).params, [{ to: "0x1" }, "pending"]);
  for (const url of [...INK_SPARE, "http://127.0.0.1:8641", "https://one.test"]) assert.equal(asOfNow(url, call), call, url);
  for (const q of [{ method: "eth_call", params: [{}, "0x10"] }, { method: "eth_getLogs", params: [{ toBlock: "latest" }] }, { method: "eth_blockNumber" }, { method: "eth_getBlockByNumber", params: ["latest", false] }]) assert.equal(asOfNow(INK_EARLY, q), q, q.method);
  assert.deepEqual(asOfNow(INK_EARLY, { method: "eth_call", params: [{}, "latest", { a: 1 }] }).params, [{}, "pending", { a: 1 }], "what follows the block stays");
});
