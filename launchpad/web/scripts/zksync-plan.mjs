#!/usr/bin/env node
import { register } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ZKSYNC, nonzeroAddress } = await import("../lib/zksync/profile.ts");
const { zkSyncDeploymentPlan } = await import("../lib/zksync/deploymentPlan.ts");
const { verifyZkSync } = await import("../lib/zksync/verify.ts");

async function main() {
  const [inputFile, outputFile, ...extra] = process.argv.slice(2);
  if (!inputFile || !outputFile || extra.length) throw new Error("Expected input and output filenames");
  const input = JSON.parse(await readFile(inputFile, "utf8"));
  const sender = nonzeroAddress(input.sender, "sender");
  const client = createPublicClient({ transport: http(process.env.SERVER_RPC_ZKSYNC_MAINNET || ZKSYNC.rpcUrl, { timeout: 10000, retryCount: 0 }) });
  const report = await verifyZkSync(client, null);
  if (!report.networkReady) throw new Error("Network prerequisites failed");
  // A smart account does not use an EOA's CREATE address sequence.
  const code = await client.getCode({ address: sender });
  if (code && code !== "0x") throw new Error("Deployment planner requires an EOA");
  const [nonce, latest] = await Promise.all([
    client.getTransactionCount({ address: sender, blockTag: "pending" }),
    client.getTransactionCount({ address: sender, blockTag: "latest" }),
  ]);
  if (nonce !== latest) throw new Error("Pending deployer transactions must settle first");
  const artifacts = {};
  for (const name of ["VaultFactory", "Launchpad", "LaunchRouter", "PresaleVault"]) {
    const raw = JSON.parse(await readFile(new URL(`../../contracts/out-zksync/${name}.sol/${name}.json`, import.meta.url), "utf8"));
    artifacts[name] = { abi: raw.abi, bytecode: raw.bytecode.object, runtime: raw.deployedBytecode.object };
  }
  const plan = zkSyncDeploymentPlan({ ...input, sender, nonce }, artifacts);
  // This probes the interpreter without publishing anything. It is NOT a lifecycle test.
  const gas = await client.estimateGas({ account: sender, data: plan.transactions[0].data });
  await writeFile(outputFile, JSON.stringify({ ...plan, observedBlock: report.blockNumber, firstDeploymentGas: gas.toString() }, null, 2) + "\n", { flag: "wx" });
  console.log("Unsigned deployment plan written. No transaction was signed or sent.");
}
try { await main(); } catch {
  console.error("Plan generation failed. Check input, EOA/pending nonce, RPC/interpreter availability, and freshly built out-zksync artifacts. Existing output files are not overwritten.");
  process.exitCode = 1;
}
