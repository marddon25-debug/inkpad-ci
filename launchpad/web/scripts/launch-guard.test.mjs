#!/usr/bin/env node
// Offline integration tests execute the actual client entry points with mocked wallet/RPC
// actions. No node, wallet, secrets or network connection is used.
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
};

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

const params = { name: "Launch test", symbol: "TEST", metadataURI: "", category: 0, taxBps: 100, lpMode: 1, launchTaxBps: 0, launchTaxDuration: 0, quote: base, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: "", quoteAmount: "1", mode: 0 }; // mode 0 = V3LP (enum Mode { V3LP, CURVE })
const launchV2 = (f, more = {}) => f.api.launchV2Client("mock-mainnet", { ...params, ...more });
const launchV3 = (f, more = {}) => f.api.launchClient("mock-mainnet", { ...params, ...more });
const bundleParams = { token, recipients: [owner], amounts: [1n], feeBps: 100 };

test("valid V2 reaches approval and account-bound launch", async () => {
  const f = fixture(); await launchV2(f); assert.deepEqual(f.state.writes, ["approve", "launch"]);
});
test("Stable V2 settles the blank canonical quote at six decimals without Router.WETH or wrapping", async () => {
  const f = fixture();
  f.state.cfg.chainId = f.state.walletChainId = f.state.rpcChainId = 988;
  f.state.cfg.baseDecimals = 6; f.state.cfg.quotes[0].decimals = 6;
  f.set(base, "decimals", 6);
  f.state.values.delete(`${v2Router}:WETH`);
  await launchV2(f, { quote: "", quoteAmount: "1" });
  assert.deepEqual(f.state.writes, ["approve", "launch"]);
  assert.equal(f.state.reads.some((input) => input.functionName === "WETH"), false);
  const launched = f.state.writeInputs.find((input) => input.functionName === "launch");
  assert.equal(launched.args[0].quoteAmount, 1_000_000n);
  assert.equal(launched.args[0].quote.toLowerCase(), base.toLowerCase());
});
test("ordinary V2 routers must still prove their wrapped base getter", async () => {
  const f = fixture(); f.state.values.delete(`${v2Router}:WETH`);
  await assert.rejects(launchV2(f), /did not complete/); assert.deepEqual(f.state.writes, []);
});
for (const [name, value] of [["ANTI_SNIPE_PLATFORM_BPS", 2000], ["MAX_BURN_BPS", 10000], ["MAX_QUOTE_SKIM_BPS", 600]]) {
  test(`V2 ${name} mismatch prevents approval and launch`, async () => {
    const f = fixture(); f.set(v2, name, value);
    await assert.rejects(launchV2(f), /Incompatible V2 deployment/); assert.deepEqual(f.state.writes, []);
  });
}
test("old V2 version fails before native wrapping", async () => {
  const f = fixture(); f.state.balance = 0n; f.set(v2, "ANTI_SNIPE_PLATFORM_BPS", 2000);
  await assert.rejects(launchV2(f), /ANTI_SNIPE_PLATFORM_BPS/); assert.deepEqual(f.state.writes, []);
});
test("existing allowance cannot bypass V2 version validation", async () => {
  const f = fixture(); f.state.allowance = 10n ** 30n; f.set(v2, "ANTI_SNIPE_PLATFORM_BPS", 2000);
  await assert.rejects(launchV2(f), /ANTI_SNIPE_PLATFORM_BPS/); assert.deepEqual(f.state.writes, []);
});
test("V2 validates again after an approval", async () => {
  const f = fixture(); f.state.afterWrite = () => f.set(v2, "ANTI_SNIPE_PLATFORM_BPS", 2000);
  await assert.rejects(launchV2(f), /ANTI_SNIPE_PLATFORM_BPS/); assert.deepEqual(f.state.writes, ["approve"]);
});
test("raw RPC chain identity mismatch prevents every write", async () => {
  const f = fixture(); f.state.rpcChainId = 56;
  await assert.rejects(launchV2(f), /RPC serves a different chain/); assert.deepEqual(f.state.writes, []);
});
test("wallet switch during asynchronous reads prevents every write", async () => {
  const f = fixture(); f.state.beforeRead = () => { f.state.walletChainId = 56; };
  await assert.rejects(launchV2(f), /Launch blocked/); assert.deepEqual(f.state.writes, []);
});
test("account switch during asynchronous reads prevents every write", async () => {
  const f = fixture(); f.state.beforeRead = () => { f.state.account = a(99); };
  await assert.rejects(launchV2(f), /Launch blocked/); assert.deepEqual(f.state.writes, []);
});
test("stale RPC blocks writes", async () => {
  const f = fixture(); f.state.blockAt -= 181n;
  await assert.rejects(launchV2(f), /stale/); assert.deepEqual(f.state.writes, []);
});
test("missing launcher bytecode blocks writes", async () => {
  const f = fixture(); f.state.missingCode.add(v2.toLowerCase());
  await assert.rejects(launchV2(f), /no bytecode/); assert.deepEqual(f.state.writes, []);
});
test("RPC getter failure fails closed", async () => {
  const f = fixture(); f.state.beforeRead = () => { throw new Error("upstream unavailable"); };
  await assert.rejects(launchV3(f), /did not complete/); assert.deepEqual(f.state.writes, []);
});
test("wrong V2 factory or locker wiring blocks approvals", async () => {
  const f = fixture(); f.set(v2Locker, "launchpad", pad);
  await assert.rejects(launchV2(f), /V2 locker launcher/); assert.deepEqual(f.state.writes, []);
});
test("wrong dividend router prevents immutable skim creation", async () => {
  const f = fixture(); f.set(dividendRouter, "launcher", pad);
  await assert.rejects(launchV2(f, { holdersBps: 1000, quoteSkimBps: 100 }), /Dividend router launcher/); assert.deepEqual(f.state.writes, []);
});
test("valid V3 burn remains usable without the locker version marker", async () => {
  const f = fixture(); f.state.values.delete(`${locker}:PRINCIPAL_ROUTING_VERSION`);
  await launchV3(f); assert.deepEqual(f.state.writes, ["launch"]);
});
test("V3 zero-premium burn remains usable without the sell-tax policy marker", async () => {
  const f = fixture(); f.state.values.delete(`${router}:SELL_TAX_POLICY_VERSION`);
  await launchV3(f, { launchTaxBps: params.taxBps }); assert.deepEqual(f.state.writes, ["launch"]);
});
test("V3 elevated premium requires the new sell-tax policy marker", async () => {
  const f = fixture(); f.state.values.delete(`${router}:SELL_TAX_POLICY_VERSION`);
  await assert.rejects(launchV3(f, { launchTaxBps: 300 }), /sell-tax policy version 2/); assert.deepEqual(f.state.writes, []);
});
test("V3 elevated premium rejects the wrong sell-tax policy version", async () => {
  const f = fixture(); f.set(router, "SELL_TAX_POLICY_VERSION", 1n);
  await assert.rejects(launchV3(f, { launchTaxBps: 300 }), /incompatible sell-premium policy/); assert.deepEqual(f.state.writes, []);
});
test("corrected V3 router permits elevated launch premium", async () => {
  const f = fixture(); await launchV3(f, { launchTaxBps: 300 }); assert.deepEqual(f.state.writes, ["launch"]);
});
test("curve graduating to V3 requires corrected router for elevated premium", async () => {
  const f = fixture(); f.state.values.delete(`${router}:SELL_TAX_POLICY_VERSION`);
  await assert.rejects(launchV3(f, { mode: 1, launchTaxBps: 300 }), /sell-tax policy version 2/); assert.deepEqual(f.state.writes, []);
});
test("curve using V2 graduation does not demand V3 sell-tax policy marker", async () => {
  const f = fixture(); f.state.values.delete(`${router}:SELL_TAX_POLICY_VERSION`); f.state.cfg.contracts.curveGraduator = graduator; f.set(pad, "graduator", graduator);
  await launchV3(f, { mode: 1, launchTaxBps: 300 }); assert.deepEqual(f.state.writes, ["launch"]);
});
test("legacy V3 locker blocks new LOCK launches", async () => {
  const f = fixture(); f.state.values.delete(`${locker}:PRINCIPAL_ROUTING_VERSION`);
  await assert.rejects(launchV3(f, { lpMode: 0 }), /principal-routing version 2/); assert.deepEqual(f.state.writes, []);
});
test("wrong V3 locker version blocks new LOCK launches", async () => {
  const f = fixture(); f.set(locker, "PRINCIPAL_ROUTING_VERSION", 1n);
  await assert.rejects(launchV3(f, { lpMode: 0 }), /incompatible principal route/); assert.deepEqual(f.state.writes, []);
});
test("corrected V3 locker permits LOCK launch", async () => {
  const f = fixture(); await launchV3(f, { lpMode: 0 }); assert.deepEqual(f.state.writes, ["launch"]);
});
test("wrong V3 router binding blocks launch", async () => {
  const f = fixture(); f.set(router, "launchpad", v2);
  await assert.rejects(launchV3(f), /V3 router launcher/); assert.deepEqual(f.state.writes, []);
});
test("curve graduating to V3 requires safe principal for LOCK", async () => {
  const f = fixture(); f.state.values.delete(`${locker}:PRINCIPAL_ROUTING_VERSION`);
  await assert.rejects(launchV3(f, { mode: 1, lpMode: 0 }), /principal-routing version 2/); assert.deepEqual(f.state.writes, []);
});
test("curve using verified V2 graduation does not demand V3 principal marker", async () => {
  const f = fixture(); f.state.values.delete(`${locker}:PRINCIPAL_ROUTING_VERSION`); f.state.cfg.contracts.curveGraduator = graduator; f.set(pad, "graduator", graduator);
  await launchV3(f, { mode: 1, lpMode: 0 }); assert.deepEqual(f.state.writes, ["launch"]);
});
test("changed graduation destination blocks new curves", async () => {
  const f = fixture(); f.set(pad, "graduator", graduator);
  await assert.rejects(launchV3(f, { mode: 1 }), /Curve graduation destination/); assert.deepEqual(f.state.writes, []);
});
// pad v3.2 on a Uniswap v4 venue (Elysium): the pad's router IS the PadV4Venue and its graduator. The venue
// has none of the V3 LaunchRouter getters, so the guard verifies the venue's own wiring instead.
function venueFixture() {
  const f = fixture();
  for (const name of ["launchpad", "factory", "base", "feeTier", "platformRecipient", "platformFeeBps", "SELL_TAX_POLICY_VERSION"]) f.state.values.delete(`${router.toLowerCase()}:${name}`);
  for (const [name, value] of Object.entries({ pad, quote: base, hook: token, poolManager: pair, feeRouter: dividendRouter })) f.set(router, name, value);
  f.set(pad, "graduator", router);
  return f;
}
test("v4 venue pad: a curve launch passes on the venue's own wiring", async () => {
  const f = venueFixture();
  await launchV3(f, { mode: 1, lpMode: 0 }); assert.deepEqual(f.state.writes, ["launch"]);
});
test("v4 venue pad: a venue quoting a different base blocks the launch", async () => {
  const f = venueFixture(); f.set(router, "quote", v2);
  await assert.rejects(launchV3(f, { mode: 1 }), /v4 venue base asset/); assert.deepEqual(f.state.writes, []);
});
test("v4 venue pad: a venue hook with no code blocks the launch", async () => {
  const f = venueFixture(); f.state.missingCode.add(token.toLowerCase()); f.state.missingCode.add(token);
  await assert.rejects(launchV3(f, { mode: 1 }), /v4 venue hook has no bytecode/); assert.deepEqual(f.state.writes, []);
});
for (const name of ["bundleBuyCurveClient", "bundleBuyV3LPClient"]) {
  test(`${name} rejects wrong bundler wiring before spending`, async () => {
    const f = fixture(); f.set(bundler, "pad", v2);
    await assert.rejects(f.api[name]("mock-mainnet", bundleParams), /Opening-buy bundler launcher/); assert.deepEqual(f.state.writes, []);
  });
  test(`${name} permits a matching deployment`, async () => {
    const f = fixture(); f.state.values.delete(`${router}:SELL_TAX_POLICY_VERSION`);
    await f.api[name]("mock-mainnet", bundleParams); assert.equal(f.state.writes.length, 1);
  });
}

// HyperEVM: a launch needs over 7M gas and its regular blocks hold 3M, so it only lands in a big
// block, and only for a wallet that turned them on. Nothing may be sent when the flag is off or
// unread, and no other chain may ever be asked.
const onHyperEvm = (f) => { f.state.cfg.chainId = f.state.walletChainId = f.state.rpcChainId = 999; f.state.cfg.label = "HyperEVM"; };
test("HyperEVM launch with big blocks off sends nothing", async () => {
  const f = fixture(); onHyperEvm(f); f.state.bigBlocks = false;
  await assert.rejects(launchV3(f), /Launch blocked on HyperEVM: A launch needs over 7M gas.*Big blocks are off for this wallet/);
  assert.deepEqual(f.state.writes, []);
  assert.deepEqual(f.state.bigBlockAsks.map((x) => x.toLowerCase()), [owner.toLowerCase()]);
});
test("HyperEVM big blocks that cannot be read fail closed", async () => {
  for (const answer of [new Error("rpc down"), undefined, "0x1"]) {
    const f = fixture(); onHyperEvm(f); f.state.bigBlocks = answer;
    await assert.rejects(launchV3(f), /Could not read whether big blocks are on for this wallet/);
    assert.deepEqual(f.state.writes, []);
  }
});
test("HyperEVM launch with big blocks on reaches the launch", async () => {
  const f = fixture(); onHyperEvm(f); f.state.bigBlocks = true;
  await launchV3(f);
  assert.deepEqual(f.state.writes, ["launch"]);
});
test("HyperEVM launch-and-buy stops before wrapping or approving when big blocks are off", async () => {
  const f = fixture(); onHyperEvm(f); f.state.bigBlocks = false; f.state.balance = 0n;
  await assert.rejects(f.api.launchAndBuyV3Client("mock-mainnet", { ...params, baseIn: 10n ** 18n }), /Big blocks are off/);
  assert.deepEqual(f.state.writes, []);
});
test("HyperEVM curve launch-and-buy stops before wrapping or approving when big blocks are off", async () => {
  const f = fixture(); onHyperEvm(f); f.state.bigBlocks = false; f.state.balance = 0n;
  await assert.rejects(f.api.launchAndBuyClient("mock-mainnet", { ...params, mode: 1, recipients: [owner], amounts: [10n ** 18n] }), /Big blocks are off/);
  assert.deepEqual(f.state.writes, []);
});
test("other chains never ask for big blocks", async () => {
  const f = fixture(); await launchV3(f);
  assert.deepEqual(f.state.writes, ["launch"]);
  assert.deepEqual(f.state.bigBlockAsks, []);
});
