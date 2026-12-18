// Opt-in e2e (not in npm test): STARKPad's platform fee ON CHAIN on a local MAINNET FORK - the fee
// locker (direct launches) and curve pad v2 (curve launches, before and after graduation).
//   starknet-devnet --seed 0 --port 5071 --host 127.0.0.1 --accounts 6 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> \
//     --fork-upstream-caching true --initial-balance 1000000000000000000000000
//   node cairo/scripts/deploy-fee.mjs --rpc http://127.0.0.1:5071/rpc --impersonate
//   (cd <scratch dir> && KV_REST_API_URL= KV_REST_API_TOKEN= node --conditions=react-server <web>/scripts/starknet-fork-onchain-fee.mjs)
// (run it from a scratch directory: the registry's local store is ./.data)
// Checks, for platform fees of 1% and 6% (+ a 6% creator tax), every buy and sell routed
//   (a) through the APP's planner (which adds the 0.3% app fee ON TOP, shown as its own line),
//   (b) directly through Ekubo's router,
//   (c) through AVNU's exchange (its Ekubo adapter),
// pays the platform exactly its fee of what reached the pool, the tax receiver its tax; the fee
// can only go down; the liquidity never moves and nobody can add any. Then a curve-pad-v2 launch:
// the protocol fee in the pad on the curve, graduation into the fee pool, the same three routes.
import { register, createRequire } from "node:module";
import fs from "node:fs";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, json } = require("starknet");
process.env.STARKNET_RPC_URL = process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc";
process.env.STARKNET_RPC_TIMEOUT_MS = "180000";
// .env.local's KV is PRODUCTION: never let a fork run write to it.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const execute0 = Account.prototype.execute;
Account.prototype.execute = function (calls, details = {}) { return execute0.call(this, calls, { tip: 0n, ...details }); };

// The addresses cairo/scripts/deploy-fee.mjs predicts (same build, same constructor).
const V2J = JSON.parse(fs.readFileSync(`${WEB}/lib/starknet/v2.json`, "utf8"));
const CJ = JSON.parse(fs.readFileSync(`${WEB}/lib/starknet/curvePad.json`, "utf8"));
const cls = (pkg, n) => hash.computeContractClassHash(json.parse(fs.readFileSync(`${WEB}/cairo/${pkg}/target/release/${pkg}_${n}.contract_class.json`, "utf8")));
const hx = (v) => "0x" + BigInt(v).toString(16);
const udc = (salt, c, ctor) => "0x" + BigInt(hash.calculateContractAddressFromHash(hash.computePedersenHash(V2J.deployer, salt), c, ctor, V2J.udc)).toString(16).padStart(64, "0");
const OWNER = V2J.lockerV5Owner ?? V2J.platformRecipient;
const PLATFORM = V2J.platformRecipient;
const [MIN, MAX, DEF] = [100, 600, 100];
const flClass = cls("starkpad", "StarkPadFeeLocker"), cvClass = cls("starkpad_curve", "StarkPadCurveV2");
const FL = udc("0x" + Buffer.from("StarkPadFeeLocker1").toString("hex"), flClass, [OWNER, PLATFORM, MIN, MAX, V2J.ekubo.core, V2J.tokenClass].map(hx));
const M128 = (1n << 128n) - 1n, VQ = BigInt(CJ.defaultVirtualQuote), FLOOR = BigInt(CJ.virtualQuoteFloor);
const LP_BASE = 3402823669209384634633746074317682114n;
const CV = udc("0x" + Buffer.from("StarkPadCurveV2a").toString("hex"), cvClass, [OWNER, PLATFORM, V2J.ekubo.core, V2J.ekubo.positions, CJ.tokenClass, LP_BASE, 19802n, "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", VQ & M128, VQ >> 128n, FLOOR & M128, FLOOR >> 128n, DEF, 30, 10000, MIN, MAX].map(hx));
if (!V2J.feeLocker) process.env.STARKPAD_V6_TEST_JSON = JSON.stringify({ locker: FL, lockerClass: flClass, owner: OWNER, minBps: MIN, maxBps: MAX, defaultBps: DEF });
if (!CJ.v2) process.env.STARKPAD_CURVE_V2_TEST_JSON = JSON.stringify({ pad: CV, padClass: cvClass, tokenClass: CJ.tokenClass, deployBlock: 0, protocolFeeBps: DEF, protocolFeeMinBps: MIN, protocolFeeMaxBps: MAX, lpBaseFee: LP_BASE.toString(), tickSpacing: 19802 });

const DEV = process.env.STARKNET_RPC_URL;
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
process.env.STARKPAD_FEE_RECIPIENT = accts[5].address; // the app's own fee ON, as in production
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const F = await import(`${WEB}/lib/server/starknet/fees.ts`);
const CU = await import(`${WEB}/lib/server/starknet/curve.ts`);
const RW = await import(`${WEB}/lib/server/starknet/rewards.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { V2, V6 } = await import(`${WEB}/lib/starknet/v2.ts`);
const provider = new RpcProvider({ nodeUrl: DEV });
await raw("devnet_impersonateAccount", { account_address: OWNER });
const mk = (i) => ({ addr: accts[i].address, a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [creator, trader, curveCreator, collector, creatorB] = [0, 1, 2, 3, 4].map(mk);
const appFeeWallet = accts[5].address;
const owner = { addr: OWNER, a: new Account({ provider, address: OWNER, signer: "0x1" }) };
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata.map(String) })), who === owner ? { skipValidate: true } : {});
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, hash: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? ` - ${x}` : ""}`); };
const same = (a, b) => BigInt(a) === BigInt(b);
const u = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const bal = async (tok, who) => u(await R.snCall(tok, "balance_of", [who]));
const STRK = C.STRK.address;
const result = { feeLocker: FL, curveV2: CV, routes: [] };
const near = (got, want, tol = 4n) => got + tol >= want && got <= want + tol;

check("the app sees the fee locker (fork override / v2.json)", V6 && same(V6.locker, FL));
check("fee locker deployed with its class", same(await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: FL }), flClass));
check("curve v2 deployed with its class", same(await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: CV }), cvClass));
for (const [n, a] of [["fee locker", FL], ["curve v2", CV]]) {
  const cp = (await R.snCall(C.EKUBO.core, "get_call_points", [a])).map((x) => Number(BigInt(x))).join("");
  check(`${n} call points: before_initialize_pool + before_update_position only (no swap hooks)`, cp === "10001000", cp);
}

/** One trade on `route`, then a collect by a stranger: what reached the pool, what the platform,
 *  the tax receiver and the app's fee wallet got (in the input token). */
async function routeTrade(o) {
  const { route, side, token, key, amount, collect, taxTo } = o;
  const [tin, tout] = side === "buy" ? [STRK, token] : [token, STRK];
  const core0 = await bal(tin, C.EKUBO.core), p0 = await bal(tin, PLATFORM), x0 = taxTo ? await bal(tin, taxTo) : 0n, a0 = await bal(tin, appFeeWallet);
  let r, plan = null;
  if (route === "app") {
    const d = same(tin, STRK) ? 18 : (o.tokenDecimals ?? 18);
    plan = await SW.planSwap({ taker: trader.addr, sell: tin, buy: tout, amount: String(Number(amount) / 10 ** d), slippageBps: "auto" });
    r = await exec(trader, plan.calls);
  } else if (route === "ekubo") {
    r = await exec(trader, E.swapCalls({ key, tokenIn: tin, tokenOut: tout, amountIn: amount, minOut: 1n, recipient: trader.addr }));
  } else {
    const pp = await R.snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(key));
    const sp = u(pp);
    const dist = same(tin, key.token0) ? sp / 2n : sp * 3n;
    r = await exec(trader, [
      { contract_address: tin, entry_point: "approve", calldata: [V2.avnuExchange, hx(amount), "0x0"] },
      { contract_address: V2.avnuExchange, entry_point: "multi_route_swap", calldata: [tin, hx(amount & M128), hx(amount >> 128n), tout, "0x1", "0x0", "0x1", "0x0", trader.addr, "0x0", "0x0", "0x1", tin, tout, C.EKUBO.core, "0xe8d4a51000", "0x6", ...E.poolKeyFelts(key), hx(dist)] },
    ]);
  }
  const poolIn = (await bal(tin, C.EKUBO.core)) - core0;
  // (a fork node can fail a fee estimate on a cold state read: one retry)
  let c = await exec(collector, [collect]);
  if (!c.ok && /estimateFee/.test(c.reason)) c = await exec(collector, [collect]);
  const platform = (await bal(tin, PLATFORM)) - p0, tax = taxTo ? (await bal(tin, taxTo)) - x0 : 0n, app = (await bal(tin, appFeeWallet)) - a0;
  return { ok: r.ok && c.ok, reason: r.ok ? c.reason : r.reason, poolIn, platform, tax, app, plan };
}

async function everyRoute(label, token, key, platBps, taxBps, collect, taxTo, amounts = { buy: 300n * 10n ** 18n }, tokenDecimals = 18, burnBps = 0) {
  for (const route of ["app", "ekubo", "avnu"]) for (const side of ["buy", "sell"]) {
    const amount = side === "buy" ? amounts.buy : (await bal(token, trader.addr)) / (amounts.sellDiv ?? 5n);
    const t = await routeTrade({ route, side, token, key, amount, collect, taxTo, tokenDecimals });
    // the tax receiver: the whole tax in quote (buys); in the token (sells) less its burned share
    const want = (t.poolIn * BigInt(platBps)) / 10_000n, taxAll = (t.poolIn * BigInt(taxBps)) / 10_000n;
    const wantTax = side === "sell" ? taxAll - (taxAll * BigInt(burnBps)) / 10_000n : taxAll;
    const bps = t.poolIn > 0n ? Number((t.platform * 1_000_000n) / t.poolIn) / 100 : 0;
    result.routes.push({ launch: label, route, side, poolIn: String(t.poolIn), platform: String(t.platform), platformBpsMeasured: bps, tax: String(t.tax), appFee: String(t.app) });
    check(`${label}: ${route} ${side} lands`, t.ok && t.poolIn > 0n, t.reason.slice(0, 200));
    check(`${label}: ${route} ${side} pays the platform exactly ${platBps / 100}% of the pool's input (${bps} bps)`, near(t.platform, want), `${t.platform} vs ${want}`);
    if (taxBps) check(`${label}: ${route} ${side} pays the tax receiver exactly ${taxBps / 100}%${side === "sell" && burnBps ? ` (${burnBps / 100}% of it burned)` : ""}`, near(t.tax, wantTax, 8n), `${t.tax} vs ${wantTax}`);
    if (route === "app") {
      // the owner's rule: the app fee (0.3%) on top of the on-chain platform fee, both reported
      check(`${label}: the app adds its ${F.swapFeeBps()} bps app fee on top of the on-chain fee`, t.plan.platformFee?.bps === F.swapFeeBps() && t.plan.platformFee?.kind === "app" && t.plan.onchainPlatformBps !== null && (t.plan.platformFee.on !== "input" || t.app === BigInt(t.plan.platformFee.amount)), JSON.stringify({ pf: t.plan.platformFee, on: t.plan.onchainPlatformBps, app: String(t.app) }));
      // slippage/impact: the pool fee (up to 6% + 6% tax + the tier) is priced in, not read as impact
      check(`${label}: app ${side}: impact and auto slippage leave the ${Number(key.fee * 10_000n >> 128n) / 100}% pool fee out`, (t.plan.priceImpactPct ?? 0) < 5 && t.plan.slippageBps <= 1_200, `impact ${t.plan.priceImpactPct}% slippage ${t.plan.slippageBps}`);
    }
  }
}

// ── direct launches through the APP PLANNER into the fee locker ───────────────────────────
const launches = {};
for (const [label, who, opts, plat, tax] of [
  ["1%", creator, { kind: "meme", platformFeePct: 1 }, 100, 0],
  ["6% + 6% tax", creatorB, { kind: "utility", taxPct: 6, burnPct: 20, platformFeePct: 6 }, 600, 600],
]) {
  const plan = await L.planLaunch({ creator: who.addr, name: `Fee ${label}`, symbol: plat === 100 ? "FEEA" : "FEEB", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 20000, devBuy: "100", protection: "off", holdersPct: 50, ...opts });
  check(`${label}: planner sends it to the fee locker with ${plat / 100}% on chain`, plan.onchainFee && same(plan.onchainFee.locker, FL) && plan.onchainFee.platformBps === plat && same(plan.price.key.extension, FL), JSON.stringify(plan.onchainFee));
  check(`${label}: pool fee = tier + tax + platform`, BigInt(plan.price.key.fee) === C.launchFeeKey("1", tax, plat).fee);
  check(`${label}: the opening buy pays the app fee (0.3%) on top of the pool's on-chain fee`, plan.platformFee !== null && BigInt(plan.platformFee.quote) === (100n * 10n ** 18n * BigInt(F.swapFeeBps())) / 10_000n, JSON.stringify(plan.platformFee));
  check(`${label}: dry run passes`, plan.sim.ok && plan.sim.simulated, plan.sim.revertReason);
  const p0 = await bal(STRK, PLATFORM);
  const l = await exec(who, plan.calls);
  check(`${label}: launch lands`, l.ok, l.reason.slice(0, 300));
  const reg = await REG.registerLaunch(l.hash).catch((e) => ({ err: e.message }));
  check(`${label}: the registry lists it as a fee-locker launch`, reg.launch?.feeLocker === true && reg.launch.platformFeeBps === plat && same(reg.launch.pool.extension, FL) && (reg.launch.taxBps ?? 0) === tax, JSON.stringify(reg).slice(0, 300));
  const id = BigInt(plan.onchainFee.launchId);
  const key = { ...plan.price.key, fee: BigInt(plan.price.key.fee) };
  const collect = { contract_address: FL, entry_point: "collect", calldata: [hx(id)] };
  // the opening buy paid the on-chain fee too
  const cr = await exec(collector, [collect]);
  const fromDevBuy = (await bal(STRK, PLATFORM)) - p0;
  check(`${label}: the creator's opening buy paid ${plat / 100}% on chain`, cr.ok && near(fromDevBuy, (100n * 10n ** 18n * BigInt(plat)) / 10_000n), String(fromDevBuy));
  launches[label] = { token: plan.token, key, id, collect, plat, tax, creator: who.addr };
}
const A = launches["1%"], B = launches["6% + 6% tax"];
const [liqA0] = await R.snCall(FL, "position_state", [hx(A.id)]);
await everyRoute("1%", A.token, A.key, 100, 0, A.collect, null);
// the tax to its own wallet (the owner's power), so the creator's base share doesn't mix in
const TAX_WALLET = "0x7a8";
check("owner sets the 6% launch's tax receiver apart", (await exec(owner, [{ contract_address: FL, entry_point: "admin_set_tax_receiver", calldata: [hx(B.id), TAX_WALLET] }])).ok);
await everyRoute("6% + 6% tax", B.token, B.key, 600, 600, B.collect, TAX_WALLET, undefined, 18, 2000);

// rewards card: the on-chain fee and pending fees in full
const rw = await RW.rewardsInfo(B.token);
check("rewards: the on-chain fee is shown (6% now, 6% at launch, 13% pool)", rw?.onchainFee?.platformBps === 600 && rw.onchainFee.launchPlatformBps === 600 && rw.onchainFee.poolFeeBps === 1300, JSON.stringify(rw?.onchainFee));

// ── the fee can only go down ───────────────────────────────────────────────────────────────
const low = (bps) => exec(owner, [{ contract_address: FL, entry_point: "lower_platform_fee", calldata: [hx(A.id), hx(bps)] }]);
check("owner can't raise the fee (1% -> 2%)", !(await low(200)).ok);
check("owner can't 'lower' it to the same rate", !(await low(100)).ok);
check("a stranger can't lower it", !(await exec(trader, [{ contract_address: FL, entry_point: "lower_platform_fee", calldata: [hx(A.id), "0x0"] }])).ok);
check("owner can't widen the range past 6%", !(await exec(owner, [{ contract_address: FL, entry_point: "set_fee_range", calldata: ["0x0", hx(601)] }])).ok);
const lw = await low(50);
check("owner lowers 1% -> 0.5%", lw.ok, lw.reason.slice(0, 160));
const after = await routeTrade({ route: "ekubo", side: "buy", token: A.token, key: A.key, amount: 200n * 10n ** 18n, collect: A.collect });
check("after lowering: the platform gets 0.5%", near(after.platform, (after.poolIn * 50n) / 10_000n), `${after.platform} of ${after.poolIn}`);
check("and it can never go back up", !(await low(100)).ok);

// ── the liquidity never moves; nobody else can add any ──────────────────────────────────────
const [liqA1] = await R.snCall(FL, "position_state", [hx(A.id)]);
const poolLiq = BigInt((await R.snCall(C.EKUBO.core, "get_pool_liquidity", E.poolKeyFelts(A.key)))[0]);
check("the launch position's liquidity is unchanged after every trade, collect and owner call", BigInt(liqA1) === BigInt(liqA0) && BigInt(liqA0) > 0n);
check("it is the pool's only liquidity", poolLiq === BigInt(liqA1));
const tick = (await R.snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(A.key)));
const t = Number(BigInt(tick[2])) * (BigInt(tick[3]) ? -1 : 1), s = A.key.tickSpacing;
const ti = (x) => [hx(Math.abs(x)), x < 0 ? "0x1" : "0x0"];
const mint = await exec(trader, [
  { contract_address: A.token, entry_point: "transfer", calldata: [C.EKUBO.positions, hx((await bal(A.token, trader.addr)) / 4n), "0x0"] },
  { contract_address: STRK, entry_point: "transfer", calldata: [C.EKUBO.positions, hx(10n ** 19n), "0x0"] },
  { contract_address: C.EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...E.poolKeyFelts(A.key), ...ti(Math.floor(t / s) * s - 4 * s), ...ti(Math.ceil(t / s) * s + 4 * s), "0x1"] },
]);
check("a third party's liquidity is refused (would share the platform fee)", !mint.ok && /liquidity is locked/.test(mint.reason), mint.reason.slice(0, 160));
const pre = await exec(trader, [{ contract_address: C.EKUBO.core, entry_point: "initialize_pool", calldata: [...E.poolKeyFelts({ ...A.key, fee: C.LAUNCH_FEE }), "0x0", "0x0"] }]);
check("nobody can open another fee-locker pool for the token", !pre.ok && /pools open by launch/.test(pre.reason), pre.reason.slice(0, 160));

// ── curve pad v2: protocol fee in the pad, then the graduated fee pool ─────────────────────
check("the app sees curve v2 live", await CU.curveV2Live());
const cplan = await CU.planCurveLaunch({ creator: curveCreator.addr, name: "Curve Fee", symbol: "CFEE", virtualQuote: CJ.defaultVirtualQuote, devBuy: "0", platformFeePct: 6 });
check("curve planner: new launch on pad v2 at 6%", same(cplan.pad, CV) && cplan.onchainFee?.platformBps === 600 && cplan.onchainFee.poolFeeBps === 700 && cplan.terms.protocolFeeBps === 600, JSON.stringify(cplan.onchainFee));
const cl = await exec(curveCreator, cplan.calls);
check("curve launch lands", cl.ok, cl.reason.slice(0, 200));
const ctoken = await CU.launchedToken(cl.hash);
check("the curve token is the predicted one", ctoken && same(ctoken, cplan.token));
const cp0 = await bal(STRK, PLATFORM);
const tb = await CU.planCurveTrade({ taker: trader.addr, token: ctoken, side: "buy", amount: "5000" });
const tbr = await exec(trader, tb.calls);
const curveFee = (await bal(STRK, PLATFORM)) - cp0;
check("curve buy: the pad pays the platform 6% of the curve cost, in the buy", tbr.ok && curveFee === BigInt(tb.fees.protocol) && BigInt(tb.fees.protocol) > (5000n * 10n ** 18n * 560n) / 10_000n, `${curveFee} (${tb.fees.protocol})`);
const ts = await CU.planCurveTrade({ taker: trader.addr, token: ctoken, side: "sell", amount: String(Number(await bal(ctoken, trader.addr)) / 2e6) });
const cp1 = await bal(STRK, PLATFORM);
const tsr = await exec(trader, ts.calls);
check("curve sell: 6% of the gross to the platform", tsr.ok && (await bal(STRK, PLATFORM)) - cp1 === BigInt(ts.fees.protocol), ts.fees.protocol);
// graduate: a buy that takes the rest of the curve
const left = BigInt((await R.snCall(CV, "get_curve", [ctoken]))[4]);
const q = await R.snCall(CV, "quote_buy", [ctoken, hx(left & M128), hx(left >> 128n), trader.addr]);
const total = u(q, 10);
const g = await exec(trader, [
  { contract_address: STRK, entry_point: "approve", calldata: [CV, hx(total & M128), hx(total >> 128n)] },
  { contract_address: CV, entry_point: "buy", calldata: [ctoken, hx(left & M128), hx(left >> 128n), hx(total & M128), hx(total >> 128n), trader.addr] },
]);
const cv = await R.snCall(CV, "get_curve", [ctoken]);
check("graduation: the completing buy migrates into the fee pool in the same tx", g.ok && BigInt(cv[cv.length - 1]) === 1n, g.reason.slice(0, 200));
const pk = await R.snCall(CV, "pool_key", [ctoken]);
const ckey = { token0: pk[0], token1: pk[1], fee: BigInt(pk[2]), tickSpacing: Number(BigInt(pk[3])), extension: pk[4] };
check("graduated pool: extension = pad v2, fee = 1% base + 6%", same(ckey.extension, CV) && ckey.fee === LP_BASE + (600n << 128n) / 10_000n);
const [cliq0] = await R.snCall(CV, "lp_position", [ctoken]);
check("graduated pool: the pad's own position is all of its liquidity", BigInt(cliq0) > 0n && BigInt((await R.snCall(C.EKUBO.core, "get_pool_liquidity", E.poolKeyFelts(ckey)))[0]) === BigInt(cliq0));
const ccollect = { contract_address: CV, entry_point: "collect_lp_fees", calldata: [ctoken] };
await everyRoute("curve v2 6%", ctoken, ckey, 600, 0, ccollect, null, { buy: 500n * 10n ** 18n, sellDiv: 2000n }, 6); // (the trader holds most of the curve: sell a sliver)
const [cliq1] = await R.snCall(CV, "lp_position", [ctoken]);
check("graduated pool: liquidity unchanged after every trade and collect", BigInt(cliq1) === BigInt(cliq0));

const ok = out.filter(Boolean).length;
console.log(`\n${ok}/${out.length} checks passed`);
fs.writeFileSync(process.env.FORK_REPORT ?? "onchain-fee-fork-report.json", JSON.stringify({ ok, total: out.length, ...result }, null, 2));
process.exit(ok === out.length ? 0 : 1);
