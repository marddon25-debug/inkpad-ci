#!/usr/bin/env node
/**
 * WHAT THE MACHINE-READABLE FEEDS SAY ABOUT A LAUNCH, MEASURED AGAINST THE CHAIN.
 *
 *   pkill -f "anvil --fork-url"
 *   # PINNED, and on the one keyless ARCHIVE endpoint: a pinned fork never expires and never
 *   # throws the EIP-2935 403, so there is no staging window to race.
 *   ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
 *       --fork-block-number <head-2000> --port 8562 --silent &
 *   sleep 20
 *   MIN_CURVE_VIRTUAL_BASE=1350000000000000000 ~/.foundry/bin/forge script script/BscLockProof.s.sol --tc BscLockProof --rpc-url http://127.0.0.1:8562 \
 *       --broadcast --private-key 0xac09…ff80 --skip-simulation
 *   FORK_RPC=http://127.0.0.1:8562 node script/prove-feed-shape.mjs
 *
 * ── WHY THIS FILE EXISTS ───────────────────────────────────────────────────────────────
 * Five rounds of defects have all been the same defect: a user-facing claim that contradicts
 * the chain. Each was fixed in whichever file happened to have a proof harness. The token
 * page, the OG card, `/lock`, `/scan` and the board have all been taught that a graduated
 * bonding curve on BNB Chain trades on a PancakeSwap v2 PAIR, not a Uniswap v3 pool.
 *
 * `/api/token-info` and `/api/tokenlist` were never told. They are the surfaces an
 * AGGREGATOR reads, and an aggregator cannot see the prose caveats: it reads
 * `pool.dex`, `pool.feeTier` and `tradingVenue`, and it acts on them.
 *
 * So this harness calls the REAL `tokenInfoFor` / `buildTokenList` - the same functions
 * `app/api/token-info/route.ts` and `app/api/tokenlist/route.ts` call - against the same ten
 * staged launches `prove-scan-rows.mjs` uses, and checks every venue and liquidity claim in
 * the JSON against what the pool address itself answers.
 *
 * THE ORACLE IS THE POOL, NOT A GETTER. A v2 pair answers `getReserves()` and REVERTS on
 * `slot0()`; a v3 pool does the opposite. That is the difference an aggregator's decoder
 * runs into, so that is the difference this proof measures.
 *
 * ── AND NEITHER IS A DIRECTION ────────────────────────────────────────────────────────
 * This file used to move tokens ONE way - into the v2 pair, the way a sell moves them - and
 * then assert about BOTH directions on BOTH venues, including
 * `feeOnTransfer === false` on the v3 control "because it is not". `LaunchToken._update` is
 * asymmetric: `from == pair` is levied on EVERY venue and only `to == pair` is gated on
 * `v2Venue`, so the generalisation was false exactly where it was asserted, and the feed
 * published `feeOnTransfer: false` for a token that withholds up to `MAX_LAUNCH_TAX` on
 * every buy. A harness that ENFORCES a defect is worse than one that misses it.
 *
 * Every leg is now moved and weighed by `script/lib/taxLegs.mjs` - both directions on both
 * venues plus an ordinary transfer on the curve, through PancakeSwap's and Uniswap's own
 * routers - and nothing here is asserted about a leg that was not moved. The one that
 * matters most: `SwapRouter02.exactInputSingle` with `amountOutMinimum` set to the router's
 * OWN reported output clears its guard at zero tolerance while the buyer receives 200 bps
 * less than the number that cleared it.
 *
 * ── WHAT IS REAL AND WHAT IS INJECTED ─────────────────────────────────────────────────
 * Real: the chain (a local BNB Chain fork), `lib/server/tokenInfo.ts`, `lib/server/read.ts`,
 * `lib/server/client.ts`, `lib/chains.ts`, `components/SafetyPanel.tsx`, all stripped by the
 * app's own sucrase. Injected: the deployment JSON in the shape `DeployMainnet.s.sol` writes,
 * pointed at the fork, plus a stub for `server-only`. NOTHING in `web/` is modified.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil, and it signs nothing.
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
const ZERO = "0x0000000000000000000000000000000000000000";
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
for (const k of ["launchpad", "graduator", "v3Locker", "v2Locker", "lockV2", "lockV2Pair", "burnV2", "youngV2", "lockV3", "lockV3Pool", "burnV3Lp", "lockYoungV3", "burnYoungV3"]) {
  if (!fx[k]) die(`${fxPath} has no "${k}" - re-run script/BscLockProof.s.sol`);
}

const viem = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const { createPublicClient, http, parseAbi } = viem;
/// The signing accounts are anvil #0 and #1 and live in `script/lib/taxLegs.mjs`, with the
/// wei measurements they are used for. Nothing in this file signs anything.
const forkChain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain: forkChain, transport: http(RPC) });

const bal = await pub.getBalance({ address: ANVIL_0 });
if (bal < 1000n * 10n ** 18n) die(`${RPC} is not a local anvil fork (anvil #0 holds ${bal} wei) - refusing to run`);

// ── 2. THE ORACLE: ask the POOL ADDRESS what protocol it is ──────────────────────────
// This is the whole point. `pool.dex` and `pool.feeTier` are read by a decoder, and a
// decoder finds out which protocol an address is by calling it. A Uniswap-v2 / PancakeSwap
// pair answers `getReserves()` and has no `slot0()`; a Uniswap-v3 pool answers `slot0()`
// and `fee()` and has no `getReserves()`. Nothing else in this file decides the venue.
const v2PairAbi = parseAbi([
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function token0() view returns (address)",
  "function totalSupply() view returns (uint256)",
]);
const v3PoolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 obsIdx, uint16 obsCard, uint16 obsCardNext, uint32 feeProtocol, bool unlocked)",
  "function fee() view returns (uint24)",
]);
const padAbi = parseAbi([
  "function MEME_TAX_CAP() view returns (uint16)",
  "function UTILITY_TAX_CAP() view returns (uint16)",
  "function MAX_LAUNCH_TAX() view returns (uint16)",
  "function router() view returns (address)",
]);
const tokenAbi = parseAbi([
  "function v2Venue() view returns (bool)",
  "function currentTaxBps() view returns (uint16)",
  "function baseTaxBps() view returns (uint16)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
]);

const call = (address, abi, functionName, args = []) =>
  pub.readContract({ address, abi, functionName, args }).then((v) => ({ ok: true, v }), () => ({ ok: false, v: null }));

/** "v2" | "v3" | "neither" - decided only by which call the address answers. */
async function protocolOf(pool) {
  if (!pool || pool === ZERO) return "none";
  const [res, s0] = await Promise.all([call(pool, v2PairAbi, "getReserves"), call(pool, v3PoolAbi, "slot0")]);
  if (res.ok && !s0.ok) return "v2";
  if (s0.ok && !res.ok) return "v3";
  return "neither";
}

const padRouter = (await call(fx.launchpad, padAbi, "router")).v ?? ZERO;
const memeCap = Number((await call(fx.launchpad, padAbi, "MEME_TAX_CAP")).v ?? 0);
const utilCap = Number((await call(fx.launchpad, padAbi, "UTILITY_TAX_CAP")).v ?? 0);
const maxLaunchTax = Number((await call(fx.launchpad, padAbi, "MAX_LAUNCH_TAX")).v ?? 0);

const forkBlock = await (async () => {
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

const VENUE = {
  lockV2: await protocolOf(fx.lockV2Pair),
  burnV2: await protocolOf(fx.burnV2Pair),
  youngV2: await protocolOf(fx.youngV2Pair),
  lockV3: await protocolOf(fx.lockV3Pool),
  burnV3Lp: await protocolOf(fx.burnV3LpPool),
  burnYoungV3: await protocolOf(fx.burnYoungV3Pool),
};
const v2VenueFlag = {
  lockV2: (await call(fx.lockV2, tokenAbi, "v2Venue")).v,
  youngV2: (await call(fx.youngV2, tokenAbi, "v2Venue")).v,
  lockV3: (await call(fx.lockV3, tokenAbi, "v2Venue")).v,
};
const chainTax = {
  lockV2: Number((await call(fx.lockV2, tokenAbi, "currentTaxBps")).v ?? -1),
  lockV3: Number((await call(fx.lockV3, tokenAbi, "currentTaxBps")).v ?? -1),
};

console.log(`fork ${RPC}   pad ${fx.launchpad}   fromBlock ${forkBlock}`);
console.log(`pad caps: meme ${memeCap} bps, utility ${utilCap} bps, MAX_LAUNCH_TAX ${maxLaunchTax} bps`);
console.log("\nthe chain, asked what each published pool address IS:");
console.log(`  graduated v2 LOCK  pool ${fx.lockV2Pair} -> ${VENUE.lockV2}   token.v2Venue=${v2VenueFlag.lockV2}  currentTaxBps=${chainTax.lockV2}`);
console.log(`  graduated v2 BURN  pool ${fx.burnV2Pair} -> ${VENUE.burnV2}`);
console.log(`  bonding v2 curve   pool ${fx.youngV2Pair} -> ${VENUE.youngV2}   token.v2Venue=${v2VenueFlag.youngV2}`);
console.log(`  V3LP control       pool ${fx.lockV3Pool} -> ${VENUE.lockV3}   token.v2Venue=${v2VenueFlag.lockV3}  currentTaxBps=${chainTax.lockV3}`);
console.log(`  V3LP burn control  pool ${fx.burnV3LpPool} -> ${VENUE.burnV3Lp}`);
console.log(`  bonding v3 curve   pool ${fx.burnYoungV3Pool} -> ${VENUE.burnYoungV3}`);

// ── 2b. EVERY LEG THE FEED MAKES A CLAIM ABOUT, PRICED IN WEI ────────────────────────
// `tax.feeOnTransfer` decides what a router must DO, so it is measured rather than read off
// a getter. This section used to move tokens ONE way - into the v2 pair, the way a sell
// moves them - and the assertions below generalised that single measurement to both
// directions on both venues. `LaunchToken._update` is asymmetric (`from == pair` is levied
// on EVERY venue, only `to == pair` is gated on `v2Venue`), so the generalisation asserted
// `feeOnTransfer === false` for a v3 launch that withholds on every buy: the harness did not
// merely miss the defect, it ENFORCED it.
//
// Both directions on both venues are moved now, plus an ordinary transfer of a token still
// on the curve, by `script/lib/taxLegs.mjs` - shared with `prove-scan-rows.mjs`, which had
// the same one-direction shape. Nothing below is asserted about a leg that was not moved,
// and a leg that could not be moved is `ran: false` and fails rather than passing quietly.
const { measureTaxLegs } = await import(`file://${join(here, "lib/taxLegs.mjs")}`);
const { legs: LEG } = await measureTaxLegs({ web: WEB, rpc: RPC, fx });
const measuredSellBps = LEG.v2Sell.ran ? LEG.v2Sell.bps : -1;

// ── 3. the app, loaded with the app's own toolchain ──────────────────────────────────
const scratch = mkdtempSync(join(tmpdir(), "feedproof-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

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

const CHAIN_MAIN = "bsc-mainnet";
writeFileSync(join(scratch, "chain-main.json"), JSON.stringify(chainJson(CHAIN_MAIN, 56, { curveGraduator: fx.graduator }), null, 2));
writeFileSync(join(scratch, "server-only.js"), "module.exports = {};\n");
process.env.NEXT_PUBLIC_CHAINS = CHAIN_MAIN;

// ── 4. THE OFF-CHAIN SOURCES ARE REFUSED ─────────────────────────────────────────────
// Sourcify is a third party and is not the subject of this proof. An unreachable Sourcify
// must leave `verified.source` null - "not checked" - never `false` and never `true`.
const realFetch = globalThis.fetch;
let blockedFetches = 0;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : (input?.url ?? String(input));
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url)) return realFetch(input, init);
  blockedFetches++;
  return Promise.reject(new Error(`prove-feed-shape refuses off-chain fetch: ${url}`));
};

const req = createRequire(join(WEB, "package.json"));
const { transform } = req("sucrase");
req("pirates").addHook(
  (code, filePath) =>
    transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", filePath }).code,
  { exts: [".ts", ".tsx"], ignoreNodeModules: true },
);

const Module = req("node:module");
const tsconfig = req(join(WEB, "tsconfig.json"));
const aliasRoot = resolve(WEB, (tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*").replace(/\/\*$/, ""));
const resolveFilename = Module._resolveFilename;
const SUBSTITUTE = { "./generated/base.json": join(scratch, "chain-main.json") };
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === "server-only") return join(scratch, "server-only.js");
  if (parent?.filename?.endsWith(join("lib", "chains.ts")) && SUBSTITUTE[request]) return SUBSTITUTE[request];
  return resolveFilename.call(this, request.startsWith("@/") ? join(aliasRoot, request.slice(2)) : request, parent, ...rest);
};

const { tokenInfoFor, tokenInfoList, buildTokenList, toListToken, validateTokenList } = req(join(WEB, "lib/server/tokenInfo.ts"));
if (typeof tokenInfoFor !== "function") die("web/lib/server/tokenInfo.ts did not export tokenInfoFor");
const { CHAINS } = req(join(WEB, "lib/chains.ts"));
if (!CHAINS.some((c) => c.key === CHAIN_MAIN)) die(`lib/chains.ts is not serving the fork chain (it has: ${CHAINS.map((c) => c.key).join(", ")})`);
const cfg = CHAINS.find((c) => c.key === CHAIN_MAIN);

// ── 5. the feed records ──────────────────────────────────────────────────────────────
async function feed(title, token) {
  console.log(`\n──────── ${title}`);
  console.log(`  GET /api/token-info?chain=${CHAIN_MAIN}&address=${token}`);
  const info = await tokenInfoFor(CHAIN_MAIN, token).catch((e) => {
    console.log(`  ERROR: ${e?.shortMessage ?? e?.message ?? String(e)}`);
    return null;
  });
  if (!info) return null;
  console.log(`  tradingVenue=${JSON.stringify(info.tradingVenue)}  pool.dex=${JSON.stringify(info.pool.dex)}  pool.dexLabel=${JSON.stringify(info.pool.dexLabel)}`);
  console.log(`  pool.address=${info.pool.address}  pool.feeTier=${info.pool.feeTier}  pool.active=${info.pool.active}`);
  console.log(`  tax=${JSON.stringify(info.tax)}`);
  console.log(`  tags=${JSON.stringify(info.tags)}`);
  return info;
}

const iLockV2 = await feed("A GRADUATED v2 CURVE, LOCKED - what an aggregator is told", fx.lockV2);
const iBurnV2 = await feed("A GRADUATED v2 CURVE, BURNED", fx.burnV2);
const iYoungV2 = await feed("A BONDING CURVE, LOCK, v2-bound - no LP exists anywhere yet", fx.youngV2);
const iYoungV3Burn = await feed("A BONDING CURVE, BURN, v3-bound - nothing is burned yet either", fx.burnYoungV3);
const iLockV3 = await feed("CONTROL: a V3LP launch, LOCKED - a real Uniswap v3 pool", fx.lockV3);
const iBurnV3 = await feed("CONTROL: a V3LP launch, BURNED", fx.burnV3Lp);

// ── 6. WHAT HAS TO BE TRUE ───────────────────────────────────────────────────────────
console.log("\n──────── assertions");

// The setup is the one that matters, stated before anything is judged on it.
check(VENUE.lockV2 === "v2", `THE SETUP: the pool this launch publishes answers getReserves() and has no slot0() - it is a ${VENUE.lockV2} pair`);
check(VENUE.burnV2 === "v2", `the graduated BURN publishes a ${VENUE.burnV2} pair too`);
check(VENUE.youngV2 === "v2", `and so does the curve that has not migrated yet - the pair is created at launch (${VENUE.youngV2})`);
check(VENUE.lockV3 === "v3", `THE CONTROL: the V3LP launch's pool answers slot0() and has no getReserves() - it is a ${VENUE.lockV3} pool`);
check(VENUE.burnYoungV3 === "v3", `and a v3-bound curve's pre-created pool is a real v3 pool (${VENUE.burnYoungV3})`);
check(v2VenueFlag.lockV2 === true, "the graduated token itself reports the v2 venue, which is what LaunchToken._update branches on");
check(v2VenueFlag.youngV2 === false, "the bonding curve has NOT raised it yet - setV2Pair is the last statement of the migration");
check(v2VenueFlag.lockV3 === false, "and the V3LP control never raises it");

// ── the venue a machine reads ────────────────────────────────────────────────────────
for (const [what, info, want, label] of [
  ["the graduated v2 LOCK", iLockV2, "v2", VENUE.lockV2],
  ["the graduated v2 BURN", iBurnV2, "v2", VENUE.burnV2],
]) {
  check(!!info, `${what} has a feed record`);
  if (!info) continue;
  check(info.tradingVenue !== "uniswap-v3", `${what}: tradingVenue does not claim uniswap-v3 for a ${label} pair (it says "${info.tradingVenue}")`);
  check(!/v3/i.test(info.pool.dex), `${what}: pool.dex does not claim a v3 protocol (it says "${info.pool.dex}")`);
  check(/v2/i.test(info.pool.dex), `${what}: pool.dex names the v2 venue (it says "${info.pool.dex}")`);
  check(!/v3/i.test(info.pool.dexLabel), `${what}: pool.dexLabel does not print "Uniswap v3" over a PancakeSwap pair (it says "${info.pool.dexLabel}")`);
  check(info.pool.feeTier !== cfg.feeTier, `${what}: pool.feeTier does not hand out the chain's v3 fee tier (${cfg.feeTier}) for a pair that has no tiers (it says ${info.pool.feeTier})`);
  check(info.pool.address.toLowerCase() === String(what === "the graduated v2 LOCK" ? fx.lockV2Pair : fx.burnV2Pair).toLowerCase(), `${what}: and the address it publishes is the pair itself`);
  check(info.pool.active === true, `${what}: the pool is reported live, because it is`);
  // THE FIELD THAT DECIDES WHAT A ROUTER MUST DO.
  check(info.tax.feeOnTransfer === true, `${what}: the feed warns that this token is fee-on-transfer`);
  check(info.tax.feeOnTransferLegs === "both", `${what}: and says BOTH legs are levied, which is what a v2 pair does (it says "${info.tax.feeOnTransferLegs}")`);
  check(info.tags.includes("fee-on-transfer"), `${what}: and tags it, for a consumer that reads tags (${JSON.stringify(info.tags)})`);
}

// ── BOTH v2 LEGS, EACH ONE MOVED ─────────────────────────────────────────────────────
check(LEG.v2Sell.ran, `the v2 SELL leg was actually moved${LEG.v2Sell.ran ? "" : `: ${LEG.v2Sell.why}`}`);
check(LEG.v2Sell.ran && LEG.v2Sell.withheld > 0n, `THE EXIT REALLY IS TAXED: a transfer into the pair was docked ${measuredSellBps} bps`);
check(LEG.v2Buy.ran, `the v2 BUY leg was actually moved too, through PancakeSwap's own router${LEG.v2Buy.ran ? "" : `: ${LEG.v2Buy.why}`}`);
check(LEG.v2Buy.ran && LEG.v2Buy.withheld > 0n, `AND SO IS THE ENTRY: a buy out of the pair was docked ${LEG.v2Buy.bps} bps, so "both legs" is measured and not inferred from the one above`);
check(LEG.v2Buy.ran && LEG.v2Buy.exact, `withheld to the wei at the token's own rate (${LEG.v2Buy.withheld} vs currentTaxBps -> ${LEG.v2Buy.expected})`);
check(LEG.v2Buy.ran && LEG.v2Buy.guardCleared, `while PancakeSwap's PLAIN swapExactETHForTokens cleared its own amountOutMin at ZERO tolerance (it was set to the router's own quote, ${LEG.v2Buy.guard})`);
check(LEG.v2PlainSell.ran && LEG.v2PlainSell.reverted, `and the plain SELL entry point is the one that does not clear (${LEG.v2PlainSell.reason || "it did not revert"})`);
if (iLockV2) {
  check(iLockV2.tax.currentBps === chainTax.lockV2, `and the feed publishes the rate the token itself charges (${iLockV2.tax.currentBps} vs the chain's ${chainTax.lockV2} bps)`);
  check(iLockV2.tax.currentBps === measuredSellBps, `which is the rate that was actually withheld (${iLockV2.tax.currentBps} vs the measured ${measuredSellBps} bps)`);
  check(iLockV2.tax.currentBps === LEG.v2Buy.bps, `on the buy leg as well (${iLockV2.tax.currentBps} vs the measured ${LEG.v2Buy.bps} bps)`);
}

// ── the venue claim that is TRUE must survive ────────────────────────────────────────
for (const [what, info] of [["the V3LP LOCK control", iLockV3], ["the V3LP BURN control", iBurnV3]]) {
  check(!!info, `${what} has a feed record`);
  if (!info) continue;
  check(info.tradingVenue === "uniswap-v3", `${what}: still says uniswap-v3, because it is one (${info.tradingVenue})`);
  check(info.pool.dex === "uniswap-v3", `${what}: pool.dex is unchanged (${info.pool.dex})`);
  check(info.pool.dexLabel === cfg.dex, `${what}: and so is the human label (${info.pool.dexLabel})`);
  check(info.pool.feeTier === cfg.feeTier, `${what}: and a real v3 pool keeps its fee tier (${info.pool.feeTier})`);
  // THE ASSERTION THAT USED TO ENFORCE THE DEFECT. It read "and it is NOT flagged
  // fee-on-transfer, because it is not", justified by "a v3 pool CANNOT be paid short - a
  // levy on the leg into it would revert every sell". The premise is true and the conclusion
  // does not follow: the leg INTO the pool is untaxed, the leg OUT of it is levied on every
  // venue (LaunchToken.sol:221), and the second is the one a BUYER is on. Making the field
  // correct produced five failures against the old text, which is the shape of a harness
  // that measured one direction and asserted about both.
  check(info.tax.feeOnTransfer === true, `${what}: IS flagged fee-on-transfer, because the buy leg out of a v3 pool is levied like any other venue`);
  check(info.tax.feeOnTransferLegs === "buy", `${what}: and the feed names the ONE leg that is levied, so a consumer that can discount an exact-in quote is not told to refuse the route (it says "${info.tax.feeOnTransferLegs}")`);
  check(info.tags.includes("fee-on-transfer"), `${what}: and tags it, because a tag reader is exactly the consumer that cannot read the legs field (${JSON.stringify(info.tags)})`);
}
if (iLockV3) check(iLockV3.tax.currentBps === chainTax.lockV3, `the v3 control's rate is the token's own too (${iLockV3.tax.currentBps} vs ${chainTax.lockV3} bps)`);

// ── BOTH v3 LEGS, EACH ONE MOVED, THROUGH UNISWAP'S OWN ROUTER ───────────────────────
// The evidence the field is published on. The buy leg is not "a transfer out of a pool" in
// the abstract: it is `SwapRouter02.exactInputSingle`, the entry point an aggregator uses,
// with `amountOutMinimum` set to the router's OWN reported output - the strictest slippage
// guard the interface can express. It clears, and the buyer is still short.
check(LEG.v3Buy.ran, `the v3 BUY leg was actually moved${LEG.v3Buy.ran ? "" : `: ${LEG.v3Buy.why}`}`);
check(LEG.v3Buy.ran && LEG.v3Buy.withheld > 0n, `A v3 BUY IS TAXED: the pool reported sending ${LEG.v3Buy.gross} and the buyer received ${LEG.v3Buy.arrived}, ${LEG.v3Buy.bps} bps short`);
check(LEG.v3Buy.ran && LEG.v3Buy.exact, `withheld to the wei at the token's own rate (${LEG.v3Buy.withheld} vs currentTaxBps -> ${LEG.v3Buy.expected})`);
check(LEG.v3Buy.ran && LEG.v3Buy.guardCleared, `AND THE SLIPPAGE GUARD PASSED ANYWAY: amountOutMinimum was the router's own quote (${LEG.v3Buy.guard}) and exactInputSingle SUCCEEDED, so nothing on the route reverts, warns or logs`);
check(LEG.v3Buy.ran && LEG.v3Buy.arrived < LEG.v3Buy.guard, `which is the whole finding: the guard cleared a number the recipient never received (${LEG.v3Buy.arrived} < ${LEG.v3Buy.guard})`);
check(LEG.v3Sell.ran, `the v3 SELL leg was moved as well, so "buy" is a measurement and not the absence of one${LEG.v3Sell.ran ? "" : `: ${LEG.v3Sell.why}`}`);
check(LEG.v3Sell.ran && LEG.v3Sell.withheld === 0n, `and it really is exact: the pool was credited every wei of the ${LEG.v3Sell.gross} sent (${LEG.v3Sell.bps} bps), which is why the feed says "buy" and not "both"`);
if (iLockV3) check(iLockV3.tax.currentBps === LEG.v3Buy.bps, `the rate the feed publishes for the v3 launch is the rate its buyer paid (${iLockV3.tax.currentBps} vs the measured ${LEG.v3Buy.bps} bps)`);

// ── the LP tags, which are claims about a thing that may not exist ───────────────────
// A bonding curve that has not migrated has NO LP position anywhere: the supply sits on the
// curve in the launchpad. `lp-locked` on it is a claim about a pool that does not exist, and
// `lp-burned` is worse - it is the reassuring one. The token list turns these into
// "Liquidity pool tokens timelocked" / "burned", rendered in wallets with no tense at all.
for (const [what, info] of [["the v2-bound LOCK curve", iYoungV2], ["the v3-bound BURN curve", iYoungV3Burn]]) {
  check(!!info, `${what} has a feed record`);
  if (!info) continue;
  check(info.tradingVenue === "bonding-curve", `${what}: tradingVenue is the curve (${info.tradingVenue})`);
  check(info.pool.active === false, `${what}: and the feed already knows there is no live pool`);
  check(!info.tags.includes("lp-locked"), `${what}: the feed does not tag a non-existent LP "lp-locked" (tags: ${JSON.stringify(info.tags)})`);
  check(!info.tags.includes("lp-burned"), `${what}: nor "lp-burned" (tags: ${JSON.stringify(info.tags)})`);
  check(info.tags.some((g) => /at-grad$/.test(g)), `${what}: it states the disposition in the tense it is true in (${JSON.stringify(info.tags)})`);
  check(info.tax.feeOnTransfer === false, `${what}: and it is not fee-on-transfer yet, because LaunchToken.pair is still address(0) and _update cannot fire`);
  check(info.tax.feeOnTransferLegs === "none", `${what}: no leg is levied (it says "${info.tax.feeOnTransferLegs}")`);
  const entry = toListToken(info);
  check(!!entry, `${what}: it is representable as a token-list entry`);
  check(!(entry.tags ?? []).includes("lplocked"), `${what}: and the token list does not publish "lplocked" either (${JSON.stringify(entry.tags ?? [])})`);
  check(!(entry.tags ?? []).includes("lpburned"), `${what}: nor "lpburned"`);
}

// "none" is a claim about a transfer, so a transfer is what proves it: a token still on the
// curve, moved between two accounts that are neither the venue nor exempt.
check(LEG.curve.ran, `an ordinary transfer of a curve token was actually made${LEG.curve.ran ? "" : `: ${LEG.curve.why}`}`);
check(LEG.curve.ran && LEG.curve.pairIsZero, "the curve token's own pair() is still address(0), which is the condition _update branches on");
check(LEG.curve.ran && LEG.curve.withheld === 0n, `and every wei of the ${LEG.curve.gross} sent arrived (${LEG.curve.bps} bps), so "none" is measured too`);

// A graduated launch DOES have an LP, and the tag is true there. It must survive.
if (iBurnV2) check(iBurnV2.tags.includes("lp-burned"), `a graduated BURN really is burned, and still says so (${JSON.stringify(iBurnV2.tags)})`);
if (iLockV2) check(iLockV2.tags.includes("lp-locked"), `a graduated LOCK really is locked, and still says so (${JSON.stringify(iLockV2.tags)})`);

// ── the token list a wallet imports ──────────────────────────────────────────────────
{
  const all = await tokenInfoList(CHAIN_MAIN);
  const list = buildTokenList(all);
  const bad = validateTokenList(list);
  check(bad.length === 0, `the assembled token list still validates against the schema (${bad.slice(0, 2).join("; ") || "clean"})`);
  const byAddr = (a) => list.tokens.find((t) => t.address.toLowerCase() === String(a).toLowerCase());
  const e2 = byAddr(fx.lockV2);
  check(!!e2, "the graduated v2 LOCK is in the list a wallet imports");
  if (e2) {
    check(!/v3/i.test(String(e2.extensions?.dex ?? "")), `and its extensions.dex does not say v3 (it says "${e2.extensions?.dex}")`);
    check(e2.extensions?.graduated === true, "while still reporting that it HAS graduated");
    check(e2.extensions?.feeOnTransfer === true, "and a wallet importing this list is told the swap needs the fee-on-transfer entry point");
    check(e2.extensions?.feeOnTransferLegs === "both", `naming both legs, which is the one that needs those entry points (${e2.extensions?.feeOnTransferLegs})`);
    check((e2.tags ?? []).includes("fot"), `with the tag to match (${JSON.stringify(e2.tags ?? [])})`);
    check(!!list.tags?.fot, "and the list DEFINES that tag, or the whole list is invalid");
    // The tag is one word in a wallet chip and covers both venues, so its DESCRIPTION is the
    // only place the v3 half can be stated. It used to say only that a plain swap reverts,
    // which is the v2 half; on v3 the plain swap succeeds and quietly pays short, and a
    // reader told only about reverts concludes a successful swap was a safe one.
    check(/credited short/.test(list.tags?.fot?.description ?? ""), `and that definition states the silent case, not only the loud one ("${list.tags?.fot?.description}")`);
    check(/^[ \w.,:]{1,200}$/.test(list.tags?.fot?.description ?? ""), "while staying inside the schema's description pattern");
  }
  const e3 = byAddr(fx.lockV3);
  check(!!e3 && e3.extensions?.dex === "uniswap-v3", `THE CONTROL: the V3LP launch still publishes dex "uniswap-v3" (${e3?.extensions?.dex})`);
  check(!!e3 && e3.extensions?.feeOnTransfer === true, "and IS flagged fee-on-transfer, because its buyers are levied on every route");
  check(!!e3 && e3.extensions?.feeOnTransferLegs === "buy", `with the leg named, so the remedy is a discounted quote rather than a refused route (${e3?.extensions?.feeOnTransferLegs})`);
  check((e3?.tags ?? []).includes("fot"), `and the tag a wallet renders (${JSON.stringify(e3?.tags ?? [])})`);
  const ec = byAddr(fx.youngV2);
  check(!!ec && ec.extensions?.feeOnTransfer === false && ec.extensions?.feeOnTransferLegs === "none", `a curve that has not migrated is neither (${ec?.extensions?.feeOnTransfer}/${ec?.extensions?.feeOnTransferLegs})`);
  check(!(ec?.tags ?? []).includes("fot"), `nor tagged one (${JSON.stringify(ec?.tags ?? [])})`);
  const ey = byAddr(fx.youngV2);
  check(!!ey && ey.extensions?.graduated === false, `a bonding curve is still reported not graduated (${ey?.extensions?.graduated})`);
}

// ── the sanity limit: an unread check is never a pass ────────────────────────────────
check(blockedFetches > 0, `the off-chain sources really were refused (${blockedFetches} calls blocked)`);
for (const [what, info] of [["the graduated v2 LOCK", iLockV2], ["the V3LP control", iLockV3]]) {
  if (!info) continue;
  check(info.verified.source !== true, `${what}: an unreachable Sourcify is never "verified"`);
}

// ── 7. THE SAME NUMBER, ON THE PAGE A BUYER READS ────────────────────────────────────
// `components/SafetyPanel.tsx` prints ONE tax number and scores a row on it: `t.taxBps`,
// the STEADY rate. The pad's own constants say a launch may carry an anti-snipe tax up to
// MAX_LAUNCH_TAX on top of a base at the category cap, and `read.ts` already carries the
// live rate as `currentTaxBps` - the value every OTHER surface quotes. Read the caps off
// the deployed pad rather than asserting them, then render the real component.
{
  const React = req("react");
  const { renderToStaticMarkup } = req("react-dom/server");
  const { SafetyPanel } = req(join(WEB, "components/SafetyPanel.tsx"));
  check(memeCap > 0 && maxLaunchTax > memeCap, `THE SHAPE IS ONE THE PAD PERMITS: base <= ${memeCap} bps, launch tax up to ${maxLaunchTax} bps`);
  const base = {
    address: fx.lockV2, name: "T", symbol: "T", creator: fx.creator, mode: "CURVE", graduated: true,
    category: "meme", taxBps: memeCap, launchTaxBps: maxLaunchTax,
    launchTaxLeftSec: 3600, launchTaxVolumeLeft: 0, lpMode: "burn", lockUnlockTime: 0,
    devHoldsBps: 100, kyc: true, gradV2: true,
  };
  const flat = (t) => renderToStaticMarkup(React.createElement(SafetyPanel, { t }))
    .replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");

  // THE WINDOW IS OPEN: the token is charging the pad's ceiling and settles at the cap.
  const hot = flat({ ...base, currentTaxBps: maxLaunchTax });
  const live = (maxLaunchTax / 100).toFixed(2);
  console.log(`\n  SafetyPanel @ base ${memeCap} bps / live ${maxLaunchTax} bps ->`, hot.match(/Tax [^ ]+ ?[a-z]*/)?.[0], hot.match(/\d\/\d/)?.[0]);
  check(hot.includes(`${live}% now`), `the Safety panel prints the rate a trade actually pays right now (${live}% now)`);
  check(/stepping down to/.test(hot), "and says it steps down, so the number is not read as permanent");
  check(!hot.includes("6/6"), `a launch charging ${live}% does not score a clean sweep (${hot.match(/\d\/\d/)?.[0]})`);

  // THE CONTROL: the window has closed. The panel must go straight back to the base rate,
  // with no "now" and no lost point - an over-correction is its own false alarm.
  const cool = flat({ ...base, currentTaxBps: memeCap });
  console.log(`  SafetyPanel @ base ${memeCap} bps / live ${memeCap} bps    ->`, cool.match(/Tax [^ ]+ ?[a-z]*/)?.[0], cool.match(/\d\/\d/)?.[0]);
  check(cool.includes(`${(memeCap / 100).toFixed(2)}%`) && !/ now/.test(cool), "a decayed launch tax is back to the plain base rate");
  check(cool.includes("6/6"), `and scores every row again (${cool.match(/\d\/\d/)?.[0]})`);
  // An unread rate must never READ as a discount: 0 means "not read", and the base is the floor.
  const unread = flat({ ...base, currentTaxBps: 0 });
  check(unread.includes(`${(memeCap / 100).toFixed(2)}%`), "an unread currentTaxBps falls back to the base rate, never to 0%");
}

// ── 8. THE MARKET PAYLOAD, PRODUCED BY THE PRODUCER ──────────────────────────────────
//
// This section used to end with the word "OPEN FINDING" and four `console.log`s. It measured
// the defect exactly and asserted nothing about it, and it stayed that way after the fix
// landed - so `MarketData.unread`, the field the fix ADDED, could be deleted wholesale with
// every harness in this directory green. `prove-tax-row.mjs` covers the same ground by
// hand-building `md({ unread: [...] })`, which proves the two components read a field somebody
// set. Nothing ran the code that SETS it.
//
// So this is the producer half, and it is the real one: `marketData()` against the fork, on a
// chain whose `lib/chains.ts` entry configures no Blockscout ("No public Blockscout instance
// for BSC") - which is why every holder figure here was 0 for every launch on the chain the
// v2 graduation venue lives on. `HoldersPanel` guarded on the falsy value and rendered "-";
// the six-stat header called `fmtCompact(0)` and rendered "0". One page, one question, two
// answers, and the wrong one in the biggest type.
{
  const { marketData } = req(join(WEB, "lib/server/marketdata.ts"));
  const { getTrades, getToken } = req(join(WEB, "lib/server/read.ts"));
  const { fmtCompact } = req(join(WEB, "lib/format.ts"));
  const { UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_TRADES, UNREAD_QUOTE_USD, isUnread } = req(join(WEB, "lib/unread.ts"));
  const { MarketStat } = req(join(WEB, "components/MarketStat.tsx"));
  const { HoldersPanel } = req(join(WEB, "components/HoldersPanel.tsx"));
  const React = req("react");
  const { renderToStaticMarkup } = req("react-dom/server");

  const creatorBal = await pub.readContract({ address: fx.lockV2, abi: tokenAbi, functionName: "balanceOf", args: [fx.creator] });
  const md = await marketData(CHAIN_MAIN, fx.lockV2).catch((e) => ({ error: String(e?.message ?? e) }));
  console.log("\n──────── the market payload for a graduated v2 launch, from lib/server/marketdata.ts");
  console.log(`  lib/chains.ts configures no Blockscout for ${CHAIN_MAIN}: ${!cfg.blockscout}`);
  console.log(`  the chain says the creator alone holds ${creatorBal} of ${fx.lockV2}, so holders >= 1`);
  console.log(`  marketData -> holders=${md?.holders} liquidityBase=${md?.liquidityBase} txns24h=${md?.txns24h} unread=${JSON.stringify(md?.unread)}`);

  check(!md.error, `the payload is produced at all (${md.error ?? "ok"})`);
  check(Array.isArray(md.unread), "and it carries an `unread` list");

  // ── HOLDERS: the chain has no index, so the figure is unobtainable, not zero.
  check(!cfg.blockscout, "THE SETUP: this chain config has no holder index at all");
  check(creatorBal > 0n, `and the chain proves at least one wallet holds this token (${creatorBal})`);
  check(md.holders === 0, `the producer's holder count is the sentinel 0 (${md.holders}) - which is why the flag has to exist`);
  check(isUnread(md, UNREAD_HOLDERS), `and the producer NAMES the source that cannot answer (${JSON.stringify(md.unread)})`);

  // ── LIQUIDITY: THE CONTROL. A pool that DID read must not be swept up with it, or the
  // flag degrades into "this chain is unreliable" and every figure on the page goes grey.
  check(md.liquidityBase > 0, `CONTROL: the graduated pair's reserves DID read (${md.liquidityBase} ${md.quoteSymbol})`);
  check(!isUnread(md, UNREAD_LIQUIDITY), "so nothing is flagged for them");

  // ── TRADES: the rule re-derived from the chain rather than read back off the module.
  // marketdata.ts calls the sweep unread only when the LAUNCH RECORD proves it must have
  // found something (quote collected, or the curve filled). Both halves are read here
  // independently, so this asserts the RULE and not the module's opinion of itself.
  const summary = await getToken(CHAIN_MAIN, fx.lockV2).catch(() => null);
  const trades = await getTrades(CHAIN_MAIN, fx.lockV2).catch(() => []);
  const mustHaveTraded = !!summary && (summary.realBase > 0 || summary.graduated);
  const expectTradesUnread = trades.length === 0 && mustHaveTraded;
  console.log(`  the sweep returned ${trades.length} trades; the launch record says it must have found some: ${mustHaveTraded}`);
  check(
    isUnread(md, UNREAD_TRADES) === expectTradesUnread,
    `the trade sweep is flagged exactly when an empty result contradicts the launch record (flagged ${isUnread(md, UNREAD_TRADES)}, contradiction ${expectTradesUnread})`,
  );

  // ── THE USD REFERENCE, which is orthogonal to all three: this harness refuses CoinGecko,
  // so every dollar figure in the payload is a multiple of ./server/prices' anchor.
  //
  // These four are about `MarketData`, which HAS an `unread` channel and uses it. They were
  // for three rounds the only USD assertions in this file, and that was the gap: this file
  // exists to guard `/api/token-info` and `/api/tokenlist`, the payloads with no such channel
  // and no prose. Section 8b is that assertion. This is the one layer down.
  check(blockedFetches > 0, "THE SETUP: the USD reference really is unreachable in this run");
  check(md.quoteUsd > 0, `the payload still converts at a ${md.quoteSymbol} rate (${md.quoteUsd})`);
  check(isUnread(md, UNREAD_QUOTE_USD), "and says the rate is not a market reading");
  check(md.mcapBase > 0, `with the market cap in quote units beside it to fall back to (${md.mcapBase})`);

  // ── AND THE TWO SURFACES, rendered off THIS payload rather than a literal. The defect was
  // never in either component: it was that they disagreed about one number on one page.
  const unesc = (h) => h.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const headerHolders = unesc(renderToStaticMarkup(React.createElement(MarketStat, { label: "Holders", market: md, source: UNREAD_HOLDERS, read: (m) => fmtCompact(m.holders) })));
  const panel = unesc(renderToStaticMarkup(React.createElement(HoldersPanel, { market: md })));
  console.log(`  header stat -> ${headerHolders.includes(">-<") ? '"-"' : headerHolders.replace(/<[^>]+>/g, "").trim()}`);
  check(!/>0</.test(headerHolders), "the header does not print 0 holders for a token that has holders");
  check(headerHolders.includes(">-<"), "it prints the dash");
  check(headerHolders.includes(UNREAD_HOLDERS), "with the reason on it, in the shared vocabulary");
  check(!/>0</.test(panel), "and the panel below it still prints no zero either");
  check(panel.includes(UNREAD_HOLDERS), "naming the same source, so the page gives ONE answer");
}

// ── 8b. THE ASSERTION THIS FILE EXISTS FOR AND DID NOT HAVE ──────────────────────────
//
// This harness was written because "an aggregator cannot see the prose caveats". It then
// carried exactly one USD assertion - `md.quoteUsd > 0` - which says an anchor-derived figure
// is PRESENT, not that it is DISCLOSED, and which is about `MarketData` rather than about the
// two payloads named in this file's own header. So the surface it was built to guard shipped
// this, measured on this fork with CoinGecko refused at the resolver, in one second:
//
//     /api/token/.../market   quoteUsd 600   mcapUsd 28991.92   unread [..., "the quote
//                                                                asset's USD price"]
//     /api/token-info         priceUsd 2.899e-05   marketCapUsd 28991.92
//                             <- no unread, no live flag, NO CHANNEL AT ALL
//     token page              MARKET CAP 45.872 WBNB   <- refuses to print a $, correctly
//
// 28991.92 is 45.872 x 600, and 600 is documented in `lib/server/prices.ts` as "a ROUND ORDER
// OF MAGNITUDE on purpose, not a quote".
//
// SO THIS IS A RULE, NOT A FIXTURE. The fields are ENUMERATED FROM THE PAYLOAD by name - every
// leaf whose key ends in "Usd" - rather than listed here, so a dollar field added next round is
// covered on the day it is added instead of shipping silent. It is asserted in both directions
// against the same enumeration: refused, every one of them must be null; answered, every one of
// them must be the number the answer implies. Deleting a field to satisfy the first half fails
// the second, and hard-coding null to satisfy it fails the second too.
{
  const { isUnread, UNREAD_QUOTE_USD } = req(join(WEB, "lib/unread.ts"));
  const { getToken } = req(join(WEB, "lib/server/read.ts"));

  /** Every leaf on a payload whose NAME says it is denominated in dollars, by path. */
  const usdFields = (obj, prefix = "") => {
    const out = [];
    for (const [k, v] of Object.entries(obj ?? {})) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(...usdFields(v, path));
      else if (/usd$/i.test(k)) out.push({ path, value: v });
    }
    return out;
  };

  const infos = [
    ["graduated v2 LOCK", iLockV2], ["graduated v2 BURN", iBurnV2], ["bonding v2 curve", iYoungV2],
    ["bonding v3 curve", iYoungV3Burn], ["V3LP control", iLockV3], ["V3LP burn control", iBurnV3],
  ].filter(([, i]) => !!i);

  console.log("\n──────── every field /api/token-info denominates in dollars, with the reference refused");
  check(blockedFetches > 0, "THE SETUP: CoinGecko is refused at the resolver for this whole run");
  check(infos.length === 6, `all six staged launches produced a record (${infos.length})`);

  const paths = usdFields(iLockV2).map((f) => f.path).sort();
  console.log(`  enumerated from the payload: ${paths.join(", ") || "(none)"}`);
  // A rule over an empty set is not a rule. If a refactor renames these fields out of the
  // pattern, this is what says so rather than passing quietly on nothing.
  check(paths.length >= 2, `the record denominates at least two fields in dollars (${paths.length}: ${paths.join(", ")})`);
  check(paths.includes("priceUsd") && paths.includes("marketCapUsd"), `including the two an aggregator reads (${paths.join(", ")})`);

  for (const [what, info] of infos) {
    const fields = usdFields(info);
    check(fields.map((f) => f.path).sort().join(",") === paths.join(","), `${what}: the same fields are denominated on every record (${fields.map((f) => f.path).join(", ")})`);
    for (const f of fields) {
      check(f.value === null, `${what}: ${f.path} is null, not a multiple of the anchor (${JSON.stringify(f.value)})`);
    }
  }

  // ── AND IT IS THE RATE THAT IS MISSING, NOT THE FIGURE. The record must not go quiet about
  // everything just because one input did: the quote asset, the venue and the tax all read.
  check(iLockV2.pool.quote.symbol === "WBNB", `the quote asset is still named (${iLockV2.pool.quote.symbol})`);
  check(iLockV2.pool.quote.address.startsWith("0x"), "with the address a consumer needs to price the pair itself");
  check(typeof iLockV2.tax.baseBps === "number" && iLockV2.tax.baseBps > 0, `and the tax that DID read is still a number (${iLockV2.tax.baseBps})`);
  const summary = await getToken(CHAIN_MAIN, fx.lockV2).catch(() => null);
  check(!!summary && summary.mcapBase > 0, `the reader still has the market cap in quote units (${summary?.mcapBase})`);
  check(isUnread(summary, UNREAD_QUOTE_USD), `and names the reference that did not read (${JSON.stringify(summary?.unread)})`);
  // THE TWO PAYLOADS AGREE. The whole disease is one surface saying what another will not.
  check(
    usdFields(iLockV2).every((f) => f.value === null) === isUnread(summary, UNREAD_QUOTE_USD),
    "so the crawler record and the reader behind it say the same thing about the same number",
  );

  // ── THE TOKEN LIST, the other payload this file names. It carries no dollar field today and
  // that is the correct answer; this is what makes adding one a decision rather than an
  // accident, because the schema's ExtensionValue has no null to disclose it with.
  const listToken = toListToken(iLockV2);
  const listUsd = usdFields(listToken);
  check(listUsd.length === 0, `the Uniswap list entry denominates nothing in dollars (${listUsd.map((f) => f.path).join(", ") || "none"})`);

  // ── THE CONTROL, on a FRESH module graph so nothing is served from the cache the run above
  // filled. CoinGecko is answered this time - by the stub, not the network - and the same
  // enumerated fields must come back as the numbers that rate implies. Without this half, the
  // rule above is satisfiable by publishing null forever.
  const RATE = 812.34;
  const before = globalThis.fetch;
  let coingeckoCalls = 0;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input?.url ?? String(input));
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url)) return realFetch(input, init);
    if (url.includes("api.coingecko.com")) {
      coingeckoCalls++;
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ binancecoin: { usd: RATE }, ethereum: { usd: 4321 } }) });
    }
    blockedFetches++;
    return Promise.reject(new Error(`prove-feed-shape refuses off-chain fetch: ${url}`));
  };
  for (const key of Object.keys(req.cache)) if (key.startsWith(join(WEB, "lib"))) delete req.cache[key];
  const fresh = req(join(WEB, "lib/server/tokenInfo.ts"));
  const live = await fresh.tokenInfoFor(CHAIN_MAIN, fx.lockV2).catch((e) => ({ error: String(e?.message ?? e) }));
  globalThis.fetch = before;

  console.log(`\n──────── the same record with the reference ANSWERED at $${RATE}/BNB (${coingeckoCalls} feed calls)`);
  check(coingeckoCalls > 0, `the resolver actually asked the feed this time (${coingeckoCalls})`);
  check(!live.error, `the record is produced (${live.error ?? "ok"})`);
  const liveFields = usdFields(live);
  check(liveFields.map((f) => f.path).sort().join(",") === paths.join(","), `the SAME fields are denominated (${liveFields.map((f) => f.path).join(", ")})`);
  for (const f of liveFields) {
    check(typeof f.value === "number" && isFinite(f.value) && f.value > 0, `${f.path} is a number when the reference answered (${f.value})`);
  }
  // AND IT IS THE ANSWER'S RATE, not the anchor. 600 x anything is a different number.
  const impliedRate = live.marketCapUsd / (summary?.mcapBase || 1);
  console.log(`  marketCapUsd ${live.marketCapUsd} / mcapBase ${summary?.mcapBase} -> ${impliedRate}`);
  check(Math.abs(impliedRate - RATE) < RATE * 1e-6, `and the rate behind it is the one the feed answered, not the anchor (${impliedRate})`);
  check(Math.abs(live.priceUsd * 1e9 - live.marketCapUsd) < live.marketCapUsd * 1e-6, "with price and market cap denominated in the same rate");
}

// ── 9. A SECOND OPEN FINDING, THE HUMAN HALF OF THE ONE THIS ROUND FIXED ─────────────
// The machine feeds now tell a v3 launch's consumer that its buy leg is levied. The token
// PAGE still gates its "Fee-on-transfer token" panel on `token.gradV2`, so the panel that
// spells the consequence out is shown only on the v2 venue. `app/token/[address]/page.tsx`
// is not this agent's file, so this is measured and reported rather than changed.
//
// It is a smaller gap than the feed's was, and the difference is worth stating rather than
// inflating: `SafetyPanel`'s Tax row DOES cover the v3 case correctly on the same page ("The
// token charges buys off the pool itself"), and it is rendered above. What no human surface
// says is the part measured in section 2b: a v3 buy through an external aggregator CLEARS
// its slippage guard and still pays short, so a reader who sets a tight slippage tolerance
// and sees the trade succeed has no reason to look for the missing tokens.
{
  const { SafetyPanel } = req(join(WEB, "components/SafetyPanel.tsx"));
  const React = req("react");
  const { renderToStaticMarkup } = req("react-dom/server");
  // Read from the RAW markup, not the flattened text: `SafetyPanel` renders a row's tip as a
  // `title` attribute, and the tag-stripping used in section 7 deletes attributes with the
  // tags. Flattening first is how this printed "(not found)" about a sentence that was there.
  const v3Markup = renderToStaticMarkup(
    React.createElement(SafetyPanel, {
      t: {
        address: fx.lockV3, name: "T", symbol: "T", creator: fx.creator, mode: "V3LP", graduated: true,
        category: "meme", taxBps: memeCap, currentTaxBps: memeCap, launchTaxBps: 0, launchTaxLeftSec: 0,
        launchTaxVolumeLeft: 0, lpMode: "lock", lockUnlockTime: 0, devHoldsBps: 100, kyc: true, gradV2: false,
      },
    }),
  ).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const v3Tip = (v3Markup.match(/The token charges buys[^"]*/) ?? ["(not found)"])[0];
  console.log("\n──────── OPEN FINDING (measured, not asserted): the token page's fee-on-transfer panel");
  console.log(`  the panel at app/token/[address]/page.tsx renders under \`token.gradV2 &&\`, so a V3LP launch never shows it`);
  console.log(`  yet its buy leg was measured this run at ${LEG.v3Buy.bps} bps, withheld AFTER a zero-tolerance slippage guard cleared`);
  console.log(`  SafetyPanel on the same page does cover it, in the Tax row's tooltip: "${v3Tip}"`);
  console.log(`  what nothing on the page says: the guard passes anyway, so a successful swap is not evidence of a full fill`);
}

console.log(`\n${blockedFetches} off-chain fetches refused`);
if (problems.length) {
  console.error(`\n${problems.length} FAILED:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log("\nall assertions hold");
