// A pool token's trade in one confirmation: node --test scripts/inkpad-onestep.test.mjs
// What is encoded is decoded again here and compared with what was meant: this is the call the wallet signs.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeAbiParameters, decodeFunctionData, keccak256 } from "viem";

const { buyCall, sellCall, siteFee, allowsNeeded, UNI_ROUTER_ABI, ALLOW_SECONDS } = await import("../lib/inkpad/oneStep.ts");
const { gasRoom, tooMuch, unitsOf } = await import("../lib/inkpad/spend.ts");
const steps = await import("../lib/inkpad/tradeStep.ts");

const WETH = "0x4200000000000000000000000000000000000006", TOKEN = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", HIGH = "0x99C7A1C652Ee73379b0292318603de5636187743";
const HOOK = "0xd167236F7853DAb7b3DddA66E6AC5ebE98252044", PAID = "0xa6274c9b22C127143B201294EDdc51C344444444";
const CALLER = "0x0000000000000000000000000000000000000001", ITSELF = "0x0000000000000000000000000000000000000002";
const keyOf = (t) => ({ ...(BigInt(t) < BigInt(WETH) ? { currency0: t, currency1: WETH } : { currency0: WETH, currency1: t }), fee: 0, tickSpacing: 60, hooks: HOOK });
const KEY = [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }];
const SWAP = [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: KEY }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] }];
const list = (...types) => types.map((type) => ({ type }));
const open = (data) => {
  const { functionName, args: [commands, inputs, deadline] } = decodeFunctionData({ abi: UNI_ROUTER_ABI, data });
  assert.equal(functionName, "execute");
  return { commands, inputs, deadline };
};
const plan = (input) => { const [actions, params] = decodeAbiParameters(list("bytes", "bytes[]"), input); return { actions, params }; };
const step = (t, over = {}) => ({ key: keyOf(t), token: t, weth: WETH, amount: 10n ** 16n, minOut: 7n * 10n ** 23n, fee: { bps: 30, recipient: PAID }, deadline: 1_800_000_000n, ...over });

for (const t of [TOKEN, HIGH]) test(`a buy of ${t.slice(0, 6)}: ETH is wrapped, the site's fee leaves first, the pool pays the buyer at least the floor`, () => {
  const { commands, inputs, deadline } = open(buyCall(step(t)));
  assert.equal(commands, "0x0b0610"); assert.equal(deadline, 1_800_000_000n);
  assert.deepEqual(decodeAbiParameters(list("address", "uint256"), inputs[0]), [ITSELF, 10n ** 16n]);
  assert.deepEqual(decodeAbiParameters(list("address", "address", "uint256"), inputs[1]), [WETH, PAID, 30n]);
  const { actions, params } = plan(inputs[2]);
  assert.equal(actions, "0x0b060e");
  assert.deepEqual(decodeAbiParameters(list("address", "uint256", "bool"), params[0]), [WETH, 1n << 255n, false]); // the router pays with all it holds
  const [s] = decodeAbiParameters(SWAP, params[1]);
  assert.deepEqual([s.poolKey, s.zeroForOne, s.amountIn, s.amountOutMinimum, s.hookData], [keyOf(t), t === HIGH, 0n, 7n * 10n ** 23n, "0x"]);
  assert.deepEqual(decodeAbiParameters(list("address", "address", "uint256"), params[2]), [t, CALLER, 0n]);
});

for (const t of [TOKEN, HIGH]) test(`a sell of ${t.slice(0, 6)}: the seller's tokens pay the pool, the fee leaves, ETH is paid out at or above the floor`, () => {
  const { commands, inputs } = open(sellCall(step(t, { amount: 5n * 10n ** 23n, minOut: 123n })));
  assert.equal(commands, "0x10060c");
  const { actions, params } = plan(inputs[0]);
  assert.equal(actions, "0x060b0e");
  const [s] = decodeAbiParameters(SWAP, params[0]);
  assert.deepEqual([s.poolKey, s.zeroForOne, s.amountIn, s.amountOutMinimum], [keyOf(t), t === TOKEN, 5n * 10n ** 23n, 0n]);
  assert.deepEqual(decodeAbiParameters(list("address", "uint256", "bool"), params[1]), [t, 0n, true]); // the seller pays, through Permit2
  assert.deepEqual(decodeAbiParameters(list("address", "address", "uint256"), params[2]), [WETH, ITSELF, 0n]);
  assert.deepEqual(decodeAbiParameters(list("address", "address", "uint256"), inputs[1]), [WETH, PAID, 30n]);
  assert.deepEqual(decodeAbiParameters(list("address", "uint256"), inputs[2]), [CALLER, 123n]);
});

test("with no site fee the fee step is left out (the router refuses a fee of zero)", () => {
  const none = { fee: { bps: 0, recipient: PAID } };
  assert.equal(open(buyCall(step(TOKEN, none))).commands, "0x0b10"); assert.equal(open(sellCall(step(TOKEN, none))).commands, "0x100c");
});
test("an empty amount, no floor, or another pool's coin is refused", () => {
  for (const bad of [{ amount: 0n }, { minOut: 0n }, { amount: 1n << 127n }]) { assert.throws(() => buyCall(step(TOKEN, bad))); assert.throws(() => sellCall(step(TOKEN, bad))); }
  assert.throws(() => sellCall({ ...step(TOKEN), key: keyOf(HIGH) }), /does not hold/);
});
test("the exact call that was simulated on Ink mainnet has not changed", () => {
  assert.equal(keccak256(buyCall(step(TOKEN))), "0xb2bbf7376a3dc424a854eaed46e461740d1428a2b93b60fe41e15dd7765bdf35"); assert.equal(keccak256(sellCall(step(TOKEN))), "0xd6c196615784a1a3ef44c313e4b3e68fbdfe8a0e98b54830ad932da8dafcc983");
});
test("the site's fee is rounded down, as both routers do", () => { assert.equal(siteFee(10n ** 16n, 30), 3n * 10n ** 13n); assert.equal(siteFee(333n, 30), 0n); assert.equal(siteFee(334n, 30), 1n); });
test("what a sell still has to be allowed", () => {
  const max = (1n << 160n) - 1n, now = 1_800_000_000, ask = (a, b, until) => Object.values(allowsNeeded({ toPermit2: a, toRouter: b, until }, 100n, now)).filter(Boolean).length;
  assert.equal(ask(0n, 0n, 0), 2);                          // the first sell of a token
  assert.equal(ask(max, max, now + ALLOW_SECONDS), 0);      // every one after it
  assert.equal(ask(max, max, now + 60), 1);                 // about to run out
  assert.equal(ask(99n, max, now + ALLOW_SECONDS), 1); assert.equal(ask(max, 99n, now + ALLOW_SECONDS), 1);
});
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
  said.length = 0; steps.newTrade(); steps.tellPlan(["allow", "trade", "unwrap"]); // a sale on the curve pays in WETH: it is ETH after the last one
  for (let i = 0; i < 3; i++) steps.askingWallet()(true);
  assert.deepEqual(said.filter((x) => / in your wallet$/.test(x)), ["1 of 3 · Allow it in your wallet", "2 of 3 · Confirm in your wallet", "3 of 3 · Unwrap it to ETH in your wallet"]);
  said.length = 0; steps.newTrade(); const answered = steps.askingWallet(); answered(true); steps.askingWallet(); // (a route nobody planned)
  assert.deepEqual(said.slice(1), ["Confirm in your wallet", "Landing on Ink…", "Confirm in your wallet"]);
  delete globalThis.window;
});
