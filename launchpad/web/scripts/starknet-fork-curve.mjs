// Opt-in e2e (not in npm test): STARKPad bonding-curve launches on a local MAINNET FORK, through the
// APP's server planners (lib/server/starknet/curve.ts + swap.ts), every transaction landed on the fork.
//   starknet-devnet --seed 0 --port 5812 --host 127.0.0.1 --accounts 8 \
//     --fork-network https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo --fork-block <head-2> \
//     --fork-upstream-caching true --initial-balance 10000000000000000000000000
//   node cairo/scripts/deploy-curve.mjs --rpc http://127.0.0.1:5812/rpc --impersonate   (same address as mainnet)
//   node --conditions=react-server scripts/starknet-fork-curve.mjs
// Checks: pad live at the predicted address; launch plan (custom curve, dev buy, bundle, anti-snipe,
// max buy) dry-runs and lands at the predicted token; board + page reads; trades (premium, max buy in
// words, sells); graduation in the completing buy; post-graduation swap through the swap planner's
// Ekubo route; owner takeover (community snapshot, merkle root on chain, LP fees accrue, holders
// claim exactly their share); the locked position and pool never change under owner calls.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
process.env.STARKNET_RPC_URL = process.env.SN_FORK_RPC || "http://127.0.0.1:5812/rpc";
process.env.STARKNET_RPC_TIMEOUT_MS = "180000";
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const execute0 = Account.prototype.execute;
Account.prototype.execute = function (calls, details = {}) { return execute0.call(this, calls, { tip: 0n, ...details }); };

const DEV = process.env.STARKNET_RPC_URL;
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
process.env.STARKPAD_FEE_RECIPIENT = accts[7].address;
const CV = await import(`${WEB}/lib/server/starknet/curve.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { CURVE } = await import(`${WEB}/lib/starknet/curvePad.ts`);
const provider = new RpcProvider({ nodeUrl: DEV });
const OWNER = CURVE.owner;
await raw("devnet_impersonateAccount", { account_address: OWNER });
const mk = (i) => ({ label: `acct${i}`, addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [creator, trader, whale, swapper, b1, b2] = [0, 1, 2, 3, 4, 5].map(mk);
const owner = { label: "owner", addr: OWNER, a: new Account({ provider, address: OWNER, signer: "0x1" }) };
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
const PAD = CURVE.pad;

check("pad live at its predicted address (curvePad.json)", await CV.curveLive());
const cfgB = await CV.curveBoard();
check("board config: floor + default + fees", cfgB.live && cfgB.config.floor === CURVE.virtualQuoteFloor && cfgB.config.protocolFeeBps === 100, `open ${cfgB.config.defaultOpenUsd.toFixed(0)} grad ${cfgB.config.defaultGradUsd.toFixed(0)} USD @ STRK ${cfgB.strkUsd}`);

// ── refusals in words ──────────────────────────────────────────────────────────────────────
const refuses = async (body, re) => { try { await CV.planCurveLaunch(body); return false; } catch (e) { return re.test(e.message); } };
check("planner refuses a curve below the floor", await refuses({ creator: creator.addr, name: "X", symbol: "X", virtualQuote: String(BigInt(CURVE.virtualQuoteFloor) - 1n) }, /floor/));
check("planner refuses > 25% opening buys", await refuses({ creator: creator.addr, name: "X", symbol: "X", devBuy: "60000" }, /at most 25%/));
check("planner refuses anti-snipe without a window", await refuses({ creator: creator.addr, name: "X", symbol: "X", antiSnipeBps: 1000 }, /both/));

// ── launch: custom curve (1.5x default), dev buy, 2-wallet bundle, anti-snipe, max buy ─────
const vq = (BigInt(CURVE.defaultVirtualQuote) * 3n) / 2n;
const plan = await CV.planCurveLaunch({ creator: creator.addr, name: "Curve Fork Test", symbol: "CURVE", virtualQuote: String(vq), devBuy: "1000", bundle: [{ to: b1.addr, strk: "500" }, { to: b2.addr, strk: "250" }], antiSnipeBps: 1000, antiSnipeSecs: 300, maxBuyBps: 100, maxBuySecs: 300 });
check("launch plan dry-runs", plan.sim.ok && plan.sim.simulated, plan.sim.revertReason);
check("launch plan: 3 opening buys, takeover disclosed", plan.buys.length === 3 && plan.takeover === true && plan.openingPct > 0, `${plan.openingPct}%`);
const L = await exec(creator, plan.calls);
check("launch lands", L.ok, L.reason.slice(0, 200));
const token = plan.token;
check("the created token is the predicted address", same(await CV.launchedToken(L.hash), token));
check("dev buy + bundle delivered exactly as projected", (await bal(token, creator.addr)) === BigInt(plan.buys[0].tokens) && (await bal(token, b1.addr)) === BigInt(plan.buys[1].tokens) && (await bal(token, b2.addr)) === BigInt(plan.buys[2].tokens));
const page0 = await CV.curvePage(token);
check("page: launch rules + opening share read from chain", page0.launch.launchFeeBps === 1000 && page0.launch.maxBuyWindow === 300 && Math.abs(page0.openingPct - plan.openingPct) < 0.01 && page0.trades.length === 3, `${page0.openingPct}%`);
const board = await CV.curveBoard();
check("board lists it with progress", board.launches.some((l) => same(l.token, token) && l.progress > 0 && !l.migrated));

// ── trading: premium in the window, max buy in words, sells ────────────────────────────────
const tb = await CV.planCurveTrade({ taker: trader.addr, token, side: "buy", amount: "100", slippageBps: 200 });
check("trader buy plan in the window pays the anti-snipe premium", tb.sim.ok && BigInt(tb.fees.premium) > 0n, `premium ${tb.fees.premium}`);
const t1 = await exec(trader, tb.calls);
check("trader buy lands, at least the minimum", t1.ok && (await bal(token, trader.addr)) >= BigInt(tb.minOut), t1.reason.slice(0, 160));
let capMsg = "";
try { await CV.planCurveTrade({ taker: trader.addr, token, side: "buy", amount: "20000", slippageBps: 200 }); } catch (e) { capMsg = e.message; }
check("over the max buy: refused in words before the wallet", /max buy per wallet/.test(capMsg), capMsg);
const half = (await bal(token, trader.addr)) / 2n;
const dec6 = (r) => { const s = r.toString().padStart(7, "0"); return `${s.slice(0, -6)}.${s.slice(-6)}`; };
const ts = await CV.planCurveTrade({ taker: trader.addr, token, side: "sell", amount: dec6(half), slippageBps: 200 });
const s0 = await bal(STRK, trader.addr);
const t2 = await exec(trader, ts.calls);
check("sell lands and pays at least the minimum (net of gas)", t2.ok && ts.sim.ok, t2.reason.slice(0, 160));
check("sell proceeds ≈ quote", (await bal(STRK, trader.addr)) - s0 + BigInt(Math.round(ts.sim.feeStrk * 1.5e18)) >= BigInt(ts.minOut) - 10n ** 17n);

// ── graduation: past the windows, one big buy completes the curve and migrates ────────────
await raw("devnet_increaseTime", { time: 400 });
await raw("devnet_createBlock");
const c0 = await CV.readCurve(token);
const need = BigInt(c0.curve.realTokenReserves);
const gp = await CV.planCurveTrade({ taker: whale.addr, token, side: "buy", amount: "260000", slippageBps: 500 });
check("completing buy plan flags graduation", gp.completes === true && BigInt(gp.out) === need && gp.sim.ok, gp.sim.revertReason);
const G = await exec(whale, gp.calls);
const c1 = await CV.readCurve(token);
check("graduation lands: curve complete + migrated in the same tx", G.ok && c1.curve.migrated && c1.curve.complete, G.reason.slice(0, 160));
const pg = await CV.curvePage(token);
check("page shows the Ekubo pool (extension = the pad)", pg.pool && same(pg.pool.extension, PAD) && pg.progress === 1);
let gradMsg = "";
try { await CV.planCurveTrade({ taker: trader.addr, token, side: "buy", amount: "1" }); } catch (e) { gradMsg = e.message; }
check("curve trade after graduation says to use the pool", /graduated/.test(gradMsg), gradMsg);

// ── post-graduation swap through the app's swap planner (Ekubo route on the pad's pool) ────
const sp = await SW.planSwap({ taker: swapper.addr, sell: STRK, buy: token, amount: "250", slippageBps: 300 }, { only: "ekubo" });
const t0 = await bal(token, swapper.addr);
const SWP = await exec(swapper, sp.calls);
check("post-graduation swap STRK -> token via the pad pool lands", SWP.ok && (await bal(token, swapper.addr)) - t0 >= BigInt(sp.buy.minimum.includes(".") ? 0 : sp.buy.minimum), `${sp.route} ${SWP.reason.slice(0, 120)}`);
const got = (await bal(token, swapper.addr)) - t0;
const sp2 = await SW.planSwap({ taker: swapper.addr, sell: token, buy: STRK, amount: dec6(got / 2n), slippageBps: 300 }, { only: "ekubo" });
const SWP2 = await exec(swapper, sp2.calls);
check("post-graduation swap token -> STRK lands", SWP2.ok, SWP2.reason.slice(0, 160));

// ── takeover: community snapshot, owner commits it, LP fees accrue, holders claim ──────────
const positions = C.EKUBO.positions;
const id = BigInt(c1.launch.lpPositionId);
const k = pg.pool;
const keyF = [k.token0, k.token1, k.fee, k.tickSpacing, k.extension].map((x) => BigInt(x));
const MAXT = 88722883n - (88722883n % 19802n);
const bounds = [MAXT, 1n, MAXT, 0n];
const lpState = async () => {
  const info = await R.snCall(positions, "get_token_info", [id, ...keyF, ...bounds]);
  const liq = await R.snCall(C.EKUBO.core, "get_pool_liquidity", keyF);
  const nft = await R.snCall(C.EKUBO.positionsNft, "owner_of", [id, 0n]);
  return `${BigInt(info[4])}/${BigInt(liq[0])}/${BigInt(nft[0])}`;
};
const lp0 = await lpState();
const snap = await CV.buildSnapshot(token);
check("snapshot: next epoch, holders exclude pad/pool/positions", snap.epoch === 1 && snap.count >= 4 && !snap.top.some((h) => same(h.holder, PAD) || same(h.holder, C.EKUBO.core)), `${snap.count} holders, root ${snap.root.slice(0, 12)}`);
let notOwner = "";
try { await CV.planAdmin({ sender: trader.addr, token, op: "community", root: snap.root }); } catch (e) { notOwner = e.message; }
check("admin tools refuse anyone but the owner", /only the platform owner/.test(notOwner));
const ap = await CV.planAdmin({ sender: OWNER, token, op: "community", root: snap.root, creatorShare: true, lpShare: true });
check("owner's community plan dry-runs", ap.sim.ok, ap.sim.revertReason);
const A = await exec(owner, ap.calls);
const rv = (await CV.readCurve(token)).receivers;
check("owner commits the snapshot: both shares community, epoch 1", A.ok && rv.creatorCommunity && rv.lpCommunity && rv.epoch === 1, A.reason.slice(0, 160));
// fees: trade on the pool, then collect (anyone)
const sp3 = await SW.planSwap({ taker: swapper.addr, sell: STRK, buy: token, amount: "3000", slippageBps: 500 }, { only: "ekubo" });
check("trades on the pool", (await exec(swapper, sp3.calls)).ok);
const col = await CV.planAdmin({ sender: trader.addr, token, op: "collect" });
check("collect (anyone) lands", (await exec(trader, col.calls)).ok);
const info = await CV.communityInfo(token, b1.addr);
const acc = BigInt(info.epochs[0].accrued);
const mine = info.claims[0];
check("epoch 1 accrued LP fees; holder b1 has a proof and a claimable share", acc > 0n && mine && BigInt(mine.claimable) > 0n, `accrued ${acc} claimable ${mine?.claimable}`);
const expected = (acc * BigInt(mine.weight)) / BigInt(info.epochs[0].totalWeight);
const pc = await CV.planClaim({ token, holder: b1.addr });
const q0 = await bal(STRK, b1.addr);
const CL = await exec(b1, pc.calls);
const fee = BigInt(CL.rc?.actual_fee?.amount ?? 0);
check("holder claims exactly weight/total of the accrual", CL.ok && (await bal(STRK, b1.addr)) - q0 + fee === expected, `${expected}`);
let dbl = "";
try { await CV.planClaim({ token, holder: b1.addr }); } catch (e) { dbl = e.message; }
check("a second claim has nothing left", /nothing to claim/.test(dbl), dbl);
// owner powers never move the LP
const ap2 = await CV.planAdmin({ sender: OWNER, token, op: "creator", to: swapper.addr });
const ap3 = await CV.planAdmin({ sender: OWNER, token, op: "lock", to: trader.addr });
check("owner reassigns creator + LP beneficiary", (await exec(owner, ap2.calls)).ok && (await exec(owner, ap3.calls)).ok);
check("the locked position, pool liquidity and NFT owner never changed", (await lpState()) === lp0 && lp0.endsWith(String(BigInt(PAD))), lp0);

const passed = out.filter(Boolean).length;
console.log(`\n${passed}/${out.length} passed`);
process.exit(passed === out.length ? 0 : 1);
