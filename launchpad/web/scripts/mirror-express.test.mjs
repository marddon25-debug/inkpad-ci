// MirrorExpress (no pool, no platform liquidity): the bot's planner (contracts/script/mirror-filler-plan.mjs)
// and the app wiring. The contract itself: contracts/test/MirrorExpress.t.sol + MirrorExpressArcFork.t.sol.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planTick } from "../../contracts/script/mirror-filler-plan.mjs";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => readFileSync(path.join(web, p), "utf8");
const E18 = 10n ** 18n;
const tok = (o = {}) => ({ symbol: "TSLA", token: "0xT", underlying: "0xU", decimals: 18, priceUsd: 400, fresh: true, bal: 0n, held: 0n, owed: 0n, free: 0n, inflight: 0n, minDeposit: E18 / 1000n, homeBal: 0n, ...o });
const snap = (o = {}) => ({
  tokens: [tok(o.t)],
  express: { usdcBal: 0n, usdcHeld: 0n, usdcOwed: 0n, freeUsdc: 0n, pending: [], ...o.e },
  bot: { usdgRh: 500_000000n, ethRh: E18, usdcArc: 0n, bridging: false, ...o.b },
  cfg: { bufferUsd: 0, usdcBufferUsd: 25, minLotUsd: 20, maxBuyUsd: 2000, takeAboveUsd: 20, dailyLeftUsd: 5000, ...o.c },
});
const kinds = (p) => p.map((a) => a.kind);

test("a waiting buy with nothing in stock: the bot buys the real stock for it (at least a lot), nothing else", () => {
  const owed = E18 / 8n; // $50 of TSLA
  const p = planTick(snap({ t: { owed }, e: { usdcBal: 50_000000n, usdcHeld: 50_000000n, freeUsdc: 0n, pending: [{ id: 0, buy: true, owed, fillable: false }] }, c: { usdcBufferUsd: 0 } }));
  assert.deepEqual(kinds(p), ["buyHome"]);
  assert.ok(p[0].usdgIn >= 50_000000n && p[0].usdgIn <= 51_000000n, String(p[0].usdgIn));
});

test("already in flight: no second purchase", () => {
  const owed = E18 / 8n;
  const p = planTick(snap({ t: { owed, inflight: owed }, e: { pending: [{ id: 0, buy: true, owed, fillable: false }] }, c: { usdcBufferUsd: 0 } }));
  assert.deepEqual(kinds(p), []);
});

test("a tiny buy still gets a full lot (the CCIP fee), a tiny buffer top-up doesn't", () => {
  const owed = E18 / 400n; // $1
  const p = planTick(snap({ t: { owed }, e: { pending: [{ id: 0, buy: true, owed, fillable: false }] }, c: { usdcBufferUsd: 0 } }));
  assert.equal(p[0].usdgIn, 20_000000n);
  assert.deepEqual(kinds(planTick(snap({ c: { bufferUsd: 5, usdcBufferUsd: 0 } }))), []);
});

test("fillable orders are settled first; buyers' free USDC goes home to pay for purchases, above the sell buffer", () => {
  const p = planTick(snap({ t: { bal: E18 }, e: { usdcBal: 200_000000n, freeUsdc: 200_000000n, pending: [{ id: 3, buy: true, owed: E18 / 8n, fillable: true }] } }));
  assert.equal(p[0].kind, "settle");
  assert.equal(p[0].id, 3);
  const take = p.find((a) => a.kind === "takeAndBridgeHome");
  assert.equal(take.usdc, 175_000000n, "keeps $25 for instant sells");
});

test("a waiting sell with no USDC: bridge USDG back to the Express; nothing to front it with -> SHORT", () => {
  const e = { usdcBal: 0n, usdcOwed: 100_000000n, freeUsdc: 0n, pending: [{ id: 1, buy: false, owed: 99_700000n, fee: 300000n, fillable: false }] };
  const p = planTick(snap({ e }));
  assert.deepEqual(kinds(p), ["bridgeToArc"]);
  assert.equal(p[0].usdg, 125_000000n);
  const broke = planTick(snap({ e, b: { usdgRh: 0n } }));
  assert.ok(kinds(broke).includes("short"));
});

test("stale price: no purchase; daily limit and float cap a purchase", () => {
  const owed = E18; // $400
  assert.deepEqual(kinds(planTick(snap({ t: { owed, fresh: false }, c: { usdcBufferUsd: 0 } }))), []);
  const p = planTick(snap({ t: { owed }, b: { usdgRh: 100_000000n }, c: { usdcBufferUsd: 0, dailyLeftUsd: 60 } }));
  assert.equal(p[0].usdgIn, 60_000000n);
});

test("app (v3): the old Express is halted, trading runs on the instant routes alone (one signature each way); bot never in the browser", () => {
  const trade = src("components/mirrors/MirrorTrade.tsx");
  assert.match(trade, /const routesOnly = !xLive && instant;/);
  assert.match(trade, /if \(routesOnly\) \{/);
  const plan = src("lib/mirrorsDeploy.ts");
  assert.match(plan, /id: "arc-express-halt"/);
  assert.match(plan, /enc\("MirrorExpress", "setHalted", \[true\]\)/);
  const app = JSON.parse(src("lib/generated/mirrors-mainnet.json"));
  assert.equal(app.express, null);
  assert.ok(!/mirrors-operator\.key/.test(trade + src("components/owner/OwnerMirrorsExpress.tsx")), "the bot key stays on the bot host");
});

test("fee 0.40% (owner 2026-10-29): Express planned at 40 bps, the desk keeps its deploy args (address) and is set live on /owner", () => {
  const plan = src("lib/mirrorsDeploy.ts");
  assert.match(plan, /export const EXPRESS = \{ feeBps: 40,/);
  assert.match(plan, /OWNER, QUOTE_SIGNER, OWNER, 30, oracle\.address\]\);/, "changing the desk's constructor fee would move its planned address off the live one");
  const fee = src("components/owner/OwnerMirrorsFee.tsx");
  assert.match(fee, /const \[bps, setBps\] = useState\("40"\)/);
  assert.match(fee, /sendWalletCalls\(/);
  assert.match(src("app/(site)/owner/page.tsx"), /<OwnerMirrorsFee \/>/);
  // owner 2026-10-31: 4% on buys = 3.6% USDG to the fee wallet inside the Relay call + the hub's 0.4%
  const route = src("lib/server/mirrorBuyRoute.ts");
  assert.match(route, /export const PLATFORM_FEE_BPS = 0n;/);
  assert.match(route, /tradeType: "EXACT_INPUT"/, "exact input: no flat 0.51% conversion");
  assert.match(route, /functionName: "cleanupErc20s", args: \[\[RH.dollar\], \[PLATFORM_FEE_TO\], \[0n\], "0x"\]/);
  assert.match(route, /functionName: "transfer", args: \[PLATFORM_FEE_TO, plat\]/);
});

test("users' money only: no bot operator, v2 fast-mint hub keys, desk keeps its v1 address, route pins LI.FI", () => {
  const plan = src("lib/mirrorsDeploy.ts");
  assert.match(plan, /export const OPERATOR: Address = "0x0000000000000000000000000000000000000000";/);
  assert.match(plan, /deployable\(`hub\.v5\.\$\{k\}`/);
  assert.match(plan, /\[USDC_ARC, \[HUBS_V1\.robinhood, HUBS_V1\.bsc\], OWNER, QUOTE_SIGNER, OWNER, 30, oracle\.address\]/);
  assert.match(plan, /setFastSigner/);
  assert.match(plan, /setFastCap/);
  // the v2 Express has no operator; only v3's fill bot gets a (daily) operator limit
  for (const m of plan.matchAll(/setOperatorLimit/g)) assert.match(plan.slice(m.index - 200, m.index), /P\.expressV3\.address/);
  const route = src("lib/client/mirrorRoute.ts");
  assert.match(route, /0xA4072583658Fae592A3506A42431cb6316a8d40b/);
  assert.match(route, /0xB477751B76CF82d00a686A1232f5fCD772414Af3/);
  assert.match(route, /maxLossBps: ROUTE_MAX_LOSS_BPS/);
  assert.match(route, /vs the on-chain price \(fees included\)/);
  assert.match(src("lib/server/mirrorFast.ts"), /"UniPad fast mint v1"/);
  assert.match(src("app/api/mirror/fast-voucher/route.ts"), /fastVouchers/);
  const trade = src("components/mirrors/MirrorTrade.tsx");
  for (const f of ["buyViaRobinhood", "redeemHome", "cashOutToArc", "depositAndMint"]) assert.match(trade, new RegExp(f + "\\("));
});

test("referrers: ?ref goes on chain (20% of the fee) via buyWithRef/sellWithRef/fastMintWithRef, never self", () => {
  const x = src("lib/client/mirrorExpress.ts");
  assert.match(x, /export function onchainRef\(user: Address\)/);
  assert.match(x, /a === getAddress\(user\) \? null : a/);
  assert.match(x, /"buyWithRef"/);
  assert.match(x, /"sellWithRef"/);
  assert.match(src("lib/client/mirrorRoute.ts"), /"fastMintWithRef"/);
});

test("route buy: previewed before sending, $25 minimum, guard on the expected fill (fees included)", () => {
  const route = src("lib/client/mirrorRoute.ts");
  assert.match(route, /export const ROUTE_MIN_USDC = 25_000_000n;/);
  assert.match(route, /BigInt\(r\.estimate\.toAmount\) < \(p\.fair/);
  assert.match(route, /export async function previewRoute\(/);
  const trade = src("components/mirrors/MirrorTrade.tsx");
  assert.match(trade, /previewRoute\(/);
  assert.match(trade, /\|\| !routeOk \|\| botSmall \|\| \(sellRoute && !!sellErr\)\}/);
});

test("v3 bot fills (owner 2026-10-29 'escrow + bot, fee-insured'): one signature on Arc, 3% (max 5%), insured, deadline per order", () => {
  const sol = src("../contracts/src/mirror/MirrorExpress.sol");
  assert.match(sol, /MAX_FILL_FEE_BPS = 500/);
  assert.match(sol, /uint64 deadline;/);
  assert.match(sol, /function fastMint\([^)]*\) external onlyOperator nonReentrant/);
  assert.match(sol, /drawnOwed\[o\.token\]/);
  assert.match(sol, /lateOwed\[o\.token\] \+= o\.owed/);
  const plan = src("lib/mirrorsDeploy.ts");
  assert.match(plan, /export const FILL = \{ feeBps: 300, drawCostBps: 7_000, insuranceBps: 5_000, uncoveredUsd: 1_000, dailyUsd: 5_000, minUsd: 25 \}/);
  assert.match(plan, /deployable\("express", CHAIN\.arc\.id, "MirrorExpress", \[USDC_ARC, oracle\.address, desk\.address, OWNER, OPERATOR, OPERATOR,/);
  assert.match(plan, /deployable\("express\.v3", CHAIN\.arc\.id, "MirrorExpressV3", \[USDC_ARC, oracle\.address, desk\.address, OWNER, FILL_OPERATOR, FILL_OPERATOR,/);
  assert.match(plan, /express: null, \/\/ the old Express is halted/);
  const x = src("lib/client/mirrorExpress.ts");
  assert.match(x, /args: \[p\.token, p\.amount, p\.minOut, !!p\.queue, ref\]/);
  assert.match(x, /botFill: side === "buy" && !instant && waiting/);
  const trade = src("components/mirrors/MirrorTrade.tsx");
  assert.match(trade, /queue: mode === "wait" \|\| botFill/);
  assert.match(trade, /const BOT_MIN_USDC = 25_000_000n;/);
  const bot = src("../contracts/script/mirror-fill-bot.mjs");
  assert.match(bot, /0xA4072583658Fae592A3506A42431cb6316a8d40b/);
  assert.match(bot, /0x6131B5fae19EA4f9D964eAc0408E4408b66337b5/);
  assert.match(bot, /functionName: "fastMint"|"fastMint", \[token/);
});

test("instant buy route (owner 2026-10-30): ONE Arc signature -> Relay -> buy + lock on Robinhood -> courier delivers on Arc", () => {
  const router = src("../contracts/src/mirror/MirrorBuyRouter.sol");
  assert.match(router, /if \(got < minStock\) revert Slippage\(got, minStock\);/);
  assert.match(router, /vault\.deposit\{value: fee\}\(stock, got, courier\);/);
  const courier = src("../contracts/src/mirror/MirrorCourier.sol");
  assert.match(courier, /"UniPad courier v1", block\.chainid, address\(this\), token, amount, depositId, to, ref/);
  assert.match(courier, /if \(mt != address\(this\) \|\| t != token \|\| a != amount\) revert NotLanded\(\);/);
  assert.match(courier, /quorum\.check\(digest\(token, amount, depositId, to, ref\), sig\)/); // its own fixed quorum (audit H-2)
  const plan = src("lib/mirrorsDeploy.ts");
  assert.match(plan, /deployable\("courier\.v5", CHAIN\.arc\.id, "MirrorCourier", \[hub\.robinhood\.address, quorum\.arc\.address, OWNER\]\)/);
  assert.match(plan, /deployable\("quorum\.arc\.v5", CHAIN\.arc\.id, "MirrorQuorum", \[OWNER, GUARDIAN, signers, 2n\]\)/);
  assert.match(plan, /const signers = \[FAST_SIGNER, COSIGNER\];/);
  assert.match(plan, /deployable\("buy-router\.v5", CHAIN\.robinhood\.id, "MirrorBuyRouter", \[ROUTE\.usdg, ROUTE\.kyber, vault\.robinhood\.address, courier\.address, OWNER\]\)/);
  const srv = src("lib/server/mirrorBuyRoute.ts");
  // one deposit step only (native USDC on Arc: no approve), refunds to the buyer, the courier digest matches the contract
  assert.match(srv, /originCurrency: "0x0000000000000000000000000000000000000000"/);
  assert.match(srv, /q\?\.steps\?\.length !== 1/);
  assert.match(srv, /refundTo: user/);
  assert.match(srv, /\["UniPad courier v1", BigInt\(ARC\), courier, token, amount, id, to, ref\]/);
  assert.match(srv, /getAddress\(l\.args\.to\) === courier/);
  const client = src("lib/client/mirrorRoute.ts");
  assert.match(client, /export async function buyInstant\(/);
  assert.match(src("components/mirrors/MirrorTrade.tsx"), /buyInstant\(\{ dep, stock, usdcIn: amount, onStep: setStep \}\)/);
});

test("instant sell (owner 2026-10-30): ONE Arc signature burns; vault fast release -> sell on Robinhood -> Relay pays USDC on Arc", () => {
  const vault = src("../contracts/src/mirror/MirrorVaultEvm.sol");
  assert.match(vault, /"UniPad fast release v1", block\.chainid, address\(this\), token, fastTo, amount, nonce, deadline/);
  assert.match(vault, /if \(fastSigner == address\(0\) \|\| msg\.sender != fastTo\) revert FastOff\(\);/);
  assert.match(vault, /if \(f\.amount != 0 && !f\.confirmed && f\.token == token && f\.amount == amount && to == f\.to\) \{/);
  assert.match(vault, /landedOf\[nonce\] = Landed\(token, to, uint128\(amount\)\);/);
  const sr = src("../contracts/src/mirror/MirrorSellRouter.sol");
  assert.match(sr, /"UniPad fast sell v1", block\.chainid, address\(this\), token, amount, nonce, payee, minUsdg, relayId, swapHash, deadline/);
  assert.match(sr, /depository\.depositErc20\(address\(this\), address\(usdg\), minUsdg, relayId\);/);
  const srv = src("lib/server/mirrorSellRoute.ts");
  assert.match(srv, /\["UniPad fast sell v1", BigInt\(RH\.chainId\), router, underlying, amount, nonce, payee, minUsdg, rid, swapHash, deadline\]/);
  assert.match(srv, /\["UniPad fast release v1", BigInt\(RH\.chainId\), vault, underlying, router, amount, nonce, deadline\]/);
  assert.match(srv, /cosigning = cosignSell\(\{ arcTx, nonce, deadline \}\)/); // the cosigner builds the sale itself (in parallel with the reads)
  assert.match(srv, /const co = cr\.v;/); // and the sale only runs on its answer
  assert.match(srv, /if \(keccak256\(co\.swap\) !== co\.swapHash\)/);
  assert.match(srv, /const priceUsd = await mirrorOracleUsd\(ARC, stock\.token\);/);
  const plan = src("lib/mirrorsDeploy.ts");
  // v5: the hub lets an unconfirmed amount go to the instant sell router only (set once, guardian can switch off)
  assert.match(plan, /enc\("MirrorHubEvm", "setSellRouter", \[P\.sellRouter\.address\]\)/);
  assert.match(plan, /deployable\("sell-router\.v5", CHAIN\.robinhood\.id, "MirrorSellRouter", \[ROUTE\.usdg, ROUTE\.kyber, vault\.robinhood\.address, ROUTE\.relayDepository, quorum\.robinhood\.address, OWNER, GUARDIAN, usdc\(LIMITS\.sellPayoutPerHourUsd\)\]\)/);
  assert.match(src("components/mirrors/MirrorTrade.tsx"), /sellInstant\(\{ dep, stock, amount, onStep: setStep \}\)/);
});

test("sell fees (owner 2026-10-31): 4% signed into the payout, swept only to the fee wallet up to what sales earned", () => {
  const co = src("../cosigner/server.mjs");
  assert.match(co, /const SELL_FEE_BPS = 0n;/);
  assert.match(co, /if \(amount === 0n \|\| amount > earned - swept\) throw new Refuse\("more than the fees earned"\);/);
  assert.match(co, /const FEE_TO = getAddress\("0xa6274c9b22C127143B201294EDdc51C344444444"\);/);
  assert.match(co, /excludeRFQSources=true/);
  const watch = src("../contracts/script/mirror-guardian-watch.mjs");
  assert.match(watch, /l\.args\.minUsdg \* 100n < l\.args\.usdgOut \* 95n/, "the watchdog allows the fee, not more");
  assert.match(watch, /if \(swept > earned\) await revoke/);
  const fees = src("lib/server/mirrorFees.ts");
  assert.match(fees, /getAddress\(co\.to\) !== FEE_TO \|\| BigInt\(co\.amount\) !== amount/);
  assert.match(src("lib/server/mirrorSellRoute.ts"), /excludeRFQSources=true/);
  // the buy route's Kyber call lives in mirrorBuyRoute.ts or (v6) mirrorQueue.ts
  const buyKyber = src("lib/server/mirrorBuyRoute.ts") + (existsSync(path.join(web, "lib/server/mirrorQueue.ts")) ? src("lib/server/mirrorQueue.ts") : "");
  assert.match(buyKyber, /routes\?[^`]*excludeRFQSources=true/);
});

test("price pools for DexScreener (owner 2026-11-01): keeper-held v4 pools, editable seed, last step after the prices", () => {
  const plan = src("lib/mirrorsDeploy.ts");
  assert.match(plan, /export const PRICE_POOL_SEED_USD = 100;/);
  assert.match(plan, /enc\("MirrorPegKeeper", "modifyLiquidity", \[a\.token, lo, hi, BigInt\(Math\.floor\(L\)\)\]\)/);
  assert.ok(plan.indexOf('id: "arc-price-pools"') > plan.indexOf('id: "arc-config"'), "a pool opens at the oracle price: after the prices step");
  assert.match(src("components/owner/OwnerMirrorsDeploy.tsx"), /poolSeedUsd: seedUsd/);
});

test("one-click buy of a Uni-stock-paired token (owner 2026-11-01): USDC -> Uni stock (instant) -> token with exactly what arrived", () => {
  const h = src("lib/client/uniPairBuy.ts");
  assert.match(h, /if \(chainKey !== "arc-mainnet"\) return null;/);
  assert.match(h, /buyInstant\(\{ dep: p\.pair\.dep, stock: p\.pair\.stock, usdcIn: p\.usdcIn/);
  assert.match(h, /if \(r\.status !== "delivered"\) \{/, "nothing else is spent unless the stock arrived");
  assert.match(h, /tradeClient\(p\.chainKey, p\.token, "buy", formatUnits\(got, p\.pair\.stock\.decimals\)/, "the token buy spends only what arrived");
  const panel = src("components/TradePanel.tsx");
  assert.match(panel, /const viaUsdc = side === "buy" && !!uniPair && payUsdc;/);
  assert.match(panel, /buyWithUsdcViaUni\(\{ chainKey: chain, token, pair: uniPair, usdcIn/);
  assert.match(panel, /uniPair && !payUsdc \? uniPair\.stock\.token : cfg\.contracts\.weth/, "the pay balance is the asset actually spent");
});
