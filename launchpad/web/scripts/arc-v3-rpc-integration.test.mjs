import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { decodeFunctionData, encodeFunctionResult } from "viem";
import { createArcV3MarketsFixture } from "./helpers/arc-v3-market-fixture.mjs";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith("/arcV3RpcReadClient.ts") && specifier === "./arcV3Markets") {
    return nextResolve("./arcV3Markets.ts", context);
  }
  return nextResolve(specifier, context);
} });

const { createArcV3RpcReadClient } = await import("../lib/server/arcV3RpcReadClient.ts");
const { ARC_V3_MARKET_READ_ABI: abi, loadArcV3Markets } = await import("../lib/server/arcV3Markets.ts");

// Entirely offline. The production adapter receives real JSON-RPC envelopes and ABI
// bytes, not pre-decoded getter mocks. The reviewed-source label below is synthetic
// test input only; no production route, deployment registry or RPC is activated.
function bridge(options = {}, mutateResult = (_call, result) => result) {
  const fixture = createArcV3MarketsFixture(options);
  const calls = [];
  const client = createArcV3RpcReadClient({
    url: "https://offline-v3-fixture.invalid/",
    attempts: 1,
    timeoutMs: 2_000,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://offline-v3-fixture.invalid/");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      assert.ok(init.signal instanceof AbortSignal);
      const request = JSON.parse(init.body);
      assert.deepEqual(Object.keys(request).sort(), ["id", "jsonrpc", "method", "params"]);
      assert.equal(request.jsonrpc, "2.0");
      assert.ok(Number.isSafeInteger(request.id));
      calls.push(request);
      const { signal } = init;
      let result;
      if (request.method === "eth_chainId") {
        assert.deepEqual(request.params, []);
        result = await fixture.client.request({ method: "eth_chainId", params: [], signal });
      } else if (request.method === "eth_getBlockByNumber") {
        assert.equal(request.params.length, 2);
        assert.equal(request.params[1], false);
        const block = await fixture.client.getBlock({
          ...(request.params[0] === "latest" ? { blockTag: "latest" } : { blockNumber: BigInt(request.params[0]) }), signal,
        });
        result = { number: `0x${block.number.toString(16)}`, hash: block.hash, timestamp: `0x${block.timestamp.toString(16)}` };
      } else if (request.method === "eth_getCode") {
        assert.equal(request.params.length, 2);
        assert.equal(BigInt(request.params[1]), fixture.state.headNumber);
        result = await fixture.client.getBytecode({ address: request.params[0], blockNumber: BigInt(request.params[1]), signal });
      } else if (request.method === "eth_call") {
        assert.equal(request.params.length, 2, "no state overrides are allowed");
        assert.deepEqual(Object.keys(request.params[0]).sort(), ["data", "to"]);
        assert.equal(BigInt(request.params[1]), fixture.state.headNumber);
        const { functionName, args = [] } = decodeFunctionData({ abi, data: request.params[0].data });
        const value = await fixture.client.readContract({
          address: request.params[0].to, abi, functionName, args,
          blockNumber: BigInt(request.params[1]), signal,
        });
        result = mutateResult({ address: request.params[0].to, functionName, args }, encodeFunctionResult({ abi, functionName, result: value }));
      } else {
        assert.fail(`Unexpected RPC method: ${request.method}`);
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    },
  });
  return {
    fixture, calls, client,
    load: () => loadArcV3Markets({
      source: { kind: "reviewed-own-deployment", manifest: fixture.manifest, client },
      nowSeconds: fixture.state.now,
      timeoutMs: 5_000,
    }),
  };
}

for (const tokenIsCurrency0 of [true, false]) for (const lpMode of ["lock", "burn"]) {
  test(`offline ABI transport → own snapshot: ${lpMode}, token currency ${tokenIsCurrency0 ? 0 : 1}`, async () => {
    const b = bridge({ row: { tokenIsCurrency0, lpMode } });
    const result = await b.load();
    assert.equal(result.status, "verified-read-only", JSON.stringify(result));
    assert.equal(result.writeEnabled, false);
    assert.equal(result.deploymentApproved, false);
    assert.equal(result.coverage, "own-launcher-registry-snapshot-only");
    assert.equal(result.markets.length, 1);
    const market = result.markets[0];
    assert.equal(market.lp.status, lpMode === "lock" ? "locked" : "burned");
    assert.equal(market.poolState.token0, tokenIsCurrency0 ? market.token : result.deployment.quote);
    assert.equal(market.position.storedOwedUsdcRaw, "3000001");
    assert.equal(market.position.storedOwedTokenRaw, "123456789012345678901");
    assert.equal(market.position.feeSnapshotBasis, "stored-position-owed-only-excludes-unpoked-growth");
    assert.equal(result.pinnedBlock.number, b.fixture.state.headNumber.toString());
    assert.equal(result.pinnedBlock.timestamp, b.fixture.state.headTimestamp.toString());
    assert.equal(result.page.complete, true);
    assert.equal(b.calls.filter(call => call.method === "eth_chainId").length, 2);
    assert.ok(b.calls.some(call => call.method === "eth_call"));
    assert.ok(b.calls.every(call => ["eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_call"].includes(call.method)));
  });

  test(`noncanonical address padding cannot become a verified ${lpMode}/${tokenIsCurrency0 ? 0 : 1} snapshot`, async () => {
    let corrupted = 0;
    const b = bridge({ row: { tokenIsCurrency0, lpMode } }, (call, result) => {
      if (call.functionName !== "factory") return result;
      assert.equal(result.length, 66);
      corrupted += 1;
      // Preserve the expected low 160-bit factory address; corrupt only its required
      // 96 zero padding bits. A permissive decoder previously hid this corruption.
      return `0x${"ff".repeat(12)}${result.slice(26)}`;
    });
    const result = await b.load();
    assert.ok(corrupted > 0);
    assert.equal(result.status, "unavailable");
    assert.equal(result.error.code, "READ_FAILED");
    assert.deepEqual(result.markets, []);
    assert.equal(result.writeEnabled, false);
    assert.equal(result.deploymentApproved, false);
  });
}

test("undeployed source never invokes even the configured offline transport", async () => {
  const b = bridge();
  const result = await loadArcV3Markets({ source: { kind: "not-deployed", deployment: null, client: b.client } });
  assert.equal(result.status, "not-deployed");
  assert.equal(result.writeEnabled, false);
  assert.equal(result.deploymentApproved, false);
  assert.deepEqual(result.markets, []);
  assert.deepEqual(b.calls, []);
});
