import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  parseArgs, scenarios, sourcePath, selectAddresses, predict, linkLibrary,
  patchLibraryRuntime, prepareScenario, REPORT_FIELDS, DEFAULT_SENDER, USDC, FACTORY,
} from "./simulate-arc-mainnet-lifecycle.mjs";

test("no-argument CLI retains original zero-tax BURN and synthetic sender", () => {
  const [s] = scenarios(parseArgs([]));
  assert.deepEqual(s, { taxed: false, locked: false, ordering: undefined });
  assert.equal(selectAddresses(s.ordering).sender, DEFAULT_SENDER);
});

test("opt-in matrix is exactly four taxed cases; rejects duplicate/conflicting/unsafe options", () => {
  assert.deepEqual(scenarios(parseArgs(["--matrix"])), [
    { taxed: true, locked: false, ordering: 0 }, { taxed: true, locked: false, ordering: 1 },
    { taxed: true, locked: true, ordering: 0 }, { taxed: true, locked: true, ordering: 1 },
  ]);
  assert.deepEqual(scenarios(parseArgs(["--taxed", "--lock", "--ordering=0", "--offline"])), [{ taxed: true, locked: true, ordering: 0 }]);
  for (const args of [["--broadcast"], ["--private-key=secret"], ["--rpc-url=anything"], ["--ordering=2"], ["--lock", "--lock"], ["--ordering=0", "--ordering=1"], ["--matrix", "--taxed"], ["--matrix", "--lock"], ["--matrix", "--ordering=0"]]) {
    assert.throws(() => parseArgs(args));
  }
});

test("CREATE address prediction preserves original addresses and selects both orderings", () => {
  assert.equal(predict(DEFAULT_SENDER).launcher, "0x80EcBE18da7A8E6C6C07f982c9C03297E1149Fb1");
  assert.equal(predict(DEFAULT_SENDER).token, "0x3d90E57ba53725cC0Cbcd55F8684C25C53c81f85");
  for (const ordering of [0, 1]) {
    const a = selectAddresses(ordering);
    assert.equal(BigInt(a.token) < BigInt(USDC), ordering === 0);
    assert.equal(new Set(Object.values(a).map(v => v.toLowerCase())).size, 8);
    assert(!Object.values(a).some(v => [USDC, FACTORY].includes(v)));
  }
  assert.throws(() => selectAddresses(2));
});

test("compiler source paths are confined to existing contract files", () => {
  assert(sourcePath("src/sim/ArcV3LifecycleSimulation.sol").endsWith("/src/sim/ArcV3LifecycleSimulation.sol"));
  for (const path of ["../web/package.json", "/etc/passwd", "src/../LaunchToken.sol", "src\\LaunchToken.sol", "src//LaunchToken.sol", "./src/LaunchToken.sol", ""]) assert.throws(() => sourcePath(path));
});

test("linker accepts only the genuine fixed-width token-deployer link", () => {
  const refs = { "src/lib/LaunchTokenDeployer.sol": { LaunchTokenDeployer: [{ start: 1, length: 20 }] } };
  const code = `0xaa${"_".repeat(40)}bb`;
  assert.equal(linkLibrary(code, refs, DEFAULT_SENDER), `0xaa${DEFAULT_SENDER.slice(2)}bb`);
  assert.throws(() => linkLibrary(code, {}, DEFAULT_SENDER));
  assert.throws(() => linkLibrary(code, { evil: { Library: [{ start: 1, length: 20 }] } }, DEFAULT_SENDER));
  assert.throws(() => linkLibrary(code, { "src/lib/LaunchTokenDeployer.sol": { LaunchTokenDeployer: [{ start: 1, length: 32 }] } }, DEFAULT_SENDER));
});

test("library self-address guard patch rejects unexpected immutables or offsets", () => {
  const library = { deployedBytecode: { object: `0x${"00".repeat(33)}`, immutableReferences: { library_deploy_address: [{ start: 1, length: 32 }] } } };
  assert.equal(patchLibraryRuntime(library, DEFAULT_SENDER), `0x00${DEFAULT_SENDER.slice(2).padStart(64, "0")}`);
  assert.throws(() => patchLibraryRuntime({ deployedBytecode: { ...library.deployedBytecode, immutableReferences: {} } }, DEFAULT_SENDER));
  assert.throws(() => patchLibraryRuntime({ deployedBytecode: { ...library.deployedBytecode, immutableReferences: { other: [{ start: 0, length: 32 }] } } }, DEFAULT_SENDER));
  library.deployedBytecode.immutableReferences.library_deploy_address[0].start = 3;
  assert.throws(() => patchLibraryRuntime(library, DEFAULT_SENDER));
});

test("report schema exactly matches the harness's declared types and field order", () => {
  const source = readFileSync(new URL("../src/sim/ArcV3LifecycleSimulation.sol", import.meta.url), "utf8");
  const body = source.match(/struct Report \{([\s\S]*?)\n    \}/)[1];
  const fields = [...body.matchAll(/\b(uint\d+|address|bool)\s+(\w+);/g)].map(([, type, name]) => [name, type]);
  assert.deepEqual(REPORT_FIELDS, fields);
  assert(!/vm\.warp|vm\.roll|blockOverrides|hardhat_|anvil_/.test(source));
});

test("all options prepare default-profile hash-verified size-bounded code with exactly two safe overrides", () => {
  for (const s of [...scenarios(parseArgs([])), ...scenarios(parseArgs(["--matrix"]))]) {
    const p = prepareScenario(s);
    assert.equal(p.proof.evmVersion, "berlin");
    assert(p.proof.sourceCount >= 27);
    assert(p.proof.initcodeBytes <= 49_152 && p.proof.requestBytes <= 131_072);
    assert.match(p.proof.linkedInitcodeKeccak256, /^0x[0-9a-f]{64}$/);
    assert.match(p.proof.patchedLibraryRuntimeKeccak256, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(p.params[2]), [p.addresses.sender, p.addresses.library]);
    assert.deepEqual(Object.keys(p.params[2][p.addresses.sender]), ["balance", "nonce"]);
    assert.deepEqual(Object.keys(p.params[2][p.addresses.library]), ["code"]);
    assert.equal(p.params[0].to, undefined);
    assert.equal(p.params[1], "latest");
    assert.equal(p.params.length, 3);
    assert.equal(p.params[2][USDC], undefined);
    assert.equal(p.params[2][FACTORY], undefined);
    assert.equal(p.params[2][p.addresses.launcher], undefined);
    assert.equal(p.params[2][p.addresses.seller], undefined);
  }
});

test("CLI rejects --broadcast before reading RPC URL or reaching a network request", () => {
  assert.throws(() => execFileSync(process.execPath, [new URL("./simulate-arc-mainnet-lifecycle.mjs", import.meta.url).pathname, "--broadcast"], {
    timeout: 5000, encoding: "utf8", env: { ARC_MAINNET_RPC_URL: "http://127.0.0.1:1" }, stdio: "pipe",
  }), error => error.status === 1 && error.stderr.includes("cannot broadcast") && !error.stderr.includes("fetch failed"));
});
