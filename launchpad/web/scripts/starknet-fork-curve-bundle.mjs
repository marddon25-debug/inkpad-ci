// Opt-in (not in npm test): 200-wallet bundle buys on a local MAINNET FORK through the app's planners,
// and the MEASURED per-transaction capacity. Same devnet + pad as scripts/starknet-fork-curve.mjs.
//   node --conditions=react-server scripts/starknet-fork-curve-bundle.mjs
// Checks: a launch with a dev buy + 200-wallet bundle lands in ONE transaction (from an OZ account
// and from an impersonated mainnet ARGENT account, whose TransactionExecuted event echoes every
// call's return data, capped at 300 felts); every wallet gets exactly its quote; a post-launch
// 200-wallet curve bundle; after graduation a 200-wallet Ekubo bundle in chunks (each re-planned
// live, each wallet its own floor); gas, events and calldata per transaction reported.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, ec, hash } = require("starknet");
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
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const { CURVE } = await import(`${WEB}/lib/starknet/curvePad.ts`);
const { appFeeOf, APP_SWAP_FEE_BPS } = await import(`${WEB}/lib/appFee.ts`);
const FEE_WALLET = process.env.STARKPAD_FEE_RECIPIENT;
const provider = new RpcProvider({ nodeUrl: DEV });
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [oz, payer, whale] = [0, 1, 2].map(mk);
// A real mainnet Argent account (STARKPad's platform wallet, Argent class), impersonated on the fork.
const ARGENT = CURVE.owner;
await raw("devnet_impersonateAccount", { account_address: ARGENT });
await raw("devnet_mint", { address: ARGENT, amount: 2_000_000 * 1e18, unit: "FRI" });
const argent = { addr: ARGENT, a: new Account({ provider, address: ARGENT, signer: "0x1" }), imp: true };
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? ` - ${x}` : ""}`); };
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata.map(String) })), who.imp ? { skipValidate: true } : {});
    const rc = await provider.waitForTransaction(r.transaction_hash);
    const felts = 1 + calls.reduce((a, c) => a + 3 + c.calldata.length, 0);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, l2: Number(rc.execution_resources?.l2_gas ?? 0), events: rc.events?.length ?? 0, felts, hash: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e).slice(0, 6000) }; }
};
const u = (r) => BigInt(r[0]) + (BigInt(r[1]) << 128n);
const bal = async (tok, who) => u(await R.snCall(tok, "balance_of", [who]));
const wallets = (n, seed) => Array.from({ length: n }, (_, i) => "0x" + BigInt(hash.computePoseidonHashOnElements([seed, i])).toString(16).slice(0, 62).padStart(64, "0"));
const fmtR = (r) => `${(r.l2 / 1e6).toFixed(1)}M L2 gas, ${r.events} events, ${r.felts} calldata felts`;
const report = {};

// ── 1. launch: dev buy + 200-wallet bundle, ONE transaction, from OZ and from Argent ─────────
for (const [label, who] of [["OZ account", oz], ["Argent account (impersonated)", argent]]) {
  const ws = wallets(200, BigInt(who.addr) % 1000n + 7n);
  const plan = await CV.planCurveLaunch({ creator: who.addr, name: `Bundle ${label.slice(0, 6)}`, symbol: "BNDL", devBuy: "500", bundle: ws.map((to, i) => ({ to, strk: String(20 + (i % 7) * 5) })) });
  check(`${label}: plan puts dev + all 200 wallets in the launch tx`, plan.inTx === 201 && plan.followUps.length === 0 && plan.sim.ok, `${plan.inTx} in tx, opening ${plan.openingPct}%, sim ${plan.sim.ok} ${plan.sim.revertReason ?? ""}`);
  // the app fee (0.3%) on the 200 bundle wallets' buys, on top, in the same tx (not on the dev buy)
  const legs = ws.reduce((a, _, i) => a + BigInt(20 + (i % 7) * 5) * 10n ** 18n, 0n);
  const wantFee = appFeeOf(legs, APP_SWAP_FEE_BPS);
  const f0 = await bal(CURVE.quote, FEE_WALLET);
  check(`${label}: plan adds the app fee on the bundle legs only`, plan.appFee && BigInt(plan.appFee.amount) === wantFee, JSON.stringify(plan.appFee));
  const L = await exec(who, plan.calls);
  check(`${label}: launch with 200-wallet bundle lands in one tx`, L.ok, L.ok ? fmtR(L) : L.reason);
  if (L.ok) check(`${label}: the fee wallet received exactly the app fee`, (await bal(CURVE.quote, FEE_WALLET)) - f0 === wantFee);
  if (L.ok) report[`launch+200 (${label})`] = fmtR(L);
  let exact = 0;
  for (let i = 0; i < 200; i++) if ((await bal(plan.token, ws[i])) === BigInt(plan.buys[i + 1].tokens)) exact++;
  check(`${label}: every wallet received exactly its quoted amount`, exact === 200, `${exact}/200`);
  report.token = plan.token;
}
const token = report.token;

// ── 2. post-launch curve bundle: 200 wallets, one payer, re-quoted live ──────────────────────
{
  const ws = wallets(200, 991n);
  const entries = ws.map((to, i) => ({ to, strk: String(10 + (i % 3)) }));
  let done = 0, chunks = 0;
  while (done < entries.length) {
    const p = await CV.planBundle({ payer: payer.addr, token, entries, done, slippageBps: 200 });
    const r = await exec(payer, p.calls);
    chunks++;
    if (!r.ok) { check("curve bundle chunk lands", false, r.reason); break; }
    report[`curve bundle chunk ${chunks} (${p.rows.length} wallets)`] = fmtR(r);
    let exact = 0;
    for (const row of p.rows) if ((await bal(token, row.to)) === BigInt(row.tokens)) exact++;
    check(`curve bundle chunk ${chunks}: ${p.rows.length} wallets each got exactly the quote`, exact === p.rows.length, `${exact}/${p.rows.length}, ${fmtR(r)}`);
    done += p.rows.length;
  }
  check("post-launch curve bundle: 200 wallets in 1 transaction", chunks === 1);
}

// ── 3. graduate, then a 200-wallet Ekubo bundle (chunks, each planned live) ──────────────────
{
  const gp = await CV.planCurveTrade({ taker: whale.addr, token, side: "buy", amount: "300000", slippageBps: 500 });
  const G = await exec(whale, gp.calls);
  check("graduation", G.ok && (await CV.readCurve(token)).curve.migrated, G.reason);
  const ws = wallets(200, 4242n);
  const entries = ws.map((to) => ({ to, strk: "5" }));
  let done = 0, chunks = 0, exact = 0, gas = 0;
  const who = argent; // the tightest account kind (300-felt return-data event)
  while (done < entries.length) {
    const p = await CV.planBundle({ payer: who.addr, token, entries, done, slippageBps: 300 });
    if (!p.sim.ok) { check(`ekubo chunk ${chunks + 1} dry run`, false, p.sim.revertReason); break; }
    const r = await exec(who, p.calls);
    chunks++;
    if (!r.ok) { check(`ekubo chunk ${chunks} lands`, false, r.reason); break; }
    gas += r.l2;
    for (const row of p.rows) { const got = await bal(token, row.to); if (got === BigInt(row.tokens)) exact++; else if (got < BigInt(row.minOut)) console.log("UNDER FLOOR", row.to); }
    if (chunks === 1) report[`ekubo chunk (${p.rows.length} wallets, Argent)`] = fmtR(r);
    done += p.rows.length;
  }
  check("Ekubo bundle: 200 wallets from an Argent payer, chunked", done === 200, `${chunks} transactions, ${(gas / 1e6).toFixed(0)}M L2 gas total`);
  check("Ekubo bundle: every wallet got exactly its dry-run fill (nothing traded in between)", exact === 200, `${exact}/200`);
  report["ekubo chunks for 200 wallets"] = chunks;
  // capacity probe: one Argent transaction with 32 swap+payout recipients (over the 300-felt echo)
  const { swapCalls } = await import(`${WEB}/lib/starknet/ekubo.ts`);
  const key = await CV.curvePoolFor(token, CURVE.quote);
  const big = wallets(32, 5151n).flatMap((to, i, a) => swapCalls({ key, tokenIn: CURVE.quote, tokenOut: token, amountIn: 10n ** 18n, minOut: 0n, recipient: to, refundIn: i === a.length - 1 }));
  const P = await exec(argent, big);
  const at = P.reason.search(/Exceeded/i);
  const why = at >= 0 ? P.reason.slice(at, at + 90) : P.reason.slice(-200);
  // measured: 29 recipients fit (296 felts), 30 don't (304): chunks of 24 keep ~20% headroom
  check("capacity probe: 32 Ekubo recipients from Argent exceed the 300-felt event cap (why chunks are 24)", !P.ok && at >= 0, why);
}

console.log("\nMEASURED", JSON.stringify(report, null, 1));
const passed = out.filter(Boolean).length;
console.log(`\n${passed}/${out.length} passed`);
process.exit(passed === out.length ? 0 : 1);
