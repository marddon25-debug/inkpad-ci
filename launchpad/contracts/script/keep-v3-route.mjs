#!/usr/bin/env node
/**
 * THE KEEPER FOR `V3DividendRouter`'s ROUTE CACHE.
 *
 *   node script/keep-v3-route.mjs                       # report only, signs nothing
 *   ROUTER=0x… RPC_URL=… node script/keep-v3-route.mjs  # against a real deployment
 *   KEEPER_PRIVATE_KEY=0x… node script/keep-v3-route.mjs --send
 *
 * ── WHY ONE IS NEEDED, WHICH IS A QUESTION THAT WAS OPEN ──────────────────────────────
 * `refreshRoute` is permissionless and `swap` self-heals, so the cache is not WEDGED without
 * a keeper. The argument for one is that both of the other paths are worse:
 *
 *   * THE SELF-HEAL IS EXPENSIVE AND IT IS A STRANGER WHO PAYS. `scanFloor()` on BNB Chain is
 *     14,400,000 gas, sized off real scans that cost 4.0M to 11.5M. A heal therefore happens
 *     only inside a transaction carrying ~15M gas, which no ordinary buyer sends - but
 *     `eth_estimateGas` runs with the whole block budget, so the FIRST buyer after a route
 *     goes stale both estimates and executes as a healing one and eats the scan. Once per
 *     `maxRouteAge` per pair, charged to whoever happened to arrive first.
 *
 *   * WITHOUT A HEAL, A DRIFTED ROUTE DEGRADES THE ROUND. The conversion's bound is anchored
 *     at the price the scan chose (see the contract note), so a pair whose market has moved
 *     further than `slippageBps` since the last refresh fails the bound and the vault pays
 *     that round in QUOTE instead of in the creator's chosen asset. Nothing is lost and
 *     nobody is robbed - but the feature quietly stops being the feature.
 *
 * A keeper turns both of those into one cheap scheduled transaction. `routeIsFresh` answers on
 * all three staleness clauses - age, size and drift - so this is a poll and a conditional
 * send, and nothing here decides anything the contract does not already publish.
 *
 * ── WHAT IT WILL NOT DO ───────────────────────────────────────────────────────────────
 * It does not broadcast unless `--send` is passed AND `KEEPER_PRIVATE_KEY` is set, and it
 * refuses a key it was not explicitly asked to use. Default is a report: which pairs are
 * stale, what a refresh would cost, and nothing signed.
 */

import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, "../../web");

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const ROUTER = process.env.ROUTER ?? "";
const SEND = process.argv.includes("--send");

/** The pairs to keep warm, and the SIZE each is ranked at.
 *  Size matters: `_isFresh` also rejects a route chosen more than 64x away from the
 *  conversion using it, so this has to be the size the vault actually converts - the holders'
 *  slice of one buy, not a round number. Override with PAIRS=in,out,sizeWei;in,out,sizeWei */
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const DEFAULT_PAIRS = [
  { in: WBNB, out: "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436", size: 50000000000000000n, label: "WBNB->NVDAB" },
  { in: WBNB, out: "0x5b1910eAaD6450E50f816082Aa078C41F10C292f", size: 50000000000000000n, label: "WBNB->TSLAB" },
];
const PAIRS = process.env.PAIRS
  ? process.env.PAIRS.split(";").map((s) => {
      const [i, o, sz] = s.split(",");
      return { in: i.trim(), out: o.trim(), size: BigInt(sz.trim()), label: `${i.slice(0, 8)}->${o.slice(0, 8)}` };
    })
  : DEFAULT_PAIRS;

const { createPublicClient, createWalletClient, http, parseAbi } = await import(
  `file://${join(WEB, "node_modules/viem/_esm/index.js")}`
);
const { privateKeyToAccount } = await import(`file://${join(WEB, "node_modules/viem/_esm/accounts/index.js")}`);

const abi = parseAbi([
  "function routeIsFresh(address,address,uint256) view returns (bool)",
  "function refreshRoute(address,address,uint256) returns (uint256)",
  "function scanFloor() view returns (uint256)",
  "function maxRouteAge() view returns (uint32)",
]);

if (!/^0x[0-9a-fA-F]{40}$/.test(ROUTER)) {
  console.error("set ROUTER=0x… to the deployed V3DividendRouter");
  process.exit(2);
}

const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
const floor = await pub.readContract({ address: ROUTER, abi, functionName: "scanFloor" });
const age = await pub.readContract({ address: ROUTER, abi, functionName: "maxRouteAge" });
console.log(`chain ${chainId}  router ${ROUTER}`);
console.log(`scanFloor ${floor}  maxRouteAge ${age}s\n`);

const stale = [];
for (const p of PAIRS) {
  const fresh = await pub.readContract({
    address: ROUTER,
    abi,
    functionName: "routeIsFresh",
    args: [p.in, p.out, p.size],
  });
  console.log(`  ${p.label.padEnd(22)} size ${p.size}  ${fresh ? "fresh" : "STALE - wants a refresh"}`);
  if (!fresh) stale.push(p);
}

if (!stale.length) {
  console.log("\nnothing to do.");
  process.exit(0);
}

if (!SEND) {
  console.log(`\n${stale.length} pair(s) stale. Re-run with --send and KEEPER_PRIVATE_KEY to refresh them.`);
  process.exit(0);
}

const key = process.env.KEEPER_PRIVATE_KEY?.trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key ?? "")) {
  console.error("--send needs KEEPER_PRIVATE_KEY=0x… (64 hex). Refusing to guess a signer.");
  process.exit(2);
}
const account = privateKeyToAccount(key);
const wallet = createWalletClient({ account, transport: http(RPC) });
console.log(`\nsigning as ${account.address}`);

for (const p of stale) {
  // The gas cap is the contract's own published floor plus room for the storage write. A
  // refresh that cannot finish REVERTS rather than installing a partial ranking, so an
  // under-funded send costs the keeper gas and changes nothing.
  const hash = await wallet.writeContract({
    address: ROUTER,
    abi,
    functionName: "refreshRoute",
    args: [p.in, p.out, p.size],
    chain: null,
    gas: floor + 1_000_000n,
  });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 600_000, pollingInterval: 1_000 });
  console.log(`  ${p.label.padEnd(22)} ${r.status}  gas ${r.gasUsed}  ${hash}`);
}
