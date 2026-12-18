// Opt-in e2e (not in npm test): utility-token tax (inside the pool fee) and the StarkPadVault
// (token + LP locks) on a local MAINNET FORK with the contracts deployed by
// `node cairo/scripts/deploy.mjs --rpc http://127.0.0.1:5071/rpc`.
//   node --conditions=react-server scripts/starknet-fork-tools.mjs
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
process.env.STARKNET_RPC_TIMEOUT_MS = "120000";
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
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
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const out = [];
const check = (n, ok, x = "") => { out.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${n} ${x}`); };
const bal = async (tok, who) => { const r = await R.snCall(tok, "balance_of", [who]); return BigInt(r[0]) + (BigInt(r[1]) << 128n); };
const hx = (v) => "0x" + BigInt(v).toString(16);
const STRK = C.STRK.address;
const [creator, trader, holder, lp, stranger] = [0, 1, 2, 3, 4].map((i) => accts[i].address);

// ── utility token: 6% tax, 20% of its token side burned ─────────────────────────────────────
const plan = await L.planLaunch({ creator, name: "Utility Tax", symbol: "UTIL", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", protection: "off", holdersPct: 50, kind: "utility", taxPct: 6, burnPct: 20 });
const key = { ...plan.price.key, fee: BigInt(plan.price.key.fee) };
check("pool fee = 1% + 6% tax, spacing 131028", key.fee === C.LAUNCH_FEE + (600n << 128n) / 10000n && key.tickSpacing === 131028, `${key.fee} / ${key.tickSpacing}`);
const meme7 = await L.planLaunch({ creator, name: "x", symbol: "X", supply: 1e9, poolPct: 95, quote: "STRK", startMcapUsd: 5000, kind: "meme", taxPct: 3 }).catch((e) => ({ err: e.message }));
check("a meme's tax is capped at 2%", !!meme7.err && /0-2%/.test(meme7.err), meme7.err);
const launch = await exec(0, plan.calls);
check("utility launch lands", launch.ok, launch.reason.slice(0, 200));
const token = plan.token;
for (let i = 0; i < 4; i++) {
  await exec(1, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 300n * 10n ** 18n, minOut: 0n, recipient: trader }));
  await exec(1, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: (await bal(token, trader)) / 2n, minOut: 0n, recipient: trader }));
}
const before = { cS: await bal(STRK, creator), cT: await bal(token, creator), dead: await bal(token, "0xdead") };
const col = await exec(4, [{ contract_address: V2.locker, entry_point: "collect", calldata: [hx(plan.nftId)] }]);
check("collect works on a taxed pool", col.ok, col.reason.slice(0, 160));
const SEL = BigInt(hash.getSelectorFromName("Collected"));
const ev = (col.rc?.events ?? []).find((e) => BigInt(e.from_address) === BigInt(V2.locker) && BigInt(e.keys[0]) === SEL);
const d = ev.data.map((x) => BigInt(x));
const u = (i) => d[i] + (d[i + 1] << 128n);
const [qAmt, tAmt] = [d[0], d[1]];
const [toPlatQ, toHoldQ, toCreQ, toPlatT, burnedT, toCreT, taxQ, taxT, taxBurn] = [u(2), u(4), u(6), u(8), u(10), u(12), u(14), u(16), u(18)];
const taxQ128 = (600n << 128n) / 10000n;
check("6/7 of the quote fees are the creator's tax", taxQ === (qAmt * taxQ128) / key.fee && taxQ * 7n >= qAmt * 6n - 7n, `${taxQ} of ${qAmt}`);
check("6/7 of the token fees are tax; 20% of that burned", taxT === (tAmt * taxQ128) / key.fee && taxBurn === (taxT * 2000n) / 10000n, `${taxT} burn ${taxBurn}`);
check("the 1% base keeps the usual split (20% STARKPad, holders, creator)", toPlatQ === ((qAmt - taxQ) * 2000n) / 10000n && toPlatQ + toHoldQ + toCreQ + taxQ === qAmt);
const after = { cS: await bal(STRK, creator), cT: await bal(token, creator), dead: await bal(token, "0xdead") };
check("the creator received tax + their base share", after.cS - before.cS === taxQ + toCreQ && after.cT - before.cT === taxT - taxBurn + toCreT, `${after.cS - before.cS}`);
check("burned = tax burn + holders' token share", after.dead - before.dead === taxBurn + burnedT);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const q = await SW.planSwap({ taker: trader, sell: STRK, buy: token, amount: "10", slippageBps: 100 }).catch((e) => ({ err: e.message }));
check("the app quotes and dry-runs a swap on the taxed pool", !q.err && BigInt(q.buy?.expected ?? 0) > 0n, q.err ?? q.route);

// ── vault: token lock ───────────────────────────────────────────────────────────────────────
const amount = (await bal(token, trader)) / 4n;
const now = Number((await provider.getBlock("latest")).timestamp);
const lk = await exec(1, [
  { contract_address: token, entry_point: "approve", calldata: [V2.vault, hx(amount), "0x0"] },
  { contract_address: V2.vault, entry_point: "lock_tokens", calldata: [token, hx(amount), "0x0", hx(now + 3600), trader] },
]);
check("lock tokens", lk.ok, lk.reason.slice(0, 160));
const count = Number(BigInt((await R.snCall(V2.vault, "lock_count"))[0]));
const early = await exec(1, [{ contract_address: V2.vault, entry_point: "withdraw", calldata: [hx(count)] }]);
check("can't withdraw before the date", !early.ok && /still locked/i.test(early.reason));
const other = await exec(4, [{ contract_address: V2.vault, entry_point: "withdraw", calldata: [hx(count)] }]);
check("a stranger can't withdraw", !other.ok && /not the lock owner/i.test(other.reason));
const shorter = await exec(1, [{ contract_address: V2.vault, entry_point: "extend", calldata: [hx(count), hx(now + 60)] }]);
check("a lock can't be shortened", !shorter.ok && /only extend/i.test(shorter.reason));
const mine = await R.snCall(V2.vault, "locks_of", [trader]);
check("the owner's locks are listed", mine.map((x) => BigInt(x)).includes(BigInt(count)));
// Someone else's lock FOR the trader (dust spam) lands in the trader's gift list, never its own.
await exec(1, [{ contract_address: token, entry_point: "transfer", calldata: [stranger, "0x10", "0x0"] }]);
const dust = await exec(4, [
  { contract_address: token, entry_point: "approve", calldata: [V2.vault, "0x1", "0x0"] },
  { contract_address: V2.vault, entry_point: "lock_tokens", calldata: [token, "0x1", "0x0", hx(now + 3600), trader] },
]);
const mine2 = await R.snCall(V2.vault, "locks_of", [trader]);
const gifts = Number(BigInt((await R.snCall(V2.vault, "gift_count", [trader]))[0]));
check("a stranger's lock for a wallet can't bury that wallet's own list", dust.ok && mine2.length === mine.length && gifts >= 1, dust.reason?.slice(0, 120));
const tot = await R.snCall(V2.vault, "locked_total", [token]);
check("the vault's locked total counts the locks", BigInt(tot[0]) >= amount);
await raw("devnet_increaseTime", { time: 3700 });
await raw("devnet_createBlock");
const b0 = await bal(token, trader);
const wd = await exec(1, [{ contract_address: V2.vault, entry_point: "withdraw", calldata: [hx(count)] }]);
check("after the date the owner withdraws exactly the locked amount", wd.ok && (await bal(token, trader)) - b0 === amount, wd.reason.slice(0, 120));
const twice = await exec(1, [{ contract_address: V2.vault, entry_point: "withdraw", calldata: [hx(count)] }]);
check("and only once", !twice.ok && /already withdrawn/i.test(twice.reason));

// ── vault: LP position lock ─────────────────────────────────────────────────────────────────
// The taxed pool takes no outside liquidity (its tax-pool extension: only the launch position),
// so the LP lock runs on an untaxed launch pool, just above its price.
const taxedPP = await R.snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(key));
const taxedTick = Number(BigInt(taxedPP[2])) * (BigInt(taxedPP[3]) ? -1 : 1);
const tsp = key.tickSpacing;
const taxedRange = BigInt(token) < BigInt(STRK) ? [Math.ceil((taxedTick + 1) / tsp) * tsp, Math.ceil((taxedTick + 1) / tsp) * tsp + 4 * tsp] : [Math.floor(taxedTick / tsp) * tsp - 4 * tsp, Math.floor(taxedTick / tsp) * tsp];
const tiT = (t) => ["0x" + Math.abs(t).toString(16), t < 0 ? "0x1" : "0x0"];
const outsider = await exec(1, [
  { contract_address: token, entry_point: "transfer", calldata: [C.EKUBO.positions, hx((await bal(token, trader)) / 10n), "0x0"] },
  { contract_address: C.EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...E.poolKeyFelts(key), ...tiT(taxedRange[0]), ...tiT(taxedRange[1]), "0x0"] },
]);
check("the taxed pool refuses outside liquidity (tax-pool extension)", !outsider.ok && /launch tx only/.test(outsider.reason), outsider.reason.slice(0, 160));
const plain = await L.planLaunch({ creator: holder, name: "Plain Pool", symbol: "PLAIN", supply: 1_000_000_000, poolPct: 100, quote: "STRK", startMcapUsd: 5000, protection: "off" });
const plainL = await exec(2, plain.calls);
check("an untaxed launch for the LP lock", plainL.ok, plainL.reason.slice(0, 160));
{
const key = { ...plain.price.key, fee: BigInt(plain.price.key.fee) };
const token = plain.token;
await exec(1, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 300n * 10n ** 18n, minOut: 0n, recipient: trader }));
const pp = await R.snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(key));
const tick = Number(BigInt(pp[2])) * (BigInt(pp[3]) ? -1 : 1);
const s = key.tickSpacing;
const tokenIs0 = BigInt(token) < BigInt(STRK);
// single-sided in the launched token: above the price if it is token0, below if token1
const [lo, hi] = tokenIs0 ? [Math.ceil((tick + 1) / s) * s, Math.ceil((tick + 1) / s) * s + 4 * s] : [Math.floor(tick / s) * s - 4 * s, Math.floor(tick / s) * s];
const ti = (t) => [hx(Math.abs(t)), t < 0 ? "0x1" : "0x0"];
const lpAmt = (await bal(token, trader)) / 4n;
await exec(1, [{ contract_address: token, entry_point: "transfer", calldata: [lp, hx(lpAmt), "0x0"] }]);
const nextId = BigInt((await R.snCall(C.EKUBO.positionsNft, "get_next_token_id"))[0]);
const mint = await exec(3, [
  { contract_address: token, entry_point: "transfer", calldata: [C.EKUBO.positions, hx(lpAmt), "0x0"] },
  { contract_address: C.EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...E.poolKeyFelts(key), ...ti(lo), ...ti(hi), "0x0"] },
]);
check("an LP position minted", mint.ok, mint.reason.slice(0, 160));
const lpLock = await exec(3, [
  { contract_address: C.EKUBO.positionsNft, entry_point: "approve", calldata: [V2.vault, hx(nextId), "0x0"] },
  { contract_address: V2.vault, entry_point: "lock_nft", calldata: [C.EKUBO.positionsNft, hx(nextId), "0x0", hx(Number((await provider.getBlock("latest")).timestamp) + 86400 * 30), lp] },
]);
check("lock the LP position for 30 days", lpLock.ok, lpLock.reason.slice(0, 160));
const lpId = Number(BigInt((await R.snCall(V2.vault, "lock_count"))[0]));
const owner = await R.snCall(C.EKUBO.positionsNft, "owner_of", [nextId, 0n]);
check("the vault holds the position", BigInt(owner[0]) === BigInt(V2.vault));
// trade through the range so it earns fees
await exec(1, E.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: 3000n * 10n ** 18n, minOut: 0n, recipient: trader }));
await exec(1, E.swapCalls({ key, tokenIn: token, tokenOut: STRK, amountIn: (await bal(token, trader)) / 2n, minOut: 0n, recipient: trader }));
const s0 = await bal(STRK, lp), t0 = await bal(token, lp);
const fees = await exec(3, [{ contract_address: V2.vault, entry_point: "collect_fees", calldata: [hx(lpId), ...E.poolKeyFelts(key), ...ti(lo), ...ti(hi)] }]);
const gotFees = (await bal(STRK, lp)) - s0 + (await bal(token, lp)) - t0;
check("the owner collects the locked position's fees", fees.ok && gotFees > 0n, `${fees.reason.slice(0, 120)} got ${gotFees}`);
const strangerFees = await exec(4, [{ contract_address: V2.vault, entry_point: "collect_fees", calldata: [hx(lpId), ...E.poolKeyFelts(key), ...ti(lo), ...ti(hi)] }]);
check("nobody else can collect them", !strangerFees.ok && /not the lock owner/i.test(strangerFees.reason));
const earlyLp = await exec(3, [{ contract_address: V2.vault, entry_point: "withdraw", calldata: [hx(lpId)] }]);
check("the position can't leave before the date", !earlyLp.ok && /still locked/i.test(earlyLp.reason));
const xfer = await exec(3, [{ contract_address: V2.vault, entry_point: "transfer_lock", calldata: [hx(lpId), holder] }]);
const lockNow = await R.snCall(V2.vault, "lock", [hx(lpId)]);
check("the lock can be handed to another wallet", xfer.ok && BigInt(lockNow[4]) === BigInt(holder), lockNow[4]);
}
console.log(`\n${out.filter((x) => !x).length} failed of ${out.length}`);
process.exit(out.every(Boolean) ? 0 : 1);
