import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, serializeTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createArcRpcProxy, validateArcSignedTransaction } from "../lib/server/arcRpcProxy.ts";

// Public Anvil test key. Signed bytes below are used exclusively with mock fetch;
// these tests never contact a real provider or submit a transaction to a chain.
const account = privateKeyToAccount(`0x${"01".repeat(32)}`);
const tx = { type: "eip1559", chainId: 5042, nonce: 0, gas: 100000n, maxFeePerGas: 25000000000n,
  maxPriorityFeePerGas: 1000000000n, value: 0n, data: "0x60006000" };
const raw = await account.signTransaction(tx);
const txHash = keccak256(raw);
const request = (params = [raw]) => ({ jsonrpc: "2.0", id: 7, method: "eth_sendRawTransaction", params });
const now = Date.now();
const head = { number: "0x1414e7b", hash: `0x${"ab".repeat(32)}`, timestamp: `0x${Math.floor(now / 1000).toString(16)}` };
function fixture(respond, options = {}) {
  const calls = [];
  const client = createArcRpcProxy({ url: "https://reads.example/rpc", broadcastUrl: "https://writes.example/private-token", now: () => now, ...options,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body); calls.push({ url, init, body });
      const result = await respond?.(body, url, init) ?? (body.method === "eth_chainId" ? "0x13b2" : body.method === "eth_getBlockByNumber" ? head : txHash);
      return result instanceof Response ? result : Response.json({ jsonrpc: "2.0", id: body.id, result });
    } });
  return { client, calls };
}
test("valid signed Arc deployment is sent unchanged once to the broadcast endpoint", async () => {
  const { client, calls } = fixture();
  assert.deepEqual(await client.request(request()), { jsonrpc: "2.0", id: 7, result: txHash });
  assert.deepEqual(calls.map(c => c.body.method), ["eth_chainId", "eth_getBlockByNumber", "eth_sendRawTransaction"]);
  assert.ok(calls.every(c => c.url === "https://writes.example/private-token"));
  assert.equal(calls.at(-1).body.params[0], raw);
});
test("wrong-chain, unsigned and malformed transactions fail before any network request", async () => {
  for (const bad of [await account.signTransaction({ ...tx, chainId: 1 }), serializeTransaction(tx), "0x", "0x1234", "secret"] ) {
    const { client, calls } = fixture();
    await assert.rejects(client.request(request([bad]))); assert.equal(calls.length, 0);
  }
});
test("protected legacy and EIP-2930 signatures are validated", async () => {
  for (const type of ["legacy", "eip2930"]) {
    const signed = await account.signTransaction({ type, chainId: 5042, nonce: 0, gas: 21000n, gasPrice: 25000000000n, to: account.address, value: 0n });
    assert.equal((await validateArcSignedTransaction(signed)).transactionHash, keccak256(signed));
  }
});
test("broadcast endpoint chain identity is checked independently of the read endpoint", async () => {
  const { client, calls } = fixture(q => q.method === "eth_chainId" ? "0x1" : undefined);
  await assert.rejects(client.request(request()), /not Arc/);
  assert.equal(calls.length, 1);
});
test("stale broadcast head prevents submission", async () => {
  const { client, calls } = fixture(q => q.method === "eth_getBlockByNumber" ? { ...head, timestamp: "0x1" } : undefined);
  await assert.rejects(client.request(request()), /stale/);
  assert.equal(calls.some(c => c.body.method === "eth_sendRawTransaction"), false);
});
test("timeout after dispatch returns expected hash and never retries or fails over", async () => {
  const { client, calls } = fixture(q => q.method === "eth_sendRawTransaction" ? new Promise(() => {}) : undefined, { timeoutMs: 20 });
  await assert.rejects(client.request(request()), e => e.code === -32070 && e.data.transactionHash === txHash && e.data.automaticRetry === false);
  assert.equal(calls.filter(c => c.body.method === "eth_sendRawTransaction").length, 1);
});
test("provider errors and mismatched hashes preserve unknown submission without secrets", async () => {
  for (const result of ["0x" + "cd".repeat(32), "0x0", { code: -32000, message: "private-token: already known" }]) {
    const { client, calls } = fixture(q => q.method !== "eth_sendRawTransaction" ? undefined : typeof result === "string" ? result : Response.json({ jsonrpc: "2.0", id: q.id, error: result }));
    await assert.rejects(client.request(request()), e => e.code === -32070 && e.data.submissionStatus === "unknown" && !JSON.stringify(e).includes("private-token"));
    assert.equal(calls.length, 3);
  }
});
test("health sends only invalid empty bytes and reports validation rather than inclusion", async () => {
  const { client, calls } = fixture(q => q.method === "eth_sendRawTransaction" ? Response.json({ jsonrpc: "2.0", id: q.id, error: { code: -32602, message: "empty transaction data" } }) : undefined);
  const result = await client.health();
  assert.equal(result.broadcastEnabled, true); assert.equal(result.broadcast.status, "validation-observed"); assert.equal(result.broadcast.inclusionVerified, false);
  assert.deepEqual(calls.filter(c => c.body.method === "eth_sendRawTransaction").map(c => c.body.params), [["0x"]]);
});
test("unsupported broadcast and a failed chain probe cannot report capability", async () => {
  for (const code of [-32601, -32603]) {
    const { client } = fixture(q => q.method === "eth_sendRawTransaction" ? Response.json({ jsonrpc: "2.0", id: q.id, error: { code } }) : undefined);
    assert.notEqual((await client.health()).broadcast.status, "validation-observed");
  }
  const { client, calls } = fixture((q, url) => url.includes("writes") && q.method === "eth_chainId" ? Response.json({ jsonrpc: "2.0", id: q.id, error: { code: -32602 } }) : undefined);
  assert.equal((await client.health()).broadcast.status, "unavailable");
  assert.equal(calls.some(c => c.body.method === "eth_sendRawTransaction"), false);
});
test("broadcast remains unavailable without its explicit server configuration", () => {
  const { client, calls } = fixture(undefined, { broadcastUrl: undefined });
  assert.throws(() => client.request(request()), { code: -32601 }); assert.equal(calls.length, 0);
});
test("wallet signing methods remain refused even with a broadcast endpoint", () => {
  const { client, calls } = fixture();
  for (const method of ["eth_sign", "eth_sendTransaction", "wallet_sendCalls"]) assert.throws(() => client.request({ ...request(), method }), { code: -32601 });
  assert.equal(calls.length, 0);
});
