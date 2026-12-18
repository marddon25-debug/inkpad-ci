#!/usr/bin/env node
// HyperEVM's regular blocks hold 3M gas (lib/client/bigBlocks.ts). Offline tests of the presale
// client there: finalizing LAUNCHES the token (over 7M gas), so it is refused unless the sending
// wallet has big blocks on, and allowlist batches shrink so each one fits a regular block.
// Runs lib/client/presale.ts itself with a mocked wallet and RPC: nothing is sent anywhere.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const viem = require("viem");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const a = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const owner = a(0xa11ce);
const vault = a(0xba17);

function fixture(chainId) {
  const state = { chainId, bigBlocks: undefined, asks: [], writes: [] };
  const actions = {
    getAccount: () => ({ address: owner, chainId: state.chainId }),
    switchChain: async () => {},
    getPublicClient: () => ({
      request: async ({ method, params }) => {
        assert.equal(method, "eth_usingBigBlocks");
        state.asks.push(params[0]);
        if (state.bigBlocks instanceof Error) throw state.bigBlocks;
        return state.bigBlocks;
      },
    }),
    writeContract: async (_cfg, input) => { state.writes.push(input); return `0x${"01".repeat(32)}`; },
    readContract: async () => { throw new Error("no reads expected"); },
    waitForTransactionReceipt: async () => ({ logs: [] }),
  };
  const stubs = {
    "wagmi/actions": actions,
    "@/lib/wagmi": { wagmiConfig: {} },
    "@/lib/chains": { getChain: () => ({ key: "mock", label: state.chainId === 999 ? "HyperEVM" : "Mock", chainId: state.chainId, contracts: { presaleVault: vault } }) },
  };
  const cache = new Map();
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const loaded = { exports: {} }; cache.set(filename, loaded);
    const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const localRequire = (id) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.startsWith("@/") || id.startsWith(".")) return load(`${id.startsWith("@/") ? path.join(root, id.slice(2)) : path.resolve(path.dirname(filename), id)}.ts`);
      return require(id);
    };
    vm.runInNewContext(source, { module: loaded, exports: loaded.exports, require: localRequire, console, BigInt }, { filename });
    return loaded.exports;
  }
  return { state, api: load(path.join(root, "lib/client/presale.ts")) };
}
const wallets = (n) => Array.from({ length: n }, (_, i) => a(0x1000 + i));

test("HyperEVM finalize with big blocks off sends nothing and says anyone can finalize", async () => {
  const f = fixture(999); f.state.bigBlocks = false;
  await assert.rejects(f.api.finalizeClient("mock", 7), /Finalizing a presale needs over 7M gas.*Big blocks are off.*Nothing was sent\. Anyone can finalize/);
  assert.deepEqual(f.state.writes, []);
  assert.deepEqual(f.state.asks.map((x) => x.toLowerCase()), [owner.toLowerCase()]);
});
test("HyperEVM finalize fails closed when the flag cannot be read", async () => {
  for (const answer of [new Error("rpc down"), undefined, "0x1"]) {
    const f = fixture(999); f.state.bigBlocks = answer;
    await assert.rejects(f.api.finalizeClient("mock", 7), /Could not read whether big blocks are on/);
    assert.deepEqual(f.state.writes, []);
  }
});
test("HyperEVM finalize with big blocks on is sent", async () => {
  const f = fixture(999); f.state.bigBlocks = true;
  await f.api.finalizeClient("mock", 7);
  assert.deepEqual(f.state.writes.map((w) => w.functionName), ["finalize"]);
});
test("finalize elsewhere never asks for big blocks", async () => {
  const f = fixture(8453);
  await f.api.finalizeClient("mock", 7);
  assert.deepEqual(f.state.writes.map((w) => w.functionName), ["finalize"]);
  assert.deepEqual(f.state.asks, []);
});
test("allowlist batches fit a 3M regular block on HyperEVM and stay 150 elsewhere", async () => {
  const hyper = fixture(999);
  await hyper.api.setWhitelistClient("mock", 7, wallets(250), true);
  assert.deepEqual(hyper.state.writes.map((w) => w.args[1].length), [100, 100, 50]);
  assert.deepEqual(hyper.state.asks, [], "an upload never needs big blocks");
  const base = fixture(8453);
  await base.api.setWhitelistClient("mock", 7, wallets(250), true);
  assert.deepEqual(base.state.writes.map((w) => w.args[1].length), [150, 100]);
  // PresaleVault.setWhitelist: a new wallet is a cold read plus a zero-to-nonzero store (22.1k),
  // its calldata word under 0.4k; 24k per wallet plus 60k fixed is a generous ceiling.
  assert.ok(hyper.api.whitelistChunkFor(999) * 24_000 + 60_000 < 3_000_000);
  assert.equal(hyper.api.whitelistChunkFor(8453), hyper.api.WHITELIST_CHUNK);
});
