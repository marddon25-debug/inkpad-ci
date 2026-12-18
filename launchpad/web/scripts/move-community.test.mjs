// CREATOR-REWARDS ROUTE on the Move launchpads (Sui `pad_launch`, Aptos v3): the merkle tree the
// contracts verify (vectors pinned in contracts/sui/pad_launch/tests/rewards_tests.move and the Aptos
// v3 rewards tests), the claim math, the proof-file checks the route applies, the claim/admin payloads
// on both chains, the feature gate, and the create-page disclosure. Offline; nothing signs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64 } from "@mysten/sui/utils";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { buildCommunityTree, communityClaimable, leafHash, moveAddr, verifyCommunityProof } = await import("../lib/move/communityMerkle.ts");
const { communityProofBody, parseCommunityProofFile, parseCommunityQuery, proofFileMatchesChain } = await import("../lib/move/communityProof.ts");
const { moveCommunityFeature, suiClaimCommunityTx, suiSetCommunityTx, suiSetCreatorReceiverTx } = await import("../lib/move/communityRewards.ts");
const { aptosCalls, explainAptosAbort } = await import("../lib/move/aptosLaunchpad.ts");

const THREE = [{ holder: "0xA1", weight: 600n }, { holder: "0xB0", weight: 300n }, { holder: "0xCAFE", weight: 100n }];
// Pinned in the Move tests (sui rewards_tests.move ROOT1 / ROOT2).
const ROOT1 = "0x06f2cccc074705bff11b6b07b5d73fd7d875661e5d28489da0f09748e2e71a54";
const ROOT2 = "0x0293564813c0e2202ab07b20c6e388a90b22cee3b4690667fad0d20c880bb62b";

test("merkle: the roots the Move tests verify on chain", () => {
  assert.equal(buildCommunityTree(THREE).root, ROOT1);
  assert.equal(buildCommunityTree([{ holder: "0xA1", weight: 1n }, { holder: "0xB0", weight: 3n }]).root, ROOT2);
});

test("merkle: every proof verifies, a wrong weight/holder/root does not; odd counts and one holder", () => {
  for (const n of [1, 2, 3, 5, 8, 13]) {
    const holders = Array.from({ length: n }, (_, i) => ({ holder: `0x0${(i + 1).toString(16)}${"a".repeat(62)}`, weight: BigInt(i + 1) }));
    const t = buildCommunityTree(holders);
    for (const e of t.entries) {
      assert.ok(verifyCommunityProof(t.root, e.holder, BigInt(e.weight), e.proof));
      assert.ok(!verifyCommunityProof(t.root, e.holder, BigInt(e.weight) + 1n, e.proof));
    }
    if (n === 1) assert.equal(t.entries[0].proof.length, 0);
  }
  const t = buildCommunityTree(THREE);
  assert.ok(!verifyCommunityProof(t.root, "0xB0", 600n, t.entries[0].proof));
  assert.ok(!verifyCommunityProof(ROOT2, "0xA1", 600n, t.entries[0].proof));
});

test("merkle: leading-zero and short addresses are the same leaf; duplicates and zero weights refused", () => {
  assert.deepEqual(leafHash("0xa1", 5n), leafHash(`0x${"0".repeat(62)}a1`, 5n));
  assert.equal(moveAddr("0x0aa39c7c"), `0x${"0".repeat(56)}0aa39c7c`);
  assert.throws(() => buildCommunityTree([{ holder: "0xA1", weight: 1n }, { holder: "0x00a1", weight: 2n }]), /duplicate/);
  assert.throws(() => buildCommunityTree([{ holder: "0xA1", weight: 0n }]));
});

test("claim math: pro rata floor, cumulative, capped at what the epoch has left", () => {
  assert.equal(communityClaimable(6_000_000n, 0n, 1000n, 600n, 0n), 3_600_000n);
  assert.equal(communityClaimable(6_000_000n, 3_600_000n, 1000n, 600n, 3_600_000n), 0n);
  assert.equal(communityClaimable(9_000_000n, 3_600_000n, 1000n, 600n, 3_600_000n), 1_800_000n);
  // a total below the real sum cannot pay out more than the epoch accrued
  assert.equal(communityClaimable(100n, 90n, 10n, 10n, 0n), 10n);
  assert.equal(communityClaimable(100n, 0n, 0n, 10n, 0n), 0n);
});

test("proof files: checked against shape, sums, proofs and the root on chain", () => {
  const t = buildCommunityTree(THREE);
  const market = "0x0c90";
  const file = { chain: "sui-mainnet", market: moveAddr(market), epoch: 1, root: t.root, totalWeight: t.totalWeight.toString(), snapshotRef: "ref", takenAt: "2026-10-15T00:00:00Z", excluded: ["0x0"], holders: t.entries };
  const ok = parseCommunityProofFile(file, { chain: "sui-mainnet", market, epoch: 1 });
  assert.ok(ok.ok);
  assert.ok(!parseCommunityProofFile({ ...file, epoch: 2 }, { chain: "sui-mainnet", market, epoch: 1 }).ok);
  assert.ok(!parseCommunityProofFile({ ...file, totalWeight: "999" }, { chain: "sui-mainnet", market, epoch: 1 }).ok);
  const tampered = { ...file, holders: [{ ...t.entries[0], weight: "601" }, ...t.entries.slice(1)], totalWeight: "1001" };
  assert.ok(!parseCommunityProofFile(tampered, { chain: "sui-mainnet", market, epoch: 1 }).ok);
  assert.equal(proofFileMatchesChain(file, { root: t.root, totalWeight: 1000n }), null);
  assert.match(proofFileMatchesChain(file, { root: ROOT2, totalWeight: 1000n }), /root/);
  const body = communityProofBody(ok.file, "0xB0");
  assert.equal(body.entry.weight, "300");
  assert.equal(communityProofBody(ok.file, "0xDEAD").entry, null);
  assert.ok(!parseCommunityQuery({ chain: "sui-mainnet", market, epoch: "0" }, () => true).ok);
  assert.ok(!parseCommunityQuery({ chain: "../etc", market, epoch: "1" }, () => true).ok);
  assert.ok(!parseCommunityQuery({ chain: "sui", market, epoch: "1" }, () => false).ok);
});

test("feature gate: Sui fresh publish (latest == package) and Aptos v3 only", () => {
  assert.ok(moveCommunityFeature({ vm: "sui", packageId: "0xab", latestPackageId: "0x00ab" }));
  assert.ok(!moveCommunityFeature({ vm: "sui", packageId: "0xd24b", latestPackageId: "0xc579" }));
  assert.ok(moveCommunityFeature({ vm: "aptos", aptosAbi: "v3" }));
  assert.ok(!moveCommunityFeature({ vm: "aptos" }));
});

test("Sui payloads: claim pays the holder with the proof as vector<vector<u8>>; admin calls take the AdminCap", () => {
  const t = buildCommunityTree(THREE);
  const cfg = { packageId: `0x0${"1".repeat(63)}` };
  const market = { objectId: `0x${"2".repeat(64)}`, initialSharedVersion: "7" };
  const coinType = `0x${"3".repeat(64)}::cat::CAT`;
  const d = suiClaimCommunityTx(cfg, { coinType, market, epoch: 1n, holder: "0xA1", weight: 600n, proof: t.entries[0].proof }).getData();
  const call = d.commands.find((c) => c.MoveCall).MoveCall;
  assert.equal(call.function, "claim_community");
  const pure = (a) => fromBase64(d.inputs[a.Input].Pure.bytes);
  assert.equal(bcs.u64().parse(pure(call.arguments[1])), "1");
  assert.equal(bcs.Address.parse(pure(call.arguments[2])), moveAddr("0xA1"));
  assert.equal(bcs.u64().parse(pure(call.arguments[3])), "600");
  const proof = bcs.vector(bcs.vector(bcs.u8())).parse(pure(call.arguments[4]));
  assert.equal(proof.length, 2);
  assert.equal(`0x${Buffer.from(proof[0]).toString("hex")}`, t.entries[0].proof[0]);
  const s = suiSetCommunityTx(cfg, { coinType, adminCap: `0x${"4".repeat(64)}`, market, root: t.root, totalWeight: 1000n, snapshotRef: "ref" }).getData();
  assert.equal(s.commands.find((c) => c.MoveCall).MoveCall.function, "set_community");
  assert.throws(() => suiSetCreatorReceiverTx(cfg, { coinType, adminCap: `0x${"4".repeat(64)}`, market, receiver: "0x0" }));
});

test("Aptos payloads: claim/setCommunity encode bytes as numbers; v2 refuses; abort sentences", () => {
  const t = buildCommunityTree(THREE);
  const cfg = { rpcUrl: "", moduleAddress: `0x0${"a".repeat(63)}`, module: "launchpad", decimals: 6, nativeDecimals: 8, abi: "v3" };
  const p = aptosCalls.claimCommunity(cfg, "0x77", 1n, "0xA1", 600n, t.entries[0].proof);
  assert.equal(p.function, `${cfg.moduleAddress}::launchpad::claim_community`);
  assert.equal(p.functionArguments[3], "600");
  assert.equal(p.functionArguments[4].length, 2);
  assert.equal(p.functionArguments[4][0].length, 32);
  const s = aptosCalls.setCommunity(cfg, "0x77", t.root, 1000n, "ref");
  assert.equal(s.functionArguments[1].length, 32);
  assert.throws(() => aptosCalls.claimCommunity({ ...cfg, abi: "v2" }, "0x77", 1n, "0xA1", 600n, []));
  assert.match(explainAptosAbort(`Move abort in ${cfg.moduleAddress}::launchpad: 0x1001e`), /proof/);
});

test("create pages disclose the platform's power before signing", () => {
  const text = "The platform can reassign this token&apos;s creator rewards and tax receiver (e.g. to the community).";
  for (const f of ["components/move/SuiCreate.tsx", "components/move/AptosCreate.tsx"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(src.includes(text), f);
    assert.ok(src.includes("moveCommunityFeature(cfg.move)"), f);
  }
  const rewards = readFileSync(new URL("../components/move/MoveRewards.tsx", import.meta.url), "utf8");
  assert.ok(/never move the pool/.test(rewards));
});
