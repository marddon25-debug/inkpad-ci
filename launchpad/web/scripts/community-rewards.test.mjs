// The community-rewards merkle tree (lib/communityRewards.ts) must produce exactly the leaves and
// proofs contracts/src/CommunityPool.sol verifies: OZ's double-hashed (holder, weight) leaf and
// sorted-pair hashing. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/communityRewards.ts");
const { keccak256, encodeAbiParameters, concat, getAddress } = await import("viem");

const addr = (n) => getAddress("0x" + n.toString(16).padStart(40, "0"));

test("the leaf is OpenZeppelin's double hash of abi.encode(holder, weight)", () => {
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [addr(0x1001), 1n]));
  assert.equal(c.communityLeaf(addr(0x1001), 1n), keccak256(inner));
});

test("a 4-holder tree equals the one test/PlatformReceiverPowers.t.sol builds by hand", () => {
  const h = (a, b) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));
  const l = [1, 2, 3, 4].map((w, i) => c.communityLeaf(addr(0x1001 + i), BigInt(w)));
  const root = h(h(l[0], l[1]), h(l[2], l[3]));
  const t = c.buildCommunityTree([1, 2, 3, 4].map((w, i) => ({ address: addr(0x1001 + i), weight: String(w) })));
  assert.equal(t.root, root);
  assert.equal(t.total, 10n);
  assert.deepEqual(t.proofs[addr(0x1001).toLowerCase()].proof, [l[1], h(l[2], l[3])]);
});

test("every proof verifies for 1..33 holders; a wrong weight or holder does not", () => {
  for (let n = 1; n <= 33; n++) {
    const hs = Array.from({ length: n }, (_, i) => ({ address: addr(0xa000 + i), weight: String(1000 + i * 7) }));
    const t = c.buildCommunityTree(hs);
    for (const hh of hs) {
      const p = t.proofs[hh.address.toLowerCase()];
      assert.ok(c.verifyCommunityProof(t.root, hh.address, BigInt(p.weight), p.proof), `n=${n}`);
      assert.ok(!c.verifyCommunityProof(t.root, hh.address, BigInt(p.weight) + 1n, p.proof));
    }
    if (n > 1) assert.ok(!c.verifyCommunityProof(t.root, hs[1].address, BigInt(hs[0].weight), t.proofs[hs[0].address.toLowerCase()].proof));
  }
});

test("zero weights are dropped, duplicates and empty snapshots refused", () => {
  const t = c.buildCommunityTree([{ address: addr(1), weight: "5" }, { address: addr(2), weight: "0" }]);
  assert.equal(Object.keys(t.proofs).length, 1);
  assert.throws(() => c.buildCommunityTree([{ address: addr(1), weight: "1" }, { address: addr(1), weight: "2" }]), /duplicate/);
  assert.throws(() => c.buildCommunityTree([{ address: addr(1), weight: "0" }]), /empty/);
});

test("the create-page disclosure says what the platform can do", () => {
  assert.match(c.RECEIVER_POWERS_DISCLOSURE, /reassign this token's creator rewards and tax receiver/);
});
