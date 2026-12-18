// Execute the production mint helper with inert actions and fixtures only.
// Unknown imports fail; neither wagmi's real config nor a provider is loaded.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const OWNER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const TRANSMITTER = "0x3333333333333333333333333333333333333333";
const HASH = `0x${"ab".repeat(32)}`;
const REPLACEMENT = `0x${"cd".repeat(32)}`;
const MESSAGE = "0x1234";
const ATTESTATION = "0xabcd";
const NONCE = `0x${"12".repeat(32)}`;
const compiled = new Map();

function load(relative, stubs = {}) {
  if (!compiled.has(relative)) compiled.set(relative, ts.transpileModule(
    fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText);
  const mod = { exports: {} };
  const requireStub = id => { assert.ok(Object.hasOwn(stubs, id), `Unexpected import: ${id}`); return stubs[id]; };
  vm.runInNewContext(`(function(require, module, exports) { ${compiled.get(relative)}\n })`, {})(requireStub, mod, mod.exports);
  return mod.exports;
}

function harness(options = {}) {
  const state = { account: { address: OWNER, chainId: options.startChain ?? 5042, connector: { uid: "wallet-a" } } };
  const events = []; const reads = []; const writes = []; const simulations = []; const clients = []; const hashes = [];
  let nonceReads = 0;
  const actions = {
    getAccount: () => ({ ...state.account }),
    switchChain: async (_config, parameters) => {
      events.push(["switch", parameters.chainId]);
      state.account = { ...state.account, chainId: parameters.chainId };
    },
    readContract: async (_config, parameters) => {
      reads.push(parameters);
      assert.equal(parameters.functionName, "usedNonces");
      assert.equal(parameters.chainId, 5042);
      assert.equal(parameters.args[0], NONCE);
      return nonceReads++ === 0 ? 0n : 1n;
    },
    getBalance: async (_config, parameters) => {
      assert.equal(parameters.chainId, 5042);
      assert.equal(parameters.address, OWNER);
      return { value: 10n ** 18n };
    },
    estimateFeesPerGas: async (_config, parameters) => {
      assert.equal(parameters.chainId, 5042);
      return { maxFeePerGas: 1_000_000_000n };
    },
    getPublicClient: (_config, parameters) => {
      clients.push(parameters);
      return { chain: { id: options.publicChain ?? 5042 },
        simulateContract: async parameters => {
          simulations.push(parameters); events.push(["simulate"]);
          await Promise.resolve();
          options.duringSimulation?.(state);
          // A stale or incorrect request chain must never override the write's pin.
          return { request: { ...parameters, chainId: 5042002 } };
        },
      };
    },
    writeContract: async (_config, parameters) => { writes.push(parameters); events.push(["write"]); return HASH; },
    waitForTransactionReceipt: async (_config, parameters) => {
      events.push(["receipt"]);
      assert.equal(parameters.hash, HASH);
      assert.equal(parameters.chainId, 5042);
      assert.equal(hashes[0], HASH, "Publish the submitted hash before waiting for its receipt");
      if (options.replace) parameters.onReplaced({ transaction: { hash: REPLACEMENT } });
      if (options.receiptError) throw options.receiptError;
      return { transactionHash: options.replace ? REPLACEMENT : HASH, status: "success" };
    },
  };
  for (const name of ["getBytecode", "getTransactionReceipt", "readContracts", "simulateContract"]) {
    actions[name] = () => assert.fail(`Unexpected action: ${name}`);
  }
  const helper = load("lib/client/cctpBridge.ts", {
    viem: { maxUint256: 2n ** 256n - 1n },
    "wagmi/actions": actions,
    "@/lib/wagmi": { wagmiConfig: {} },
    "@/lib/basePath": { withBase: value => value },
    "@/lib/bridge/feeWaiver": { bridgeFeeWaived: () => false },
    "@/lib/cctpRecovery": load("lib/cctpRecovery.ts"),
    "@/lib/cctp": { ARC_CHAIN_ID: 5042, CCTP_V2: { messageTransmitter: TRANSMITTER }, messageTransmitterV2Abi: [],
      isAddress: value => /^0x[0-9a-f]{40}$/i.test(value) },
    "@/lib/generated/cctpChains": { CCTP_SOURCE_CHAINS: [] },
  });
  return { events, reads, writes, simulations, clients, hashes,
    finalize: () => helper.finalizeWithWallet(MESSAGE, ATTESTATION, NONCE, hash => { hashes.push(hash); events.push(["hash", hash]); }),
  };
}

test("wallet mint switches to mainnet and pins simulation, nonce reads, write, and receipt to 5042", async () => {
  const h = harness({ startChain: 1 });
  assert.equal(await h.finalize(), HASH);
  assert.deepEqual(h.events.map(event => event[0]), ["switch", "simulate", "write", "hash", "receipt"]);
  assert.equal(h.events[0][1], 5042);
  assert.equal(h.clients[0].chainId, 5042);
  assert.equal(h.simulations[0].account, OWNER);
  assert.equal(h.simulations[0].address, TRANSMITTER);
  assert.equal(h.simulations[0].functionName, "receiveMessage");
  assert.deepEqual([...h.simulations[0].args], [MESSAGE, ATTESTATION]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].chainId, 5042);
  assert.equal(h.writes[0].account, OWNER);
  assert.equal(h.writes[0].address, TRANSMITTER);
  assert.equal(h.reads.length, 2);
});

for (const [name, change] of [
  ["network", { chainId: 5042002 }],
  ["account", { address: OTHER }],
  ["connector", { connector: { uid: "wallet-b" } }],
]) {
  test(`changing the ${name} during simulation prevents submission`, async () => {
    const h = harness({ duringSimulation: state => { state.account = { ...state.account, ...change }; } });
    await assert.rejects(h.finalize(), /No mint was submitted/);
    assert.equal(h.simulations.length, 1);
    assert.equal(h.writes.length, 0);
    assert.equal(h.hashes.length, 0);
  });
}

test("a public client on the wrong network cannot simulate or submit the mint", async () => {
  const h = harness({ publicChain: 5042002 });
  await assert.rejects(h.finalize(), /Arc Mainnet read client is unavailable/);
  assert.equal(h.simulations.length, 0);
  assert.equal(h.writes.length, 0);
});

test("a receipt service failure leaves the submitted hash available to the caller", async () => {
  const error = new Error("HTTP Status code: 503");
  const h = harness({ receiptError: error });
  await assert.rejects(h.finalize(), thrown => thrown === error);
  assert.deepEqual(h.hashes, [HASH]);
  assert.equal(h.writes.length, 1);
});

test("a replacement hash is reported before a later receipt failure", async () => {
  const error = new Error("receipt RPC unavailable");
  const h = harness({ replace: true, receiptError: error });
  await assert.rejects(h.finalize(), thrown => thrown === error);
  assert.deepEqual(h.hashes, [HASH, REPLACEMENT]);
  assert.equal(h.writes.length, 1);
});

test("a confirmed replacement returns the replacement hash after nonce verification", async () => {
  const h = harness({ replace: true });
  assert.equal(await h.finalize(), REPLACEMENT);
  assert.deepEqual(h.hashes, [HASH, REPLACEMENT]);
  assert.equal(h.reads.length, 2);
});
