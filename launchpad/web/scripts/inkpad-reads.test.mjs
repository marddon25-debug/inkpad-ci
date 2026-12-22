// INK's list of tokens and a token's own page data while the nodes misbehave. The chain is played back from what Ink
// mainnet answered on 2026-12-22 (scripts/inkpad-pad-reads.json: the pad's first four tokens); the faults are put in here.
// What must hold: a node that does not answer is never read as "no such token", "no tokens" or a shorter list. (The case
// where nothing is known yet is in scripts/inkpad-server.test.mjs: what one process has read, it remembers.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
for (const k of Object.keys(process.env)) if (/^(KV_|UPSTASH_|NEXT_PUBLIC_|FLY_)/.test(k)) delete process.env[k];
Object.assign(process.env, { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_BASE_PATH: "/launchpad", VERCEL: "1" });
const { decodeFunctionData, encodeFunctionResult, multicall3Abi } = await import("viem");

const READS = JSON.parse(readFileSync(new URL("./inkpad-pad-reads.json", import.meta.url), "utf8"));
const POOL_TOKEN = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", LAST = "0xd4F06E0bba99C5a8BE3FC1019Ac416507DD9759E";
/** The pad's launches, the newest first. */
const ALL = ["0x27a9165a216545191ae86caaa7eb2fd9e51a3ca4", "0x99c7a1c652ee73379b0292318603de5636187743", "0x432736fbde322595f8cbafa9ec4947ad96611d1b", "0xd4f06e0bba99c5a8be3fc1019ac416507dd9759e"];
const WETH = "0x4200000000000000000000000000000000000006";
const bare = (a) => a.slice(2).toLowerCase();

/** Which requests fail, and how: (host, every call in the request) -> "429" | "cut" | "-32603" | undefined. */
let fault = () => undefined;
/** Calls the chain answers differently for a while: (contract, data) -> result | undefined. */
let instead = () => undefined;
const hosts = new Set();
const now = Date.now; let ahead = 0; Date.now = () => now() + ahead;
// (the pauses between tries are real ones: a hundred times shorter here; the time limits, all longer, ten times)
const wait = globalThis.setTimeout; globalThis.setTimeout = (f, ms = 0, ...a) => wait(f, ms < 2_500 ? ms / 100 : ms / 10, ...a);

const read = (to, data) => instead(to.toLowerCase(), data.toLowerCase()) ?? READS[`${to}.${data}`.toLowerCase()];
const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input)), q = init?.body ? JSON.parse(String(init.body)) : null;
  if (!q?.method) return url.host === "api.coinbase.com" ? json({ data: { amount: "1500", currency: "USD" } }) : json({}, 404);
  const call = q.method === "eth_call" ? q.params[0] : null;
  const inner = !call ? [] : call.data.startsWith("0x82ad56cb") ? decodeFunctionData({ abi: multicall3Abi, data: call.data }).args[0].map((c) => ({ to: c.target, data: c.callData })) : [call];
  const f = fault(url.host, inner);
  if (f === "429") return json({ error: "too many requests" }, 429);
  if (f === "cut") throw new TypeError("fetch failed");
  if (f) return json({ jsonrpc: "2.0", id: q.id, error: { code: Number(f), message: "internal error" } });
  hosts.add(url.host);
  const ok = (result) => json({ jsonrpc: "2.0", id: q.id, result });
  if (q.method === "eth_chainId") return ok("0xdef1");
  if (q.method === "eth_blockNumber") return ok("0x3f00000");
  if (q.method === "eth_getLogs") return ok([]);
  if (!call) return json({ jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "no such method" } });
  if (inner[0] === call) { const r = read(call.to, call.data); return r ? ok(r) : json({ jsonrpc: "2.0", id: q.id, error: { code: 3, message: "execution reverted", data: "0x" } }); }
  return ok(encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: inner.map((c) => { const r = read(c.to, c.data); return { success: !!r, returnData: r ?? "0x" }; }) }));
};

const { feedStatus, getTokenLookup, launchedTokens, listTokens } = await import("../lib/server/read.ts");
const tokensRoute = await import("../app/api/tokens/route.ts");
const tokenRoute = await import(new URL("../app/api/token/[address]/route.ts", import.meta.url).href);
const INK = "ink-mainnet";
const askList = () => tokensRoute.GET(new Request(`https://inklauncher.fun/launchpad/api/tokens?chain=${INK}&listed=1`, { headers: { "x-forwarded-for": "203.0.113.7" } }));
const askToken = (a) => tokenRoute.GET(new Request(`https://inklauncher.fun/launchpad/api/token/${a}?chain=${INK}`, { headers: { "x-forwarded-for": "203.0.113.7" } }), { params: Promise.resolve({ address: a }) });
const names = (l) => l.map((t) => t.address.toLowerCase());
const GET_LAUNCH = "0xb3964f23";

test("\"not launched here\" is asked again after two seconds: a launch a moment old is found", async () => {
  const zero = `0x${"0".repeat(READS[Object.keys(READS).find((k) => k.includes(`${GET_LAUNCH}${bare(POOL_TOKEN).padStart(64, "0")}`))].length - 2)}`;
  instead = (to, data) => (data === `${GET_LAUNCH}${bare(POOL_TOKEN).padStart(64, "0")}` ? zero : undefined);
  assert.equal((await getTokenLookup(INK, POOL_TOKEN)).state, "absent", "the node is a block behind the launch");
  instead = () => undefined;
  ahead += 2_100;
  const found = await getTokenLookup(INK, POOL_TOKEN);
  assert.equal(found.state, "ok");
  assert.equal(found.token.address.toLowerCase(), POOL_TOKEN.toLowerCase());
});

test("one launch did not read: the rest is served for seconds and marked as a part, then the list is whole again", async () => {
  fault = (_, calls) => (calls.some((c) => c.to.toLowerCase() === LAST.toLowerCase() || c.data.toLowerCase().includes(bare(LAST))) ? "cut" : undefined);
  const part = await askList();
  assert.equal(part.status, 200);
  const some = names((await part.json()).tokens);
  assert.ok(some.length >= 1 && some.length < 4 && !some.includes(LAST.toLowerCase()), some.join(" "));
  assert.ok(part.headers.has("x-part-read"));
  assert.match(part.headers.get("cache-control"), /s-maxage=2\b/);
  assert.deepEqual([feedStatus(INK).known, feedStatus(INK).served], [4, some.length]);
  fault = () => undefined;
  ahead += 3_100;
  await listTokens(INK); // (served as it was, and read again behind it)
  await new Promise((r) => wait(r, 200));
  const whole = await askList();
  assert.deepEqual(names((await whole.json()).tokens), ALL, "newest first");
  assert.ok(!whole.headers.has("x-part-read"));
  assert.match(whole.headers.get("cache-control"), /s-maxage=15\b/);
});

test("the first node is down: the spare ones answer, and the list stays whole", async () => {
  ahead += 86_400_000; hosts.clear();
  fault = (host) => (host === "rpc-gel.inkonchain.com" ? "429" : undefined);
  assert.deepEqual(names(await listTokens(INK)), ALL);
  assert.ok(hosts.size >= 1 && !hosts.has("rpc-gel.inkonchain.com"), [...hosts].join(" "));
  fault = () => undefined;
});

test("every node goes down while a list is known: it stays, on the board and in the portfolio", async () => {
  await launchedTokens(INK);
  ahead += 86_400_000;
  fault = () => "429";
  assert.deepEqual(names(await listTokens(INK)), ALL);
  assert.equal((await launchedTokens(INK)).length, 4);
  assert.equal((await getTokenLookup(INK, WETH)).state, "unread");
  fault = () => undefined;
  assert.equal((await getTokenLookup(INK, WETH)).state, "absent", "a contract that is no launch: the chain's own answer");
  assert.equal((await askToken(WETH)).status, 404);
});
