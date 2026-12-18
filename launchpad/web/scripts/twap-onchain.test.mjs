// Tab-closed TWAP (lib/twapExecutor.ts): the web's EIP-712 order type and domain are pinned to the Solidity source and
// to a hash vector the contract itself produced (contracts/test/UniTwapExecutor.t.sol test_hash_vector_matches_the_web),
// the slice math mirrors the contract, the 1e36 price scale converts both ways, and submit-time validation.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const X = await import("../lib/twapExecutor.ts");
const SOL = fs.readFileSync(new URL("../../contracts/src/twap/UniTwapExecutor.sol", import.meta.url), "utf8");

const order = (over = {}) => ({
  maker: "0x1111111111111111111111111111111111111111", token: "0x2222222222222222222222222222222222222222",
  quote: "0x3600000000000000000000000000000000000000", venue: "0x4444444444444444444444444444444444444444",
  sell: true, totalIn: 123456789n, slices: 7, interval: 600, start: 1_800_000_000n, deadline: 1_800_004_200n,
  limitPrice: 1055165979034682557n, keeperFeeBps: 10, nonce: 1_800_000_000_000_123n, ...over,
});

test("the order type string and domain match the Solidity source", () => {
  const ts = "TwapOrder(" + X.TWAP_ORDER_TYPES.TwapOrder.map((f) => `${f.type} ${f.name}`).join(",") + ")";
  assert.ok(SOL.includes(`"${ts}"`), `typehash drift: ${ts}`);
  assert.ok(SOL.includes('EIP712("UniTwapExecutor", "1")'));
  assert.ok(SOL.includes("PRICE_ONE = 1e36") && X.PRICE_ONE === 10n ** 36n);
  assert.ok(SOL.includes(`MAX_KEEPER_FEE_BPS = 50`) && X.TWAP_KEEPER_FEE_BPS <= 50);
});

test("hash vector: the web's digest equals the contract's hashOrder", () => {
  const h = X.twapOrderHash(order(), "0x7777777777777777777777777777777777777777", 5042);
  assert.equal(h, VECTOR);
});

test("slice amounts mirror the contract (remainder on the last slice)", () => {
  const o = order();
  let sum = 0n;
  for (let i = 0; i < o.slices; i++) sum += X.sliceAmount(o, i);
  assert.equal(sum, o.totalIn);
  assert.equal(X.sliceAmount(o, 0), 17636684n);
  assert.equal(X.sliceAmount(o, 6), 123456789n - 17636684n * 6n);
});

test("slice windows are half-open [open, close)", () => {
  const o = order();
  assert.deepEqual(X.sliceWindow(o, 0), { open: 1_800_000_000, close: 1_800_000_600 });
  assert.equal(X.sliceWindow(o, 1).open, X.sliceWindow(o, 0).close);
});

test("price limit: per-token USD to the 1e36 scale and back", () => {
  // UNIPAD on the Arc fork: 1.055165979e-6 USDC per token, 18-dec token, 6-dec USDC -> ~1.055e18 per 1e36
  const l = X.limitPriceFrom(0.000001055165979, 18, 6, false);
  assert.equal(l, 1055165979000000000n);
  assert.ok(Math.abs(X.limitPriceToNumber(l, 18, 6) - 0.000001055165979) < 1e-15);
  // a 1-USDC-per-token limit
  assert.equal(X.limitPriceFrom(1, 18, 6, true), 10n ** 24n);
  // rounding in the maker's favour when the scale divides (token decimals > quote + 18)
  assert.equal(X.limitPriceFrom(1.5, 42, 6, false), 1n);
  assert.equal(X.limitPriceFrom(1.5, 42, 6, true), 2n);
  assert.throws(() => X.limitPriceFrom(0, 18, 6, false));
});

test("validation refuses what the contract or the keeper could never run", () => {
  const now = 1_800_000_000;
  assert.equal(X.validateTwapOrder(order({ start: BigInt(now) }), now), null);
  assert.match(X.validateTwapOrder(order({ slices: 1 }), now), /slices/);
  assert.match(X.validateTwapOrder(order({ interval: 30 }), now), /apart/);
  assert.match(X.validateTwapOrder(order({ limitPrice: 0n }), now), /limit/);
  assert.match(X.validateTwapOrder(order({ keeperFeeBps: 50 }), now), /keeper fee/);
  assert.match(X.validateTwapOrder(order({ quote: "0x2222222222222222222222222222222222222222" }), now), /same/);
  assert.match(X.validateTwapOrder(order({ deadline: 1_800_000_100n }), now), /deadline/);
  assert.match(X.validateTwapOrder(order(), now + 5_000), /expired/);
});

test("JSON round trip keeps every bigint exact", () => {
  const o = order({ maker: "0xabcdef0000000000000000000000000000000001" });
  const back = X.fromJson(JSON.parse(JSON.stringify(X.toJson(o))));
  assert.equal(back.totalIn, o.totalIn);
  assert.equal(back.nonce, o.nonce);
  assert.equal(back.maker.toLowerCase(), o.maker.toLowerCase());
  assert.equal(X.twapOrderHash(back, "0x7777777777777777777777777777777777777777"), X.twapOrderHash(o, "0x7777777777777777777777777777777777777777"));
});

test("the feature is dark until the executor address is set", () => {
  assert.equal(X.twapExecutorAddress({}), null);
  assert.equal(X.twapExecutorAddress({ NEXT_PUBLIC_TWAP_EXECUTOR_ARC: "nope" }), null);
  assert.equal(X.twapExecutorAddress({ NEXT_PUBLIC_TWAP_EXECUTOR_ARC: "0x7777777777777777777777777777777777777777" }), "0x7777777777777777777777777777777777777777");
});

test("contract errors read as plain words", () => {
  assert.equal(X.twapErrorText('reverted with custom error "LimitNotMet()"'), "price outside your limit");
  assert.equal(X.twapErrorText("Missed()"), "slice window passed");
});

const VECTOR = "0xfdc593311cbcbf2588afb3d82b97a660253267b829ad846e0bed390e88376349"; // from contracts test_hash_vector_matches_the_web
