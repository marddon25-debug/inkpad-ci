#!/usr/bin/env node
// THE CUSTOM-CURVE LAUNCH PATHS (lib/client/exec.ts: launchCurveClient, launchCurveAndBuyClient),
// executed for real against a mocked wallet and RPC - the same harness as launch-guard.test.mjs.
// They share their bodies with launchClient / launchAndBuyClient, so what is pinned here is the
// difference: the custom-curve preflight runs before ANY write (wrap, approval or launch), the
// pad's own MIN_CURVE_VIRTUAL_BASE is consulted and fails closed, and the write names
// launchCurve / launchCurveAndBuy with the virtual base in the right argument slot.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const viem = require("viem");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const a = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const [owner, pad, router, locker, factory, base, v2, v2Factory, v2Router, v2Locker, bundler, treasury, token, pair, graduator, dividendRouter] = Array.from({ length: 16 }, (_, i) => a(i + 1));
const ZERO = a(0);
const config = {
  key: "mock-mainnet", label: "Mock Mainnet", mainnet: true, chainId: 143,
  baseSymbol: "WMON", baseDecimals: 18, feeTier: 3000,
  contracts: { launchpad: pad, router, locker, factory, weth: base, v2Launcher: v2, v2Factory, v2Router, bundler, v2DividendRouter: dividendRouter },
  quotes: [{ address: base, decimals: 18, symbol: "WMON" }],
  // 40,000 WMON (~$1,000 at $0.025): the floor the deploy rewire would write for Monad.
  curveCustom: { minVirtualBase: (40_000n * 10n ** 18n).toString() },
};
const FLOOR = 40_000n * 10n ** 18n;

function fixture() {
  const state = {
    cfg: structuredClone(config), account: owner, walletChainId: 143, rpcChainId: 143,
    blockAt: BigInt(Math.floor(Date.now() / 1000)), values: new Map(), writes: [], writeInputs: [], reads: [],
    missingCode: new Set(), balance: 10n ** 30n, allowance: 0n, afterWrite: () => {},
    beforeRead: () => {}, bigBlocks: undefined, bigBlockAsks: [],
  };
  const set = (addr, name, value) => state.values.set(`${addr.toLowerCase()}:${name}`, value);
  for (const [name, value] of Object.entries({ factory, base, router, locker, FEE_TIER: 3000, feeRecipient: treasury, tradeFeeBps: 100, graduator: ZERO, quoteAllowed: true })) set(pad, name, value);
  for (const [name, value] of Object.entries({ launchpad: pad, factory, base, feeTier: 3000, platformRecipient: treasury, platformFeeBps: 100 })) set(router, name, value);
  set(router, "SELL_TAX_POLICY_VERSION", 2n);
  set(pad, "MIN_CURVE_VIRTUAL_BASE", FLOOR);
  set(locker, "launchpad", pad); set(locker, "MIN_LOCK", 7_776_000n); set(locker, "PRINCIPAL_ROUTING_VERSION", 2n);
  set(factory, "feeAmountTickSpacing", 60); set(base, "decimals", 18);
  for (const [name, value] of Object.entries({ factory: v2Factory, locker: v2Locker, MAX_BURN_BPS: 5000, MAX_QUOTE_SKIM_BPS: 500, ANTI_SNIPE_PLATFORM_BPS: 10000, quoteConfig: [true, 1n, 0n] })) set(v2, name, value);
  set(v2Router, "factory", v2Factory); set(v2Router, "WETH", base);
  set(v2Locker, "launchpad", v2); set(v2Locker, "MIN_LOCK", 7_776_000n);
  for (const [name, value] of Object.entries({ pad, router, base, feeRecipient: treasury })) set(bundler, name, value);
  set(graduator, "pad", pad); set(graduator, "factory", v2Factory); set(graduator, "quote", base);
  set(dividendRouter, "launcher", v2); set(dividendRouter, "pricer", v2Router);

  const read = async (input) => {
    state.beforeRead(input);
    state.reads.push(input);
    if (input.functionName === "balanceOf") return state.balance;
    if (input.functionName === "allowance") return state.allowance;
    const key = `${input.address.toLowerCase()}:${input.functionName}`;
    if (!state.values.has(key)) throw new Error(`missing mocked getter ${key}`);
    return state.values.get(key);
  };
  const actions = {
    getAccount: () => ({ address: state.account, chainId: state.walletChainId }),
    switchChain: async (_cfg, { chainId }) => { state.walletChainId = chainId; },
    getPublicClient: () => ({
      request: async ({ method, params }) => {
        if (method === "eth_usingBigBlocks") {
          state.bigBlockAsks.push(params[0]);
          if (state.bigBlocks instanceof Error) throw state.bigBlocks;
          return state.bigBlocks;
        }
        assert.equal(method, "eth_chainId"); return `0x${state.rpcChainId.toString(16)}`;
      },
      getBlock: async () => ({ number: 101n, timestamp: state.blockAt }),
      getCode: async ({ address, blockNumber }) => {
        assert.equal(blockNumber, 101n);
        return state.missingCode.has(address.toLowerCase()) ? "0x" : "0x60016000";
      },
      readContract: async (input) => { assert.equal(input.blockNumber, 101n); return read(input); },
    }),
    getWalletClient: async () => ({ request: async ({ method }) => method === "eth_chainId" ? `0x${state.walletChainId.toString(16)}` : [state.account] }),
    readContract: (_cfg, input) => read(input),
    writeContract: async (_cfg, input) => {
      assert.equal(input.account.toLowerCase(), owner.toLowerCase(), "write must bind the account validated by the guard");
      state.writes.push(input.functionName);
      state.writeInputs.push(input);
      state.afterWrite(input);
      return `0x${"01".repeat(32)}`;
    },
    waitForTransactionReceipt: async () => ({ logs: [] }),
  };
  const stubs = {
    "wagmi/actions": actions,
    "@/lib/wagmi": { wagmiConfig: {} },
    "@/lib/padShape": {},
    "@/lib/chains": {
      getChain: () => state.cfg, quotesFor: (cfg) => cfg.quotes,
      v2LauncherFor: (cfg) => cfg.contracts.v2Launcher,
      v2DividendRouterFor: (cfg) => cfg.contracts.v2DividendRouter,
      v4LauncherFor: () => "", hasCustomDividends: () => true, hasV2DividendRouter: () => true,
      hasV3: () => true,
    },
    viem: { ...viem, parseEventLogs: () => [{ args: { token, pair } }] },
  };
  const cache = new Map();
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const loadedModule = { exports: {} }; cache.set(filename, loadedModule);
    const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const localRequire = (id) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.startsWith("@/") || id.startsWith(".")) {
        const location = id.startsWith("@/") ? path.join(root, id.slice(2)) : path.resolve(path.dirname(filename), id);
        return load(`${location}.ts`);
      }
      return require(id);
    };
    vm.runInNewContext(source, { module: loadedModule, exports: loadedModule.exports, require: localRequire, crypto: webcrypto, console, Date, BigInt, Uint8Array, TextEncoder, TextDecoder, process }, { filename });
    return loadedModule.exports;
  }
  const api = load(path.join(root, "lib/client/exec.ts"));
  return { state, set, api };
}


const rule = { name: "Custom", symbol: "CUST", metadataURI: "", category: 0, taxBps: 100, lpMode: 1, launchTaxBps: 1000, launchTaxDuration: 600, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: "" };
const VB = 50_000n * 10n ** 18n;
const launchCurve = (f, vb = VB) => f.api.launchCurveClient("mock-mainnet", { ...rule, virtualBase: vb });
const launchCurveAndBuy = (f, vb = VB, amount = 10n ** 18n) =>
  f.api.launchCurveAndBuyClient("mock-mainnet", { ...rule, virtualBase: vb, recipients: [owner], amounts: [amount] });
const revert = () => Object.assign(new Error("reverted"), { name: "ContractFunctionRevertedError" });

test("launchCurve: the virtual base rides as the second argument, through the curve launch guard", async () => {
  const f = fixture();
  const r = await launchCurve(f);
  assert.deepEqual(f.state.writes, ["launchCurve"]);
  const w = f.state.writeInputs[0];
  assert.equal(w.address, pad);
  assert.equal(w.args.length, 2);
  assert.equal(w.args[1], VB);
  assert.equal(w.args[0].mode, 1, "Mode.CURVE");
  assert.equal(w.args[0].quote, ZERO, "a curve is hard-wired to the base");
  assert.equal(w.args[0].launchTaxBps, 1000);
  assert.equal(w.args[0].launchTaxDuration, 600);
  assert.equal(r.token.toLowerCase(), token.toLowerCase());
  assert.ok(f.state.reads.some((x) => x.functionName === "MIN_CURVE_VIRTUAL_BASE"), "the pad's own floor was read");
  assert.ok(f.state.reads.some((x) => x.functionName === "graduator"), "the curve preflight of the launch guard ran");
});

test("the default launch is untouched: launchClient still writes launch and never asks for the floor", async () => {
  const f = fixture();
  await f.api.launchClient("mock-mainnet", { ...rule, mode: 1, quote: "" });
  assert.deepEqual(f.state.writes, ["launch"]);
  assert.ok(!f.state.reads.some((x) => x.functionName === "MIN_CURVE_VIRTUAL_BASE"));
});

for (const [name, vb, why] of [
  ["below the floor", FLOOR - 10n ** 9n, /at least 40000 WMON/],
  ["not a whole gwei", FLOOR + 1n, /whole number of gwei/],
  ["above the ceiling", 200_000_001n * 10n ** 18n, /at most 200000000 WMON/],
]) {
  test(`a virtual base ${name} is refused before anything is read or sent`, async () => {
    const f = fixture();
    await assert.rejects(launchCurve(f, vb), why);
    await assert.rejects(launchCurveAndBuy(f, vb), why);
    assert.deepEqual(f.state.writes, []);
    assert.ok(!f.state.reads.some((x) => x.functionName === "allowance"), "no approval was even considered");
  });
}

test("exactly the floor launches", async () => {
  const f = fixture();
  await launchCurve(f, FLOOR);
  assert.equal(f.state.writeInputs[0].args[1], FLOOR);
});

test("a chain without curveCustom refuses the custom variants and asks the pad nothing", async () => {
  const f = fixture(); delete f.state.cfg.curveCustom;
  await assert.rejects(launchCurve(f), /does not support a custom starting liquidity yet\. Nothing was sent/);
  await assert.rejects(launchCurveAndBuy(f), /does not support a custom starting liquidity yet/);
  assert.deepEqual(f.state.writes, []);
  assert.ok(!f.state.reads.some((x) => x.functionName === "MIN_CURVE_VIRTUAL_BASE"));
});

test("a pad that refuses MIN_CURVE_VIRTUAL_BASE is not an upgraded pad: nothing is sent", async () => {
  const f = fixture();
  f.state.beforeRead = (input) => { if (input.functionName === "MIN_CURVE_VIRTUAL_BASE") throw revert(); };
  await assert.rejects(launchCurve(f), /does not have custom curves/);
  await assert.rejects(launchCurveAndBuy(f), /does not have custom curves/);
  assert.deepEqual(f.state.writes, []);
});

test("an unanswered floor read fails closed, with no wrap or approval", async () => {
  const f = fixture(); f.state.balance = 0n;
  f.state.beforeRead = (input) => { if (input.functionName === "MIN_CURVE_VIRTUAL_BASE") throw new Error("HTTP 429"); };
  await assert.rejects(launchCurveAndBuy(f), /Could not read the launchpad's custom-curve floor/);
  assert.deepEqual(f.state.writes, []);
});

test("the pad's on-chain floor wins over a stale config floor", async () => {
  const f = fixture(); f.set(pad, "MIN_CURVE_VIRTUAL_BASE", 60_000n * 10n ** 18n);
  await assert.rejects(launchCurve(f), /at least 60000 WMON.*the launchpad's floor is 60000 WMON/);
  assert.deepEqual(f.state.writes, []);
});

test("launchCurveAndBuy: approval first, then ONE launch carrying the virtual base and the legs", async () => {
  const f = fixture();
  await launchCurveAndBuy(f, VB, 3n * 10n ** 18n);
  assert.deepEqual(f.state.writes, ["approve", "launchCurveAndBuy"]);
  const w = f.state.writeInputs[1];
  assert.equal(w.args.length, 5);
  assert.equal(w.args[0].mode, 1);
  assert.equal(w.args[1], VB);
  assert.deepEqual(w.args[2], [owner]);
  assert.deepEqual(w.args[3], [3n * 10n ** 18n]);
  assert.equal(typeof w.args[4], "bigint", "deadline");
  // the floor is checked before the approval is even considered
  const order = f.state.reads.map((x) => x.functionName);
  assert.ok(order.indexOf("MIN_CURVE_VIRTUAL_BASE") < order.indexOf("allowance"));
});

test("the default bundle is untouched: launchAndBuyClient still writes launchAndBuy", async () => {
  const f = fixture();
  await f.api.launchAndBuyClient("mock-mainnet", { ...rule, recipients: [owner], amounts: [10n ** 18n] });
  assert.deepEqual(f.state.writes, ["approve", "launchAndBuy"]);
  assert.equal(f.state.writeInputs[1].args.length, 4);
});

test("bundle validation still runs first on the custom variant", async () => {
  const f = fixture();
  await assert.rejects(f.api.launchCurveAndBuyClient("mock-mainnet", { ...rule, virtualBase: VB, recipients: [], amounts: [] }), /mismatch/);
  await assert.rejects(launchCurveAndBuy(f, VB, 0n), /greater than zero/);
  assert.deepEqual(f.state.writes, []);
});

const onHyperEvm = (f) => { f.state.cfg.chainId = f.state.walletChainId = f.state.rpcChainId = 999; f.state.cfg.label = "HyperEVM"; };
test("HyperEVM: custom curve launch-and-buy stops before wrapping or approving when big blocks are off", async () => {
  const f = fixture(); onHyperEvm(f); f.state.bigBlocks = false; f.state.balance = 0n;
  await assert.rejects(launchCurveAndBuy(f), /Big blocks are off/);
  assert.deepEqual(f.state.writes, []);
});
test("HyperEVM: custom curve launch is gated by the launch guard's big-blocks check", async () => {
  const off = fixture(); onHyperEvm(off); off.state.bigBlocks = false;
  await assert.rejects(launchCurve(off), /Big blocks are off for this wallet/);
  assert.deepEqual(off.state.writes, []);
  const on = fixture(); onHyperEvm(on); on.state.bigBlocks = true;
  await launchCurve(on);
  assert.deepEqual(on.state.writes, ["launchCurve"]);
});

test("a wallet on another network is switched before the launch", async () => {
  const f = fixture(); f.state.walletChainId = 1;
  await launchCurve(f);
  assert.equal(f.state.walletChainId, 143);
  assert.deepEqual(f.state.writes, ["launchCurve"]);
});
