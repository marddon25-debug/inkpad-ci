// Part 2 of starknet-fork-e2e.mjs (run that one).
import { register, registerHooks, createRequire } from "node:module";
// next/server (market.ts imports `after`) can't load outside Next under react-server: a stub that
// runs the deferred work at once.
registerHooks({ resolve(s, c, n) { return s === "next/server" ? { url: "data:text/javascript,export const after = (f) => { try { Promise.resolve(typeof f === 'function' ? f() : f).catch(() => {}); } catch {} }; export const NextResponse = { json: (b, i) => new Response(JSON.stringify(b), i) };", shortCircuit: true } : n(s, c); } });
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
delete process.env.KV_REST_API_URL;

const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const T = await import(`${WEB}/lib/server/starknet/tokens.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);

const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
const provider = new RpcProvider({ nodeUrl: DEV });
const acct = (i) => new Account({ provider, address: accts[i].address, signer: accts[i].private_key });
const exec = async (i, calls) => { const r = await acct(i).execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }))); return { hash: r.transaction_hash, rc: await provider.waitForTransaction(r.transaction_hash) }; };
const out = [];
const check = (n, ok, x = "") => out.push(`${ok ? "PASS" : "FAIL"} ${n} ${x}`);
const errOf = async (p) => { try { await p; return ""; } catch (e) { return String(e.message); } };

// Refusals before any launch.
check("floor: $999 refused", /\$1,000/.test(await errOf(L.planLaunch({ creator: accts[0].address, name: "X", symbol: "X", supply: 1e9, poolPct: 100, quote: "STRK", startMcapUsd: 999 }))));
check("pool share under 80% refused", /80-100/.test(await errOf(L.planLaunch({ creator: accts[0].address, name: "X", symbol: "X", supply: 1e9, poolPct: 50, quote: "STRK", startMcapUsd: 5000 }))));
{ const u = await L.planLaunch({ creator: "0x123456789", name: "X", symbol: "X", supply: 1e9, poolPct: 100, quote: "STRK", startMcapUsd: 5000, devBuy: "10" }); check("undeployed creator gets a computed (not dry-run) plan", u.sim.ok && u.sim.simulated === false && u.calls.length >= 8 && BigInt(u.sim.tokensToCreator) > 0n, JSON.stringify(u.sim)); }
{ const u = await SW.planSwap({ taker: "0x123456789", sell: C.STRK.address, buy: C.USDC.address, amount: "10", slippageBps: 100 }).catch((e) => ({ err: e.message })); check("undeployed taker gets a quote-based swap", u.simulated === false && BigInt(u.buy?.minimum ?? 0) > 0n, JSON.stringify(u).slice(0, 160)); }

const plan = await L.planLaunch({ creator: accts[2].address, name: "Registry Test", symbol: "REGT", supply: 1_000_000_000, poolPct: 100, quote: "STRK", startMcapUsd: 2500, devBuy: "50", protection: "off" }); // (buys 300 STRK right away: anti-snipe is the v2 suite's)
const { hash: lt } = await exec(2, plan.calls);
const reg = await REG.registerLaunch(lt);
check("registry lists the verified launch", reg.launch?.token === plan.token && reg.launch.pooledPct === 100 && reg.launch.startMcapUsd >= 2400, JSON.stringify({ mcap: reg.launch?.startMcapUsd, pct: reg.launch?.pooledPct, sym: reg.launch?.symbol, block: reg.launch?.block }));
check("registering twice is idempotent", (await REG.registerLaunch(lt)).launch?.token === plan.token);
// A plain transfer is not a launch.
const { hash: plain } = await exec(0, [{ contract_address: C.STRK.address, entry_point: "transfer", calldata: [accts[1].address, "0x1", "0x0"] }]);
check("non-launch tx refused", /no token was deployed/.test(await errOf(REG.registerLaunch(plain))));

// Ekubo-direct route for the fresh launch (aggregators don't know it yet).
const buy = await SW.planSwap({ taker: accts[3].address, sell: C.STRK.address, buy: plan.token, amount: "300", slippageBps: 100 });
check("fresh launch routes through its Ekubo pool", buy.route === "ekubo" && BigInt(buy.buy.expected) > 0n, `${buy.route} ${buy.buy.expected} alts ${JSON.stringify(buy.alternatives)}`);
const q = await SW.quoteEkubo({ ...reg.launch.pool, fee: BigInt(reg.launch.pool.fee) }, C.STRK.address, 300n * 10n ** 18n);
check("router quote matches the dry-run fill", q === BigInt(buy.buy.expected), `${q} vs ${buy.buy.expected}`);
const r1 = await exec(3, buy.calls);
check("buy executes with the enforced minimum", r1.rc.execution_status === "SUCCEEDED");
const sell = await SW.planSwap({ taker: accts[3].address, sell: plan.token, buy: C.STRK.address, amount: "1000", slippageBps: 100 });
check("sell plans", BigInt(sell.buy.expected) > 0n, sell.route);
check("sell executes", (await exec(3, sell.calls)).rc.execution_status === "SUCCEEDED");

check("not enough balance explained", /not enough STRK/.test(await errOf(SW.planSwap({ taker: accts[3].address, sell: C.STRK.address, buy: plan.token, amount: "999999999", slippageBps: 100 }))));

// Balances and holders.
const b = await T.balancesOf(accts[3].address);
const has = (sym) => b.holdings.find((h) => h.symbol === sym);
check("balances: STRK and the launch token read in one call", has("STRK")?.amount > 0 && has("USDC") !== undefined && has("REGT")?.amount > 0 && has("REGT").launched, JSON.stringify(b.holdings.filter((h) => h.amount > 0).map((h) => [h.symbol, h.amount.toFixed(2), h.usd?.toFixed(2)])));
const h = await T.scanHolders(plan.token, reg.launch.block);
const total = h.holders.reduce((s, x) => s + BigInt(x.raw), 0n);
check("holder scan: complete, balances sum to supply", h.complete && total === BigInt(reg.launch.supply) && h.count >= 3, `count ${h.count} events ${h.events}`);
check("holder scan: Ekubo core holds the pool side", h.holders.some((x) => BigInt(x.address) === BigInt(C.EKUBO.core)));
console.log(out.join("\n"));
if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
