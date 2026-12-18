// Opt-in (not in npm test): STARKPad's user-facing safety properties, verified on a local MAINNET
// FORK against the contracts already live on mainnet (lib/starknet/v2.json). Nothing is deployed
// except throwaway test accounts and the test launches themselves; nothing is written to the app.
//   starknet-devnet --seed 0 --port 5071 --host 127.0.0.1 --accounts 6 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> \
//     --fork-upstream-caching true --initial-balance 1000000000000000000000000
//   node --conditions=react-server scripts/starknet-fork-invariants.mjs
// Properties (each check prints PASS / FAIL / INFO / UNTESTED with the exact numbers):
//   P1 locked liquidity stays locked       P5 the launch protection window
//   P2 the locker's fee split               P6 holder rewards
//   P3 sells always work                    P7 the listing checks (registerLaunch)
//   P4 the tax-pool extension               P8 the vault's time locks
import { register, createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, ec } = require("starknet");
process.env.STARKNET_RPC_URL = process.env.FORK_RPC ?? "http://127.0.0.1:5071/rpc";
process.env.STARKNET_RPC_TIMEOUT_MS = process.env.STARKNET_RPC_TIMEOUT_MS ?? "180000";
// .env.local's KV is PRODUCTION: never let a fork run write to it.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
// registerLaunch's local fallback store writes under <cwd>/.data: keep fork listings out of the app.
const DATA = process.env.INVARIANTS_DATA_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), "starkpad-invariants-"));
fs.mkdirSync(DATA, { recursive: true });
process.chdir(DATA);
// No per-transaction tip scan on the fork (about 10x faster).
const execute0 = Account.prototype.execute;
Account.prototype.execute = function (calls, details = {}) { return execute0.call(this, calls, { tip: 0n, ...details }); };

const DEV = process.env.STARKNET_RPC_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raw = async (method, params = {}) => {
  for (let k = 0; ; k++) {
    const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (j.error && /429|Too Many/i.test(JSON.stringify(j.error)) && k < 8) { await sleep(5000 * (k + 1)); continue; }
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
    return j.result;
  }
};
const accts = await raw("devnet_getPredeployedAccounts");
const FEE_WALLET = accts[5].address; // stands in for STARKPad's launch-fee wallet: fees ON, as in production
process.env.STARKPAD_FEE_RECIPIENT = FEE_WALLET;
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const ENC = await import(`${WEB}/lib/starknet/encode.ts`);
const { V2, PROTECTION } = await import(`${WEB}/lib/starknet/v2.ts`);
const provider = new RpcProvider({ nodeUrl: DEV });

// ── plumbing ──────────────────────────────────────────────────────────────────────────────────
const limited = (e) => /429|Too Many Requests/i.test(String(e?.message ?? e) + JSON.stringify(e?.data ?? ""));
async function retry(f) { for (let k = 0; ; k++) { try { return await f(); } catch (e) { if (!limited(e) || k >= 8) throw e; await sleep(5000 * (k + 1)); } } }
const snCall = (...a) => retry(() => R.snCall(...a));
const planLaunch = (...a) => retry(() => L.planLaunch(...a));
const hx = (v) => "0x" + BigInt(v).toString(16);
const same = (a, b) => BigInt(a) === BigInt(b);
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const ti = (t) => [hx(Math.abs(t)), t < 0 ? "0x1" : "0x0"];
const SEL = (n) => BigInt(hash.getSelectorFromName(n));
const [TRANSFER, COLLECTED, CLAIMED, SWAPPED, FEES_COLLECTED] = ["Transfer", "Collected", "RewardsClaimed", "Swapped", "FeesCollected"].map(SEL);
const STRK = C.STRK.address;
const DEAD = "0xdead";
const MAG = 1n << 128n;
const pct = (x, supply) => `${(Number((x * 1_000_000n) / (supply || 1n)) / 10_000).toFixed(4)}%`;
const strk = (x) => `${(Number(x) / 1e18).toFixed(4)} STRK`;

const results = [];
const PROPS = {
  P1: "Locked liquidity stays locked", P2: "Fee split", P3: "Sells always work", P4: "Tax extension",
  P5: "Protection window", P6: "Holder rewards", P7: "Listing checks (registerLaunch)", P8: "Vault",
};
function check(p, name, ok, detail = "") { results.push({ p, name, v: ok ? "PASS" : "FAIL", detail }); console.log(`${ok ? "PASS" : "FAIL"} [${p}] ${name}${detail ? `  -- ${detail}` : ""}`); }
function info(p, name, detail) { results.push({ p, name, v: "INFO", detail }); console.log(`INFO [${p}] ${name}  -- ${detail}`); }
function untested(p, name, why) { results.push({ p, name, v: "UNTESTED", detail: why }); console.log(`UNTESTED [${p}] ${name}  -- ${why}`); }
const refused = (r, re) => !r.ok && (re ? re.test(r.reason) : true);
const why = (r) => (r.ok ? "landed" : [...new Set((r.reason.match(/\('([^']+)'\)/g) ?? []).map((m) => m.slice(2, -2)))].join(" / ") || r.reason.replace(/\s+/g, " ").slice(-160));

// Actors: devnet's predeployed accounts, throwaway OZ accounts deployed on the fork, and
// impersonated mainnet accounts (devnet_impersonateAccount: no key involved).
const pre = (i, label) => ({ addr: ENC.snAddress(accts[i].address), acct: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }), imp: false, label });
const imp = async (addr, label) => { await raw("devnet_impersonateAccount", { account_address: addr }); return { addr: ENC.snAddress(addr), acct: new Account({ provider, address: addr, signer: "0x1" }), imp: true, label }; };
async function exec(actor, calls) {
  let r;
  for (let k = 0; k < 6; k++) {
    try {
      const tx = await actor.acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), actor.imp ? { skipValidate: true } : {});
      const rc = await provider.waitForTransaction(tx.transaction_hash);
      r = { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, hash: tx.transaction_hash };
    } catch (e) { r = { ok: false, reason: String(e?.message ?? e) }; }
    if (r.ok || !/429|Too Many Requests/i.test(r.reason)) return r;
    await sleep(5000 * (k + 1));
  }
  return r;
}
const call = (to, entry, calldata = []) => ({ contract_address: to, entry_point: entry, calldata: calldata.map((x) => (typeof x === "string" ? x : hx(x))) });
const xferCall = (token, to, amt) => call(token, "transfer", [to, amt & ((1n << 128n) - 1n), amt >> 128n]);
const bal = async (tok, who) => u256(await snCall(tok, "balance_of", [who]));
const xfers = (rc, token) => (rc?.events ?? []).filter((e) => same(e.from_address, token) && BigInt(e.keys[0]) === TRANSFER).map((e) => (e.keys.length >= 3 ? { from: e.keys[1], to: e.keys[2], amt: u256(e.data, 0) } : { from: e.data[0], to: e.data[1], amt: u256(e.data, 2) }));
const sumX = (rc, token, from, to) => xfers(rc, token).filter((x) => (from === null || same(x.from, from)) && (to === null || same(x.to, to))).reduce((s, x) => s + x.amt, 0n);
const evOf = (rc, from, sel) => (rc?.events ?? []).filter((e) => same(e.from_address, from) && BigInt(e.keys[0]) === sel);
const blockTs = async (n) => Number((await raw("starknet_getBlockWithTxHashes", { block_id: n === undefined ? "latest" : { block_number: n } })).timestamp);
const tick = async (secs) => { await raw("devnet_increaseTime", { time: secs }); await raw("devnet_createBlock"); };
const nowTs = async () => { await raw("devnet_createBlock"); return blockTs(); };

async function newWallet(label) {
  const classHash = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: accts[0].address });
  const priv = "0x" + (BigInt("0x" + crypto.randomBytes(31).toString("hex")) >> 4n).toString(16);
  const pub = ec.starkCurve.getStarkKey(priv);
  const address = hash.calculateContractAddressFromHash(pub, classHash, [pub], 0);
  await raw("devnet_mint", { address, amount: 100_000 * 1e18, unit: "FRI" });
  const acct = new Account({ provider, address, signer: priv });
  const d = await acct.deployAccount({ classHash, constructorCalldata: [pub], addressSalt: pub, contractAddress: address }, { tip: 0n });
  await provider.waitForTransaction(d.transaction_hash);
  return { addr: ENC.snAddress(address), acct, imp: false, label };
}

// Swaps: the Ekubo router (the app's own swapCalls) and AVNU's exchange through its Ekubo adapter.
const keyOf = (plan) => ({ ...plan.price.key, fee: BigInt(plan.price.key.fee) });
const routerSwap = (key, tokenIn, tokenOut, amountIn, recipient) => E.swapCalls({ key, tokenIn, tokenOut, amountIn, minOut: 0n, recipient });
const avnuSwap = (key, sellT, buyT, amount, beneficiary) => [
  call(sellT, "approve", [V2.avnuExchange, amount, 0n]),
  call(V2.avnuExchange, "multi_route_swap", [sellT, amount, 0n, buyT, 1n, 0n, 1n, 0n, beneficiary, 0n, 0n, 1n, sellT, buyT, C.EKUBO.core, 0xe8d4a51000n, 6n, ...E.poolKeyFelts(key), AVNU_DIST]),
];
// AVNU's Ekubo adapter takes a sqrt-ratio distance: a small one fills partly and STRANDS the rest in
// Ekubo's router (measured on the fork), so use one that never binds.
const AVNU_DIST = 2n ** 190n;
const quoteOut = (key, tokenIn, amt) => retry(() => SW.quoteEkubo(key, tokenIn, amt));
/** The largest STRK amount (raw) whose buy takes at most `target` tokens out of the pool now. */
async function strkFor(key, target) {
  let lo = 0n, hi = 10n ** 18n;
  while ((await quoteOut(key, STRK, hi)) <= target) { lo = hi; hi *= 2n; if (hi > 10n ** 27n) break; }
  for (let i = 0; i < 48 && hi - lo > 10n ** 12n; i++) { const m = (lo + hi) / 2n; if ((await quoteOut(key, STRK, m)) <= target) lo = m; else hi = m; }
  return lo;
}
const prot = async (token) => { const p = await snCall(token, "protection"); return { launched: Number(BigInt(p[0])), until: Number(BigInt(p[1])), maxWallet: u256(p, 2), maxTx: u256(p, 4) }; };
/** Seconds of protection left, after mining a fresh block (the next transaction is at least this late). */
const windowLeft = async (token) => (await prot(token)).until - (await nowTs());

async function listing(txHash) {
  try { const r = await retry(() => REG.registerLaunch(txHash)); return r.launch ? { listed: true, launch: r.launch } : { listed: false, reason: "pending" }; }
  catch (e) { return { listed: false, reason: String(e?.message ?? e) }; }
}
const tokenInfo = (nftId, key, lower, upper) => snCall(C.EKUBO.positions, "get_token_info", [hx(nftId), ...E.poolKeyFelts(key), ...ti(lower), ...ti(upper)]);
const posLiq = async (plan) => BigInt((await tokenInfo(plan.nftId, keyOf(plan), plan.price.lower, plan.price.upper))[4]);
const poolLiq = async (key) => BigInt((await snCall(C.EKUBO.core, "get_pool_liquidity", E.poolKeyFelts(key)))[0]);
const boundsOf = (plan) => [...ti(plan.price.lower), ...ti(plan.price.upper)];

/** Proposed registry rule (see the report): tokens of THIS token that left any Ekubo pool in a
 *  swap during the launch transaction, read from core's Swapped events - however the output was
 *  routed afterwards (Positions' clear, saved balances, another contract). */
function swappedOut(events, token) {
  let out = 0n;
  for (const e of events) {
    if (!same(e.from_address ?? e.from, C.EKUBO.core) || BigInt(e.keys[0]) !== SWAPPED) continue;
    const d = e.data; // locker, pool_key(5), params(amount i129, is_token1, sqrt_ratio_limit u256, skip_ahead), delta(amount0 i129, amount1 i129), ...
    const isT0 = same(d[1], token), isT1 = same(d[2], token);
    if (!isT0 && !isT1) continue;
    const mag = BigInt(d[isT0 ? 12 : 14]), neg = BigInt(d[isT0 ? 13 : 15]) === 1n;
    if (neg) out += mag;
  }
  return out;
}

// ── actors ────────────────────────────────────────────────────────────────────────────────────
const creatorA = pre(0, "creator A"), creatorB = pre(1, "creator B"), varCreator = pre(2, "variant creator"), stranger = pre(3, "stranger"), mkt = pre(4, "marketing wallet A"), feeW = pre(5, "fee wallet");
const W1 = await newWallet("W1"), W2 = await newWallet("W2"), W3 = await newWallet("W3"), SN = await newWallet("sniper"), W5 = await newWallet("W5");
const OWNER = await imp(V2.platformRecipient, "STARKPad owner");
const lockerOwnerAddr = (await snCall(V2.locker, "owner"))[0];
const LOCKER_OWNER = same(lockerOwnerAddr, V2.platformRecipient) ? OWNER : await imp(lockerOwnerAddr, "locker owner");
// Gas money (devnet_mint on the fork's STRK); predeployed accounts topped up so reruns never run dry.
for (const a of [OWNER.addr, LOCKER_OWNER.addr, ...accts.map((x) => x.address)]) await raw("devnet_mint", { address: a, amount: 1e24, unit: "FRI" });
console.log(`fork ${DEV}, data dir ${DATA}; locker owner ${lockerOwnerAddr}; wallets ${[W1, W2, W3, SN, W5].map((w) => `${w.label}=${w.addr.slice(0, 10)}`).join(" ")}`);

// ── deployed code: classes match v2.json, no upgrade, no admin over sells ─────────────────────
async function externals(addr) {
  // (devnet's getClassAt misses contracts deployed on the fork: go through the class hash)
  const ch = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: addr });
  const cls = await raw("starknet_getClass", { block_id: "latest", class_hash: ch });
  const abi = typeof cls.abi === "string" ? JSON.parse(cls.abi) : cls.abi;
  const ext = [];
  for (const it of abi) {
    if (it.type === "interface") for (const f of it.items) if (f.type === "function" && f.state_mutability === "external") ext.push(f.name);
    if (it.type === "function" && it.state_mutability === "external") ext.push(it.name);
  }
  return ext.sort();
}
for (const [n, a, c] of [["locker", V2.locker, V2.lockerClass], ["vault", V2.vault, V2.vaultClass], ["taxPool", V2.taxPool, V2.taxPoolClass]]) {
  const got = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: a });
  check(n === "locker" ? "P1" : n === "vault" ? "P8" : "P4", `${n} at v2.json's address runs v2.json's class`, same(got, c), got);
}
const lockerExt = await externals(V2.locker);
check("P1", "locker's only state-changing entry points: register, collect, set_platform, set_creator, transfer_ownership (no withdraw / transfer / upgrade)", lockerExt.join(",") === "collect,register,set_creator,set_platform,transfer_ownership", lockerExt.join(","));
const [platRec, platBps] = await snCall(V2.locker, "platform");
check("P2", "locker platform = (v2.json platformRecipient, 2000 bps)", same(platRec, V2.platformRecipient) && BigInt(platBps) === 2000n, `${platRec} ${BigInt(platBps)}`);
const PLATFORM = platRec, PLATFORM_BPS = BigInt(platBps);
const vaultExt = await externals(V2.vault);
check("P8", "vault's entry points: lock_tokens, lock_nft, extend, transfer_lock, withdraw, collect_fees (no admin, no upgrade)", vaultExt.join(",") === "collect_fees,extend,lock_nft,lock_tokens,transfer_lock,withdraw", vaultExt.join(","));

// ══ Launch A: untaxed, strict protection (15 min: 1% wallet, 0.5% buy), 50% holders, a marketing wallet ══
const planA = await planLaunch({ creator: creatorA.addr, name: "Invariant A", symbol: "INVA", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", protection: "strict", holdersPct: 50, feeWallet: mkt.addr });
check("P7", "planner: launch A is v2, strict protection, dry run ok", planA.version === 2 && planA.v2?.protectSecs === 900 && planA.sim.ok, planA.sim.revertReason ?? JSON.stringify(planA.v2));
const launchA = await exec(creatorA, planA.calls);
if (!launchA.ok) throw new Error(`launch A failed: ${launchA.reason.slice(0, 400)}`);
const A = planA.token, keyA = keyOf(planA), supply = BigInt(planA.supplyRaw);
const pA = await prot(A);
console.log(`launch A ${A} nft ${planA.nftId}; protect until +${pA.until - pA.launched}s maxTx ${pct(pA.maxTx, supply)} maxWallet ${pct(pA.maxWallet, supply)}`);
check("P4", "untaxed launch: pool key has no extension, the tax extension emitted nothing", same(keyA.extension, 0) && evOf(launchA.rc, V2.taxPool, SEL("LaunchPosition")).length === 0 && evOf(launchA.rc, V2.taxPool, SEL("PoolOpened")).length === 0, keyA.extension);
check("P5", "launch A protection written: 900 s, max wallet 1%, max buy 0.5%", pA.until - pA.launched === 900 && pA.maxWallet === supply / 100n && pA.maxTx === supply / 200n, `${pA.until - pA.launched}s ${pA.maxWallet} ${pA.maxTx}`);

// ── P5 + P3 on A, inside the window ───────────────────────────────────────────────────────────
const inWin = async (p, name, f) => { const left = await windowLeft(A); if (left < 25) return untested(p, name, `window over (${left}s left)`); return f(left); };
const amt04 = await strkFor(keyA, supply * 40n / 10_000n);
const amt07 = await strkFor(keyA, supply * 70n / 10_000n);
await inWin("P5", "a single buy above max buy (0.7% > 0.5%) reverts during the window", async (left) => {
  const r = await exec(W1, routerSwap(keyA, STRK, A, amt07, W1.addr));
  check("P5", "a single buy above max buy (0.7% > 0.5%) reverts during the window", refused(r, /max buy/i), `${strk(amt07)}: ${why(r)}; ${left}s left`);
});
await inWin("P5", "two 0.4% buys by one wallet in ONE transaction (same block, 0.8% > 0.5%) revert", async () => {
  const amtB = await strkFor(keyA, supply * 40n / 10_000n);
  const r = await exec(W1, [...routerSwap(keyA, STRK, A, amtB, W1.addr), ...routerSwap(keyA, STRK, A, amtB, W1.addr)]);
  check("P5", "two 0.4% buys by one wallet in ONE transaction (same block, 0.8% > 0.5%) revert", refused(r, /max buy/i), why(r));
});
await inWin("P5", "two buys to one wallet in one block from DIFFERENT senders (W2 buys for W1 + W1 buys) revert", async () => {
  // A second sender in the same transaction is impossible on Starknet; the strongest same-block case
  // that remains: one transaction routing two router outputs to the same recipient from a payer != recipient.
  const amtB = await strkFor(keyA, supply * 30n / 10_000n);
  const r = await exec(W2, [...routerSwap(keyA, STRK, A, amtB, W1.addr), ...routerSwap(keyA, STRK, A, amtB, W1.addr)]);
  check("P5", "two 0.3% buys paid by W2 for recipient W1 in one block (0.6% > 0.5%) revert", refused(r, /max buy/i), why(r));
});
let w1Buys = 0;
await inWin("P5", "buys under max buy fill in separate blocks until max wallet, then revert", async () => {
  const outs = [];
  for (let k = 0; k < 2; k++) {
    const a = await strkFor(keyA, supply * 40n / 10_000n);
    const b0 = await bal(A, W1.addr);
    const r = await exec(W1, routerSwap(keyA, STRK, A, a, W1.addr));
    if (r.ok) { w1Buys++; outs.push(pct((await bal(A, W1.addr)) - b0, supply)); }
  }
  const hold = await bal(A, W1.addr);
  const a = await strkFor(keyA, supply * 40n / 10_000n);
  const r = await exec(W1, routerSwap(keyA, STRK, A, a, W1.addr));
  check("P5", "two 0.4% buys (separate blocks) fill; the third (wallet -> ~1.2% > 1%) reverts with max wallet", w1Buys === 2 && refused(r, /max wallet/i), `filled ${outs.join(", ")} -> holds ${pct(hold, supply)}; third: ${why(r)}`);
});
await inWin("P5", "AVNU (pass-through): a buy above max buy reverts, one under it fills", async () => {
  const big = await strkFor(keyA, supply * 70n / 10_000n);
  const r1 = await exec(W2, avnuSwap(keyA, STRK, A, big, W2.addr));
  const small = await strkFor(keyA, supply * 40n / 10_000n);
  const b0 = await bal(A, W2.addr);
  const r2 = await exec(W2, avnuSwap(keyA, STRK, A, small, W2.addr));
  const got = (await bal(A, W2.addr)) - b0;
  check("P5", "AVNU (pass-through): 0.7% buy reverts (what AVNU hands on is checked), 0.4% buy fills", refused(r1, /max buy/i) && r2.ok && got > 0n && got <= pA.maxTx, `0.7%: ${why(r1)}; 0.4%: ${why(r2)} got ${pct(got, supply)}`);
});
await inWin("P5", "exempt recipients are not limited (fee wallet, creator)", async () => {
  const big = await strkFor(keyA, supply * 150n / 10_000n);
  const f0 = await bal(A, feeW.addr);
  const r1 = await exec(feeW, routerSwap(keyA, STRK, A, big, feeW.addr));
  const fGot = (await bal(A, feeW.addr)) - f0;
  check("P5", "STARKPad's fee wallet (exempt) buys 1.5% in one buy during the window", r1.ok && fGot > pA.maxTx, `${why(r1)} got ${pct(fGot, supply)}`);
  const big2 = await strkFor(keyA, supply * 100n / 10_000n);
  const c0 = await bal(A, creatorA.addr);
  const r2 = await exec(creatorA, routerSwap(keyA, STRK, A, big2, creatorA.addr));
  check("P5", "the creator (exempt as recipient) buys 1% during the window", r2.ok && (await bal(A, creatorA.addr)) - c0 > pA.maxTx, why(r2));
  const r3 = await exec(creatorA, [xferCall(A, W3.addr, supply * 300n / 10_000n)]);
  check("P5", "the creator sends 3% to a wallet during the window (allocations are not limited)", r3.ok && (await bal(A, W3.addr)) === supply * 3n / 100n, why(r3));
});
await inWin("P5", "Ekubo Positions as a recipient is limited like a wallet", async () => {
  const big = await strkFor(keyA, supply * 70n / 10_000n);
  const r = await exec(W5, [...E.swapCalls({ key: keyA, tokenIn: STRK, tokenOut: A, amountIn: big, minOut: 0n, recipient: C.EKUBO.positions })]);
  check("P5", "a 0.7% buy routed to Ekubo Positions (not a pass-through) reverts during the window", refused(r, /max buy/i), why(r));
});
// Vault during the window: locking is a hop into a pass-through; the unlock to a wallet is checked.
let w3Lock = 0n;
await inWin("P5", "vault (pass-through) during the window", async () => {
  const amt = (await bal(A, W3.addr)) / 2n;
  if (amt === 0n) return untested("P5", "vault: unlock inside the window", "W3 holds nothing to lock");
  const unlockAt = (await nowTs()) + 20;
  const r = await exec(W3, [call(A, "approve", [V2.vault, amt, 0n]), call(V2.vault, "lock_tokens", [A, amt, 0n, unlockAt, W3.addr])]);
  w3Lock = BigInt((await snCall(V2.vault, "lock_count"))[0]);
  await tick(30);
  const left = await windowLeft(A);
  const w = await exec(W3, [call(V2.vault, "withdraw", [w3Lock])]);
  check("P5", "vault: a holder locks more than max buy (to the vault: not limited); unlocking it to the wallet INSIDE the window is checked like a buy", r.ok && (amt > pA.maxTx ? refused(w, /max buy/i) : w.ok), `locked ${pct(amt, supply)} (lock ${w3Lock}); withdraw with ${left}s of window left: ${why(w)}`);
});
// P3: sells during the window
await inWin("P3", "sells during the window (untaxed A)", async () => {
  const h1 = await bal(A, W1.addr);
  const s1 = await exec(W1, routerSwap(keyA, A, STRK, h1 / 2n, W1.addr));
  check("P3", "A, window: a capped buyer sells half via the Ekubo router", s1.ok && (await bal(A, W1.addr)) === h1 - h1 / 2n, `${pct(h1 / 2n, supply)}: ${why(s1)}`);
  const h2 = await bal(A, W2.addr);
  const s0 = await bal(STRK, W2.addr);
  const s2 = await exec(W2, avnuSwap(keyA, A, STRK, h2, W2.addr));
  check("P3", "A, window: a buyer sells everything via AVNU", s2.ok && (await bal(A, W2.addr)) === 0n && (await bal(STRK, W2.addr)) > s0 - 10n ** 18n, `${pct(h2, supply)}: ${why(s2)}`);
  const h3 = await bal(A, W3.addr);
  const s3 = await exec(W3, routerSwap(keyA, A, STRK, h3 / 3n, W3.addr));
  check("P3", "A, window: an allocation holder (3% from the creator) sells 1% via the router", s3.ok, why(s3));
  // Edge: a sell bigger than the pool can take back. The router refunds the unfilled part, and the
  // refund is a transfer router -> wallet, which the window counts like a buy.
  const depth = (await snCall(C.EKUBO.router, "quote_swap", [...E.poolKeyFelts(keyA), ...ENC.u256(BigInt(A) < BigInt(STRK) ? C.MIN_SQRT_RATIO : C.MAX_SQRT_RATIO), "0x0", A, ...ENC.i129(supply * 20n / 100n)]));
  const consumed = BigInt(depth[BigInt(A) < BigInt(STRK) ? 0 : 2]);
  const h3b = await bal(A, W3.addr);
  const oversize = h3b; // 2%
  if (oversize > consumed + pA.maxTx) {
    const s4 = await exec(W3, routerSwap(keyA, A, STRK, oversize, W3.addr));
    const s5 = await exec(W3, routerSwap(keyA, A, STRK, consumed / 2n, W3.addr));
    info("P3", "A, window: a sell larger than the pool's depth", `pool could take back ${pct(consumed, supply)}; selling ${pct(oversize, supply)} -> ${why(s4)} (the router's refund of ~${pct(oversize - consumed, supply)} counts as a buy > 0.5%); selling ${pct(consumed / 2n, supply)} -> ${why(s5)}`);
  } else info("P3", "A, window: a sell larger than the pool's depth", `not reachable here: depth ${pct(consumed, supply)} vs holding ${pct(oversize, supply)}`);
});
// Griefing: tokens parked in the Ekubo router. Every router sell ends with clear(tokenIn), which
// hands the caller the router's WHOLE balance of the token; during the window that hand-out is
// checked like a buy. Anyone (here: the creator) can park more than max buy there for free.
await inWin("P3", "router sells during the window with tokens parked in the Ekubo router", async () => {
  const park = pA.maxTx + pA.maxTx / 5n;
  const pk = await exec(creatorA, [xferCall(A, C.EKUBO.router, park)]);
  const h1 = await bal(A, W1.addr);
  const s1 = await exec(W1, routerSwap(keyA, A, STRK, h1 / 2n, W1.addr));
  const sp = await retry(() => SW.planSwap({ taker: W1.addr, sell: A, buy: STRK, amount: String(Number(h1 / 4n) / 1e18), slippageBps: 300 })).catch((e) => ({ err: e.message }));
  const s2 = sp.err ? { ok: false, reason: `planner: ${sp.err}` } : await exec(W1, sp.calls);
  const s3 = await exec(W1, avnuSwap(keyA, A, STRK, h1 / 8n, W1.addr));
  const s3b = await exec(W1, routerSwap(keyA, A, STRK, h1 / 8n, W1.addr).slice(0, 3)); // the app's router sell minus its final clear(tokenIn)
  check("P3", "A, window: after someone parks 0.6% of supply in the Ekubo router (to the router: not limited), an ordinary holder's router sell still works", pk.ok && s1.ok, `park ${why(pk)}; W1 (holds ${pct(h1, supply)}) sells ${pct(h1 / 2n, supply)} via router: ${why(s1)}`);
  info("P3", "A, window, router parked: the app's own sell (planSwap) and an AVNU sell", `planSwap route ${sp.route ?? "-"}: ${why(s2)}; AVNU: ${why(s3)}; router sell WITHOUT clear(tokenIn): ${why(s3b)}`);
  const un = await exec(creatorA, [call(C.EKUBO.router, "clear", [A])]);
  info("P3", "A, window: the creator takes the parked tokens back whenever it likes (router -> creator is exempt)", `${why(un)}; router now holds ${await bal(A, C.EKUBO.router)}`);
  const s4 = await exec(W1, routerSwap(keyA, A, STRK, (await bal(A, W1.addr)) / 2n, W1.addr));
  check("P3", "A, window: once the router is empty again, the same router sell works", s4.ok, why(s4));
});
const leftA = await windowLeft(A);
info("P5", "launch A window time used by the in-window checks", `${900 - leftA}s of 900s`);

// ══ Launch B: taxed utility (6% tax, 20% of its token side burned), standard protection, no marketing wallet ══
const planB = await planLaunch({ creator: creatorB.addr, name: "Invariant B", symbol: "INVB", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", protection: "standard", holdersPct: 50, kind: "utility", taxPct: 6, burnPct: 20 });
const launchB = await exec(creatorB, planB.calls);
if (!launchB.ok) throw new Error(`launch B failed: ${launchB.reason.slice(0, 400)}`);
const B = planB.token, keyB = keyOf(planB);
const pB = await prot(B);
console.log(`launch B ${B} nft ${planB.nftId}; taxed fee ${keyB.fee} ext ${keyB.extension}`);
check("P4", "taxed launch: pool key carries the StarkPadTaxPool extension; it recorded the launch NFT as the pool's one position", same(keyB.extension, V2.taxPool) && evOf(launchB.rc, V2.taxPool, SEL("LaunchPosition")).some((e) => BigInt(e.data[2]) === BigInt(planB.nftId)), keyB.extension);
const inWinB = async (p, name, f) => { const left = await windowLeft(B); if (left < 20) return untested(p, name, `window over (${left}s left)`); return f(left); };
await inWinB("P3", "taxed B, window: router + AVNU buys and sells", async (left) => {
  const a = await strkFor(keyB, supply * 50n / 10_000n);
  const b1 = await exec(W1, routerSwap(keyB, STRK, B, a, W1.addr));
  const h = await bal(B, W1.addr);
  const s1 = await exec(W1, routerSwap(keyB, B, STRK, h / 2n, W1.addr));
  const a2 = await strkFor(keyB, supply * 50n / 10_000n);
  const b2 = await exec(W2, avnuSwap(keyB, STRK, B, a2, W2.addr));
  const h2 = await bal(B, W2.addr);
  const s2 = await exec(W2, avnuSwap(keyB, B, STRK, h2 / 2n, W2.addr));
  check("P3", "taxed B, window: buy + sell via the Ekubo router", b1.ok && s1.ok, `${why(b1)} / ${why(s1)}; ${left}s left`);
  check("P3", "taxed B, window: buy + sell via AVNU", b2.ok && s2.ok, `${why(b2)} / ${why(s2)}`);
  const big = await strkFor(keyB, supply * 150n / 10_000n);
  if ((await windowLeft(B)) < 10) return untested("P5", "taxed B (standard: 1% buy): a 1.5% buy reverts during the window", "window over");
  const r = await exec(W5, routerSwap(keyB, STRK, B, big, W5.addr));
  check("P5", "taxed B (standard: 1% buy): a 1.5% buy reverts during the window", refused(r, /max buy/i), why(r));
});

// ── after the windows ─────────────────────────────────────────────────────────────────────────
await tick(1000);
check("P5", "both windows are over", (await windowLeft(A)) < 0 && (await windowLeft(B)) < 0);
{
  const big = await strkFor(keyA, supply * 300n / 10_000n);
  const b0 = await bal(A, W5.addr);
  const r = await exec(W5, [...routerSwap(keyA, STRK, A, big / 2n, W5.addr), ...routerSwap(keyA, STRK, A, big / 2n, W5.addr)]);
  const got = (await bal(A, W5.addr)) - b0;
  check("P5", "after the window: two buys in one tx totalling ~3% (6x max buy, 3x max wallet) fill", r.ok && got > pA.maxWallet, `${why(r)} got ${pct(got, supply)}`);
  if (w3Lock && !BigInt((await snCall(V2.vault, "lock", [w3Lock]))[7])) {
    const w = await exec(W3, [call(V2.vault, "withdraw", [w3Lock])]);
    check("P5", "after the window the vault lock that was held back withdraws", w.ok, why(w));
  }
  const h = await bal(A, W5.addr);
  const s1 = await exec(W5, routerSwap(keyA, A, STRK, h / 3n, W5.addr));
  const s2 = await exec(W5, avnuSwap(keyA, A, STRK, h / 3n, W5.addr));
  check("P3", "A after the window: sells via the router and via AVNU", s1.ok && s2.ok, `${why(s1)} / ${why(s2)}`);
  const hb = await bal(B, W1.addr);
  const s3 = await exec(W1, routerSwap(keyB, B, STRK, hb, W1.addr));
  const hb2 = await bal(B, W2.addr);
  const s4 = await exec(W2, avnuSwap(keyB, B, STRK, hb2, W2.addr));
  check("P3", "taxed B after the window: sell everything via the router and via AVNU", s3.ok && s4.ok && (await bal(B, W1.addr)) === 0n && (await bal(B, W2.addr)) === 0n, `${why(s3)} / ${why(s4)}`);
}
// The creator has no lever over sells: the token's only state-changing functions are ERC20 + rewards,
// and the tax extension has no swap call points.
const tokenExt = await externals(A);
check("P3", "token's state-changing entry points are ERC20 + rewards only (no pause / blacklist / owner / upgrade)", tokenExt.join(",") === "approve,claim,claim_for,deposit_rewards,transfer,transferFrom,transfer_from", tokenExt.join(","));
const cps = (await snCall(C.EKUBO.core, "get_call_points", [V2.taxPool])).map((x) => Number(BigInt(x))).join("");
check("P3", "tax extension's core call points: before_initialize_pool + before_update_position only (never called on swaps)", cps === "10001000", cps);
// Even the creator's own lever-like calls leave sells working: re-pointing the fee share, depositing rewards.
{
  const r1a = await exec(mkt, [call(V2.locker, "set_creator", [planA.nftId, W5.addr])]);
  const r1b = await exec(W5, [call(V2.locker, "set_creator", [planA.nftId, mkt.addr])]);
  const r1 = r1a.ok ? r1b : r1a;
  const r2 = await exec(creatorA, [call(STRK, "approve", [A, 10n ** 18n, 0n]), call(A, "deposit_rewards", [10n ** 18n, 0n])]);
  const h = await bal(A, W1.addr);
  const s = await exec(W1, routerSwap(keyA, A, STRK, h / 2n, W1.addr));
  check("P3", "after the creator side's own actions (set_creator, deposit_rewards) a holder still sells", r1.ok && r2.ok && s.ok, `${why(r1)} / ${why(r2)} / sell ${why(s)}`);
}

// ══ P4: nobody else can add liquidity to the taxed pool ══
{
  const liq0 = await posLiq(planB);
  check("P4", "taxed B: the pool's liquidity is exactly the launch position's", liq0 > 0n && (await poolLiq(keyB)) === liq0, `${await poolLiq(keyB)} vs ${liq0}`);
  // buy some B for the LP attempts
  await exec(W5, routerSwap(keyB, STRK, B, 2000n * 10n ** 18n, W5.addr));
  const pp = await snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(keyB));
  const t = Number(BigInt(pp[2])) * (BigInt(pp[3]) ? -1 : 1), s = keyB.tickSpacing;
  const both = [Math.floor(t / s) * s - 2 * s, Math.ceil((t + 1) / s) * s + 2 * s];
  const lpAmt = (await bal(B, W5.addr)) / 4n;
  const mintAt = (who, lo, hi) => exec(who, [xferCall(B, C.EKUBO.positions, lpAmt), xferCall(STRK, C.EKUBO.positions, 10n ** 18n), call(C.EKUBO.positions, "mint_and_deposit_and_clear_both", [...E.poolKeyFelts(keyB), ...ti(lo), ...ti(hi), 0n])]);
  const r1 = await mintAt(W5, ...both);
  const r2 = await mintAt(W5, planB.price.lower, planB.price.upper);
  await exec(W5, [xferCall(B, creatorB.addr, lpAmt), xferCall(B, OWNER.addr, lpAmt)]);
  const r3 = await mintAt(creatorB, ...both);
  const r4 = await mintAt(OWNER, ...both);
  const r5 = await exec(W5, [xferCall(B, C.EKUBO.positions, lpAmt / 4n), xferCall(STRK, C.EKUBO.positions, 10n ** 18n), call(C.EKUBO.positions, "deposit", [planB.nftId, ...E.poolKeyFelts(keyB), ...boundsOf(planB), 0n])]);
  check("P4", "taxed B: liquidity adds refused for a trader (new range / the launch range), the creator, STARKPad's owner, and a deposit into the locked launch NFT", refused(r1, /launch tx only/) && refused(r2, /launch tx only/) && refused(r3, /launch tx only/) && refused(r4, /launch tx only/) && !r5.ok, [r1, r2, r3, r4, r5].map(why).join(" | "));
  check("P4", "taxed B: the pool still holds only the launch position, liquidity unchanged", (await poolLiq(keyB)) === liq0 && (await posLiq(planB)) === liq0);
  // Control: the untaxed pool takes outside liquidity (the extension is not involved). This LP NFT is
  // locked in the vault for P8.
}

// ══ P8 setup: an outside LP position on untaxed A and a token lock, both in the vault ══
await exec(W1, routerSwap(keyA, STRK, A, 3000n * 10n ** 18n, W1.addr));
const ppA = await snCall(C.EKUBO.core, "get_pool_price", E.poolKeyFelts(keyA));
const tA = Number(BigInt(ppA[2])) * (BigInt(ppA[3]) ? -1 : 1), sA = keyA.tickSpacing;
const lpRange = [Math.floor(tA / sA) * sA - 2 * sA, Math.ceil((tA + 1) / sA) * sA + 2 * sA];
const lpNft = BigInt((await snCall(C.EKUBO.positionsNft, "get_next_token_id"))[0]);
const lpMint = await exec(W1, [xferCall(A, C.EKUBO.positions, (await bal(A, W1.addr)) / 2n), xferCall(STRK, C.EKUBO.positions, 500n * 10n ** 18n), call(C.EKUBO.positions, "mint_and_deposit_and_clear_both", [...E.poolKeyFelts(keyA), ...ti(lpRange[0]), ...ti(lpRange[1]), 0n])]);
check("P4", "untaxed A (control): an outside LP position is accepted (no extension in the way)", lpMint.ok, why(lpMint));
const lpBounds = [...ti(lpRange[0]), ...ti(lpRange[1])];
const lpLiq = async () => BigInt((await snCall(C.EKUBO.positions, "get_token_info", [hx(lpNft), ...E.poolKeyFelts(keyA), ...lpBounds]))[4]);
const lpLiq0 = await lpLiq();
const unlockAt = (await nowTs()) + 3600;
const nftLockTx = await exec(W1, [call(C.EKUBO.positionsNft, "approve", [V2.vault, lpNft, 0n]), call(V2.vault, "lock_nft", [C.EKUBO.positionsNft, lpNft, 0n, unlockAt, W1.addr])]);
const nftLock = BigInt((await snCall(V2.vault, "lock_count"))[0]);
await exec(W2, routerSwap(keyA, STRK, A, 2000n * 10n ** 18n, W2.addr));
const tokLockAmt = (await bal(A, W2.addr)) / 2n;
const tokLockTx = await exec(W2, [call(A, "approve", [V2.vault, tokLockAmt, 0n]), call(V2.vault, "lock_tokens", [A, tokLockAmt, 0n, unlockAt, W2.addr])]);
const tokLock = BigInt((await snCall(V2.vault, "lock_count"))[0]);
check("P8", "setup: an Ekubo LP NFT and an ERC20 amount locked for 1 h", nftLockTx.ok && tokLockTx.ok && same((await snCall(C.EKUBO.positionsNft, "owner_of", [lpNft, 0n]))[0], V2.vault), `${why(nftLockTx)} / ${why(tokLockTx)}; locks ${nftLock}, ${tokLock}`);
const pastDate = await exec(W2, [call(A, "approve", [V2.vault, 1n, 0n]), call(V2.vault, "lock_tokens", [A, 1n, 0n, (await nowTs()) - 10, W2.addr])]);
check("P8", "a lock dated in the past is refused", refused(pastDate, /past/i), why(pastDate));

// ══ volume on both launches (fees both ways) ══
for (let i = 0; i < 3; i++) {
  await exec(W5, routerSwap(keyA, STRK, A, 1500n * 10n ** 18n, W5.addr));
  await exec(W5, routerSwap(keyA, A, STRK, (await bal(A, W5.addr)) / 3n, W5.addr));
  await exec(W5, routerSwap(keyB, STRK, B, 1500n * 10n ** 18n, W5.addr));
  await exec(W5, routerSwap(keyB, B, STRK, (await bal(B, W5.addr)) / 3n, W5.addr));
}

// ══ P2: the locker's fee split, exact ══
const sideOf = (plan) => BigInt(plan.token) < BigInt(STRK) ? { tokenIs0: true } : { tokenIs0: false };
async function collectAndCheck(tag, plan, recips) {
  const token = plan.token, key = keyOf(plan);
  const who = { platform: PLATFORM, creator: recips.creator, dead: DEAD, token, locker: V2.locker, orig: recips.orig };
  const snap = async () => { const o = {}; for (const [k, a] of Object.entries(who)) { if (!a) continue; o[k + "S"] = await bal(STRK, a); o[k + "T"] = await bal(token, a); } return o; };
  const b = await snap();
  const dep0 = u256(await snCall(token, "reward_totals"), 0);
  const r = await exec(stranger, [call(V2.locker, "collect", [plan.nftId])]);
  const a = await snap();
  const ev = evOf(r.rc, V2.locker, COLLECTED)[0];
  if (!r.ok || !ev) { check("P2", `${tag}: collect by a stranger`, false, why(r)); return null; }
  const d = ev.data.map((x) => BigInt(x));
  const U = (i) => d[i] + (d[i + 1] << 128n);
  const q = d[0], t = d[1];
  const pos = sideOf(plan);
  const taxBps = BigInt(plan.v2?.taxBps ?? 0), burnBps = BigInt(plan.v2?.burnBps ?? 0), hbps = BigInt(plan.v2?.holdersBps ?? 0);
  const taxQ128 = (taxBps * MAG) / 10000n;
  const qt = taxBps ? (q * taxQ128) / key.fee : 0n, tt = taxBps ? (t * taxQ128) / key.fee : 0n, ttBurn = (tt * burnBps) / 10000n;
  const qb = q - qt, qPlat = (qb * PLATFORM_BPS) / 10000n, qHold = ((qb - qPlat) * hbps) / 10000n, qCre = qb - qPlat - qHold;
  const tb = t - tt, tPlat = (tb * PLATFORM_BPS) / 10000n, tBurn = ((tb - tPlat) * hbps) / 10000n, tCre = tb - tPlat - tBurn;
  // (Positions has core pay the fees straight to the NFT owner: core -> locker)
  const fromPos = { q: sumX(r.rc, STRK, C.EKUBO.core, V2.locker) + sumX(r.rc, STRK, C.EKUBO.positions, V2.locker), t: sumX(r.rc, token, C.EKUBO.core, V2.locker) + sumX(r.rc, token, C.EKUBO.positions, V2.locker) };
  check("P2", `${tag}: collected = what Ekubo paid the locker`, q > 0n && t > 0n && fromPos.q === q && fromPos.t === t, `quote ${strk(q)} token ${pct(t, supply)} of supply`);
  check("P2", `${tag}: platform gets exactly ${PLATFORM_BPS / 100n}% of the base part (quote + token) at platformRecipient`, a.platformS - b.platformS === qPlat && a.platformT - b.platformT === tPlat && U(2) === qPlat && U(8) === tPlat, `quote ${a.platformS - b.platformS}/${qPlat} token ${a.platformT - b.platformT}/${tPlat}`);
  check("P2", `${tag}: holders' share deposited as rewards (token contract's STRK +qHold, reward_totals +qHold)`, a.tokenS - b.tokenS === qHold && u256(await snCall(token, "reward_totals"), 0) - dep0 === qHold && U(4) === qHold, `${a.tokenS - b.tokenS}/${qHold}`);
  check("P2", `${tag}: tax share (${taxBps} bps of ${(Number(key.fee * 10000n / MAG) / 100).toFixed(2)}% fee) + base remainder to ${recips.creatorLabel}`, a.creatorS - b.creatorS === qt + qCre && a.creatorT - b.creatorT === tt - ttBurn + tCre && U(14) === qt && U(16) === tt && U(18) === ttBurn, `STRK ${a.creatorS - b.creatorS}/${qt + qCre} (tax ${qt}) token ${a.creatorT - b.creatorT}/${tt - ttBurn + tCre}`);
  check("P2", `${tag}: burned = holders' token share + tax burn`, a.deadT - b.deadT === tBurn + ttBurn, `${a.deadT - b.deadT}/${tBurn + ttBurn}`);
  check("P2", `${tag}: the parts add up to what was collected; nothing stays in the locker`, qt + qPlat + qHold + qCre === q && tt + tPlat + tBurn + tCre === t && a.lockerS === b.lockerS && a.lockerT === 0n, `locker STRK delta ${a.lockerS - b.lockerS}, token ${a.lockerT}`);
  if (who.orig) check("P2", `${tag}: the original creator (fee share re-pointed to a marketing wallet) gets nothing`, a.origS === b.origS && a.origT === b.origT);
  check("P2", `${tag}: the stranger who called collect received nothing`, sumX(r.rc, token, null, stranger.addr) === 0n && xfers(r.rc, STRK).every((x) => !same(x.to, stranger.addr)));
  const b2 = await snap();
  const r2 = await exec(stranger, [call(V2.locker, "collect", [plan.nftId])]);
  const ev2 = evOf(r2.rc, V2.locker, COLLECTED)[0];
  const a2 = await snap();
  check("P2", `${tag}: an immediate second collect pays nothing (no double pay)`, r2.ok && ev2 && BigInt(ev2.data[0]) === 0n && BigInt(ev2.data[1]) === 0n && Object.keys(a2).every((k) => a2[k] === b2[k]), `${why(r2)} q=${ev2?.data[0]} t=${ev2?.data[1]}`);
  return { q, t, qHold, r };
}
const colA = await collectAndCheck("A (untaxed, 50% holders, marketing wallet)", planA, { creator: mkt.addr, creatorLabel: "the marketing wallet", orig: creatorA.addr });
const colB = await collectAndCheck("B (6% tax, 20% burn, 50% holders)", planB, { creator: creatorB.addr, creatorLabel: "creator B" });
// set_creator / set_platform guards
{
  const posA = await snCall(V2.locker, "position", [planA.nftId]);
  check("P2", "A's registered creator share points at the marketing wallet (set in the launch tx)", same(posA[11], mkt.addr), posA[11]);
  const r1 = await exec(creatorA, [call(V2.locker, "set_creator", [planA.nftId, creatorA.addr])]);
  const r2 = await exec(stranger, [call(V2.locker, "set_creator", [planA.nftId, stranger.addr])]);
  const r3 = await exec(creatorB, [call(V2.locker, "set_creator", [planA.nftId, creatorB.addr])]);
  const r4 = await exec(OWNER, [call(V2.locker, "set_creator", [planA.nftId, OWNER.addr])]);
  check("P2", "set_creator refused for: the former creator, a stranger, another launch's creator, STARKPad's owner", [r1, r2, r3, r4].every((r) => refused(r, /not the creator/i)), [r1, r2, r3, r4].map(why).join(" | "));
  const r5 = await exec(mkt, [call(V2.locker, "set_creator", [planA.nftId, W5.addr])]);
  const r6 = await exec(mkt, [call(V2.locker, "set_creator", [planA.nftId, mkt.addr])]);
  const r7 = await exec(W5, [call(V2.locker, "set_creator", [planA.nftId, mkt.addr])]);
  const r8 = await exec(mkt, [call(V2.locker, "set_creator", [planA.nftId, "0x0"])]);
  check("P2", "set_creator works for the current creator only (handover then the new one), never to zero", r5.ok && refused(r6, /not the creator/i) && r7.ok && refused(r8, /zero/i), [r5, r6, r7, r8].map(why).join(" | "));
  const s1 = await exec(stranger, [call(V2.locker, "set_platform", [stranger.addr, 0n])]);
  const s2 = await exec(creatorA, [call(V2.locker, "set_platform", [creatorA.addr, 0n])]);
  const s3 = await exec(LOCKER_OWNER, [call(V2.locker, "set_platform", [PLATFORM, 3001n])]);
  const s4 = await exec(LOCKER_OWNER, [call(V2.locker, "set_platform", [PLATFORM, PLATFORM_BPS])]); // same values: proves the owner path without changing anything
  const s5 = await exec(stranger, [call(V2.locker, "transfer_ownership", [stranger.addr])]);
  check("P2", "set_platform / transfer_ownership refused for a stranger and a creator; owner capped at 30%; owner can call it", refused(s1, /not the owner/i) && refused(s2, /not the owner/i) && refused(s3, /bps out of range/i) && s4.ok && refused(s5, /not the owner/i), [s1, s2, s3, s4, s5].map(why).join(" | "));
  const [pr2, pb2] = await snCall(V2.locker, "platform");
  check("P2", "platform unchanged afterwards", same(pr2, PLATFORM) && BigInt(pb2) === PLATFORM_BPS);
}

// ══ P1: locked liquidity stays locked ══
for (const [tag, plan, creator] of [["A", planA, creatorA], ["B (taxed)", planB, creatorB]]) {
  const key = keyOf(plan), id = BigInt(plan.nftId), bnds = boundsOf(plan);
  const liq0 = await posLiq(plan);
  check("P1", `${tag}: the launch LP NFT is owned by the locker and registered`, same((await snCall(C.EKUBO.positionsNft, "owner_of", [id, 0n]))[0], V2.locker) && BigInt((await snCall(V2.locker, "is_registered", [id]))[0]) === 1n);
  const attackers = [creator, stranger, LOCKER_OWNER, ...(tag === "A" ? [mkt] : [])];
  const att = [];
  for (const who of attackers) {
    const tries = {
      nftTransfer: await exec(who, [call(C.EKUBO.positionsNft, "transfer_from", [V2.locker, who.addr, id, 0n])]),
      nftApprove: await exec(who, [call(C.EKUBO.positionsNft, "approve", [who.addr, id, 0n])]),
      withdraw: await exec(who, [call(C.EKUBO.positions, "withdraw_v2", [id, ...E.poolKeyFelts(key), ...bnds, liq0, 0n, 0n])]),
      withdraw1: await exec(who, [call(C.EKUBO.positions, "withdraw", [id, ...E.poolKeyFelts(key), ...bnds, 1n, 0n, 0n, 1n])]),
      collectFees: await exec(who, [call(C.EKUBO.positions, "collect_fees", [id, ...E.poolKeyFelts(key), ...bnds])]),
      burn: await exec(who, [call(C.EKUBO.positions, "unsafe_burn", [id])]),
    };
    const leaked = Object.entries(tries).filter(([, r]) => r.ok).map(([k]) => k);
    att.push(`${who.label}: ${leaked.length ? "LANDED " + leaked.join(",") : "all refused"}`);
    check("P1", `${tag}: ${who.label} cannot transfer / approve the NFT, withdraw liquidity (all or 1 unit), collect fees directly, or burn it`, leaked.length === 0, Object.entries(tries).map(([k, r]) => `${k}=${why(r)}`).join("; "));
  }
  check("P1", `${tag}: after every attempt the NFT is still the locker's and the liquidity is unchanged`, same((await snCall(C.EKUBO.positionsNft, "owner_of", [id, 0n]))[0], V2.locker) && (await posLiq(plan)) === liq0, `liquidity ${liq0}`);
}
{
  const r = await exec(creatorA, [call(V2.locker, "register", [planA.nftId, ...E.poolKeyFelts(keyA), ...boundsOf(planA), A, 0n, 0n, 0n])]);
  check("P1", "a registered position can't be re-registered (e.g. by its creator, to change its terms)", refused(r, /already registered/i), why(r));
}

// ══ P6: holder rewards ══
// Sniping a collect: buy, collect and claim in ONE transaction, then sell right after.
await exec(W5, routerSwap(keyA, STRK, A, 3000n * 10n ** 18n, W5.addr)); // fresh fees for the sniper's collect
await exec(W5, routerSwap(keyA, A, STRK, (await bal(A, W5.addr)) / 2n, W5.addr));
const snipe = await exec(SN, [...routerSwap(keyA, STRK, A, 20_000n * 10n ** 18n, SN.addr), call(V2.locker, "collect", [planA.nftId]), call(A, "claim")]);
const snipeColl = evOf(snipe.rc, V2.locker, COLLECTED)[0];
const snipeHold = snipeColl ? BigInt(snipeColl.data[4]) + (BigInt(snipeColl.data[5]) << 128n) : 0n;
const snipePaid = evOf(snipe.rc, A, CLAIMED).reduce((s, e) => s + u256(e.data, 0), 0n);
// The token's own clock: the collect's deposit set period_finish = (its execution time) + 24 h.
// (devnet's recorded block timestamp can differ from the time a transaction executed at)
const stream = await snCall(A, "reward_stream");
const rate = u256(stream, 0), tc = Number(BigInt(stream[2])) - 86400;
const snBal = await bal(A, SN.addr);
const sell = await exec(SN, routerSwap(keyA, A, STRK, snBal, SN.addr));
const ts = Math.max(await blockTs(sell.rc?.block_number), await nowTs()); // an upper bound on when the sell ran
check("P6", "sniper: buy (" + pct(snBal, supply) + ") + collect + claim in one tx is paid 0 from that collect", snipe.ok && snipeHold > 0n && snipePaid === 0n, `collect deposited ${strk(snipeHold)} for holders; claim paid ${snipePaid}`);
const snAfter = u256(await snCall(A, "claimable", [SN.addr]), 0);
const bound = (rate * BigInt(ts - tc)) / MAG + 1n;
check("P6", "sniper who sells right after has earned at most the stream for the seconds it held", sell.ok && snAfter <= bound, `claimable ${snAfter} wei (${strk(snAfter)}) <= ${bound} (= rate x ${ts - tc}s); deposit was ${strk(snipeHold)}`);

// ══ P8: before the unlock date ══
{
  const tries = [
    ["owner withdraws token lock early", await exec(W2, [call(V2.vault, "withdraw", [tokLock])]), /still locked/i],
    ["stranger withdraws token lock", await exec(stranger, [call(V2.vault, "withdraw", [tokLock])]), /not the lock owner/i],
    ["owner withdraws LP lock early", await exec(W1, [call(V2.vault, "withdraw", [nftLock])]), /still locked/i],
    ["creator withdraws LP lock", await exec(creatorA, [call(V2.vault, "withdraw", [nftLock])]), /not the lock owner/i],
    ["lock owner pulls the NFT out directly", await exec(W1, [call(C.EKUBO.positionsNft, "transfer_from", [V2.vault, W1.addr, lpNft, 0n])]), null],
    ["lock owner withdraws the LP's liquidity directly", await exec(W1, [call(C.EKUBO.positions, "withdraw_v2", [lpNft, ...E.poolKeyFelts(keyA), ...lpBounds, 1n, 0n, 0n])]), null],
    ["stranger extends / re-assigns a lock", await exec(stranger, [call(V2.vault, "extend", [tokLock, unlockAt + 10]), call(V2.vault, "transfer_lock", [tokLock, stranger.addr])]), /not the lock owner/i],
    ["owner shortens a lock", await exec(W2, [call(V2.vault, "extend", [tokLock, unlockAt - 100])]), /only extend/i],
  ];
  for (const [n, r, re] of tries) check("P8", `before the date: ${n} -> refused`, refused(r, re ?? undefined), why(r));
  check("P8", "before the date: vault still holds the NFT, the LP liquidity and the token amount", same((await snCall(C.EKUBO.positionsNft, "owner_of", [lpNft, 0n]))[0], V2.vault) && (await lpLiq()) === lpLiq0 && u256(await snCall(V2.vault, "locked_total", [A]), 0) >= tokLockAmt);
  // LP fees: trade through the locked range, then only the lock owner can collect them.
  await exec(W5, routerSwap(keyA, STRK, A, 1000n * 10n ** 18n, W5.addr));
  await exec(W5, routerSwap(keyA, A, STRK, (await bal(A, W5.addr)) / 2n, W5.addr));
  const c1 = await exec(stranger, [call(V2.vault, "collect_fees", [nftLock, ...E.poolKeyFelts(keyA), ...lpBounds])]);
  const c2 = await exec(stranger, [call(C.EKUBO.positions, "collect_fees", [lpNft, ...E.poolKeyFelts(keyA), ...lpBounds])]);
  const c3 = await exec(W2, [call(V2.vault, "collect_fees", [nftLock, ...E.poolKeyFelts(keyA), ...lpBounds])]);
  check("P8", "LP fees: a stranger (via the vault or Ekubo directly) and another lock's owner can't collect", refused(c1, /not the lock owner/i) && !c2.ok && refused(c3, /not the lock owner/i), [c1, c2, c3].map(why).join(" | "));
  const vS0 = await bal(STRK, V2.vault), vT0 = await bal(A, V2.vault);
  const c4 = await exec(W1, [call(V2.vault, "collect_fees", [nftLock, ...E.poolKeyFelts(keyA), ...lpBounds])]);
  const in0 = sumX(c4.rc, A, C.EKUBO.core, V2.vault) + sumX(c4.rc, A, C.EKUBO.positions, V2.vault), in1 = sumX(c4.rc, STRK, C.EKUBO.core, V2.vault) + sumX(c4.rc, STRK, C.EKUBO.positions, V2.vault);
  const out0 = sumX(c4.rc, A, V2.vault, W1.addr), out1 = sumX(c4.rc, STRK, V2.vault, W1.addr);
  check("P8", "LP fees: the lock owner collects; every unit Ekubo paid the vault goes to the owner, the vault keeps nothing, the position stays locked", c4.ok && in0 + in1 > 0n && in0 === out0 && in1 === out1 && (await bal(STRK, V2.vault)) === vS0 && (await bal(A, V2.vault)) === vT0 && (await lpLiq()) === lpLiq0, `token ${out0}/${in0}, STRK ${out1}/${in1}`);
  const tl = await exec(W2, [call(V2.vault, "transfer_lock", [tokLock, W3.addr])]);
  check("P8", "the lock owner hands the token lock to W3", tl.ok, why(tl));
}
// ── after the date ──
await tick(3700);
{
  const r1 = await exec(stranger, [call(V2.vault, "withdraw", [tokLock])]);
  const r2 = await exec(W2, [call(V2.vault, "withdraw", [tokLock])]);
  const r3 = await exec(creatorA, [call(V2.vault, "withdraw", [nftLock])]);
  check("P8", "after the date: a stranger, the previous owner and the creator still can't withdraw", refused(r1, /not the lock owner/i) && refused(r2, /not the lock owner/i) && refused(r3, /not the lock owner/i), [r1, r2, r3].map(why).join(" | "));
  const b0 = await bal(A, W3.addr), lt0 = u256(await snCall(V2.vault, "locked_total", [A]), 0);
  const w = await exec(W3, [call(V2.vault, "withdraw", [tokLock])]);
  check("P8", "after the date: the lock's owner withdraws exactly the locked amount", w.ok && (await bal(A, W3.addr)) - b0 === tokLockAmt && lt0 - u256(await snCall(V2.vault, "locked_total", [A]), 0) === tokLockAmt, `${why(w)} got ${(await bal(A, W3.addr)) - b0}/${tokLockAmt}`);
  const w2 = await exec(W3, [call(V2.vault, "withdraw", [tokLock])]);
  check("P8", "a lock can't be withdrawn twice", refused(w2, /already withdrawn/i), why(w2));
  const wn = await exec(W1, [call(V2.vault, "withdraw", [nftLock])]);
  check("P8", "after the date: the LP lock's owner gets the NFT back with its liquidity", wn.ok && same((await snCall(C.EKUBO.positionsNft, "owner_of", [lpNft, 0n]))[0], W1.addr) && (await lpLiq()) === lpLiq0, why(wn));
}

// ── P6: full stream, claims, solvency, exclusions ──
await tick(86400 + 600);
async function holdersOf(token, fromBlock) {
  const set = new Set();
  let ct;
  do {
    const r = await raw("starknet_getEvents", { filter: { from_block: { block_number: fromBlock }, to_block: "latest", address: token, keys: [[hx(TRANSFER)]], chunk_size: 1000, ...(ct ? { continuation_token: ct } : {}) } });
    for (const e of r.events) { if (e.keys.length >= 3) { set.add(ENC.snAddress(e.keys[1])); set.add(ENC.snAddress(e.keys[2])); } }
    ct = r.continuation_token;
  } while (ct);
  set.delete(ENC.snAddress("0x0"));
  return [...set];
}
for (const [tag, plan, launchRc] of [["A", planA, launchA], ["B", planB, launchB]]) {
  const token = plan.token;
  const all = await holdersOf(token, launchRc.rc.block_number);
  const excl = [], incl = [];
  for (const h of all) (BigInt((await snCall(token, "is_excluded", [h]))[0]) ? excl : incl).push(h);
  const named = { core: C.EKUBO.core, positions: C.EKUBO.positions, locker: V2.locker, dead: DEAD, router: C.EKUBO.router, AVNU: V2.avnuExchange, vault: V2.vault };
  const exclRows = [];
  let exclOk = true;
  for (const [n, a] of Object.entries(named)) {
    const ex = BigInt((await snCall(token, "is_excluded", [a]))[0]) === 1n;
    const cl = u256(await snCall(token, "claimable", [a]), 0);
    const b = await bal(token, a);
    exclRows.push(`${n}: excluded=${ex} holds ${pct(b, supply)} claimable ${cl}`);
    if (!ex || cl !== 0n) exclOk = false;
  }
  check("P6", `${tag}: core, positions, locker, 0xdead, router, AVNU, vault are excluded and earn 0`, exclOk, exclRows.join("; "));
  const elig = u256(await snCall(token, "eligible_supply"), 0);
  let sumIncl = 0n;
  for (const h of incl) sumIncl += await bal(token, h);
  check("P6", `${tag}: eligible_supply = sum of balances of every non-excluded holder (${incl.length} holders scanned from Transfer events)`, elig === sumIncl, `${elig} vs ${sumIncl}`);
  // After the stream: claim everyone's rewards (claim_for, sent by a stranger so no holder pays gas).
  const owed = [];
  for (const h of incl) { const c = u256(await snCall(token, "claimable", [h]), 0); if (c > 0n) owed.push([h, c]); }
  const before = await Promise.all(owed.map(([h]) => bal(STRK, h)));
  const r = owed.length ? await exec(stranger, owed.map(([h]) => call(token, "claim_for", [h]))) : { ok: true };
  const paid = owed.map(([h]) => evOf(r.rc, token, CLAIMED).filter((e) => same(e.keys[1], h)).reduce((s, e) => s + u256(e.data, 0), 0n));
  const after = await Promise.all(owed.map(([h]) => bal(STRK, h)));
  const exact = owed.every(([, c], i) => paid[i] === c && after[i] - before[i] === c);
  check("P6", `${tag}: after the full stream, claim pays each holder exactly its claimable (${owed.length} holders)`, r.ok && exact, owed.map(([h, c], i) => `${h.slice(0, 8)}: ${c}/${paid[i]}`).join(", "));
  const tot = await snCall(token, "reward_totals");
  const D = u256(tot, 0), Cl = u256(tot, 2), Un = u256(tot, 4);
  let rest = 0n;
  for (const h of all) rest += u256(await snCall(token, "claimable", [h]), 0);
  const tokenStrk = await bal(STRK, token);
  check("P6", `${tag}: claimed + still claimable + held back <= deposited, and the token holds enough STRK for what's owed`, Cl + rest + Un <= D && tokenStrk >= D - Cl, `deposited ${D}, claimed ${Cl}, claimable ${rest}, held back ${Un}, dust ${D - Cl - rest - Un}; token STRK ${tokenStrk}`);
}
const snFinal = u256(await snCall(A, "claimable", [SN.addr]), 0);
check("P6", "sniper's total after the whole stream is still only the seconds it held", snFinal <= bound, `${snFinal} <= ${bound}`);

// ══ P7: listing checks ══
const usd = planA.quoteUsd;
const supplyRaw = 10n ** 27n;
let saltN = 0n;
/** A launch built with the planner's own pieces (tokenCtorV2 layout, launchPrice, launchCalls), with
 *  one setting changed. `passThrough` replaces the ctor's pass-through list verbatim. */
async function customPlan(creator, o = {}) {
  const pr = o.protection ?? PROTECTION.standard;
  const v2 = { protectSecs: pr.secs, maxWalletBps: pr.maxWalletBps, maxTxBps: pr.maxTxBps, holdersBps: 5000, exempt: o.exempt ?? [], noRewards: [V2.vault], taxBps: o.taxBps ?? 0, burnBps: 0 };
  const pass = o.passThrough ?? [V2.avnuExchange, V2.vault];
  const ctor = [...ENC.byteArray("Variant"), ...ENC.byteArray("VAR"), ...ENC.u256(supplyRaw), hx(creator.addr), hx(STRK), hx(V2.locker), hx(C.EKUBO.core), hx(C.EKUBO.positions), hx(C.EKUBO.router), hx(v2.protectSecs), hx(v2.maxWalletBps), hx(v2.maxTxBps), hx(pass.length), ...pass.map(hx), hx(v2.exempt.length), ...v2.exempt.map(hx)];
  const salt = hx((BigInt("0x" + crypto.randomBytes(31).toString("hex")) >> 4n) + saltN++);
  const token = L.predictTokenAddress(creator.addr, salt, ctor, V2.tokenClass);
  const price = E.launchPrice({ token, quote: C.STRK, supplyTokens: 1_000_000_000, startMcapUsd: 5000, quoteUsd: usd, tier: "1", taxBps: o.poolTaxBps ?? v2.taxBps });
  if (o.extension !== undefined) price.key = { ...price.key, extension: o.extension };
  const nftId = BigInt((await snCall(C.EKUBO.positionsNft, "get_next_token_id"))[0]);
  const pooledRaw = supplyRaw * 95n / 100n;
  const calls = E.launchCalls({ creator: creator.addr, name: "Variant", symbol: "VAR", supplyRaw, pooledRaw, salt, token, price, quote: STRK, nftId, devBuyRaw: 0n, allocations: [], v2 });
  calls[0] = { ...calls[0], calldata: [hx(V2.tokenClass), salt, "0x1", hx(ctor.length), ...ctor] };
  return { calls, token, nftId, price, supplyRaw, pooledRaw };
}
async function variant(name, actor, build, expect) {
  const v = await build();
  const r = await exec(actor, v.calls);
  if (!r.ok) { info("P7", `${name}`, `refused on chain before listing: ${why(r)}`); return { r, l: null, v }; }
  const l = await listing(r.hash);
  if (expect === "info") info("P7", name, l.listed ? "LISTED" : l.reason);
  else if (expect === "list") check("P7", name, l.listed, l.listed ? "listed" : l.reason);
  else check("P7", name, !l.listed && expect.test(l.reason), l.listed ? `LISTED (token ${v.token})` : l.reason);
  return { r, l, v };
}
// a. the planner's launches list
for (const [tag, rc, token] of [["A", launchA, A], ["B (taxed)", launchB, B]]) {
  const l = await listing(rc.hash);
  check("P7", `planner launch ${tag} lists`, l.listed && same(l.launch.token, token), l.listed ? `pooled ${l.launch.pooledPct}%` : l.reason);
}
// b. dev buys above 5%
const big = await L.planLaunch({ creator: varCreator.addr, name: "Big Buy", symbol: "BIG", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100000", protection: "off" }).catch((e) => ({ err: e.message }));
check("P7", "planner refuses a dev buy above 5% for a non-owner (with the max shown)", !!big.err && /at most 5%/.test(big.err), big.err ?? "planned?!");
const planOff = (extra = {}) => planLaunch({ creator: varCreator.addr, name: "Var Off", symbol: "VOFF", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "0", protection: "off", holdersPct: 50, ...extra });
const tenPct = async (plan) => { const price = { ...plan.price, key: keyOf(plan) }; let lo = 0n, hi = 10n ** 26n; for (let i = 0; i < 90; i++) { const m = (lo + hi) / 2n; if (E.freshPoolBuyOut(price, BigInt(plan.pooledRaw), m) * 100n <= BigInt(plan.supplyRaw) * 10n) lo = m; else hi = m; } return lo; };
const variants = {};
variants.b1 = await variant("dev buy of ~10% to the creator through the router (appended to the planner's calls) is refused", varCreator, async () => { const p = await planOff(); const amt = await tenPct(p); return { ...p, calls: [...p.calls, ...routerSwap(keyOf(p), STRK, p.token, amt, varCreator.addr)] }; }, /more than 5%/);
variants.b2 = await variant("dev buy of ~10% to a SECOND wallet in the same transaction is refused", varCreator, async () => { const p = await planOff(); const amt = await tenPct(p); return { ...p, calls: [...p.calls, ...routerSwap(keyOf(p), STRK, p.token, amt, W5.addr)] }; }, /more than 5%/);
variants.b3 = await variant("dev buys split 4% creator + 4% second wallet (8% total) are refused", varCreator, async () => { const p = await planOff(); const amt = (await tenPct(p)) * 4n / 10n; return { ...p, calls: [...p.calls, ...routerSwap(keyOf(p), STRK, p.token, amt, varCreator.addr), ...routerSwap(keyOf(p), STRK, p.token, amt * 11n / 10n, W5.addr)] }; }, /more than 5%/);
variants.b4 = await variant("dev buy of ~10% routed router -> Ekubo Positions -> second wallet (Positions.clear_minimum_to_recipient) is refused", varCreator, async () => {
  const p = await planOff(); const amt = await tenPct(p); const key = keyOf(p);
  return { ...p, calls: [...p.calls, ...routerSwap(key, STRK, p.token, amt, C.EKUBO.positions), call(C.EKUBO.positions, "clear_minimum_to_recipient", [p.token, 0n, 0n, W5.addr])] };
}, /more than 5%/);
// (AVNU refuses a beneficiary other than the caller - measured: 'Beneficiary is not the caller' - so through AVNU the buy can only go to the creator)
variants.b5 = await variant("dev buy of ~10% to the creator via AVNU in the same transaction is refused", varCreator, async () => { const p = await planOff(); const amt = await tenPct(p); return { ...p, calls: [...p.calls, ...avnuSwap(keyOf(p), STRK, p.token, amt, varCreator.addr)] }; }, /more than 5%/);
for (const k of ["b1", "b2", "b3", "b4", "b5"]) {
  const v = variants[k];
  if (!v?.r?.ok) continue;
  const tok = v.v.token;
  const got = sumX(v.r.rc, tok, null, W5.addr) + sumX(v.r.rc, tok, C.EKUBO.router, varCreator.addr) + sumX(v.r.rc, tok, V2.avnuExchange, varCreator.addr);
  info("P7", `${k}: tokens the buys delivered / proposed Swapped-event count`, `${pct(got, supplyRaw)} delivered; swappedOut() = ${pct(swappedOut(v.r.rc.events, tok), supplyRaw)} (> 5% => would be refused)`);
}
info("P7", "launch A: proposed Swapped-event count on a legitimate launch", `${pct(swappedOut(launchA.rc.events, A), supply)} (dev buy of 100 STRK; under 5% => still lists)`);
{
  const p = await planOff({ protection: "standard" });
  const amt = await tenPct(p);
  const r = await exec(varCreator, [...p.calls, ...routerSwap(keyOf(p), STRK, p.token, amt, W5.addr)]);
  check("P7", "(defense in depth) with protection on, the second-wallet 10% buy reverts on chain", refused(r, /max buy/i), why(r));
}
// c. pooled share
variants.c1 = await variant("79.95% pooled (the locker's own floor is 79.9%) is refused by the registry", varCreator, async () => {
  const p = await planOff({ poolPct: 80 });
  return { ...p, calls: p.calls.map((c) => (same(c.contract_address, p.token) && c.entry_point === "transfer" && same(c.calldata[0], C.EKUBO.positions) ? xferCall(p.token, C.EKUBO.positions, BigInt(p.supplyRaw) * 7995n / 10000n) : c)) };
}, /less than 80%/);
{
  const p = await planOff({ poolPct: 80 });
  const calls = p.calls.map((c) => (same(c.contract_address, p.token) && c.entry_point === "transfer" && same(c.calldata[0], C.EKUBO.positions) ? xferCall(p.token, C.EKUBO.positions, BigInt(p.supplyRaw) * 70n / 100n) : c));
  const r = await exec(varCreator, calls);
  check("P7", "(defense in depth) 70% pooled: the locker itself refuses to register it", refused(r, /under 80%/i), why(r));
}
// d. protection presets / e. pass-through and exemptions / f. extensions / g. the lock
variants.ctl = await variant("control: a launch built with the planner's pieces (preset, [AVNU, vault]) lists", varCreator, () => customPlan(varCreator), "list");
variants.d1 = await variant("protection 5 min / 5% wallet / 5% buy (not a preset) is refused", varCreator, () => customPlan(varCreator, { protection: { secs: 300, maxWalletBps: 500, maxTxBps: 500 } }), /not a protection preset/);
variants.d2 = await variant("protection 1 s / 100% / 100% (not a preset) is refused", varCreator, () => customPlan(varCreator, { protection: { secs: 1, maxWalletBps: 10000, maxTxBps: 10000 } }), /not a protection preset/);
variants.e1 = await variant("pass-through [AVNU, vault, sniper wallet] for a non-owner is refused", varCreator, () => customPlan(varCreator, { passThrough: [V2.avnuExchange, V2.vault, SN.addr] }), /owner-only/);
variants.e2 = await variant("pass-through [sniper wallet] (no AVNU) is refused", varCreator, () => customPlan(varCreator, { passThrough: [SN.addr] }), /owner-only/);
variants.e3 = await variant("pass-through [AVNU, sniper wallet] (sniper in the vault's slot) is refused", varCreator, () => customPlan(varCreator, { passThrough: [V2.avnuExchange, SN.addr] }), /owner-only/);
variants.e4 = await variant("exempt [sniper wallet] is refused", varCreator, () => customPlan(varCreator, { exempt: [SN.addr] }), /exemptions are not allowed/);
variants.e5 = await variant("pass-through [AVNU] only (the vault NOT excluded from rewards): listing outcome", varCreator, () => customPlan(varCreator, { passThrough: [V2.avnuExchange] }), "info");
variants.f1 = await variant("taxed pool (3% tax in the locker) WITHOUT the tax extension is refused", varCreator, () => customPlan(varCreator, { taxBps: 300, extension: "0x0" }), /tax-pool extension/);
variants.f2 = await variant("untaxed pool WITH the tax extension is refused", varCreator, () => customPlan(varCreator, { extension: hx(V2.taxPool) }), /has an extension/);
variants.g1 = await variant("LP NFT kept by the creator (no transfer to the locker, no register) is refused", varCreator, async () => { const p = await planOff(); return { ...p, calls: p.calls.filter((c) => !same(c.contract_address, V2.locker) && !(same(c.contract_address, C.EKUBO.positionsNft) && c.entry_point === "transfer_from")) }; }, /not locked/);
variants.g2 = await variant("LP NFT sent to 0xdead instead of the locker (v1-style) is refused", varCreator, async () => { const p = await planOff(); return { ...p, calls: p.calls.filter((c) => !same(c.contract_address, V2.locker)).map((c) => (same(c.contract_address, C.EKUBO.positionsNft) && c.entry_point === "transfer_from" ? { ...c, calldata: [c.calldata[0], hx(DEAD), ...c.calldata.slice(2)] } : c)) }; }, /not locked/);
variants.g3 = await variant("LP NFT time-locked in the vault instead of the locker is refused", varCreator, async () => {
  const p = await planOff(); const until = (await nowTs()) + 86400 * 365;
  return { ...p, calls: [...p.calls.filter((c) => !same(c.contract_address, V2.locker) && !(same(c.contract_address, C.EKUBO.positionsNft) && c.entry_point === "transfer_from")), call(C.EKUBO.positionsNft, "approve", [V2.vault, BigInt(p.nftId), 0n]), call(V2.vault, "lock_nft", [C.EKUBO.positionsNft, BigInt(p.nftId), 0n, until, varCreator.addr])] };
}, /not locked/);
// If the vault-less pass-through listed: what it costs holders (rewards accrue to vault-locked tokens and strand there).
if (variants.e5?.l?.listed) {
  const tok = variants.e5.v.token;
  const ex = BigInt((await snCall(tok, "is_excluded", [V2.vault]))[0]);
  const lockAmt = (await bal(tok, varCreator.addr)) / 2n; // the creator time-locks its team share, as the app offers
  await exec(varCreator, [call(tok, "approve", [V2.vault, lockAmt, 0n]), call(V2.vault, "lock_tokens", [tok, lockAmt, 0n, (await nowTs()) + 86400 * 30, varCreator.addr])]);
  await exec(stranger, [call(STRK, "approve", [tok, 1000n * 10n ** 18n, 0n]), call(tok, "deposit_rewards", [1000n * 10n ** 18n, 0n])]);
  await tick(86400 + 60);
  const owedVault = u256(await snCall(tok, "claimable", [V2.vault]), 0);
  const v0 = await bal(STRK, V2.vault);
  const cf = await exec(stranger, [call(tok, "claim_for", [V2.vault])]);
  const stranded = (await bal(STRK, V2.vault)) - v0;
  check("P6", "on a token the registry lists with pass-through [AVNU] only, the vault earns nothing", ex === 1n && owedVault === 0n, `vault excluded=${ex}; locked ${pct(lockAmt, supplyRaw)} of supply; of a 1000 STRK deposit the vault accrued ${strk(owedVault)}; claim_for(vault) ${why(cf)} moved ${strk(stranded)} into the vault, where no function can release it`);
}

// ══ summary ══
console.log("\n══ summary ══");
for (const [p, title] of Object.entries(PROPS)) {
  const rs = results.filter((r) => r.p === p);
  const f = rs.filter((r) => r.v === "FAIL"), u = rs.filter((r) => r.v === "UNTESTED"), pass = rs.filter((r) => r.v === "PASS");
  const v = f.length ? "FAIL" : u.length ? "INCOMPLETE" : "PASS";
  console.log(`${v.padEnd(10)} ${p} ${title}: ${pass.length} pass, ${f.length} fail, ${u.length} untested`);
  for (const r of [...f, ...u]) console.log(`           - ${r.v} ${r.name}: ${r.detail}`);
}
const nf = results.filter((r) => r.v === "FAIL").length, nu = results.filter((r) => r.v === "UNTESTED").length;
console.log(`\n${nf} failed, ${nu} untested, of ${results.length} checks (data dir ${DATA})`);
process.exit(nf || nu ? 1 : 0);
