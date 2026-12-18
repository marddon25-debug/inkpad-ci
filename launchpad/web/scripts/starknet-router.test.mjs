// StarkPad Router, offline: the split optimizer, the calldata the contract deserializes, and the
// V2 math the contract runs (same numbers as cairo/router's v2_out).
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const A = await import("../lib/starknet/aggregator.ts");

/** A constant-product pool's curve at k/chunks of `amount`. */
const pool = (r0, r1, feeBps, amount, chunks) => Array.from({ length: chunks }, (_, i) => A.v2Out((amount * BigInt(i + 1)) / BigInt(chunks), r0, r1, BigInt(feeBps)));
const curve = (outs, id, extra = {}) => ({ outs, pools: [id], touches: [extra.touch ?? id], fixedCost: 0n, ...extra });

test("two equal pools: the split is even and beats either alone", () => {
  const amount = 10_000n * 10n ** 18n, chunks = 20;
  const p = pool(100_000n * 10n ** 18n, 100_000n * 10n ** 18n, 30, amount, chunks);
  const a = A.allocate([curve(p, "a"), curve(p, "b")], chunks);
  assert.deepEqual(a.chunks, [10, 10]);
  assert.ok(a.out > p[chunks - 1]);
});

test("a pool 3x deeper takes about 3/4", () => {
  const amount = 10_000n * 10n ** 18n, chunks = 20;
  const deep = pool(300_000n * 10n ** 18n, 300_000n * 10n ** 18n, 30, amount, chunks);
  const thin = pool(100_000n * 10n ** 18n, 100_000n * 10n ** 18n, 30, amount, chunks);
  const a = A.allocate([curve(thin, "t"), curve(deep, "d")], chunks);
  assert.equal(a.chunks[0] + a.chunks[1], chunks);
  assert.ok(a.chunks[1] >= 14 && a.chunks[1] <= 16, `deep got ${a.chunks[1]}`);
});

test("a path's gas keeps a tiny trade on one path", () => {
  const amount = 10n ** 18n, chunks = 20;
  const p = pool(10n ** 24n, 10n ** 24n, 30, amount, chunks);
  const gas = 10n ** 16n; // more than splitting could ever gain on 1 token
  const a = A.allocate([curve(p, "a", { fixedCost: gas }), curve(p, "b", { fixedCost: gas })], chunks);
  assert.equal(a.chunks.filter((c) => c > 0).length, 1);
});

test("two paths over the same pool are never both used", () => {
  const amount = 10_000n * 10n ** 18n, chunks = 20;
  const p = pool(100_000n * 10n ** 18n, 100_000n * 10n ** 18n, 30, amount, chunks);
  const a = A.allocate([{ outs: p, pools: ["x", "y"], touches: [], fixedCost: 0n }, { outs: p, pools: ["y", "z"], touches: [], fixedCost: 0n }], chunks);
  assert.equal(a.chunks.filter((c) => c > 0).length, 1);
});

test("AVNU never runs beside a direct path on a venue/pair it routes through; other venues are fine", () => {
  const amount = 10_000n * 10n ** 18n, chunks = 20;
  const p = pool(100_000n * 10n ** 18n, 100_000n * 10n ** 18n, 30, amount, chunks);
  const blocked = A.allocate([curve(p, "ekubo:1", { touch: "ekubo~ab" }), { outs: p, pools: ["avnu"], touches: ["ekubo~ab"], aggregator: true, fixedCost: 0n }], chunks);
  assert.equal(blocked.chunks.filter((c) => c > 0).length, 1);
  const ok = A.allocate([curve(p, "nostra:1", { touch: "nostra~ab" }), { outs: p, pools: ["avnu"], touches: ["ekubo~ab"], aggregator: true, fixedCost: 0n }], chunks);
  assert.deepEqual(ok.chunks, [10, 10]);
  // Two Ekubo fee tiers of one pair DO split (exact pools differ; only an aggregator is coarse).
  const tiers = A.allocate([curve(p, "ekubo:1", { touch: "ekubo~ab" }), curve(p, "ekubo:2", { touch: "ekubo~ab" })], chunks);
  assert.deepEqual(tiers.chunks, [10, 10]);
});

test("a path that cannot fill the whole size still takes a share", () => {
  const amount = 1_000n, chunks = 10;
  const capped = Array.from({ length: chunks }, (_, i) => (i < 3 ? BigInt((i + 1) * 100) : 0n)); // fills up to 3/10 only
  const deep = Array.from({ length: chunks }, (_, i) => BigInt((i + 1) * 90));
  const a = A.allocate([curve(capped, "c"), curve(deep, "d")], chunks);
  assert.deepEqual(a.chunks, [3, 7]);
  assert.equal(A.amountsOf(a.chunks, amount, chunks).reduce((s, x) => s + x, 0n), amount);
});

test("amounts add up exactly; the remainder goes to the biggest share", () => {
  const amounts = A.amountsOf([7, 13], 1_000_003n, 20);
  assert.equal(amounts[0] + amounts[1], 1_000_003n);
  assert.equal(amounts[0], 350_001n); // floor(1,000,003·7/20); the 13-chunk share takes the remainder
});

test("calldata: the router's Serde layout, exact approve, refusals", () => {
  const ekubo = { venue: "ekubo", pool: "0x0", tokenIn: "0xa", tokenOut: "0xb", params: ["0xa", "0xb", "0x1", "0x3e8", "0x0", "0x5", "0x0", "0x0"], id: "e", label: "Ekubo" };
  const nostra = { venue: "nostra", pool: "0x77", tokenIn: "0xa", tokenOut: "0xb", params: [], id: "n", label: "Nostra" };
  const calls = A.routerCalls("0x123", { tokenIn: "0xa", amountIn: 1000n, tokenOut: "0xb", minOut: 900n, recipient: "0xbeef", deadline: 1_800_000_000, paths: [{ amountIn: 600n, hops: [ekubo] }, { amountIn: 400n, hops: [nostra] }] });
  assert.deepEqual(calls[0], { contract_address: "0xa", entry_point: "approve", calldata: ["0x123", "0x3e8", "0x0"] });
  assert.deepEqual(calls[1].calldata, [
    "0xa", "0x3e8", "0x0", "0xb", "0x384", "0x0", "0xbeef", "0x6b49d200", "0x2",
    "0x258", "0x1", "0x0", "0x0", "0xb", "0x8", "0xa", "0xb", "0x1", "0x3e8", "0x0", "0x5", "0x0", "0x0",
    "0x190", "0x1", "0x1", "0x77", "0xb", "0x0",
  ]);
  assert.throws(() => A.routerSwapCalldata({ tokenIn: "0xa", amountIn: 1001n, tokenOut: "0xb", minOut: 1n, recipient: "0x1", deadline: 1, paths: [{ amountIn: 1000n, hops: [ekubo] }] }), /add up/);
  assert.throws(() => A.routerSwapCalldata({ tokenIn: "0xa", amountIn: 1n, tokenOut: "0xb", minOut: 1n, recipient: "0x1", deadline: 1, paths: [{ amountIn: 1n, hops: [ekubo, ekubo, ekubo, ekubo, ekubo] }] }), /1 to 4 hops/);
});

test("V2 math: JediSwap's 997/1000 exactly", () => {
  const out = A.v2Out(10n ** 18n, 50n * 10n ** 18n, 100_000n * 10n ** 6n, 30n);
  const uni = (10n ** 18n * 997n * 100_000n * 10n ** 6n) / (50n * 10n ** 18n * 1000n + 10n ** 18n * 997n);
  assert.equal(out, uni);
});
