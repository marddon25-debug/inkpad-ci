// The deployer's tools: which tokens are a wallet's own, and which tools are offered on each (lib/inkpad/deployer.ts).
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { bundleable, hasVault, launchedBy, toolsOn } = await import("../lib/inkpad/deployer.ts");

const A = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", ME = "0xe93685D5bb153eBAFAbDd54aD66647A818b51040", ZERO = "0x" + "0".repeat(40);
const t = (more = {}) => ({ address: A, creator: ME, createdAt: 10, mode: "V3LP", graduated: false, quoteSymbol: "WETH", taxBps: 600, vault: ZERO, ...more });
const all = { sender: true, burner: true }, names = (x, on = all) => toolsOn(x, on).map((k) => k.name);

test("a wallet's own launches: whatever case the address is written in, newest first, and nobody else's", () => {
  const list = [t({ address: "a", createdAt: 5 }), t({ address: "b", creator: ZERO }), t({ address: "c", createdAt: 9, creator: ME.toLowerCase() }), t({ address: "d", createdAt: 0 }), t({ address: "e", creator: undefined })];
  assert.deepEqual(launchedBy(list, ME.toUpperCase().replace("0X", "0x")).map((x) => x.address), ["c", "a", "d"]);
  assert.deepEqual(list.map((x) => x.address), ["a", "b", "c", "d", "e"], "the page's own list is left in its order");
  assert.deepEqual(launchedBy([], ME), []);
});

test("the Bundler is offered only where its desk can load the token", () => {
  assert.ok(bundleable(t()) && bundleable(t({ mode: "CURVE", graduated: true })));
  assert.ok(!bundleable(t({ mode: "CURVE" })), "still on its curve");
  assert.ok(!bundleable(t({ quoteSymbol: "USDC" })), "paired with a dollar coin");
  assert.deepEqual(names(t({ mode: "CURVE" })), ["Multisender", "Creator tax"]);
});

test("each tool is offered only where there is something to do, and leads to this very token", () => {
  const vault = "0x" + "ab".repeat(20);
  assert.deepEqual(names(t({ vault })), ["Bundler", "Multisender", "Creator tax", "Buyback and burn"]);
  assert.deepEqual(names(t({ vault }), { sender: false, burner: false }), ["Bundler", "Creator tax"], "what this build has not switched on is not offered");
  assert.deepEqual(names(t({ taxBps: 0 })), ["Bundler", "Multisender"], "no tax: nothing to collect");
  assert.deepEqual(names(t({ vault: ZERO })), ["Bundler", "Multisender", "Creator tax"], "no contract that holds the tax: nothing to burn from");
  for (const k of toolsOn(t({ vault }), all)) assert.ok(k.href.toLowerCase().includes(A.toLowerCase()), `${k.name}: ${k.href}`);
  assert.deepEqual(toolsOn(t({ address: "0x12" }), all), [], "no such address: no links");
  assert.ok(!hasVault({ vault: undefined }) && !hasVault({ vault: ZERO }) && hasVault({ vault }));
});
