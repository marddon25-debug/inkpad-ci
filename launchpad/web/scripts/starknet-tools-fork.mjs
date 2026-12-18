// STARKNET TOOLS (wallet generator + send-to-many + collect), end to end on a Starknet MAINNET FORK, with a NETWORK
// GREP: every request body and URL the code sends is recorded, and none may carry a generated key or the seed.
// generate (random seed) -> encrypted file round-trip -> owner funds them (bulkCalls, one tx) -> collect (adapter
// sweep, each wallet deploys then sends back) -> collected total = sum of what the landed sweeps moved.
//   starknet-devnet --fork-network https://starknet-rpc.publicnode.com --port 5055 --seed 7 --initial-balance 1e24
//   npm run fork:starknet-tools -- [wallets]
import { register, createRequire } from "node:module";
import assert from "node:assert/strict";
const WEB = new URL("../", import.meta.url).pathname;
const FORK = process.env.FORK_RPC || "http://127.0.0.1:5055/rpc";
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(FORK)) throw new Error("FORK_RPC must be a local fork");
Object.assign(process.env, { NEXT_PUBLIC_BASE_PATH: "", STARKNET_RPC_URL: FORK, STARKNET_RPC_TIMEOUT_MS: "60000", NODE_ENV: "development" });
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
globalThis.window = { location: { href: "http://local/" } };
register(new URL("./sn-fork-hook.mjs", import.meta.url));
const realFetch = globalThis.fetch;
const sent = [];
const routes = {};
globalThis.fetch = async (u, o = {}) => {
  const url = typeof u === "string" ? u : u?.url ?? String(u);
  sent.push(url + "\n" + (typeof o.body === "string" ? o.body : o.body ? String(o.body) : ""));
  const m = (url.startsWith("/") ? "http://local" + url : url).match(/^http:\/\/local\/api\/starknet\/(rpc|tx|swap|curve)(\?.*)?$/);
  if (!m) return realFetch(u, o);
  if (m[1] === "rpc") return realFetch(FORK, o);
  const r = (routes[m[1]] ??= await import(`${WEB}app/api/starknet/${m[1]}/route.ts`));
  return r[(o.method ?? "GET").toUpperCase()](new Request("http://local" + url.replace(/^http:\/\/local/, ""), { method: o.method ?? "GET", headers: { ...(o.headers ?? {}), "x-forwarded-for": "127.0.0.1" }, body: o.body }));
};
const { RpcProvider, Account } = createRequire(WEB + "package.json")("starknet");
const G = await import(`${WEB}lib/starknet/walletGen.ts`);
const { bulkCalls } = await import(`${WEB}lib/starknet/bulkSend.ts`);
const { starknetAdapter: A } = await import(`${WEB}lib/client/bundle/starknetAdapter.ts`);
const provider = new RpcProvider({ nodeUrl: FORK });
const rpc = async (method, params) => (await (await realFetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
const [acc] = await rpc("devnet_getPredeployedAccounts", {});
const owner = new Account({ provider, address: acc.address, signer: acc.private_key, cairoVersion: "1" });
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const N = Number(process.argv[2] ?? 2), EACH = 3n * 10n ** 18n;
const t0 = Date.now(), ms = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

const seed = G.randomSeed();
const ws = G.snWallets(seed, 0, N);
const file = await G.encryptWallets(ws, "fork run password!");
assert.deepEqual((await G.decryptWallets(file, "fork run password!")).map((w) => w.address), ws.map((w) => w.address));
console.log("generate", ms(), ws.map((w) => w.address.slice(0, 9)).join(" "));

const calls = bulkCalls(STRK, ws.map((w) => ({ to: w.address, raw: EACH })));
assert.equal(calls.length, 1);
const fund = await owner.execute(calls[0].map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
await provider.waitForTransaction(fund.transaction_hash);
console.log("fund    ", ms(), fund.transaction_hash.slice(0, 12), `${N} x 3 STRK in one tx`);

const before = BigInt((await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [acc.address] }))[0]);
const legs = await A.sweep({ token: STRK, to: acc.address, wallets: ws.map((w) => ({ address: w.address, secret: w.privateKey })) });
console.log("collect ", ms(), legs.map((l) => `${l.address.slice(0, 9)} ${l.phase}${l.note ? ` (${l.note})` : ""}`).join(" | "));
assert.ok(legs.every((l) => l.phase === "done"), "every wallet collected");
const after = BigInt((await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [acc.address] }))[0]);
const moved = legs.reduce((a, l) => a + l.moved.native, 0n);
console.log("collected (landed)", (Number(moved) / 1e18).toFixed(4), "STRK · owner balance up", (Number(after - before) / 1e18).toFixed(4));
assert.equal(after - before, moved, "landed totals equal what really arrived");

// the grep: no generated key (in any spelling) and no seed in any request
const needles = [seed.slice(2), ...ws.flatMap((w) => [w.privateKey.slice(2), BigInt(w.privateKey).toString(10), BigInt(w.privateKey).toString(16)])].map((x) => x.toLowerCase());
const hits = sent.filter((s) => needles.some((n) => s.toLowerCase().includes(n)));
console.log("network grep", sent.length, "requests,", hits.length, "carry a key or the seed");
assert.equal(hits.length, 0, hits[0]?.slice(0, 300));
console.log("OK");
process.exit(0);
