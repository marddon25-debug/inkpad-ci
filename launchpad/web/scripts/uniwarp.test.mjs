// lib/uniWarpCore.ts must compute exactly the router addresses UniWarpFactory computes on chain. The expected values
// below are the contract's own, logged by contracts/test/crosschain/UniWarpFactoryFork.t.sol (forks of Arc,
// Robinhood Chain and BNB Chain) for a live Arc launch. A mismatch would make the app wire a route nobody can reach.
import test from "node:test";
import assert from "node:assert/strict";

const { warpRouterAddresses, warpSalt } = await import("../lib/uniWarpCore.ts");
const G = await import("../lib/generated/uniWarp.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");

const token = { address: "0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B", name: "Pad", symbol: "PAD", decimals: 18 };

test("factory address is the one the fork test deployed", () => {
  assert.equal(G.UNIWARP_FACTORY, "0x5A26cf769B723795D8A45519fD5288fC1b8147bc");
});

test("route addresses match the contract's routerAddress() on every chain", () => {
  const r = warpRouterAddresses(token, G.UNIWARP_CHAINS, G.UNIWARP_HOME, G.UNIWARP_FACTORY, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
  assert.equal(r[5042], "0x02FD50C02285799D4f523C4C991aF17546ceA5cA");
  assert.equal(r[4663], "0xd446b4B607D8734DFB2301080aE07EF1ec9a3ba8");
  assert.equal(r[56], "0x4033Df5fb01C54652A0eDA6388bB903eC424B5ef");
});

test("identity is in the salt: another name is another route", () => {
  assert.notEqual(warpSalt(token), warpSalt({ ...token, name: "Not It" }));
  const a = warpRouterAddresses(token, G.UNIWARP_CHAINS, G.UNIWARP_HOME, G.UNIWARP_FACTORY, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
  const b = warpRouterAddresses({ ...token, symbol: "X" }, G.UNIWARP_CHAINS, G.UNIWARP_HOME, G.UNIWARP_FACTORY, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
  for (const id of [5042, 4663, 56]) assert.notEqual(a[id], b[id]);
});

test("generated code hashes are the ones the factory pins", async () => {
  const { keccak256 } = await import("viem");
  assert.equal(keccak256(H.HYP_COLLATERAL_CODE), G.UNIWARP_COLLATERAL_HASH);
  assert.equal(keccak256(H.HYP_SYNTHETIC_CODE), G.UNIWARP_SYNTHETIC_HASH);
});
