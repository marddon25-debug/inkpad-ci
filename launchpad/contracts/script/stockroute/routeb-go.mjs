#!/usr/bin/env node
// Route B go-live helpers (docs/STOCK_ROUTE_B_GO.md). READ-ONLY: no key, no transaction. Two jobs the deploy kit left
// to hand work:
//
//   routes      print the owner's `addRoute` command for each ticker with its capacity already computed
//               (raw token units per hour = --usd at the live Kyber price, rounded DOWN, never above 100 shares):
//     node script/stockroute/routeb-go.mjs routes --plan script/stockroute/out/sn-plan.json --usd 1000 --only USDG,SPY
//
//   web-config  build web/lib/starknet/stockRouteB.json from what is ON CHAIN (never from what was meant to be sent):
//               the route's implementations and guard, and only the tickers whose Robinhood route AND Starknet S-
//               token both exist. Prints the JSON; --write saves it. The result is checked with the site's own
//               parser (parseRouteBConfig) before it is printed or saved.
//     node --experimental-strip-types script/stockroute/routeb-go.mjs web-config --plan script/stockroute/out/sn-plan.json [--write]
//
//               Audit round 3 R3-2: --relay <RhKeeperRelay> --operator <keeper key address> [--relay-block <n>] also
//               writes keeperRelay / keeperRelayOperator, after checking on chain that the relay is THIS route's, is a
//               keeper of it, has exactly that one operator (its whole OperatorSet log history), and that the operator
//               is not the owner, guardian or pauser. Without --relay both are null (the keeper sells in separate sends).
//               Pass --relay-block <the relay's deploy block> (from the relay step's broadcast receipt): without it the
//               log read starts at block 0, which public RPCs and forks refuse. Without --write nothing is saved.
//
//   estimate-route  audit round 3 R3-10: eth_estimateGas of the RhStockRoute creation on the live node with the
//               final constructor arguments (same env as the deploy step: OWNER GUARDIAN PAUSER FEE_RECIPIENT
//               [MAX_LS_DEPOSIT EXIT_GRACE RESCUE_DELAY_EVM ROUTEB_FEE_BPS]; DEPLOYER = the sending address) from the
//               built artifact (contracts/out). Exit 1 if the node refuses. forge's local simulation does NOT enforce
//               the EIP-3860 initcode limit (the creation is ~59 KB, over the standard 49,152): only the node can say.
//               The deploy step itself runs the same check right before its broadcast; this is the dry run of it.
//     node script/stockroute/routeb-go.mjs estimate-route
//
//   check       rehearsal 2026-12-11 open issue 2, read-only: the keeper relay alone. NOT GREEN (exit 1) unless the relay
//               is THIS route's and a keeper of it, its only operator (whole OperatorSet history) is --operator and is
//               not the owner, guardian or pauser, AND the relay's owner is its own key: not the keeper (operator), not
//               the route owner, guardian or pauser, not any keeper of the route, with no pending owner. web-config
//               --relay runs the same checks.
//     node script/stockroute/routeb-go.mjs check --route $ROUTE --relay $RELAY --operator $KEEPER --relay-block $RELAY_BLOCK
//
//   Env: RH_RPC (default https://rpc.mainnet.chain.robinhood.com), SN_RPC (default https://starknet-rpc.publicnode.com).
//   `web-config --selftest` runs the builder on made-up reads (no network) and checks it with the same parser.
import { createRequire, register } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const require = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createPublicClient, http, parseAbi, getAddress, keccak256, toHex, parseAbiItem } = require("viem");
// checkRelay, buildConfig, the route's constructor config and the `routes` arithmetic live in the module the owner's web
// deploy console shares (web/lib/stockDeploy/rhRoute.mjs), so the CLI and the page build and check the same things.
import { checkRelay, buildConfig, routeConfig, routeInitcode, capacityFromAmountOut, kyberQuoteUrl, capacityLabel, routeCommand } from "../../../web/lib/stockDeploy/rhRoute.mjs";
export { checkRelay, buildConfig };

const [cmd, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(rest.reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1]?.startsWith("--") || arr[i + 1] === undefined ? true : arr[i + 1]]] : a), []));
const WEB_JSON = new URL("../../../web/lib/starknet/stockRouteB.json", import.meta.url);
const RH_RPC = process.env.RH_RPC || "https://rpc.mainnet.chain.robinhood.com";
const SN_RPC = process.env.SN_RPC || "https://starknet-rpc.publicnode.com";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const SYNTHETIC = 0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7dn;
const die = (m) => { console.error(m); process.exit(1); };
const plan = () => (args.plan && args.plan !== true ? JSON.parse(readFileSync(args.plan, "utf8")) : die("--plan <sn-plan.json> is required"));
const tokens = (p) => p.items.filter((it) => it.ticker);

/** Raw units per hour worth `usd` at Kyber's live price (USDG -> token for $100), rounded down to 0.0001 share. */
async function capacity(token, usd) {
  if (token.toLowerCase() === USDG.toLowerCase()) return capacityFromAmountOut("USDG", null, usd);
  const u = kyberQuoteUrl(token);
  let out;
  for (let k = 0; k < 5 && !out; k++) { // Kyber answers 429 "Forbidden" under bursts: wait and read again
    if (k) await new Promise((r) => setTimeout(r, 4_000 * k));
    const j = await fetch(u, { headers: { "x-client-id": "starkpad" }, signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
    out = j?.data?.routeSummary?.amountOut;
  }
  if (!out || !/^\d+$/.test(out)) throw new Error("no Kyber price after 5 reads");
  return capacityFromAmountOut("STOCK", out, usd);
}

async function routes() {
  const p = plan();
  const usd = Number(args.usd ?? 100);
  if (!Number.isInteger(usd) || usd <= 0 || usd > 10_000) die("--usd must be a whole number from 1 to 10000 (D6: at most $10k per route per hour)");
  const only = typeof args.only === "string" ? new Set(args.only.toUpperCase().split(",")) : null;
  console.log(`# route ${p.route}, $${usd} per hour per route, prices read ${new Date().toISOString()}`);
  for (const it of tokens(p)) {
    if (only && !only.has(it.ticker)) continue;
    try {
      const cap = await capacity(it.token, usd);
      console.log(`\n${capacityLabel(it.ticker, cap, usd)}`);
      console.log(routeCommand(p.route, it, cap));
    } catch (e) {
      console.log(`\n# ${it.ticker}: SKIPPED (${e.message}); run this command again for it`);
    }
    await new Promise((r) => setTimeout(r, 400)); // Kyber answers 429 under bursts
  }
}

async function webConfig() {
  const old = JSON.parse(readFileSync(WEB_JSON, "utf8"));
  let p, reads;
  if (args.selftest) {
    const A = (n) => getAddress(`0x${String(n).repeat(40)}`);
    p = { route: A(1), zeroFeeHook: "0x77", items: [{ what: "ism" }, { what: "hook" },
      { ticker: "USDG", what: "S-Global Dollar / S-USDG (6 dp)", token: USDG, router: A(2), address: "0x21" },
      { ticker: "SPY", what: "S-SPDR S&P 500 ETF Trust / S-SPY (18 dp)", token: A(3), router: A(4), address: "0x22" },
      { ticker: "TSLA", what: "S-Tesla / S-TSLA (18 dp)", token: A(5), router: A(6), address: "0x23" }] };
    const routesLive = { [USDG.toLowerCase()]: A(2), [A(3).toLowerCase()]: A(4) }; // TSLA: no route yet
    reads = { buyImpl: async () => A(7), sellImpl: async () => A(8), homeImpl: async () => A(9), ism: async () => A("a"), feeBps: async () => 50,
      routeOf: async (t) => routesLive[t.toLowerCase()] ?? `0x${"0".repeat(40)}`, sExists: async () => true,
      snRouter: async (a) => p.items.find((it) => it.address === a)?.router ?? "0x0",
      relay: () => checkRelay(p.route, A("e"), A("f"), { code: async () => true, relayRoute: async () => p.route, isKeeper: async () => true, isOperator: async () => true,
        operatorLog: async () => [{ op: A("f"), on: true }, { op: A("d"), on: true }, { op: A("d"), on: false }], owner: async () => A("b"), guardian: async () => A("c"), pauser: async () => A("8"),
        relayOwner: async () => A("9"), relayPendingOwner: async () => `0x${"0".repeat(40)}`, keepers: async () => [A("e")] }) };
  } else {
    p = plan();
    const rh = createPublicClient({ transport: http(RH_RPC) });
    const abi = parseAbi(["function BUY_IMPL() view returns (address)", "function SELL_IMPL() view returns (address)", "function HOME_IMPL() view returns (address)", "function ISM() view returns (address)", "function routeOf(address) view returns (address)", "function feeBps() view returns (uint16)"]);
    const read = (functionName, a = []) => rh.readContract({ address: getAddress(p.route), abi, functionName, args: a });
    const classAt = async (a) => {
      const j = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_getClassHashAt", params: { block_id: "latest", contract_address: a } }) }).then((x) => x.json());
      if (j.error && !/not found/i.test(JSON.stringify(j.error))) throw new Error(`Starknet RPC: ${JSON.stringify(j.error).slice(0, 160)}`);
      return j.result ? BigInt(j.result) : 0n;
    };
    // Starknet selector = sn_keccak(name): keccak256 masked to 250 bits; u256 answers are [low, high]
    const snCall = async (to, fn, cd) => {
      const sel = "0x" + (BigInt(keccak256(toHex(fn))) & ((1n << 250n) - 1n)).toString(16);
      const j = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_call", params: { request: { contract_address: to, entry_point_selector: sel, calldata: cd }, block_id: "latest" } }) }).then((x) => x.json());
      if (j.error || !Array.isArray(j.result)) throw new Error(`Starknet RPC ${fn}: ${JSON.stringify(j.error ?? j).slice(0, 160)}`);
      return j.result;
    };
    reads = { buyImpl: () => read("BUY_IMPL"), sellImpl: () => read("SELL_IMPL"), homeImpl: () => read("HOME_IMPL"), ism: () => read("ISM"), feeBps: () => read("feeBps"),
      routeOf: (t) => read("routeOf", [getAddress(t)]),
      sExists: async (a) => { const c = await classAt(a); return a === p.zeroFeeHook ? c !== 0n : c === SYNTHETIC; },
      snRouter: async (a) => { const x = await snCall(a, "routers", ["0x" + (4663).toString(16)]); return BigInt(x[0]) + (BigInt(x[1]) << 128n); } };
    if (args.relay || args.operator) {
      const relay = typeof args.relay === "string" ? getAddress(args.relay) : null;
      reads.relay = () => checkRelay(p.route, relay, typeof args.operator === "string" ? args.operator : null, liveRelayReads(rh, p.route, relay));
    }
  }
  const { config, skipped } = await buildConfig(p, reads, old);
  let verdict = "NOT CHECKED with the site's parser (run with: node --experimental-strip-types ...)";
  try {
    register(new URL("../../../web/scripts/ts-esm-hook.mjs", import.meta.url));
    const { parseRouteBConfig } = await import("../../../web/lib/starknet/stockRouteB.ts");
    const r = parseRouteBConfig(config);
    verdict = "config" in r ? `parser: OK, ${Object.keys(r.config.stocks).length} stock(s)` : `parser: MISSING ${r.missing.join(", ")}`;
    if (!("config" in r) && args.write) die(`${verdict}\nNot written.`);
  } catch (e) { if (args.write) die(`Couldn't load the site's parser (${String(e.message).slice(0, 120)}). Not written.`); }
  const text = JSON.stringify(config, null, 2) + "\n";
  console.log(text);
  console.error(`${verdict}${skipped.length ? `; not on chain yet, left out: ${skipped.join(", ")}` : ""}`);
  if (args.write && !args.selftest) { writeFileSync(WEB_JSON, text); console.error(`written: ${WEB_JSON.pathname}`); }
}

/** The live reads checkRelay takes (Robinhood RPC): the relay, the route, the guard's pauser, OperatorSet logs. */
function liveRelayReads(rh, route, relay) {
  const rabi = parseAbi(["function ROUTE() view returns (address)", "function operator(address) view returns (bool)", "function keeper(address) view returns (bool)", "function owner() view returns (address)", "function guardian() view returns (address)", "function ISM() view returns (address)", "function pauser() view returns (address)", "function pendingOwner() view returns (address)", "function keepers() view returns (address[])"]);
  const rd = (address, functionName, a = []) => rh.readContract({ address, abi: rabi, functionName, args: a });
  const R = getAddress(route);
  return {
    code: async (a) => ((await rh.getCode({ address: a })) ?? "0x").length > 2,
    relayRoute: () => rd(relay, "ROUTE"), isKeeper: (a) => rd(R, "keeper", [a]), isOperator: (a) => rd(relay, "operator", [getAddress(a)]),
    operatorLog: async () => {
      const logs = await rh.getLogs({ address: relay, event: parseAbiItem("event OperatorSet(address indexed operator, bool on)"), fromBlock: args["relay-block"] ? BigInt(args["relay-block"]) : "earliest", toBlock: "latest" })
        .catch((e) => die(`couldn't read the relay's OperatorSet logs (${String(e.message).slice(0, 120)}): pass --relay-block <the relay's deploy block>`));
      return logs.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : Number(a.blockNumber - b.blockNumber))).map((l) => ({ op: l.args.operator, on: l.args.on }));
    },
    owner: () => rd(R, "owner"), guardian: () => rd(R, "guardian"),
    pauser: async () => rd(await rd(R, "ISM"), "pauser"),
    relayOwner: () => rd(relay, "owner"), relayPendingOwner: () => rd(relay, "pendingOwner"), keepers: () => rd(R, "keepers"),
  };
}

/** `check`: the relay checks alone, read-only (rehearsal open issue 2). Exit 1 = NOT GREEN. */
async function check() {
  const route = typeof args.route === "string" ? args.route : args.plan ? plan().route : die("--route <RhStockRoute> (or --plan) is required");
  if (typeof args.relay !== "string" || typeof args.operator !== "string") die("--relay <RhKeeperRelay> and --operator <keeper address> are required");
  const rh = createPublicClient({ transport: http(RH_RPC) });
  try {
    const r = await checkRelay(route, getAddress(args.relay), args.operator, liveRelayReads(rh, route, getAddress(args.relay)));
    console.log(`relay ${r.keeperRelay}: this route's keeper; only operator ${r.keeperRelayOperator}; owner its own cold key (not the keeper, the route owner, guardian, pauser or a keeper); no pending owner\nALL GREEN`);
  } catch (e) { die(`FAIL: ${e.message}\nNOT GREEN`); }
}

/** Audit round 3 R3-10: the route creation's eth_estimateGas on the live node, final arguments, from the artifact. */
async function estimateRoute() {
  const art = JSON.parse(readFileSync(new URL("../../out/RhStockRoute.sol/RhStockRoute.json", import.meta.url), "utf8"));
  const need = (k) => { const v = process.env[k]; if (!v) die(`${k} is required (same value as the deploy step)`); return getAddress(v); };
  const feeRecipient = need("FEE_RECIPIENT"); // asked first, as before the move
  const c = routeConfig({ feeRecipient, owner: need("OWNER"), guardian: need("GUARDIAN"), pauser: need("PAUSER"),
    maxLsDeposit: process.env.MAX_LS_DEPOSIT, exitGrace: process.env.EXIT_GRACE, rescueDelayEvm: process.env.RESCUE_DELAY_EVM, feeBps: process.env.ROUTEB_FEE_BPS });
  const data = routeInitcode({ abi: art.abi, bytecode: art.bytecode.object }, c);
  const size = (data.length - 2) / 2;
  console.log(`initcode with constructor arguments: ${size} bytes (EIP-3860 standard limit 49152; forge's local run does not check it)`);
  const rh = createPublicClient({ transport: http(RH_RPC) });
  const from = need("DEPLOYER");
  let gas;
  try { gas = await rh.estimateGas({ account: from, data }); } catch (e) { die(`REFUSED: the node will not run this creation (${String(e.shortMessage ?? e.message).slice(0, 200)}). Do not broadcast.`); }
  console.log(`node's eth_estimateGas: ${gas}; give the transaction at least ${(gas * 115n) / 100n} gas`);
}

// run only as a command (the web tests import checkRelay)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (cmd === "routes") await routes();
  else if (cmd === "estimate-route") await estimateRoute();
  else if (cmd === "web-config") await webConfig();
  else if (cmd === "check") await check();
  else die("usage: routeb-go.mjs routes|web-config|estimate-route|check [...]  (see the header)");
}
