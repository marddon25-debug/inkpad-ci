#!/usr/bin/env node
/** Public gRPC reads only. Never loads CLI config, keys, dotenv or a signer. */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { SUI_NETWORKS, check, validateManifest, validateServiceInfo, verifySnapshot } from "./sui-verification-core.mjs";

async function main() {
  const { values } = parseArgs({ options: { network: { type: "string", default: "testnet" }, deployment: { type: "string" } } });
  const network = values.network;
  check(Object.hasOwn(SUI_NETWORKS, network), "network must be mainnet or testnet");
  check(network !== "mainnet" || values.deployment, "mainnet is not deployed: provide --deployment only after a separately approved publish and public manifest verification");
  const manifest = values.deployment ?? new URL("../../contracts/sui/ignite_launch/deployment.json", import.meta.url);
  const deployment = JSON.parse(await readFile(manifest, "utf8"));
  validateManifest(deployment, network);
  const client = new SuiGrpcClient({ network, baseUrl: SUI_NETWORKS[network].rpc });
  const signal = AbortSignal.timeout(20_000);
  const { response: service } = await client.ledgerService.getServiceInfo({}, { abort: signal });
  validateServiceInfo(network, service);
  const [pkgResult, curveResult, currencyResult] = await Promise.all([
    client.ledgerService.getObject({ objectId: deployment.packageId, readMask: { paths: ["object_id", "object_type", "version", "digest", "package"] } }, { abort: signal }),
    client.getObject({ objectId: deployment.curveObject, include: { json: true }, signal }),
    deployment.releaseVersion === 2 ? client.getObject({ objectId: deployment.currencyObject, include: { json: true }, signal }) : null,
  ]);
  const result = verifySnapshot(deployment, network, { service, pkg: pkgResult.response.object, curve: curveResult.object, currency: currencyResult?.object });
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), network, packageId: deployment.packageId, curveObject: deployment.curveObject,
    ...result, notice: "Read-only identity/state checks passed. This is not an audit, launch approval or mainnet deployment." }, null, 2));
}
main().catch((error) => { console.error(`Sui verification failed: ${error.message}`); process.exitCode = 1; });
