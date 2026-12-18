// Deploys the keeper's Starknet accounts (OZ, keys in ~/.config/unipad/oracle-starknet-{pusher,guardian}-<net>.key:
// {key, address, classHash, salt}) once each holds STRK for its own deploy fee. Idempotent: a deployed one is skipped.
//   NET=mainnet node script/starknet-deploy-keeper-accounts.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.join(here, "../../web/package.json"));
const { RpcProvider, Account } = req("starknet");
const net = process.env.NET || "mainnet";
const provider = new RpcProvider({ nodeUrl: process.env.STARKNET_RPC || (net === "mainnet" ? "https://starknet-rpc.publicnode.com" : "https://starknet-sepolia-rpc.publicnode.com") });
for (const n of ["pusher", "guardian"]) {
  const k = JSON.parse(readFileSync(path.join(homedir(), `.config/unipad/oracle-starknet-${n}-${net}.key`), "utf8"));
  if (await provider.getClassHashAt(k.address).then(() => true).catch(() => false)) { console.log(n, k.address, "already deployed"); continue; }
  const a = new Account({ provider, address: k.address, signer: k.key });
  const r = await a.deployAccount({ classHash: k.classHash, constructorCalldata: [k.salt], addressSalt: k.salt });
  await provider.waitForTransaction(r.transaction_hash);
  console.log(n, k.address, "deployed", r.transaction_hash);
}
