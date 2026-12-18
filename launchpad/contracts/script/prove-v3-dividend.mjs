#!/usr/bin/env node
/**
 * A HOLDER DIVIDEND, PAID IN NVIDIA *AND IN TESLA*, ACROSS TWO REAL VENUES, ON A REAL FORK OF
 * BNB CHAIN.
 *
 *   ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
 *       --fork-block-number 113700869 --port 8641 --silent &
 *   ~/.foundry/bin/forge build
 *   node script/prove-v3-dividend.mjs
 *
 * ── WHY THIS EXISTS AND THE SOLIDITY TESTS DO NOT COVER IT ─────────────────────────────
 * `test/V3Dividends.t.sol` runs on the profile's pinned `evm_version = "berlin"`, because
 * Uniswap v3-core is solc 0.7.6 and berlin is the newest EVM it accepts. NVDAB - and every
 * other tokenised equity on BNB Chain - is a beacon proxy whose runtime is full of PUSH0
 * (0x5f), a SHANGHAI opcode. On a Berlin EVM every call to it is an invalid opcode that eats
 * all the gas it was given, so a Uniswap pool paying one out reverts with "TF". That is a
 * property of the harness, not of the chain. Anvil runs the EVM BNB Chain actually runs, so
 * the assets the whole payout feature exists for can only be proved HERE.
 *
 * ── WHAT IS PROVED, IN THE ORDER IT MATTERS ───────────────────────────────────────────
 *  1. the ladders are PER VENUE and each is checked against its own factory. 2500 is
 *     PancakeSwap's tier and Uniswap's BSC factory returns 0 for it; 3000 is Uniswap's and
 *     Pancake's returns 0. The commonly written five-tier BSC ladder is wrong for BOTH, and a
 *     router carrying it does not deploy;
 *  2. the tier AND THE VENUE are chosen BY MEASUREMENT: every leg's winner is re-derived here,
 *     outside the router, by calling each venue's OWN QuoterV2 on each of its enabled tiers;
 *  3. the hop is chosen by measurement too, and a router with ONE VENUE AND NO HOP - which is
 *     what this adapter was before this round - sees a fifth of the NVDAB a two-venue hopped
 *     one does;
 *  3b. THE ASSET ONE VENUE CANNOT PAY AT ALL. TSLAB has no Uniswap v3 pool with liquidity at
 *     any tier; its book is PancakeSwap's 2500, a tier Uniswap does not enable. A Uniswap-only
 *     router returns NO ROUTE for it. The two-venue one routes WBNB -(Uniswap 100)-> USDT
 *     -(Pancake 2500)-> TSLAB and a real recipient really ends up holding Tesla - a route no
 *     single-venue swapper can execute, because its two legs are on different venues;
 *  4. a REAL SWAP, and the number asserted is the delta on the RECIPIENT'S OWN BALANCE, not
 *     what a pool reported. The router keeps nothing, and spot is shown to be an upper bound
 *     on the fill - the spot the SCAN CHOSE, which is what the execution bound rests on and
 *     is deliberately not the live one a sandwicher can move;
 *  5. the A/B that is the entire point: ONE `RewardsVault`, ONE reward asset, TWO rounds. A
 *     round with no v3 adapter degrades to quote - which is what every launch on this chain
 *     did before this contract existed. The next round, with the adapter wired, pays the
 *     holder in NVIDIA, and the holder claims it;
 *  6. WHAT ONE BUY PAYS. `V2DividendRouter.buy` calls `RewardsVault.fundHolders` inside the
 *     buy, so this is a per-buy cost and not a per-distribution one. With route selection
 *     inline it was 7,952,097 gas; against a cached route it is measured here;
 *  7. THE SELF-HEAL'S OWN PROMISE. `scanFloor()` tells a caller how much gas to bring before
 *     `swap` will re-measure a route. It published 6,000,000 while the real scans on this
 *     chain cost 4.0M to 11.5M, so a caller between the two paid for a scan that could not
 *     finish. Both sides of the gate are exercised against the assets that measurement was
 *     taken on - which are PUSH0 proxies, so this is the only harness that can price them.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil holding anvil's own default
 * account, and it deploys the SAME bytecode `forge build` produces for mainnet.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8641";

/// anvil accounts #0 and #1. Publicly known throwaway keys; they exist in every anvil and
/// nowhere else.
const ANVIL_KEY_0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ANVIL_KEY_1 = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

// ── the chain, read live at chain id 56 ──────────────────────────────────────────────
/// The LIVE launchpad. Used as-is: the router's constructor requires the quoter's factory to
/// equal the pad's, so pointing at the real deployment is the strongest form of that check.
const PAD = "0xD12334077e0f44EF4A467794AaC1cf38312E7e67";
const V3_FACTORY = "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7";
const QUOTER_V2 = "0x78D78E420Da98ad378D7799bE8f4AF69033EB077";
/// PancakeSwap v3, a SEPARATE deployment with a SEPARATE fee ladder. Six of the ten curated
/// tokenised equities have no Uniswap pool with liquidity at all and are only reachable here.
const CAKE_FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";
const CAKE_QUOTER = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const USDT = "0x55d398326f99059fF775485246999027B3197955";
/// NVIDIA (bStocks). `web/lib/payoutAssets.ts` carries this address with its provenance.
const NVDAB = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
/// Tesla (bStocks). THE ASSET UNISWAP CANNOT PAY: no Uniswap v3 pool with liquidity at any
/// tier, a deep PancakeSwap book on the 2500 tier Uniswap does not even enable.
const TSLAB = "0x5b1910eAaD6450E50f816082Aa078C41F10C292f";
/// Invesco QQQ and Alphabet (bStocks). Here for ONE reason: section 7's scan-cost measurement.
/// `WBNB->QQQB` is the most expensive scan on the curated list, and a floor that does not
/// cover it is a floor that invites callers to pay for a heal that cannot complete.
const QQQB = "0x205812CdBed920aFf76C6580abD681a46D11efc7";
const GOOGLB = "0x3F53De71c126BdaBAe20f9cD64848d317f6C3238";

/// The two ladders, each read live off its OWN factory. They are not variants of one list.
const UNI_TIERS = [100, 500, 3000, 10000];
const CAKE_TIERS = [100, 500, 2500, 10000];
const VENUES = [
  { name: "uniswap", factory: V3_FACTORY, quoter: QUOTER_V2, tiers: UNI_TIERS },
  { name: "pancake", factory: CAKE_FACTORY, quoter: CAKE_QUOTER, tiers: CAKE_TIERS },
];
const MAX_ROUTE_AGE = 86400;
const MAX_DRIFT_BPS = 1000;
/// Measured: the most expensive real quote on this chain is the thin WBNB/NVDAB 100-bps pool
/// at 1,547,001 gas. See `V3DividendRouter.quoteGas`.
const QUOTE_GAS = 3_000_000n;
const SIZE = 10n ** 17n; // 0.1 WBNB, ~$58 at this block

let failures = 0;
const fail = (m) => {
  console.error(`FAIL: ${m}`);
  failures++;
};
const ok = (m) => console.log(`  ok   ${m}`);
const eq = (a, b, m) => (a === b ? ok(`${m}  (${a})`) : fail(`${m}: ${a} != ${b}`));
const gt = (a, b, m) => (a > b ? ok(`${m}  (${a} > ${b})`) : fail(`${m}: ${a} !> ${b}`));

// ── viem, from the web app's own node_modules ────────────────────────────────────────
const { createPublicClient, createWalletClient, http, parseAbi, decodeEventLog, getAddress, encodeDeployData, encodeFunctionData } =
  await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const { privateKeyToAccount } = await import(`file://${join(WEB, "node_modules/viem/_esm/accounts/index.js")}`);

const chain = {
  id: 56,
  name: "bsc-fork",
  nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
// 10 MINUTES PER REQUEST, not viem's default 10 seconds. Every `previewRoute` here is a real
// multi-tier scan and anvil answers it by pulling the pools' tick data out of the upstream
// node one slot at a time; on a COLD fork a single one of them takes minutes. The default
// timeout turns that into "the request took too long to respond", which reads as a contract
// failure and is not one.
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 600_000 }) });
const acct0 = privateKeyToAccount(ANVIL_KEY_0);
const acct1 = privateKeyToAccount(ANVIL_KEY_1);
const w0 = createWalletClient({ account: acct0, chain, transport: http(RPC, { timeout: 600_000 }) });
const w1 = createWalletClient({ account: acct1, chain, transport: http(RPC, { timeout: 600_000 }) });

// ── refuse anything that is not a local anvil ────────────────────────────────────────
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) fail(`${RPC} is not local - refusing to sign`);
const bal0 = await pub.getBalance({ address: acct0.address });
if (bal0 < 1000n * 10n ** 18n) fail(`${RPC} is not a local anvil fork (anvil #0 holds ${bal0} wei)`);
if ((await pub.getChainId()) !== 56) fail("the fork is not chain id 56");
if (failures) process.exit(1);

const artifact = (p) => {
  const j = JSON.parse(readFileSync(resolve(CONTRACTS, "out", p), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object };
};
const ROUTER = artifact("V3DividendRouter.sol/V3DividendRouter.json");
const VAULT = artifact("RewardsVault.sol/RewardsVault.json");
const MOCK = artifact("MockERC20.sol/MockERC20.json");

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function deposit() payable",
]);
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const factoryAbi = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
]);
const poolAbi = parseAbi(["function liquidity() view returns (uint128)"]);

const deploy = async (art, args, wallet = w0) => {
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: 8_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("deployment reverted");
  return r.contractAddress;
};
const send = async (wallet, req) => {
  const hash = await wallet.writeContract(req);
  // 10 minutes, not viem's default. Section 7 sends a REAL 11.5M-gas scan across the curated
  // equities' tick data; anvil executes that by fetching thousands of storage slots from the
  // upstream node one at a time, and it takes minutes on a public RPC. A short timeout there
  // reports a tx that is still running as a tx that failed.
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 600_000, pollingInterval: 1_000 });
  if (r.status !== "success") throw new Error(`tx reverted: ${JSON.stringify(req.functionName)}`);
  return r;
};

/// The router takes a LIST of venues, each carrying its own quoter and its own ladder. The
/// factory is derived from the quoter inside the constructor, so the address it prices with and
/// the address it looks pools up in are the same address by construction.
const routerArgs = (hop, venues = VENUES) => [
  PAD,
  venues.map((v) => ({ quoter: v.quoter, tiers: v.tiers })),
  hop,
  QUOTE_GAS,
  MAX_ROUTE_AGE,
  MAX_DRIFT_BPS,
  WBNB,
  USDT,
  10n ** 16n,
];

// Every number below is re-measured from chain state, so the run is self-contained - but the
// run also MUTATES the fork (it swaps, which moves two pools). Snapshot first and revert at
// the end, so a second run sees the same chain the first one did.
const SNAPSHOT = await pub.request({ method: "evm_snapshot", params: [] });
console.log(`\nfork ${RPC} @ block ${await pub.getBlockNumber()}  (snapshot ${SNAPSHOT})\n`);

// ═══════════════════════════════════════════════════════════════════════════════════════
// 1. THE CONSTRUCTOR, AGAINST THE REAL FACTORY.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("1. the constructor refuses a tier the real factory does not enable");
{
  const spacing = await Promise.all(
    [100, 500, 2500, 3000, 10000].map((f) =>
      pub.readContract({ address: V3_FACTORY, abi: factoryAbi, functionName: "feeAmountTickSpacing", args: [f] }),
    ),
  );
  eq(spacing[2], 0, "Uniswap v3 BSC feeAmountTickSpacing(2500) - PancakeSwap's tier, not Uniswap's");
  eq(spacing[3], 60, "feeAmountTickSpacing(3000) - the pad's own FEE_TIER");
  const cakeSpacing = await Promise.all(
    [100, 500, 2500, 3000, 10000].map((f) =>
      pub.readContract({ address: CAKE_FACTORY, abi: factoryAbi, functionName: "feeAmountTickSpacing", args: [f] }),
    ),
  );
  eq(cakeSpacing[2], 50, "PancakeSwap v3 BSC enables 2500");
  eq(cakeSpacing[3], 0, "and does NOT enable 3000 - so one shared ladder is wrong for both");

  // The deployment is eth_call'd rather than sent, so the refusal is observed without
  // spending a transaction on it. `BadTier(uint24)` is 0x-prefixed selector + the tier.
  const badTierSelector = "0x31bb2717"; // BadTier(uint24)
  const data = encodeDeployData({
    abi: ROUTER.abi,
    bytecode: ROUTER.bytecode,
    args: routerArgs(USDT, [
      { ...VENUES[0], tiers: [100, 500, 2500, 3000, 10000] },
      VENUES[1],
    ]),
  });
  let threw = null;
  try {
    await pub.call({ account: acct0.address, data });
  } catch (e) {
    threw = e;
  }
  if (!threw) fail("a router carrying tier 2500 deployed against the real factory");
  else {
    const raw = String(threw.walk?.()?.data ?? threw.details ?? threw.shortMessage ?? threw);
    if (!raw.toLowerCase().includes(badTierSelector.slice(2)) && !/BadTier/.test(raw)) {
      fail(`rejected, but not with BadTier: ${raw.slice(0, 200)}`);
    } else {
      const tier = raw.toLowerCase().includes("9c4") ? 2500 : "?";
      ok(`a tier list containing 2500 does not deploy - BadTier(${tier})`);
    }
  }
}

const router = await deploy(ROUTER, routerArgs(USDT));
const directOnly = await deploy(ROUTER, routerArgs("0x0000000000000000000000000000000000000000"));
const uniOnly = await deploy(ROUTER, routerArgs(USDT, [VENUES[0]]));
ok(`V3DividendRouter (both venues, hop=USDT) ${router}`);
ok(`V3DividendRouter (both venues, direct)   ${directOnly}`);
ok(`V3DividendRouter (UNISWAP ONLY, hop=USDT) ${uniOnly}`);
for (const [i, v] of VENUES.entries()) {
  const got = await pub.readContract({ address: router, abi: ROUTER.abi, functionName: "venueAt", args: [BigInt(i)] });
  eq(getAddress(got[0]), getAddress(v.factory), `venue ${i} factory came from ${v.name}'s own quoter`);
  eq(getAddress(got[1]), getAddress(v.quoter), `venue ${i} quoter`);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 2 + 3. THE ROUTE, RE-DERIVED OUTSIDE THE ROUTER.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("\n2. the tier is chosen by measurement, re-derived here against QuoterV2");

/// Ask ONE venue's own quoter, on one tier, exactly as the router does but from outside it.
const quoteTier = async (venue, tokenIn, tokenOut, amountIn, fee) => {
  const pool = await pub.readContract({
    address: venue.factory,
    abi: factoryAbi,
    functionName: "getPool",
    args: [tokenIn, tokenOut, fee],
  });
  if (pool === "0x0000000000000000000000000000000000000000") return null;
  const liq = await pub.readContract({ address: pool, abi: poolAbi, functionName: "liquidity" });
  try {
    const { result } = await pub.simulateContract({
      address: venue.quoter,
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
      gas: 30_000_000n,
    });
    return { venue: venue.name, pool, fee, out: result[0], liq };
  } catch {
    return { venue: venue.name, pool, fee, out: null, liq };
  }
};
/// The whole candidate set for one leg: every enabled tier on EVERY venue. This is the loop
/// the router runs internally, re-derived here so "the router picked the best" is a claim about
/// the chain and not the router agreeing with itself.
const bestTier = async (a, b, amt, label, venues = VENUES) => {
  let best = null;
  for (const v of venues) {
    for (const fee of v.tiers) {
      const q = await quoteTier(v, a, b, amt, fee);
      if (!q) continue;
      console.log(
        `       ${label} ${v.name.padEnd(7)} fee=${String(fee).padStart(5)} liq=${q.liq} out=${q.out ?? "UNPRICEABLE"}`,
      );
      if (q.out !== null && (best === null || q.out > best.out)) best = q;
    }
  }
  return best;
};

const previewOn = async (addr, tokenIn, tokenOut, amountIn) => {
  const { result } = await pub.simulateContract({
    address: addr,
    abi: ROUTER.abi,
    functionName: "previewRoute",
    args: [tokenIn, tokenOut, amountIn],
    gas: 60_000_000n,
  });
  return { poolA: result[0], poolB: result[1], feeA: result[2], feeB: result[3], out: result[4] };
};

const leg1 = await bestTier(WBNB, USDT, SIZE, "WBNB->USDT ");
const leg2 = await bestTier(USDT, NVDAB, leg1.out, "USDT->NVDAB");
const direct = await bestTier(WBNB, NVDAB, SIZE, "WBNB->NVDAB");

const chosen = await previewOn(router, WBNB, NVDAB, SIZE);
eq(chosen.feeA, leg1.fee, "leg one is the tier the quoter says is best");
eq(chosen.feeB, leg2.fee, "leg two is the tier the quoter says is best");
eq(getAddress(chosen.poolA), getAddress(leg1.pool), "leg one pool");
eq(getAddress(chosen.poolB), getAddress(leg2.pool), "leg two pool");
eq(chosen.out, leg2.out, "and the router's quote is the quoter's own, to the wei");

console.log("\n3. the hop is chosen by measurement, and the direct route is a trap");
const directRoute = await previewOn(directOnly, WBNB, NVDAB, SIZE);
eq(directRoute.feeA, direct.fee, "a direct-only router lands on the best live WBNB/NVDAB pool");
eq(directRoute.feeB, 0, "with no second leg");
gt(chosen.out, directRoute.out, "the USDT hop still beats the best direct pool on either venue");
console.log(
  `       direct (both venues) ${directRoute.out} NVDAB   hop ${chosen.out} NVDAB   ratio ${(
    Number(chosen.out) / Number(directRoute.out)
  ).toFixed(4)}x`,
);
{
  // AND THE NUMBER THAT MOTIVATED BOTH FEATURES, attributed correctly. 5.46x was never the
  // hop against the best direct pool - it is the hop against what a router with ONE VENUE and
  // NO HOP can see, which on this pair is the thin Uniswap 100 pool. Both halves of that
  // router are wrong and the measurement charges for both at once.
  const uniDirect = await deploy(ROUTER, routerArgs("0x0000000000000000000000000000000000000000", [VENUES[0]]));
  const blind = await previewOn(uniDirect, WBNB, NVDAB, SIZE);
  gt(chosen.out, blind.out * 4n, "one venue and no hop is more than 4x worse on this pair");
  console.log(
    `       uniswap-only, direct-only ${blind.out} NVDAB   ratio ${(
      Number(chosen.out) / Number(blind.out)
    ).toFixed(2)}x worse`,
  );
}
{
  // The pad's own FEE_TIER exists here and holds nothing, which is the other half of why a
  // hardcoded tier cannot work.
  const p3000 = await pub.readContract({
    address: V3_FACTORY,
    abi: factoryAbi,
    functionName: "getPool",
    args: [WBNB, NVDAB, 3000],
  });
  const liq = await pub.readContract({ address: p3000, abi: poolAbi, functionName: "liquidity" });
  eq(liq, 0n, "the WBNB/NVDAB pool at the pad's FEE_TIER 3000 exists and is empty");
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 3b. THE ASSET ONE VENUE CANNOT PAY AT ALL, AND THE ROUTE THAT CROSSES VENUES TO REACH IT.
//
// This is the claim the whole multi-venue round exists for, and it is not about price. TSLAB
// has no Uniswap v3 pool with liquidity at ANY tier; its book is on PancakeSwap's 2500, a tier
// the Uniswap factory returns tick spacing 0 for. A single-venue adapter does not pay a TSLAB
// dividend worse - it cannot pay one at all, so the vault degrades that launch to quote for
// ever.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("\n3b. an asset only the SECOND venue can reach, and a route that crosses both");
{
  for (const fee of UNI_TIERS) {
    const pool = await pub.readContract({
      address: V3_FACTORY,
      abi: factoryAbi,
      functionName: "getPool",
      args: [USDT, TSLAB, fee],
    });
    if (pool === "0x0000000000000000000000000000000000000000") continue;
    const liq = await pub.readContract({ address: pool, abi: poolAbi, functionName: "liquidity" });
    eq(liq, 0n, `the Uniswap USDT/TSLAB ${fee} pool exists and is empty`);
  }
  const cakePool = await pub.readContract({
    address: CAKE_FACTORY,
    abi: factoryAbi,
    functionName: "getPool",
    args: [USDT, TSLAB, 2500],
  });
  gt(
    await pub.readContract({ address: cakePool, abi: poolAbi, functionName: "liquidity" }),
    0n,
    "and PancakeSwap's 2500 pool - a tier Uniswap does not enable - is deep",
  );

  // A Uniswap-only router returns NO ROUTE. The two-venue one returns a route that crosses.
  const uniRoute = await previewOn(uniOnly, WBNB, TSLAB, SIZE);
  eq(uniRoute.out, 0n, "a UNISWAP-ONLY router cannot route WBNB -> TSLAB at all");

  const crossed = await previewOn(router, WBNB, TSLAB, SIZE);
  gt(crossed.out, 0n, "the two-venue router does");
  const legA = await bestTier(WBNB, USDT, SIZE, "WBNB->USDT ");
  const legB = await bestTier(USDT, TSLAB, legA.out, "USDT->TSLAB");
  eq(getAddress(crossed.poolA), getAddress(legA.pool), "leg one is the best pool on EITHER venue");
  eq(getAddress(crossed.poolB), getAddress(legB.pool), "leg two likewise");
  console.log(`       leg one on ${legA.venue} fee ${legA.fee}, leg two on ${legB.venue} fee ${legB.fee}`);
  if (legA.venue === legB.venue) {
    ok(`both legs happened to land on ${legA.venue} at this block - the router chose, it did not assume`);
  } else {
    ok(`THE ROUTE CROSSES VENUES: ${legA.venue} then ${legB.venue}, which no single-venue swapper can execute`);
  }

  // And it really executes: a Pancake pool calls back under `pancakeV3SwapCallback`, which a
  // Uniswap-only router does not implement and reverts inside.
  await send(w0, { address: WBNB, abi: erc20, functionName: "deposit", value: SIZE * 2n });
  await send(w0, { address: WBNB, abi: erc20, functionName: "approve", args: [router, SIZE] });
  await send(w0, {
    address: router,
    abi: ROUTER.abi,
    functionName: "refreshRoute",
    args: [WBNB, TSLAB, SIZE],
    gas: 29_000_000n,
  });
  const tslaBefore = await pub.readContract({ address: TSLAB, abi: erc20, functionName: "balanceOf", args: [acct1.address] });
  const tslaRcpt = await send(w0, {
    address: router,
    abi: ROUTER.abi,
    functionName: "swap",
    args: [WBNB, TSLAB, SIZE, 300, acct1.address],
    gas: 3_000_000n,
  });
  const tslaDelta =
    (await pub.readContract({ address: TSLAB, abi: erc20, functionName: "balanceOf", args: [acct1.address] })) -
    tslaBefore;
  gt(tslaDelta, 0n, "a real recipient really received TESLA, bought across two venues");
  console.log(`       recipient received ${tslaDelta} TSLAB wei, swap gas ${tslaRcpt.gasUsed}`);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 4. A REAL SWAP, MEASURED ON THE RECIPIENT.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("\n4. a real Uniswap v3 swap, measured on the recipient's own balance");
const RECIPIENT = acct1.address;
await send(w0, { address: WBNB, abi: erc20, functionName: "deposit", value: SIZE * 4n });
await send(w0, { address: WBNB, abi: erc20, functionName: "approve", args: [router, SIZE] });

const before = await pub.readContract({ address: NVDAB, abi: erc20, functionName: "balanceOf", args: [RECIPIENT] });
const quotedNow = (await previewOn(router, WBNB, NVDAB, SIZE)).out;
// Seed the cache for this pair, then read the bound this swap will have to clear. BOTH
// readings happen BEFORE the swap on purpose: the swap moves the very pools the bound is
// measured on, so a bound read afterwards is a bound on a different chain state.
await send(w0, {
  address: router,
  abi: ROUTER.abi,
  functionName: "refreshRoute",
  args: [WBNB, NVDAB, SIZE],
  gas: 29_000_000n,
});
const spotBefore = (
  await pub.readContract({
    address: router,
    abi: ROUTER.abi,
    functionName: "previewBound",
    args: [WBNB, NVDAB, SIZE, 0],
  })
)[0];
const rcpt = await send(w0, {
  address: router,
  abi: ROUTER.abi,
  functionName: "swap",
  args: [WBNB, NVDAB, SIZE, 300, RECIPIENT],
  gas: 25_000_000n,
});
const after = await pub.readContract({ address: NVDAB, abi: erc20, functionName: "balanceOf", args: [RECIPIENT] });
const delta = after - before;

gt(delta, 0n, "the recipient really received NVDAB");
eq(delta, quotedNow, "and it is the venue's own quote, to the wei");
// The BOUND is no longer that quote: it is the pools' own live spot, which is a strict upper
// bound on any exact-input fill because the swap moves the price against itself. Printed as bps
// so the cost of moving route selection off the hot path is a number and not an adjective.
if (spotBefore < delta) fail(`spot ${spotBefore} under-estimated the fill ${delta}`);
else {
  ok(
    `spot is an upper bound on the fill (impact ${(
      (Number(spotBefore - delta) / Number(spotBefore)) *
      10000
    ).toFixed(2)} bps)`,
  );
}

const converted = rcpt.logs
  .map((l) => {
    try {
      return decodeEventLog({ abi: ROUTER.abi, data: l.data, topics: l.topics });
    } catch {
      return null;
    }
  })
  .find((e) => e && e.eventName === "Converted");
if (!converted) fail("no Converted event");
else {
  eq(converted.args.amountOut, delta, "the event reports the MEASURED receipt, not a pool's number");
  eq(converted.args.amountIn, SIZE, "and the measured input");
  gt(converted.args.amountOut, converted.args.minOut, "and the bound it had to clear");
}

for (const [t, name] of [
  [WBNB, "WBNB"],
  [USDT, "USDT (the intermediate)"],
  [NVDAB, "NVDAB"],
]) {
  const held = await pub.readContract({ address: t, abi: erc20, functionName: "balanceOf", args: [router] });
  eq(held, 0n, `the router holds no ${name} afterwards`);
}
console.log(`       swap gas used: ${rcpt.gasUsed}`);

// ═══════════════════════════════════════════════════════════════════════════════════════
// 5. THE A/B. ONE VAULT, ONE ASSET, TWO ROUNDS.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("\n5. a RewardsVault paying a holder in NVIDIA - the round before, and the round after");
const HOLDER = acct1.address;
const launchToken = await deploy(MOCK, ["Launch", "LNCH", 18, 10n ** 24n]);
const vault = await deploy(VAULT, [
  launchToken,
  WBNB,
  acct0.address, // launchpad slot: excluded from dividends, nothing else
  acct0.address, // owner
  acct0.address, // creator - the only address that may set the swapper
  "0x0000000000000000000000000000000000000000",
  10000, // holdersBps: the whole tax slice goes to holders
  0,
]);
ok(`RewardsVault ${vault}`);

// Shares, written by the token exactly as its transfer hook would.
await pub.request({ method: "anvil_impersonateAccount", params: [launchToken] });
await pub.request({ method: "anvil_setBalance", params: [launchToken, "0xde0b6b3a7640000"] });
const setBalanceHash = await pub.request({
  method: "eth_sendTransaction",
  params: [
    {
      from: launchToken,
      to: vault,
      data: encodeFunctionData({ abi: VAULT.abi, functionName: "setBalance", args: [HOLDER, 10n ** 21n] }),
      gas: "0x186a0",
    },
  ],
});
const setBalanceRcpt = await pub.waitForTransactionReceipt({ hash: setBalanceHash });
if (setBalanceRcpt.status !== "success") fail("setBalance reverted");
await pub.request({ method: "anvil_stopImpersonatingAccount", params: [launchToken] });

const vaultRead = (fn, args = []) => pub.readContract({ address: vault, abi: VAULT.abi, functionName: fn, args });
gt(await vaultRead("totalShares"), 0n, "the holder has shares");

await send(w0, { address: vault, abi: VAULT.abi, functionName: "setRewardToken", args: [NVDAB, false] });
eq(getAddress(await vaultRead("rewardToken")), getAddress(NVDAB), "the creator picked NVIDIA as the payout asset");

// ── ROUND ONE: no v3 adapter. This is every launch on this chain before today. ──
await send(w0, { address: WBNB, abi: erc20, functionName: "transfer", args: [vault, SIZE] });
await send(w0, { address: vault, abi: VAULT.abi, functionName: "distribute", args: [], gas: 25_000_000n });
eq(await vaultRead("reservedReward"), 0n, "round one bought no NVDAB - there was no venue that could");
gt(await vaultRead("reservedQuote"), 0n, "and degraded to quote, silently, exactly as documented");

// ── ROUND TWO: the same vault, the same asset, with this router wired. ──
await send(w0, { address: vault, abi: VAULT.abi, functionName: "setSwapper", args: [router, 300] });
await send(w0, { address: WBNB, abi: erc20, functionName: "transfer", args: [vault, SIZE] });
const quoteBefore = await vaultRead("reservedQuote");
await send(w0, { address: vault, abi: VAULT.abi, functionName: "distribute", args: [], gas: 25_000_000n });
const reserved = await vaultRead("reservedReward");
gt(reserved, 0n, "round two bought NVDAB on Uniswap v3");
eq(await vaultRead("reservedQuote"), quoteBefore, "and did NOT fall back to quote this time");
console.log(`       booked for holders: ${reserved} NVDAB wei`);

const holderBefore = await pub.readContract({ address: NVDAB, abi: erc20, functionName: "balanceOf", args: [HOLDER] });
await send(w1, { address: vault, abi: VAULT.abi, functionName: "claimReward", args: [], gas: 2_000_000n });
const claimed =
  (await pub.readContract({ address: NVDAB, abi: erc20, functionName: "balanceOf", args: [HOLDER] })) - holderBefore;
gt(claimed, 0n, "the holder claimed and is really holding NVIDIA");
// The vault's magnified accounting floors twice, always its own way, so the sole holder can
// be one wei short of the booked reserve. That dust is the vault's documented behaviour.
if (reserved - claimed > 1n) fail(`holder short by ${reserved - claimed} wei, expected at most 1`);
else ok(`claim matches the booked reserve within the vault's one-wei floor (${claimed})`);

for (const [t, name] of [
  [WBNB, "WBNB"],
  [USDT, "USDT"],
  [NVDAB, "NVDAB"],
]) {
  const held = await pub.readContract({ address: t, abi: erc20, functionName: "balanceOf", args: [router] });
  eq(held, 0n, `router still holds no ${name}`);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 6. THE NUMBER THE CACHE EXISTS FOR: WHAT ONE BUY PAYS.
//
// `V2DividendRouter.buy` calls `RewardsVault.fundHolders` INSIDE the buy, and fundHolders
// converts immediately. With route selection inline that cost 7,952,097 gas per buy - about
// 5.7% of a BNB Chain block - and at a 3,000,000 budget it starved, the vault's try/catch
// swallowed the InsufficientGas, and the round silently degraded to quote. Selection now runs
// in `refreshRoute`; a buy reads a cached pool and its live `slot0`.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("\n6. what one BUY pays for the dividend, on the real chain");
{
  const SKIM = 5n * 10n ** 16n; // 0.05 BNB, the size the inline-scan number was measured at
  // Read AFTER section 5's claim drained the bucket, so the comparison below is against what
  // the bucket actually holds when these two rounds start.
  const reservedBefore = await vaultRead("reservedReward");
  const scanRcpt = await send(w0, {
    address: router,
    abi: ROUTER.abi,
    functionName: "refreshRoute",
    args: [WBNB, NVDAB, SKIM],
    gas: 29_000_000n,
  });

  await send(w0, { address: WBNB, abi: erc20, functionName: "deposit", value: SKIM * 4n });
  await send(w0, { address: WBNB, abi: erc20, functionName: "approve", args: [vault, SKIM * 4n] });
  // One warm-up so the vault's own slots are warm, the way a live launch's are.
  await send(w0, { address: vault, abi: VAULT.abi, functionName: "fundHolders", args: [SKIM], gas: 25_000_000n });
  const buyRcpt = await send(w0, {
    address: vault,
    abi: VAULT.abi,
    functionName: "fundHolders",
    args: [SKIM],
    gas: 25_000_000n,
  });

  console.log(`       route scan  (both venues, 3 pairs): ${scanRcpt.gasUsed}`);
  console.log(`       fundHolders (cached route, per buy): ${buyRcpt.gasUsed}`);
  console.log(`       the number this replaces           : 7952097`);
  if (buyRcpt.gasUsed > 700_000n) fail(`a buy still costs ${buyRcpt.gasUsed} gas`);
  else ok(`one buy pays ${buyRcpt.gasUsed} gas, ${(7952097 / Number(buyRcpt.gasUsed)).toFixed(1)}x less than the inline scan`);
  gt(await vaultRead("reservedReward"), reservedBefore, "and it really bought more NVDAB for holders");
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 7. THE SELF-HEAL OPENS WHERE THE SCAN CAN ACTUALLY FINISH.
//
// `scanFloor()` is a PROMISE: bring this much gas and `swap` re-measures the route. It was
// built from a per-quote cost read off the quotes that SUCCEED, which is not what a scan
// costs - a scan also pays a `getPool` per tier per venue, pays the quoter's full
// revert-and-parse for every dead pool it steps over, and pays all of it three times when a
// hop is configured. The floor published 6,000,000 while the real scans on this chain ran
// 7.4M to 11.5M, so every caller in that window passed the gate, was charged for a scan that
// could not complete, and got the stale route anyway.
//
// The three assets below are the ones that measurement was taken on, and they are PUSH0
// beacon proxies, so this is the only harness in the repo that can price them at all.
// ═══════════════════════════════════════════════════════════════════════════════════════
console.log("\n7. the advertised scan floor covers a real scan, on the assets it was measured on");
{
  const SKIM = 5n * 10n ** 16n;
  const floor = await pub.readContract({ address: router, abi: ROUTER.abi, functionName: "scanFloor" });
  console.log(`       published scanFloor(): ${floor}`);
  let worst = 0n;
  for (const [sym, tok] of [["NVDAB", NVDAB], ["QQQB", QQQB], ["GOOGLB", GOOGLB], ["TSLAB", TSLAB]]) {
    const r = await send(w0, {
      address: router,
      abi: ROUTER.abi,
      functionName: "refreshRoute",
      args: [WBNB, tok, SKIM],
      gas: 29_000_000n,
    });
    if (r.gasUsed > worst) worst = r.gasUsed;
    console.log(`       real scan WBNB->${sym}: ${r.gasUsed}`);
    if (r.gasUsed > floor) fail(`WBNB->${sym} costs ${r.gasUsed} but the floor invites a caller at ${floor}`);
  }
  ok(`every measured scan (worst ${worst}) fits inside the advertised floor ${floor}`);

  // ── AND THE GATE ITSELF, BOTH SIDES ────────────────────────────────────────────────
  // Age the route out, then arrive with exactly what the contract asked for.
  await pub.request({ method: "evm_increaseTime", params: [MAX_ROUTE_AGE + 1] });
  await pub.request({ method: "evm_mine", params: [] });
  const isFresh = () =>
    pub.readContract({ address: router, abi: ROUTER.abi, functionName: "routeIsFresh", args: [WBNB, NVDAB, SKIM] });
  eq(await isFresh(), false, "the route has aged out");

  await send(w0, { address: WBNB, abi: erc20, functionName: "deposit", value: SKIM * 4n });
  await send(w0, { address: WBNB, abi: erc20, functionName: "approve", args: [router, SKIM * 4n] });

  // THE WINDOW THE OLD NUMBER OPENED. 8,000,000 gas is past the 6,600,000 the old floor let
  // through and short of what a scan needs; it used to burn 4,440,822 of it on a scan that
  // could not finish. It must now buy a conversion and nothing else.
  const thin = await send(w0, {
    address: router,
    abi: ROUTER.abi,
    functionName: "swap",
    args: [WBNB, NVDAB, SKIM, 300, acct1.address],
    gas: 8_000_000n,
  });
  console.log(`       swap @ 8,000,000 gas: used ${thin.gasUsed}`);
  eq(await isFresh(), false, "a budget below the floor does not re-measure the route");
  if (thin.gasUsed > 600_000n) fail(`and it must not be CHARGED for the attempt, but paid ${thin.gasUsed}`);
  else ok(`and it paid ${thin.gasUsed} gas - a conversion, not a failed scan`);

  // THE PROMISE, HONOURED. The advertised floor plus the conversion's own reserve.
  const healed = await send(w0, {
    address: router,
    abi: ROUTER.abi,
    functionName: "swap",
    args: [WBNB, NVDAB, SKIM, 300, acct1.address],
    gas: floor + 600_000n + 400_000n,
  });
  console.log(`       swap @ scanFloor()+reserve: used ${healed.gasUsed}`);
  eq(await isFresh(), true, "a caller who brings the advertised budget really does get a re-measurement");
}

// Put the fork back exactly as it was found, so this harness is idempotent and composes
// with the other prove-* scripts on one anvil.
await pub.request({ method: "evm_revert", params: [SNAPSHOT] });

console.log("");
if (failures) {
  console.error(`FAILED: ${failures} assertion(s)`);
  process.exit(1);
}
console.log("PASS: reflections pay out across BOTH v3 venues, and a buy pays for a swap and not a scan.");
