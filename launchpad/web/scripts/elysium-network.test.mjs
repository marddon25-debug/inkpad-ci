import assert from "node:assert/strict";
import { test } from "node:test";
import { ELYSIUM_ADD_PARAMS, ensureElysiumOn, isUnknownChain } from "../lib/elysium/network.ts";

// a wallet that does not know Elysium until it is added; `unknown` = how IT says so; `autoSwitch` = switches on add
function wallet({ unknown, autoSwitch = false, rejectAdd = false, rejectSwitch = false } = {}) {
  let chain = "0x3e7", known = new Set(["0x3e7", "0x1"]);
  const calls = [];
  return {
    calls,
    request: async ({ method, params }) => {
      calls.push(method);
      if (method === "eth_chainId") return chain;
      if (method === "wallet_switchEthereumChain") {
        if (rejectSwitch) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        const id = params[0].chainId;
        if (!known.has(id)) throw unknown();
        chain = id; return null;
      }
      if (method === "wallet_addEthereumChain") {
        if (rejectAdd) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        assert.deepEqual(params[0], ELYSIUM_ADD_PARAMS);
        known.add(params[0].chainId);
        if (autoSwitch) chain = params[0].chainId;
        return null;
      }
      throw new Error("unexpected " + method);
    },
    get chain() { return chain; },
  };
}

const shapes = {
  metamask: () => Object.assign(new Error("Unrecognized chain ID \"0x1863d\". Try adding the chain using wallet_addEthereumChain first."), { code: 4902 }),
  rabby: () => Object.assign(new Error("Unrecognized chain ID"), { code: -32603 }),
  mobileWrapped: () => Object.assign(new Error("Internal JSON-RPC error."), { code: -32603, data: { originalError: { code: 4902, message: "Unrecognized chain" } } }),
  okx: () => Object.assign(new Error("Chain 0x1863d has not been added to the wallet"), { code: 4100 }),
};

for (const [name, unknown] of Object.entries(shapes)) {
  test(`a wallet without Elysium (${name}): switch fails -> add -> switch, ending on 99901`, async () => {
    const w = wallet({ unknown });
    await ensureElysiumOn(w);
    assert.equal(w.chain, "0x1863d");
    assert.deepEqual(w.calls, ["eth_chainId", "wallet_switchEthereumChain", "wallet_addEthereumChain", "eth_chainId", "wallet_switchEthereumChain"]);
  });
}

test("a wallet that switches when adding is not asked again; one already on Elysium is not asked at all", async () => {
  const w = wallet({ unknown: shapes.metamask, autoSwitch: true });
  await ensureElysiumOn(w);
  assert.equal(w.calls.filter((m) => m === "wallet_switchEthereumChain").length, 1);
  const on = wallet({ unknown: shapes.metamask }); await ensureElysiumOn(on); // adds it
  on.calls.length = 0; await ensureElysiumOn(on);
  assert.deepEqual(on.calls, ["eth_chainId"]);
});

test("a declined add or switch says so; a different error is not mistaken for an unknown chain", async () => {
  await assert.rejects(ensureElysiumOn(wallet({ unknown: shapes.metamask, rejectAdd: true })), /Adding Elysium was declined/);
  await assert.rejects(ensureElysiumOn(wallet({ unknown: shapes.metamask, rejectSwitch: true })), /Switching to Elysium was declined/);
  assert.equal(isUnknownChain(Object.assign(new Error("execution reverted"), { code: -32000 })), false);
  assert.equal(ELYSIUM_ADD_PARAMS.chainId, "0x" + (99901).toString(16));
  assert.equal(ELYSIUM_ADD_PARAMS.rpcUrls[0], "https://elyspad-api.fly.dev/rpc");
});

test("every Elysium switch in the app goes through the helper", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(src("lib/client/exec.ts"), /if \(chainId === ELYSIUM_CHAIN\) return ensureElysiumNetwork\(\);/);
  assert.match(src("lib/client/elysiumBridge.ts"), /chainId === ELYSIUM_ID \? ensureElysiumNetwork\(\)/);
  for (const f of ["components/elysium/ElysiumSwapCard.tsx", "components/elysium/ElysiumMarket.tsx"]) {
    assert.ok(!/switchChain\(/.test(src(f)), `${f} switches itself`);
    assert.match(src(f), /ensureElysiumNetwork\(\)/);
  }
});

test("Elysium's launch-bundle fee never exceeds the live LaunchBundler's on-chain cap (fee>max would revert the bundle)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../lib/client/padFee.ts", import.meta.url), "utf8");
  assert.match(src, /export const LAUNCH_BUNDLER_MAX_FEE_BPS = 100;/);
  assert.match(src, /Math\.min\(Number\(ARC_BUNDLE_FEE_BPS\), LAUNCH_BUNDLER_MAX_FEE_BPS\)/);
});

test("Elysium bundle fee is 1% (owner 2026-11-09, \"need to be the cheapest\"): trades, the dashboard and the launch bundle", async () => {
  const { readFileSync } = await import("node:fs");
  const r = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  assert.match(r("lib/bundle/specs/elysium.ts"), /export const ELYSIUM_BUNDLE_FEE_BPS = 100;/);
  assert.match(r("lib/client/bundle/elysiumEngine.ts"), /bundleFeeBps: ELYSIUM_BUNDLE_FEE_BPS/);
  assert.match(r("components/bundle/BundleDashboard.tsx"), /const feeOf = \(n: number\) => E\.bundleFeeBps \?\? bundleFeeBps\(n\)/);
  assert.doesNotMatch(r("components/bundle/BundleDashboard.tsx").split("E.bundleFeeBps ?? bundleFeeBps(n);")[1], /[^.\w]bundleFeeBps\(/, "every fee on the page goes through feeOf");
  assert.match(r("components/bundle/MultiChainBundle.tsx"), /chain === ELYSIUM \? ELYSIUM_BUNDLE_FEE_BPS/);
  assert.match(r("lib/client/padFee.ts"), /Math\.max\(ELYSIUM_BUNDLE_FEE_BPS, elysiumBundleBps\(\)\)/, "launch bundle: 1% in all, no remainder transfer");
});

test("Elysium Fund & buy honours feeBps 0 (as on Arc): the engine passes it to the adapter, the adapter uses it", async () => {
  const fs = await import("node:fs");
  const eng = fs.readFileSync(new URL("../lib/client/bundle/elysiumEngine.ts", import.meta.url), "utf8");
  const evm = fs.readFileSync(new URL("../lib/client/bundle/evmAdapter.ts", import.meta.url), "utf8");
  assert.match(eng, /feeBps: p\.feeBps/, "fundSameChain forwards feeBps to adapter.fund");
  assert.match(eng, /plan\(p\.wallets, p\.feeBps\)/, "the shown plan uses the same fee");
  assert.match(evm, /feeAt\(sum, p\.feeBps \?\? BUNDLE_FUND_FEE_BPS\)/, "adapter.fund charges p.feeBps when given");
});

test("Elysium bundle defaults are HYPE-sized, not Arc's dollar amounts (50 HYPE ≈ $4,300)", async () => {
  const fs = await import("node:fs");
  const eng = fs.readFileSync(new URL("../lib/client/bundle/elysiumEngine.ts", import.meta.url), "utf8");
  const dash = fs.readFileSync(new URL("../components/bundle/BundleDashboard.tsx", import.meta.url), "utf8");
  const m = /defaults: \{ budget: "([\d.]+)"/.exec(eng);
  assert.ok(m && Number(m[1]) <= 1, `Elysium default budget ${m?.[1]} HYPE`);
  assert.doesNotMatch(dash, /useState\("50"\)/, "the dashboard reads its starting budget from the engine");
});

test("Elysium bundle trades every token type: wrapped-HYPE v4 pools wrap/approve/unwrap, every router floor is simulated", async () => {
  const fs = await import("node:fs");
  const ad = fs.readFileSync(new URL("../lib/client/bundle/elysiumAdapter.ts", import.meta.url), "utf8");
  const mk = fs.readFileSync(new URL("../lib/elysium/market.ts", import.meta.url), "utf8");
  // v4 pools paired with a wrapped HYPE (WHYPE 0xba87, Kleos' 0x0269…eef): the ERC-20 route, never the native-only throw
  assert.match(ad, /if \(t\.pool\.v === "v4" && side !== NATIVE_Z\) return wrappedV4Route\(/);
  assert.match(mk, /quote\.toLowerCase\(\) !== NATIVE && !erc20\) throw/);
  // floors come from the router's own simulated answer: an indexer-price floor reverted Boxa buys InsufficientOutput
  assert.doesNotMatch(ad, /quote\(t, buy/);
  assert.match(ad, /const raw = \(await pub\.call\(\{ account: getAddress\(who\), to: router, data: call\(0n\), value \}\)\)\.data;/);
});
