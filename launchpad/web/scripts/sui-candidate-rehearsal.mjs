#!/usr/bin/env node
/** Builds only the new candidate and optionally simulates an unsigned publish.
 * No wallet, signer, execute API, dotenv loading, or transaction bytes are saved.
 */
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { SUI_NETWORKS, check, validateServiceInfo } from "./sui-verification-core.mjs";

// A dummy address used exclusively in a simulated transaction, never a deployment authority.
export const SIMULATION_ONLY_SENDER = `0x${"0".repeat(59)}a11ce`;
const CANDIDATE = fileURLToPath(new URL("../../contracts/sui/ignite_launch_v2", import.meta.url));
const KEYLESS_CONFIG = fileURLToPath(new URL("../../contracts/sui/keyless-client.json", import.meta.url));

export function parseBuildOutput(stdout) {
  const start = stdout.indexOf('{"modules":');
  check(start >= 0, "Sui build did not return publish bytecode");
  const built = JSON.parse(stdout.slice(start).trim());
  check(Array.isArray(built.modules) && built.modules.length === 2 && built.modules.every((bytes) =>
    typeof bytes === "string" && bytes.length > 0 && Buffer.from(bytes, "base64").toString("base64") === bytes), "candidate build has invalid modules");
  check(Array.isArray(built.dependencies) && built.dependencies.length === 2 && built.dependencies.every((id, index) => id === `0x${"0".repeat(63)}${index + 1}`), "candidate must depend only on the pinned Sui framework and standard library");
  check(Array.isArray(built.digest) && built.digest.length === 32 && built.digest.every((byte) => Number.isInteger(byte) && byte >= 0 && byte < 256), "candidate build digest is invalid");
  return built;
}
export async function buildCandidate(network) {
  check(Object.hasOwn(SUI_NETWORKS, network), "network must be mainnet or testnet");
  const { stdout } = await promisify(execFile)("sui", ["move", "--client.config", KEYLESS_CONFIG,
    "--build-env", network, "--path", CANDIDATE, "--warnings-are-errors", "build",
    "--dump-bytecode-as-base64", "--no-tree-shaking"], { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
  return parseBuildOutput(stdout);
}
export async function simulateCandidate(client, network, built, now = Date.now()) {
  check(Object.hasOwn(SUI_NETWORKS, network), "network must be mainnet or testnet");
  const signal = AbortSignal.timeout(30_000);
  const { response: service } = await client.ledgerService.getServiceInfo({}, { abort: signal });
  const evidence = validateServiceInfo(network, service, now);
  const tx = new Transaction();
  tx.setSender(SIMULATION_ONLY_SENDER);
  tx.setGasBudget(1_000_000_000); // Mock gas only; does not select or spend any real coin.
  const [upgradeCap] = tx.publish({ modules: built.modules, dependencies: built.dependencies });
  tx.transferObjects([upgradeCap], SIMULATION_ONLY_SENDER);
  const result = await client.simulateTransaction({ transaction: tx, checksEnabled: true,
    doGasSelection: false, include: { effects: true }, signal });
  const simulated = result.Transaction ?? result.FailedTransaction;
  check(result.$kind === "Transaction" && simulated?.status?.success === true
    && simulated.effects?.status?.success === true, `unsigned simulation failed: ${simulated?.status?.error?.message ?? "missing successful effects"}`);
  const gas = simulated.effects.gasUsed;
  check(gas && [gas.computationCost, gas.storageCost, gas.storageRebate].every((v) => typeof v === "string" && /^[0-9]+$/.test(v)), "simulation gas result is incomplete");
  return { ...evidence, simulatedGasMist: {
    computation: gas.computationCost, storage: gas.storageCost, rebate: gas.storageRebate,
    net: (BigInt(gas.computationCost) + BigInt(gas.storageCost) - BigInt(gas.storageRebate)).toString(),
  }, simulationOnlySender: SIMULATION_ONLY_SENDER, mockedGas: true, validationChecksEnabled: true,
  published: false, ownerOrFundingVerified: false, mainnetReleaseApproved: false };
}
async function main() {
  const { values } = parseArgs({ options: { network: { type: "string", default: "mainnet" }, "build-only": { type: "boolean", default: false } } });
  const built = await buildCandidate(values.network);
  const summary = { checkedAt: new Date().toISOString(), network: values.network, candidate: "ignite_launch_v2",
    localBytecodeDigestHex: Buffer.from(built.digest).toString("hex"), modules: built.modules.length, published: false };
  if (values["build-only"]) console.log(JSON.stringify({ ...summary, simulated: false }, null, 2));
  else {
    const client = new SuiGrpcClient({ network: values.network, baseUrl: SUI_NETWORKS[values.network].rpc });
    const result = await simulateCandidate(client, values.network, built);
    console.log(JSON.stringify({ ...summary, ...result,
      notice: "Unsigned, mocked-gas publish rehearsal only. No package was published, no real owner/funding was verified, and no release is approved." }, null, 2));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Sui candidate rehearsal failed: ${error.message}`); process.exitCode = 1; });
}
