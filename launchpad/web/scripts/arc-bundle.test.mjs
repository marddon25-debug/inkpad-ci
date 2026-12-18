#!/usr/bin/env node
// Arc v4 bundle: sum -> initialBuyUsdc, pro-rata split (dust stays with the creator), max-wallet
// cap, and transfers only (never an approval, never Multicall3). Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { decodeFunctionData, parseAbi } from "viem";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const B = await import("../lib/arcBundle.ts");
const A = "0x1111111111111111111111111111111111111111", C = "0x2222222222222222222222222222222222222222", D = "0x3333333333333333333333333333333333333333";
const T = "0x4444444444444444444444444444444444444444";

test("sum of USDC rows is the launch's initialBuyUsdc", () => {
  const legs = B.arcBundleUsdc([{ address: A, amount: "10" }, { address: C, amount: "2.5" }, { address: D, amount: "0.000001" }]);
  assert.equal(B.arcBundleTotal(legs), 12_500_001n);
  const pct = B.arcBundleUsdc([{ address: A, amount: "33.33" }, { address: C, amount: "33.33" }, { address: D, amount: "33.34" }], true, "1");
  assert.equal(B.arcBundleTotal(pct), 1_000_000n);
  assert.throws(() => B.arcBundleUsdc([{ address: A, amount: "50" }, { address: C, amount: "40" }], true, "1"), /100%/);
  assert.throws(() => B.arcBundleUsdc([{ address: A, amount: "1" }, { address: A, amount: "1" }]), /duplicate/);
});

test("pro-rata split, rounding dust stays with the creator", () => {
  const legs = B.arcBundleUsdc([{ address: A, amount: "1" }, { address: C, amount: "1" }, { address: D, amount: "1" }]);
  const { legs: out, dust } = B.arcBundleSplit(legs, 1000n);
  assert.deepEqual(out.map((l) => l.tokens), [333n, 333n, 333n]);
  assert.equal(dust, 1n);
  assert.equal(out.reduce((a, l) => a + l.tokens, 0n) + dust, 1000n);
});

test("max-wallet cap check", () => {
  assert.equal(B.arcBundleCapError([5n, 9n], 0n), null);
  assert.equal(B.arcBundleCapError([5n, 9n], 9n), null);
  assert.match(B.arcBundleCapError([5n, 10n], 9n), /Max wallet is 9 tokens; wallet 2/);
});

test("distribution is token.transfer only: no approve, no Multicall3", () => {
  const { legs } = B.arcBundleSplit(B.arcBundleUsdc([{ address: A, amount: "1" }, { address: C, amount: "0" }]), 7n);
  const calls = B.arcBundleCalls(T, legs);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, T);
  const d = decodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), data: calls[0].data });
  assert.deepEqual(d.args, [A, 7n]);
  for (const f of ["lib/arcBundle.ts", "lib/client/arcBundleSend.ts", "components/bundle/ArcBundle.tsx"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /approve|transferFrom|multicall|0xcA11bde05977b3631167028862bE2a173976CA11/i, f);
  }
});

test("bulk paste: address + optional amount, bad lines reported", async () => {
  const { parseBulkWallets } = await import("../lib/arcBundle.ts");
  const a = "0x" + "11".repeat(20), b = "0x" + "22".repeat(20);
  const r = parseBulkWallets(`${a} 5\n${b}\nnope\n\n${a},x`, "2");
  assert.deepEqual(r.rows, [{ address: a, amount: "5" }, { address: b, amount: "2" }]);
  assert.equal(r.bad.length, 2);
});

test("bundle fee: 3% in total by default, the in-tx router fee is never charged twice", () => {
  const total = 1_000_000_000n; // 1,000 USDC
  assert.equal(B.getArcBundleFeeBps(), 300, "the launch-bundle default is 3% (owner rule 2026-10-29)");
  for (const inTx of [0, 30, 299, 300, 450]) {
    const extra = B.arcBundleFee(total, inTx);
    const inTxPaid = (total * BigInt(Math.min(inTx, 300))) / 10_000n;
    assert.equal(extra + inTxPaid, inTx >= 300 ? inTxPaid : (total * 3n) / 100n, `inTx ${inTx}`);
  }
  assert.equal(B.arcBundleFee(total, 30), 27_000_000n); // 2.7% on top of the 0.3% paid in the launch tx
  assert.equal(B.arcBundleFee(total, 450), 0n);
});

test("bundle fee goes first, as a USDC transfer to the recipient, in the same call list", () => {
  const U = "0x5555555555555555555555555555555555555555", R = "0x6666666666666666666666666666666666666666";
  const { legs } = B.arcBundleSplit(B.arcBundleUsdc([{ address: A, amount: "1" }]), 9n);
  const calls = B.arcBundleCalls(T, legs, { usdc: U, recipient: R, amount: 7000n });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].to, U);
  assert.equal(calls[0].leg, legs.length);
  assert.deepEqual(decodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), data: calls[0].data }).args, [R, 7000n]);
  assert.equal(B.arcBundleCalls(T, legs, { usdc: U, recipient: R, amount: 0n }).length, 1);
});
