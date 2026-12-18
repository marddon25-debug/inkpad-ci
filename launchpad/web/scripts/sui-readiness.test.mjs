import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { SUI_NETWORKS, LEGACY_TESTNET_PACKAGE, LEGACY_TESTNET_DEPLOYER, u64, validateManifest, verifySnapshot, validateServiceInfo } from "./sui-verification-core.mjs";
import { parseBuildOutput, simulateCandidate, SIMULATION_ONLY_SENDER } from "./sui-candidate-rehearsal.mjs";

const NOW = 1_800_000_000_000;
const id = (digit) => `0x${digit.repeat(64)}`;
// Deliberately synthetic fixtures. None of these IDs are deployment configuration.
function fixture(network = "testnet") {
  const manifest = { chain: "sui", network, deployer: id("1"), packageId: id("2"), curveObject: id("3"), platform: id("4"),
    demoCoinType: `${id("2")}::meme::MEME`, modules: ["bonding_curve", "meme"], curveParams: { base_price: "100000", slope: "1000", scale: "1000000", fee_bps: "100" } };
  const snapshot = {
    service: { chain: network, chainId: SUI_NETWORKS[network].chainId, checkpointHeight: 123n, timestamp: { seconds: BigInt(NOW / 1000) } },
    pkg: { objectId: id("2"), objectType: "package", digest: SUI_NETWORKS.mainnet.chainId, version: 1n, package: { modules: [{ name: "bonding_curve" }, { name: "meme" }] } },
    curve: { objectId: id("3"), owner: { $kind: "Shared" }, type: `${id("2")}::bonding_curve::Curve<${manifest.demoCoinType}>`, version: "8", json: {
      ...manifest.curveParams, creator: id("1"), platform: id("4"), sold: "5", reserve: "510000", treasury: { id: id("6"), total_supply: { value: "5000000" } },
    } },
  };
  if (network === "mainnet") {
    Object.assign(manifest, { status: "deployed", releaseVersion: 2, packageDigest: snapshot.pkg.digest, packageVersion: "1", currencyObject: id("5") });
    snapshot.curve.json.currency = id("5");
    snapshot.currency = { objectId: id("5"), owner: { $kind: "Shared" }, type: `0x2::coin_registry::Currency<${manifest.demoCoinType}>`, json: { decimals: 6, treasury_cap_id: id("6") } };
  }
  return { manifest, snapshot };
}
test("exact verified legacy state remains supported, not approved mainnet", () => {
  const { manifest, snapshot } = fixture();
  const result = verifySnapshot(manifest, "testnet", snapshot, NOW);
  assert.equal(result.reserveMist, "510000"); assert.equal(result.mainnetReleaseApproved, false);
});
test("mainnet requires pinned package version/digest and registered currency", () => {
  const { manifest, snapshot } = fixture("mainnet");
  assert.equal(verifySnapshot(manifest, "mainnet", snapshot, NOW).platformVerified, true);
  delete manifest.packageDigest;
  assert.throws(() => validateManifest(manifest, "mainnet"), /pinned.*digest/);
});
test("rejects a local candidate as a mainnet deployment", () => {
  const { manifest } = fixture("mainnet"); manifest.status = "unpublished";
  assert.throws(() => validateManifest(manifest, "mainnet"), /local candidate/);
});
test("rejects legacy testnet package and throwaway deployer on mainnet", () => {
  for (const [field, value] of [["packageId", LEGACY_TESTNET_PACKAGE], ["deployer", LEGACY_TESTNET_DEPLOYER]]) {
    const { manifest } = fixture("mainnet"); manifest[field] = value;
    assert.throws(() => validateManifest(manifest, "mainnet"), /cannot be reused/);
  }
});
test("rejects missing manifest, mixed networks and zero IDs", () => {
  assert.throws(() => validateManifest({}, "mainnet"), /explicitly target/);
  const { manifest } = fixture();
  assert.throws(() => validateManifest(manifest, "mainnet"), /explicitly target/);
  manifest.packageId = id("0"); assert.throws(() => validateManifest(manifest, "testnet"), /nonzero/);
});
test("requires exact genesis identity and a fresh checkpoint", () => {
  const { snapshot } = fixture();
  for (const service of [{ ...snapshot.service, chainId: SUI_NETWORKS.mainnet.chainId },
    { ...snapshot.service, timestamp: { seconds: BigInt(NOW / 1000 - 301) } },
    { ...snapshot.service, timestamp: { seconds: BigInt(NOW / 1000 + 61) } }]) {
    assert.throws(() => validateServiceInfo("testnet", service, NOW));
  }
});
test("rejects missing package or expected module and private curve", () => {
  for (const mutate of [(s) => { s.pkg = null; }, (s) => { s.pkg.package.modules = []; }, (s) => { s.curve.owner = { $kind: "AddressOwner" }; }]) {
    const { manifest, snapshot } = fixture(); mutate(snapshot);
    assert.throws(() => verifySnapshot(manifest, "testnet", snapshot, NOW));
  }
});
test("rejects wrong package digest/version, curve type, creator and platform", () => {
  for (const mutate of [(s) => { s.pkg.digest = SUI_NETWORKS.testnet.chainId; }, (s) => { s.pkg.version = 2n; },
    (s) => { s.curve.type = `${id("9")}::bonding_curve::Curve<${id("2")}::meme::MEME>`; },
    (s) => { s.curve.json.creator = id("9"); }, (s) => { s.curve.json.platform = id("9"); }]) {
    const { manifest, snapshot } = fixture("mainnet"); mutate(snapshot);
    assert.throws(() => verifySnapshot(manifest, "mainnet", snapshot, NOW));
  }
});
test("exact reserve/supply verification above Number.MAX_SAFE_INTEGER", () => {
  const { manifest, snapshot } = fixture();
  manifest.curveParams = { base_price: "1", slope: "0", scale: "1", fee_bps: "0" };
  Object.assign(snapshot.curve.json, manifest.curveParams, { sold: "9007199254740993", reserve: "9007199254740993" });
  snapshot.curve.json.treasury.total_supply.value = "9007199254740993";
  assert.equal(verifySnapshot(manifest, "testnet", snapshot, NOW).reserveMist, "9007199254740993");
  snapshot.curve.json.reserve = "9007199254740992";
  assert.throws(() => verifySnapshot(manifest, "testnet", snapshot, NOW), /does not exactly back/);
});
test("rejects malformed, fractional, unsafe numeric and out-of-range u64", () => {
  for (const value of [undefined, null, "", "1.1", "-1", "1e6", "01", -1, NaN, Infinity, 9007199254740992, 2n ** 64n]) assert.throws(() => u64(value, "value"));
  assert.equal(u64("18446744073709551615", "value"), 2n ** 64n - 1n);
});
test("zero-supply empty curve has exact zero reserve", () => {
  const { manifest, snapshot } = fixture();
  Object.assign(snapshot.curve.json, { sold: "0", reserve: "0" }); snapshot.curve.json.treasury.total_supply.value = "0";
  assert.equal(verifySnapshot(manifest, "testnet", snapshot, NOW).sold, "0");
});
test("rejects wrong reserve, supply, registered decimals and treasury", () => {
  for (const mutate of [(s) => { s.curve.json.reserve = "509999"; }, (s) => { s.curve.json.treasury.total_supply.value = "5000001"; },
    (s) => { s.currency.json.decimals = 9; }, (s) => { s.currency.json.treasury_cap_id = id("9"); },
    (s) => { delete s.currency.json.treasury_cap_id; delete s.curve.json.treasury.id; }]) {
    const { manifest, snapshot } = fixture("mainnet"); mutate(snapshot);
    assert.throws(() => verifySnapshot(manifest, "mainnet", snapshot, NOW));
  }
});
test("mainnet verifier cannot silently use the testnet manifest", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./sui-deployment-verify.mjs", import.meta.url)), "--network", "mainnet"], { encoding: "utf8" });
  assert.equal(result.status, 1); assert.match(result.stderr, /mainnet is not deployed/);
});
const built = { modules: ["AQ==", "Ag=="], dependencies: [`0x${"0".repeat(63)}1`, `0x${"0".repeat(63)}2`], digest: Array(32).fill(1) };
test("only expected candidate bytecode shape is accepted", () => {
  assert.deepEqual(parseBuildOutput(`build log\n${JSON.stringify(built)}`), built);
  for (const invalid of [{ ...built, modules: [] }, { ...built, dependencies: [id("9")] }, { ...built, digest: [] }]) assert.throws(() => parseBuildOutput(JSON.stringify(invalid)));
});
function simulationClient(service, status = true) {
  const calls = [];
  return { calls, ledgerService: { getServiceInfo: async () => ({ response: service }) },
    simulateTransaction: async (options) => {
      calls.push(options);
      return { $kind: status ? "Transaction" : "FailedTransaction", [status ? "Transaction" : "FailedTransaction"]: {
        status: { success: status, error: status ? null : { message: "fixture abort" } },
        effects: { status: { success: status }, gasUsed: { computationCost: "100", storageCost: "200", storageRebate: "20" } },
      } };
    }, executeTransaction: () => assert.fail("must never submit"), signAndExecuteTransaction: () => assert.fail("must never sign"),
  };
}
test("wrong-network RPC aborts before simulation", async () => {
  const { snapshot } = fixture(); const client = simulationClient(snapshot.service);
  await assert.rejects(simulateCandidate(client, "mainnet", built, NOW), /genesis identity/); assert.equal(client.calls.length, 0);
});
test("RPC failure is not successful readiness", async () => {
  const { snapshot } = fixture(); const client = simulationClient(snapshot.service);
  client.ledgerService.getServiceInfo = async () => { throw new Error("RPC timeout"); };
  await assert.rejects(simulateCandidate(client, "testnet", built, NOW), /RPC timeout/); assert.equal(client.calls.length, 0);
});
test("successful rehearsal keeps checks enabled, mocked gas and no deployment claim", async () => {
  const { snapshot } = fixture("mainnet"); const client = simulationClient(snapshot.service);
  const result = await simulateCandidate(client, "mainnet", built, NOW);
  assert.equal(client.calls[0].checksEnabled, true); assert.equal(client.calls[0].doGasSelection, false);
  assert.equal(client.calls[0].transaction.getData().sender, SIMULATION_ONLY_SENDER);
  assert.equal(client.calls[0].transaction.getData().gasData.payment, null);
  assert.equal(result.simulatedGasMist.net, "280"); assert.equal(result.published, false); assert.equal(result.ownerOrFundingVerified, false);
});
test("failed simulation cannot pass", async () => {
  const { snapshot } = fixture("mainnet");
  await assert.rejects(simulateCandidate(simulationClient(snapshot.service, false), "mainnet", built, NOW), /fixture abort/);
});
test("CLI config is permanently keyless, with no active signer", async () => {
  const config = JSON.parse(await readFile(new URL("../../contracts/sui/keyless-client.json", import.meta.url), "utf8"));
  assert.deepEqual(config.keystore, { InMem: { aliases: {}, keys: {} } });
  assert.equal(config.active_address, null); assert.equal(config.external_keys, null);
});
