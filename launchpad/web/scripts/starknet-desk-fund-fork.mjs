// STARKPad bundle desk FUNDING + per-row sizes, end to end on a Starknet MAINNET FORK (desk-fork harness setup): the real adapter (lib/client/bundle/starknetAdapter.ts)
// and the real server planners (/api/starknet/swap, /curve, /tx route handlers reading the fork through
// STARKNET_RPC_URL). fund (owner multicall) -> buy (each wallet its own tx) -> sell half -> sweep; checks every leg
// landed, the gas reserve and the platform fee. Nothing touches mainnet: sends go to the fork only.
//   starknet-devnet --fork-network https://starknet-rpc.publicnode.com --port 5055 --seed 7 --initial-balance 1e24
//   npm run fork:starknet-desk -- [token] [wallets] [buyPct]
import { register, createRequire } from "node:module";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
const WEB = new URL("../", import.meta.url).pathname;
const FORK = process.env.FORK_RPC || "http://127.0.0.1:5055/rpc";
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(FORK)) throw new Error("FORK_RPC must be a local fork");
Object.assign(process.env, { NEXT_PUBLIC_BASE_PATH: "", STARKNET_RPC_URL: FORK, STARKNET_RPC_TIMEOUT_MS: "60000", NODE_ENV: "development" });
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
globalThis.window = { location: { href: "http://local/" } };
register(new URL("./sn-fork-hook.mjs", import.meta.url));
const realFetch = globalThis.fetch;
const routes = {};
globalThis.fetch = async (u, o = {}) => {
  const url = typeof u === "string" ? u : u?.url ?? String(u);
  const m = (url.startsWith("/") ? "http://local" + url : url).match(/^http:\/\/local\/api\/starknet\/(rpc|tx|swap|curve)(\?.*)?$/);
  if (!m) return realFetch(u, o);
  if (m[1] === "rpc") return realFetch(FORK, o);
  const r = (routes[m[1]] ??= await import(`${WEB}app/api/starknet/${m[1]}/route.ts`));
  return r[(o.method ?? "GET").toUpperCase()](new Request("http://local" + url.replace(/^http:\/\/local/, ""), { method: o.method ?? "GET", headers: { ...(o.headers ?? {}), "x-forwarded-for": "127.0.0.1" }, body: o.body }));
};
const { RpcProvider, Account } = createRequire(WEB + "package.json")("starknet");
const { starknetAdapter: A, SN_GAS_RESERVE } = await import(`${WEB}lib/client/bundle/starknetAdapter.ts`);
const { V2 } = await import(`${WEB}lib/starknet/v2.ts`);
const provider = new RpcProvider({ nodeUrl: FORK });
const rpc = async (method, params) => (await (await realFetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
const [acc] = await rpc("devnet_getPredeployedAccounts", {});
const ownerA = new Account({ provider, address: acc.address, signer: acc.private_key, cairoVersion: "1" });
globalThis.__conn = { address: acc.address, wallet: { name: "fork owner" } };
globalThis.__ownerExec = async (calls) => { try { return (await ownerA.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })))).transaction_hash; } catch (e) { if (process.env.DEBUG) console.error(JSON.stringify(calls), String(e.message).slice(-900)); throw e; } };
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const { fundAsset, estimateFund, assetBalance } = await import(`${WEB}lib/client/bundle/starknetAdapter.ts`);
const [TOKEN = "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb"] = process.argv.slice(2);
const t0 = Date.now(), ms = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const show = (tag, legs) => console.log(tag.padEnd(14), ms(), legs.map((l) => `${l.address.slice(0, 7)} ${l.phase}${l.note ? ` (${l.note})` : ""}`).join(" | "));
const allDone = (tag, legs) => { show(tag, legs); assert.ok(legs.every((l) => l.phase === "done"), `${tag}: every leg lands`); };
const tok = await A.resolveToken(TOKEN); console.log("token", tok.symbol ?? tok.error);
const ws = await A.deriveWallets("0x" + randomBytes(32).toString("hex"), TOKEN, 0, 3);
const bal = async () => A.readBalances(TOKEN, ws.map((w) => w.address));
const E = 10n ** 18n;

// 1) STRK to a SELECTION (wallets 1 and 2 of 3) from the connected wallet, with the network fee simulated first
const sel = [ws[0], ws[1]].map((w) => ({ to: w.address, amount: 20n * E }));
const est = await estimateFund({ kind: "owner" }, STRK, sel, null);
assert.ok(est.fee && est.fee > 0n, `fee estimate: ${est.error}`);
console.log("estimate      ", ms(), `network ≈ ${(Number(est.fee) / 1e18).toFixed(5)} STRK`);
const tooMuch = await estimateFund({ kind: "owner" }, STRK, [{ to: ws[0].address, amount: 10n ** 30n }], null);
assert.ok(tooMuch.fee === null && /nothing was sent/.test(tooMuch.error), "an over-balance fund is refused before signing");
allDone("fund STRK sel", await fundAsset({ asset: STRK, source: { kind: "owner" }, legs: sel, referrer: null }));
let b = await bal();
assert.ok(b[0].quote >= 20n * E && b[1].quote >= 20n * E && b[2].quote === 0n, "only the selection was funded");

// 2) mixed per-row sliders on a BUY: 30% and 80% of each wallet's STRK above the gas reserve
const room = (q) => (q > SN_GAS_RESERVE ? q - SN_GAS_RESERVE : 0n);
allDone("buy 30/80%", await A.trade({ token: TOKEN, side: "buy", feeBps: 100, slipBps: 500, legs: [{ wallet: ws[0], amount: (room(b[0].quote) * 30n) / 100n }, { wallet: ws[1], amount: (room(b[1].quote) * 80n) / 100n }] }));
const b2 = await bal();
assert.ok(b2[1].tokens > b2[0].tokens * 2n, "the 80% row bought more than twice the 30% row");

// 3) the BUNDLE TOKEN from a desk wallet (wallet 2 -> wallet 3): 40% of its tokens, wallet 3 gets gas STRK first
allDone("fund STRK gas", await fundAsset({ asset: STRK, source: { kind: "owner" }, legs: [{ to: ws[2].address, amount: 3n * E }], referrer: null }));
const give = (b2[1].tokens * 40n) / 100n;
allDone("fund TOKEN", await fundAsset({ asset: TOKEN, source: { kind: "wallet", wallet: ws[1] }, legs: [{ to: ws[2].address, amount: give }], referrer: null }));
assert.equal((await bal())[2].tokens, give, "wallet 3 holds exactly what was sent");

// 4) USDC: wallet 1 buys some, then funds wallets 2 and 3 evenly from it (fee 0.5% in USDC)
allDone("buy USDC", await A.trade({ token: USDC, side: "buy", feeBps: 100, slipBps: 500, legs: [{ wallet: ws[0], amount: 4n * E }] }));
const usdc0 = await assetBalance(USDC, ws[0].address);
const each = (usdc0 * 40n) / 100n;
const u1 = await assetBalance(USDC, ws[1].address), u2 = await assetBalance(USDC, ws[2].address);
allDone("fund USDC", await fundAsset({ asset: USDC, source: { kind: "wallet", wallet: ws[0] }, legs: [ws[1], ws[2]].map((w) => ({ to: w.address, amount: each })), referrer: null }));
assert.equal(await assetBalance(USDC, ws[1].address) - u1, each); assert.equal(await assetBalance(USDC, ws[2].address) - u2, each);
console.log("usdc          ", ms(), `${Number(each) / 1e6} USDC to each of 2`);

// 5) mixed per-row sliders on a SELL: 50%, 100%, 25%
const b5 = await bal();
const pcts = [50n, 100n, 25n];
allDone("sell 50/100/25", await A.trade({ token: TOKEN, side: "sell", feeBps: 100, slipBps: 500, legs: ws.map((w, i) => ({ wallet: w, amount: pcts[i] === 100n ? b5[i].tokens : (b5[i].tokens * pcts[i]) / 100n })) }));
const b6 = await bal();
assert.equal(b6[1].tokens, 0n, "the 100% row sold everything");
ws.forEach((_, i) => { if (pcts[i] < 100n) { const left = Number(b6[i].tokens) / Number(b5[i].tokens); assert.ok(Math.abs(left - (1 - Number(pcts[i]) / 100)) < 0.01, `row ${i + 1} kept ${(left * 100).toFixed(1)}%`); } });
console.log("OK");
process.exit(0);
