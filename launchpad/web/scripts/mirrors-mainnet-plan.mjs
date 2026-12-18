#!/usr/bin/env node
// Writes the inputs of the /owner mirrors deploy (lib/mirrorsDeploy.ts):
//   lib/generated/mirrorArtifacts.json   ABI + creation bytecode of the fourteen contracts, from contracts/out
//                                        (MirrorPegKeeper from out-v4: it compiles at cancun)
//   lib/generated/mirrors-mainnet.json   the predicted deployment (CREATE2 + hub nonces), `pending: true`
//                                        until the deploy is confirmed on chain (--live flips it)
//   node scripts/mirrors-mainnet-plan.mjs [--live]
import { register } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contracts = path.resolve(web, "../contracts");
const pick = (dir, name) => {
  const a = JSON.parse(readFileSync(path.join(contracts, dir, `${name}.sol`, `${name}.json`), "utf8"));
  return { abi: a.abi, bytecode: a.bytecode.object };
};
// MirrorExpress is the v2 the live Express was deployed from (its CREATE2 address depends on it):
// kept as it is in the file. contracts/out/MirrorExpress is now v3, written as MirrorExpressV3.
const prev = JSON.parse(readFileSync(path.join(web, "lib/generated/mirrorArtifacts.json"), "utf8"));
const arts = {
  MirrorHubEvm: pick("out", "MirrorHubEvm"), MirrorRelay: pick("out", "MirrorRelay"), MirrorVaultEvm: pick("out", "MirrorVaultEvm"),
  MirrorOracle: pick("out", "MirrorOracle"), MirrorDesk: pick("out", "MirrorDesk"), MirrorPegKeeper: pick("out-v4", "MirrorPegKeeper"),
  MirrorExpress: prev.MirrorExpress, MirrorExpressV3: pick("out", "MirrorExpress"),
  MirrorBuyRouter: pick("out", "MirrorBuyRouter"), MirrorCourier: pick("out", "MirrorCourier"), MirrorSellRouter: pick("out", "MirrorSellRouter"), MirrorQuorum: pick("out", "MirrorQuorum"),
  MirrorQueueRouter: pick("out", "MirrorQueueRouter"), MirrorBatchCourier: pick("out", "MirrorBatchCourier"), // v6
};
writeFileSync(path.join(web, "lib/generated/mirrorArtifacts.json"), JSON.stringify(arts) + "\n");

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { mirrorsPlan, mirrorsAppFile } = await import("../lib/mirrorsDeploy.ts");
const plan = mirrorsPlan();
const app = mirrorsAppFile(plan, !process.argv.includes("--live"));
writeFileSync(path.join(web, "lib/generated/mirrors-mainnet.json"), JSON.stringify(app, null, 1) + "\n");
const by = (s) => plan.assets.filter((a) => a.source === s).map((a) => a.symbol);
console.log(`hubs rh ${plan.hub.robinhood.address} bsc ${plan.hub.bsc.address} · desk ${plan.desk.address} · oracle ${plan.oracle.address} · keeper ${plan.keeper.address}`);
console.log(`relays ${plan.relay.robinhood.address} ${plan.relay.bsc.address} · vaults rh ${plan.vault.robinhood.address} bsc ${plan.vault.bsc.address}`);
console.log(`${plan.assets.length} mirrors: robinhood ${by("robinhood").length}, bsc ${by("bsc").join(" ")} · pending ${app.pending}`);
