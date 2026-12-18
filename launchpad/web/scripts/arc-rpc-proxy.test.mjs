import assert from "node:assert/strict";
import { test } from "node:test";
import { createArcReadProxy, parseArcReadRequest, scrubUpstreamMessage } from "../lib/server/arcRpcProxy.ts";

const now = Date.now();
const block = { number: "0x141491d", hash: `0x${"ab".repeat(32)}`, timestamp: `0x${Math.floor(now / 1000).toString(16)}` };
const request = (method, params = []) => ({ jsonrpc: "2.0", id: "caller-7", method, params });
function fixture(respond, options = {}) {
  const calls = [];
  const client = createArcReadProxy({ url: "https://provider.example/private-api-key", now: () => now, ...options,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body); calls.push({ url, init, body });
      const result = await respond?.(body, init, calls.length) ?? (body.method === "eth_chainId" ? "0x13b2" : body.method === "eth_getBlockByNumber" ? block : "0x0");
      return result instanceof Response ? result : Response.json({ jsonrpc: "2.0", id: body.id, result });
    } });
  return { calls, client };
}
test("read proxy obtains live chain/head and returns exact native balance with caller ID", async () => {
  const { client, calls } = fixture();
  assert.deepEqual(await client.request(request("eth_getBalance", ["0x3600000000000000000000000000000000000000", "latest"])), { jsonrpc: "2.0", id: "caller-7", result: "0x0" });
  assert.deepEqual(calls.map(c => c.body.method), ["eth_chainId", "eth_getBlockByNumber", "eth_getBalance"]);
  for (const c of calls) { assert.equal(c.init.cache, "no-store"); assert.equal(c.init.credentials, "omit"); assert.equal(c.init.redirect, "error"); }
});
test("health distinguishes read access from broadcasting", async () => {
  const { client } = fixture();
  const result = await client.health(); assert.equal(result.status, "read-access-available"); assert.equal(result.broadcastEnabled, false);
});
test("wrong chain or stale head prevents the requested operation", async () => {
  for (const respond of [q => q.method === "eth_chainId" ? "0x1" : undefined,
    q => q.method === "eth_getBlockByNumber" ? { ...block, timestamp: "0x1" } : undefined]) {
    const { client, calls } = fixture(respond);
    await assert.rejects(client.request(request("eth_gasPrice")));
    assert.equal(calls.some(c => c.body.method === "eth_gasPrice"), false);
  }
});
test("broadcast, signing, arbitrary namespaces and batch requests never reach an upstream", () => {
  const { client, calls } = fixture();
  for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "wallet_sendCalls", "debug_traceCall", "eth_getLogs"]) {
    assert.throws(() => client.request(request(method)), { code: -32601 });
  }
  assert.throws(() => client.request([request("eth_chainId")])); assert.equal(calls.length, 0);
});
test("simulation admits deployment calldata but refuses state overrides and extra request fields", () => {
  const tx = { from: "0x3600000000000000000000000000000000000000", data: "0x60006000", value: "0x0" };
  assert.equal(parseArcReadRequest(request("eth_estimateGas", [tx])).method, "eth_estimateGas");
  for (const r of [request("eth_call", [tx, "latest", {}]), request("eth_estimateGas", [{ ...tx, arbitrary: "bad" }]),
    { ...request("eth_chainId"), url: "https://attacker.example" }, request("eth_getBlockByNumber", ["latest", true]), request("eth_getBalance", [tx.from, "0x00"])]) {
    assert.throws(() => parseArcReadRequest(r));
  }
});
test("mismatched responses and upstream errors do not become success or expose private URLs", async () => {
  for (const respond of [q => Response.json({ jsonrpc: "2.0", id: q.id + 1, result: "0x13b2" }),
    q => Response.json({ jsonrpc: "2.0", id: q.id, result: "0x13b2", error: {} }),
    q => Response.json({ jsonrpc: "2.0", id: q.id, error: { code: -32603, message: "private-api-key", data: "private-api-key" } })]) {
    const { client, calls } = fixture(respond);
    await assert.rejects(client.health(), error => !error.message.includes("private-api-key")); assert.equal(calls.length, 1);
  }
});
test("upstream rate limiting and timeouts fail without automatic request retries", async () => {
  const rate = fixture(() => new Response("busy", { status: 429 }));
  await assert.rejects(rate.client.health(), { status: 429 }); assert.equal(rate.calls.length, 1);
  const hung = fixture(() => new Promise(() => {}), { timeoutMs: 10 });
  await assert.rejects(hung.client.health(), /timed out/); assert.equal(hung.calls.length, 1);
});
test("oversized provider response is rejected", async () => {
  const { client } = fixture(q => Response.json({ jsonrpc: "2.0", id: q.id, result: "x".repeat(1_048_577) }));
  await assert.rejects(client.health(), /size limit/);
});
test("invalid endpoint configuration fails before fetch", () => {
  for (const url of ["file:///tmp/key", "http://provider.example", "https://user:secret@provider.example", "https://provider.example/#token"]) {
    assert.throws(() => createArcReadProxy({ url }), error => !error.message.includes("secret"));
  }
});
test("read cache: identical viewers' reads coalesce to one upstream call; per-caller state never shared", async () => {
  let clock = now;
  const { client, calls } = fixture(undefined, { readCacheMs: 400, now: () => clock });
  const call = { to: "0x3600000000000000000000000000000000000000", data: "0x70a08231" };
  const many = await Promise.all(Array.from({ length: 50 }, (_, i) => client.request({ ...request("eth_call", [call, "latest"]), id: i })));
  assert.deepEqual(many.map((r) => r.id), Array.from({ length: 50 }, (_, i) => i), "each caller keeps its own id");
  assert.equal(calls.filter((c) => c.body.method === "eth_call").length, 1);
  await client.request(request("eth_call", [call, "latest"]));
  assert.equal(calls.filter((c) => c.body.method === "eth_call").length, 1, "served from the block-long cache");
  clock += 401;
  await client.request(request("eth_call", [call, "latest"]));
  assert.equal(calls.filter((c) => c.body.method === "eth_call").length, 2, "refreshed after one block");
  const tx = { from: "0x3600000000000000000000000000000000000000", to: "0x3600000000000000000000000000000000000000", data: "0x" };
  await client.request(request("eth_estimateGas", [tx])); await client.request(request("eth_estimateGas", [tx]));
  assert.equal(calls.filter((c) => c.body.method === "eth_estimateGas").length, 2, "gas estimates are never shared");
  await client.request(request("eth_getBalance", ["0x3600000000000000000000000000000000000000", "pending"]));
  await client.request(request("eth_getBalance", ["0x3600000000000000000000000000000000000000", "pending"]));
  assert.equal(calls.filter((c) => c.body.method === "eth_getBalance").length, 2, "pending reads are never shared");
});
test("read cache: a null receipt is not kept (the tx may land next block)", async () => {
  const { client, calls } = fixture((q) => (q.method === "eth_getTransactionReceipt" ? Response.json({ jsonrpc: "2.0", id: q.id, result: null }) : undefined), { readCacheMs: 400 });
  const h = `0x${"cd".repeat(32)}`;
  await client.request(request("eth_getTransactionReceipt", [h])); await client.request(request("eth_getTransactionReceipt", [h]));
  assert.equal(calls.filter((c) => c.body.method === "eth_getTransactionReceipt").length, 2);
});

test("a call with no arguments may omit params (viem sends eth_gasPrice that way)", () => {
  assert.deepEqual(parseArcReadRequest({ jsonrpc: "2.0", id: 1, method: "eth_gasPrice" }).params, []);
  assert.deepEqual(parseArcReadRequest({ jsonrpc: "2.0", id: 2, method: "eth_chainId" }).params, []);
  // omitted params = [] is still checked: a method that needs arguments is refused
  assert.throws(() => parseArcReadRequest({ jsonrpc: "2.0", id: 3, method: "eth_getBalance" }));
});

// The node's own reason reaches the browser (scrubbed), so viem maps it to its error class: a fixed "upstream rejected"
// text left every refusal as "Missing or invalid parameters." in the bundle (2026-11-05).
test("a node's error reason survives scrubbed; the provider URL, host and key never do", async () => {
  const addr = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
  for (const reason of ["nonce too low: next nonce 108, tx nonce 0", "insufficient funds for gas * price + value: have 0 want 18000000000000000",
    "intrinsic gas too low", "replacement transaction underpriced", "max fee per gas less than block base fee"]) {
    const { client } = fixture(q => q.method === "eth_estimateGas" ? Response.json({ jsonrpc: "2.0", id: q.id, error: { code: -32000, message: reason } }) : undefined);
    await assert.rejects(client.request(request("eth_estimateGas", [{ from: addr, to: addr }])), (e) => e.message === reason && e.code === -32000 && e.status === 200);
  }
  const leaky = "rate limited for https://provider.example/private-api-key?key=sk_live_abc123 at node-7.provider.example (key AbCdEfGhIjKlMnOpQrStUvWxYz012345): nonce too low";
  const { client } = fixture(q => q.method === "eth_estimateGas" ? Response.json({ jsonrpc: "2.0", id: q.id, error: { code: -32000, message: leaky } }) : undefined);
  await assert.rejects(client.request(request("eth_estimateGas", [{ from: addr, to: addr }])), (e) => {
    for (const secret of ["provider.example", "private-api-key", "sk_live_abc123", "AbCdEfGhIjKlMnOpQrStUvWxYz012345", "https://"]) assert.ok(!e.message.includes(secret), `${secret} leaked: ${e.message}`);
    assert.match(e.message, /nonce too low/);
    return true;
  });
  // a revert keeps its data (viem decodes the reason) and a text that is nothing but secrets falls back to the fixed one
  const rev = fixture(q => q.method === "eth_call" ? Response.json({ jsonrpc: "2.0", id: q.id, error: { code: 3, message: "execution reverted", data: "0x08c379a0" } }) : undefined);
  await assert.rejects(rev.client.request(request("eth_call", [{ to: addr, data: "0x" }, "latest"])), (e) => e.code === 3 && e.data === "0x08c379a0");
  assert.equal(scrubUpstreamMessage("https://provider.example/private-api-key", [new URL("https://provider.example/private-api-key")]), "");
  assert.equal(scrubUpstreamMessage(undefined), "");
  assert.equal(scrubUpstreamMessage("tx 0x" + "ab".repeat(32) + " already known"), "tx 0x" + "ab".repeat(32) + " already known");
});
