// What the trade's button says step by step, the money that stays for the network's fee, and the site's fee.
// (The bytes the wallet signs are looked at in scripts/inkpad-swap.test.mjs.)
import test from "node:test";
import assert from "node:assert/strict";

const { siteFee } = await import("../lib/inkpad/oneStep.ts");
const { gasRoom, tooMuch, unitsOf } = await import("../lib/inkpad/spend.ts");
const steps = await import("../lib/inkpad/tradeStep.ts");

test("the site's fee is rounded down, as the router does", () => { assert.equal(siteFee(10n ** 16n, 30), 3n * 10n ** 13n); assert.equal(siteFee(333n, 30), 0n); assert.equal(siteFee(334n, 30), 1n); });
test("a wallet keeps a little ETH for the network's fee, by today's price", () => {
  assert.equal(gasRoom(0n), 2n * 10n ** 13n); assert.equal(gasRoom(6_690_915n), 2n * 10n ** 13n); assert.equal(gasRoom(10n ** 8n), 14n * 10n ** 13n); assert.equal(gasRoom(10n ** 12n), 10n ** 15n);
});
test("more than the wallet holds is said before the wallet is asked, and never on a guess", () => {
  const eth = 10n ** 18n;
  assert.equal(unitsOf("0.5", 18), eth / 2n); assert.equal(unitsOf("12.", 18), 12n * eth); assert.equal(unitsOf("1.5", 6), 1_500_000n); assert.equal(unitsOf("0.0000001", 6), 0n);
  for (const no of ["", ".", "1,5", "abc", "-1", "1e3"]) assert.equal(unitsOf(no, 18), null, no);
  assert.equal(tooMuch("0.51", eth / 2n, 18, "buy"), true); assert.equal(tooMuch("0.5", eth / 2n, 18, "buy"), false);
  assert.equal(tooMuch("5", null, 18, "buy"), false);                       // the balance was not read
  assert.equal(tooMuch("0", 0n, 18, "buy"), false); assert.equal(tooMuch("0.01", 0n, 18, "buy"), true);
  assert.equal(tooMuch("1000.05", 1000n * eth, 18, "sell"), false);         // "Max", rounded up a hair
  assert.equal(tooMuch("1001", 1000n * eth, 18, "sell"), true);
});
test("a wallet on another network: the button says that it is asked to change over, and nothing is lost of its answer", async () => {
  const said = []; globalThis.window = new EventTarget(); window.addEventListener(steps.TRADE_STEP, (e) => said.push(steps.stepText(e.detail)));
  steps.newTrade();
  // (a button that begins to listen a moment later still learns where the trade stands)
  assert.equal(await steps.whileSwitching(async () => (assert.equal(steps.stepText(steps.stepNow()), "Switch to Ink in your wallet"), "moved")), "moved");
  await assert.rejects(steps.whileSwitching(async () => { throw new Error("declined"); }), /declined/);
  steps.askingWallet()(true); // (the trade's own first question is still number one)
  assert.deepEqual(said.slice(1), ["Switch to Ink in your wallet", "Getting the price…", "Switch to Ink in your wallet", "Getting the price…", "Confirm in your wallet", "Landing on Ink…"]);
  delete globalThis.window;
});
test("a launch: every write tells what it waits for, and a question inside a question is told once", async () => {
  const said = []; globalThis.window = new EventTarget(); window.addEventListener(steps.TRADE_STEP, (e) => said.push(steps.stepText(e.detail, "Getting ready…")));
  const write = steps.telling(async (n) => { if (n < 0) throw new Error("declined"); return n * 2; });
  steps.newTrade(); steps.tellPlan(["wrap", "allow", "trade", "allow", "trade"]);
  for (let i = 1; i <= 5; i++) assert.equal(await write(i), i * 2);
  assert.deepEqual(said.slice(2), ["Confirm", "Allow it", "Confirm", "Allow it", "Confirm"].flatMap((w, i) => [`${i + 1} of 5 · ${w} in your wallet`, `${i + 1} of 5 · Landing on Ink…`]));
  said.length = 0; steps.newTrade();
  await assert.rejects(write(-1), /declined/); await write(1);
  assert.deepEqual(said, ["Getting ready…", "Confirm in your wallet", "Getting ready…", "Confirm in your wallet", "Landing on Ink…"]);
  said.length = 0; steps.newTrade(); steps.tellPlan(["allow", "trade"]); // the trade's guard around the write itself
  for (let i = 0; i < 2; i++) { const answered = steps.askingWallet(); await write(1); answered(true); }
  assert.deepEqual([...new Set(said)], ["Getting ready…", "1 of 2 · Allow it in your wallet", "1 of 2 · Landing on Ink…", "2 of 2 · Confirm in your wallet", "2 of 2 · Landing on Ink…"]);
  delete globalThis.window;
});
test("the button says what the trade waits for, step by step", () => {
  const said = []; globalThis.window = new EventTarget(); window.addEventListener(steps.TRADE_STEP, (e) => said.push(steps.stepText(e.detail)));
  steps.newTrade(); steps.tellPlan(["allow", "allow", "trade"]);
  for (let i = 0; i < 3; i++) steps.askingWallet()(true);
  assert.deepEqual(said, ["Getting the price…", "Getting the price…", "1 of 3 · Allow it in your wallet", "1 of 3 · Landing on Ink…", "2 of 3 · Allow it in your wallet", "2 of 3 · Landing on Ink…", "3 of 3 · Confirm in your wallet", "3 of 3 · Landing on Ink…"]);
  said.length = 0; steps.newTrade(); steps.tellPlan(["trade"]); steps.askingWallet()(true);
  assert.deepEqual(said.slice(2), ["Confirm in your wallet", "Landing on Ink…"]);
  said.length = 0; steps.newTrade(); steps.tellPlan(["allow", "trade", "unwrap"]); // (a sale on the curve pays in ETH's token form: one more confirmation brings it over, and it has no other name here)
  for (let i = 0; i < 3; i++) steps.askingWallet()(true);
  assert.deepEqual(said.filter((x) => / in your wallet$/.test(x)), ["1 of 3 · Allow it in your wallet", "2 of 3 · Confirm in your wallet", "3 of 3 · Confirm in your wallet"]);
  said.length = 0; steps.newTrade(); const answered = steps.askingWallet(); answered(true); steps.askingWallet(); // (a route nobody planned)
  assert.deepEqual(said.slice(1), ["Confirm in your wallet", "Landing on Ink…", "Confirm in your wallet"]);
  delete globalThis.window;
});
