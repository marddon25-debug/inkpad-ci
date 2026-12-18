// SUI OWNER DASHBOARD (lib/sui/ownerAdmin.ts): the AdminCap PTBs call the right functions with the right
// arguments, the checked-in mainnet publish bytes hash to their recorded digest, the publish PTB makes the
// UpgradeCap immutable, the publish-effects parser reads a REAL (unsigned, checks-disabled) mainnet
// simulation of that PTB, and the move-mainnet.json snippet it emits passes suiMainnetConfig.
// Offline: nothing signs, nothing touches the network.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { blake2b } from "@noble/hashes/blake2.js";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64, normalizeSuiAddress } from "@mysten/sui/utils";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const A = await import("../lib/sui/ownerAdmin.ts");
const { suiMainnetConfig } = await import("../lib/move/mainnet.ts");
const { suiLaunchpadConfig } = await import("../lib/move/suiLaunchpad.ts");

const read = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const PUB = read("../lib/generated/sui-launchpad-publish.json");
const SIM = read("./fixtures/sui-owner/publish-sim-mainnet.json");

const PKG = normalizeSuiAddress("0xc57903e13b6670a18de6dc09edc0f9afd3ede8349aa9546813c168ec0cb897aa");
const LP = { objectId: normalizeSuiAddress("0xb51e9104a3e113a9c07fc3f34209a9b93ef759e263d1d2a59c5db5a214b99714"), initialSharedVersion: "1030585037" };
const CAP = { objectId: normalizeSuiAddress("0xaaa26a92ef094a6f8fc643c56061055f0c49a8f390e4d4e676c0efb95a7fd62a"), version: "1030585049", digest: "7wLi3vFaWV4dmqHXz7FWepiyd5XcfSoX4UTqpgg7BSMi" };
const REFS = { callPackage: PKG, launchpad: LP, adminCap: CAP };

const calls = (data) => data.commands.map((c) => c.MoveCall ? `${c.MoveCall.module}::${c.MoveCall.function}` : c.$kind);
const pure = (data, arg) => fromBase64(data.inputs[arg.Input].Pure.bytes);
const u64At = (data, arg) => BigInt(bcs.u64().parse(pure(data, arg)));

test("every admin action calls its own function with (&AdminCap, &mut Launchpad, args)", () => {
  const data = A.buildAdminTx(REFS, [
    { kind: "treasury", treasury: "0xC645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64" },
    { kind: "feeSplit", platformFeeBps: 100n, creatorFeeBps: 20n },
    { kind: "platformShare", bps: 2500n },
    { kind: "supplyCut", bps: 50n },
    { kind: "createFee", mist: 1_000_000_000n },
    { kind: "graduationFee", mist: 120_000_000_000n },
    { kind: "paused", paused: true },
  ]).getData();
  assert.deepEqual(calls(data), ["launchpad::set_treasury", "launchpad::set_fee_split", "launchpad::set_platform_share_bps", "launchpad::set_supply_cut_bps", "launchpad::set_create_fee", "launchpad::set_graduation_fee", "launchpad::set_paused"]);
  for (const c of data.commands) {
    assert.equal(normalizeSuiAddress(c.MoveCall.package), PKG);
    const [cap, lp] = c.MoveCall.arguments;
    assert.deepEqual(data.inputs[cap.Input].Object.ImmOrOwnedObject, { objectId: CAP.objectId, version: CAP.version, digest: CAP.digest }, "AdminCap by owned ref");
    assert.deepEqual(data.inputs[lp.Input].Object.SharedObject, { ...LP, mutable: true }, "&mut Launchpad");
  }
  // One AdminCap input and one Launchpad input, shared by every call.
  assert.equal(data.inputs.filter((i) => i.Object).length, 2);
  const a = (i, j) => data.commands[i].MoveCall.arguments[j];
  assert.equal(normalizeSuiAddress(bcs.Address.parse(pure(data, a(0, 2)))), normalizeSuiAddress("0xc645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64"));
  assert.equal(u64At(data, a(1, 2)), 100n);
  assert.equal(u64At(data, a(1, 3)), 20n);
  assert.equal(u64At(data, a(2, 2)), 2500n);
  assert.equal(u64At(data, a(3, 2)), 50n);
  assert.equal(u64At(data, a(4, 2)), 1_000_000_000n);
  assert.equal(u64At(data, a(5, 2)), 120_000_000_000n);
  assert.equal(bcs.bool().parse(pure(data, a(6, 2))), true);
  assert.equal(data.commands[6].MoveCall.arguments.length, 3, "set_paused: &TxContext is implicit");
});

test("release-3 fee: set_fee_bps + set_creator_share_bps; lower_platform_fee takes the market + coin type", () => {
  const legacy = A.buildAdminTx(REFS, [{ kind: "legacyFee", feeBps: 100n, creatorShareBps: 2000n }]).getData();
  assert.deepEqual(calls(legacy), ["launchpad::set_fee_bps", "launchpad::set_creator_share_bps"]);
  const market = { objectId: "0x2bdade7c1d829755d6917668e136f4097a81ca8a8b1123c96a660e12f9634546", initialSharedVersion: "1030585041" };
  const coin = "0x2d87cf6dfb114d4a00e6855da6f997df0e626af11b908b6faef176a54da03f35::arct2::ARCT2";
  const low = A.buildAdminTx(REFS, [{ kind: "lowerPlatformFee", market, coinType: coin, platformFeeBps: 40n, currentPlatformFeeBps: 80n }]).getData();
  assert.deepEqual(calls(low), ["launchpad::lower_platform_fee"]);
  const mc = low.commands[0].MoveCall;
  assert.equal(mc.typeArguments.length, 1);
  assert.equal(mc.typeArguments[0].split("::").slice(1).join("::"), "arct2::ARCT2");
  assert.deepEqual(low.inputs[mc.arguments[1].Input].Object.SharedObject, { objectId: normalizeSuiAddress(market.objectId), initialSharedVersion: market.initialSharedVersion, mutable: true });
  assert.equal(u64At(low, mc.arguments[2]), 40n);
  assert.ok(!low.inputs.some((i) => i.Object?.SharedObject?.objectId === LP.objectId), "the Launchpad is not touched");
});

test("module limits are refused before a wallet ever sees the transaction", () => {
  const bad = [
    { kind: "treasury", treasury: "0x0" },
    { kind: "feeSplit", platformFeeBps: 601n, creatorFeeBps: 0n },
    { kind: "feeSplit", platformFeeBps: 100n, creatorFeeBps: 501n },
    { kind: "platformShare", bps: 5001n },
    { kind: "supplyCut", bps: 101n },
    { kind: "createFee", mist: 10_000_000_001n },
    { kind: "lowerPlatformFee", market: { objectId: "0x2b", initialSharedVersion: "1" }, coinType: "0x1::a::A", platformFeeBps: 90n, currentPlatformFeeBps: 80n },
  ];
  for (const a of bad) {
    assert.ok(A.adminActionProblem(a), `${a.kind} should be refused`);
    assert.throws(() => A.buildAdminTx(REFS, [a]));
  }
  assert.equal(A.adminActionProblem({ kind: "feeSplit", platformFeeBps: 600n, creatorFeeBps: 500n }), null);
  assert.equal(A.adminActionProblem({ kind: "supplyCut", bps: 100n }), null);
});

test("actions are offered only when the package has their function (release 3 has no fee split)", () => {
  const r3 = new Set(["set_treasury", "set_fee_bps", "set_creator_share_bps", "set_create_fee", "set_graduation_fee", "set_launch_params", "set_paused"]);
  assert.equal(A.actionSupported("legacyFee", r3), true);
  for (const k of ["feeSplit", "platformShare", "supplyCut", "lowerPlatformFee"]) assert.equal(A.actionSupported(k, r3), false, k);
  for (const k of ["treasury", "createFee", "graduationFee", "paused"]) assert.equal(A.actionSupported(k, r3), true, k);
});

test("fees earned: rows from market JSON, other launchpads skipped, totals exact", () => {
  const base = { owner: { __typename: "Shared", initialSharedVersion: 5 } };
  const mk = (id, lp, treasuryFees, creatorFees) => ({ ...base, address: id, repr: `${"0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687"}::launchpad::Market<0x22::devc::DEVC>`,
    json: { launchpad: lp, index: "3", treasury: "0xc6", fee_bps: "100", creator_share_bps: "2000", creator_fees: String(creatorFees), treasury_fees: String(treasuryFees) } });
  const pkg = "0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687";
  const rows = [mk("0x1a", LP.objectId, 1_205_037n, 78_014n), mk("0x1b", LP.objectId, 18_446_744_073_709_551_615n, 0n), mk("0x1c", "0x99", 5n, 5n)]
    .map((o) => A.marketFeeRow(pkg, LP.objectId, o)).filter(Boolean);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].coinType, "0x22::devc::DEVC");
  const t = A.feeTotals(rows);
  assert.equal(t.treasuryFees, 1_205_037n + 18_446_744_073_709_551_615n, "u64 sums stay exact");
  assert.equal(t.creatorFees, 78_014n);
  assert.equal(A.derivedPlatformFeeBps(100n, 2000n), 80n);
});

test("publish JSON: the recorded digest is Sui's package digest of its modules + dependencies", (t) => {
  assert.equal(PUB.network, "mainnet");
  assert.equal(PUB.policy, "immutable");
  assert.equal(PUB.modules.length, 2);
  assert.deepEqual(PUB.dependencies.map((d) => normalizeSuiAddress(d)), [normalizeSuiAddress("0x1"), normalizeSuiAddress("0x2")]);
  const digest = A.suiPackageDigest(PUB.modules, PUB.dependencies, (b) => blake2b(b, { dkLen: 32 }), fromBase64);
  assert.equal(digest, PUB.digest);
  // A single flipped byte changes it.
  const m = fromBase64(PUB.modules[0]); m[m.length - 1] ^= 1;
  const tampered = [Buffer.from(m).toString("base64"), PUB.modules[1]];
  assert.notEqual(A.suiPackageDigest(tampered, PUB.dependencies, (b) => blake2b(b, { dkLen: 32 }), fromBase64), PUB.digest);
  // Advisory: whether the Move source changed since the bytes were built (rebuild with
  // `node scripts/sui-build-publish-bytes.mjs`). Not a failure: other sessions edit the source.
  const h = createHash("sha256");
  for (const f of ["sources/launchpad.move", "sources/math.move"]) h.update(f).update("\0").update(readFileSync(new URL(`../../contracts/sui/pad_launch/${f}`, import.meta.url))).update("\0");
  if (h.digest("hex") !== PUB.sourceSha256) t.diagnostic("contracts/sui/pad_launch sources changed since sui-launchpad-publish.json was built: rebuild before publishing");
});

test("publish PTB: Publish then 0x2::package::make_immutable on its UpgradeCap, nothing else", () => {
  const data = A.buildPublishTx(PUB).getData();
  assert.deepEqual(calls(data), ["Publish", "package::make_immutable"]);
  assert.deepEqual(data.commands[0].Publish.modules, PUB.modules);
  assert.equal(normalizeSuiAddress(data.commands[1].MoveCall.package), normalizeSuiAddress("0x2"));
  assert.deepEqual(data.commands[1].MoveCall.arguments[0], { $kind: "NestedResult", NestedResult: [0, 0] }, "the Publish result (its UpgradeCap)");
  assert.equal(data.commands.some((c) => c.TransferObjects), false, "the UpgradeCap is never handed to anyone");
});

test("publish effects (recorded mainnet simulation) -> ids -> move-mainnet.json entry that suiMainnetConfig accepts", () => {
  const dep = A.parseLaunchpadPublish({ digest: SIM.digest, effects: SIM.effects, objectTypes: SIM.objectTypes }, SIM.sender);
  assert.equal(dep.upgradeCap, null, "immutable: no UpgradeCap survives the PTB");
  assert.equal(dep.launchpadInitialSharedVersion, "2");
  assert.ok(SIM.objectTypes[dep.launchpadObject].endsWith("::launchpad::Launchpad"));
  assert.ok(SIM.objectTypes[dep.adminCap.objectId].endsWith("::launchpad::AdminCap"));
  assert.throws(() => A.parseLaunchpadPublish({ digest: SIM.digest, effects: SIM.effects, objectTypes: SIM.objectTypes }, "0x" + "cd".repeat(32)), /AdminCap/);

  const entry = A.mainnetJsonEntry(dep, "2026-10-27T00:00:00.000Z");
  const cfg = suiMainnetConfig(JSON.parse(JSON.stringify(entry)));
  assert.ok(cfg, "suiMainnetConfig accepts the snippet");
  assert.equal(cfg.packageId, dep.packageId);
  assert.equal(cfg.launchpadObject, dep.launchpadObject);
  assert.equal(cfg.launchpadInitialSharedVersion, "2");
  assert.equal(cfg.network, "mainnet");
  assert.ok(suiLaunchpadConfig(cfg), "and the app builds a launchpad config from it");

  const conf = A.buildConfigureTx(dep, PUB.configure, "0x" + "ee".repeat(32)).getData();
  assert.deepEqual(calls(conf), ["launchpad::set_treasury", "launchpad::set_fee_split", "launchpad::set_platform_share_bps", "launchpad::set_supply_cut_bps", "launchpad::set_create_fee", "launchpad::set_launch_params"]);
  assert.ok(conf.commands.every((c) => normalizeSuiAddress(c.MoveCall.package) === dep.packageId));
  assert.equal(normalizeSuiAddress(bcs.Address.parse(pure(conf, conf.commands[0].MoveCall.arguments[2]))), normalizeSuiAddress("0x" + "ee".repeat(32)));
  const lpArgs = conf.commands[5].MoveCall.arguments.slice(2).map((a) => u64At(conf, a));
  assert.deepEqual(lpArgs, [PUB.configure.virtualNative, PUB.configure.virtualToken, PUB.configure.curveSupply, PUB.configure.poolSupply, PUB.configure.graduationFee].map(BigInt));
  assert.throws(() => A.buildConfigureTx(dep, PUB.configure, ""), /treasury/);
});
