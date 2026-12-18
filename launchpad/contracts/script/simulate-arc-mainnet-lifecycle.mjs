#!/usr/bin/env node
// READ ONLY: no wallets, keys, signing, broadcasting, profile loading or artifact writes.
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createArcReadOnlyRpc, probeFreshArcHead, assertFreshArcExecution } from "./arc-readonly-rpc.mjs";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, formatUnits, getContractAddress, toHex, keccak256 } = require("viem");
const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
export const USDC = "0x3600000000000000000000000000000000000000";
export const FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
export const DEFAULT_SENDER = "0x0000000000000000000000000000000a11ce5042";
const BALANCE_ABI = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }];
export const REPORT_FIELDS = [
  ["chainId", "uint256"], ["blockNumber", "uint256"], ["blockTimestamp", "uint256"],
  ["launcher", "address"], ["router", "address"], ["token", "address"], ["pool", "address"],
  ["initialUsdc", "uint256"], ["openingBuyUsdc", "uint256"], ["tokensBought", "uint256"],
  ["saleReturnedUsdc", "uint256"], ["finalUsdc", "uint256"], ["finalNative", "uint256"],
  ["poolUsdc", "uint256"], ["burnedLiquidity", "uint128"], ["locker", "address"],
  ["principalRoutingVersion", "uint256"], ["sellTaxPolicyVersion", "uint256"],
  ["taxed", "bool"], ["locked", "bool"], ["tokenIs0", "bool"], ["seller", "address"],
  ["grossOpeningTokens", "uint256"], ["creatorOpeningTokenTax", "uint256"], ["platformOpeningTokenTax", "uint256"],
  ["grossSaleUsdc", "uint256"], ["creatorSaleTaxUsdc", "uint256"], ["platformSalePremiumUsdc", "uint256"],
  ["platformTradeFeesUsdc", "uint256"], ["sellerFinalUsdc", "uint256"],
  ["creatorLpFeeUsdc", "uint256"], ["platformLpFeeUsdc", "uint256"],
  ["creatorLpFeeTokens", "uint256"], ["platformLpFeeTokens", "uint256"],
  ["positionLiquidityBeforeCollection", "uint128"], ["positionLiquidityAfterCollection", "uint128"],
  ["unlockTime", "uint64"], ["earlyUnlockRejected", "bool"], ["impossibleMinOutRejected", "bool"],
];

export function parseArgs(args) {
  const options = { taxed: false, locked: false, ordering: undefined, matrix: false, offline: false };
  const seen = new Set();
  for (const arg of args) {
    const key = arg.startsWith("--ordering=") ? "ordering" : arg;
    if (seen.has(key)) throw new Error("Duplicate simulation option");
    seen.add(key);
    if (arg === "--taxed") options.taxed = true;
    else if (arg === "--lock") options.locked = true;
    else if (arg === "--matrix") options.matrix = true;
    else if (arg === "--offline") options.offline = true;
    else if (arg === "--ordering=0" || arg === "--ordering=1") options.ordering = Number(arg.at(-1));
    else throw new Error("Unknown option; allowed: --taxed --lock --ordering=0|1 --matrix --offline. This runner cannot broadcast.");
  }
  if (options.matrix && (options.taxed || options.locked || options.ordering !== undefined)) {
    throw new Error("--matrix cannot be combined with individual scenario options");
  }
  return options;
}

export function scenarios(options) {
  return options.matrix ? [
    { taxed: true, locked: false, ordering: 0 }, { taxed: true, locked: false, ordering: 1 },
    { taxed: true, locked: true, ordering: 0 }, { taxed: true, locked: true, ordering: 1 },
  ] : [{ taxed: options.taxed, locked: options.locked, ordering: options.ordering }];
}

export function sourcePath(path) {
  if (typeof path !== "string" || isAbsolute(path) || /[\\\x00]/.test(path) || path.split("/").some(p => p === ".." || p === "." || p === "")) {
    throw new Error("Unexpected artifact source path");
  }
  const actual = realpathSync(resolve(ROOT, path));
  const rel = relative(ROOT, actual);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) throw new Error("Source escaped contract root");
  return actual;
}

function artifact(name) {
  if (!["ArcV3LifecycleSimulation", "LaunchTokenDeployer"].includes(name)) throw new Error("Unexpected simulation artifact");
  const value = JSON.parse(readFileSync(resolve(ROOT, `out/${name}.sol/${name}.json`), "utf8"));
  const metadata = typeof value.metadata === "string" ? JSON.parse(value.metadata) : value.metadata;
  if (!metadata?.sources || metadata.settings?.evmVersion !== "berlin" || metadata.settings?.optimizer?.runs !== 40 || metadata.settings?.viaIR !== true) {
    throw new Error(`${name}: default Berlin/40/viaIR metadata missing; rebuild default profile`);
  }
  for (const [path, source] of Object.entries(metadata.sources)) {
    if (keccak256(readFileSync(sourcePath(path))) !== source.keccak256) throw new Error(`${name}: stale source artifact (${path}); rebuild before rehearsal`);
  }
  return { ...value, metadata };
}

export function predict(sender) {
  const harness = getContractAddress({ from: sender, nonce: 0n });
  const launcher = getContractAddress({ from: harness, nonce: 1n });
  return {
    sender, harness, launcher,
    library: getContractAddress({ from: sender, nonce: 1n }),
    router: getContractAddress({ from: harness, nonce: 2n }),
    locker: getContractAddress({ from: launcher, nonce: 1n }),
    token: getContractAddress({ from: launcher, nonce: 2n }),
    seller: getContractAddress({ from: harness, nonce: 3n }),
  };
}

export function selectAddresses(ordering) {
  if (ordering !== undefined && ordering !== 0 && ordering !== 1) throw new Error("Invalid token ordering");
  for (let i = 0; i < 128; i++) {
    const addresses = predict(toHex(BigInt(DEFAULT_SENDER) + BigInt(i), { size: 20 }));
    if (ordering === undefined || (BigInt(addresses.token) < BigInt(USDC) ? 0 : 1) === ordering) return addresses;
  }
  throw new Error("Bounded synthetic address selection exhausted");
}

export function linkLibrary(bytecode, references, address) {
  let body = bytecode.replace(/^0x/, "");
  let count = 0;
  for (const [file, entries] of Object.entries(references ?? {})) {
    for (const [name, positions] of Object.entries(entries)) {
      if (file !== "src/lib/LaunchTokenDeployer.sol" || name !== "LaunchTokenDeployer") throw new Error("Unexpected linked library");
      for (const { start, length } of positions) {
        if (!Number.isInteger(start) || start < 0 || length !== 20 || (start + length) * 2 > body.length) throw new Error("Unexpected link width/range");
        body = body.slice(0, start * 2) + address.slice(2).toLowerCase() + body.slice((start + length) * 2);
        count++;
      }
    }
  }
  if (!count || !/^[0-9a-f]+$/i.test(body)) throw new Error("Missing or unresolved bytecode links");
  return `0x${body}`;
}

export function patchLibraryRuntime(library, address) {
  let runtime = library.deployedBytecode.object;
  const refs = library.deployedBytecode.immutableReferences;
  if (!refs?.library_deploy_address?.length || Object.keys(refs).length !== 1) throw new Error("Unexpected library self-address immutables");
  for (const { start, length } of refs.library_deploy_address) {
    if (!Number.isInteger(start) || start < 0 || length !== 32 || 2 + (start + length) * 2 > runtime.length) throw new Error("Unexpected library self-address width/range");
    const offset = 2 + start * 2;
    runtime = runtime.slice(0, offset) + address.slice(2).toLowerCase().padStart(64, "0") + runtime.slice(offset + 64);
  }
  if (!/^0x[0-9a-f]+$/i.test(runtime)) throw new Error("Invalid library runtime");
  return runtime;
}

export function prepareScenario(scenario) {
  if (typeof scenario.taxed !== "boolean" || typeof scenario.locked !== "boolean") throw new Error("Invalid scenario flags");
  const harness = artifact("ArcV3LifecycleSimulation");
  const library = artifact("LaunchTokenDeployer");
  const addresses = selectAddresses(scenario.ordering);
  const linked = linkLibrary(harness.bytecode.object, harness.bytecode.linkReferences, addresses.library);
  const options = (scenario.taxed ? 1 : 0) + (scenario.locked ? 2 : 0);
  const initcode = linked + encodeAbiParameters([{ type: "uint8" }], [options]).slice(2);
  const libraryRuntime = patchLibraryRuntime(library, addresses.library);
  if ((initcode.length - 2) / 2 > 49_152 || (libraryRuntime.length - 2) / 2 > 24_576) throw new Error("EVM initcode/runtime size limit exceeded");
  const overrides = {
    [addresses.sender]: { balance: toHex(1_000n * 10n ** 18n), nonce: "0x0" },
    [addresses.library]: { code: libraryRuntime },
  };
  const call = { from: addresses.sender, data: initcode, value: toHex(100n * 10n ** 18n), gas: toHex(45_000_000n) };
  const params = [call, "latest", overrides];
  const requestBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params }));
  if (requestBytes > 131_072) throw new Error("Public RPC request size limit exceeded");
  const sourceHashes = Object.fromEntries(Object.entries({ ...library.metadata.sources, ...harness.metadata.sources }).sort(([a], [b]) => a.localeCompare(b)).map(([p, s]) => [p, s.keccak256]));
  return { scenario, addresses, params, proof: {
    initcodeBytes: (initcode.length - 2) / 2, requestBytes,
    linkedInitcodeKeccak256: keccak256(initcode), patchedLibraryRuntimeKeccak256: keccak256(libraryRuntime),
    sourceCount: Object.keys(sourceHashes).length, sourceHashes,
    sourceSetKeccak256: keccak256(new TextEncoder().encode(JSON.stringify(sourceHashes))),
    compiler: harness.metadata.compiler.version, evmVersion: harness.metadata.settings.evmVersion,
  } };
}

const jsonSafe = (value) => JSON.parse(JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v));

export async function runScenario(scenario, rpc) {
  const prepared = prepareScenario(scenario);
  let head = await probeFreshArcHead(rpc);
  const codeHashes = {};
  for (const [name, address] of Object.entries({ usdc: USDC, v3Factory: FACTORY })) {
    const code = await rpc("eth_getCode", [address, "latest"]);
    if (code === "0x") throw new Error(`Canonical ${name} has no code`);
    codeHashes[name] = keccak256(code);
  }
  for (const address of Object.values(prepared.addresses)) {
    if (await rpc("eth_getCode", [address, "latest"]) !== "0x") throw new Error("A predicted synthetic address is occupied");
    if (BigInt(await rpc("eth_getTransactionCount", [address, "latest"])) !== 0n) throw new Error("A predicted synthetic address already has a nonce");
  }
  const data = encodeFunctionData({ abi: BALANCE_ABI, functionName: "balanceOf", args: [prepared.addresses.sender] });
  const syntheticUsdc = BigInt(await rpc("eth_call", [{ to: USDC, data }, "latest", prepared.params[2]]));
  if (syntheticUsdc !== 1_000n * 10n ** 6n) throw new Error("RPC override does not preserve native USDC accounting");
  const result = await rpc("eth_call", prepared.params, { beforeAttempt: async () => {
    head = await probeFreshArcHead(rpc);
    const current = prepareScenario(scenario);
    if (JSON.stringify(current.proof) !== JSON.stringify(prepared.proof)) throw new Error("Sources/artifacts changed during rehearsal");
  } });
  const [r] = decodeAbiParameters([{ type: "tuple", components: REPORT_FIELDS.map(([name, type]) => ({ name, type })) }], result);
  assertFreshArcExecution(r, head);
  for (const key of ["launcher", "router", "locker", "token"]) {
    if (r[key].toLowerCase() !== prepared.addresses[key].toLowerCase()) throw new Error(`Predicted ${key} mismatch`);
  }
  if (r.taxed !== scenario.taxed || r.locked !== scenario.locked || (scenario.ordering !== undefined && r.tokenIs0 !== (scenario.ordering === 0))) throw new Error("Scenario mismatch");
  if (r.principalRoutingVersion !== 2n || r.sellTaxPolicyVersion !== 2n) throw new Error("Old locker/router policy");
  if (r.taxed && (!r.impossibleMinOutRejected || r.seller.toLowerCase() !== prepared.addresses.seller.toLowerCase())) throw new Error("Separate seller/slippage evidence missing");
  if (r.locked && (!r.earlyUnlockRejected || r.unlockTime !== r.blockTimestamp + 90n * 86400n)) throw new Error("Lock floor/rejection evidence missing");
  if (r.positionLiquidityBeforeCollection === 0n || r.positionLiquidityBeforeCollection !== r.positionLiquidityAfterCollection) throw new Error("LP principal changed");
  return {
    success: true, mode: "read-only eth_call; all state discarded; no deployment or transaction sent",
    block: r.blockNumber.toString(), blockTime: new Date(Number(r.blockTimestamp) * 1000).toISOString(), chainId: Number(r.chainId),
    scenario: { taxed: r.taxed, lpMode: r.locked ? "LOCK" : "BURN", tokenOrdering: r.tokenIs0 ? 0 : 1 },
    openingBuyUsdc: formatUnits(r.openingBuyUsdc, 6), tokensBought: formatUnits(r.tokensBought, 18),
    fullSellReturnedUsdc: formatUnits(r.saleReturnedUsdc, 6), finalUsdc: formatUnits(r.finalUsdc, 6),
    finalNativeUsdc: formatUnits(r.finalNative, 18), poolRemainingUsdc: formatUnits(r.poolUsdc, 6), burnedLiquidity: r.burnedLiquidity.toString(),
    simulatedAddresses: { ...prepared.addresses, pool: r.pool, seller: r.seller },
    unchangedCanonicalAddresses: { usdc: USDC, v3Factory: FACTORY }, canonicalCodeHashes: codeHashes,
    exactOverrides: { [prepared.addresses.sender]: prepared.params[2][prepared.addresses.sender], [prepared.addresses.library]: { codeKeccak256: prepared.proof.patchedLibraryRuntimeKeccak256 } },
    sourceArtifacts: prepared.proof, report: jsonSafe(r),
    policy: r.taxed ? { creatorBaseBps: 200, initialTaxBps: 3000, durationSeconds: 86400, tokenPlatformBps: 100, routerPlatformBps: 100, lpCreatorShareBps: 5000, premiumPlatformShareBps: 10000 } : "zero tax/fees",
    scope: "Source-faithful Arc V3 prototype. Opening buyer is creator and receives its own base-tax return; taxed scenario sells through an independent recipient. LP token fee claims, when enabled, occur AFTER the entire bought balance is sold. No time warp: lock maturity, principal withdrawal after 90 days, and premium decay remain unproven here. No V4/ARGUS parity, audit approval, production-owner or release proof.",
    ownPersistentDeploymentCreated: false, mainnetReleaseApproved: false, auditApproval: false,
  };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  const selected = scenarios(options);
  if (options.offline) {
    const runs = selected.map(s => { const p = prepareScenario(s); return { scenario: s, addresses: p.addresses, proof: p.proof, overrideAddresses: Object.keys(p.params[2]) }; });
    console.log(JSON.stringify({ mode: "offline preparation only; no RPC calls", runs }, null, 2));
    return;
  }
  const rpc = createArcReadOnlyRpc(process.env.ARC_MAINNET_RPC_URL || "https://rpc.blockdaemon.mainnet.arc.io", {
    attempts: 3, onRetry: retry => console.error(JSON.stringify({ stage: "bounded retry", ...retry })),
  });
  const completedRuns = [];
  try {
    for (const scenario of selected) {
      const result = await runScenario(scenario, rpc);
      completedRuns.push(result);
      console.error(JSON.stringify({ stage: "completed discarded scenario", block: result.block, scenario: result.scenario }));
    }
    console.log(JSON.stringify(options.matrix ? { success: true, matrix: "taxed BURN/LOCK x token ordering 0/1", mainnetReleaseApproved: false, completedRuns } : completedRuns[0], null, 2));
  } catch (error) {
    console.log(JSON.stringify({ success: false, error: error.message, completedRuns, mainnetReleaseApproved: false }, null, 2));
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
