#!/usr/bin/env node
/**
 * WHAT `/api/scan` SAYS ABOUT A LAUNCH, MEASURED AGAINST THE CHAIN IT IS DESCRIBING.
 *
 *   pkill -f "anvil --fork-url" ; ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8561 --silent &
 *   sleep 18
 *   MIN_CURVE_VIRTUAL_BASE=1350000000000000000 ~/.foundry/bin/forge script script/BscLockProof.s.sol --tc BscLockProof --rpc-url http://127.0.0.1:8561 \
 *       --broadcast --private-key 0xac09…ff80 --skip-simulation
 *   FORK_RPC=http://127.0.0.1:8561 node script/prove-scan-rows.mjs
 *
 * ── WHY THIS FILE EXISTS AT ALL ────────────────────────────────────────────────────────
 * `prove-tax-row.mjs` renders `components/SafetyPanel.tsx`. `prove-lock-page.mjs` drives
 * `lib/client/lockRead.ts`. Between them they cover the two surfaces that were wrong in
 * rounds 3 and 4 - and NOTHING covered `lib/server/scanner.ts`, which is the third surface
 * making the same claims. So round 5 found the same two claims wrong AGAIN, in the one file
 * that had no fixture:
 *
 *   R5-1  `readLp` read `c.addr.locker` and only that. `ChainClients.addr` did not even
 *         CARRY the v2 locker's address, so on BNB Chain - where every graduated curve's LP
 *         lives in `V2LpLocker` - the server could not ask the question. /scan printed
 *         "not locked - the creator can pull the pool at any time" while /lock, on the same
 *         page load, showed the 90-day lock. Both sentences about the same launch.
 *   R5-2  the Sell tax row was `value: "0%", verdict: "ok"`, pushed unconditionally. It is
 *         true on ONE of this launchpad's three venues. On the other two the chain really
 *         does dock a seller, and the row collected a free point in the safety score for a
 *         tax it said did not exist.
 *
 * So this harness calls the REAL `tokenScan` - the same function `app/api/scan/route.ts`
 * calls - against ten real launches on a fork, and checks every row it produces against what
 * the chain says. Then it RENDERS `components/ScanPanel.tsx` with one of those reports,
 * because a correct row that the panel drops is still a page that lies.
 *
 * ── THE SANITY LIMIT, STATED ONCE ─────────────────────────────────────────────────────
 * A CHECK THAT COULD NOT RUN IS NEVER A CHECK THAT CAME BACK CLEAN. That is the whole shape
 * of R5-2: an unread fact scored as a pass. So this harness runs with every non-local fetch
 * REFUSED - Sourcify, ScamSniffer and Blockscout are all third parties and none of them is
 * the subject of this proof - and then asserts that each of those rows comes back `unknown`
 * and that not one of them is counted in the score. If a future edit makes an unreachable
 * source read as "clean", this goes red.
 *
 * ── WHAT IS REAL AND WHAT IS INJECTED ─────────────────────────────────────────────────
 * Real: the chain (a local BNB Chain fork with ten launches on it), `lib/server/scanner.ts`,
 * `lib/server/client.ts`, `lib/chains.ts`, `lib/server/read.ts`, `components/ScanPanel.tsx`,
 * and the TypeScript is stripped by the app's own sucrase (a Next dependency) so what runs
 * is the file that ships. Injected: the deployment JSON `lib/chains.ts` builds its chain
 * table from - written here in the exact shape `DeployMainnet.s.sol` writes, and pointed at
 * the fork - plus a stub for `server-only` (a build marker that throws outside a React
 * server) and for the `usePoll` hook, which is the one thing standing between ScanPanel and
 * a report that already exists. NOTHING in `web/` is modified.
 *
 * Two `[chains]` warnings on stdout are EXPECTED and are the injection working: the fork's
 * deployment record claims `bsc-mainnet`, so `lib/chains.ts` drops the stub of that key it
 * ships with, and the staged pad has no router so the chain reads as undeployed.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil holding anvil's own default
 * account, and the single transaction it signs is signed with anvil's published key.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8561";
const ANVIL_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
/// anvil account #0 - a publicly known throwaway key that exists in every anvil, nowhere else.
const ANVIL_0_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dEaD";
/// BNB Chain's real venue addresses, as `MAINNET_TARGETS` in lib/chains.ts records them.
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const UNIV3_FACTORY = "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7";
const PANCAKE_V2_FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73";
const PANCAKE_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";

const problems = [];
const check = (ok, what) => {
  if (!ok) problems.push(what);
  console.log(`${ok ? "  ok  " : " FAIL "} ${what}`);
};
const die = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};

// ── 1. the staged fork state ─────────────────────────────────────────────────────────
const fxPath = resolve(CONTRACTS, "deployments/bsc-fork-lockproof.json");
if (!existsSync(fxPath)) die(`${fxPath} is missing - run script/BscLockProof.s.sol first`);
const fx = JSON.parse(readFileSync(fxPath, "utf8"));
for (const k of ["launchpad", "graduator", "v3Locker", "v2Locker", "lockV2", "burnV2", "youngV2", "lockV3", "burnV3Lp", "underLocker", "lockYoungV3", "legacyPad", "legacyToken"]) {
  if (!fx[k]) die(`${fxPath} has no "${k}" - re-run script/BscLockProof.s.sol`);
}

const viem = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
/// No wallet client here: everything that signs lives in `script/lib/taxLegs.mjs`, next to
/// the wei measurements it signs for. `ANVIL_0_KEY` is still derived below, but only to
/// confirm that the staged creator is the account those measurements sell from.
const { createPublicClient, http, parseAbi } = viem;
const { privateKeyToAccount } = await import(`file://${join(WEB, "node_modules/viem/_esm/accounts/index.js")}`);
const forkChain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain: forkChain, transport: http(RPC) });

const bal = await pub.getBalance({ address: ANVIL_0 });
if (bal < 1000n * 10n ** 18n) die(`${RPC} is not a local anvil fork (anvil #0 holds ${bal} wei) - refusing to run`);

// ── 2. THE ORACLE: what the chain itself says, read before anything in web/ is loaded ──
const padAbi = parseAbi([
  "function tradeFeeBps() view returns (uint16)",
  "function router() view returns (address)",
  "function locker() view returns (address)",
]);
const tokenAbi = parseAbi([
  "function v2Venue() view returns (bool)",
  "function baseTaxBps() view returns (uint16)",
  "function currentTaxBps() view returns (uint16)",
  "function taxExempt(address) view returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function pair() view returns (address)",
]);
const v3LockerAbi = parseAbi([
  "function lockInfo(address) view returns (address pool, address creator, uint64 unlockTime, bool exists, bool withdrawn, bool unlockable)",
  "function owner() view returns (address)",
]);
const v2LockerAbi = parseAbi([
  "function lockInfo(address) view returns (address pair, address beneficiary, uint256 amount, uint64 unlockTime, bool exists, bool withdrawn, bool unlockable, bool secured)",
  "function owner() view returns (address)",
  "function platformCustody(address) view returns (bool)",
]);
const gradAbi = parseAbi(["function locker() view returns (address)"]);

const call = (address, abi, functionName, args = []) =>
  pub.readContract({ address, abi, functionName, args }).catch(() => null);

const gradLocker = await call(fx.graduator, gradAbi, "locker");
if (!gradLocker || gradLocker.toLowerCase() !== String(fx.v2Locker).toLowerCase()) {
  die(`the graduator's locker() (${gradLocker}) is not the staged v2 locker (${fx.v2Locker})`);
}
const padTradeFeeBps = Number(await call(fx.launchpad, padAbi, "tradeFeeBps"));
const padRouter = (await call(fx.launchpad, padAbi, "router")) ?? ZERO;
const forkBlock = await (async () => {
  // The local range, so the log scan never asks the upstream RPC for pre-fork history it
  // does not serve. anvil_nodeInfo is the authority; the fallback is deliberately shallow.
  try {
    const r = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_nodeInfo", params: [] }),
    });
    const j = await r.json();
    const n = Number(j?.result?.forkConfig?.forkBlockNumber ?? 0);
    if (n > 0) return n;
  } catch {}
  const head = Number(await pub.getBlockNumber());
  return Math.max(0, head - 120);
})();

/** Everything the chain says about one launch, as the row assertions' reference. */
async function oracleFor(token) {
  const [v3, v2, v2Venue, baseTax, currentTax, exemptCreator, pairAddr] = await Promise.all([
    call(fx.v3Locker, v3LockerAbi, "lockInfo", [token]),
    call(fx.v2Locker, v2LockerAbi, "lockInfo", [token]),
    call(token, tokenAbi, "v2Venue"),
    call(token, tokenAbi, "baseTaxBps"),
    call(token, tokenAbi, "currentTaxBps"),
    call(token, tokenAbi, "taxExempt", [fx.creator]),
    call(token, tokenAbi, "pair"),
  ]);
  return { v3, v2, v2Venue, baseTax: Number(baseTax), currentTax: Number(currentTax), exemptCreator, pairAddr };
}

/**
 * THE LEGACY ORACLE, read exactly the way the live evidence was read.
 *
 * The two shipped launches that motivated this fixture answer `baseTaxBps()` and REVERT on
 * `v2Venue()`, so the fixture is checked for the same pair of answers rather than for "it is
 * the contract we deployed". If a future edit gives the stand-in a `v2Venue()`, this dies here
 * instead of quietly re-hiding the branch it exists to expose.
 */
const legacyOracle = await (async () => {
  const raw = (fn) =>
    pub
      .readContract({ address: fx.legacyToken, abi: tokenAbi, functionName: fn })
      .then((v) => ({ answered: true, value: v }))
      .catch((e) => ({ answered: false, why: (e?.shortMessage ?? e?.message ?? String(e)).split("\n")[0] }));
  return { v2Venue: await raw("v2Venue"), baseTax: await raw("baseTaxBps"), currentTax: await raw("currentTaxBps") };
})();

const O = {
  lockV2: await oracleFor(fx.lockV2),
  burnV2: await oracleFor(fx.burnV2),
  youngV2: await oracleFor(fx.youngV2),
  lockV3: await oracleFor(fx.lockV3),
  burnV3Lp: await oracleFor(fx.burnV3Lp),
  burnYoungV3: await oracleFor(fx.burnYoungV3),
  lockYoungV3: await oracleFor(fx.lockYoungV3),
};

console.log(`fork ${RPC}   pad ${fx.launchpad}   fromBlock ${forkBlock}`);
console.log(`v3 locker ${fx.v3Locker}   v2 locker ${fx.v2Locker}   graduator ${fx.graduator}`);
console.log(`platform owner ${fx.platformOwner}   creator ${fx.creator}`);
console.log("\nthe chain, on the graduated v2 LOCK launch:");
console.log(`  v3 TimelockLocker.lockInfo -> exists=${O.lockV2.v3?.[3]}`);
console.log(`  V2LpLocker.lockInfo        -> exists=${O.lockV2.v2?.[4]} beneficiary=${O.lockV2.v2?.[1]} amount=${O.lockV2.v2?.[2]} unlock=${O.lockV2.v2?.[3]} secured=${O.lockV2.v2?.[7]}`);
console.log(`  token.v2Venue=${O.lockV2.v2Venue}  baseTaxBps=${O.lockV2.baseTax}  currentTaxBps=${O.lockV2.currentTax}  taxExempt(creator)=${O.lockV2.exemptCreator}`);

// ── 3. BOTH LEGS ON BOTH VENUES, PRICED IN WEI ───────────────────────────────────────
// R5-2 said "0%". Rather than take `currentTaxBps()` as the answer, this section moved
// tokens the way a SELL moves them - into the pair - and weighed what arrived. That fixed
// the Sell row and left a second defect of the same shape behind it: the BUY row was then
// asserted equal to the sell row "because the token charges one rate on both", which is a
// claim about a direction this file had never moved a token in.
//
// It matters because `LaunchToken._update` is asymmetric (`from == pair` is levied on EVERY
// venue, only `to == pair` is gated on `v2Venue`), and the sibling harness that made the
// same generalisation - `prove-feed-shape.mjs` - ended up ASSERTING that a v3 launch is not
// fee-on-transfer, which shipped `feeOnTransfer: false` on a token that withholds on every
// buy. Both harnesses now read the same measurements out of `script/lib/taxLegs.mjs`, which
// moves every leg through PancakeSwap's and Uniswap's own routers, and neither asserts about
// a leg that was not moved.
const account = privateKeyToAccount(ANVIL_0_KEY);
if (account.address.toLowerCase() !== String(fx.creator).toLowerCase()) die("anvil #0 is not the staged creator");
const sellPair = O.lockV2.pairAddr;
if (!sellPair || sellPair === ZERO) die("the graduated v2 LOCK launch has no pair wired - the fixture is stale");

const { measureTaxLegs } = await import(`file://${join(here, "lib/taxLegs.mjs")}`);
const { legs: LEG } = await measureTaxLegs({ web: WEB, rpc: RPC, fx });
if (!LEG.v2Sell.ran) die(`the v2 SELL leg could not be moved: ${LEG.v2Sell.why}`);
const measuredSellBps = LEG.v2Sell.bps;

// ── 4. the app, loaded with the app's own toolchain ──────────────────────────────────
const scratch = mkdtempSync(join(tmpdir(), "scanproof-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

/** A deployment record in the shape `DeployMainnet.s.sol` writes, pointed at the fork.
 *  `router` is whatever the staged pad actually answers (the fixture never sets one), so
 *  the chain entry states the fork's truth rather than a plausible-looking address. */
const chainJson = (key, chainId, contracts) => ({
  chainId,
  key,
  rpcUrl: RPC,
  baseSymbol: "WBNB",
  baseDecimals: 18,
  fromBlock: forkBlock,
  feeTier: 3000,
  contracts: {
    factory: UNIV3_FACTORY,
    weth: WBNB,
    launchpad: fx.launchpad,
    locker: fx.v3Locker,
    router: padRouter,
    v2Factory: PANCAKE_V2_FACTORY,
    v2Router: PANCAKE_V2_ROUTER,
    ...contracts,
  },
  demoTokens: [],
});

// The chain a BNB Chain deploy really produces: the graduator is configured, and the v2
// locker is found THROUGH it (`CurveGraduator.locker()` is the authority - it deploys that
// locker in its constructor).
const CHAIN_MAIN = "bsc-mainnet";
writeFileSync(join(scratch, "chain-main.json"), JSON.stringify(chainJson(CHAIN_MAIN, 56, { curveGraduator: fx.graduator }), null, 2));
// The same launch, read through a chain whose v2 locker is the UNDER-COLLATERALISED one
// `BscLockProof` stages: a real `V2LpLocker` holding a real registration it can no longer
// cover. It is the only way to reach the "not backed" branch, because the healthy locker
// cannot be made to fail its own check. A distinct chainId only because `lib/chains.ts`
// drops a second entry that claims one already taken; both point at the same fork and only
// reads are made through this one.
const CHAIN_UNDER = "bsc-fork-under";
writeFileSync(join(scratch, "chain-under.json"), JSON.stringify(chainJson(CHAIN_UNDER, 5656, { curveV2Locker: fx.underLocker }), null, 2));
// A CHAIN AS THE SHIPPED TESTNETS ARE: a pad serving a launch whose token predates `v2Venue`,
// and no graduator, because a chain with no v2 venue is exactly where that vintage survives.
// It takes the `ethereum-sepolia` slot in `lib/chains.ts` deliberately - that is the deploy the
// live measurement came off (0xF3A3668b…010B: baseTaxBps() -> 100, v2Venue() -> reverted).
const CHAIN_LEGACY = "bsc-fork-legacy";
writeFileSync(join(scratch, "chain-legacy.json"), JSON.stringify(chainJson(CHAIN_LEGACY, 5657, { launchpad: fx.legacyPad }), null, 2));

// `server-only` is a build marker whose whole implementation is `throw`. Outside Next there
// is nothing for it to protect, and stubbing it changes no line of the modules under test.
writeFileSync(join(scratch, "server-only.js"), "module.exports = {};\n");
// ScanPanel gets its report from `usePoll`, i.e. from fetch. The report is the thing being
// proven and it already exists by the time the panel renders, so the hook hands it over.
// Everything else in the panel - the rows, the icons, the score, the meter - is the app's.
writeFileSync(
  join(scratch, "poll.js"),
  "exports.usePoll = () => globalThis.__SCAN_POLL__ ?? { data: undefined, error: '' };\n",
);

process.env.NEXT_PUBLIC_CHAINS = `${CHAIN_MAIN},${CHAIN_UNDER},${CHAIN_LEGACY}`;

// ── 5. THE OFF-CHAIN SOURCES ARE REFUSED, ON PURPOSE ─────────────────────────────────
// Sourcify, ScamSniffer and Blockscout are third parties; none of them is the subject of
// this proof, and a harness whose answer depends on their uptime is not a proof. Refusing
// them also puts the sanity limit under test: every row that rests on one MUST come back
// `unknown` and score nothing.
//
// ── AND ONE RPC METHOD, FOR ONE ADDRESS, ON DEMAND ───────────────────────────────────
// The off-chain refusal above covers the sources that live behind an HTTP API. It cannot
// reach the ones that live behind an eth_ method, and two rows rest on nothing else:
// `Authorities` is a substring search over `eth_getCode`'s answer, and `Upgradeable` is five
// `eth_getStorageAt` reads. Both were caught into an empty answer and both then GRADED it -
// "no mint, pause, blacklist, upgrade or fee-setter selector in 0 bytes of runtime code", tick,
// one point. There is no fixture that can produce that on a healthy anvil, because the failure
// is not a property of the chain: it is a node declining a method, which is exactly what a
// free public RPC does. So it is staged where it happens, at the transport, by answering that
// one method for that one address with the JSON-RPC error a node that refuses it sends.
// Nothing else is touched: every other read in the same scan goes to the real fork.
const realFetch = globalThis.fetch;
let blockedFetches = 0;
let refusedRpc = 0;
/** `{ methods: Set<string>, address: lowercase, data?: calldata prefix }`, or null. `data`
 *  narrows an `eth_call` to ONE function on that address, because refusing every call to a
 *  token would refuse its name and its balance too and prove nothing about one read. */
let refuseRpc = null;
/** The address an eth_ request is about: `params[0]` for the plain reads, `params[0].to` for
 *  a call. Both shapes, because the two fixtures below need one of each. */
const rpcTarget = (p) => (typeof p?.params?.[0] === "string" ? p.params[0] : (p?.params?.[0]?.to ?? ""));
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : (input?.url ?? String(input));
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url)) {
    if (refuseRpc && init?.body) {
      let payload = null;
      try {
        payload = JSON.parse(String(init.body));
      } catch {}
      const reqs = Array.isArray(payload) ? payload : [payload];
      const hit = (p) =>
        !!p &&
        refuseRpc.methods.has(p.method) &&
        String(rpcTarget(p)).toLowerCase() === refuseRpc.address &&
        (!refuseRpc.data || String(p.params?.[0]?.data ?? "").toLowerCase().startsWith(refuseRpc.data));
      if (reqs.some(hit)) {
        refusedRpc++;
        // -32601 rather than a 5xx: viem retries transport failures and does NOT retry a
        // method the node says it does not have, so the scan sees one clean refusal.
        const err = (p) => ({ jsonrpc: "2.0", id: p?.id ?? null, error: { code: -32601, message: "the method eth_ does not exist/is not available" } });
        const body = Array.isArray(payload) ? payload.map(err) : err(payload);
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
      }
    }
    return realFetch(input, init);
  }
  blockedFetches++;
  return Promise.reject(new Error(`prove-scan-rows refuses off-chain fetch: ${url}`));
};

// The app's own transpiler (a Next dependency), so nothing here re-types a module under
// test. Same hook `prove-tax-row.mjs` uses, plus tsx for the panel.
const req = createRequire(join(WEB, "package.json"));
const { transform } = req("sucrase");
req("pirates").addHook(
  (code, filePath) =>
    transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", filePath }).code,
  { exts: [".ts", ".tsx"], ignoreNodeModules: true },
);

// Next resolves "@/…" from tsconfig; plain node does not. Teach the loader that one rule,
// send `server-only` and the poll hook at their stubs, and hand `lib/chains.ts` the two
// deployment records above in place of two it would otherwise load off disk. No file in
// web/ is written to.
const Module = req("node:module");
const tsconfig = req(join(WEB, "tsconfig.json"));
const aliasRoot = resolve(WEB, (tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*").replace(/\/\*$/, ""));
const resolveFilename = Module._resolveFilename;
const SUBSTITUTE = {
  "./generated/base.json": join(scratch, "chain-main.json"),
  "./generated/robinhood.json": join(scratch, "chain-under.json"),
  "./generated/ethereum-sepolia.json": join(scratch, "chain-legacy.json"),
};
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === "server-only") return join(scratch, "server-only.js");
  if (request === "@/lib/client/poll") return join(scratch, "poll.js");
  if (parent?.filename?.endsWith(join("lib", "chains.ts")) && SUBSTITUTE[request]) return SUBSTITUTE[request];
  return resolveFilename.call(this, request.startsWith("@/") ? join(aliasRoot, request.slice(2)) : request, parent, ...rest);
};

const { tokenScan } = req(join(WEB, "lib/server/scanner.ts"));
if (typeof tokenScan !== "function") die("web/lib/server/scanner.ts did not export tokenScan");
const { CHAINS } = req(join(WEB, "lib/chains.ts"));
const served = CHAINS.map((c) => c.key);
if (!served.includes(CHAIN_MAIN)) die(`lib/chains.ts is not serving the fork chain (it has: ${served.join(", ")})`);

// ── 6. the scans ─────────────────────────────────────────────────────────────────────
const rowOf = (report, key) => report.rows.find((r) => r.key === key);

async function scan(title, chainKey, token) {
  console.log(`\n──────── ${title}`);
  console.log(`  GET /api/scan?chain=${chainKey}&address=${token}`);
  let report;
  try {
    report = await tokenScan(chainKey, token);
  } catch (e) {
    console.log(`  ERROR: ${e?.shortMessage ?? e?.message ?? String(e)}`);
    return null;
  }
  console.log(`  score ${report.score.ok}/${report.score.total}   lp.kind=${report.lp.kind} exists=${report.lp.exists} custodial=${report.lp.custodial} backed=${report.lp.backed} locker=${report.lp.locker || "(none)"}`);
  for (const r of report.rows) {
    console.log(`    [${r.verdict.padEnd(7)}] ${r.label.padEnd(13)} ${r.value}${r.reason ? `   <- ${r.reason}` : ""}`);
  }
  return report;
}

const lockV2 = await scan("A GRADUATED v2 CURVE, LOCKED - the launch R5-1 called a rug", CHAIN_MAIN, fx.lockV2);
const burnV2 = await scan("A GRADUATED v2 CURVE, BURNED", CHAIN_MAIN, fx.burnV2);
const youngV2 = await scan("A BONDING CURVE, LOCK, v2-bound - no LP anywhere yet, and the launchpad taxes both legs", CHAIN_MAIN, fx.youngV2);
const lockYoungV3 = await scan("A BONDING CURVE, LOCK, v3-bound - the other graduation copy", CHAIN_MAIN, fx.lockYoungV3);
const burnYoungV3 = await scan("A BONDING CURVE, BURN, v3-bound - nothing is burned yet either", CHAIN_MAIN, fx.burnYoungV3);
const lockV3 = await scan("CONTROL: a V3LP launch, LOCKED in the pad's own TimelockLocker", CHAIN_MAIN, fx.lockV3);
const burnV3Lp = await scan("CONTROL: a V3LP launch, BURNED", CHAIN_MAIN, fx.burnV3Lp);
const under = await scan("THE SAME v2 LOCK, through a locker whose books no longer balance", CHAIN_UNDER, fx.lockV2);
const legacy = await scan("A PRE-`v2Venue` LAUNCH - the vintage ethereum-sepolia, base-sepolia and robinhood still serve", CHAIN_LEGACY, fx.legacyToken);

// Two scans whose only difference from an ordinary one is a node declining a method. Each
// takes a (chain, address) pair nothing has scanned yet, because `tokenScan` is behind a 30s
// SWR cache and a repeat would be answered without touching the transport at all.
refuseRpc = { methods: new Set(["eth_getCode"]), address: String(fx.burnV3Lp).toLowerCase() };
const noCode = await scan("THE NODE DECLINES eth_getCode - the two rows that are a search over its answer", CHAIN_UNDER, fx.burnV3Lp);
const refusedCode = refusedRpc;
refuseRpc = { methods: new Set(["eth_getStorageAt"]), address: String(fx.lockV3).toLowerCase() };
const noSlots = await scan("THE NODE DECLINES eth_getStorageAt - only the row that rests on the slots may go grey", CHAIN_UNDER, fx.lockV3);
const refusedSlots = refusedRpc - refusedCode;
// ONE function on one token, not the token: `pair()` alone. Everything else about this launch
// is read normally, so what the Buy tax row does about a missing pair is the only thing under
// test. keccak("pair()")[0:4] = 0xa8aa1b31.
refuseRpc = { methods: new Set(["eth_call"]), address: String(fx.burnV2).toLowerCase(), data: "0xa8aa1b31" };
const noPair = await scan("THE TOKEN WILL NOT SAY WHERE ITS PAIR IS - the same conflation, pointed at a warning", CHAIN_UNDER, fx.burnV2);
const refusedPair = refusedRpc - refusedCode - refusedSlots;
refuseRpc = null;

// ── 7. WHAT HAS TO BE TRUE ───────────────────────────────────────────────────────────
console.log("\n──────── assertions");
const now = Math.floor(Date.now() / 1000);

// ── R5-1: the graduated v2 LOCK ──────────────────────────────────────────────────────
check(!!lockV2, "the graduated v2 LOCK scans at all");
check(!!O.lockV2.v2?.[4] && !O.lockV2.v3?.[3], "THE SETUP IS THE ONE THAT BROKE: the v2 locker holds this launch and the v3 locker has never heard of it");
if (lockV2) {
  const lp = rowOf(lockV2, "lp");
  check(lp.value !== "not locked", `the Liquidity row no longer says "not locked" (it says "${lp.value}")`);
  check(lp.verdict === "ok", `an honest 90-day non-custodial lock scores ok (got "${lp.verdict}")`);
  check(!/creator can pull the pool/.test(lp.reason ?? ""), "and it does not accuse the creator of being able to pull the pool");
  check(!lp.reason, `a passing lock carries no alarm line (got "${lp.reason ?? ""}")`);
  const unlock = Number(O.lockV2.v2[3]);
  const leftD = Math.max(0, Math.round((unlock - now) / 86400));
  check(lp.value === `locked ${leftD}d`, `the value is the locker's OWN unlock date (${lp.value} vs the chain's ${leftD}d)`);
  check(lockV2.lp.kind === "v2", `the report names WHICH locker answered (kind=${lockV2.lp.kind})`);
  check(lockV2.lp.locker.toLowerCase() === String(fx.v2Locker).toLowerCase(), "and it is the V2LpLocker, not the v3 TimelockLocker");
  check(lockV2.lp.unlockTime === unlock, `the unlock time is the locker's (${lockV2.lp.unlockTime} vs ${unlock})`);
  check(lockV2.lp.beneficiary.toLowerCase() === String(O.lockV2.v2[1]).toLowerCase(), "the beneficiary is the address the locker will pay");
  check(lockV2.lp.custodial === false, "it does NOT claim the platform can take this LP (V2LpLocker.unlock names no recipient)");
  check(lockV2.lp.extendable === true, "it DOES report the power the platform keeps: the date can be pushed out");
  check(lockV2.lp.custodian.toLowerCase() === String(fx.platformOwner).toLowerCase(), "and it names the account holding that power");
  check(lockV2.lp.backed === true, "the locker's own custody check passes on the healthy locker");
  check(/push the date further out/.test(lp.detail ?? ""), "the detail discloses the extend power rather than burying it");
  check(/no recipient/.test(lp.detail ?? ""), "and says why the platform cannot take it");
}

// ── R5-2: the exit is priced ─────────────────────────────────────────────────────────
check(measuredSellBps > 0, `THE EXIT REALLY IS TAXED: a transfer into the pair was docked ${measuredSellBps} bps`);
check(O.lockV2.exemptCreator === false, "and the seller was not a tax-exempt address, so the measurement is what anyone pays");
check(O.lockV2.v2Venue === true, "the token itself reports the v2 venue, which is what LaunchToken._update branches on");
// THE ENTRY IS PRICED TOO, and by a measurement rather than by the sell leg's authority.
check(LEG.v2Buy.ran, `the BUY leg was moved as well, through PancakeSwap's own router${LEG.v2Buy.ran ? "" : `: ${LEG.v2Buy.why}`}`);
check(LEG.v2Buy.ran && LEG.v2Buy.withheld > 0n, `AND SO IS THE ENTRY: a buy out of the pair was docked ${LEG.v2Buy.bps} bps`);
check(LEG.v2Buy.ran && LEG.v2Buy.guardCleared, `while the PLAIN swapExactETHForTokens cleared its own amountOutMin at zero tolerance, so a buyer is shorted silently rather than reverted (guard ${LEG.v2Buy.guard})`);
if (lockV2) {
  const sell = rowOf(lockV2, "tax-sell");
  const buy = rowOf(lockV2, "tax-buy");
  check(sell.value !== "0%", `the Sell tax row no longer says 0% on a taxed venue (it says "${sell.value}")`);
  check(sell.value === `${(measuredSellBps / 100).toFixed(2)}%`, `it says what the chain withheld: ${sell.value} vs the measured ${(measuredSellBps / 100).toFixed(2)}%`);
  // Was: "the two legs read alike, because the token charges one rate on both" - true, and
  // asserted off a measurement of one of them. Each row is now checked against its own leg.
  check(buy.value === `${(LEG.v2Buy.bps / 100).toFixed(2)}%`, `and the Buy tax row says what the chain withheld from a BUYER: ${buy.value} vs the measured ${(LEG.v2Buy.bps / 100).toFixed(2)}%`);
  check(sell.value === buy.value, "so the two legs read alike because both were weighed, not because one was assumed from the other");
  check(!/Uniswap v3/.test(sell.detail ?? ""), "the v3 route-around sentence is gone from a v2 launch");
  check(/every route pays it/.test(sell.detail ?? ""), "and it says the opposite, which is what a v2 pair actually does");
  check(/REVERTS/.test(sell.detail ?? ""), "including the part a seller finds out the hard way");
  check(LEG.v2PlainSell.ran && LEG.v2PlainSell.reverted, `and that part is measured too, not quoted: the plain sell entry point reverts (${LEG.v2PlainSell.reason || "it did not revert"})`);
}

// ── the graduated v2 BURN ────────────────────────────────────────────────────────────
check(!!burnV2, "a graduated v2 BURN scans");
if (burnV2) {
  const lp = rowOf(burnV2, "lp");
  check(lp.value === "burned" && lp.verdict === "ok", `a burned position is still reported burned (${lp.value}/${lp.verdict})`);
  check(burnV2.lp.custodial === false, "a burn is never custodial");
  const sell = rowOf(burnV2, "tax-sell");
  check(O.burnV2.v2Venue === true, "the burned launch is on the v2 venue too");
  check(sell.value === `${(O.burnV2.currentTax / 100).toFixed(2)}%`, `and its exit is priced from the token's own currentTaxBps (${sell.value})`);
}

// ── the bonding curve: no LP yet, and BOTH legs charged by the launchpad ─────────────
// All four corners of lpMode x venue, because the graduation sentence branches on both and
// this page prints it BEFORE graduation - which is when a buyer is deciding.
for (const [what, rep, oracle, expect] of [
  ["the v2-bound LOCK curve", youngV2, O.youngV2, /V2LpLocker/],
  ["the v3-bound LOCK curve", lockYoungV3, O.lockYoungV3, /platform's v3 locker/],
  ["the v3-bound BURN curve", burnYoungV3, O.burnYoungV3, /burned, which nobody can undo/],
]) {
  check(!!rep, `${what} scans`);
  if (!rep) continue;
  const lp = rowOf(rep, "lp");
  check(lp.value === "on curve" && lp.verdict === "unknown", `${what} states no disposition and is left out of the score`);
  check(expect.test(lp.detail ?? ""), `${what} describes the disposition it will ACTUALLY get at graduation`);
  check(
    !/handed to the platform's v3 locker/.test(lp.detail ?? "") || /to any address/.test(lp.detail ?? ""),
    `${what}: wherever the v3 locker is named, the power it holds is named with it`,
  );
  check(
    !/V2LpLocker/.test(lp.detail ?? "") || /cannot take it or redirect it/.test(lp.detail ?? ""),
    `${what}: and wherever the v2 locker is named, so is the power it does NOT have`,
  );
  check(oracle.v2Venue === false, `${what} has not raised v2Venue yet (nothing has graduated)`);
  const sell = rowOf(rep, "tax-sell");
  check(sell.value !== "0%", `${what} does not price its exit at zero - Launchpad.sell charges the creator tax on the way out (it says "${sell.value}")`);
  check(sell.value === `${(oracle.currentTax / 100).toFixed(2)}%`, `${what} quotes the curve's own rate (${sell.value})`);
  check(new RegExp(`${(padTradeFeeBps / 100).toFixed(2)}%`).test(sell.detail ?? ""), `${what} also names the platform's ${(padTradeFeeBps / 100).toFixed(2)}% cut, which comes out of the same proceeds`);
}

// ── THE V3 CONTROLS. The 0% sentence is TRUE here, and must survive ──────────────────
check(!!lockV3, "the V3LP LOCK control scans");
if (lockV3) {
  const lp = rowOf(lockV3, "lp");
  check(lockV3.lp.kind === "v3", "the control is still read out of the v3 TimelockLocker");
  check(lockV3.lp.custodial === true, "and it is still custodial: unlock(token, to) is onlyOwner and names the recipient");
  check(lp.verdict === "warn" && /custodial/.test(lp.reason ?? ""), `a custodial lock still never scores ok (${lp.verdict})`);
  const sell = rowOf(lockV3, "tax-sell");
  const buy = rowOf(lockV3, "tax-buy");
  check(O.lockV3.v2Venue === false, "a V3LP launch never raises v2Venue");
  check(sell.value === "0%" && sell.verdict === "ok", "and the 0% sell tax is still stated on the venue where it is true");
  check(/router-only/.test(sell.detail ?? ""), "with the route-around still disclosed");
  // BOTH v3 LEGS, MOVED. "0%" on the sell row is the one claim on this page that a
  // one-direction harness could have got right by luck, and the buy row on the same launch
  // is the one the sibling harness got wrong: `from == pair` is levied on EVERY venue.
  check(LEG.v3Sell.ran && LEG.v3Sell.withheld === 0n, `and it is a measurement: ${LEG.v3Sell.gross} sold into the pool through Uniswap's own SwapRouter02, every wei credited (${LEG.v3Sell.bps} bps)`);
  check(LEG.v3Buy.ran && LEG.v3Buy.withheld > 0n, `while the BUY leg on the same pool IS levied (${LEG.v3Buy.bps} bps), which is why this row is 0% and the buy row is not`);
  check(buy.value === `${(LEG.v3Buy.bps / 100).toFixed(2)}%`, `and the Buy tax row prices exactly that (${buy.value} vs the measured ${(LEG.v3Buy.bps / 100).toFixed(2)}%)`);
  check(/every route pays it/.test(buy.detail ?? ""), `saying so for every route, because a v3 buyer has no untaxed one either ("${buy.detail}")`);
}
check(!!burnV3Lp, "the V3LP BURN control scans");
if (burnV3Lp) {
  const lp = rowOf(burnV3Lp, "lp");
  check(lp.value === "burned" && lp.verdict === "ok", "a V3LP burn is still burned");
  check(rowOf(burnV3Lp, "tax-sell").value === "0%", "and its exit is still honestly free");
}

// ── the unbacked lock ────────────────────────────────────────────────────────────────
check(!!under, "a lock in an under-collateralised locker still scans");
if (under) {
  const lp = rowOf(under, "lp");
  check(under.lp.locker.toLowerCase() === String(fx.underLocker).toLowerCase(), "it names the locker that answered");
  check(under.lp.backed === false, "THE ALARM FIRES: the locker no longer holds what it recorded");
  check(lp.verdict === "bad" && lp.value === "not backed", `and the row is red about it (${lp.value}/${lp.verdict})`);
  check(!/^locked /.test(lp.value), "it is not reported as an ordinary lock");
  check(under.lp.withdrawn === false, "the lock is still live, so the alarm is not just 'already withdrawn'");
}

// ── R6-3: THE VENUE NOBODY READ ──────────────────────────────────────────────────────
// The branch this covers is live on three shipped chains and had zero fixtures. Mutating the
// fallback from "unknown" to "v3" restored the exact R5-2 shape - "0%", ok, a free point for a
// venue nobody asked about - and all 126 assertions stayed green, because every fixture was a
// modern LaunchToken that answers `v2Venue()`.
check(!!legacy, "a launch whose token predates v2Venue scans at all");
check(
  legacyOracle.baseTax.answered && Number(legacyOracle.baseTax.value) === 100,
  `THE FIXTURE IS THE LIVE SHAPE: baseTaxBps() answers ${legacyOracle.baseTax.answered ? legacyOracle.baseTax.value : "nothing"}, as 0xF3A3668b…010B does on ethereum-sepolia`,
);
check(
  !legacyOracle.v2Venue.answered,
  `and v2Venue() REVERTS on it, as it does on that launch and on 0x271A99bD…C26f (${legacyOracle.v2Venue.why ?? "it answered"})`,
);
if (legacy) {
  const sell = rowOf(legacy, "tax-sell");
  const buy = rowOf(legacy, "tax-buy");
  check(sell.value === "unknown" && sell.verdict === "unknown", `the Sell tax row is UNDECIDED, not 0% (got "${sell.value}"/"${sell.verdict}")`);
  check(!/\b0%/.test(sell.value), "it does not price an exit it could not read");
  check(/v2Venue/.test(sell.detail ?? ""), `and it names the read that did not come back ("${sell.detail}")`);
  check(!!sell.reason, "a row nobody can act on still says why it is grey");
  check(legacy.authorities.v2Venue === null, "the report carries the unread venue as null rather than as a boolean");
  check(legacy.authorities.unread.some((u) => /v2Venue/.test(u)), `and names it among the reads that did not answer (${legacy.authorities.unread.join(", ") || "none"})`);
  check(!legacy.rows.some((r) => r.key === "tax-sell" && r.verdict === "ok"), "no branch anywhere hands this launch a passing sell row");
  // THE FIXTURE IS NOT JUST BROKEN. Everything that does not depend on the missing read is
  // still answered normally, which is what makes the grey row above evidence rather than noise.
  check(buy.value === "1.00%" && buy.verdict === "ok", `the Buy tax row is priced as usual from the pad's own baseTaxBps (${buy.value}/${buy.verdict})`);
  check(rowOf(legacy, "dev").value === "1.00%", `the Dev holds row reads the token's real balances (${rowOf(legacy, "dev").value})`);
  check(rowOf(legacy, "lp").value === "burned", `and the Liquidity row reads the launch record (${rowOf(legacy, "lp").value})`);
  check(rowOf(legacy, "authorities").verdict !== "unknown", "and the rows that rest on reads which DID answer are still graded");
}

// ── THE SAME DISEASE ONE READ OVER: a node that declines a method ────────────────────
// `Authorities` and `Upgradeable` are a substring search over `eth_getCode` and five
// `eth_getStorageAt` reads, and nothing else. Both caught a failure into an empty answer and
// then graded it: "No mint, pause, blacklist, upgrade or fee-setter selector in 0 bytes of
// runtime code", ok, one point - a clean bill of health over a contract nobody had looked at.
check(refusedCode > 0, `eth_getCode really was declined for one address (${refusedCode} calls)`);
check(!!noCode, "a scan still completes when the node will not serve eth_getCode");
if (noCode) {
  const authRow = rowOf(noCode, "authorities");
  const proxyRow = rowOf(noCode, "proxy");
  check(noCode.authorities.codeSize === 0, "the report states plainly that it holds no runtime code");
  check(authRow.verdict === "unknown", `the Authorities row is UNDECIDED, not "none found" (got "${authRow.value}"/"${authRow.verdict}")`);
  check(!/none found/.test(authRow.value), "it does not report an absence it never searched for");
  check(!/0 bytes/.test(authRow.detail ?? ""), `and its detail does not offer 0 bytes as evidence ("${authRow.detail}")`);
  check(proxyRow.verdict === "unknown", `the Upgradeable row goes with it (got "${proxyRow.value}"/"${proxyRow.verdict}")`);
  check(proxyRow.value !== "no", "because a proxy is a thing you can only rule out by looking");
  check(noCode.authorities.unread.some((u) => /runtime code/.test(u)), `and the report names the read that failed (${noCode.authorities.unread.join(", ")})`);
}
check(refusedSlots > 0, `eth_getStorageAt really was declined for one address (${refusedSlots} calls)`);
check(!!noSlots, "a scan still completes when the node will not serve eth_getStorageAt");
if (noSlots) {
  // THE GUARD IS PER-READ, NOT A BLANKET. If it greyed out a whole scan whenever anything
  // failed it would be useless, and a reader would learn to ignore grey.
  check(rowOf(noSlots, "proxy").verdict === "unknown", `only the slots failed, and only the Upgradeable row is undecided (${rowOf(noSlots, "proxy").value})`);
  check(rowOf(noSlots, "authorities").verdict !== "unknown", "the Authorities row still grades, because the code it searches came back");
  check(rowOf(noSlots, "tax-sell").verdict !== "unknown", "and so does the Sell tax row, on a launch whose venue answered");
  check(noSlots.authorities.unread.some((u) => /1967/.test(u)), `the report names the slots (${noSlots.authorities.unread.join(", ")})`);
  check(!noSlots.authorities.unread.some((u) => /runtime code/.test(u)), "and does not blame a read that worked");
}

// ── AND THE SAME CONFLATION POINTED AT A WARNING, WHICH IS NOT A LESSER BUG ──────────
// `String(pair ?? ZERO)` made an unanswered `pair()` look exactly like a token with no pair
// set, and `taxRouted` then stated "the taxed pair is not wired, so the posted tax is not
// being charged" over a launch whose pair nobody had read. It fails toward caution, which is
// why four rounds walked past it - but a false alarm is a definite claim about a launch too,
// and the row it lands on is the one that says what a buy costs.
check(refusedPair > 0, `pair() alone really was declined, on one token (${refusedPair} calls)`);
check(!!noPair, "a scan still completes when the token will not say where its pair is");
if (noPair) {
  const buy = rowOf(noPair, "tax-buy");
  check(noPair.authorities.unread.some((u) => /pair/.test(u)), `the report names the read that failed (${noPair.authorities.unread.join(", ")})`);
  check(buy.verdict === "unknown", `the Buy tax row is UNDECIDED (got "${buy.value}"/"${buy.verdict}")`);
  check(!/is not being charged/.test(buy.reason ?? ""), `and does not accuse a launch of posting a tax it cannot collect ("${buy.reason}")`);
  check(noPair.authorities.pairWired === false, "the raw fact is still reported as it was read, so nothing is invented to fill the gap");
  // PER-READ, again: the sell leg on this launch does not go through `pair()`, and it is a
  // real graduated v2 pair, so that row must still be priced.
  const sell = rowOf(noPair, "tax-sell");
  check(sell.verdict !== "unknown" && sell.value !== "unknown", `the Sell tax row still prices the exit (${sell.value}/${sell.verdict})`);
  check(rowOf(noPair, "authorities").verdict !== "unknown", "and the code-based rows are untouched");
}

// ── THE SANITY LIMIT: an unread check is never a pass ────────────────────────────────
check(blockedFetches > 0, `the off-chain sources really were refused (${blockedFetches} calls blocked)`);
for (const [what, rep] of [["the graduated v2 LOCK", lockV2], ["the bonding curve", youngV2], ["the V3LP control", lockV3], ["the graduated v2 BURN", burnV2], ["the pre-v2Venue launch", legacy], ["the scan with no runtime code", noCode], ["the scan with no proxy slots", noSlots], ["the scan with no pair", noPair]]) {
  if (!rep) continue;
  check(rowOf(rep, "source").verdict === "unknown", `${what}: an unreachable Sourcify is unknown, not "verified"`);
  check(rowOf(rep, "blocklist").verdict === "unknown", `${what}: an unfetched blocklist is unknown, not "clear"`);
  check(rowOf(rep, "concentration").verdict === "unknown", `${what}: an unsampled holder set is unknown`);
  const scorable = rep.rows.filter((r) => r.verdict !== "unknown");
  check(rep.score.total === scorable.length, `${what}: the score counts exactly the rows that were actually decided`);
  check(rep.score.ok === scorable.filter((r) => r.verdict === "ok").length, `${what}: and ok means ok`);
  // THE RESIDUAL, DECIDED. An undecided row leaves the denominator, so a chain whose holder
  // data cannot be read scores 8/11 where the same launch reads 8/13 elsewhere - and the rows
  // that drop out there are the two likeliest to have come back `bad`. Folding them back INTO
  // the denominator is the mirror of the same mistake: it reads as five failed checks when the
  // truth is that nobody ran them. So the count of undecided checks is published as its own
  // number, and every row is in exactly one of the three.
  check(rep.score.unknown === rep.rows.length - scorable.length, `${what}: the count of undecided checks is published (${rep.score.unknown})`);
  check(rep.score.ok + rep.score.unknown <= rep.rows.length, `${what}: and no row is counted twice`);
  check(rep.score.total + rep.score.unknown === rep.rows.length, `${what}: decided + undecided is every row there is (${rep.score.total} + ${rep.score.unknown} = ${rep.rows.length})`);
  check(rep.score.unknown > 0, `${what}: this scan really does have undecided checks, so the figure is under test`);
  check(
    rep.rows.every((r) => r.verdict !== "ok" || r.value !== "unknown"),
    `${what}: no row is scored ok while its own value is "unknown"`,
  );
  check(new Set(rep.rows.map((r) => r.key)).size === rep.rows.length, `${what}: every row appears exactly once`);
  check(
    rep.rows.every((r) => r.verdict === "ok" || r.verdict === "unknown" || !!r.reason),
    `${what}: every failing row says why`,
  );
}

// ── 8. THE SAME CLAIM, WHEREVER ELSE THE APP MAKES IT ────────────────────────────────
// `lib/server/board.ts` states the LP disposition too, from the launch record alone, and it
// called a graduated v2 lock an "Owner-release timelock" - the same blind spot one surface
// over, and the phrasing that sends a reader looking for the rug. A defect that is fixed in
// the one file with a fixture is the failure mode these harnesses exist to stop, so the
// board's copy is checked here rather than left to the next round to find.
{
  const { boardFor } = req(join(WEB, "lib/server/board.ts"));
  const board = await boardFor(CHAIN_MAIN).catch((e) => {
    console.log(`  board error: ${e?.message ?? e}`);
    return null;
  });
  check(!!board, "the board builds for the fork chain");
  const cardOf = (a) => board?.cards.find((c) => c.address.toLowerCase() === String(a).toLowerCase());
  const flagOf = (a) => cardOf(a)?.flags.find((f) => f.key === "lp");
  const gradLock = flagOf(fx.lockV2);
  check(!!gradLock, "the graduated v2 LOCK has a card on the board");
  if (gradLock) {
    check(!/Owner-release/.test(gradLock.note), `the board no longer calls it an owner-release timelock (note: "${gradLock.note.slice(0, 60)}…")`);
    check(/V2LpLocker/.test(gradLock.note), "it names the locker that actually holds it");
    check(/cannot take it or redirect it/.test(gradLock.note), "and says what the platform cannot do");
    // The two surfaces must not disagree about one launch. They did, quietly, by rounding:
    // a lock at the locker's own 90-day floor is 90 days minus a few seconds, which `floor`
    // makes 89 and grades WARN while the scan rounds to 90 and grades OK.
    const lp = rowOf(lockV2, "lp");
    check(gradLock.level === lp.verdict, `and grades it exactly as the scan does (board ${gradLock.level} vs scan ${lp.verdict})`);
    check(gradLock.label === `LP lock ${lp.value.replace("locked ", "")}`, `with the same day count (board "${gradLock.label}" vs scan "${lp.value}")`);
  }
  const v3Lock = flagOf(fx.lockV3);
  check(!!v3Lock && /Owner-release/.test(v3Lock.note), "THE CONTROL: a v3 lock really is owner-release, and still says so");
  const curveLock = flagOf(fx.youngV2);
  check(!!curveLock && curveLock.level === "unknown", "a bonding curve still states no disposition on the board");
  check(!!curveLock && /V2LpLocker/.test(curveLock.note), "and its pre-graduation copy names the locker it is bound for");
  const curveV3 = flagOf(fx.lockYoungV3);
  check(!!curveV3 && /v3 locker/.test(curveV3.note) && /any address/.test(curveV3.note), "while a v3-bound curve is told the opposite, because it is true of that locker");

  // ── 8b. AND THE REST OF THE CARD, because `boardFor` was run and only ONE flag read ──
  //
  // Everything above pulls `flags.find(f => f.key === "lp")` out of a card and drops the rest
  // on the floor. `boardFor` is the most expensive call in this file and it produces a whole
  // risk model: a tax chip, an insider-bag chip, an identity chip, and a roll-up that
  // deliberately EXCLUDES identity. None of that was ever looked at, so relabelling or
  // deleting any of it cost nothing.
  const cards = board?.cards ?? [];
  check(cards.length > 0, `the board really produced cards (${cards.length})`);

  // THE LIVE ANTI-SNIPE TAX, on the one staged launch that is inside its window. This is the
  // chip a reader skims instead of the panel, and it quotes a rate the chain is charging now.
  const hotCard = cardOf(fx.hotTax);
  const hotTax = hotCard?.flags.find((f) => f.key === "launchtax");
  console.log(`  hotTax card: currentTaxBps=${hotCard?.currentTaxBps} taxBps=${hotCard?.taxBps} flags=${JSON.stringify(hotCard?.flags.map((f) => f.label))}`);
  check(!!hotCard, "the launch charging the pad's ceiling has a card");
  check((hotCard?.currentTaxBps ?? 0) > (hotCard?.taxBps ?? 0), `whose live rate really is above its base (${hotCard?.currentTaxBps} over ${hotCard?.taxBps})`);
  check(!!hotTax && hotTax.label === `${Math.round((hotCard?.currentTaxBps ?? 0) / 100)}% launch tax`, `and a chip quoting the live rate (${JSON.stringify(hotTax?.label)})`);
  check(hotTax?.level === "warn", `graded as a warning, not passed over (${hotTax?.level})`);
  check(/decaying to/.test(String(hotTax?.note)), "with a note saying it decays, so the number is not read as permanent");
  // THE CONTROL: a settled launch gets no such chip. Without this the flag could be
  // unconditional and every assertion above would still hold.
  const settled = cardOf(fx.lockV2);
  check(!!settled && settled.currentTaxBps === settled.taxBps, `CONTROL: the older launch has settled at its base (${settled?.currentTaxBps})`);
  check(!settled?.flags.some((f) => f.key === "launchtax"), "and carries no launch-tax chip at all");

  // IDENTITY IS ALWAYS STATED, and it is the one flag the roll-up must not fold in: "anon" is
  // true of very nearly every launch, and grading on it would paint the whole board amber.
  for (const c of cards) {
    const kyc = c.flags.find((f) => f.key === "kyc");
    if (!kyc) {
      check(false, `every card states identity - ${c.symbol} does not`);
      break;
    }
  }
  check(cards.every((c) => c.flags.some((f) => f.key === "kyc")), `every card carries an identity flag (${cards.length} cards)`);
  const anon = cards.find((c) => c.flags.some((f) => f.key === "kyc" && f.label === "anon"));
  check(!!anon, "at least one is the un-attested case, so the roll-up rule below is under test");
  if (anon) {
    const others = anon.flags.filter((f) => f.key !== "kyc");
    const worst = ["bad", "warn", "unknown", "ok"].find((lv) => others.some((f) => f.level === lv)) ?? "ok";
    check(anon.risk === worst, `the roll-up is the worst NON-identity flag (${anon.risk}, others: ${others.map((f) => `${f.key}:${f.level}`).join(" ")})`);
  }
  // A card whose only complaint is "anon" must not be graded amber for it.
  const cleanButAnon = cards.find((c) => c.flags.every((f) => f.key === "kyc" || f.level === "ok"));
  if (cleanButAnon) check(cleanButAnon.risk === "ok", `a launch whose only amber chip is identity still grades ok (${cleanButAnon.symbol} -> ${cleanButAnon.risk})`);

  // AND THE ORDER, which is what a reader actually sees: worst first, so the chip that costs
  // money is never below the one that does not.
  const rank = { bad: 0, warn: 1, unknown: 2, ok: 3 };
  check(
    cards.every((c) => c.flags.every((f, i) => i === 0 || rank[c.flags[i - 1].level] <= rank[f.level])),
    "every card's flags are ordered worst-first",
  );
  // Every flag says something. A chip with an empty note is a chip a reader cannot act on.
  check(cards.every((c) => c.flags.every((f) => !!f.label && !!f.note)), "and every flag carries both a label and a note");
}

// ── 9. AND THE PANEL PRINTS IT ───────────────────────────────────────────────────────
// A correct row the panel drops is still a page that lies, and nothing had ever rendered
// this component. The real ScanPanel, with the real report from the scan above.
if (lockV2) {
  const React = req("react");
  const { renderToStaticMarkup } = req("react-dom/server");
  globalThis.__SCAN_POLL__ = { data: { report: lockV2 }, error: "" };
  const { ScanPanel } = req(join(WEB, "components/ScanPanel.tsx"));
  const html = renderToStaticMarkup(React.createElement(ScanPanel, { chain: CHAIN_MAIN, address: fx.lockV2, explorer: "https://bscscan.com" }));
  const text = html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const lp = rowOf(lockV2, "lp");
  const sell = rowOf(lockV2, "tax-sell");
  check(text.includes(lp.value), `the panel prints the Liquidity value ("${lp.value}")`);
  check(text.includes(sell.value), `the panel prints the Sell tax value ("${sell.value}")`);
  check(!/not locked/.test(text), "the words 'not locked' appear nowhere on the rendered panel");
  check(!/\b0%/.test(text.split("Sell tax")[1]?.slice(0, 40) ?? ""), "and the Sell tax row does not render 0%");
  check(text.includes(`${lockV2.score.ok}/${lockV2.score.total}`), `the panel prints the score it was given (${lockV2.score.ok}/${lockV2.score.total})`);
  // Every failing row's reason has to survive into the markup: it is the only place the
  // panel explains itself, and a row rendered without it is a red tick with no sentence.
  const missing = lockV2.rows.filter((r) => r.reason && !text.includes(r.reason)).map((r) => r.key);
  check(missing.length === 0, `every row's reason reaches the markup (missing: ${missing.join(", ") || "none"})`);
  // And the row that was the whole defect is visibly a PASS, by the mark the panel uses for
  // one - not merely present with the right words in it.
  const lpRow = (html.split("<li ").find((s) => s.includes(">Liquidity</span>")) ?? "");
  check(lpRow.includes("text-up"), "the Liquidity row renders in the panel's PASS tone, not the danger tone");
  check(!lpRow.includes("text-danger"), "and carries no danger styling at all");
  // HOW MUCH OF THE PICTURE IS MISSING, on the page rather than only in the JSON. A score with
  // a shrinking denominator and no third number is the whole of the residual: this render is
  // the only thing that keeps the decision from being a field nobody prints.
  check(text.includes(`+${lockV2.score.unknown} undecided`), `the panel prints the count of checks it could not run ("+${lockV2.score.unknown} undecided")`);
}

// ── AND THE GREY ROWS REACH THE PAGE ─────────────────────────────────────────────────
// A row correctly marked `unknown` that the panel renders like a pass is the same defect one
// component later, so the two new shapes are rendered by the real ScanPanel too.
for (const [what, rep, label] of [
  ["the pre-v2Venue launch", legacy, "Sell tax"],
  ["the scan with no runtime code", noCode, "Authorities"],
]) {
  if (!rep) continue;
  const React = req("react");
  const { renderToStaticMarkup } = req("react-dom/server");
  globalThis.__SCAN_POLL__ = { data: { report: rep }, error: "" };
  const { ScanPanel } = req(join(WEB, "components/ScanPanel.tsx"));
  const html = renderToStaticMarkup(React.createElement(ScanPanel, { chain: rep.chain, address: rep.address, explorer: "" }));
  const row = html.split("<li ").find((s) => s.includes(`>${label}</span>`)) ?? "";
  check(row.includes("unknown"), `${what}: the ${label} row renders the word "unknown"`);
  check(row.includes("text-mut"), `${what}: in the panel's UNDECIDED tone`);
  check(!row.includes("text-up"), `${what}: and never in the PASS tone - a grey row must not look like a tick`);
  const shown = html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
  check(shown.includes(`${rep.score.ok}/${rep.score.total}`), `${what}: the panel prints the score it was given (${rep.score.ok}/${rep.score.total})`);
  check(shown.includes(`+${rep.score.unknown} undecided`), `${what}: beside the count of checks nobody could run (+${rep.score.unknown})`);
}

console.log(`\n${blockedFetches} off-chain fetches refused`);
if (problems.length) {
  console.error(`\n${problems.length} FAILED:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log("\nall assertions hold");
