#!/usr/bin/env node
// Writes lib/generated/mirrorV2Artifacts.json for the /owner Uni-stock v2 deploy (lib/mirrorsV2Deploy.ts): ABI + creation
// bytecode of hub v6 (MirrorHubEvmV2) and its token deployer, and MirrorTokenV2's ABI, from contracts/out (default profile:
// the bytecode that gets deployed and verified). The lane contracts (vault, relay, routers, courier) are unchanged and come
// from lib/generated/mirrorArtifacts.json, the same bytecode as the live v5 lane. Touches nothing else.
//   (cd ../contracts && forge build --skip test) && node scripts/mirrors-v2-artifacts.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.resolve(web, "../contracts/out");
const pick = (name, code = true, file = name) => {
  const a = JSON.parse(readFileSync(path.join(out, `${file}.sol`, `${name}.json`), "utf8"));
  return code ? { abi: a.abi, bytecode: a.bytecode.object } : { abi: a.abi };
};
const arts = { MirrorHubEvmV2: pick("MirrorHubEvmV2"), MirrorTokenV2Deployer: pick("MirrorTokenV2Deployer", true, "MirrorTokenV2"), MirrorTokenV2: pick("MirrorTokenV2", false) };
for (const [k, v] of Object.entries(arts)) if (v.bytecode !== undefined && !(v.bytecode?.length > 2)) throw new Error(`${k}: no bytecode in contracts/out`);
writeFileSync(path.join(web, "lib/generated/mirrorV2Artifacts.json"), JSON.stringify(arts) + "\n");
console.log(Object.entries(arts).map(([k, v]) => `${k} ${v.bytecode ? (v.bytecode.length - 2) / 2 + " B initcode" : "abi"}`).join(" · "));
