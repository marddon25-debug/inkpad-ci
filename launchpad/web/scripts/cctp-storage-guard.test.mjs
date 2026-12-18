import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const forbidden = () => assert.fail("blocked background work cannot access keys, providers or storage");
const sources = new Map();
function load(file, imports, env) {
  if (!sources.has(file)) sources.set(file, ts.transpileModule(readFileSync(new URL(`../lib/server/${file}.ts`, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText);
  const mod = { exports: {} };
  const require = id => {
    assert.ok(Object.hasOwn(imports, id), `unexpected import: ${id}`);
    return imports[id];
  };
  vm.runInNewContext(`(function(require,module,exports,process){${sources.get(file)}\n})`, { URL, console })(require, mod, mod.exports, { env });
  return mod.exports;
}

function fixture({ available = false, kv = false, env = {} } = {}) {
  Object.defineProperty(env, "ARC_RELAYER_PRIVATE_KEY", { get: forbidden });
  const storage = { KV_ENABLED: kv, KV_STORAGE_AVAILABLE: available, kvClaim: forbidden,
    kvClaimOwner: forbidden, kvMutate: forbidden, kvUnclaim: forbidden, kvLoad: forbidden };
  const relayer = load("cctpRelayer", {
    "server-only": {}, "node:crypto": { randomUUID: forbidden }, "./kv": storage,
    viem: { defineChain: value => value, createPublicClient: forbidden, createWalletClient: forbidden, http: forbidden },
    "viem/accounts": { privateKeyToAccount: forbidden }, "./arcBroadcast": {},
    "../cctp": { ARC_CHAIN_ID: 5042, ARC_DOMAIN: 26, ARC_PUBLIC_RPC: "https://offline.invalid", messageHeader: forbidden },
    "../generated/cctpChains": { CCTP_SOURCE_CHAINS: [] },
  }, env);
  const queue = load("cctpQueue", { "server-only": {}, "./kv": storage, "../cctp": {}, "./cctpRelayer": relayer, "./iris": { irisFetch: forbidden } }, env);
  return { relayer, queue };
}

for (const env of [{ NODE_ENV: "production" }, { VERCEL: "1", CCTP_SWEEP_CRON: "1", CRON_SECRET: "offline-fixture" }]) {
  test(`missing shared storage blocks background minting (${JSON.stringify(env)})`, async () => {
    const { relayer, queue } = fixture({ env });
    assert.equal(relayer.sweeperMode(), "none");
    const status = await relayer.relayerStatus();
    assert.equal(status.enabled, false);
    assert.equal(status.sweeper, "none");
    assert.match(status.reason, /Shared storage/);
    await assert.rejects(relayer.relayMint("0x", "0x"), error => error.status === 503 && /Shared storage/.test(error.message));
    assert.equal(queue.isDurable(), false);
    assert.equal((await queue.registerPending(0, 26, `0x${"11".repeat(32)}`)).queued, false);
  });
}

for (const [label, env, expected] of [
  ["long-lived production node", { NODE_ENV: "production" }, "interval"],
  ["serverless without scheduler", { VERCEL: "1" }, "none"],
  ["serverless without cron secret", { VERCEL: "1", CCTP_SWEEP_CRON: "1" }, "none"],
  ["confirmed serverless scheduler", { VERCEL: "1", CCTP_SWEEP_CRON: "1", CRON_SECRET: "offline-fixture" }, "cron"],
  ["explicitly disabled scheduler", { CCTP_SWEEPER: "off" }, "none"],
]) {
  test(`valid shared storage retains scheduler policy: ${label}`, () => {
    const { relayer, queue } = fixture({ available: true, kv: true, env });
    assert.equal(relayer.sweeperMode(), expected);
    assert.equal(queue.isDurable(), expected !== "none");
  });
}

test("local development storage still supports its explicit background workflow", () => {
  const { relayer, queue } = fixture({ available: true, kv: false, env: { NODE_ENV: "development" } });
  assert.equal(relayer.sweeperMode(), "interval");
  assert.equal(queue.isDurable(), true);
});
