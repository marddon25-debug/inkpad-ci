#!/usr/bin/env node
// Route B, Starknet side: the exact calls the OWNER signs to create SnRhIsm, ZeroFeeHook and every v1 S- token.
// Prints, writes nothing on-chain, holds no key. Only classes already declared on Starknet mainnet.
//
//   node script/stockroute/sn-deploy-plan.mjs --deployer <OWNER_STARKNET_ACCOUNT> --route <RhStockRoute on Robinhood> \
//        [--salt <hex>] [--out script/stockroute/out/sn-plan.json] [--offline]
//
// WHAT THE ADDRESSES DEPEND ON (audit 2026-12-11, Starknet L5). SnRhIsm, ZeroFeeHook and every S- address are a
// function of --deployer and --salt ONLY (plus the pinned classes, validators and names). They do NOT depend on
// --route: the Robinhood router is enrolled after construction, once, for ever. So a second plan with the same
// deployer and salt but another --route prints the SAME S- addresses, and if those are already deployed they stay
// wired to the OLD route's routers. This script therefore refuses to print a plan when
//   - an earlier plan file in the output folder used the same deployer and salt for a different route, or
//   - an S- address it would create already exists on Starknet enrolled to a router that is not this route's.
// After a redeploy of RhStockRoute pass a NEW --salt. The on-chain read needs SN_RPC (default publicnode); --offline
// skips it and says so in the plan (`collisionCheck`), and the go-live sheet does not accept an offline plan.
//
// Each item is ONE multicall (all-or-nothing): UDC deploy_contract (unique: the deployer account is mixed into the salt,
// so nobody else can take the address) + setup + renounce_ownership. The S- addresses are known before any deploy, so
// the Robinhood routes (deployRoute(token, snToken, ...)) and the Starknet copies can be wired in either order.
// For each item the plan prints an sncast multicall TOML (`sncast --account <OWNER> multicall run --path <file>`)
// and the raw calls (for starkli or any wallet that takes a call list).
// The plan itself (constants, calldata, TOML text) is built by web/lib/stockDeploy/snPlan.mjs, shared with the owner's
// web deploy console (/owner/stocks-deploy) so both sign byte-identical calls. This file keeps the file and chain checks.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { buildSnPlan, collisionCheck, felt, RH, snTomlName, snTomlFile, DEFAULT_SALT } from "../../../web/lib/stockDeploy/snPlan.mjs";
const require = createRequire(new URL("../../../web/package.json", import.meta.url));
const { hash } = require("starknet");
const { getAddress } = require("viem");

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1] === undefined || arr[i + 1].startsWith("--") ? true : arr[i + 1]]] : a), []));
if (typeof args.deployer !== "string" || typeof args.route !== "string" || args.salt === true || args.out === true) {
  console.error("usage: --deployer <OWNER Starknet account> --route <RhStockRoute address on Robinhood> [--salt <hex>] [--out <file>] [--offline]");
  process.exit(1);
}
const refuse = (m) => { console.error(`REFUSED: ${m}\nNothing was written.`); process.exit(1); };
const CONTRACTS = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const deployerFelt = felt(args.deployer);
const baseSalt = BigInt(args.salt ?? DEFAULT_SALT); // "StROuteB"
// the Robinhood collateral router each S- token enrolls (RhStockRoute.routerAddress), from the pinned hex
const code = readFileSync(`${CONTRACTS}/crosschain/hyperlane/HypERC20Collateral.hex`, "utf8").trim();
const { snRhIsm, zeroFeeHook, ...plan } = buildSnPlan({ deployer: args.deployer, route: args.route, salt: baseSalt, collateralCode: code });

// ── L5: never print a plan whose addresses belong to another route ──
const outDir = args.out ? args.out.replace(/\/[^/]+$/, "") : `${CONTRACTS}/script/stockroute/out`;
const planPath = args.out ?? `${outDir}/sn-plan.json`;
if (existsSync(outDir)) {
  for (const f of readdirSync(outDir).filter((x) => x.endsWith(".json"))) {
    let old;
    try { old = JSON.parse(readFileSync(`${outDir}/${f}`, "utf8")); } catch { continue; }
    if (!old || typeof old.deployer !== "string" || typeof old.route !== "string" || !Array.isArray(old.items)) continue; // not a plan
    const oldSalt = BigInt(old.salt ?? DEFAULT_SALT); // plans written before 2026-12-11 carry no salt: they used the default
    if (BigInt(old.deployer) === BigInt(deployerFelt) && oldSalt === baseSalt && getAddress(old.route) !== plan.route) {
      refuse(`${outDir}/${f} already used deployer ${deployerFelt} with salt ${felt(baseSalt)} for route ${old.route}.\n` +
        `The S- addresses do not depend on the route: this plan would print the same ones, wired (for ever) to the other route's routers.\n` +
        `Pass a new --salt (for example --salt ${felt(baseSalt + 0x100n)}), or delete that file only if NONE of its 19 multicalls was ever sent.`);
    }
  }
}
const SN_RPC = process.env.SN_RPC || "https://starknet-rpc.publicnode.com";
const snRpc = async (method, params) => {
  const r = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
/** Class hash at `a`, 0n if nothing is deployed there. Any other RPC error throws (an unread address is not "free"). */
const classAt = async (a) => {
  const j = await snRpc("starknet_getClassHashAt", { block_id: "latest", contract_address: a });
  if (j.error) { if (j.error.code === 20 || /not found/i.test(JSON.stringify(j.error))) return 0n; throw new Error(JSON.stringify(j.error).slice(0, 160)); }
  return BigInt(j.result);
};
if (args.offline) {
  plan.collisionCheck = "SKIPPED (--offline): the addresses were NOT read on Starknet";
} else {
  let r;
  try {
    r = await collisionCheck(plan, {
      classAt,
      enrolled: async (a) => {
        const j = await snRpc("starknet_call", { request: { contract_address: a, entry_point_selector: hash.getSelectorFromName("routers"), calldata: [felt(RH.domain)] }, block_id: "latest" });
        return j.result ? BigInt(j.result[0]) + (BigInt(j.result[1]) << 128n) : -1n;
      },
    });
  } catch (e) {
    refuse(`could not read Starknet (${String(e.message).slice(0, 160)}). Set SN_RPC, or pass --offline to print an unchecked plan.`);
  }
  if (r.refuse) refuse(r.refuse);
  for (const it of plan.items) if (it.ticker && r.deployed.has(it.address)) it.deployed = true;
  const taken = r.taken;
  plan.collisionCheck = `read on Starknet ${new Date().toISOString()}: ${taken.length ? taken.length + " address(es) already deployed, all for this route" : "all 19 addresses are free"}`;
  for (const t of taken) console.log(`note: ${t}`);
}

mkdirSync(outDir, { recursive: true });
plan.items.forEach((it, k) => {
  const f = `${outDir}/${snTomlName(it, k)}`;
  writeFileSync(f, snTomlFile(it, f));
  it.toml = f;
});
writeFileSync(planPath, JSON.stringify({ ...plan, snRhIsm, zeroFeeHook }, null, 2));

console.log(`deployer ${deployerFelt}\nsalt     ${felt(baseSalt)}\nroute    ${plan.route}`);
console.log("The addresses below depend on the deployer and the salt ONLY, not on the route. Each S- token enrolls this");
console.log("route's router once and for ever: after a redeploy of RhStockRoute, plan again with a NEW --salt.");
console.log(`collision check: ${plan.collisionCheck}\n`);
console.log(`SnRhIsm      ${snRhIsm}\nZeroFeeHook  ${zeroFeeHook}`);
for (const it of plan.items.slice(2)) console.log(`S-${it.ticker.padEnd(6)} ${it.address}  router ${it.router}`);
console.log(`\n${plan.items.length} multicalls (one transaction each). Files: ${outDir}/sn-*.toml, plan ${planPath}`);
console.log("Owner signs each with:  sncast --account <OWNER> multicall run --path <file>   (Starknet Foundry; or the raw calls via any Starknet wallet)");
console.log("Then on Robinhood, per ticker:  deployRoute(token, <S- address above>, collateralCode, hook, capacity, 3600)");
if (args.offline) console.log("\nWARNING: --offline. This plan was NOT checked against Starknet. Run it again without --offline before anyone signs.");
