#!/usr/bin/env node
import { register } from "node:module";
import { readFile, writeFile, rename, access } from "node:fs/promises";
import { createPublicClient, http } from "viem";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ZKSYNC, parseZkSyncDeployment } = await import("../lib/zksync/profile.ts");
const { verifyZkSync } = await import("../lib/zksync/verify.ts");
const target = new URL("../lib/generated/zksync-mainnet.json", import.meta.url);
const args = process.argv.slice(2);

async function main() {
  if (args.length === 1 && args[0] === "--init") {
    // Initialize only once. Never replace an activated deployment with a placeholder.
    await writeFile(target, JSON.stringify({ deployment: null }, null, 2) + "\n", { flag: "wx" });
    return;
  }
  const activate = args[0] === "--activate";
  if (args.length && !(args.length === 2 && ["--candidate", "--activate"].includes(args[0]))) {
    throw new Error("Usage: zksync:verify [--candidate manifest.json | --activate manifest.json]");
  }
  const manifest = args.length
    ? parseZkSyncDeployment(JSON.parse(await readFile(args[1], "utf8")))
    : JSON.parse(await readFile(target, "utf8")).deployment;
  const rpc = process.env.SERVER_RPC_ZKSYNC_MAINNET || ZKSYNC.rpcUrl;
  const client = createPublicClient({ transport: http(rpc, { timeout: 10000, retryCount: 0, fetchOptions: { cache: "no-store" } }) });
  const report = await verifyZkSync(client, manifest);
  console.log(JSON.stringify(report, null, 2));
  if (activate) {
    if (!report.ready) throw new Error("Activation refused: deployment verification did not pass");
    // A replacement needs its own migration/history plan; this command activates only a first deployment.
    await access(target);
    const old = JSON.parse(await readFile(target, "utf8"));
    if (old.deployment) throw new Error("Deployment is already activated; refusing to replace it");
    const temporary = new URL(`../lib/generated/zksync-mainnet.${process.pid}.tmp`, import.meta.url);
    await writeFile(temporary, JSON.stringify({ deployment: manifest }, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, target);
    console.log("Verified manifest activated locally. Rebuild with zksync-mainnet added to NEXT_PUBLIC_CHAINS.");
  }
  if (manifest ? !report.ready : !report.networkReady) process.exitCode = 1;
}

try { await main(); } catch {
  // No raw provider errors: transports can embed private endpoints in error messages.
  console.error("zkSync verification failed. Check arguments, manifest, RPC access, and failed checks above; no deployment was activated.");
  process.exitCode = 1;
}
