// Opt-in e2e (not in npm test): REAL Starknet launches and trades on a local MAINNET FORK, signed
// by devnet's predeployed test accounts (published keys, read from the devnet, never stored).
//   starknet-devnet --seed 0 --port 5071 --host 127.0.0.1 --accounts 4 \
//     --fork-network https://starknet-rpc.publicnode.com --initial-balance 100000000000000000000000
//   node --conditions=react-server scripts/starknet-fork-e2e.mjs
// Proves: the predicted token address, renounced ownership, the position locked at 0xdead (the
// creator cannot withdraw), the pool can't be re-initialized, min-out reverts, the opening-buy
// estimate, then registry checks, Ekubo-direct routing, balances and the holder scan.
// AVNU is checked against REAL mainnet in dry runs instead (a fork's oracles go stale).
import { register, registerHooks, createRequire } from "node:module";
// next/server (market.ts imports `after`) can't load outside Next under react-server: a stub that
// runs the deferred work at once.
registerHooks({ resolve(s, c, n) { return s === "next/server" ? { url: "data:text/javascript,export const after = (f) => { try { Promise.resolve(typeof f === 'function' ? f() : f).catch(() => {}); } catch {} }; export const NextResponse = { json: (b, i) => new Response(JSON.stringify(b), i) };", shortCircuit: true } : n(s, c); } });
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");

const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const S = await import(`${WEB}/lib/server/starknet/sim.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);

const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
const provider = new RpcProvider({ nodeUrl: DEV });
const acct = (i) => new Account({ provider, address: accts[i].address, signer: accts[i].private_key });
const exec = async (a, calls) => {
  const r = await a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
  const rc = await provider.waitForTransaction(r.transaction_hash);
  return { hash: r.transaction_hash, rc };
};
const out = [];
const check = (n, ok, x = "") => { out.push(`${ok ? "PASS" : "FAIL"} ${n} ${x}`); if (!ok) console.log(out.join("\n")); };

const creator = accts[0].address;
const plan = await L.planLaunch({ creator, name: "Fork Test Token", symbol: "FORK", supply: 1_000_000_000, poolPct: 95, quote: process.env.QUOTE ?? "STRK", startMcapUsd: 5000, devBuy: process.env.QUOTE === "USDC" ? "0" : "200", protection: "off" });
console.log("plan", JSON.stringify({ token: plan.token, tick: plan.price.initialTick, lower: plan.price.lower, upper: plan.price.upper, t0: plan.price.tokenIsToken0, mcap: plan.price.startMcapUsd, usd: plan.quoteUsd, nft: plan.nftId, sim: plan.sim }, null, 0));
check("dry run passes", plan.sim.ok, plan.sim.revertReason ?? "");
check("start mcap >= ask", plan.price.startMcapUsd >= 5000 && plan.price.startMcapUsd < 5000 * 1.03, String(plan.price.startMcapUsd));

const { hash: h, rc } = await exec(acct(0), plan.calls);
check("launch tx succeeded", rc.execution_status === "SUCCEEDED", `${h} ${rc.revert_reason ?? ""}`);
const evs = (rc.events ?? []).map((e) => ({ from: e.from_address, keys: e.keys, data: e.data }));
check("receipt shows deploy at the predicted address + locked position", L.checkLaunchEvents(evs, { creator, token: plan.token, nftId: BigInt(plan.nftId) }) === "", L.checkLaunchEvents(evs, { creator, token: plan.token, nftId: BigInt(plan.nftId) }));
// v1 (OZ preset): ownership renounced in the launch. v2 (StarkPadToken, live since 2026-10-11): no
// owner at all - the entrypoint does not exist.
if ((plan.version ?? 1) === 1) {
  const [owner] = await R.snCall(plan.token, "owner");
  check("ownership renounced", BigInt(owner) === 0n, owner);
} else {
  const noOwner = await R.snCall(plan.token, "owner").then(() => false, (e) => /does not exist|not found/i.test(String(e?.message)));
  check("v2 token has no owner entrypoint", noOwner);
}
const nftOwner = await R.snCall(C.EKUBO.positionsNft, "owner_of", [BigInt(plan.nftId), 0n]);
// v1: 0xdead; v2: STARKPad's fee locker (holds it forever, no withdraw path)
const { V2 } = await import(`${WEB}/lib/starknet/v2.ts`);
check("position NFT held by the lock address", [C.LP_LOCK_ADDRESS, V2.locker].some((a) => BigInt(nftOwner[0]) === BigInt(a)), nftOwner[0]);
const bal = async (tok, who) => { const r = await R.snCall(tok, "balance_of", [who]); return BigInt(r[0]) + (BigInt(r[1]) << 128n); };
const creatorBal = await bal(plan.token, creator);
const expectedCreator = BigInt(plan.supplyRaw) - BigInt(plan.pooledRaw) + BigInt(plan.sim.tokensToCreator) - (BigInt(plan.supplyRaw) - BigInt(plan.pooledRaw));
check("creator got 5% + the opening buy (matches dry run)", creatorBal === BigInt(plan.supplyRaw) - BigInt(plan.pooledRaw) + (BigInt(plan.sim.tokensToCreator) - (BigInt(plan.supplyRaw) - BigInt(plan.pooledRaw)) ), `${creatorBal} vs sim ${plan.sim.tokensToCreator}`);
void expectedCreator;
const est = E.freshPoolBuyOut(plan.price, BigInt(plan.pooledRaw), BigInt(plan.devBuyRaw));
const gotBuy = creatorBal - (BigInt(plan.supplyRaw) - BigInt(plan.pooledRaw));
if (BigInt(plan.devBuyRaw) > 0n) check("analytic buy estimate within 1% of the real fill", gotBuy > 0n && Math.abs(Number(gotBuy - est)) / Number(gotBuy) < 0.01, `real ${gotBuy} est ${est}`);

// A second wallet buys and sells through the router (direct Ekubo swap builder).
const buyer = accts[1].address;
const key = plan.price.key;
const pk = { ...key, fee: BigInt(key.fee) };
const quoteAddr = plan.quote.address;
const buyIn = plan.quote.symbol === "USDC" ? 50_000_000n : 500n * 10n ** 18n;
let s = await S.simulateCalls(buyer, E.swapCalls({ key: pk, tokenIn: quoteAddr, tokenOut: plan.token, amountIn: buyIn, minOut: 0n, recipient: buyer }));
const simOut = S.tokenDeltas(s.events, buyer).get(plan.token) ?? 0n;
check("buy dry run", s.ok && simOut > 0n, s.revertReason ?? String(simOut));
const tooHigh = await S.simulateCalls(buyer, E.swapCalls({ key: pk, tokenIn: quoteAddr, tokenOut: plan.token, amountIn: buyIn, minOut: simOut + simOut / 50n, recipient: buyer }));
check("min-out above the fill reverts", !tooHigh.ok, tooHigh.revertReason ?? "");
let r1 = await exec(acct(1), E.swapCalls({ key: pk, tokenIn: quoteAddr, tokenOut: plan.token, amountIn: buyIn, minOut: (simOut * 99n) / 100n, recipient: buyer }));
const got = await bal(plan.token, buyer);
check("buy executes", r1.rc.execution_status === "SUCCEEDED" && got >= (simOut * 99n) / 100n, `${got}`);
const sell = got / 2n;
s = await S.simulateCalls(buyer, E.swapCalls({ key: pk, tokenIn: plan.token, tokenOut: quoteAddr, amountIn: sell, minOut: 0n, recipient: buyer }));
const back = S.tokenDeltas(s.events, buyer).get(C.STRK.address === quoteAddr ? C.STRK.address : quoteAddr) ?? 0n;
let r2 = await exec(acct(1), E.swapCalls({ key: pk, tokenIn: plan.token, tokenOut: quoteAddr, amountIn: sell, minOut: (back * 99n) / 100n, recipient: buyer }));
check("sell executes", r2.rc.execution_status === "SUCCEEDED" && back > 0n, `${back}`);
// The locked position can never be withdrawn: even the creator cannot.
const w = await S.simulateCalls(creator, [{ contract_address: C.EKUBO.positions, entry_point: "withdraw_v2", calldata: [...E.poolKeyFelts(pk), ...["0x" + Math.abs(plan.price.lower).toString(16), plan.price.lower < 0 ? "0x1" : "0x0", "0x" + Math.abs(plan.price.upper).toString(16), plan.price.upper < 0 ? "0x1" : "0x0"].slice(0, 0), "0x" + BigInt(plan.nftId).toString(16)].slice(0, 0).concat(["0x" + BigInt(plan.nftId).toString(16), ...E.poolKeyFelts(pk), ...lohi(plan.price.lower), ...lohi(plan.price.upper), "0x1", "0x0", "0x0"]) }]);
function lohi(t) { return ["0x" + Math.abs(t).toString(16), t < 0 ? "0x1" : "0x0"]; }
check("creator cannot withdraw the locked liquidity", !w.ok, w.revertReason ?? "");
// Relaunching the same pool is impossible (initialize_pool, not maybe_).
const again = await S.simulateCalls(creator, [{ contract_address: C.EKUBO.core, entry_point: "initialize_pool", calldata: [...E.poolKeyFelts(pk), ...lohi(plan.price.initialTick)] }]);
check("the pool cannot be initialized twice", !again.ok, again.revertReason ?? "");
console.log(out.join("\n"));

if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
await import("./starknet-fork-api.mjs");
