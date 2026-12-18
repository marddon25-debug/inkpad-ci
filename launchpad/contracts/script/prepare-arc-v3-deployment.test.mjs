import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { buildArcV3DeploymentReview as build, loadArcV3DeploymentArtifacts as load,
  verifyArcV3DeploymentArtifacts as verify, validateArcV3DeploymentConfig as validate,
  parseArcV3PublicConfigJson as parse, prepareArcV3DeploymentFromArgs as cli } from "./prepare-arc-v3-deployment.mjs";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { decodeAbiParameters, decodeFunctionData, keccak256, stringToHex, getAddress, toHex, toRlp } = require("viem");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./prepare-arc-v3-deployment.mjs", import.meta.url));
const USDC = "0x3600000000000000000000000000000000000000";
const FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
const config = (extra = {}) => ({ schemaVersion: 1, chainId: 5042,
  deployer: "0x1111111111111111111111111111111111111111", owner: "0x2222222222222222222222222222222222222222",
  feeRecipient: "0x3333333333333333333333333333333333333333", nonce: "7", tradeFeeBps: "10", tokenFeeBps: "20",
  creatorLpFeeBps: "5000", creationFeeUsdcRaw: "1250000", ...extra });
const real = load();
const fixture = () => structuredClone(real);
const plan = (extra) => build(config(extra), real);
// Independent CREATE derivation: hash the RLP(sender, minimal nonce), not the builder's
// address utility. This also covers zero nonce's special empty-byte-string encoding.
const create = (sender, nonce) => getAddress(`0x${keccak256(toRlp([sender, nonce === 0n ? "0x" : toHex(nonce)])).slice(-40)}`);
function mutateMetadata(bundle, name, mutate) {
  const artifact = bundle.artifacts[name]; const m = JSON.parse(artifact.rawMetadata); mutate(m); artifact.rawMetadata = JSON.stringify(m);
}
function withConfigFile(raw, run) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arc-v3-public-review-test-")));
  try { const path = join(dir, "review.public.json"); writeFileSync(path, raw, { mode: 0o600 }); return run(path, dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test("current public Foundry artifacts pass source and compiler freshness verification", () => {
  const { proof } = verify(real);
  assert.equal(proof.auditApproved, false); assert.equal(proof.independentCompilerReproduction, false);
  assert.ok(proof.sourceCount >= 20); assert.equal(proof.sourceCount, Object.keys(proof.sourceHashes).length);
  for (const path of ["src/arc/ArcV3Launcher.sol", "src/LaunchRouter.sol", "src/TimelockLocker.sol", "src/lib/LaunchTokenDeployer.sol", "src/LaunchToken.sol", "script/DeployArcMainnet.s.sol", "foundry.toml"]) {
    assert.equal(proof.sourceHashes[path], keccak256(stringToHex(real.sources[path])));
  }
  for (const artifact of Object.values(proof.artifacts)) {
    assert.equal(artifact.compiler, "0.8.35+commit.47b9dedd"); assert.equal(artifact.evmVersion, "berlin");
    assert.equal(artifact.optimizerRuns, 40); assert.equal(artifact.viaIR, true); assert.ok(artifact.runtimeBytes <= 24576);
  }
  assert.equal(proof.lockerSelfBeneficiaryGuardSourcePresent, true); assert.equal(proof.releaseGate.sourceConstantApproved, false);
});

test("six ordered calls predict CREATE addresses from exact EOA nonces including internal locker", () => {
  for (const value of ["0", "7", "127", "128", "256", "9007199254740993"]) {
    const p = plan({ nonce: value }); const nonce = BigInt(value); const sender = config().deployer;
    assert.equal(p.predictedAddresses.library, create(sender, nonce)); assert.equal(p.predictedAddresses.launcher, create(sender, nonce + 1n));
    assert.equal(p.predictedAddresses.router, create(sender, nonce + 2n)); assert.equal(p.predictedAddresses.locker, create(p.predictedAddresses.launcher, 1n));
    assert.deepEqual(p.orderedUnsignedCalls.map(row => row.unsigned.nonce), Array.from({ length: 6 }, (_, i) => (nonce + BigInt(i)).toString()));
    assert.deepEqual(p.orderedUnsignedCalls.map(row => row.operation), ["CREATE", "CREATE", "CREATE", "CALL", "CALL", "CALL"]);
    assert.deepEqual(p.orderedUnsignedCalls.map(row => row.dependsOnStep), [null, 1, 2, 3, 4, 5]);
  }
});

test("actual constructor ABI decoding proves launcher economic argument order and exact units", () => {
  const p = plan(); const call = p.orderedUnsignedCalls[1]; const a = real.artifacts.ArcV3Launcher;
  const args = `0x${call.unsigned.data.slice(a.bytecode.object.length)}`;
  const decoded = decodeAbiParameters(a.abi.find(row => row.type === "constructor").inputs, args);
  assert.deepEqual(decoded, [getAddress(FACTORY), USDC, config().feeRecipient, 10, 20, 1250000n, 5000]);
  assert.equal(args, p.constructorReview.launcher.argumentsData); assert.equal(call.unsigned.to, null); assert.equal(call.unsigned.value, "0");
  assert.equal(call.unsigned.chainId, 5042); assert.equal(call.unsigned.from, config().deployer);
});

test("library link slots match predicted library and all placeholders are resolved", () => {
  const p = plan(); const a = real.artifacts.ArcV3Launcher;
  const data = p.orderedUnsignedCalls[1].unsigned.data;
  for (const { start, length } of a.bytecode.linkReferences["src/lib/LaunchTokenDeployer.sol"].LaunchTokenDeployer) {
    assert.equal(length, 20); assert.equal(data.slice(2 + start * 2, 2 + (start + 20) * 2), p.predictedAddresses.library.slice(2).toLowerCase());
  }
  assert.match(data, /^0x[0-9a-f]+$/i); assert.equal(p.orderedUnsignedCalls[0].unsigned.data, real.artifacts.LaunchTokenDeployer.bytecode.object);
  assert.equal(p.constructorReview.launcher.runtimeImmutablesUnpatched, true);
});

test("router and internally created locker constructor reviews use the right caller and recipients", () => {
  const p = plan(); const router = real.artifacts.LaunchRouter;
  const routerData = `0x${p.orderedUnsignedCalls[2].unsigned.data.slice(router.bytecode.object.length)}`;
  assert.deepEqual(decodeAbiParameters(router.abi.find(row => row.type === "constructor").inputs, routerData), [getAddress(FACTORY), USDC, 10000, p.predictedAddresses.launcher]);
  const locker = p.constructorReview.locker;
  assert.deepEqual(decodeAbiParameters(real.artifacts.TimelockLocker.abi.find(row => row.type === "constructor").inputs, locker.argumentsData), [p.predictedAddresses.launcher, config().feeRecipient, 5000, config().deployer]);
  assert.equal(locker.createdInternally, true); assert.equal(locker.separateDeploymentTransaction, false); assert.equal(locker.creationNonce, "1");
});

test("wire and ownership payloads decode against real ABI and never accept ownership for the owner", () => {
  const p = plan(); const [wire, launcherTransfer, lockerTransfer] = p.orderedUnsignedCalls.slice(3);
  assert.deepEqual(decodeFunctionData({ abi: real.artifacts.ArcV3Launcher.abi, data: wire.unsigned.data }), { functionName: "wireRouter", args: [p.predictedAddresses.router] });
  for (const [call, abi, target] of [[launcherTransfer, real.artifacts.ArcV3Launcher.abi, p.predictedAddresses.launcher], [lockerTransfer, real.artifacts.TimelockLocker.abi, p.predictedAddresses.locker]]) {
    assert.equal(call.unsigned.to, target); assert.deepEqual(decodeFunctionData({ abi, data: call.unsigned.data }), { functionName: "transferOwnership", args: [config().owner] });
  }
  assert.equal(p.separateOwnerAcceptanceCalls.length, 2);
  for (const acceptance of p.separateOwnerAcceptanceCalls) {
    assert.equal(acceptance.requiredCaller, config().owner); assert.equal(acceptance.ownerExecutionEnvelope, null);
    assert.equal(acceptance.requiresVerifiedMultisigExecution, true); assert.equal(acceptance.data, "0x79ba5097");
    assert.equal(Object.hasOwn(acceptance, "nonce"), false);
  }
});

test("review stays non-executable and contains no invented gas, signature, funding or token proof", () => {
  const p = plan();
  assert.equal(p.kind, "arc-v3-unsigned-deployment-review"); assert.equal(p.status, "blocked-review-only");
  for (const key of ["writeEnabled", "releaseApproved", "auditApproved", "transactionSubmitted", "independentApproval", "fingerprintIsAuthorization", "predictionsVerified", "currentNonceVerified", "accountControlVerified", "ownerMultisigVerified", "feePolicyApproved", "networkAccessVerified"]) assert.equal(p[key], false, key);
  assert.equal(p.actualDeployment, null); assert.equal(p.gasEstimate, null); assert.equal(p.build.releaseGate.bypassAllowed, false);
  assert.equal(p.authorityPolicy.minimumSignatures, 2); assert.equal(p.economics.sharedUsdcBalance, true);
  for (const call of p.orderedUnsignedCalls) {
    assert.equal(call.unsigned.value, "0"); assert.equal(call.dataKeccak256, keccak256(call.unsigned.data));
    for (const key of ["gas", "gasPrice", "maxFeePerGas", "signature", "rawTransaction"]) assert.equal(Object.hasOwn(call.unsigned, key), false);
  }
  assert.equal(Object.hasOwn(p.predictedAddresses, "token"), false);
});

test("all fee and nonce inputs are required with no implied defaults or Number coercion", () => {
  for (const key of Object.keys(config())) { const c = config(); delete c[key]; assert.throws(() => validate(c)); }
  for (const key of ["nonce", "tradeFeeBps", "tokenFeeBps", "creatorLpFeeBps", "creationFeeUsdcRaw"]) {
    for (const value of [0, 1n, true, null, "", "01", "+1", " 1", "1 ", "1.0", "1e3", "0x10", "-1", "NaN"]) assert.throws(() => validate(config({ [key]: value })), undefined, `${key}: ${String(value)}`);
  }
});

test("fee ceilings reject truncation attacks and uint256 maximum remains exact", () => {
  for (const [key, max] of [["tradeFeeBps", 100], ["tokenFeeBps", 200], ["creatorLpFeeBps", 10000]]) {
    assert.equal(validate(config({ [key]: String(max) }))[key], String(max));
    for (const value of [String(max + 1), "65546", "18446744073709551616"]) assert.throws(() => validate(config({ [key]: value })));
  }
  const max = ((1n << 256n) - 1n).toString(); const p = plan({ creationFeeUsdcRaw: max });
  assert.equal(p.economics.creationFeeUsdcRaw, max); assert.equal(p.constructorReview.launcher.arguments[5], max);
  assert.throws(() => validate(config({ creationFeeUsdcRaw: (1n << 256n).toString() })));
});

test("EIP-2681 boundary leaves room for all six sequential transaction nonces", () => {
  const max = (1n << 64n) - 1n; const p = plan({ nonce: (max - 6n).toString() });
  assert.equal(p.orderedUnsignedCalls.at(-1).unsigned.nonce, (max - 1n).toString());
  for (const nonce of [max - 5n, max, 1n << 64n]) assert.throws(() => validate(config({ nonce: nonce.toString() })));
});

test("wrong chain or schema cannot reuse this mainnet package", () => {
  for (const chainId of ["5042", 5042002, 1, 31337, null]) assert.throws(() => validate(config({ chainId })));
  for (const schemaVersion of ["1", 0, 2, null]) assert.throws(() => validate(config({ schemaVersion })));
});

test("nonzero public identities reject malformed checksums, canonical targets and known test wallets", () => {
  for (const field of ["deployer", "owner", "feeRecipient"]) {
    for (const address of ["", "0x0", `0x${"0".repeat(40)}`, "0x000000000000000000000000000000000000dEaD", USDC, FACTORY,
      "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72",
      "0xa6274c9b22C127143B201294EDdc51C344444445", 1, null]) assert.throws(() => validate(config({ [field]: address })));
  }
  assert.throws(() => validate(config({ owner: config().deployer })), /deployer must differ/);
  assert.equal(validate(config({ feeRecipient: config().owner })).feeRecipient, config().owner);
});

test("unknown, secret, prototype-shaped and accessor config fields cannot be accepted or echoed", () => {
  for (const key of ["privateKey", "mnemonic", "rpcUrl", "releaseApproved", "gas", "approved", "__proto__", "constructor"]) {
    const c = JSON.parse(JSON.stringify({ ...config(), [key]: "SENSITIVE-TEST-VALUE" }));
    assert.throws(() => validate(c), error => !error.message.includes("SENSITIVE-TEST-VALUE"));
  }
  const inherited = Object.create(config()); assert.throws(() => validate(inherited));
  let invoked = false; const accessor = config(); Object.defineProperty(accessor, "nonce", { get() { invoked = true; return "7"; } });
  assert.throws(() => validate(accessor)); assert.equal(invoked, false);
  const symbol = config(); symbol[Symbol("extra")] = "secret"; assert.throws(() => validate(symbol));
});

test("bounded public JSON rejects malformed or oversized input without quoting it", () => {
  assert.deepEqual(parse(JSON.stringify(config())), validate(config()));
  for (const raw of [null, 1, "{SENSITIVE-TEST-VALUE", "null", "[]", "a".repeat(8193), "é".repeat(4097)]) {
    assert.throws(() => parse(raw), error => !error.message.includes("SENSITIVE-TEST-VALUE"));
  }
});

test("duplicate and escaped-equivalent JSON economic fields cannot silently override values", () => {
  const raw = JSON.stringify(config());
  for (const extra of ['"nonce":"8",', '"tradeFeeBps":"90",', '"n\\u006fnce":"8",']) {
    assert.throws(() => parse(raw.replace("{", `{${extra}`)), /Duplicate/);
  }
  assert.equal(parse(raw.replace('"nonce"', '"n\\u006fnce"')).nonce, "7");
});

test("source changes including linked token, locker guard and vendored dependency fail stale artifacts", () => {
  const dependency = Object.keys(real.sources).find(path => path.startsWith("lib/"));
  for (const path of ["src/arc/ArcV3Launcher.sol", "src/LaunchRouter.sol", "src/TimelockLocker.sol", "src/LaunchToken.sol", "src/lib/LaunchTokenDeployer.sol", dependency]) {
    const b = fixture(); b.sources[path] += "\n// changed\n"; assert.throws(() => build(config(), b), /stale source artifact/);
  }
});

test("opened or bypassed source release gate cannot yield a supposedly blocked package", () => {
  for (const change of [s => s.replace("ARC_RELEASE_APPROVED = false", "ARC_RELEASE_APPROVED = true"),
    s => s.replace("if (broadcasting && !ARC_RELEASE_APPROVED) revert ExternalAuditAndReleaseRequired();", "if (false) revert ExternalAuditAndReleaseRequired();")]) {
    const b = fixture(); b.sources["script/DeployArcMainnet.s.sol"] = change(b.sources["script/DeployArcMainnet.s.sol"]);
    assert.throws(() => build(config(), b), /release gate must remain closed/);
  }
});

test("compiler, settings and compilation target metadata cannot silently drift", () => {
  for (const mutate of [m => { m.compiler.version = "0.8.34"; }, m => { m.settings.evmVersion = "cancun"; },
    m => { m.settings.optimizer.runs = 800; }, m => { m.settings.optimizer.enabled = false; }, m => { m.settings.viaIR = false; },
    m => { m.settings.compilationTarget = { "src/LaunchRouter.sol": "LaunchRouter" }; }, m => { m.settings.libraries = { injected: "0x1" }; }]) {
    const b = fixture(); mutateMetadata(b, "ArcV3Launcher", mutate); assert.throws(() => verify(b), /require unlinked solc/);
  }
});

test("ABI, metadata trailer and source path inconsistencies fail closed", () => {
  const abi = fixture(); abi.artifacts.ArcV3Launcher.abi.find(row => row.type === "constructor").inputs[3].type = "uint8";
  assert.throws(() => verify(abi), /ABI differs/);
  const trailer = fixture(); trailer.artifacts.LaunchRouter.deployedBytecode.object = trailer.artifacts.LaunchRouter.deployedBytecode.object.slice(0, -2) + "00";
  assert.throws(() => verify(trailer), /metadata trailer mismatch/);
  const escaped = fixture(); mutateMetadata(escaped, "ArcV3Launcher", m => { m.sources["../../.env"] = { keccak256: `0x${"11".repeat(32)}` }; });
  assert.throws(() => verify(escaped), /Unexpected Solidity source path/);
  const extra = fixture(); extra.sources.secret = "not read"; assert.throws(() => verify(extra), /unexpected files/);
});

test("library link width, location, count, identity and placeholders are validated", () => {
  for (const mutate of [a => { a.bytecode.linkReferences = {}; }, a => { a.bytecode.linkReferences["src/lib/LaunchTokenDeployer.sol"].LaunchTokenDeployer[0].length = 19; },
    a => { a.bytecode.linkReferences["src/lib/LaunchTokenDeployer.sol"].LaunchTokenDeployer[0].start++; },
    a => { const rows = a.bytecode.linkReferences["src/lib/LaunchTokenDeployer.sol"].LaunchTokenDeployer; rows.push({ ...rows[0] }); },
    a => { a.bytecode.linkReferences["src/lib/LaunchTokenDeployer.sol"].Wrong = []; }]) {
    const b = fixture(); mutate(b.artifacts.ArcV3Launcher); assert.throws(() => build(config(), b), /link|Library|library/);
  }
  const other = fixture(); other.artifacts.LaunchRouter.bytecode.linkReferences = { unexpected: {} }; assert.throws(() => build(config(), other), /unexpected linked library/);
});

test("oversized and malformed code cannot be included in unsigned CREATE data", () => {
  const oversized = fixture(); oversized.artifacts.LaunchRouter.bytecode.object = `0x${"00".repeat(49153)}`;
  assert.throws(() => verify(oversized), /code-size limit/);
  for (const value of ["0x", "0x0", "0xZZ", "not bytecode"]) {
    const b = fixture(); b.artifacts.LaunchRouter.bytecode.object = value; assert.throws(() => verify(b), /malformed bytecode/);
  }
});

test("fingerprint changes for every economic, authority or nonce input and source policy", () => {
  const before = plan();
  for (const extra of [{ nonce: "8" }, { deployer: "0x4444444444444444444444444444444444444444" }, { owner: "0x4444444444444444444444444444444444444444" },
    { feeRecipient: "0x4444444444444444444444444444444444444444" }, { tradeFeeBps: "11" }, { tokenFeeBps: "21" }, { creatorLpFeeBps: "5001" }, { creationFeeUsdcRaw: "1250001" }]) {
    assert.notEqual(plan(extra).fingerprint, before.fingerprint);
  }
  const b = fixture(); b.sources["script/DeployArcMainnet.s.sol"] += "\n// changed policy record\n";
  assert.notEqual(build(config(), b).fingerprint, before.fingerprint); assert.notEqual(build(config(), b).build.sourceSetKeccak256, before.build.sourceSetKeccak256);
});

test("pure builder is deterministic, JSON safe and deeply immutable without freezing inputs", () => {
  const b = fixture(); const c = config(); const before = JSON.stringify(b); const first = build(c, b); const second = build(c, b);
  assert.deepEqual(first, second); assert.deepEqual(JSON.parse(JSON.stringify(first)), first); assert.equal(JSON.stringify(b), before);
  assert.equal(Object.isFrozen(c), false); assert.equal(Object.isFrozen(b.artifacts.ArcV3Launcher.abi[0].inputs), false);
  assert.equal(Object.isFrozen(first), true); assert.equal(Object.isFrozen(first.orderedUnsignedCalls[0].unsigned), true);
  assert.throws(() => { first.writeEnabled = true; }, TypeError);
});

test("CLI accepts only one explicit public JSON file, rejects secret paths and broadcast options", () => {
  for (const args of [[], ["--broadcast"], ["--config", "x.public.json", "--broadcast"], ["--config", ".env"],
    ["--config", "private-key.public.json"], ["--config", "wallet.json"], ["--config", "https://example.com/config.json"]]) assert.throws(() => cli(args));
  withConfigFile(JSON.stringify(config()), (path, dir) => {
    const p = cli(["--config", path]); assert.equal(p.kind, "arc-v3-unsigned-deployment-review"); assert.equal(p.releaseApproved, false);
    const symlink = join(dir, "linked.public.json"); symlinkSync(path, symlink); assert.throws(() => cli(["--config", symlink]), /symlinks/);
  });
});

test("CLI prints JSON only for explicit config and import does not prepare or write anything", () => {
  const imported = execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("./prepare-arc-v3-deployment.mjs", import.meta.url).href)})`], { cwd: ROOT, env: {}, encoding: "utf8" });
  assert.equal(imported, "");
  withConfigFile(JSON.stringify(config()), path => {
    const stdout = execFileSync(process.execPath, [SCRIPT, "--config", path], { cwd: ROOT, env: {}, encoding: "utf8", maxBuffer: 2_000_000 });
    const p = JSON.parse(stdout); assert.equal(p.writeEnabled, false); assert.equal(p.orderedUnsignedCalls.length, 6);
    assert.doesNotMatch(stdout, /PRIVATE_KEY|mnemonic|seed phrase/);
  });
});

test("source has no env access, broadcast path, network, secret derivation or file writes", () => {
  const source = readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(source, /process\.env|fetch\s*\(|createWalletClient|privateKeyToAccount|signTransaction|sendRawTransaction|sendTransaction\s*\(|writeFile|appendFile|execFile|spawn\s*\(/);
  const release = readFileSync(resolve(ROOT, "script/DeployArcMainnet.s.sol"), "utf8");
  assert.match(release, /ARC_RELEASE_APPROVED = false/);
});
