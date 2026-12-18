import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { decodeFunctionData, getContractAddress, parseAbi, decodeAbiParameters, parseAbiParameters } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ZKSYNC, parseZkSyncDeployment, zkSyncTarget } = await import("../lib/zksync/profile.ts");
const { verifyZkSync } = await import("../lib/zksync/verify.ts");
const { zkSyncDeploymentPlan } = await import("../lib/zksync/deploymentPlan.ts");
const { mainnetTarget, venueChainCatalog, CHAINS, hasCurve, hasV3, hasV2, hasV4 } = await import("../lib/chains.ts");
const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const manifest = {
  chainId: 324, key: ZKSYNC.key, fromBlock: 100,
  contracts: { launchpad: addr(1), router: addr(2), locker: addr(3), presaleVault: addr(4) },
  platformOwner: addr(5), feeRecipient: addr(6), minCurveVirtualBase: "400000000000000000",
  tradeFeeBps: 10, creationFee: "0", creatorLpFeeBps: 5000,
};
const now = 1800000000000;
function rpc(overrides = {}) {
  const d = manifest, p = d.contracts;
  const fields = {
    [ZKSYNC.factory.toLowerCase()]: { feeAmountTickSpacing: 60 },
    [ZKSYNC.weth.toLowerCase()]: { decimals: 18, symbol: "WETH" },
    [ZKSYNC.dexRouter.toLowerCase()]: { factory: ZKSYNC.factory, WETH9: ZKSYNC.weth },
    [ZKSYNC.quoter.toLowerCase()]: { factory: ZKSYNC.factory },
    [p.launchpad]: { factory: ZKSYNC.factory, base: ZKSYNC.weth, router: p.router, locker: p.locker, admin: d.platformOwner, feeRecipient: d.feeRecipient, FEE_TIER: 3000, BASE_IS_18: true, quoteAllowed: true, tradeFeeBps: d.tradeFeeBps, creationFee: d.creationFee, MIN_CURVE_VIRTUAL_BASE: d.minCurveVirtualBase },
    [p.router]: { launchpad: p.launchpad, factory: ZKSYNC.factory, base: ZKSYNC.weth, feeTier: 3000, platformFeeBps: d.tradeFeeBps, platformRecipient: d.feeRecipient, SELL_TAX_POLICY_VERSION: 2 },
    [p.locker]: { launchpad: p.launchpad, owner: d.platformOwner, pendingOwner: addr(0), protocolFeeRecipient: d.feeRecipient, creatorFeeBps: d.creatorLpFeeBps, MIN_LOCK: 90 * 86400, PRINCIPAL_ROUTING_VERSION: 2 },
    [p.presaleVault]: { launchpad: p.launchpad, base: ZKSYNC.weth },
  };
  const reads = [];
  return {
    reads, fields,
    getChainId: async () => 324,
    getBlock: async () => ({ number: 200n, timestamp: BigInt(now / 1000) }),
    getCode: async ({ address, blockNumber }) => address === p.launchpad && blockNumber < 100n ? "0x" : "0x6000",
    readContract: async (q) => {
      reads.push(q);
      const v = fields[q.address.toLowerCase()]?.[q.functionName];
      if (v === undefined) throw new Error("Missing mock read");
      return v;
    },
    ...overrides,
  };
}

// Follows lib/generated/zksync-mainnet.json: hidden with no pretend launchers while it is null, and
// exactly the manifest's contracts once contracts/ops/pad-v3.1-zksync/rewire-zk.py has written it (a
// fixed "is hidden" assertion would fail the live rewire's own `npm test`).
const generated = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../lib/generated/zksync-mainnet.json", import.meta.url), "utf8")).deployment;
test("zkSync catalog is mainnet, opt-in and has no pretend launchers", () => {
  const c = mainnetTarget(ZKSYNC.key);
  assert.equal(c.chainId, 324);
  assert.equal(c.mainnet, true);
  assert.equal(c.contracts.factory, ZKSYNC.factory);
  assert.ok(venueChainCatalog().some((c) => c.key === ZKSYNC.key));
  assert.equal(hasV2(c), false);
  assert.equal(hasV4(c), false);
  if (generated == null) {
    assert.equal(c.contracts.launchpad, "");
    assert.equal(CHAINS.some((c) => c.key === ZKSYNC.key), false);
    assert.equal(hasCurve(c), false);
    assert.equal(hasV3(c), false);
  } else {
    assert.equal(c.contracts.launchpad.toLowerCase(), generated.contracts.launchpad.toLowerCase());
    assert.equal(hasV3(c), true);
    assert.equal(hasCurve(c), true);
  }
});
test("verified manifest enables shared curve, v3 and presale config", () => {
  const c = zkSyncTarget(manifest);
  assert.equal(hasCurve(c), true);
  assert.equal(hasV3(c), true);
  assert.equal(c.contracts.presaleVault, manifest.contracts.presaleVault);
  assert.equal(c.curveCustom.minVirtualBase, manifest.minCurveVirtualBase);
  assert.equal(c.baseIsWrappedNative, true);
});
test("manifest rejects testnet, malformed addresses, scan starts and unsafe economics", () => {
  for (const patch of [{ chainId: 300 }, { key: "base-mainnet" }, { fromBlock: 0 }, { fromBlock: 1.5 }, { minCurveVirtualBase: "1" }, { minCurveVirtualBase: "1000000001" }, { creationFee: "-1" }, { creationFee: "1e18" }, { tradeFeeBps: 101 }, { creatorLpFeeBps: 10001 }, { feeRecipient: addr(0) }, { contracts: { ...manifest.contracts, router: manifest.contracts.launchpad } }]) {
    assert.throws(() => parseZkSyncDeployment({ ...manifest, ...patch }));
  }
  assert.equal(parseZkSyncDeployment({ ...manifest, secret: "not retained" }).secret, undefined);
});
test("healthy infrastructure is not an activated launchpad", async () => {
  const report = await verifyZkSync(rpc(), null, now);
  assert.equal(report.networkReady, true);
  assert.equal(report.ready, false);
});
test("fully wired deployment passes at one block snapshot", async () => {
  const client = rpc();
  const report = await verifyZkSync(client, manifest, now);
  assert.equal(report.ready, true, JSON.stringify(report));
  assert.ok(client.reads.every((q) => q.blockNumber === 200n));
});
test("wrong chain stops before contract reads", async () => {
  const client = rpc({ getChainId: async () => 300 });
  assert.equal((await verifyZkSync(client, manifest, now)).ready, false);
  assert.equal(client.reads.length, 0);
});
test("stale and future heads fail closed", async () => {
  for (const offset of [-181, 181]) {
    assert.equal((await verifyZkSync(rpc({ getBlock: async () => ({ number: 200n, timestamp: BigInt(now / 1000 + offset) }) }), manifest, now)).ready, false);
  }
});
test("every deployment link and fee assertion independently blocks activation", async () => {
  for (const [address, fields] of Object.entries(rpc().fields)) {
    for (const field of Object.keys(fields)) {
      const client = rpc();
      client.fields[address][field] = "wrong";
      assert.equal((await verifyZkSync(client, manifest, now)).ready, false, `${address}.${field}`);
    }
  }
});
test("missing contracts, wrong scan start and unaccepted ownership block activation", async () => {
  assert.equal((await verifyZkSync(rpc({ getCode: async () => "0x" }), manifest, now)).ready, false);
  assert.equal((await verifyZkSync(rpc(), { ...manifest, fromBlock: 101 }, now)).ready, false);
  assert.equal((await verifyZkSync(rpc(), { ...manifest, fromBlock: 201 }, now)).ready, false);
  const client = rpc(); client.fields[manifest.contracts.locker].pendingOwner = addr(8);
  assert.equal((await verifyZkSync(client, manifest, now)).ready, false);
});
test("RPC errors never disclose endpoints or credentials", async () => {
  const client = rpc({ readContract: async () => { throw new Error("https://rpc.example/SECRET_API_KEY"); } });
  const report = await verifyZkSync(client, manifest, now);
  assert.equal(report.ready, false);
  assert.doesNotMatch(JSON.stringify(report), /SECRET|rpc.example/);
});

const artifact = (constructor) => ({ abi: constructor ? parseAbi([constructor]) : [], bytecode: "0x60006000", runtime: "0x6000" });
const artifacts = {
  VaultFactory: artifact(),
  Launchpad: artifact("constructor(address,address,address,uint16,uint256,uint16,address,uint256)"),
  LaunchRouter: artifact("constructor(address,address,uint24,address)"),
  PresaleVault: artifact("constructor(address)"),
};
const input = { sender: addr(9), nonce: 17, feeRecipient: addr(6), minCurveVirtualBase: manifest.minCurveVirtualBase, tradeFeeBps: 10, creationFee: "0", creatorLpFeeBps: 5000 };
test("unsigned plan preserves nonce sequence, binds chain and wires the real router", () => {
  const plan = zkSyncDeploymentPlan(input, artifacts);
  assert.equal(plan.transactions.length, 5);
  assert.equal(plan.activated, false);
  assert.deepEqual(plan.transactions.map((t) => t.nonce), [17, 18, 19, 20, 21]);
  assert.ok(plan.transactions.every((t) => t.chainId === 324 && t.from === addr(9) && t.value === "0x0"));
  assert.equal(plan.addresses.presaleVault, getContractAddress({ from: addr(9), nonce: 21n }));
  const decoded = decodeFunctionData({ abi: parseAbi(["function setRouter(address)"]), data: plan.transactions[3].data });
  assert.equal(decoded.args[0], plan.addresses.router);
  assert.equal(plan.transactions[3].to, plan.addresses.launchpad);
  const ctor = decodeAbiParameters(parseAbiParameters("address,address,address,uint16,uint256,uint16,address,uint256"), `0x${plan.transactions[1].data.slice(artifacts.Launchpad.bytecode.length)}`);
  assert.equal(ctor[0], ZKSYNC.factory);
  assert.equal(ctor[1], ZKSYNC.weth);
  assert.equal(ctor[6], plan.addresses.vaultFactory);
  assert.equal(ctor[7], BigInt(manifest.minCurveVirtualBase));
});
test("plan rejects ambiguous amounts, bad nonces and oversized/unlinked bytecode", () => {
  for (const patch of [{ nonce: -1 }, { nonce: 1.5 }, { sender: addr(0) }, { feeRecipient: "bad" }, { tradeFeeBps: 101 }, { minCurveVirtualBase: "1000000001" }, { creationFee: "1.0" }]) {
    assert.throws(() => zkSyncDeploymentPlan({ ...input, ...patch }, artifacts));
  }
  for (const patch of [{ runtime: `0x${"00".repeat(24577)}` }, { bytecode: "0x__Library__" }, { bytecode: `0x${"00".repeat(49153)}` }]) {
    assert.throws(() => zkSyncDeploymentPlan(input, { ...artifacts, Launchpad: { ...artifacts.Launchpad, ...patch } }));
  }
});

// ── pad v3.1 on zkSync, full stack (2026-10-15: contracts/ops/pad-v3.1-zksync/rewire-zk.py writes this shape) ──
const { ZKSYNC_QUOTES } = await import("../lib/zksync/profile.ts");
const { curveGraduatesToV2, bundlerFor, hasCustomCurve, quotesFor } = await import("../lib/chains.ts");
const { externalV2For } = await import("../lib/externalVenues.ts");
const lc = (x) => String(x).toLowerCase();
const full = {
  ...manifest,
  contracts: { ...manifest.contracts, curveGraduator: addr(11), curveV2Locker: addr(12), bundler: addr(13), quoter: addr(14), swapRouter: addr(15), cappedSwapRouter: addr(16) },
};
function fullRpc() {
  const client = rpc();
  const o = full.contracts;
  client.fields[o.launchpad.toLowerCase()] = { ...client.fields[o.launchpad], graduator: o.curveGraduator };
  Object.assign(client.fields, {
    [o.curveGraduator]: { pad: o.launchpad, factory: ZKSYNC.v2Factory, canonicalV2Factory: ZKSYNC.v2Factory, quote: ZKSYNC.weth, locker: o.curveV2Locker },
    [o.curveV2Locker]: { launchpad: o.curveGraduator, MIN_LOCK: 90 * 86400 },
    [o.bundler]: { pad: o.launchpad },
    [o.quoter]: { factory: ZKSYNC.factory },
    [o.swapRouter]: { factory: ZKSYNC.factory, feeRecipient: full.feeRecipient },
    [o.cappedSwapRouter]: { factory: ZKSYNC.factory, MAX_IMPACT_BPS: 500 },
  });
  return client;
}
test("full-stack manifest turns on curve->PancakeSwap v2, bundler, swap layer and every pairing asset", () => {
  const c = zkSyncTarget(full);
  assert.equal(lc(c.contracts.curveGraduator), lc(full.contracts.curveGraduator));
  assert.equal(lc(c.contracts.curveV2Locker), lc(full.contracts.curveV2Locker));
  assert.equal(c.contracts.v2Factory, ZKSYNC.v2Factory);
  assert.equal(lc(c.contracts.quoter), lc(full.contracts.quoter)); // our MiniQuoterV2 replaces Uniswap's QuoterV2
  assert.equal(lc(c.contracts.cappedSwapRouter), lc(full.contracts.cappedSwapRouter));
  assert.equal(curveGraduatesToV2(c), true);
  assert.equal(lc(bundlerFor(c)), lc(full.contracts.bundler));
  assert.equal(hasCustomCurve(c), true);
  // USDC/USDC.e/USDT are hidden for new zkSync launches until the router escrow fix ships (chains.ts blocklistableQuoteHidden)
  assert.equal(quotesFor(c).length, ZKSYNC_QUOTES.filter((q) => !/^USD[CT]/i.test(q.symbol)).length);
  assert.ok(quotesFor(c).every((q) => !/^USD[CT]/i.test(q.symbol)));
  assert.equal(quotesFor(c)[0].address, ZKSYNC.weth);
  assert.equal(hasV2(c), false); // PancakeSwap v2 is the CHAIN's, our V2Launcher is not deployed there
  assert.equal(externalV2For(324)?.protocol, "pancakeswap-v2");
  assert.equal(externalV2For(324)?.factory, ZKSYNC.v2Factory.toLowerCase());
});
test("hidden target offers only the base and no stack before the deploy", () => {
  const c = zkSyncTarget(null);
  assert.equal(quotesFor(c).length, 1);
  assert.equal(curveGraduatesToV2(c), false);
  assert.equal(bundlerFor(c), "");
  assert.equal(c.contracts.quoter, ZKSYNC.quoter);
});
test("graduator and its locker come as a pair; duplicates and zero addresses are refused", () => {
  assert.throws(() => parseZkSyncDeployment({ ...full, contracts: { ...full.contracts, curveV2Locker: undefined } }));
  assert.throws(() => parseZkSyncDeployment({ ...full, contracts: { ...full.contracts, bundler: full.contracts.launchpad } }));
  assert.throws(() => parseZkSyncDeployment({ ...full, contracts: { ...full.contracts, swapRouter: addr(0) } }));
});
test("full-stack deployment passes verification, and each new link independently blocks it", async () => {
  const ok = await verifyZkSync(fullRpc(), full, now);
  assert.equal(ok.ready, true, JSON.stringify(ok.checks.filter((c) => !c.ok)));
  for (const k of ["curveGraduator", "curveV2Locker", "bundler", "quoter", "swapRouter", "cappedSwapRouter"]) {
    const a = full.contracts[k];
    for (const field of Object.keys(fullRpc().fields[a])) {
      const client = fullRpc();
      client.fields[a][field] = "wrong";
      assert.equal((await verifyZkSync(client, full, now)).ready, false, `${k}.${field}`);
    }
  }
  const client = fullRpc(); client.fields[full.contracts.launchpad.toLowerCase()].graduator = addr(99);
  assert.equal((await verifyZkSync(client, full, now)).ready, false);
});

// ── pad v3.2 on zkSync (2026-10-16, src 75dbd09): router unwired, V3LP off, per-launch platform rate ──
const v32 = { ...full, padV32: true, platformFeeBps: 100, tradeFeeBps: 100 };
function v32Rpc() {
  const client = fullRpc();
  const p = v32.contracts.launchpad.toLowerCase();
  Object.assign(client.fields[p], { router: addr(0), v3lpOff: true, tokenFeeBps: 100, tradeFeeBps: 100 });
  client.fields[v32.contracts.router].platformFeeBps = 100;
  return client;
}
test("v3.2 manifest parses (rate up to 6%) and v3.1 caps stay", () => {
  assert.equal(parseZkSyncDeployment(v32).padV32, true);
  assert.equal(parseZkSyncDeployment({ ...v32, tradeFeeBps: 600, platformFeeBps: 600 }).platformFeeBps, 600);
  assert.throws(() => parseZkSyncDeployment({ ...v32, platformFeeBps: 601 }));
  assert.throws(() => parseZkSyncDeployment({ ...v32, padV32: "yes" }));
  assert.throws(() => parseZkSyncDeployment({ ...full, tradeFeeBps: 600 })); // a v3.1 pad keeps its 1% cap
  assert.equal(parseZkSyncDeployment(full).padV32, undefined);
});
test("v3.2 deployment verifies with the router unwired, and each v3.2 fact blocks activation", async () => {
  const ok = await verifyZkSync(v32Rpc(), v32, now);
  assert.equal(ok.ready, true, JSON.stringify(ok.checks.filter((c) => !c.ok)));
  for (const [f, wrong] of [["router", v32.contracts.router], ["v3lpOff", false], ["tokenFeeBps", 600]]) {
    const client = v32Rpc(); client.fields[v32.contracts.launchpad.toLowerCase()][f] = wrong;
    assert.equal((await verifyZkSync(client, v32, now)).ready, false, f);
  }
  // a v3.1 manifest against a v3.2 pad (router unwired) does not pass either
  assert.equal((await verifyZkSync(v32Rpc(), { ...full, tradeFeeBps: 100 }, now)).ready, false);
});
