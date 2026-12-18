// Opt-in (not in npm test), on the MAINNET FORK (see starknet-fork-v2.mjs for the setup):
//   node --conditions=react-server scripts/starknet-fork-fees.mjs
// Every STARKPad fee path, checked to the raw unit against Transfer events, balances and the
// contracts' own storage, with a devnet account standing in as STARKPad's fee wallet:
//   1. the launch fee: 1% of supply + 1% of the opening buy (the buy uses the other 99%), both
//      pool tiers, STRK / USDC (6 dp) / WBTC (8 dp), with and without a buy, a taxed utility
//      launch, the fee wallet never capped by anti-snipe, no fee for the platform owner, the
//      fee wallet as creator or as the owner; the planner's figures equal what lands;
//   2. the LP fee locker's split after real trades, holders 0/50/100% x tax 0/6%: StarkPad,
//      creator (tax + its share), holders (deposited as rewards), burns, a marketing wallet,
//      nothing left in the locker, totals = what Ekubo paid; the app's pending figures;
//   3. holder rewards: a 24 h stream, pro rata, exclusions, claim = pending exactly, transfers
//      mid-stream, no sniping; the app's numbers;
//   4. edges: dust, stranger / repeated / empty collects.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
process.env.STARKNET_RPC_TIMEOUT_MS = process.env.STARKNET_RPC_TIMEOUT_MS ?? "180000";
// .env.local's KV is PRODUCTION: never let a fork run write to it.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";

const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => {
  for (let k = 0; ; k++) {
    const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (j.error && /429|Too Many/i.test(JSON.stringify(j.error)) && k < 8) { await new Promise((r) => setTimeout(r, 5000 * (k + 1))); continue; }
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.result;
  }
};
const accts = await raw("devnet_getPredeployedAccounts");
const FEE = accts[3].address;
process.env.STARKPAD_FEE_RECIPIENT = FEE; // fees ON, as in production
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const RW = await import(`${WEB}/lib/server/starknet/rewards.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { V2 } = await import(`${WEB}/lib/starknet/v2.ts`);
const provider = new RpcProvider({ nodeUrl: DEV });

// The fork reads mainnet state lazily from a public node, which answers 429 under load: retry.
const limited = (e) => /429|Too Many Requests/i.test(String(e?.message ?? e) + JSON.stringify(e?.data ?? ""));
async function retry(f) {
  for (let k = 0; ; k++) {
    try { return await f(); } catch (e) { if (!limited(e) || k >= 8) throw e; await new Promise((r) => setTimeout(r, 5000 * (k + 1))); }
  }
}
const snCall = (...a) => retry(() => R.snCall(...a));
const rewardsInfo = (...a) => retry(() => RW.rewardsInfo(...a));
const planLaunch = (...a) => retry(() => L.planLaunch(...a));
const OWNER = V2.platformRecipient;
await raw("devnet_impersonateAccount", { account_address: OWNER });
const signerOf = (who) => (typeof who === "number" ? new Account({ provider, address: accts[who].address, signer: accts[who].private_key }) : new Account({ provider, address: who, signer: "0x1" }));
const exec = async (who, calls) => {
  for (let k = 0; k < 6; k++) {
    const r = await exec1(who, calls);
    if (r.ok || !/429|Too Many Requests/i.test(r.reason)) return r;
    await new Promise((res) => setTimeout(res, 5000 * (k + 1)));
  }
  return exec1(who, calls);
};
const exec1 = async (who, calls) => {
  try {
    const r = await signerOf(who).execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), typeof who === "number" ? {} : { skipValidate: true });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, hash: r.transaction_hash };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
};
const out = [];
const check = (n, ok, x = "") => { out.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? `  ${x}` : ""}`); };
/** Exact equality, printed as expected vs measured (raw units). */
const eq = (n, exp, got) => check(n, BigInt(exp) === BigInt(got), `exp ${exp} got ${got}`);
const hx = (v) => "0x" + BigInt(v).toString(16);
const same = (a, b) => BigInt(a) === BigInt(b);
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const bal = async (tok, who) => u256(await snCall(tok, "balance_of", [who]));
const SEL = (n) => BigInt(hash.getSelectorFromName(n));
const [TRANSFER, COLLECTED, CLAIMED] = [SEL("Transfer"), SEL("Collected"), SEL("RewardsClaimed")];
/** ERC20 Transfers of `token` in a receipt (keys- or data-style events). */
const xfers = (rc, token) => (rc?.events ?? []).filter((e) => same(e.from_address, token) && BigInt(e.keys[0]) === TRANSFER).map((e) => (e.keys.length >= 3 ? { from: e.keys[1], to: e.keys[2], amt: u256(e.data, 0) } : { from: e.data[0], to: e.data[1], amt: u256(e.data, 2) }));
const sumX = (rc, token, from, to) => xfers(rc, token).filter((x) => (from === null || same(x.from, from)) && (to === null || same(x.to, to))).reduce((s, x) => s + x.amt, 0n);
const tick = async (secs) => { await raw("devnet_increaseTime", { time: secs }); await raw("devnet_createBlock"); };
const STRK = C.STRK.address, USDC = C.USDC.address, WBTC = C.WBTC.address;
const [A0, A1, A2, A4, A5] = [0, 1, 2, 4, 5].map((i) => accts[i].address);
const MAG = 1n << 128n;
const [platformR] = [await snCall(V2.locker, "platform")];
const PLATFORM = platformR[0], PLATFORM_BPS = BigInt(platformR[1]);
check("locker platform = v2.json's owner, 20%", same(PLATFORM, OWNER) && PLATFORM_BPS === BigInt(V2.platformBps), `${PLATFORM} ${PLATFORM_BPS}`);

// ── funds: USDC and WBTC bought on the fork's real Ekubo pools ───────────────────────────────
async function buyQuote(i, q, strkWhole) {
  const amt = BigInt(strkWhole) * 10n ** 18n;
  let best = null;
  for (let k = 0; k < 6 && !best; k++) { best = await SW.bestEkuboPool(STRK, q, amt); if (!best) await new Promise((r) => setTimeout(r, 16000)); } // the pool index can time out
  if (!best) throw new Error(`no Ekubo pool STRK -> ${q}`);
  const r = await exec(i, E.swapCalls({ key: best.key, tokenIn: STRK, tokenOut: q, amountIn: amt, minOut: 0n, recipient: accts[i].address }));
  if (!r.ok) throw new Error(`funding swap failed: ${r.reason.slice(-600)}`);
}
for (const i of [1, 2]) if ((await bal(USDC, accts[i].address)) < 1000n * 10n ** 6n) await buyQuote(i, USDC, 10000);
if ((await bal(WBTC, accts[2].address)) < 10n ** 6n) await buyQuote(2, WBTC, 10000);
if ((await bal(STRK, OWNER)) < 20000n * 10n ** 18n) await exec(5, [{ contract_address: STRK, entry_point: "transfer", calldata: [OWNER, ...[hx(50000n * 10n ** 18n), "0x0"]] }]);

// ══ 1. launch fee ════════════════════════════════════════════════════════════════════════════
const launches = {};
/** Plans, sends and registers a launch, then checks its platform fee against the receipt. */
async function launch(tag, who, req, feeTo = FEE) {
  const creator = typeof who === "number" ? accts[who].address : who;
  const plan = await planLaunch({ creator, supply: 1_000_000_000, poolPct: 100, startMcapUsd: 5000, protection: "off", holdersPct: 50, ...req, name: `Fee ${tag}`, symbol: tag.replace(/[^A-Z0-9]/gi, "").slice(0, 11).toUpperCase() });
  check(`[${tag}] dry run`, plan.sim.ok, plan.sim.revertReason ?? "");
  const r = await exec(who, plan.calls);
  check(`[${tag}] launch lands`, r.ok, r.reason.slice(0, 200));
  const quote = plan.quote.address, token = plan.token;
  const supply = BigInt(plan.supplyRaw), buy = BigInt(plan.devBuyRaw);
  const fee = feeTo && !same(feeTo, creator) && !same(creator, OWNER);
  // supply: the launch fee (1%); the opening buy: a swap, so the app swap fee (0.3%)
  const expTok = fee ? supply / 100n : 0n, expQ = fee ? (buy * 30n) / 10_000n : 0n;
  if (fee) {
    eq(`[${tag}] planner fee: tokens = 1% of supply`, expTok, plan.platformFee?.tokens ?? -1);
    eq(`[${tag}] planner fee: quote = 0.3% of the opening buy (app fee)`, expQ, plan.platformFee?.quote ?? -1);
    eq(`[${tag}] chain: fee wallet got 1% of supply`, expTok, sumX(r.rc, token, creator, feeTo));
    eq(`[${tag}] chain: fee wallet got 0.3% of the opening buy (app fee)`, expQ, sumX(r.rc, quote, creator, feeTo));
    eq(`[${tag}] pooled = 99% of supply`, supply * 99n / 100n, plan.pooledRaw);
  } else {
    check(`[${tag}] no platform fee in the plan`, plan.platformFee === null, JSON.stringify(plan.platformFee));
    // (the fee wallet as creator receives the mint and its own buy: nothing to compare there)
    if (feeTo && !same(feeTo, creator)) eq(`[${tag}] chain: nothing to the fee wallet`, 0n, sumX(r.rc, token, null, feeTo) + sumX(r.rc, quote, null, feeTo));
  }
  eq(`[${tag}] the opening buy swaps the other 99.7%`, buy - expQ, sumX(r.rc, quote, creator, C.EKUBO.router));
  eq(`[${tag}] the creator spent exactly the typed amount (planner quoteSpent)`, buy, plan.sim.quoteSpent);
  if (buy > 0n) eq(`[${tag}] planner devBuyOut = tokens the buy got`, plan.devBuyOut, sumX(r.rc, token, C.EKUBO.router, creator));
  const reg = await REG.registerLaunch(r.hash);
  check(`[${tag}] registry lists it`, reg.launch?.token === token, JSON.stringify(reg).slice(0, 160));
  if (fee) check(`[${tag}] launch card: the fee wallet's 1% is labelled STARKPad's fee`, (reg.launch?.allocations ?? []).some((a) => same(a.to, feeTo) && a.fee === true && a.pct === 1), JSON.stringify(reg.launch?.allocations ?? []));
  const L_ = { tag, plan, rc: r.rc, token, quote, key: { ...plan.price.key, fee: BigInt(plan.price.key.fee) }, nft: BigInt(plan.nftId), creator, payee: req.feeWallet ?? creator, dec: plan.quote.decimals, holdersBps: BigInt(plan.v2.holdersBps), tierBps: req.tier === "0.3" ? 30n : 100n, taxBps: BigInt(plan.v2.taxBps), burnBps: BigInt(plan.v2.burnBps) };
  launches[tag] = L_;
  return L_;
}

const LA = await launch("STRK1", 0, { quote: "STRK", devBuy: "100.000000000000000123", tier: "1", protection: "standard" });
// (right away: the window is 5 minutes of real time, and fork transactions are slow)
// The fee wallet is never capped by anti-snipe (STRK1: standard, max 1% per buy / 2% per wallet;
// it already holds 1%): a buy far over both caps, paid to the fee wallet, fills; to anyone else it reverts.
{
  const prot = await snCall(LA.token, "protection");
  const maxTx = u256(prot, 2 + 2), maxWallet = u256(prot, 2);
  const amt = 3000n * 10n ** 18n;
  const out_ = await SW.quoteEkubo(LA.key, STRK, amt);
  check("[STRK1] probe buy is over both caps", out_ > maxTx && out_ + (await bal(LA.token, FEE)) > maxWallet, `${out_} vs tx ${maxTx} wallet ${maxWallet}`);
  const toOther = await exec(1, E.swapCalls({ key: LA.key, tokenIn: STRK, tokenOut: LA.token, amountIn: amt, minOut: 0n, recipient: A1 }));
  check("[STRK1] the same buy to an ordinary wallet reverts (window on)", !toOther.ok && /max buy|max wallet/i.test(toOther.reason), toOther.reason.slice(0, 100));
  const f0 = await bal(LA.token, FEE);
  const toFee = await exec(1, E.swapCalls({ key: LA.key, tokenIn: STRK, tokenOut: LA.token, amountIn: amt, minOut: 0n, recipient: FEE }));
  check("[STRK1] fee wallet receives over the caps during the window", toFee.ok && (await bal(LA.token, FEE)) - f0 > maxTx && (await bal(LA.token, FEE)) > maxWallet, toFee.reason.slice(0, 100));
}

await launch("STRK03", 0, { quote: "STRK", tier: "0.3" });
await launch("USDC1", 1, { quote: "USDC", devBuy: "50.123457", tier: "1" });
await launch("USDC03", 1, { quote: "USDC", tier: "0.3", holdersPct: 100 });
await launch("WBTC1", 2, { quote: "WBTC", devBuy: "0.00012345", tier: "1" });
await launch("TAX6", 0, { quote: "STRK", devBuy: "100", kind: "utility", taxPct: 6, burnPct: 20 });
// The full holders x tax matrix (protection off: trades straight away).
for (const h of [0, 100]) await launch(`H${h}T0`, 0, { quote: "STRK", holdersPct: h, devBuy: "10" });
for (const h of [0, 50, 100]) await launch(`H${h}T6`, 0, { quote: "STRK", holdersPct: h, devBuy: "10", kind: "utility", taxPct: 6, burnPct: 50 });
await launch("MKT", 0, { quote: "STRK", devBuy: "10", feeWallet: A4 });
const reserve = A5;
await launch("OWNER", OWNER, { quote: "STRK", devBuy: "100", poolPct: 60, startMcapUsd: 300, allocations: [{ to: reserve, pct: 40, reserve: true }] });
// The fee wallet as the creator: it would only pay itself.
process.env.STARKPAD_FEE_RECIPIENT = A2;
await launch("FEESELF", 2, { quote: "STRK", devBuy: "10" }, A2);
// The fee wallet is STARKPad's owner: a normal creator pays it.
process.env.STARKPAD_FEE_RECIPIENT = OWNER;
await launch("FEEOWN", 1, { quote: "STRK", devBuy: "10", protection: "strict" }, OWNER);
{
  // strict window (max 0.5% per buy, 1% per wallet): the owner, as the fee wallet, is never capped
  const Lx = launches.FEEOWN, amt = 3000n * 10n ** 18n;
  const r = await exec(2, E.swapCalls({ key: Lx.key, tokenIn: STRK, tokenOut: Lx.token, amountIn: amt, minOut: 0n, recipient: OWNER }));
  const maxW = u256(await snCall(Lx.token, "protection"), 2);
  check("[FEEOWN] the owner as fee wallet receives over the caps during the window", r.ok && (await bal(Lx.token, OWNER)) > maxW, r.reason.slice(0, 100));
}
process.env.STARKPAD_FEE_RECIPIENT = FEE;

// ══ 2. locker split after real trades ═══════════════════════════════════════════════════════
await tick(1000); // every protection window over
const UNIT = { [STRK]: 10n ** 18n, [USDC]: 10n ** 5n, [WBTC]: 100n }; // ~ $0.1 of each
const unit = (q) => UNIT[Object.keys(UNIT).find((k) => same(k, q))];
async function trade(Lx, i) {
  const me = accts[i].address;
  for (const n of [30n, 777n, 3000n]) {
    const r = await exec(i, E.swapCalls({ key: Lx.key, tokenIn: Lx.quote, tokenOut: Lx.token, amountIn: n * unit(Lx.quote), minOut: 0n, recipient: me }));
    if (!r.ok) throw new Error(`[${Lx.tag}] buy failed: ${r.reason.slice(0, 200)}`);
  }
  for (const d of [3n, 5n]) await exec(i, E.swapCalls({ key: Lx.key, tokenIn: Lx.token, tokenOut: Lx.quote, amountIn: (await bal(Lx.token, me)) / d, minOut: 0n, recipient: me }));
  await exec(i, E.swapCalls({ key: Lx.key, tokenIn: Lx.token, tokenOut: Lx.quote, amountIn: 12345n, minOut: 0n, recipient: me })); // a dust sell
}

/** Collects as `who` and checks every share against the contract's formula and the receipt. */
async function collect(Lx, who, label = "") {
  const tag = `[${Lx.tag}${label}]`;
  const info = await rewardsInfo(Lx.token);
  const pos = await snCall(V2.locker, "position", [Lx.nft]);
  const ti = await snCall(V2.positions(), "get_token_info", [Lx.nft, ...pos.slice(2, 7), ...pos.slice(7, 11)]);
  const tokenIs0 = same(pos[2], Lx.token);
  const [fq, ft] = tokenIs0 ? [BigInt(ti[8]), BigInt(ti[7])] : [BigInt(ti[7]), BigInt(ti[8])];
  const lockQ0 = await bal(Lx.quote, V2.locker), lockT0 = await bal(Lx.token, V2.locker);
  const dep0 = u256(await snCall(Lx.token, "reward_totals"), 0);
  const r = await exec(who, info.calls.collect);
  check(`${tag} collect by ${typeof who === "number" ? `account ${who}` : "owner"}`, r.ok, r.reason.slice(0, 160));
  const ev = r.rc.events.find((e) => same(e.from_address, V2.locker) && BigInt(e.keys[0]) === COLLECTED);
  const d = ev.data.map(BigInt);
  const w = (i) => d[i] + (d[i + 1] << 128n);
  const q = d[0], t = d[1];
  const got = { platQ: w(2), holdQ: w(4), creQ: w(6), platT: w(8), burnT: w(10), creT: w(12), taxQ: w(14), taxT: w(16), taxBurn: w(18) };
  // What Ekubo paid the locker, and how it compares with the position's reported fees.
  const paidQ = sumX(r.rc, Lx.quote, null, V2.locker), paidT = sumX(r.rc, Lx.token, null, V2.locker);
  eq(`${tag} Collected.quote = what Ekubo paid the locker`, paidQ, q);
  eq(`${tag} Collected.token = what Ekubo paid the locker`, paidT, t);
  eq(`${tag} app pending.quote (80% of get_token_info) = collected`, info.pending.quote, q);
  eq(`${tag} app pending.token = collected`, info.pending.token, t);
  // The contract's formula.
  const fee = BigInt(pos[4]);
  const taxQ128 = Lx.taxBps * MAG / 10000n;
  const qt = Lx.taxBps ? q * taxQ128 / fee : 0n, tt = Lx.taxBps ? t * taxQ128 / fee : 0n;
  const ttBurn = tt * Lx.burnBps / 10000n;
  const qb = q - qt, qPlat = qb * PLATFORM_BPS / 10000n, qHold = (qb - qPlat) * Lx.holdersBps / 10000n, qCre = qb - qPlat - qHold;
  const tb = t - tt, tPlat = tb * PLATFORM_BPS / 10000n, tBurn = (tb - tPlat) * Lx.holdersBps / 10000n, tCre = tb - tPlat - tBurn;
  const payee = Lx.payee, payeeIsPlat = same(payee, PLATFORM);
  const ok = got.platQ === qPlat && got.holdQ === qHold && got.creQ === qCre && got.platT === tPlat && got.burnT === tBurn && got.creT === tCre && got.taxQ === qt && got.taxT === tt && got.taxBurn === ttBurn;
  check(`${tag} event split = formula`, ok, JSON.stringify({ q: String(q), t: String(t), ...Object.fromEntries(Object.entries(got).map(([k, v]) => [k, String(v)])) }));
  // The money itself (Transfer events out of the locker).
  const fromLock = (tok, to) => sumX(r.rc, tok, V2.locker, to);
  if (payeeIsPlat) {
    eq(`${tag} quote to the platform (= creator): platform + tax + creator share`, qPlat + qt + qCre, fromLock(Lx.quote, PLATFORM));
    eq(`${tag} token to the platform (= creator): platform + creator + unburned tax`, tPlat + tCre + tt - ttBurn, fromLock(Lx.token, PLATFORM));
  } else {
    eq(`${tag} quote to StarkPad: 20% of the base part`, qPlat, fromLock(Lx.quote, PLATFORM));
    eq(`${tag} quote to the creator: tax + its base share`, qt + qCre, fromLock(Lx.quote, payee));
    eq(`${tag} token to StarkPad: 20% of the base part`, tPlat, fromLock(Lx.token, PLATFORM));
    eq(`${tag} token to the creator: unburned tax + its base share`, tt - ttBurn + tCre, fromLock(Lx.token, payee));
  }
  eq(`${tag} holders: deposited as rewards`, qHold, fromLock(Lx.quote, Lx.token));
  eq(`${tag} holders: reward_totals.deposited grew by it`, qHold, u256(await snCall(Lx.token, "reward_totals"), 0) - dep0);
  eq(`${tag} burned: tax burn + holders' token share`, ttBurn + tBurn, fromLock(Lx.token, "0xdead"));
  eq(`${tag} app pendingHolders = holders' deposit`, info.pendingHolders, qHold);
  eq(`${tag} nothing left in the locker (quote)`, lockQ0, await bal(Lx.quote, V2.locker));
  eq(`${tag} nothing left in the locker (token)`, lockT0, await bal(Lx.token, V2.locker));
  eq(`${tag} shares add up (quote)`, q, qt + qPlat + qHold + qCre);
  eq(`${tag} shares add up (token)`, t, tt + tPlat + tBurn + tCre);
  // LaunchForm's FeeSplit bar, of the WHOLE pool fee: STARKPad platformBps/100 % and holders
  // (100 - that) * h % of the tier's share (tier / (tier + tax)), the creator the rest (within the
  // contract's rounding: 2 raw units).
  const share = (n) => n * Lx.tierBps / (10000n * (Lx.tierBps + Lx.taxBps));
  const uiPlat = share(q * PLATFORM_BPS), uiHold = share(q * (10000n - PLATFORM_BPS) * Lx.holdersBps) / 10000n;
  const near = (a, b) => (a > b ? a - b : b - a) <= 2n;
  check(`${tag} FeeSplit bar = what landed (quote side)`, near(uiPlat, qPlat) && near(uiHold, qHold), `bar ${uiPlat}/${uiHold} landed ${qPlat}/${qHold}`);
  return { q, t, qHold, r, info };
}

const matrix = ["STRK1", "STRK03", "USDC1", "USDC03", "WBTC1", "TAX6", "H0T0", "H100T0", "H0T6", "H50T6", "H100T6", "MKT", "OWNER", "FEESELF", "FEEOWN"];
// Edge: collecting a position that never traded (USDC03: no opening buy) moves nothing.
{
  const z = await collect(launches.USDC03, 5, " empty");
  check("[USDC03 empty] zero fees: nothing collected, no transfers out of the locker", z.q === 0n && z.t === 0n && xfers(z.r.rc, USDC).length + xfers(z.r.rc, launches.USDC03.token).length === 0);
}
const results = {};
for (const tag of matrix) {
  const Lx = launches[tag];
  await trade(Lx, 2);
  results[tag] = await collect(Lx, 5); // a stranger
  check(`[${tag}] fees were earned in both tokens`, results[tag].q > 0n && results[tag].t > 0n, `${results[tag].q} / ${results[tag].t}`);
}
// The marketing wallet got the creator share, the creator nothing.
eq("[MKT] creator gets nothing from the locker", 0n, sumX(results.MKT.r.rc, STRK, V2.locker, A0) + sumX(results.MKT.r.rc, launches.MKT.token, V2.locker, A0));
// Collect twice in a row: the second one is empty and moves nothing.
{
  const z = await collect(launches.STRK1, 0, " again");
  check("[STRK1 again] second collect: zero, no transfers", z.q === 0n && z.t === 0n && xfers(z.r.rc, STRK).filter((x) => same(x.from, V2.locker)).length === 0 && xfers(z.r.rc, launches.STRK1.token).filter((x) => same(x.from, V2.locker)).length === 0);
}
// Rounding dust: one tiny USDC buy (fee of a few raw units), split exactly.
{
  const Lx = launches.USDC1;
  await exec(2, E.swapCalls({ key: Lx.key, tokenIn: USDC, tokenOut: Lx.token, amountIn: 250n, minOut: 0n, recipient: A2 }));
  const z = await collect(Lx, 5, " dust");
  check("[USDC1 dust] a few raw units collected and split", z.q < 10n, `q ${z.q}`);
}

// ══ 3. holder rewards (STRK1: 50% to holders) ═══════════════════════════════════════════════
const H = launches.STRK1, tok = H.token;
const holders = [A0, A1, A2, FEE, A4, A5, OWNER];
const claimable = async (a) => u256(await snCall(tok, "claimable", [a]));
const eligible = async () => u256(await snCall(tok, "eligible_supply"));
// Exclusions: they hold tokens but never earn.
for (const [n, a] of [["Ekubo core", C.EKUBO.core], ["positions", C.EKUBO.positions], ["locker", V2.locker], ["0xdead", "0xdead"], ["router", C.EKUBO.router], ["AVNU", V2.avnuExchange], ["vault", V2.vault]]) {
  check(`[rewards] ${n} is excluded and earns nothing`, BigInt((await snCall(tok, "is_excluded", [a]))[0]) === 1n && (await claimable(a)) === 0n);
}
check("[rewards] owner's reserve wallet is excluded", BigInt((await snCall(launches.OWNER.token, "is_excluded", [reserve]))[0]) === 1n);
eq("[rewards] eligible supply = what the known holders hold", (await Promise.all(holders.map((h) => bal(tok, h)))).reduce((s, x) => s + x, 0n), await eligible());

// A fresh deposit (new trades, then collect): streams over exactly 24 h at deposit*2^128/86400.
await trade(H, 2);
const dep = await collect(H, 5, " stream");
const st = await snCall(tok, "reward_stream");
// The contract's own clock at the deposit (last_update): devnet stamps the block header later.
const T0 = BigInt(await raw("starknet_getStorageAt", { contract_address: tok, key: hx(BigInt(hash.starknetKeccak("last_update"))), block_id: "latest" }));
void dep;
eq("[rewards] stream ends 24 h after the deposit", T0 + 86400n, BigInt(st[2]));
const info0 = await rewardsInfo(tok);
const perDay = BigInt(info0.stream.perDay ?? BigInt(info0.stream.perSecond) * 86400n);
check("[rewards] app 'paying out per day' = the stream's rate x 86400 (within 1 raw unit)", (u256(st, 0) * 86400n) / MAG - perDay <= 1n && perDay <= (u256(st, 0) * 86400n) / MAG, `app ${perDay} chain ${(u256(st, 0) * 86400n) / MAG}`);
// WBTC (8 dp): the same figure for a small stream must not round to nothing.
{
  const wi = await rewardsInfo(launches.WBTC1.token);
  const ws = await snCall(launches.WBTC1.token, "reward_stream");
  const wDay = BigInt(wi.stream.perDay ?? BigInt(wi.stream.perSecond) * 86400n);
  check("[rewards WBTC] app per-day figure = rate x 86400 (8 dp quote)", (u256(ws, 0) * 86400n) / MAG - wDay <= 1n && wDay > 0n, `app ${wDay} chain ${(u256(ws, 0) * 86400n) / MAG}`);
}
// Pro rata after an hour: claimable gains are proportional to balances.
const b1 = await Promise.all(holders.map((h) => bal(tok, h)));
const c1 = await Promise.all(holders.map(claimable));
await tick(3600);
const c2 = await Promise.all(holders.map(claimable));
const g = c2.map((c, i) => c - c1[i]);
const iRef = b1.findIndex((b, i) => b > 0n && g[i] > 0n);
check("[rewards] an hour in: every holder's gain is pro rata to their balance (1 raw unit)", holders.every((_, i) => { const lhs = g[i] * b1[iRef], rhs = g[iRef] * b1[i]; const d = lhs > rhs ? lhs - rhs : rhs - lhs; return d <= b1[i] + b1[iRef]; }), holders.map((_, i) => `${g[i]}/${b1[i]}`).join(" "));
// Mid-stream transfer: half of account 1's tokens to account 4.
const half = (await bal(tok, FEE)) / 2n;
const pre1 = await claimable(FEE), pre4 = await claimable(A4);
const xr = await exec(3, [{ contract_address: tok, entry_point: "transfer", calldata: [A4, hx(half), "0x0"] }]);
check("[rewards] a holder transfers half mid-stream", xr.ok && half > 0n, xr.reason.slice(0, 100));
const p = await Promise.all(holders.map(claimable));
const bp = await Promise.all(holders.map((h) => bal(tok, h)));
const rate = u256(st, 0), elig = await eligible();
const slack = (b) => (rate * 30n / elig) * b / MAG + 1n; // at most 30 s of stream on balance b
check("[rewards] the sender keeps what it earned (settled at the transfer)", p[3] >= pre1 && p[3] - pre1 <= slack(b1[3]), `${pre1} -> ${p[3]}`);
check("[rewards] the receiver gains nothing from before it held", p[4] - pre4 <= slack(bp[4]), `${pre4} -> ${p[4]}`);
await tick(3600);
const q2 = await Promise.all(holders.map(claimable));
const g2 = q2.map((c, i) => c - p[i]);
check("[rewards] after the transfer both earn on their new balances, pro rata", holders.every((_, i) => { const lhs = g2[i] * bp[iRef], rhs = g2[iRef] * bp[i]; const d = lhs > rhs ? lhs - rhs : rhs - lhs; return d <= bp[i] + bp[iRef]; }), holders.map((_, i) => `${g2[i]}/${bp[i]}`).join(" "));

// Claim pays exactly pending: computed from the token's storage, at the claim block's time.
const sk = (n) => BigInt(hash.starknetKeccak(n));
const mapKey = (n, a) => BigInt(hash.computePedersenHash(hx(sk(n)), hx(a)));
const sto = async (k) => BigInt(await raw("starknet_getStorageAt", { contract_address: tok, key: hx(k), block_id: "latest" }));
const stoU = async (k) => (await sto(k)) + ((await sto(k + 1n)) << 128n);
{
  const shown = (await rewardsInfo(tok, A2)).account.claimable; // RewardsCard's "Yours to claim"
  const info = await rewardsInfo(tok, A2);
  // The app's claim (collect + claim); the token's storage just before it, the formula at its block.
  const snapshot = async () => ({ ps: await stoU(sk("per_share")), rr: await stoU(sk("reward_rate")), fin: await sto(sk("period_finish")), last: await sto(sk("last_update")), el: await stoU(sk("eligible_supply")), paid: await stoU(mapKey("paid_per_share", A2)), pend: await stoU(mapKey("pending", A2)), b: await stoU(mapKey("ERC20_balances", A2)) });
  const s = await snapshot();
  const r = await exec(2, info.calls.claim);
  const T = await sto(sk("last_update")); // the contract's clock at the claim (devnet stamps headers later)
  const end = BigInt(T) < s.fin ? BigInt(T) : s.fin;
  const psNow = end > s.last && s.el > 0n ? s.ps + ((end - s.last) * s.rr) / s.el : s.ps;
  const exp = s.pend + ((psNow - s.paid) * s.b) / MAG;
  const ev = r.rc.events.find((e) => same(e.from_address, tok) && BigInt(e.keys[0]) === CLAIMED);
  const paid = ev ? u256(ev.data, 0) : 0n;
  eq("[rewards] mid-stream claim pays exactly pending at its block time", exp, paid);
  eq("[rewards] mid-stream claim: the STRK transfer = RewardsClaimed", paid, sumX(r.rc, STRK, tok, A2));
  check("[rewards] RewardsCard's 'yours to claim' (read before) <= paid, gap = seconds of stream", BigInt(shown) <= paid && paid - BigInt(shown) <= slack(s.b) * 2n, `shown ${shown} paid ${paid}`);
  check("[rewards] right after: only the seconds since the claim are claimable", (await claimable(A2)) <= slack(s.b), String(await claimable(A2)));
}
// Sniping: buy big, collect and claim in one transaction -> 0; holding 60 s -> 60 s of stream.
{
  await trade(H, 1); // fees waiting
  const amt = 20000n * 10n ** 18n;
  const sn = await exec(5, [...E.swapCalls({ key: H.key, tokenIn: STRK, tokenOut: tok, amountIn: amt, minOut: 0n, recipient: A5 }), { contract_address: V2.locker, entry_point: "collect", calldata: [hx(H.nft)] }, { contract_address: tok, entry_point: "claim", calldata: [] }]);
  const ev = (sn.rc?.events ?? []).find((e) => same(e.from_address, tok) && BigInt(e.keys[0]) === CLAIMED);
  const paidNow = ev ? u256(ev.data, 0) : 0n;
  check("[rewards] buy + collect + claim in one tx: the sniper gets 0", sn.ok && paidNow === 0n, `paid ${paidNow}`);
  const sb = await bal(tok, A5);
  const stS = await snCall(tok, "reward_stream");
  const c0 = await claimable(A5);
  await tick(60);
  const c60 = await claimable(A5);
  const el2 = await eligible();
  const cap = (u256(stS, 0) * 70n / el2) * sb / MAG + 1n; // 70 s of the whole stream, pro rata
  check("[rewards] a sniper holding a big bag 60 s earns only 60 s of stream (<0.1% of a day)", c60 - c0 <= cap && (c60 - c0) * 1000n <= (u256(stS, 0) * 86400n / MAG), `earned ${c60 - c0}; cap ${cap}; day ${(u256(stS, 0) * 86400n) / MAG}`);
}
// After the stream: claimable stops growing, and claim pays it exactly.
await tick(90000);
const end1 = await Promise.all(holders.map(claimable));
await tick(3600);
const end2 = await Promise.all(holders.map(claimable));
check("[rewards] after 24 h the stream has stopped", end1.every((c, i) => c === end2[i]));
{
  const c = await claimable(A1);
  const r = await exec(1, [{ contract_address: tok, entry_point: "claim", calldata: [] }]);
  const ev = r.rc.events.find((e) => same(e.from_address, tok) && BigInt(e.keys[0]) === CLAIMED);
  eq("[rewards] claim after the stream pays exactly claimable", c, ev ? u256(ev.data, 0) : 0n);
  eq("[rewards] ... as a STRK transfer to the holder", c, sumX(r.rc, STRK, tok, A1));
}
{
  const tot = await snCall(tok, "reward_totals");
  const dep_ = u256(tot, 0), cl = u256(tot, 2), un = u256(tot, 4);
  const owed = (await Promise.all(holders.map(claimable))).reduce((s, x) => s + x, 0n);
  const held = await bal(STRK, tok);
  check("[rewards] deposited = claimed + still claimable + held back + dust (dust <= 1 raw per holder per deposit)", dep_ >= cl + owed + un && dep_ - cl - owed - un <= 64n, `deposited ${dep_} claimed ${cl} owed ${owed} unshared ${un} dust ${dep_ - cl - owed - un}`);
  check("[rewards] the token holds enough to pay every claim", held >= owed + un, `${held} vs ${owed + un}`);
}
// Owner reserve after a full stream on the OWNER launch: still nothing.
eq("[rewards] owner's reserve wallet earned nothing after a full stream", 0n, u256(await snCall(launches.OWNER.token, "claimable", [reserve])));

console.log(`\n${out.filter((x) => !x).length} failed of ${out.length}`);
process.exit(out.every(Boolean) ? 0 : 1);
