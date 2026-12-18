import assert from "node:assert/strict";
import { test } from "node:test";
import { createArcReadOnlyRpc, assertFreshArcHead, assertFreshArcExecution, probeFreshArcHead } from "./arc-readonly-rpc.mjs";

const endpoint = "https://rpc.example/private-provider-token";
const reply = (request, result) => Response.json({ jsonrpc: "2.0", id: JSON.parse(request.body).id, result });

test("non-read methods cannot reach the network", async () => {
  let requests = 0;
  const rpc = createArcReadOnlyRpc(endpoint, { fetchImpl: async () => { requests++; } });
  for (const method of ["eth_sendTransaction", "eth_sendRawTransaction", "anvil_setCode"]) await assert.rejects(rpc(method, []), /Refusing non-read/);
  assert.equal(requests, 0);
});

test("malformed endpoint and protocol response fail without exposing endpoint details", async () => {
  assert.throws(() => createArcReadOnlyRpc("private-provider-token"), /^Error: Arc RPC URL is invalid$/);
  const rpc = createArcReadOnlyRpc(endpoint, { fetchImpl: async () => Response.json(null) });
  await assert.rejects(rpc("eth_chainId", []), /invalid JSON-RPC response/);
});

test("transport, transient HTTP and transient RPC failures retry only within bounds", async () => {
  let requests = 0;
  const rpc = createArcReadOnlyRpc(endpoint, { sleep: async () => {}, fetchImpl: async (_url, request) => {
    requests++;
    if (requests === 1) throw Error(endpoint);
    if (requests === 2) return new Response("upstream", { status: 503 });
    if (requests === 3) return Response.json({ jsonrpc: "2.0", id: JSON.parse(request.body).id, error: { code: -32005, message: "rate limit" } });
    return reply(request, "0x13b2");
  } });
  assert.equal(await rpc("eth_chainId", []), "0x13b2");
  assert.equal(requests, 4);
});

test("deterministic reverts do not retry or expose provider text", async () => {
  let requests = 0;
  const rpc = createArcReadOnlyRpc(endpoint, { fetchImpl: async (_url, request) => {
    requests++;
    return Response.json({ jsonrpc: "2.0", id: JSON.parse(request.body).id, error: { code: 3, message: `execution reverted: upstream ${endpoint}`, data: "0x12345678" } });
  } });
  await assert.rejects(rpc("eth_call", []), (error) => !error.message.includes("private-provider-token") && /not transient.*0x12345678/.test(error.message));
  assert.equal(requests, 1);
});

test("exhausted retries fail instead of silently falling back", async () => {
  let requests = 0;
  const rpc = createArcReadOnlyRpc(endpoint, { attempts: 2, sleep: async () => {}, fetchImpl: async () => { requests++; return new Response("provider token", { status: 503 }); } });
  await assert.rejects(rpc("eth_call", []), /exhausted 2 bounded attempts/);
  assert.equal(requests, 2);
});

test("each lifecycle retry rechecks freshness before execution", async () => {
  let probes = 0;
  let requests = 0;
  const rpc = createArcReadOnlyRpc(endpoint, { sleep: async () => {}, fetchImpl: async () => { requests++; return new Response("", { status: 503 }); } });
  await assert.rejects(rpc("eth_call", [], { beforeAttempt: async () => { if (++probes === 2) throw Error("stale head"); } }), /stale head/);
  assert.equal(probes, 2);
  assert.equal(requests, 1);
});

test("wrong chain fails before reading or executing chain state", async () => {
  const methods = [];
  await assert.rejects(probeFreshArcHead(async (method) => { methods.push(method); return "0x1"; }), /not Arc mainnet/);
  assert.deepEqual(methods, ["eth_chainId"]);
});

test("freshness and execution report validation reject stale, wrong and regressed results", () => {
  const head = assertFreshArcHead({ number: "0x64", timestamp: "0x3e8" }, 1010);
  assertFreshArcExecution({ chainId: 5042n, blockNumber: 101n, blockTimestamp: 1005n }, head, 1010);
  for (const report of [
    { chainId: 1n, blockNumber: 101n, blockTimestamp: 1005n },
    { chainId: 5042n, blockNumber: 99n, blockTimestamp: 1005n },
    { chainId: 5042n, blockNumber: 101n, blockTimestamp: 900n },
  ]) assert.throws(() => assertFreshArcExecution(report, head, 1010));
  assert.throws(() => assertFreshArcHead({ number: "0x64", timestamp: "0x3e8" }, 1200), /not fresh/);
  assert.throws(() => assertFreshArcHead(null), /invalid head/);
});
