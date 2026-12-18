#!/usr/bin/env node
// Public unsigned review data only. No env/profile reads, RPC, signer, gas estimate or writes.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, isAddress, keccak256, stringToHex } = require("viem");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMPILER = "0.8.35+commit.47b9dedd";
const CHAIN = 5042;
const USDC = "0x3600000000000000000000000000000000000000";
const FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
const LIBRARY_SOURCE = "src/lib/LaunchTokenDeployer.sol";
const SCRIPT_SOURCE = "script/DeployArcMainnet.s.sol";
const LOCKER_SOURCE = "src/TimelockLocker.sol";
const U256 = (1n << 256n) - 1n;
const U64 = (1n << 64n) - 1n;
const DOMAIN = "0xvault.arc-v3-unsigned-deployment-review.v1";
const TARGETS = Object.freeze({ ArcV3Launcher: "src/arc/ArcV3Launcher.sol", LaunchRouter: "src/LaunchRouter.sol",
  TimelockLocker: LOCKER_SOURCE, LaunchTokenDeployer: LIBRARY_SOURCE });
const CONFIG_KEYS = ["schemaVersion", "chainId", "deployer", "owner", "feeRecipient", "nonce", "tradeFeeBps", "tokenFeeBps", "creatorLpFeeBps", "creationFeeUsdcRaw"];
const FORBIDDEN = new Set([
  "0x000000000000000000000000000000000000dead", USDC.toLowerCase(), FACTORY.toLowerCase(),
  "0xc80f546912cb17f3c3bcdb4da0dc6358e498fc72", "0xef3f235a4651f5834e41c9293e47eb8997eb2ae4",
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65", "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  "0x976ea74026e726554db657fa54763abd0c3a0aa9", "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
  "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f", "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
]);
function check(value, message) { if (!value) throw new Error(message); }
function record(value, label) {
  check(value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)), `Invalid ${label} object.`);
  return value;
}
function field(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  check(descriptor && "value" in descriptor, "Missing field or accessor in public deployment data."); return descriptor.value;
}
function exactKeys(value, keys, label) {
  const object = record(value, label); const own = Reflect.ownKeys(object);
  check(own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key)), `Unexpected or missing ${label} fields; secrets and unknown fields are forbidden.`);
  for (const key of keys) field(object, key); return object;
}
function uintText(value, max, label) {
  check(typeof value === "string" && value.length <= 78 && /^(?:0|[1-9]\d*)$/.test(value), `${label} must be a canonical unsigned integer string.`);
  const result = BigInt(value); check(result <= max, `${label} is outside its allowed range.`); return result;
}
function publicAddress(value, label) {
  check(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && isAddress(value, { strict: true }) && BigInt(value) > 0n,
    `${label} must be an explicit nonzero lowercase or checksummed public address.`);
  check(!FORBIDDEN.has(value.toLowerCase()), `${label} cannot use a known test, burn or canonical infrastructure address.`);
  return getAddress(value);
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const json = value => JSON.stringify(canonical(value));
const textHash = value => keccak256(stringToHex(value));
function freeze(value) { if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; }

/** Public declarations only; this never establishes control or policy approval. */
export function validateArcV3DeploymentConfig(value) {
  const c = exactKeys(value, CONFIG_KEYS, "public config");
  check(c.schemaVersion === 1 && c.chainId === CHAIN, "Public config must explicitly use schema 1 and Arc chain 5042.");
  const deployer = publicAddress(c.deployer, "deployer"); const owner = publicAddress(c.owner, "owner");
  const feeRecipient = publicAddress(c.feeRecipient, "feeRecipient");
  check(deployer !== owner, "The direct EOA deployer must differ from the proposed multisignature owner required by the current release policy.");
  const nonce = uintText(c.nonce, U64 - 6n, "nonce"); // Six EOA calls; EIP-2681 forbids a transaction nonce >= 2**64-1.
  uintText(c.tradeFeeBps, 100n, "tradeFeeBps"); uintText(c.tokenFeeBps, 200n, "tokenFeeBps");
  uintText(c.creatorLpFeeBps, 10_000n, "creatorLpFeeBps"); uintText(c.creationFeeUsdcRaw, U256, "creationFeeUsdcRaw");
  return freeze({ schemaVersion: 1, chainId: CHAIN, deployer, owner, feeRecipient, nonce: nonce.toString(),
    tradeFeeBps: c.tradeFeeBps, tokenFeeBps: c.tokenFeeBps, creatorLpFeeBps: c.creatorLpFeeBps, creationFeeUsdcRaw: c.creationFeeUsdcRaw });
}

export function parseArcV3PublicConfigJson(raw) {
  check(typeof raw === "string" && Buffer.byteLength(raw, "utf8") <= 8192, "Public config JSON must be at most 8 KB.");
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error("Invalid public config JSON; contents are not echoed."); }
  const config = validateArcV3DeploymentConfig(value);
  // The validated schema is flat and its strings contain only address/integer text.
  // Count decoded property tokens so duplicate or escaped-equivalent JSON keys cannot
  // silently replace a fee/nonce declaration under JSON.parse's last-value behavior.
  const keys = [...raw.matchAll(/("(?:[^"\\]|\\.)*")\s*:/gu)].map(match => JSON.parse(match[1]));
  check(keys.length === CONFIG_KEYS.length && new Set(keys).size === CONFIG_KEYS.length, "Duplicate public config JSON fields are forbidden.");
  return config;
}

function relativeSource(path) {
  check(typeof path === "string" && path.length <= 240 && !isAbsolute(path) && !/[\\\x00-\x1f\x7f]/.test(path)
    && !path.split("/").some(part => !part || part === "." || part === ".." || part.startsWith("."))
    && /^(?:src|lib)\/.+\.sol$/.test(path), "Unexpected Solidity source path.");
  return path;
}
function fixedFile(root, path, limit) {
  const target = realpathSync(resolve(root, path)); const rel = relative(root, target);
  check(rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && target === resolve(root, path), "Public build file is outside its expected path or is symlinked.");
  const stat = statSync(target); check(stat.isFile() && stat.size <= limit, "Public build file is not a bounded regular file.");
  return readFileSync(target, "utf8");
}
function metadata(artifact, name) {
  check(typeof artifact.rawMetadata === "string" && artifact.rawMetadata.length < 2_000_000, `${name}: raw compiler metadata missing.`);
  let m; try { m = JSON.parse(artifact.rawMetadata); } catch { throw new Error(`${name}: invalid compiler metadata.`); }
  record(m, "compiler metadata");
  check(m.compiler?.version === COMPILER && m.settings?.evmVersion === "berlin" && m.settings?.viaIR === true
    && m.settings?.optimizer?.enabled === true && m.settings?.optimizer?.runs === 40 && m.settings?.metadata?.bytecodeHash === "ipfs"
    && json(m.settings.compilationTarget) === json({ [TARGETS[name]]: name }) && json(m.settings.libraries) === "{}",
  `${name}: require unlinked solc ${COMPILER}, Berlin, viaIR, optimizer 40 default artifacts.`);
  const abiSet = abi => { check(Array.isArray(abi), `${name}: missing ABI.`); return abi.map(item => json(item)).sort(); };
  check(json(abiSet(artifact.abi)) === json(abiSet(m.output?.abi)), `${name}: ABI differs from raw compiler metadata.`);
  return m;
}

/** Explicit filesystem read, not called by module import or by the pure builder. */
export function loadArcV3DeploymentArtifacts() {
  const root = realpathSync(ROOT); const artifacts = {}; const sources = {};
  for (const name of Object.keys(TARGETS)) {
    let artifact;
    try { artifact = JSON.parse(fixedFile(root, `out/${name}.sol/${name}.json`, 4_000_000)); }
    catch { throw new Error(`${name}: missing or unreadable default-profile public artifact; rebuild it explicitly.`); }
    const m = metadata(artifact, name); artifacts[name] = artifact;
    const paths = Object.keys(record(m.sources, "metadata sources")); check(paths.length > 0 && paths.length <= 256, "Unexpected metadata source count.");
    for (const path of paths) {
      relativeSource(path);
      if (!Object.hasOwn(sources, path)) sources[path] = fixedFile(root, path, 2_000_000);
    }
  }
  sources[SCRIPT_SOURCE] = fixedFile(root, SCRIPT_SOURCE, 100_000);
  sources["foundry.toml"] = fixedFile(root, "foundry.toml", 100_000);
  return { artifacts, sources };
}

function withoutComments(source) { return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, ""); }
function metadataIpfsDigest(raw) {
  // solc's short metadata uses a single UnixFS File DAG-PB node, not sha256(raw).
  // Refuse the chunked-file case instead of pretending the same encoding applies.
  const bytes = Buffer.from(raw, "utf8"); check(bytes.length <= 262_144, "Compiler metadata exceeds single-block IPFS limit.");
  const varint = value => { const result = []; do { result.push((value & 127) | (value >= 128 ? 128 : 0)); value = Math.floor(value / 128); } while (value); return Buffer.from(result); };
  const data = Buffer.concat([Buffer.from([8, 2, 18]), varint(bytes.length), bytes, Buffer.from([24]), varint(bytes.length)]);
  return createHash("sha256").update(Buffer.concat([Buffer.from([10]), varint(data.length), data])).digest("hex");
}
function bytecode(value, label, linked = false) {
  check(typeof value === "string" && value.startsWith("0x") && value.length > 2 && value.length % 2 === 0
    && (linked ? /^0x(?:[0-9a-f]|__\$[0-9a-f]{34}\$__)+$/i : /^0x[0-9a-f]+$/i).test(value), `${label}: malformed bytecode.`);
  return value;
}
function constructor(artifact, types, label) {
  const matches = artifact.abi.filter(item => item.type === "constructor");
  if (types.length === 0) { check(matches.length === 0, `${label}: unexpected constructor.`); return []; }
  check(matches.length === 1 && matches[0].stateMutability === "nonpayable" && json(matches[0].inputs.map(item => item.type)) === json(types), `${label}: constructor ABI changed.`);
  return matches[0].inputs;
}
function functionAbi(artifact, name, types) {
  const matches = artifact.abi.filter(item => item.type === "function" && item.name === name);
  check(matches.length === 1 && matches[0].stateMutability === "nonpayable" && json(matches[0].inputs.map(item => item.type)) === json(types)
    && matches[0].outputs.length === 0, `${name}: transaction ABI changed.`); return matches;
}
function link(bytecodeObject, refs, address, label) {
  let body = bytecode(bytecodeObject, label, true).slice(2);
  exactKeys(refs, [LIBRARY_SOURCE], "link source"); exactKeys(refs[LIBRARY_SOURCE], ["LaunchTokenDeployer"], "link library");
  const positions = refs[LIBRARY_SOURCE].LaunchTokenDeployer;
  check(Array.isArray(positions) && positions.length > 0 && positions.length < 16, "Invalid linked-library reference count.");
  const placeholder = `__$${textHash(`${LIBRARY_SOURCE}:LaunchTokenDeployer`).slice(2, 36)}$__`;
  const occupied = new Set();
  for (const p of positions) {
    exactKeys(p, ["start", "length"], "link offset");
    check(Number.isSafeInteger(p.start) && p.start >= 0 && p.length === 20 && (p.start + p.length) * 2 <= body.length, "Invalid library link width or range.");
    for (let i = p.start; i < p.start + p.length; i++) { check(!occupied.has(i), "Overlapping library links."); occupied.add(i); }
    check(body.slice(p.start * 2, (p.start + p.length) * 2) === placeholder, "Library slot does not match its compiler placeholder.");
    body = body.slice(0, p.start * 2) + address.slice(2).toLowerCase() + body.slice((p.start + p.length) * 2);
  }
  return bytecode(`0x${body}`, label);
}

/** Local source/metadata freshness, not an independent compiler reproduction or audit. */
export function verifyArcV3DeploymentArtifacts(bundle) {
  const b = exactKeys(bundle, ["artifacts", "sources"], "artifact bundle"); exactKeys(b.artifacts, Object.keys(TARGETS), "artifacts");
  const sources = record(b.sources, "source contents"); const required = new Set([SCRIPT_SOURCE, "foundry.toml"]); const proofs = {};
  for (const [name, target] of Object.entries(TARGETS)) {
    const a = record(field(b.artifacts, name), "artifact"); const m = metadata(a, name);
    const paths = Object.keys(record(m.sources, "metadata sources")); check(paths.length > 0 && paths.length <= 256 && paths.includes(target), `${name}: incomplete source set.`);
    for (const path of paths) {
      relativeSource(path); required.add(path); const content = field(sources, path);
      check(typeof content === "string" && Buffer.byteLength(content) <= 2_000_000 && /^0x[0-9a-f]{64}$/i.test(m.sources[path].keccak256)
        && textHash(content) === m.sources[path].keccak256.toLowerCase(), `${name}: stale source artifact; rebuild before preparing deployment.`);
    }
    const creation = bytecode(a.bytecode?.object, name, name === "ArcV3Launcher");
    const runtime = bytecode(a.deployedBytecode?.object, name, name === "ArcV3Launcher");
    check((creation.length - 2) / 2 <= 49_152 && (runtime.length - 2) / 2 <= 24_576, `${name}: EVM code-size limit exceeded.`);
    if (name !== "ArcV3Launcher") check(json(a.bytecode.linkReferences) === "{}" && json(a.deployedBytecode.linkReferences) === "{}", `${name}: unexpected linked library.`);
    // Solidity's IPFS CBOR trailer ties the raw metadata document to this runtime.
    const digest = metadataIpfsDigest(a.rawMetadata);
    const trailer = `a2646970667358221220${digest}64736f6c63430008230033`;
    // A launcher's creation blob also embeds its child locker creation code, so its
    // own trailer is present but is not necessarily the creation blob's final trailer.
    check(runtime.toLowerCase().endsWith(trailer) && creation.toLowerCase().includes(trailer), `${name}: bytecode metadata trailer mismatch.`);
    proofs[name] = { source: target, compiler: m.compiler.version, evmVersion: m.settings.evmVersion, optimizerRuns: 40, viaIR: true,
      rawMetadataKeccak256: textHash(a.rawMetadata), abiKeccak256: textHash(json(a.abi)),
      unlinkedCreationTextKeccak256: textHash(creation), runtimeTemplateTextKeccak256: textHash(runtime),
      creationBytes: (creation.length - 2) / 2, runtimeBytes: (runtime.length - 2) / 2 };
  }
  check(Reflect.ownKeys(sources).length === required.size && [...required].every(path => Object.hasOwn(sources, path)), "Artifact source set has missing or unexpected files.");
  for (const path of [SCRIPT_SOURCE, "foundry.toml"]) check(typeof field(sources, path) === "string" && Buffer.byteLength(sources[path]) < 100_000, "Invalid release-policy source.");
  const script = withoutComments(sources[SCRIPT_SOURCE]); const locker = withoutComments(sources[LOCKER_SOURCE]);
  check(/bool\s+internal\s+constant\s+ARC_RELEASE_APPROVED\s*=\s*false\s*;/.test(script)
    && /if\s*\(broadcasting\s*&&\s*!ARC_RELEASE_APPROVED\)\s*revert\s+ExternalAuditAndReleaseRequired\(\)\s*;/.test(script), "Existing Arc broadcast release gate must remain closed.");
  check(/require\(newCreator\s*!=\s*address\(this\),\s*"locker: self beneficiary"\);/.test(locker), "Current locker self-beneficiary guard is missing.");
  const launcher = withoutComments(sources[TARGETS.ArcV3Launcher]);
  check(/locker\s*=\s*new TimelockLocker\(address\(this\),\s*feeRecipient_,\s*creatorLpFeeBps_,\s*msg.sender\);/.test(launcher), "Launcher internal locker creation layout changed.");
  const sourceHashes = Object.fromEntries([...required].sort().map(path => [path, textHash(sources[path])]));
  return { artifacts: b.artifacts, proof: { scope: "local source freshness and compiler metadata consistency only",
    independentCompilerReproduction: false, auditApproved: false, sourceCount: required.size, sourceHashes,
    sourceSetKeccak256: textHash(json(sourceHashes)), artifacts: proofs,
    releaseGate: { path: SCRIPT_SOURCE, sourceHash: sourceHashes[SCRIPT_SOURCE], sourceConstantApproved: false, bypassAllowed: false },
    lockerSelfBeneficiaryGuardSourcePresent: true, lockerRuntimeDeployedOrVerified: false } };
}

/** Pure builder. Exact data is for human review, never an alternative broadcast runner. */
export function buildArcV3DeploymentReview(value, bundle) {
  const c = validateArcV3DeploymentConfig(value); const { artifacts: a, proof } = verifyArcV3DeploymentArtifacts(bundle);
  const nonce = BigInt(c.nonce); const addresses = {
    library: getContractAddress({ from: c.deployer, nonce }),
    launcher: getContractAddress({ from: c.deployer, nonce: nonce + 1n }),
    router: getContractAddress({ from: c.deployer, nonce: nonce + 2n }),
  };
  addresses.locker = getContractAddress({ from: addresses.launcher, nonce: 1n });
  const predicted = Object.values(addresses).map(value => value.toLowerCase());
  check(new Set(predicted).size === 4 && ![c.deployer, c.owner, c.feeRecipient, USDC, FACTORY].some(value => predicted.includes(value.toLowerCase())), "Predicted contract address overlaps configured authority or infrastructure.");
  constructor(a.LaunchTokenDeployer, [], "LaunchTokenDeployer");
  const launcherTypes = constructor(a.ArcV3Launcher, ["address", "address", "address", "uint16", "uint16", "uint256", "uint16"], "ArcV3Launcher");
  const routerTypes = constructor(a.LaunchRouter, ["address", "address", "uint24", "address"], "LaunchRouter");
  const lockerTypes = constructor(a.TimelockLocker, ["address", "address", "uint16", "address"], "TimelockLocker");
  const launcherArgs = [FACTORY, USDC, c.feeRecipient, BigInt(c.tradeFeeBps), BigInt(c.tokenFeeBps), BigInt(c.creationFeeUsdcRaw), BigInt(c.creatorLpFeeBps)];
  const routerArgs = [FACTORY, USDC, 10000, addresses.launcher];
  const lockerArgs = [addresses.launcher, c.feeRecipient, BigInt(c.creatorLpFeeBps), c.deployer];
  const linkedLauncher = link(a.ArcV3Launcher.bytecode.object, a.ArcV3Launcher.bytecode.linkReferences, addresses.library, "launcher creation");
  const linkedRuntimeTemplate = link(a.ArcV3Launcher.deployedBytecode.object, a.ArcV3Launcher.deployedBytecode.linkReferences, addresses.library, "launcher runtime template");
  const launcherArgumentsData = encodeAbiParameters(launcherTypes, launcherArgs); const routerArgumentsData = encodeAbiParameters(routerTypes, routerArgs);
  const createData = [a.LaunchTokenDeployer.bytecode.object, linkedLauncher + launcherArgumentsData.slice(2), a.LaunchRouter.bytecode.object + routerArgumentsData.slice(2)];
  for (const data of createData) check((data.length - 2) / 2 <= 49_152, "Constructor arguments exceed EVM initcode size limit.");
  const wire = encodeFunctionData({ abi: functionAbi(a.ArcV3Launcher, "wireRouter", ["address"]), functionName: "wireRouter", args: [addresses.router] });
  const launcherTransfer = encodeFunctionData({ abi: functionAbi(a.ArcV3Launcher, "transferOwnership", ["address"]), functionName: "transferOwnership", args: [c.owner] });
  const lockerTransfer = encodeFunctionData({ abi: functionAbi(a.TimelockLocker, "transferOwnership", ["address"]), functionName: "transferOwnership", args: [c.owner] });
  const labels = ["Create linked token library", "Create launcher and its internal locker", "Create launch router", "Wire launcher to router", "Propose launcher ownership", "Propose locker ownership"];
  const targets = [null, null, null, addresses.launcher, addresses.launcher, addresses.locker];
  const data = [...createData, wire, launcherTransfer, lockerTransfer];
  const calls = labels.map((label, index) => ({ step: index + 1, label, operation: index < 3 ? "CREATE" : "CALL", dependsOnStep: index === 0 ? null : index,
    unsigned: { chainId: CHAIN, from: c.deployer, to: targets[index], nonce: (nonce + BigInt(index)).toString(), value: "0", data: data[index] },
    dataKeccak256: keccak256(data[index]), predictedCreatedAddress: index < 3 ? [addresses.library, addresses.launcher, addresses.router][index] : null }));
  const acceptances = [["launcher", a.ArcV3Launcher], ["locker", a.TimelockLocker]].map(([name, artifact]) => ({
    label: `Accept ${name} ownership`, chainId: CHAIN, requiredCaller: c.owner, to: addresses[name], value: "0",
    data: encodeFunctionData({ abi: functionAbi(artifact, "acceptOwnership", []), functionName: "acceptOwnership" }),
    ownerExecutionEnvelope: null, requiresVerifiedMultisigExecution: true,
  }));
  const safeArgs = args => args.map(value => typeof value === "bigint" ? value.toString() : value);
  const body = {
    schemaVersion: 1, kind: "arc-v3-unsigned-deployment-review", status: "blocked-review-only", chainId: CHAIN,
    writeEnabled: false, releaseApproved: false, auditApproved: false, transactionSubmitted: false,
    independentApproval: false, fingerprintIsAuthorization: false, preparedConfig: c, predictedAddresses: addresses,
    predictionsVerified: false, actualDeployment: null, currentNonceVerified: false, accountControlVerified: false,
    ownerMultisigVerified: false, feePolicyApproved: false, networkAccessVerified: false, gasEstimate: null,
    nativeFundingRequired: "Fresh native-USDC gas estimate and balance check required; no cost is invented here.",
    authorityPolicy: { finalOwner: c.owner, sourceRequiresContractOwner: true, minimumSignatures: 2,
      finalOwnerCodeAndSignersVerified: false, sourceGateStillClosed: true },
    economics: { feeTier: 10000, tickSpacingExpected: 200, quote: USDC, quoteDecimals: 6, nativeDecimals: 18, sharedUsdcBalance: true,
      tradeFeeBps: c.tradeFeeBps, tokenFeeBps: c.tokenFeeBps, creatorLpFeeBps: c.creatorLpFeeBps, creationFeeUsdcRaw: c.creationFeeUsdcRaw },
    build: proof, constructorReview: {
      library: { abiInputs: [], arguments: [], argumentsData: "0x" },
      launcher: { abiInputs: canonical(launcherTypes), arguments: safeArgs(launcherArgs), argumentsData: launcherArgumentsData,
        linkedCreationKeccak256: keccak256(linkedLauncher), linkedRuntimeTemplateKeccak256: keccak256(linkedRuntimeTemplate), runtimeImmutablesUnpatched: true },
      router: { abiInputs: canonical(routerTypes), arguments: safeArgs(routerArgs), argumentsData: routerArgumentsData },
      locker: { createdInternally: true, creator: addresses.launcher, creationNonce: "1", abiInputs: canonical(lockerTypes),
        arguments: safeArgs(lockerArgs), argumentsData: encodeAbiParameters(lockerTypes, lockerArgs), separateDeploymentTransaction: false },
    }, orderedUnsignedCalls: calls, separateOwnerAcceptanceCalls: acceptances,
    requiredBeforeAnySigning: [
      "Resolve the existing source-level approved-release decision; this package cannot approve or bypass DeployArcMainnet.",
      "Independently reproduce and review these exact compiler artifacts, linked library, locker fix and immutable economic policy.",
      "Verify raw Arc chain 5042, fresh canonical USDC/factory runtime, USDC6 interface, exact fee tier 10000 and spacing 200.",
      "Verify the declared direct EOA signer, pending nonce, vacant CREATE addresses, owner multisig implementation, signer control and thresholds.",
      "Rebuild after any nonce, source, owner, treasury or fee change; each preceding transaction must succeed before the next step.",
      "Obtain fresh call-specific gas/fee estimates and reserve native USDC; ERC20 USDC is the same balance, not extra funding.",
      "Use an explicitly authorized secure wallet flow; verify receipts and source/runtime before continuing, never auto-resend failures.",
      "Complete both ownership acceptances through the verified owner contract, then verify owner and pendingOwner on launcher and locker.",
      "Complete the capped live lifecycle and deliberately activate the reviewed frontend/backend deployment manifest.",
    ],
    limitations: ["No source gate is changed and no broadcast implementation is provided.", "Ordered calls are direct EOA CREATE predictions, not a Forge broadcast export, Safe deployment batch or signed transaction.",
      "The linked launcher runtime hash is only a template: constructor immutables still require deployed runtime verification.",
      "There is no token launch, token address prediction, opening buy, approval, funds transfer or wallet interaction in this review."],
  };
  return freeze({ ...body, fingerprintDomain: DOMAIN, fingerprint: textHash(`${DOMAIN}\n${json(body)}`) });
}

export function prepareArcV3DeploymentFromArgs(args) {
  check(Array.isArray(args) && args.length === 2 && args[0] === "--config" && typeof args[1] === "string", "Usage: node script/prepare-arc-v3-deployment.mjs --config <name.public.json>. No other options or broadcast flags exist.");
  const supplied = args[1];
  check(supplied.length <= 1024 && !/[\x00-\x1f\x7f]/.test(supplied) && /^[a-zA-Z0-9_-]+\.public\.json$/.test(basename(supplied))
    && !/private|secret|credential|keystore|mnemonic|seed|\.env/i.test(basename(supplied)), "Use an explicitly named non-secret *.public.json config file.");
  const path = resolve(supplied); let raw;
  try { check(realpathSync(path) === path && statSync(path).isFile() && statSync(path).size <= 8192, "Invalid config file."); raw = readFileSync(path, "utf8"); }
  catch { throw new Error("Cannot read a bounded regular public config file; symlinks are not allowed."); }
  const config = parseArcV3PublicConfigJson(raw); // Fail unknown/secret fields before loading any build artifacts.
  return buildArcV3DeploymentReview(config, loadArcV3DeploymentArtifacts());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(prepareArcV3DeploymentFromArgs(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error instanceof Error ? error.message : "Unsigned deployment preparation failed."); process.exitCode = 1; }
}
