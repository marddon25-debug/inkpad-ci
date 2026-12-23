// INK Launcher's buyback-and-burn helpers, offline. The contract itself is tested in contracts/test/InkPadBurner.t.sol.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const B = await import("../lib/inkpad/burn.ts");
const T = "0x00000000000000000000000000000000000000A1";

test("the factory address comes from the build, and nothing else counts", () => {
  assert.equal(B.inkBurnerFactory(""), null);
  assert.equal(B.inkBurnerFactory("0x0000000000000000000000000000000000000000"), null);
  assert.equal(B.inkBurnerFactory("nope"), null);
  assert.equal(B.inkBurnerFactory(` ${T} `), T);
});

test("the salt is the token's own address", () => {
  assert.equal(B.inkBurnSalt(T), "0x00000000000000000000000000000000000000000000000000000000000000a1");
  assert.equal(B.inkBurnSalt("0x12"), null);
});

test("the burn share is a percent from 0 to 100", () => {
  assert.equal(B.inkBurnBps("100"), 10000);
  assert.equal(B.inkBurnBps("0"), 0);
  assert.equal(B.inkBurnBps("62.5"), 6250);
  for (const bad of ["", "101", "-1", "1e2", "5.555", "abc"]) assert.equal(B.inkBurnBps(bad), null, bad);
});

test("a share that is not burned needs a real wallet", () => {
  assert.equal(B.inkBurnProblem({ burnBps: 10000, wallet: "" }), null);
  assert.match(B.inkBurnProblem({ burnBps: null, wallet: T }), /share to burn/);
  assert.match(B.inkBurnProblem({ burnBps: 5000, wallet: "" }), /wallet that receives/);
  assert.match(B.inkBurnProblem({ burnBps: 5000, wallet: "0x000000000000000000000000000000000000dEaD" }), /burn address/);
  assert.match(B.inkBurnProblem({ burnBps: 5000, wallet: T, burner: T.toLowerCase() }), /burner itself/);
  assert.equal(B.inkBurnProblem({ burnBps: 5000, wallet: T }), null);
});

test("the next run's spend follows the contract: the carry whole, then the share of the rest", () => {
  assert.equal(B.inkBurnSpend(10n, 0n, 5000), 5n);
  assert.equal(B.inkBurnSpend(4n, 4n, 5000), 4n);
  assert.equal(B.inkBurnSpend(6n, 4n, 5000), 5n);
  assert.equal(B.inkBurnSpend(6n, 9n, 5000), 6n); // a carry above the balance is capped
  assert.equal(B.inkBurnSpend(6n, 4n, 0), 0n);
  assert.equal(B.inkBurnSpend(0n, 0n, 5000), 0n);
});

test("the floor is the amount at the current price less the tolerance, and unknown without a price", () => {
  // 1 ETH at 0.000001 ETH per token = 1,000,000 tokens; 10% tolerance leaves 900,000
  assert.equal(B.inkBurnFloor(10n ** 18n, 18, 0.000001, 10), 900_000n * 10n ** 18n);
  // 100 USDC (6 decimals) at 0.01 USDC per token = 10,000 tokens; 5% tolerance leaves 9,500
  assert.equal(B.inkBurnFloor(100_000_000n, 6, 0.01, 5), 9_500n * 10n ** 18n);
  assert.equal(B.inkBurnFloor(0n, 18, 0.000001, 10), 0n);
  for (const price of [0, -1, NaN, Infinity]) assert.equal(B.inkBurnFloor(10n ** 18n, 18, price, 10), null);
  assert.equal(B.inkBurnFloor(10n ** 18n, 18, 0.000001, 100), null);
});

test("the panel never runs a buyback without a floor and shows it only after the receipt", () => {
  const s = readFileSync(new URL("../components/inkpad/InkBurnPanel.tsx", import.meta.url), "utf8");
  assert.match(s, /inkBurnFloor\(/);
  assert.match(s, /floor === null/);
  assert.match(s, /const \{ hash \} = await inkSend\(/); // (it answers only with a receipt that says the call did what it was for)
  assert.match(s, /await inkSend\([\s\S]*?setDone\(\{ hash, text \}\)/);
  assert.doesNotMatch(s, /maxUint256/);
});
