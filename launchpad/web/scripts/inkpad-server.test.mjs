// INK's server when something it asks is away: a node, a price source, the bridge's route finder. One rule everywhere: what
// was not read is "unknown", kept for a moment at the most and never shown as nothing, as zero or as "not found".
// (The token list and pages over a played-back chain: scripts/inkpad-reads.test.mjs.)
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { register } from "node:module";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
for (const k of Object.keys(process.env)) if (/^(KV_|UPSTASH_|NEXT_PUBLIC_|FLY_|LIFI_)/.test(k)) delete process.env[k];
Object.assign(process.env, { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_BASE_PATH: "/launchpad", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun", VERCEL: "1" });

const now = Date.now; let ahead = 0; Date.now = () => now() + ahead;
// (the pauses between tries are real ones: a hundred times shorter here; the time limits, all longer, ten times)
const wait = globalThis.setTimeout; globalThis.setTimeout = (f, ms = 0, ...a) => wait(f, ms < 2_500 ? ms / 100 : ms / 10, ...a);
/** host -> what it answers: a function of (url, JSON-RPC question), or nothing (the host is away). */
let world = {}, asked = [];
const json = (x, status = 200, headers = {}) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", ...headers } });
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input)), q = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : null;
  asked.push(url.host);
  const a = world[url.host] ?? world["*"];
  if (!a) throw new TypeError("fetch failed");
  return a(url, q);
};
const times = (host) => asked.filter((h) => h === host).length;
beforeEach(() => { asked = []; });

const { createPublicClient, custom, http, parseAbi } = await import("viem");
const { chainSaidNo } = await import("../lib/server/chainAnswer.ts");

test("cold and no node answers: the list and a token's page say so, never \"no tokens\" or \"not found\"", async () => {
  world = { "*": () => json({ error: "too many requests" }, 429) };
  const { getTokenLookup, listTokens } = await import("../lib/server/read.ts");
  const T = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", ask = (p) => new Request(`https://inklauncher.fun/launchpad/api/${p}`, { headers: { "x-forwarded-for": "203.0.113.7" } });
  await assert.rejects(listTokens("ink-mainnet"));
  assert.equal((await getTokenLookup("ink-mainnet", T)).state, "unread");
  const l = await (await import("../app/api/tokens/route.ts")).GET(ask("tokens?chain=ink-mainnet&listed=1"));
  assert.equal(l.status, 503);
  const route = await import(new URL("../app/api/token/[address]/route.ts", import.meta.url).href);
  const t = await route.GET(ask(`token/${T}?chain=ink-mainnet`), { params: Promise.resolve({ address: T }) });
  assert.equal(t.status, 503);
  assert.doesNotMatch(JSON.stringify(await t.json()), /not found/i);
  // a node's own failure, which the library files under "reverted", is no answer either
  world = { "*": (_, q) => json({ jsonrpc: "2.0", id: q?.id, error: { code: -32603, message: "internal error" } }) };
  assert.equal((await getTokenLookup("ink-mainnet", T)).state, "unread");
});

test("only the chain's own no is a no", async () => {
  const read = (answer) => createPublicClient({ transport: custom({ request: answer }, { retryCount: 0 }) })
    .readContract({ address: `0x${"11".repeat(20)}`, abi: parseAbi(["function router() view returns (address)"]), functionName: "router" }).then(() => null, (e) => e);
  const fail = (o) => async () => { throw Object.assign(new Error(o.message), o); };
  assert.equal(chainSaidNo(await read(fail({ code: 3, message: "execution reverted", data: "0x" }))), true);
  assert.equal(chainSaidNo(await read(async () => "0x")), true, "nothing at that address");
  assert.equal(chainSaidNo(await read(fail({ code: -32603, message: "execution reverted: NotFound()" }))), true, "some nodes say it with their own number");
  for (const o of [{ code: -32603, message: "internal error" }, { code: -32005, message: "rate limit exceeded" }, { code: 429, message: "Too Many Requests" }, { message: "The request took too long to respond." }]) assert.equal(chainSaidNo(await read(fail(o))), false, o.message);
  for (const e of [null, undefined, "x", new Error("execution reverted")]) assert.equal(chainSaidNo(e), false);
});

test("a node's own failure is a plain \"not just now\": not its status, its address or the question it was asked", async () => {
  const { apiFail } = await import("../lib/server/apiError.ts");
  const ask = (request) => createPublicClient({ transport: http("https://node.test/key-in-the-path", { retryCount: 0, fetchFn: request }) }).getBlockNumber().then(() => null, (e) => e);
  for (const status of [429, 403, 500]) {
    const e = await ask(async () => json({ error: "no" }, status)), r = apiFail("read", e);
    assert.equal(r.status, 503, `${status}`);
    assert.doesNotMatch(JSON.stringify(await r.json()), /node\.test|key-in-the-path|eth_/);
  }
  assert.equal(apiFail("read", await ask(async () => { throw new TypeError("fetch failed"); })).status, 503);
  // what the site itself decides stays as it is
  assert.equal(apiFail("x", Object.assign(new Error("payload too large"), { status: 413 })).status, 413);
  assert.equal(apiFail("x", new Error("a mistake of ours")).status, 500);
});

test("the pad's venue: a node's silence is not \"this pad has none\", and a known one outlives it", async () => {
  const { v4VenueOf } = await import("../lib/server/padV4Venue.ts");
  const a = (n) => `0x${String(n).padStart(40, "0")}`, ok = { router: a(2), hook: a(3), poolManager: a(4) };
  const { ContractFunctionZeroDataError, ContractFunctionExecutionError } = await import("viem");
  const no = () => new ContractFunctionExecutionError(new ContractFunctionZeroDataError({ functionName: "hook" }), { abi: [], functionName: "hook" });
  let say; let n = 0;
  const pad = (id) => ({ cfg: { chainId: id }, addr: { launchpad: a(1), legacyLaunchpads: [] }, publicClient: { readContract: async ({ functionName }) => { n++; return say(functionName); } } });
  const away = () => { throw new Error("fetch failed"); };
  const p = pad(900001);
  say = away; await assert.rejects(v4VenueOf(p));
  say = (f) => ok[f]; assert.equal((await v4VenueOf(p)).hook, ok.hook, "asked again at once, not in ten minutes");
  ahead += 601_000; say = away;
  assert.equal((await v4VenueOf(p)).hook, ok.hook);
  const v3 = pad(900002);
  say = (f) => { if (f === "router") return a(2); throw no(); };
  assert.equal(await v4VenueOf(v3), null);
  n = 0; say = away;
  assert.equal(await v4VenueOf(v3), null, "the chain's own no is remembered");
  assert.equal(n, 0);
});

test("an answer with a hole in it is kept for two seconds and never takes a whole one's place", async () => {
  const { swr } = await import("../lib/server/swr.ts");
  const hole = (v) => v.hole === true;
  let next = { n: 1, hole: true }, reads = 0;
  const ask = () => swr("test:hole", 10_000, 60_000, async () => { reads++; return next; }, hole);
  assert.equal((await ask()).n, 1);
  assert.equal((await ask()).n, 1); assert.equal(reads, 1, "one read for a crowd");
  ahead += 2_001; next = { n: 2 };
  assert.equal((await ask()).n, 2, "whole again by the next poll");
  ahead += 10_001; next = { n: 3, hole: true };
  assert.equal((await ask()).n, 2);
  await new Promise((r) => wait(r, 10));
  assert.equal((await ask()).n, 2, "the whole one stays");
  const { swrCache } = await import("../lib/server/cache.ts");
  let v = { n: 1, hole: true };
  const c = swrCache(async () => v, { fresh: 10_000, stale: 60_000, weak: hole });
  assert.equal((await c("k")).n, 1);
  ahead += 2_001; v = { n: 2 };
  assert.equal((await c("k")).n, 2);
});

test("a list with a part missing is passed on and not kept", async () => {
  const { cachedGET, PART_HEADER } = await import("../lib/server/routeCache.ts");
  let n = 0, part = true;
  const get = () => cachedGET(new Request("https://inklauncher.fun/launchpad/api/x-part"), 10_000, 60_000, async () => json({ n: ++n }, 200, part ? { [PART_HEADER]: "1" } : {})).then((r) => r.json());
  assert.deepEqual([await get(), await get()], [{ n: 1 }, { n: 2 }]);
  part = false;
  assert.deepEqual([await get(), await get()], [{ n: 3 }, { n: 3 }]);
});

test("a visitor's budget hangs on the address the host saw, not on what the visitor writes", async () => {
  const { callerIp } = await import("../lib/server/apiError.ts");
  const at = (headers) => callerIp(new Request("https://inklauncher.fun/x", { headers }));
  const me = at({ "x-forwarded-for": "203.0.113.7" });
  assert.notEqual(me, at({ "x-forwarded-for": "203.0.113.8" }), "two visitors, two budgets");
  for (const made of ["1.2.3.4", "5.6.7.8"]) assert.equal(at({ "x-forwarded-for": "203.0.113.7", "cf-connecting-ip": made, "x-real-ip": made, "fly-client-ip": made }), me);
});

test("dollar prices: the exchange first, the second source when it is away, and a price nobody gave is not a live one", async () => {
  const { quoteUsdInfo } = await import("../lib/server/prices.ts");
  world = { "api.coinbase.com": (u) => json({ data: { amount: u.pathname.includes("BTC-") ? "90000.5" : "3001.25", base: u.pathname.split("/")[3].split("-")[0], currency: "USD" } }) };
  assert.deepEqual(await quoteUsdInfo("WETH"), { usd: 3001.25, live: true });
  assert.deepEqual(await quoteUsdInfo("kBTC"), { usd: 90000.5, live: true });
  assert.equal(times("api.coingecko.com"), 0);
  world = { "api.coinbase.com": () => json({ data: { amount: "7", base: "OTHER", currency: "USD" } }), "api.coingecko.com": () => json({ solana: { usd: 150 } }) };
  assert.deepEqual(await quoteUsdInfo("SOL"), { usd: 150, live: true }, "an answer about another coin is no answer");
  world = {};
  assert.equal((await quoteUsdInfo("AVAX")).live, false);
  for (const s of ["USDC", "USDT0", "USDG"]) assert.deepEqual(await quoteUsdInfo(s), { usd: 1, live: true }, s);
});

test("what a wallet holds: chains that did not answer are counted, and no price means no total", async () => {
  const { accountValues } = await import("../lib/server/accountValue.ts");
  const W = "0x00000000000000000000000000000000000000Aa";
  // Ink answers with 2 ETH, one other host with nothing held, everything else is away
  const bal = (hex) => (_, q) => json({ jsonrpc: "2.0", id: q.id, result: hex });
  world = { "rpc-gel.inkonchain.com": bal("0x1bc16d674ec80000") };
  const { evm } = await accountValues({ evm: W });
  assert.equal(evm.read, 1);
  assert.ok(evm.of > 5, `${evm.of} chains asked`);
  assert.equal(evm.usd, 2 * 3001.25, "what is held, at the price read a moment ago");
  ahead += 3_600_000; // that price is an hour old now and no source answers
  const later = (await accountValues({ evm: "0x00000000000000000000000000000000000000bB" })).evm;
  assert.equal(later.usd, null);
  assert.match(later.unread, /price/);
});

test("the bridge's route finder says \"too many\": nobody asks it again before its own time is up", async () => {
  const { GET } = await import("../app/api/bridge/route.ts");
  const ask = (n) => GET(new Request(`https://inklauncher.fun/launchpad/api/bridge?action=quote&fromChain=8453&toChain=57073&fromToken=0x0000000000000000000000000000000000000000&toToken=0x0000000000000000000000000000000000000000&fromAmount=${n}000000000000000&fromAddress=0x00000000000000000000000000000000000000Aa`, { headers: { "x-forwarded-for": "203.0.113.9" } }));
  world = { "li.quest": () => json({ message: "Rate limit exceeded", code: 1005 }, 429, { "ratelimit-reset": "40" }) };
  const first = await ask(1), said = await first.json(), before = times("li.quest");
  assert.equal(first.status, 503, JSON.stringify(said));
  assert.match(JSON.stringify(said), /Too many route searches right now\. Try again in a minute\./);
  assert.ok(before >= 1);
  const second = await ask(2);
  assert.equal(second.status, 503);
  assert.equal(times("li.quest"), before, "not asked again");
  ahead += 41_000;
  await ask(3);
  assert.ok(times("li.quest") > before, "its time is up: asked again");
});

test("INK's own figures: unknown stays unknown", async () => {
  const { inkBoardStat } = await import("../lib/inkpad/boardStats.ts");
  const m = { volume24hUsd: 120, holders: 7, priceChange24hPct: 3, tradesUnread: false, holdersUnread: false };
  assert.equal(inkBoardStat(m, 1).volume24hUsd, 120);
  assert.deepEqual(inkBoardStat({ ...m, volume24hUsd: 0, usdUnread: true }, 1), { volume24hUsd: null, holders: 7, createdAt: 1, changePct: 3 });
  // (the pads, the pool and the platform's wallets are no holders; whoever launched the token is one, also with a wallet of the platform's)
  const { inkNoHolder } = await import("../lib/inkpad/boardStats.ts"), at = (c) => `0x${c.repeat(40)}`, t = { address: at("A"), pool: at("B"), vault: at("0"), quote: at("4"), creator: at("C") };
  const left = (creator) => ["a", "b", "4", "c", "d", "e"].filter((x) => inkNoHolder(new Set([at("c"), at("d")]), { ...t, creator })(at(x))).join("");
  assert.equal(left(at("C")), "ab4d"); assert.equal(left(at("E")), "ab4cd");
  const { inkPortfolioRows } = await import("../lib/inkpad/portfolio.ts");
  const w = { ethBalance: 1, wethBalance: 0, holdings: [] }, px = { usd: {}, ethUsd: 3000 };
  assert.equal(inkPortfolioRows(w, px).ethUsd, 3000);
  assert.equal(inkPortfolioRows({ ...w, unread: ["base"] }, px).ethUsd, null, "a sum with a hole in it is no total");
  const { inkCoinToUsdText, inkUsdToCoinText } = await import("../lib/inkpad/coins.ts");
  assert.equal(inkCoinToUsdText("2", 2500), "5000");
  assert.equal(inkCoinToUsdText("0.01", 2500), "25");
  for (const [t, p] of [["", 2500], ["abc", 2500], ["2", 0], ["2", NaN], ["1e3", 2500]]) assert.equal(inkCoinToUsdText(t, p), "", `${t} at ${p}`);
  assert.equal(inkUsdToCoinText("5000", 2500, 18), "2");
});

test("the text for AI readers names INK Launcher, its own pages, and no figure that an owner can change", async () => {
  const { inkLlmsText } = await import("../lib/inkpad/llms.ts");
  const { existsSync } = await import("node:fs");
  const t = inkLlmsText();
  assert.match(t, /^# INK Launcher\n/);
  for (const [, href] of t.matchAll(/\]\(([^)]+)\)/g)) {
    const u = new URL(href);
    assert.equal(u.host, "inklauncher.fun");
    assert.ok(existsSync(new URL(`../app/(inkpad)${u.pathname.replace("/launchpad", "")}/page.tsx`, import.meta.url)), href);
  }
  assert.doesNotMatch(t, /unipad|starkpad|fee is [1-9]|0\.3%|\b1%/i);
});
