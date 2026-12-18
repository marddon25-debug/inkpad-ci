// Early-buy permits: the server's hash and signature are byte-identical to what the Cairo tests pin
// (cairo/starkpad/tests/test_buyback_unit.cairo, test_buyback_fork.cairo), and eligibility needs the
// 0.1% $STARKPAD minimum at the snapshot AND at the latest block.
import { test } from "node:test";
import assert from "node:assert/strict";
import { earlyEligible, earlyHash, earlySignerAddress, signEarlyPermit } from "../lib/starknet/earlyPermit.ts";

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil #0, public test key
const MAX5 = 5_000_000_000_000_000_000_000_000n;
const MIN = 1_000_000n * 10n ** 18n; // 0.1% of $STARKPAD's 1B supply

test("hash matches the Cairo token", () => {
  assert.equal(BigInt(earlyHash("0x5157", "0xb0b", MAX5, 1792000600)), 0x39c8c612882333d01aa8a56329dcee23b80ab1b5205f45fd3b19011a1dec27en);
  assert.equal(BigInt(earlyHash("0x1234567", "0x7777", MAX5, 1792000600)), 0x25f5ae6d11da951fc48fae4c8ff5183e0f8c7ce78951ec5b3f2732d604b55f7n);
});

test("signature is the one the Cairo tests verify on chain", async () => {
  const p = await signEarlyPermit(KEY, "0x5157", "0xb0b", MAX5, 1792000600);
  assert.equal(BigInt(p.r), 0xc50e5b896857964136ac01443ecc53255255d9f57cc35b825b372863916c5397n);
  assert.equal(BigInt(p.s), 0x66e33ed5d8767cb1e9ae4697f48d6b9a639e21fb9124924cb476eb67f857b93fn);
  assert.equal(p.yParity, 1);
  assert.equal(p.call.entrypoint, "early_register");
  assert.equal(p.call.calldata.length, 8);
  assert.equal(earlySignerAddress(KEY), "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
});

test("eligibility needs the minimum at the snapshot and now", () => {
  assert.equal(earlyEligible(MIN, MIN, MIN), true);
  assert.equal(earlyEligible(MIN - 1n, MIN * 5n, MIN), false); // bought/moved in after the launch
  assert.equal(earlyEligible(MIN * 5n, MIN - 1n, MIN), false); // moved out since
  assert.equal(earlyEligible(0n, 0n, 0n), false);
});
