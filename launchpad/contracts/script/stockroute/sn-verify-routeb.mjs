#!/usr/bin/env node
// Route B, READ-ONLY verification of the Starknet side (and its Robinhood counterpart) after the owner's deploys.
// No key, no transaction. Prints one line per check and ALL GREEN only if every one passes.
//
//   node script/stockroute/sn-verify-routeb.mjs --plan script/stockroute/out/sn-plan.json
//        [SN_RPC=https://starknet-rpc.publicnode.com RH_RPC=https://robinhood.drpc.org]
//
// Checks: SnRhIsm (class, 4 validators in order, threshold 3, owner 0); ZeroFeeHook (class, fee 0, max 0, owner 0);
// every S- token (class, owner 0 so no upgrade/set_hook/set_ism, ISM = SnRhIsm, hook, mailbox, name/symbol/decimals,
// the ONLY enrolled domain is 4663 with the predicted router, destination gas); on Robinhood: routeOf(token) = that
// The checks themselves live in web/lib/stockDeploy/snVerify.mjs (shared with the owner's web deploy console, which
// runs the same ones after each signature); this file supplies the reads and prints.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { snVerify, snVerifyLine, SN_DOMAIN } from "../../../web/lib/stockDeploy/snVerify.mjs";
const require = createRequire(new URL("../../../web/package.json", import.meta.url));
const { hash } = require("starknet");
const { createPublicClient, http, parseAbi, getAddress } = require("viem");

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1]]] : a), []));
const plan = JSON.parse(readFileSync(args.plan, "utf8"));
const SN_RPC = process.env.SN_RPC || "https://starknet-rpc.publicnode.com";
const RH_RPC = process.env.RH_RPC || "https://robinhood.drpc.org";

const rpc = async (method, params) => {
  for (let k = 0; k < 4; k++) {
    const r = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500 * (k + 1))); continue; }
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
    return j.result;
  }
  throw new Error("Starknet RPC throttled");
};
const call = (to, fn, cd = []) => rpc("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => "0x" + BigInt(x).toString(16)) }, block_id: "latest" });
const classAt = (a) => rpc("starknet_getClassHashAt", { block_id: "latest", contract_address: a }).catch(() => "0x0");
const rh = createPublicClient({ transport: http(RH_RPC) });
const ROUTE_ABI = parseAbi(["function routeOf(address) view returns (address)", "function backing(address) view returns (uint256)", "function ISM() view returns (address)"]);
const COLL_ABI = parseAbi(["function routers(uint32) view returns (bytes32)", "function owner() view returns (address)", "function interchainSecurityModule() view returns (address)"]);
const rhReads = {
  routeIsm: () => rh.readContract({ address: plan.route, abi: ROUTE_ABI, functionName: "ISM" }),
  routeOf: (token) => rh.readContract({ address: plan.route, abi: ROUTE_ABI, functionName: "routeOf", args: [getAddress(token)] }),
  backing: (token) => rh.readContract({ address: plan.route, abi: ROUTE_ABI, functionName: "backing", args: [getAddress(token)] }),
  routerSn: (router) => rh.readContract({ address: router, abi: COLL_ABI, functionName: "routers", args: [SN_DOMAIN] }),
  routerOwner: (router) => rh.readContract({ address: router, abi: COLL_ABI, functionName: "owner" }),
  routerIsm: (router) => rh.readContract({ address: router, abi: COLL_ABI, functionName: "interchainSecurityModule" }),
};

const all = await snVerify(plan, { classAt, call, rh: rhReads }, (e) => console.log(snVerifyLine(e)));
console.log(all ? "ALL GREEN" : "NOT GREEN: fix every FAIL above before going live");
process.exit(all ? 0 : 1);
