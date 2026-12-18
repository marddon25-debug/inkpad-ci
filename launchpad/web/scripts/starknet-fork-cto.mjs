// Opt-in e2e (not in npm test): STARKPad locker v5 "community takeover" on a local MAINNET FORK.
//   starknet-devnet --seed 0 --port 5071 --host 127.0.0.1 --accounts 6 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> \
//     --fork-upstream-caching true --initial-balance 1000000000000000000000000
//   node cairo/scripts/deploy-v5.mjs --rpc http://127.0.0.1:5071/rpc     (declare + deploy v5 on the fork)
//   KV_REST_API_URL= KV_REST_API_TOKEN= node --conditions=react-server scripts/starknet-fork-cto.mjs
// Checks: v5 + its tax pool at the predicted addresses; the locker's ABI has no path to liquidity;
// the APP PLANNER launches into v5 (plain and taxed) and the registry lists them; trades, then
// collect pays the creator; the owner (platform wallet, impersonated) reassigns the creator ->
// collect pays the new one; tax receiver split; community mode -> collect pays no wallet, the
// holders' claimable rises, nothing for the locker/core/positions; every owner call leaves the
// position's liquidity, the pool's liquidity and the pool's balances unchanged; nobody (owner
// included) can move the NFT or the liquidity.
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

// Locker v5's addresses, exactly as cairo/scripts/deploy-v5.mjs predicts them.
const V2J = JSON.parse(fs.readFileSync(`${WEB}/lib/starknet/v2.json`, "utf8"));
const lckClass = hash.computeContractClassHash(json.parse(fs.readFileSync(`${WEB}/cairo/starkpad/target/release/starkpad_StarkPadLockerV5.contract_class.json`, "utf8")));
const udcAddr = (salt, cls, ctor) => "0x" + BigInt(hash.calculateContractAddressFromHash(hash.computePedersenHash(V2J.deployer, salt), cls, ctor, V2J.udc)).toString(16).padStart(64, "0");
const hx = (v) => "0x" + BigInt(v).toString(16);
const OWNER = V2J.platformRecipient;
const LOCKER = udcAddr("0x" + Buffer.from("StarkPadLocker5").toString("hex"), lckClass, [OWNER, V2J.platformRecipient, V2J.platformBps, V2J.ekubo.positions, V2J.ekubo.positionsNft].map(hx));
const TAXPOOL = udcAddr("0x" + Buffer.from("StarkPadTaxPool5").toString("hex"), V2J.taxPoolClass, [V2J.ekubo.core, V2J.ekubo.positions, LOCKER, V2J.tokenClass].map(hx));
if (!V2J.lockerV5) process.env.STARKPAD_V5_TEST_JSON = JSON.stringify({ locker: LOCKER, lockerClass: lckClass, taxPool: TAXPOOL, owner: OWNER });

const DEV = process.env.STARKNET_RPC_URL;
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
process.env.STARKPAD_FEE_RECIPIENT = accts[5].address; // fees ON, as in production
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const RW = await import(`${WEB}/lib/server/starknet/rewards.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { V2, V5 } = await import(`${WEB}/lib/starknet/v2.ts`);
const provider = new RpcProvider({ nodeUrl: DEV });
await raw("devnet_impersonateAccount", { account_address: OWNER });
const mk = (i) => ({ label: `acct${i}`, addr: accts[i].address, a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [creator, trader, holder, newCreator, stranger] = [0, 1, 2, 3, 4].map(mk);
const owner = { label: "owner", addr: OWNER, a: new Account({ provider, address: OWNER, signer: "0x1" }) };
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata.map(String) })), who === owner ? { skipValidate: true } : {});
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, hash: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const call = (to, ep, cd = []) => ({ contract_address: hx(to), entry_point: ep, calldata: cd.map(hx) });
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? ` - ${x}` : ""}`); };
const refused = (r, re) => !r.ok && re.test(r.reason);
const why = (r) => (r.ok ? "LANDED" : (r.reason.match(/'([^']+)'/)?.[1] ?? r.reason.replace(/\s+/g, " ").slice(0, 90)));
const same = (a, b) => BigInt(a) === BigInt(b);
const u = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const bal = async (tok, who) => u(await R.snCall(tok, "balance_of", [who]));
const STRK = C.STRK.address;
const SEL = (n) => BigInt(hash.getSelectorFromName(n));
const ti = (t) => [hx(Math.abs(t)), t < 0 ? "0x1" : "0x0"];
const result = {};

// ── v5 on chain ────────────────────────────────────────────────────────────────────────────
check("app sees locker v5 (STARKPAD_V5_TEST_JSON on the fork / v2.json on mainnet)", V5 && same(V5.locker, LOCKER) && same(V5.taxPool, TAXPOOL));
check("locker v5 deployed at the predicted address with its class", same(await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: LOCKER }), lckClass));
check("v5 tax pool deployed (same class as v4's), bound to locker v5", same((await R.snCall(TAXPOOL, "config"))[2], LOCKER));
const cp = (await R.snCall(C.EKUBO.core, "get_call_points", [TAXPOOL])).map((x) => Number(BigInt(x)));
check("v5 tax pool call points: before_initialize_pool + before_update_position only", cp.join("") === "10001000", cp.join(""));
check("owner = the platform wallet, no pending owner", same((await R.snCall(LOCKER, "owner"))[0], OWNER) && BigInt((await R.snCall(LOCKER, "pending_owner"))[0]) === 0n);
const plat = await R.snCall(LOCKER, "platform");
check("platform = (v2.json platformRecipient, 2000 bps), as v4", same(plat[0], V2.platformRecipient) && Number(BigInt(plat[1])) === 2000);
// The ABI: the only state-changing entry points. Nothing that could withdraw, transfer, approve,
// decrease, burn or upgrade.
const cls = await raw("starknet_getClass", { block_id: "latest", class_hash: lckClass });
const abi = typeof cls.abi === "string" ? JSON.parse(cls.abi) : cls.abi;
const ext = [];
for (const it of abi) if (it.type === "interface") for (const f of it.items) if (f.type === "function" && f.state_mutability === "external") ext.push(f.name);
ext.sort();
check("locker v5 external entry points are exactly register, collect, set_platform, set_creator, transfer/accept_ownership, admin_set_creator/_tax_receiver/_community", ext.join(",") === "accept_ownership,admin_set_community,admin_set_creator,admin_set_tax_receiver,collect,register,set_creator,set_platform,transfer_ownership", ext.join(","));
check("no entry point that could move liquidity or the NFT (withdraw/transfer_from/approve/decrease/burn/upgrade/replace_class)", !ext.some((n) => /withdraw|transfer_from|approve|decrease|burn|upgrade|replace|execute|call/i.test(n)));
check("the Sierra program's selectors are exactly those + views (no hidden entry point)", cls.entry_points_by_type.EXTERNAL.length === abi.filter((x) => x.type === "interface").flatMap((x) => x.items).length && cls.entry_points_by_type.L1_HANDLER.length === 0, `${cls.entry_points_by_type.EXTERNAL.length} external, ${cls.entry_points_by_type.L1_HANDLER.length} l1 handlers`);

// ── launches through the APP PLANNER into v5 ───────────────────────────────────────────────
const plan = await L.planLaunch({ creator: creator.addr, name: "Takeover Test", symbol: "CTO", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", protection: "off", holdersPct: 50, kind: "utility", taxPct: 4, burnPct: 20 });
check("planner: new (taxed) launch goes to locker v5", plan.locker && same(plan.locker, LOCKER) && plan.takeover === true && same(plan.price.key.extension, TAXPOOL), `${plan.locker} ${plan.price.key.extension}`);
check("planner: dry run passes", plan.sim.ok && plan.sim.simulated, plan.sim.revertReason);
const launch = await exec(creator, plan.calls);
check("launch lands", launch.ok, launch.reason.slice(0, 200));
const reg = await REG.registerLaunch(launch.hash);
check("registry lists it on locker v5 (takeover: true)", reg.launch?.token === plan.token && reg.launch.takeover === true && same(reg.launch.locker, LOCKER) && reg.launch.taxBps === 400, JSON.stringify(reg).slice(0, 220));
const token = plan.token, id = BigInt(plan.nftId);
const key = { ...plan.price.key, fee: BigInt(plan.price.key.fee) };
const bounds = [...ti(plan.price.lower), ...ti(plan.price.upper)];
const meme = await L.planLaunch({ creator: stranger.addr, name: "Plain V5", symbol: "PV5", supply: 1_000_000_000, poolPct: 100, quote: "STRK", startMcapUsd: 5000, protection: "off" });
const memeL = await exec(stranger, meme.calls);
const memeReg = memeL.ok ? await REG.registerLaunch(memeL.hash) : {};
check("untaxed v5 launch lands and lists (no extension)", memeL.ok && memeReg.launch?.takeover === true && BigInt(memeReg.launch.pool.extension) === 0n, memeL.reason.slice(0, 160));
check("token's own locker is v5, the NFT is the locker's", same((await R.snCall(token, "locker"))[0], LOCKER) && same((await R.snCall(C.EKUBO.positionsNft, "owner_of", [id, 0n]))[0], LOCKER));

// ── trade, then collect: the creator is paid (as in v4) ────────────────────────────────────
const trade = async () => {
  const t0 = await bal(token, trader.addr);
  const b = await exec(trader, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 2000n * 10n ** 18n, minOut: 0n, recipient: trader.addr }));
  const got = (await bal(token, trader.addr)) - t0;
  const s = await exec(trader, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: got / 2n, minOut: 0n, recipient: trader.addr }));
  return b.ok && s.ok;
};
check("holder buys and holds", (await exec(holder, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 500n * 10n ** 18n, minOut: 0n, recipient: holder.addr }))).ok);
check("trades land", await trade());
const collectEv = (r) => (r.rc?.events ?? []).find((e) => same(e.from_address, LOCKER) && BigInt(e.keys[0]) === SEL("Collected"));
// Collected data: quote_amount, token_amount, then u256s: to_platform_quote(2..3), to_holders_quote(4..5),
// to_creator_quote(6..7), to_platform_token(8..9), burned_token(10..11), to_creator_token(12..13),
// tax_quote(14..15), tax_token(16..17), tax_burned(18..19), creator_paid_to(20), tax_paid_to(21), rewards_deposited(22..23)
const parse = (e) => { const d = e.data; return { q: BigInt(d[0]), t: BigInt(d[1]), plQ: u(d, 2), hQ: u(d, 4), cQ: u(d, 6), plT: u(d, 8), bT: u(d, 10), cT: u(d, 12), taxQ: u(d, 14), taxT: u(d, 16), taxB: u(d, 18), creatorTo: d[20], taxTo: d[21], rewards: u(d, 22) }; };
const deltas = async (f) => {
  const who = [creator.addr, newCreator.addr, V2.platformRecipient, token];
  const b0 = await Promise.all(who.map((w) => bal(STRK, w)));
  const r = await f();
  const b1 = await Promise.all(who.map((w) => bal(STRK, w)));
  return { r, creator: b1[0] - b0[0], newCreator: b1[1] - b0[1], platform: b1[2] - b0[2], rewardsIn: b1[3] - b0[3] };
};
const c1 = await deltas(() => exec(stranger, [call(LOCKER, "collect", [id])]));
const e1 = parse(collectEv(c1.r));
check("collect #1 (anyone): creator gets creator share + tax, platform 20%, holders their share", c1.r.ok && e1.q > 0n && c1.creator === e1.cQ + e1.taxQ && c1.platform === e1.plQ && c1.rewardsIn === e1.hQ && e1.rewards === e1.hQ && same(e1.creatorTo, creator.addr) && same(e1.taxTo, creator.addr), JSON.stringify({ q: String(e1.q), creator: String(c1.creator), tax: String(e1.taxQ) }));
// v4's split math, recomputed: tax = q*tax/fee, platform 20% of the rest, holders 50% of what's left
{
  const tq = (400n << 128n) / 10000n, qt = (e1.q * tq) / key.fee, rest = e1.q - qt, pl = (rest * 2000n) / 10000n, h = ((rest - pl) * 5000n) / 10000n;
  check("collect #1 split = v4's formula exactly", qt === e1.taxQ && pl === e1.plQ && h === e1.hQ && rest - pl - h === e1.cQ);
}

// ── LP-untouched invariant across every owner power ─────────────────────────────────────────
const lpState = async () => {
  const info = await R.snCall(C.EKUBO.positions, "get_token_info", [hx(id), ...E.poolKeyFelts(key), ...bounds]);
  const poolLiq = BigInt((await R.snCall(C.EKUBO.core, "get_pool_liquidity", E.poolKeyFelts(key)))[0]);
  const nftOwner = (await R.snCall(C.EKUBO.positionsNft, "owner_of", [id, 0n]))[0];
  return { liq: BigInt(info[4]), a0: BigInt(info[5]), a1: BigInt(info[6]), poolLiq, coreTok: await bal(token, C.EKUBO.core), coreQ: await bal(STRK, C.EKUBO.core), nftOwner: BigInt(nftOwner) };
};
const sameLp = (a, b) => a.liq === b.liq && a.a0 === b.a0 && a.a1 === b.a1 && a.poolLiq === b.poolLiq && a.coreTok === b.coreTok && a.coreQ === b.coreQ && a.nftOwner === b.nftOwner;
const lp0 = await lpState();
result.lp = { liquidity: String(lp0.liq), poolLiquidity: String(lp0.poolLiq) };
const ownerCall = async (label, ep, cd) => {
  const before = await lpState();
  const r = await exec(owner, [call(LOCKER, ep, cd)]);
  const after = await lpState();
  check(`owner ${label}: lands, and the position's liquidity/amounts, the pool's liquidity and core's balances are unchanged`, r.ok && sameLp(before, after), r.ok ? "" : why(r));
  return r;
};

// non-owners refused
for (const who of [creator, stranger, newCreator]) {
  const tries = [
    await exec(who, [call(LOCKER, "admin_set_creator", [id, who.addr])]),
    await exec(who, [call(LOCKER, "admin_set_tax_receiver", [id, who.addr])]),
    await exec(who, [call(LOCKER, "admin_set_community", [id, 1, 1])]),
    await exec(who, [call(LOCKER, "transfer_ownership", [who.addr])]),
    await exec(who, [call(LOCKER, "set_platform", [who.addr, 0])]),
  ];
  check(`${who.label} (not the owner) is refused every admin function`, tries.every((r) => refused(r, /not the owner/i)), tries.map(why).join(" | "));
}

// ── owner reassigns the creator -> collect pays the new one ────────────────────────────────
const rc1 = await ownerCall("admin_set_creator(new)", "admin_set_creator", [id, newCreator.addr]);
const ev = (rc1.rc?.events ?? []).filter((e) => same(e.from_address, LOCKER) && BigInt(e.keys[0]) === SEL("ReceiverChanged"));
// ReceiverChanged keys: [sel, id, share]; data: old_receiver, old_community, new_receiver, new_community, by
check("ReceiverChanged events: creator (old -> new, by the owner) and the tax that followed it", ev.length === 2 && ev.every((e) => same(e.data[0], creator.addr) && same(e.data[2], newCreator.addr) && same(e.data[4], OWNER)), JSON.stringify(ev.map((e) => e.data)));
check("old creator can no longer hand the lock on", refused(await exec(creator, [call(LOCKER, "set_creator", [id, creator.addr])]), /not the creator/i));
await trade();
const c2 = await deltas(() => exec(stranger, [call(LOCKER, "collect", [id])]));
const e2 = parse(collectEv(c2.r));
check("collect #2: the NEW creator gets creator share + tax, the old one nothing", c2.r.ok && e2.q > 0n && c2.newCreator === e2.cQ + e2.taxQ && c2.creator === 0n && same(e2.creatorTo, newCreator.addr), JSON.stringify({ newCreator: String(c2.newCreator), old: String(c2.creator) }));

// ── tax receiver set apart ──────────────────────────────────────────────────────────────────
await ownerCall("admin_set_tax_receiver(platform fee wallet)", "admin_set_tax_receiver", [id, accts[5].address]);
await trade();
const f0 = await bal(STRK, accts[5].address);
const c3 = await deltas(() => exec(stranger, [call(LOCKER, "collect", [id])]));
const e3 = parse(collectEv(c3.r));
check("collect #3: tax to the tax receiver, creator share to the creator", c3.r.ok && (await bal(STRK, accts[5].address)) - f0 === e3.taxQ && c3.newCreator === e3.cQ && same(e3.taxTo, accts[5].address));

// ── community mode: both shares to the holders ─────────────────────────────────────────────
await ownerCall("admin_set_community(creator, tax)", "admin_set_community", [id, 1, 1]);
const recv = await R.snCall(LOCKER, "receivers", [id]);
check("receivers() view: both shares in community mode", BigInt(recv[1]) === 1n && BigInt(recv[3]) === 1n);
const info = await RW.rewardsInfo(token);
check("rewards API shows the receivers (adminable, both Holders)", info?.shares?.adminable && info.shares.creatorCommunity && info.shares.taxCommunity && same(info.shares.owner, OWNER), JSON.stringify(info?.shares));
check("community: the creator can't hand on a community share", refused(await exec(newCreator, [call(LOCKER, "set_creator", [id, creator.addr])]), /share is community/i));
await trade();
const claim0 = u(await R.snCall(token, "claimable", [holder.addr]));
const dep0 = u(await R.snCall(token, "reward_totals"));
const c4 = await deltas(() => exec(stranger, [call(LOCKER, "collect", [id])]));
const e4 = parse(collectEv(c4.r));
check("collect #4 (community): no wallet is paid the creator share or tax; old and new creator get 0", c4.r.ok && e4.q > 0n && c4.creator === 0n && c4.newCreator === 0n && BigInt(e4.creatorTo) === 0n && BigInt(e4.taxTo) === 0n);
check("collect #4: rewards deposited = holders' share + creator share + tax (the token received exactly that)", e4.rewards === e4.hQ + e4.cQ + e4.taxQ && c4.rewardsIn === e4.rewards && u(await R.snCall(token, "reward_totals")) - dep0 === e4.rewards, `${e4.rewards}`);
check("collect #4: the platform still gets exactly its 20%", c4.platform === e4.plQ);
await raw("devnet_increaseTime", { time: 86400 + 60 });
await raw("devnet_createBlock");
const claim1 = u(await R.snCall(token, "claimable", [holder.addr]));
check("over the 24 h stream the holder's claimable rises", claim1 > claim0, `${claim0} -> ${claim1}`);
const excluded = await Promise.all([LOCKER, C.EKUBO.core, C.EKUBO.positions, C.EKUBO.router, TAXPOOL].map(async (a) => u(await R.snCall(token, "claimable", [a]))));
check("locker, core, positions, router, tax pool: claimable 0 (they hold tokens but never earn)", excluded.every((x) => x === 0n), excluded.map(String).join(","));
check("the locker holds none of the quote after collects", (await bal(STRK, LOCKER)) === 0n);
const s0 = await bal(STRK, holder.addr);
const cl = await exec(holder, [call(token, "claim")]);
// (the reward is STRK and the holder pays gas in STRK: read the paid amount from RewardsClaimed)
const claimedEv = (cl.rc?.events ?? []).find((e) => same(e.from_address, token) && BigInt(e.keys[0]) === SEL("RewardsClaimed"));
const paid = claimedEv ? u(claimedEv.data, 0) : -1n;
check("the holder claims exactly what was claimable", cl.ok && paid === claim1 && (await bal(STRK, holder.addr)) - s0 === paid - BigInt(cl.rc.actual_fee.amount), `${paid} vs ${claim1}`);
result.community = { collected: String(e4.q), toRewards: String(e4.rewards), holderClaimed: String(claim1) };

// ── back to wallets, ownership two-step ────────────────────────────────────────────────────
await ownerCall("admin_set_community(false, false)", "admin_set_community", [id, 0, 0]);
await ownerCall("set_platform(same)", "set_platform", [V2.platformRecipient, 2000]);
await ownerCall("transfer_ownership(stranger) (proposal only)", "transfer_ownership", [stranger.addr]);
check("ownership: still the owner until accepted", same((await R.snCall(LOCKER, "owner"))[0], OWNER) && same((await R.snCall(LOCKER, "pending_owner"))[0], stranger.addr));
check("ownership: someone else can't accept", refused(await exec(trader, [call(LOCKER, "accept_ownership")]), /not the pending owner/i));
await ownerCall("transfer_ownership(0) (cancel)", "transfer_ownership", [0]);
check("ownership: cancelled proposal can't be accepted", refused(await exec(stranger, [call(LOCKER, "accept_ownership")]), /not the pending owner/i));

// ── nobody can move the liquidity or the NFT ───────────────────────────────────────────────
const lpEnd = await lpState();
check("after every owner power + 4 collects: same position liquidity, pool liquidity, NFT owner = locker", lpEnd.liq === lp0.liq && lpEnd.poolLiq === lp0.poolLiq && same(lpEnd.nftOwner, LOCKER), `${lp0.liq} -> ${lpEnd.liq}`);
for (const who of [owner, creator, newCreator, stranger]) {
  const tries = {
    nftTransfer: await exec(who, [call(C.EKUBO.positionsNft, "transfer_from", [LOCKER, who.addr, id, 0n])]),
    nftApprove: await exec(who, [call(C.EKUBO.positionsNft, "approve", [who.addr, id, 0n])]),
    withdraw: await exec(who, [call(C.EKUBO.positions, "withdraw_v2", [id, ...E.poolKeyFelts(key), ...bounds, lpEnd.liq, 0n, 0n])]),
    withdraw1: await exec(who, [call(C.EKUBO.positions, "withdraw", [id, ...E.poolKeyFelts(key), ...bounds, 1n, 0n, 0n, 1n])]),
    collectFees: await exec(who, [call(C.EKUBO.positions, "collect_fees", [id, ...E.poolKeyFelts(key), ...bounds])]),
    burn: await exec(who, [call(C.EKUBO.positions, "unsafe_burn", [id])]),
  };
  const leaked = Object.entries(tries).filter(([, r]) => r.ok).map(([k]) => k);
  check(`${who.label}: can't transfer/approve the NFT, withdraw (all or 1 unit), collect directly or burn`, leaked.length === 0, leaked.length ? `LANDED ${leaked}` : "");
}
check("liquidity unchanged after every attempt", (await lpState()).liq === lp0.liq);

const pass = out.filter(Boolean).length;
console.log(`\n${pass}/${out.length} PASS`);
console.log(JSON.stringify({ pass, total: out.length, locker: LOCKER, taxPool: TAXPOOL, token, ...result }));
process.exit(pass === out.length ? 0 : 1);
