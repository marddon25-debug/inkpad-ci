// lib/tron/merkle.ts + the creator-rights reads in lib/tron/pad.ts.
// The vector is contracts/tron/test/fixtures/community-vector.json, which the Foundry test
// test_js_merkle_tree_matches_the_vault checks against CommunityVault.claim on chain: our leaf
// encoding, sorted-pair hashing and builder must reproduce its root and every proof.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const mk = await import("../lib/tron/merkle.ts");
const pad = await import("../lib/tron/pad.ts");
const { hexToTron, tronToEvm } = await import("../lib/tron/address.ts");
const { communityVaultAbi } = await import("../lib/tron/abi/communityVault.ts");
const { decodeFunctionData, keccak256, encodeAbiParameters } = await import("viem");

const VEC = JSON.parse(readFileSync(new URL("../../contracts/tron/test/fixtures/community-vector.json", import.meta.url), "utf8"));
const TOKEN = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const VAULT = "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a";

test("leaf = keccak256(keccak256(abi.encode(address, uint256))) (OZ StandardMerkleTree)", () => {
  const h = "0x0000000000000000000000000000000000000001";
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [h, 1007n]));
  assert.equal(mk.leafHash(h, 1007n), keccak256(inner));
  assert.equal(mk.leafHash(hexToTron(h), 1007n), keccak256(inner), "T-address and hex spell the same leaf");
});

test("every fixture proof verifies against the fixture root", () => {
  for (const l of VEC.leaves) assert.equal(mk.verifyProof(l.proof, VEC.root, mk.leafHash(l.holder, BigInt(l.weight))), true, l.holder);
  assert.equal(VEC.leaves.reduce((s, l) => s + BigInt(l.weight), 0n), BigInt(VEC.totalWeight));
});

test("tampering breaks verification", () => {
  const [a, b] = VEC.leaves;
  assert.equal(mk.verifyProof(a.proof, VEC.root, mk.leafHash(a.holder, BigInt(a.weight) + 1n)), false, "weight");
  assert.equal(mk.verifyProof(a.proof, VEC.root, mk.leafHash(b.holder, BigInt(a.weight))), false, "holder");
  assert.equal(mk.verifyProof(b.proof.slice(1), VEC.root, mk.leafHash(b.holder, BigInt(b.weight))), false, "short proof");
  assert.equal(mk.verifyProof(a.proof, `0x${"00".repeat(32)}`, mk.leafHash(a.holder, BigInt(a.weight))), false, "root");
});

test("the TS builder reproduces the ops builder's root and proofs (odd node promoted)", () => {
  const t = mk.buildTree(VEC.leaves.map((l) => ({ holder: l.holder, weight: BigInt(l.weight) })));
  assert.equal(t.root, VEC.root);
  for (const l of VEC.leaves) assert.deepEqual(t.proofs.get(l.holder.toLowerCase()), l.proof, l.holder);
  assert.throws(() => mk.buildTree([]), /empty/);
  assert.throws(() => mk.buildTree([{ holder: VEC.leaves[0].holder, weight: 1n }, { holder: VEC.leaves[0].holder, weight: 2n }]), /Duplicate/);
  assert.throws(() => mk.buildTree([{ holder: VEC.leaves[0].holder, weight: 0n }]), /Non-positive/);
});

test("the 50/30/20 three-holder snapshot round-trips (computed here with the same encoding)", () => {
  const entries = [1, 2, 3].map((i, k) => ({ holder: `0x${String(i).padStart(40, "0")}`, weight: [50n, 30n, 20n][k] }));
  const t = mk.buildTree(entries);
  for (const e of entries) {
    const proof = t.proofs.get(e.holder);
    assert.ok(proof.length >= 1 && proof.length <= 2);
    assert.equal(mk.verifyProof(proof, t.root, mk.leafHash(e.holder, e.weight)), true);
  }
  const one = mk.buildTree([entries[0]]);
  assert.equal(one.root, mk.leafHash(entries[0].holder, 50n), "a single holder's root is its leaf");
  assert.deepEqual(one.proofs.get(entries[0].holder), []);
});

function proofFile(over = {}) {
  const holders = {};
  for (const l of VEC.leaves) holders[hexToTron(l.holder)] = { weight: l.weight, proof: l.proof };
  return { network: "nile", token: TOKEN, vault: VAULT, epoch: 0, root: VEC.root, totalWeight: VEC.totalWeight, snapshotRef: `0x${"ab".repeat(32)}`, block: 123, holders, ...over };
}

test("proof files: parsed, tied to the on-chain root, and each holder's proof verified", () => {
  const f = mk.parseProofFile(proofFile(), { network: "nile", token: TOKEN, epoch: 0, root: VEC.root.toUpperCase().replace("0X", "0x"), vault: VAULT });
  assert.equal(f.holders.size, 5);
  assert.equal(f.totalWeight, 15035n);
  const who = hexToTron(VEC.leaves[2].holder);
  assert.deepEqual(mk.entryFor(f, who), { weight: 3007n, proof: VEC.leaves[2].proof });
  assert.equal(mk.entryFor(f, "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR"), null, "not in this snapshot");
  // a listed holder whose proof does not verify is refused, not shown
  const forged = proofFile();
  forged.holders[who] = { weight: "9999", proof: VEC.leaves[2].proof };
  assert.throws(() => mk.entryFor(mk.parseProofFile(forged, { network: "nile", token: TOKEN, epoch: 0 }), who), /does not verify/);
});

test("proof files: malformed or mismatched files are rejected", () => {
  const exp = { network: "nile", token: TOKEN, epoch: 0, root: VEC.root, vault: VAULT };
  const bad = (over, re) => assert.throws(() => mk.parseProofFile(proofFile(over), exp), re);
  bad({ root: `0x${"11".repeat(32)}` }, /not the one on chain/);
  bad({ network: "mainnet" }, /other network/);
  bad({ token: VAULT }, /other token/);
  bad({ epoch: 1 }, /other epoch/);
  bad({ vault: TOKEN }, /other vault/);
  bad({ root: "0x1234" }, /root/);
  bad({ totalWeight: "-1" }, /totalWeight/);
  bad({ snapshotRef: "nope" }, /snapshotRef/);
  bad({ holders: [] }, /holders/);
  bad({ holders: { "0x0000000000000000000000000000000000000001": { weight: "1", proof: [] } } }, /holder/);
  bad({ holders: { [VAULT]: { weight: "1.5", proof: [] } } }, /weight/);
  bad({ holders: { [VAULT]: { weight: "1", proof: ["0xzz"] } } }, /proof/);
  assert.throws(() => mk.parseProofFile(null, exp), /not an object/);
});

test("proof files are fetched from the static path; 404 means not published", async () => {
  let url;
  const ok = await mk.fetchProofFile("nile", TOKEN, 0, VEC.root, VAULT, async (u) => { url = u; return new Response(JSON.stringify(proofFile()), { status: 200 }); });
  assert.equal(url, `${process.env.NEXT_PUBLIC_BASE_PATH || ""}/tron-community/nile/${TOKEN}/0.json`);
  assert.equal(ok.holders.size, 5);
  assert.equal(await mk.fetchProofFile("nile", TOKEN, 3, VEC.root, VAULT, async () => new Response("", { status: 404 })), null);
  await assert.rejects(mk.fetchProofFile("nile", TOKEN, 0, VEC.root, VAULT, async () => new Response("x", { status: 500 })), /HTTP 500/);
  await assert.rejects(mk.fetchProofFile("../x", TOKEN, 0, VEC.root, VAULT), /Bad snapshot/);
});

test("rightsOf decoding: modes, no vault = empty, epochs", () => {
  const creator = tronToEvm("TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR");
  const zero = "0x0000000000000000000000000000000000000000";
  assert.deepEqual(pad.decodeRights([creator, creator, 0, zero, 0n]), { taxReceiver: "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR", lockBeneficiary: "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR", mode: "CREATOR", community: "", epochs: 0 });
  const v = tronToEvm(VAULT);
  const r = pad.decodeRights([v, v, 2, v, 3n]);
  assert.equal(r.mode, "COMMUNITY");
  assert.equal(r.community, VAULT);
  assert.equal(r.epochs, 3);
  assert.equal(pad.decodeRights([creator, v, 1, zero, 0n]).mode, "REASSIGNED");
  assert.equal(pad.decodeRights([creator, v, 7, zero, 0n]).mode, "UNKNOWN");
  assert.equal(pad.RIGHTS_DISCLOSURE, "The platform can reassign this token's creator rewards and tax receiver (e.g. to the community)");
});

test("claim call encodes (epoch, holder, weight, proof) for CommunityVault.claim", () => {
  const l = VEC.leaves[1];
  const call = pad.communityClaimCall(4, hexToTron(l.holder), BigInt(l.weight), l.proof);
  assert.equal(call.signature, "claim(uint256,address,uint256,bytes32[])");
  const d = decodeFunctionData({ abi: communityVaultAbi, data: call.data });
  assert.equal(d.functionName, "claim");
  assert.deepEqual([d.args[0], d.args[1].toLowerCase(), d.args[2], d.args[3]], [4n, l.holder, 2007n, l.proof]);
});
