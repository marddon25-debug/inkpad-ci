// Opt-in e2e (not in npm test): a StarkPad v2 launch on a local MAINNET FORK (real Ekubo), signed by
// devnet's predeployed test accounts, after cairo/scripts/deploy.mjs has deployed the contracts on
// that fork:
//   starknet-devnet --seed 0 --port 5071 --host 127.0.0.1 --accounts 6 \
//     --fork-network https://starknet-rpc.publicnode.com --initial-balance 1000000000000000000000000
//   (fund the deployer on the fork) && node cairo/scripts/deploy.mjs --rpc http://127.0.0.1:5071/rpc
//   node --conditions=react-server scripts/starknet-fork-v2.mjs
// Proves: the launch lands as v2 and registers in the locker; launch protection caps buys and
// wallets (and the app explains it), never sells or the creator; the window ends; fees from real
// trades are collected and split (StarkPad / holders / creator, token side burned); rewards are
// pro rata, claimable, and stay with the holder who earned them; nobody can take the position,
// re-register it or change the platform; excluded addresses earn nothing.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
process.env.STARKNET_RPC_TIMEOUT_MS = "120000";
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";

const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const RW = await import(`${WEB}/lib/server/starknet/rewards.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { V2 } = await import(`${WEB}/lib/starknet/v2.ts`);

const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
const provider = new RpcProvider({ nodeUrl: DEV });
const acct = (i) => new Account({ provider, address: accts[i].address, signer: accts[i].private_key });
const exec = async (i, calls) => {
  try {
    const r = await acct(i).execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
};
const out = [];
const check = (n, ok, x = "") => { out.push(`${ok ? "PASS" : "FAIL"} ${n} ${x}`); console.log(`${ok ? "PASS" : "FAIL"} ${n} ${x}`); };
const bal = async (tok, who) => { const r = await R.snCall(tok, "balance_of", [who]); return BigInt(r[0]) + (BigInt(r[1]) << 128n); };
const u256at = (r, i) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const STRK = C.STRK.address;
const [creator, buyer, buyer2, keeper, friend] = [0, 1, 2, 3, 4].map((i) => accts[i].address);

// ── launch ────────────────────────────────────────────────────────────────────────────────────
const plan = await L.planLaunch({ creator, name: "Rewards Fork", symbol: "RWD", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "2000", protection: "standard", holdersPct: 50 });
check("plan is v2 with standard protection and 50% holder share", plan.version === 2 && plan.v2?.protectSecs === 300 && plan.v2?.holdersBps === 5000, JSON.stringify(plan.v2));
check("dry run passes", plan.sim.ok, plan.sim.revertReason ?? "");
const launch = await exec(0, plan.calls);
check("launch tx succeeded", launch.ok, launch.reason.slice(0, 300));
const evs = (launch.rc?.events ?? []).map((e) => ({ from: e.from_address, keys: e.keys, data: e.data }));
check("receipt checks: StarkPad token, position locked in the locker and registered", L.checkLaunchEvents(evs, { creator, token: plan.token, nftId: BigInt(plan.nftId) }) === "", L.checkLaunchEvents(evs, { creator, token: plan.token, nftId: BigInt(plan.nftId) }));
const token = plan.token;
const nftOwner = await R.snCall(C.EKUBO.positionsNft, "owner_of", [BigInt(plan.nftId), 0n]);
check("position NFT held by the locker", BigInt(nftOwner[0]) === BigInt(V2.locker));
const prot = await R.snCall(token, "protection");
const supply = BigInt(plan.supplyRaw);
const maxWallet = u256at(prot, 2), maxTx = u256at(prot, 4);
check("protection written: 5 min, 2% wallet, 1% tx", Number(BigInt(prot[1]) - BigInt(prot[0])) === 300 && maxWallet === supply * 200n / 10000n && maxTx === supply / 100n, `${prot}`);
const creatorBal = await bal(token, creator);
check("creator's opening buy is exempt (a buy above the 1% / 2% caps)", creatorBal - supply * 5n / 100n > maxWallet, `bought ${creatorBal - supply * 5n / 100n} vs cap ${maxWallet}`);

// ── anti-snipe ────────────────────────────────────────────────────────────────────────────────
const key = { ...plan.price.key, fee: BigInt(plan.price.key.fee) };
const buy = (i, strkWhole, minOut = 0n) => exec(i, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: BigInt(strkWhole) * 10n ** 18n, minOut, recipient: accts[i].address }));
const quoteOut = (strkWhole) => SW.quoteEkubo(key, STRK, BigInt(strkWhole) * 10n ** 18n);
// find a buy above max_tx
let big = 400;
while ((await quoteOut(big)) <= maxTx && big < 1e6) big *= 2;
const bigBuy = await buy(1, big);
check("a buy above 1% of supply reverts during the window", !bigBuy.ok && /max buy/i.test(bigBuy.reason), bigBuy.reason.slice(0, 160));
const planned = await SW.planSwap({ taker: buyer, sell: STRK, buy: token, amount: String(big), slippageBps: 100 }).catch((e) => ({ err: e.message }));
check("the app explains the launch cap instead of a raw revert", !!planned.err && /launch/i.test(planned.err), planned.err ?? "planned?!");
// The largest whole-STRK buy that stays under max_tx (binary search on the pool's own quote).
let lo = 1, hi = big;
while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if ((await quoteOut(m)) <= maxTx) lo = m; else hi = m; }
const small = lo;
const b1 = await buy(1, small);
check("a buy just under the per-buy cap fills", b1.ok, `${small} STRK: ${b1.reason.slice(0, 120)}`);
let filled = 0;
let wallet = await bal(token, buyer);
for (let k = 0; k < 6 && wallet + (await quoteOut(small)) <= maxWallet; k++) { const r = await buy(1, small); if (r.ok) filled++; wallet = await bal(token, buyer); }
const over = await buy(1, small);
check("buys that would take a wallet past 2% revert", !over.ok && /max wallet/i.test(over.reason), `${filled} more buys filled, then: ${over.reason.slice(0, 120)}`);
const sell = await exec(1, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: (await bal(token, buyer)) / 4n, minOut: 0n, recipient: buyer }));
check("selling during the window is never limited", sell.ok, sell.reason.slice(0, 160));
const bigToFriend = await exec(0, [{ contract_address: token, entry_point: "transfer", calldata: [friend, "0x" + (maxWallet * 2n).toString(16), "0x0"] }]);
check("the creator can still send allocations above the cap", bigToFriend.ok, bigToFriend.reason.slice(0, 120));

await raw("devnet_increaseTime", { time: 400 });
await raw("devnet_createBlock");
const afterWindow = await buy(2, big);
check("after the window a large buy fills", afterWindow.ok, afterWindow.reason.slice(0, 160));

// more volume both ways so the position earns fees in STRK and in the token
await buy(2, 500);
await exec(2, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: (await bal(token, buyer2)) / 3n, minOut: 0n, recipient: buyer2 }));

// ── fees and rewards ──────────────────────────────────────────────────────────────────────────
const info = await RW.rewardsInfo(token, buyer);
check("rewards info: v2 token, pending fees in both tokens", !!info && BigInt(info.pending.quote) > 0n && BigInt(info.pending.token) > 0n, JSON.stringify(info?.pending));
const platform = V2.platformRecipient;
const before = { pS: await bal(STRK, platform), cS: await bal(STRK, creator), tS: await bal(STRK, token), pT: await bal(token, platform), cT: await bal(token, creator), dead: await bal(token, "0xdead") };
// Rewards are shared on the balances at the moment of the deposit (before the collect's own
// token-side payouts), so snapshot them first.
const holders = [creator, buyer, buyer2, friend];
const balsPre = await Promise.all(holders.map((h) => bal(token, h)));
const eligiblePre = u256at(await R.snCall(token, "eligible_supply"), 0);
const col = await exec(3, info.calls.collect);
check("anyone can collect (a stranger did)", col.ok, col.reason.slice(0, 160));
// What was actually collected (the Collected event): Ekubo keeps part of the shown fees at collection.
const SEL_COLLECTED = BigInt(require("starknet").hash.getSelectorFromName("Collected"));
const ce = (col.rc?.events ?? []).find((e) => BigInt(e.from_address) === BigInt(V2.locker) && BigInt(e.keys[0]) === SEL_COLLECTED);
const collectedQ = BigInt(ce?.data[0] ?? 0), collectedT = BigInt(ce?.data[1] ?? 0);
check("the shown pending fees are what arrives (Ekubo keeps 20%)", collectedQ > 0n && collectedQ * 100n >= BigInt(info.pending.quote) * 99n && collectedQ * 100n <= BigInt(info.pending.quote) * 101n, `${collectedQ} of ${info.pending.quote} shown`);
const after = { pS: await bal(STRK, platform), cS: await bal(STRK, creator), tS: await bal(STRK, token), pT: await bal(token, platform), cT: await bal(token, creator), dead: await bal(token, "0xdead") };
const q = collectedQ, t = collectedT;
const qPlat = q * 2000n / 10000n, qHold = (q - qPlat) * 5000n / 10000n, qCre = q - qPlat - qHold;
const tPlat = t * 2000n / 10000n, tBurn = (t - tPlat) * 5000n / 10000n, tCre = t - tPlat - tBurn;
check("STRK fees: 20% to StarkPad", after.pS - before.pS === qPlat, `${after.pS - before.pS} vs ${qPlat}`);
check("STRK fees: holders' half of the rest deposited as rewards", after.tS - before.tS === qHold, `${after.tS - before.tS} vs ${qHold}`);
check("STRK fees: the creator gets the remainder", after.cS - before.cS === qCre, `${after.cS - before.cS} vs ${qCre}`);
check("token fees: 20% to StarkPad, holders' share burned, rest to the creator", after.pT - before.pT === tPlat && after.dead - before.dead === tBurn && after.cT - before.cT === tCre, `${after.pT - before.pT}/${tPlat} ${after.dead - before.dead}/${tBurn} ${after.cT - before.cT}/${tCre}`);

const eligible = BigInt((await R.snCall(token, "eligible_supply"))[0]) + (BigInt((await R.snCall(token, "eligible_supply"))[1]) << 128n);
const bals = await Promise.all(holders.map((h) => bal(token, h)));
const sumBal = bals.reduce((s, x) => s + x, 0n);
check("eligible supply = what holders hold (pool, locker, dead excluded)", eligible === sumBal + (await bal(token, platform)), `${eligible} vs ${sumBal}`);
void balsPre; void eligiblePre;
// A deposit streams over 24 h: right after it, nobody has a meaningful share yet...
const early = BigInt((await R.snCall(token, "claimable", [buyer]))[0]);
check("a deposit streams: right after collect almost nothing is claimable", early * 1000n <= qHold, `${early} of ${qHold}`);
// ...so a sniper who buys, triggers collect, claims and sells gets next to nothing.
await exec(2, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 2000n * 10n ** 18n, minOut: 0n, recipient: buyer2 })); // more fees to collect
const sniper = 5;
const sniperAddr = accts[sniper].address;
const s5 = await bal(STRK, sniperAddr);
const snipe = await exec(sniper, [
  ...E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 5000n * 10n ** 18n, minOut: 0n, recipient: sniperAddr }),
  { contract_address: V2.locker, entry_point: "collect", calldata: ["0x" + BigInt(plan.nftId).toString(16)] },
  { contract_address: token, entry_point: "claim", calldata: [] },
]);
// What the claim paid (RewardsClaimed in the receipt; nothing at all when there was nothing).
const SEL_CLAIMED = BigInt(require("starknet").hash.getSelectorFromName("RewardsClaimed"));
const paidEv = (snipe.rc?.events ?? []).find((e) => BigInt(e.from_address) === BigInt(token) && BigInt(e.keys[0]) === SEL_CLAIMED);
const sniped = paidEv ? BigInt(paidEv.data[0]) + (BigInt(paidEv.data[1]) << 128n) : 0n;
check("buy + collect + claim in one tx captures ~nothing", snipe.ok && sniped === 0n, `paid ${sniped}; ok=${snipe.ok}; STRK spent ${(s5 - (await bal(STRK, sniperAddr))) / 10n ** 18n}`);
// The rest of the holders: after the full 24 h, each one's share is pro rata to what they held.
const balsStream = await Promise.all(holders.map((h) => bal(token, h)));
const sharesBefore = await Promise.all(holders.map(async (h) => BigInt((await R.snCall(token, "claimable", [h]))[0])));
await raw("devnet_increaseTime", { time: 90000 });
await raw("devnet_createBlock");
const claims = await Promise.all(holders.map(async (h) => BigInt((await R.snCall(token, "claimable", [h]))[0])));
const gained = claims.map((c, i) => c - sharesBefore[i]);
const ratio = (i) => Number((gained[i] * 10n ** 12n) / (balsStream[i] || 1n));
const r0 = ratio(0);
const expected = claims;
void expected;
check("over the stream each holder earns pro rata to their balance", holders.every((_, i) => balsStream[i] === 0n || Math.abs(ratio(i) / r0 - 1) < 0.001), holders.map((_, i) => ratio(i)).join(" "));
const totalDeposited = u256at(await R.snCall(token, "reward_totals"), 0);
const others = await Promise.all([sniperAddr, platform].map(async (h) => BigInt((await R.snCall(token, "claimable", [h]))[0])));
const claimedSoFar = u256at(await R.snCall(token, "reward_totals"), 2);
const sumClaims = claims.reduce((s, x) => s + x, 0n) + others.reduce((s, x) => s + x, 0n) + claimedSoFar;
check("after 24 h the holders' rewards add up to what was deposited (dust only)", sumClaims <= totalDeposited && sumClaims * 1000n >= totalDeposited * 990n, `${sumClaims} of ${totalDeposited}`);
const coreClaim = BigInt((await R.snCall(token, "claimable", [C.EKUBO.core]))[0]);
check("the pool (Ekubo core) earns nothing", coreClaim === 0n);

// a transfer after the deposit doesn't move earned rewards
const claimBefore = claims[1];
await exec(1, [{ contract_address: token, entry_point: "transfer", calldata: [keeper, "0x" + (bals[1] / 2n).toString(16), "0x0"] }]);
const claimKept = BigInt((await R.snCall(token, "claimable", [buyer]))[0]);
const claimNew = BigInt((await R.snCall(token, "claimable", [keeper]))[0]);
check("rewards stay with the holder who earned them", claimKept === claimBefore && claimNew === 0n, `${claimKept}/${claimBefore} new ${claimNew}`);
const s0 = await bal(STRK, buyer);
const claim = await exec(1, [{ contract_address: token, entry_point: "claim", calldata: [] }]);
const s1 = await bal(STRK, buyer);
check("claim pays the holder their rewards in STRK", claim.ok && s1 - s0 > 0n && s1 + 0n >= s0, `${s1 - s0} (claimable ${claimBefore}; gas is paid in STRK too)`);
check("nothing left to claim afterwards", BigInt((await R.snCall(token, "claimable", [buyer]))[0]) === 0n);
const info2 = await RW.rewardsInfo(token, buyer2);
const c2 = await exec(2, info2.calls.claim);
check("the app's claim (collect + claim) works", c2.ok, c2.reason.slice(0, 160));

// ── the locker's guard rails ──────────────────────────────────────────────────────────────────
// Locking dust and keeping the real pool: a launch that pools only 1% into the registered
// position is refused by the locker itself.
const plan2 = await L.planLaunch({ creator: accts[4].address, name: "Dust Lock", symbol: "DUST", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "0", protection: "off", holdersPct: 0 });
const dust = plan2.calls.map((c) => (c.entry_point === "transfer" && BigInt(c.contract_address) === BigInt(plan2.token) && BigInt(c.calldata[0]) === BigInt(C.EKUBO.positions) ? { ...c, calldata: [c.calldata[0], "0x" + (BigInt(plan2.supplyRaw) / 100n).toString(16), "0x0"] } : c));
const dustRes = await exec(4, dust);
check("the locker refuses a position holding under 80% of supply", !dustRes.ok && /80%/.test(dustRes.reason), dustRes.reason.slice(0, 120));
const steal = await exec(2, [{ contract_address: C.EKUBO.positionsNft, entry_point: "transfer_from", calldata: [V2.locker, accts[2].address, "0x" + BigInt(plan.nftId).toString(16), "0x0"] }]);
check("nobody can take the position out of the locker", !steal.ok);
const rereg = await exec(2, [{ contract_address: V2.locker, entry_point: "register", calldata: ["0x" + BigInt(plan.nftId).toString(16), ...E.poolKeyFelts(key), ...[plan.price.lower, plan.price.upper].flatMap((x) => ["0x" + Math.abs(x).toString(16), x < 0 ? "0x1" : "0x0"]), token, "0x0", "0x0", "0x0"] }]);
check("a registered position can't be re-registered", !rereg.ok && /registered/i.test(rereg.reason), rereg.reason.slice(0, 100));
const setp = await exec(2, [{ contract_address: V2.locker, entry_point: "set_platform", calldata: [accts[2].address, "0x0"] }]);
check("only the owner can change the platform share", !setp.ok && /owner/i.test(setp.reason));
const hijack = await exec(2, [{ contract_address: V2.locker, entry_point: "set_creator", calldata: ["0x" + BigInt(plan.nftId).toString(16), accts[2].address] }]);
check("only the creator can redirect the creator share", !hijack.ok && /creator/i.test(hijack.reason));

console.log("\n" + out.filter((l) => l.startsWith("FAIL")).length + " failed of " + out.length);
if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
