import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));

const { buildReferralTree, leafHash, verifyReferralProof } = await import("../lib/referralMerkle.ts");

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";

test("every entry's proof folds back to the root", () => {
  const t = buildReferralTree([{ address: A, cumulative: 10_000000n }, { address: B, cumulative: 25_000000n }, { address: C, cumulative: 5_000001n }]);
  for (const k of [A, B, C]) {
    const e = t.entries[k.toLowerCase()];
    assert.ok(e, `${k} in tree`);
    assert.ok(verifyReferralProof(t.root, k, e.cumulative, e.proof), `${k} proof verifies`);
  }
});

test("the leaf is the OZ double-hash and matches the contract's constant", () => {
  // Pinned so the Solidity test (contracts/test/ReferralPool.t.sol LEAF_A) and this agree forever.
  assert.equal(leafHash(A, 10_000000n), "0x1d15e4a312875e545183187bcaad2098aa2b6999780b5c7c459ac4ec4e21de10");
});

test("the root is deterministic regardless of input order", () => {
  const a = buildReferralTree([{ address: A, cumulative: 10_000000n }, { address: B, cumulative: 25_000000n }, { address: C, cumulative: 5_000001n }]);
  const b = buildReferralTree([{ address: C, cumulative: 5_000001n }, { address: A, cumulative: 10_000000n }, { address: B, cumulative: 25_000000n }]);
  assert.equal(a.root, b.root);
  assert.equal(a.root, "0x8d53fd5bbb8e9141b0e687cdcd758461699c923aad1b83e2955267b4857152cd");
});

test("a tampered amount or address fails verification", () => {
  const t = buildReferralTree([{ address: A, cumulative: 10_000000n }, { address: B, cumulative: 25_000000n }]);
  const e = t.entries[A.toLowerCase()];
  assert.ok(!verifyReferralProof(t.root, A, 11_000000n, e.proof), "wrong amount fails");
  assert.ok(!verifyReferralProof(t.root, C, e.cumulative, e.proof), "wrong address fails");
});

test("invalid / non-positive entries are dropped; empty set is a zero root", () => {
  const t = buildReferralTree([{ address: "0xnope", cumulative: 10n }, { address: A, cumulative: 0n }, { address: B, cumulative: -5n }]);
  assert.equal(Object.keys(t.entries).length, 0);
  assert.equal(t.root, "0x" + "00".repeat(32));
});

test("a single leaf is its own root with an empty proof", () => {
  const t = buildReferralTree([{ address: A, cumulative: 7_000000n }]);
  const e = t.entries[A.toLowerCase()];
  assert.equal(e.proof.length, 0);
  assert.equal(t.root, leafHash(A, 7_000000n));
  assert.ok(verifyReferralProof(t.root, A, 7_000000n, e.proof));
});
