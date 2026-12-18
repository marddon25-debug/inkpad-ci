import assert from "node:assert/strict";
import test from "node:test";
import { checkReleaseEnvironment } from "./release-env-check.mjs";

const config = () => ({
  NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID: "1".repeat(32),
  KV_REST_API_URL: "https://private-kv.example.invalid",
  KV_REST_API_TOKEN: "private-token-do-not-log",
  ARC_READ_RPC_URL: "https://private-rpc.example.invalid/secret-provider-key",
});
const byId = (report, id) => report.checks.find(row => row.id === id);
const json = value => ({ ok: true, json: async () => value });
const healthy = async (_url, init) => {
  const body = JSON.parse(init.body);
  if (Array.isArray(body)) return json({ result: body[0] === "PING" ? "PONG" : 1 });
  return json({ jsonrpc: "2.0", id: body.id, result: body.method === "eth_chainId" ? "0x13b2" : "0x123" });
};

test("default is fully offline; configured never means production ready", async () => {
  const report = await checkReleaseEnvironment(config(), { fetcher: () => assert.fail("unexpected network request") });
  assert.equal(report.ok, true); assert.equal(report.productionReady, false);
  assert.equal(report.scope, "configuration-only"); assert.equal(report.checks.length, 4);
});

test("missing production KV and mobile project configuration fail instead of silently using local storage", async () => {
  const report = await checkReleaseEnvironment({});
  assert.equal(report.ok, false); assert.equal(byId(report, "kv-config").status, "fail");
  assert.equal(byId(report, "walletconnect").status, "fail");
});

test("secret-shaped public variables fail without echoing their names or values", async () => {
  const report = await checkReleaseEnvironment({ ...config(), NEXT_PUBLIC_PRIVATE_KEY: "SENSITIVE-SEED", NEXT_PUBLIC_API_KEY: "SENSITIVE-API" });
  assert.equal(byId(report, "public-secrets").status, "fail");
  assert.doesNotMatch(JSON.stringify(report), /SENSITIVE-SEED|SENSITIVE-API/);
});

test("probes issue only constant Redis commands and read-only Ethereum methods", async () => {
  const calls = [];
  const report = await checkReleaseEnvironment(config(), { probe: true, fetcher: async (url, init) => {
    calls.push({ url, ...init, body: JSON.parse(init.body) }); return healthy(url, init);
  } });
  assert.equal(report.ok, true); assert.equal(report.productionReady, false);
  assert.deepEqual(calls.map(c => c.body), [["PING"], ["EVAL", "return 1", 0],
    { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
    { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] }]);
  for (const call of calls) {
    assert.equal(call.redirect, "error"); assert.equal(call.credentials, "omit");
    assert.equal(call.cache, "no-store"); assert.ok(call.signal instanceof AbortSignal);
    if (Array.isArray(call.body)) assert.equal(call.headers.authorization, `Bearer ${config().KV_REST_API_TOKEN}`);
    else assert.equal(call.headers.authorization, undefined, "KV credentials must never reach an RPC");
  }
  assert.doesNotMatch(JSON.stringify(report), /private-token|private-kv|private-rpc|secret-provider/);
});

for (const [name, fetcher] of [
  ["network error", async () => { throw new Error("private-token-do-not-log secret-provider-key"); }],
  ["HTTP failure", async () => ({ ok: false, json: async () => assert.fail("must not read provider error body") })],
  ["JSON parse error", async () => ({ ok: true, json: async () => { throw new Error("private-token-do-not-log"); } })],
  ["HTTP-200 error envelope", async () => json({ error: "private-token-do-not-log", result: 1 })],
  ["missing result", async () => json({})],
]) {
  test(`${name} fails closed and cannot leak credentials`, async () => {
    const report = await checkReleaseEnvironment(config(), { probe: true, fetcher });
    assert.equal(report.ok, false); assert.equal(byId(report, "kv-eval").status, "fail");
    assert.doesNotMatch(JSON.stringify(report), /private-token|secret-provider/);
  });
}

test("EVAL denial cannot fall back to SET or otherwise change stored data", async () => {
  const calls = [];
  const report = await checkReleaseEnvironment(config(), { probe: true, fetcher: async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    return body[0] === "EVAL" ? json({ error: "NOPERM" }) : healthy(url, init);
  } });
  assert.equal(byId(report, "kv-ping").status, "pass"); assert.equal(byId(report, "kv-eval").status, "fail");
  assert.equal(calls.filter(Array.isArray).length, 2);
});

for (const result of ["0x1", "5042", 5042, null, "0x", {}, "0x13b3"]) {
  test(`wrong/malformed Arc identity (${JSON.stringify(result)}) stops subsequent RPC calls`, async () => {
    const methods = [];
    const report = await checkReleaseEnvironment(config(), { probe: true, fetcher: async (url, init) => {
      const body = JSON.parse(init.body);
      if (Array.isArray(body)) return healthy(url, init);
      methods.push(body.method); return json({ jsonrpc: "2.0", id: body.id, result });
    } });
    assert.equal(byId(report, "arc-identity").status, "fail"); assert.deepEqual(methods, ["eth_chainId"]);
  });
}

for (const bad of ["http://rpc.example.invalid", "https://user:pass@rpc.example.invalid", "https://rpc.example.invalid/#secret", "not-a-url"]) {
  test(`invalid HTTPS configuration prevents probes: ${bad.split(":")[0]}`, async () => {
    const report = await checkReleaseEnvironment({ ...config(), ARC_READ_RPC_URL: bad, KV_REST_API_URL: bad }, { probe: true,
      fetcher: () => assert.fail("malformed endpoint must not be contacted") });
    assert.equal(byId(report, "kv-config").status, "fail"); assert.equal(byId(report, "arc-rpc-config").status, "fail");
  });
}

test("mismatched JSON-RPC response id and zero head cannot pass", async () => {
  for (const stage of ["identity", "head"]) {
    const report = await checkReleaseEnvironment(config(), { probe: true, fetcher: async (url, init) => {
      const body = JSON.parse(init.body);
      if (Array.isArray(body)) return healthy(url, init);
      return json({ jsonrpc: "2.0", id: stage === "identity" ? 999 : body.id,
        result: body.method === "eth_chainId" ? "0x13b2" : "0x0" });
    } });
    assert.equal(report.ok, false); assert.equal(byId(report, `arc-${stage}`).status, "fail");
  }
});

test("server fallback matches the configured Arc bridge read precedence", async () => {
  const { ARC_READ_RPC_URL, ...env } = config();
  const urls = [];
  await checkReleaseEnvironment({ ...env, SERVER_RPC_ARC_MAINNET: ARC_READ_RPC_URL }, { probe: true, fetcher: async (url, init) => {
    urls.push(url); return healthy(url, init);
  } });
  assert.equal(urls.at(-1), ARC_READ_RPC_URL);
});
