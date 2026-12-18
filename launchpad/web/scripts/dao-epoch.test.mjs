#!/usr/bin/env node
// THE DAO EPOCH MATH (lib/dao/epoch.ts): time-weighted holder shares, never over-allocating,
// and Merkle proofs in the exact layout EpochDistributor.sol verifies.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { tokenBlockWeights, allocate, buildTree, verifyProof, leafHash } = await import("../lib/dao/epoch.ts");

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const POOL = "0x0000000000000000000000000000000000000f00";
const Z = "0x0000000000000000000000000000000000000000";
const tr = (from, to, value, block, logIndex = 0) => ({ from, to, value: BigInt(value), block: BigInt(block), logIndex });

test("a holder for the whole window outweighs one who bought one block before the end", () => {
  const transfers = [
    tr(Z, POOL, 1_000_000, 1), // mint into the pool (excluded)
    tr(POOL, A, 100, 5), // A buys before the window
    tr(POOL, B, 10_000, 199), // B buys 100x more, one block before the end
  ];
  const w = tokenBlockWeights(transfers, 100n, 200n, new Set([POOL]));
  assert.equal(w.get(A), 100n * 100n);
  assert.equal(w.get(B), 10_000n * 1n);
  assert.equal(w.has(POOL), false, "the pool neither earns nor dilutes");
});

test("selling mid-window earns only the blocks held", () => {
  const transfers = [tr(POOL, A, 50, 10), tr(A, POOL, 50, 150)];
  const w = tokenBlockWeights(transfers, 100n, 200n, new Set([POOL]));
  assert.equal(w.get(A), 50n * 50n);
});

test("an incomplete history is refused rather than paid", () => {
  assert.throws(() => tokenBlockWeights([tr(A, B, 5, 150)], 100n, 200n, new Set()), /negative balance/);
});

test("allocation never exceeds the pool", () => {
  const w = new Map([[A, 1n], [B, 2n]]);
  const out = allocate(100n, w);
  const sum = [...out.values()].reduce((s, v) => s + v, 0n);
  assert.ok(sum <= 100n);
  assert.equal(out.get(A), 33n);
  assert.equal(out.get(B), 66n);
});

test("every proof verifies, a wrong amount does not, and leaves match the Solidity layout", () => {
  const m = new Map();
  for (let i = 1; i <= 7; i++) m.set(`0x${i.toString(16).padStart(40, "0")}`, BigInt(i * 1000));
  const t = buildTree(m);
  for (const [acct, c] of Object.entries(t.claims)) {
    assert.ok(verifyProof(t.root, acct, BigInt(c.amount), c.proof), acct);
    assert.ok(!verifyProof(t.root, acct, BigInt(c.amount) + 1n, c.proof));
  }
  assert.equal(t.total, 28_000n);
  // keccak256(bytes.concat(keccak256(abi.encode(address(0xa11ce), uint256(12e6))))) computed with `cast`
  assert.equal(
    leafHash("0x00000000000000000000000000000000000a11ce", 12_000_000n),
    "0x3161091f9c34a1175ed02d4c7b679e7a7ff1beccad820a733c4855b0a2bce591",
  );
});
