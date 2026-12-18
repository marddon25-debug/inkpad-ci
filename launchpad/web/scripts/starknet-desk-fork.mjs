// STARKPad bundle desk, end to end on a Starknet MAINNET FORK: the real adapter (lib/client/bundle/starknetAdapter.ts)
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
const [TOKEN = "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb", N = "3", PCT = "100"] = process.argv.slice(2);
const strkOf = async (a) => BigInt((await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [a] }))[0]);
const t0 = Date.now(), ms = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const step = (tag, legs) => { console.log(tag.padEnd(6), ms(), legs.map((l) => `${l.address.slice(0, 7)} ${l.phase}${l.note ? ` (${l.note})` : ""}`).join(" | ")); assert.ok(legs.every((l) => l.phase === "done"), `${tag}: every leg lands`); };
const tok = await A.resolveToken(TOKEN); console.log("token", tok.symbol ?? tok.error, tok.note ?? "");
const ws = await A.deriveWallets("0x" + randomBytes(32).toString("hex"), TOKEN, 0, Number(N));
const bal = () => A.readBalances(TOKEN, ws.map((w) => w.address));
const fee0 = await strkOf(V2.platformRecipient);
step("fund", await A.fund({ owner: acc.address, legs: ws.map((w) => ({ wallet: w, amount: 20n * 10n ** 18n })), referrer: null }));
const b0 = await bal();
step("buy", await A.trade({ token: TOKEN, side: "buy", feeBps: 100, legs: ws.map((w, i) => ({ wallet: w, amount: (b0[i].quote * BigInt(PCT)) / 100n })), slipBps: 500 }));
const b1 = await bal();
if (Number(PCT) >= 100) assert.ok(b1.every((b) => b.quote > 0n && b.quote <= SN_GAS_RESERVE), "a 100% buy leaves the gas reserve, nothing more");
step("sell", await A.trade({ token: TOKEN, side: "sell", feeBps: 100, legs: ws.map((w, i) => ({ wallet: w, amount: b1[i].tokens / 2n })), slipBps: 500 }));
step("sweep", await A.sweep({ token: TOKEN, to: acc.address, wallets: ws }));
const b3 = await bal();
assert.ok(b3.every((b) => b.tokens === 0n && b.quote < 10n ** 16n), "swept to dust");
const fee = Number((await strkOf(V2.platformRecipient)) - fee0) / 1e18;
console.log("platform fee received", fee.toFixed(4), "STRK · left per wallet", b3.map((b) => (Number(b.quote) / 1e18).toFixed(4)).join(", "));
assert.ok(fee > 0, "the bundle fee reached the platform");
console.log("OK");
process.exit(0);
