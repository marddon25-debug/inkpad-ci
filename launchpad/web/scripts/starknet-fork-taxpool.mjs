// Opt-in e2e (not in npm test): StarkPadTaxPool, the Ekubo extension of taxed launch pools
// (cairo/starkpad/src/tax_pool.cairo), on a local MAINNET FORK with the contracts deployed by
// `node cairo/scripts/deploy.mjs --rpc http://127.0.0.1:5071/rpc`.
//   node --conditions=react-server scripts/starknet-fork-taxpool.mjs
// Checks: a taxed launch opens its pool with the extension and lists; an untaxed one stays
// extension-free; swaps through the Ekubo router, the app's planner and AVNU's exchange work;
// nobody else can add liquidity (other ranges, the same range, the launch NFT, another pool of
// the token, a non-STARKPad token, a token that doesn't exist yet); nobody can remove liquidity
// even holding the NFT; the locker's collect still pays the tax to the creator; the pool's only
// liquidity is the launch position.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
process.env.STARKNET_RPC_TIMEOUT_MS = "180000";
// .env.local's KV is PRODUCTION: never let a fork run write to it.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
// No per-transaction tip scan on the fork (about 10x faster).
const execute0 = Account.prototype.execute;
Account.prototype.execute = function (calls, details = {}) { return execute0.call(this, calls, { tip: 0n, ...details }); };

const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
process.env.STARKPAD_FEE_RECIPIENT = accts[5].address; // fees ON, as in production
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { V2 } = await import(`${WEB}/lib/starknet/v2.ts`);
const provider = new RpcProvider({ nodeUrl: DEV });
const acct = (i) => new Account({ provider, address: accts[i].address, signer: accts[i].private_key });
const exec = async (i, calls) => {
  try {
    const r = await acct(i).execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, hash: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n} ${ok ? "" : x}`); };
const refused = (r, re) => !r.ok && re.test(r.reason);
const bal = async (tok, who) => { const r = await R.snCall(tok, "balance_of", [who]); return BigInt(r[0]) + (BigInt(r[1]) << 128n); };
const hx = (v) => "0x" + BigInt(v).toString(16);
const ti = (t) => [hx(Math.abs(t)), t < 0 ? "0x1" : "0x0"];
const same = (a, b) => BigInt(a) === BigInt(b);
const STRK = C.STRK.address, ETH = C.ETH.address;
const [creator, trader, lp, stranger, creator2] = [0, 1, 2, 3, 4].map((i) => accts[i].address);
const SEL = (n) => BigInt(hash.getSelectorFromName(n));

// ── the extension on chain ─────────────────────────────────────────────────────────────────
const cls = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: V2.taxPool });
check("extension deployed at v2.json's address with v2.json's class", same(cls, V2.taxPoolClass), cls);
const cp = (await R.snCall(C.EKUBO.core, "get_call_points", [V2.taxPool])).map((x) => Number(BigInt(x)));
check("core call points: before_initialize_pool + before_update_position only (no swap hooks)", cp.join("") === "10001000", cp.join(""));
const cfg = await R.snCall(V2.taxPool, "config");
check("config = (core, positions, locker, token class)", same(cfg[0], C.EKUBO.core) && same(cfg[1], C.EKUBO.positions) && same(cfg[2], V2.locker) && same(cfg[3], V2.tokenClass));

// ── a taxed launch ─────────────────────────────────────────────────────────────────────────
const plan = await L.planLaunch({ creator, name: "Tax Pool", symbol: "TAXP", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", protection: "off", holdersPct: 50, kind: "utility", taxPct: 6, burnPct: 20 });
const key = { ...plan.price.key, fee: BigInt(plan.price.key.fee) };
const token = plan.token;
check("taxed plan: the pool key carries the tax-pool extension", same(key.extension, V2.taxPool), key.extension);
check("taxed plan: dry run passes", plan.sim.ok && plan.sim.simulated, plan.sim.revertReason);
const launch = await exec(0, plan.calls);
check("taxed launch lands", launch.ok, launch.reason.slice(0, 300));
const evs = launch.rc?.events ?? [];
const lpEv = evs.find((e) => same(e.from_address, V2.taxPool) && BigInt(e.keys[0]) === SEL("LaunchPosition"));
check("the extension recorded the launch position (salt = the locked NFT id)", lpEv && BigInt(lpEv.data[2]) === BigInt(plan.nftId), JSON.stringify(lpEv?.data));
check("PoolOpened names the token and its quote", evs.some((e) => same(e.from_address, V2.taxPool) && BigInt(e.keys[0]) === SEL("PoolOpened") && same(e.keys[1], token) && same(e.data[0], STRK)));
const lpos = await R.snCall(V2.taxPool, "launch_position", E.poolKeyFelts(key));
const lower = Number(BigInt(lpos[2])) * (BigInt(lpos[3]) ? -1 : 1), upper = Number(BigInt(lpos[4])) * (BigInt(lpos[5]) ? -1 : 1);
check("launch_position(key) = (claimed, NFT id, the launch range)", BigInt(lpos[0]) === 1n && BigInt(lpos[1]) === BigInt(plan.nftId) && lower === plan.price.lower && upper === plan.price.upper, lpos.join(","));
const reg = await REG.registerLaunch(launch.hash);
check("the registry lists the taxed launch with its extension", reg.launch?.token === token && same(reg.launch.pool.extension, V2.taxPool) && reg.launch.taxBps === 600, JSON.stringify(reg).slice(0, 200));
const bounds = [...ti(plan.price.lower), ...ti(plan.price.upper)];
const posLiq = async () => BigInt((await R.snCall(C.EKUBO.positions, "get_token_info", [hx(plan.nftId), ...E.poolKeyFelts(key), ...bounds]))[4]);
const poolLiq = async () => BigInt((await R.snCall(C.EKUBO.core, "get_pool_liquidity", E.poolKeyFelts(key)))[0]);
const liq0 = await posLiq();
check("the pool's liquidity is exactly the launch position's", liq0 > 0n && (await poolLiq()) === liq0, `${await poolLiq()} vs ${liq0}`);

// ── an untaxed launch stays extension-free ─────────────────────────────────────────────────
const meme = await L.planLaunch({ creator: creator2, name: "No Tax", symbol: "NOTAX", supply: 1_000_000_000, poolPct: 100, quote: "STRK", startMcapUsd: 5000, protection: "off" });
check("untaxed plan: no extension", BigInt(meme.price.key.extension) === 0n);
const memeL = await exec(4, meme.calls);
const memeReg = memeL.ok ? await REG.registerLaunch(memeL.hash) : {};
check("untaxed launch lands and lists with no extension", memeL.ok && memeReg.launch && BigInt(memeReg.launch.pool.extension) === 0n, memeL.reason.slice(0, 200));

// ── swaps ──────────────────────────────────────────────────────────────────────────────────
const t0 = await bal(token, trader);
const buy = await exec(1, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 300n * 10n ** 18n, minOut: 0n, recipient: trader }));
const got = (await bal(token, trader)) - t0;
check("Ekubo router: buy", buy.ok && got > 0n, buy.reason.slice(0, 200));
const s0 = await bal(STRK, trader);
const sell = await exec(1, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: got / 2n, minOut: 0n, recipient: trader }));
check("Ekubo router: sell", sell.ok && (await bal(STRK, trader)) > s0, sell.reason.slice(0, 200));
for (const [sellT, buyT, amt, label] of [[STRK, token, "25", "buy"], [token, STRK, String(Number(got / 4n) / 1e18), "sell"]]) {
  const q = await SW.planSwap({ taker: trader, sell: sellT, buy: buyT, amount: amt, slippageBps: 100 }).catch((e) => ({ err: e.message }));
  check(`app planner: ${label} quotes and dry-runs on the extension pool`, !q.err && BigInt(q.buy?.expected ?? 0) > 0n && q.simulated && q.route === "ekubo", q.err ?? q.route);
  if (!q.err) { const r = await exec(1, q.calls); check(`app planner: the ${label} lands`, r.ok, r.reason.slice(0, 200)); }
}
// AVNU's exchange (the aggregator's own contract) through its Ekubo adapter on this pool, as its
// API builds it: route = [sell, buy, Ekubo core, 100%, [token0, token1, fee, spacing, extension, distance]].
const avnu = (sellT, buyT, amount, min) => [
  { contract_address: sellT, entry_point: "approve", calldata: [V2.avnuExchange, hx(amount), "0x0"] },
  { contract_address: V2.avnuExchange, entry_point: "multi_route_swap", calldata: [sellT, hx(amount), "0x0", buyT, "0x1", "0x0", hx(min), "0x0", trader, "0x0", "0x0", "0x1", sellT, buyT, C.EKUBO.core, "0xe8d4a51000", "0x6", ...E.poolKeyFelts(key), "0x3a06574d14000000000000000000"] },
];
const a0 = await bal(token, trader);
const ab = await exec(1, avnu(STRK, token, 50n * 10n ** 18n, 1n));
const aGot = (await bal(token, trader)) - a0;
check("AVNU exchange: buy through the extension pool", ab.ok && aGot > 0n, ab.reason.slice(0, 300));
const as0 = await bal(STRK, trader);
const as = await exec(1, avnu(token, STRK, aGot / 2n, 1n));
check("AVNU exchange: sell through the extension pool", as.ok && (await bal(STRK, trader)) > as0, as.reason.slice(0, 300));

// ── nobody else can add liquidity ──────────────────────────────────────────────────────────
await exec(1, [{ contract_address: token, entry_point: "transfer", calldata: [lp, hx((await bal(token, trader)) / 2n), "0x0"] }]);
const pp = await R.snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(key));
const tick = Number(BigInt(pp[2])) * (BigInt(pp[3]) ? -1 : 1);
const s = key.tickSpacing;
const tokenIs0 = BigInt(token) < BigInt(STRK);
const narrow = tokenIs0 ? [Math.ceil((tick + 1) / s) * s, Math.ceil((tick + 1) / s) * s + 2 * s] : [Math.floor(tick / s) * s - 2 * s, Math.floor(tick / s) * s];
const lpAmt = (await bal(token, lp)) / 4n;
const mintAt = (lo, hi, extra = []) => exec(2, [
  { contract_address: token, entry_point: "transfer", calldata: [C.EKUBO.positions, hx(lpAmt), "0x0"] },
  ...extra,
  { contract_address: C.EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...E.poolKeyFelts(key), ...ti(lo), ...ti(hi), "0x0"] },
]);
const strkIn = { contract_address: STRK, entry_point: "transfer", calldata: [C.EKUBO.positions, hx(10n ** 18n), "0x0"] };
const r1 = await mintAt(...narrow);
check("a third party's narrow range around the price is refused", refused(r1, /launch tx only/), r1.reason.slice(0, 160));
// (the price is inside the launch range by now: a deposit there takes both tokens)
const r2 = await mintAt(plan.price.lower, plan.price.upper, [strkIn]);
check("a third party's position on the launch range itself is refused", refused(r2, /launch tx only/), r2.reason.slice(0, 160));
const both = [Math.floor(tick / s) * s - 2 * s, Math.ceil((tick + 1) / s) * s + 2 * s];
check("a two-sided range is refused", refused(await mintAt(...both, [strkIn]), /launch tx only/));
const intoLaunch = await exec(2, [
  { contract_address: token, entry_point: "transfer", calldata: [C.EKUBO.positions, hx(lpAmt), "0x0"] },
  { contract_address: C.EKUBO.positions, entry_point: "deposit", calldata: [hx(plan.nftId), ...E.poolKeyFelts(key), ...bounds, "0x0"] },
]);
check("depositing into the locked launch NFT is refused", !intoLaunch.ok, intoLaunch.reason.slice(0, 120));
check("the pool still holds only the launch position", (await poolLiq()) === (await posLiq()));
// Another pool of the token with the extension (any fee): only its creator may open one.
const other = { ...key, fee: C.LAUNCH_FEE, tickSpacing: C.LAUNCH_TICK_SPACING };
const init = (k, t = 0) => [{ contract_address: C.EKUBO.core, entry_point: "initialize_pool", calldata: [...E.poolKeyFelts(k), ...ti(t)] }];
check("a stranger can't open another extension pool for the token", refused(await exec(3, init(other, tick)), /not the token creator/));
const etk = BigInt(ETH) < BigInt(STRK) ? { token0: ETH, token1: STRK } : { token0: STRK, token1: ETH };
check("nor an extension pool for a token that isn't STARKPad's", refused(await exec(3, init({ ...key, ...etk })), /not a STARKPad token/));
const ghost = "0x" + (BigInt(token) + 12345n).toString(16);
const gk = BigInt(ghost) < BigInt(STRK) ? { token0: ghost, token1: STRK } : { token0: STRK, token1: ghost };
check("nor one for a token that doesn't exist yet (no pre-opened launch pools)", refused(await exec(3, init({ ...key, ...gk })), /not a STARKPad token/));
// The control: the untaxed pool still takes anyone's liquidity.
const mk = { ...meme.price.key, fee: BigInt(meme.price.key.fee) };
await exec(1, E.swapCalls({ key: mk, tokenIn: STRK, tokenOut: meme.token, amountIn: 50n * 10n ** 18n, minOut: 0n, recipient: lp }));
const mpp = await R.snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(mk));
const mt = Number(BigInt(mpp[2])) * (BigInt(mpp[3]) ? -1 : 1);
const ms = mk.tickSpacing;
const mTokenIs0 = BigInt(meme.token) < BigInt(STRK);
const mr = mTokenIs0 ? [Math.ceil((mt + 1) / ms) * ms, Math.ceil((mt + 1) / ms) * ms + 2 * ms] : [Math.floor(mt / ms) * ms - 2 * ms, Math.floor(mt / ms) * ms];
const memeLp = await exec(2, [
  { contract_address: meme.token, entry_point: "transfer", calldata: [C.EKUBO.positions, hx((await bal(meme.token, lp)) / 2n), "0x0"] },
  { contract_address: C.EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...E.poolKeyFelts(mk), ...ti(mr[0]), ...ti(mr[1]), "0x0"] },
]);
check("(control) the untaxed launch pool still accepts outside liquidity", memeLp.ok, memeLp.reason.slice(0, 200));

// ── nobody can remove liquidity, even holding the NFT ──────────────────────────────────────
// A taxed pool opened by hand: the creator keeps the position NFT (no locker), then tries to
// pull the liquidity out.
const plan3 = await L.planLaunch({ creator: creator2, name: "Keep NFT", symbol: "KEEP", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, protection: "off", kind: "utility", taxPct: 3 });
const k3 = { ...plan3.price.key, fee: BigInt(plan3.price.key.fee) };
const noLock = plan3.calls.filter((c) => !same(c.contract_address, V2.locker) && !(same(c.contract_address, C.EKUBO.positionsNft) && c.entry_point === "transfer_from"));
const l3 = await exec(4, noLock);
check("(setup) a taxed pool whose creator kept the NFT", l3.ok && (await R.snCall(C.EKUBO.positionsNft, "owner_of", [plan3.nftId, 0n])).some((x) => same(x, creator2)), l3.reason.slice(0, 200));
const b3 = [...ti(plan3.price.lower), ...ti(plan3.price.upper)];
const liq3 = BigInt((await R.snCall(C.EKUBO.positions, "get_token_info", [hx(plan3.nftId), ...E.poolKeyFelts(k3), ...b3]))[4]);
const wd = await exec(4, [{ contract_address: C.EKUBO.positions, entry_point: "withdraw_v2", calldata: [hx(plan3.nftId), ...E.poolKeyFelts(k3), ...b3, hx(liq3), "0x0", "0x0"] }]);
check("withdrawing the whole position is refused", refused(wd, /liquidity is locked/), wd.reason.slice(0, 200));
const wd1 = await exec(4, [{ contract_address: C.EKUBO.positions, entry_point: "withdraw_v2", calldata: [hx(plan3.nftId), ...E.poolKeyFelts(k3), ...b3, "0x1", "0x0", "0x0"] }]);
check("withdrawing even 1 unit of liquidity is refused", refused(wd1, /liquidity is locked/), wd1.reason.slice(0, 200));
await exec(1, E.swapCalls({ key: k3, tokenIn: STRK, tokenOut: plan3.token, amountIn: 100n * 10n ** 18n, minOut: 0n, recipient: trader }));
const cf = await exec(4, [{ contract_address: C.EKUBO.positions, entry_point: "collect_fees", calldata: [hx(plan3.nftId), ...E.poolKeyFelts(k3), ...b3] }]);
check("(fees still collect normally)", cf.ok, cf.reason.slice(0, 200));
let regKeep = null;
try { await REG.registerLaunch(l3.hash); } catch (e) { regKeep = e.message; }
check("the registry refuses a taxed pool whose position wasn't locked", !!regKeep, regKeep ?? "listed");

// ── the locker still pays the tax to the creator ───────────────────────────────────────────
for (let i = 0; i < 3; i++) {
  await exec(1, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 200n * 10n ** 18n, minOut: 0n, recipient: trader }));
  await exec(1, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: (await bal(token, trader)) / 3n, minOut: 0n, recipient: trader }));
}
const before = { cS: await bal(STRK, creator), cT: await bal(token, creator) };
const col = await exec(3, [{ contract_address: V2.locker, entry_point: "collect", calldata: [hx(plan.nftId)] }]);
check("collect works on the extension pool", col.ok, col.reason.slice(0, 200));
const ev = (col.rc?.events ?? []).find((e) => same(e.from_address, V2.locker) && BigInt(e.keys[0]) === SEL("Collected"));
const d = (ev?.data ?? []).map((x) => BigInt(x));
const u = (i) => d[i] + (d[i + 1] << 128n);
const [qAmt, tAmt] = [d[0], d[1]];
const [toPlatQ, toHoldQ, toCreQ, , , toCreT, taxQ, taxT, taxBurn] = [u(2), u(4), u(6), u(8), u(10), u(12), u(14), u(16), u(18)];
const taxQ128 = (600n << 128n) / 10000n;
check("6/7 of the quote fees are the creator's tax", ev && qAmt > 0n && taxQ === (qAmt * taxQ128) / key.fee, `${taxQ} of ${qAmt}`);
check("6/7 of the token fees are tax, 20% of it burned", ev && taxT === (tAmt * taxQ128) / key.fee && taxBurn === (taxT * 2000n) / 10000n);
check("the 1% base keeps the usual split", ev && toPlatQ === ((qAmt - taxQ) * 2000n) / 10000n && toPlatQ + toHoldQ + toCreQ + taxQ === qAmt);
const after = { cS: await bal(STRK, creator), cT: await bal(token, creator) };
check("the creator received the tax + their base share", after.cS - before.cS === taxQ + toCreQ && after.cT - before.cT === taxT - taxBurn + toCreT);
const info = await R.snCall(C.EKUBO.positions, "get_token_info", [hx(plan.nftId), ...E.poolKeyFelts(key), ...bounds]);
check("nothing left uncollected on the launch position", BigInt(info[7]) === 0n && BigInt(info[8]) === 0n, `${info[7]} ${info[8]}`);
check("and its liquidity never changed", (await posLiq()) === liq0 && (await poolLiq()) === liq0);

console.log(`\n${out.filter((x) => !x).length} failed of ${out.length}`);
process.exit(out.every(Boolean) ? 0 : 1);
