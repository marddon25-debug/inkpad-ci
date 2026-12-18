// Writes the Uni stock staking pool's web files from the Foundry build (run `forge build` in ../contracts first):
//   lib/generated/stakingArtifact.json   ABI + creation bytecode of UniStockStaking (for the /owner deploy)
//   lib/generated/staking-mainnet.json   its CREATE2 address on Arc (pending until deployed; keeps `pending` as it is)
// Mirrors lib/stakingDeploy.ts stakingPlan(); scripts/staking.test.mjs checks the two agree.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stakingAddress } from "./staking-plan.mjs";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = JSON.parse(readFileSync(path.join(web, "../contracts/out/UniStockStaking.sol/UniStockStaking.json"), "utf8"));
const art = { abi: out.abi, bytecode: out.bytecode.object };
writeFileSync(path.join(web, "lib/generated/stakingArtifact.json"), JSON.stringify(art) + "\n");
const appPath = path.join(web, "lib/generated/staking-mainnet.json");
const prev = existsSync(appPath) ? JSON.parse(readFileSync(appPath, "utf8")) : { pending: true };
const app = { pending: prev.pending !== false, ...stakingAddress(art) };
writeFileSync(appPath, JSON.stringify(app, null, 1) + "\n");
console.log(app);
