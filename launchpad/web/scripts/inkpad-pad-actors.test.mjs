// A trade is never listed under one of the pad's own contracts (lib/server/padActors.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { padContractSet, shownTrader } = await import("../lib/server/padActors.ts");
const ROUTER = "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F", BUNDLER = "0x9e79000000000000000000000000000000a438aa", WALLET = "0x1111111111111111111111111111111111111111";
const cfg = { contracts: { launchpad: "0xD920a16306B13b6C745B0bb61bDd24f3956305F2", padFeeRouter: ROUTER, missing: undefined, zero: "0x0000000000000000000000000000000000000000", padTools: { v3: { bundler: BUNDLER } }, note: "not an address" } };

test("the set holds every address in the chain's contracts, nested ones too, lowercase, never the zero address", () => {
  const s = padContractSet(cfg);
  assert.equal(s.size, 3);
  assert.ok(s.has(ROUTER.toLowerCase()) && s.has(BUNDLER.toLowerCase()));
  assert.equal(padContractSet(null).size, 0);
  assert.equal(padContractSet({}).size, 0);
});
test("a wallet's own trade keeps the wallet", () => {
  assert.equal(shownTrader(WALLET, undefined, padContractSet(cfg)), WALLET);
});
test("a trade the pad recorded under the fee router is shown under the wallet that signed it", () => {
  assert.equal(shownTrader(ROUTER, WALLET, padContractSet(cfg)), WALLET);
  assert.equal(shownTrader(ROUTER.toLowerCase(), WALLET, padContractSet(cfg)), WALLET);
});
test("the router is never shown: no signer read, or a signer that is itself a pad contract, is blank", () => {
  assert.equal(shownTrader(ROUTER, undefined, padContractSet(cfg)), "");
  assert.equal(shownTrader(ROUTER, BUNDLER, padContractSet(cfg)), "");
});
