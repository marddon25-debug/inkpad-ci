// The figures INK's pages show, and how soon they show them: what a trade is listed with, how old an answer may be, what the
// server says when a node is away, and what one stranger can make it ask of others.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
globalThis.AsyncLocalStorage = AsyncLocalStorage; // (as Next puts it there for its own modules)
for (const k of Object.keys(process.env)) if (/^(KV_|UPSTASH_|NEXT_PUBLIC_|FLY_|LIFI_|RELAY_)/.test(k)) delete process.env[k];
Object.assign(process.env, { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_BASE_PATH: "/launchpad", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun", NEXT_PUBLIC_SITE_URL: "https://inklauncher.fun/launchpad", VERCEL: "1" });

const { digest, PAD_TOPIC } = await import("../lib/inkpad/padBook.ts");
const { makePadHistory } = await import("../lib/inkpad/padHistory.ts");
const addr = (n) => "0x" + BigInt(n).toString(16).padStart(40, "0");
const topic = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const words = (...v) => "0x" + v.map((x) => (BigInt(x) & ((1n << 256n) - 1n)).toString(16).padStart(64, "0")).join("");

// ── what a trade is listed with (SERVER-1) ──
const FEE_TAKEN = "0x87b9d2304523b83c6e2f8a9199fd6b279818f425a761bd63fe5148f1650a8673"; // FeeTaken(bytes32,address,address,uint256,uint256)
const PM = "0x360e68faccca8ca495c1b759fd9eee466db9fb32", HOOK = "0xd167236f7853dab7b3ddda66e6ac5ebe98252044", WETH = addr(0x4200000000000000000000000000000000000006n);
const TOKEN = "0x99c7a1c652ee73379b0292318603de5636187743", POOL = "0x6515dfde5c143d419120733596e8789c01813591b6d1bb2841b8f423d86a15d5", BUYER = "0xdd88b3e5c8000c19514b8c30a8adf83223d784ab", ROUTER = "0xb38a3523b484cc18714832046cd9ef4fefcd4efc";
const PLACES = { pads: new Set([addr(0xf001)]), venues: new Set([addr(0xf002)]), pm: PM, hooks: new Set([HOOK]), baseDecimals: 18, ours: new Set([addr(0xf001), addr(0xf002), HOOK]) };
const POOLS = new Map([[POOL, { token: TOKEN, isT0: false, decimals: 18 }]]);
const log = (block, tx, i, address, topics, data) => ({ address, topics, data, blockNumber: "0x" + block.toString(16), blockTimestamp: "0x" + (1797000000 + block).toString(16), transactionHash: topic(addr(tx)), logIndex: "0x" + i.toString(16) });
const swap = (block, tx, i, coins, tokens, price = 2n ** 96n) => log(block, tx, i, PM, [PAD_TOPIC.swap, POOL, topic(ROUTER)], words(coins, tokens, price, 1, 0, 0));
const fee = (block, tx, i, coin, a, b) => log(block, tx, i, HOOK, [FEE_TAKEN, POOL, topic(TOKEN)], words(BigInt(coin), a, b));
const send = (block, tx, i, from, to, v) => log(block, tx, i, TOKEN, [PAD_TOPIC.transfer, topic(from), topic(to)], words(v));

test("a trade is listed with what the wallet got and paid: the live pool's own buy and sale, to the last digit", () => {
  // 0x2d8ca6d2…: 0.145 ETH in, 43,546,509 tokens out of the pool, 41,804,648 of them to the buyer. 0xdc52a128…: the same tokens back
  const got = 0x22947a8fb1ecf361f4a085n;
  const buyData = "0xfffffffffffffffffffffffffffffffffffffffffffffffffdfcdb44ab918000000000000000000000000000000000000000000000240555005956d2db5ed1df0000000000000000000000000000000000004233142fd3e7697093bc8407a729000000000000000000000000000000000000000000000be9e536d30add33a0b7000000000000000000000000000000000000000000000000000000000002f8ce0000000000000000000000000000000000000000000000000000000000000000";
  const saleData = "0x00000000000000000000000000000000000000000000000002d0a430e7512c36ffffffffffffffffffffffffffffffffffffffffffdd6b85704e130c9e0b5f7b000000000000000000000000000000000000398c4fd07358bf937e1e20d4401c000000000000000000000000000000000000000000000be9e536d30add33a0b7000000000000000000000000000000000000000000000000000000000002eddd0000000000000000000000000000000000000000000000000000000000000000";
  const { book, unnamed } = digest([
    log(64181005, 1, 1, PM, [PAD_TOPIC.swap, POOL, topic(ROUTER)], buyData), fee(64181005, 1, 6, TOKEN, 0x5c369c29da77de5a8c56n, 0x114a3d47d8f679b0fa504n), send(64181005, 1, 8, PM, BUYER, got),
    log(64182510, 2, 0, PM, [PAD_TOPIC.swap, POOL, topic(ROUTER)], saleData), fee(64182510, 2, 3, WETH, 0x734d7876ee448n, 0x159e86964cacd8n), send(64182510, 2, 4, BUYER, PM, got),
  ], POOLS, PLACES);
  assert.equal(unnamed.length, 0);
  const [buy, sale] = book.tokens.get(TOKEN).trades;
  assert.deepEqual([buy.side, buy.trader, buy.tokenAmount, buy.baseAmount], ["buy", BUYER, Number(got) / 1e18, 0.145]);
  assert.deepEqual([sale.side, sale.trader, sale.tokenAmount, sale.baseAmount], ["sell", BUYER, Number(got) / 1e18, Number(0x2b3d0d2c9959b16n) / 1e18], "what the pool paid out, after fee and tax");
  // the price is the pool's own, not the average the wallet got
  assert.ok(Math.abs(buy.priceBase - 3.6e-9) < 2e-10, String(buy.priceBase));
});

test("a wallet that names what it wants to get pays the fee on top; two trades in one transaction each keep their own", () => {
  const E = 10n ** 18n, A = addr(0xa1), B = addr(0xb1), H = PLACES;
  const { book } = digest([
    swap(1, 1, 1, -2n * E, 100n * E), fee(1, 1, 2, WETH, E / 100n, E / 50n), send(1, 1, 3, PM, A, 100n * E), // wants exactly 100 tokens: 2.03 ETH leave the wallet
    swap(2, 2, 1, 3n * E, -100n * E), fee(2, 2, 2, TOKEN, E, 3n * E), send(2, 2, 3, A, PM, 104n * E), // wants exactly 3 ETH: 104 tokens leave it
    swap(3, 3, 1, -E, 50n * E), fee(3, 3, 2, TOKEN, E, E), send(3, 3, 3, PM, A, 48n * E), swap(3, 3, 4, -E, 40n * E), fee(3, 3, 5, TOKEN, E, 0n), send(3, 3, 6, PM, B, 39n * E),
    swap(4, 4, 1, -E, 50n * E), send(4, 4, 2, PM, A, 50n * E), // nothing kept
    swap(5, 5, 1, -E, 50n * E), { ...fee(5, 5, 2, TOKEN, E, E), address: addr(0xbad) }, send(5, 5, 3, PM, A, 50n * E), // somebody else's word is not the hook's
  ], POOLS, H);
  assert.deepEqual(book.tokens.get(TOKEN).trades.map((t) => [t.side, t.trader, t.tokenAmount, +t.baseAmount.toFixed(9)]),
    [["buy", A, 100, 2.03], ["sell", A, 104, 3], ["buy", A, 48, 1], ["buy", B, 39, 1], ["buy", A, 50, 1], ["buy", A, 50, 1]]);
});

// Three buys of a curve's first tokens, played through on the pad's own code by Ink's node (eth_simulateV1, 2026-12-23): 0.1 ETH
// into a launch with a 2% creator tax and 50% against snipers, 30 ETH with 1% and 25% (more than the curve takes, the rest
// came back), 0.05 ETH with 2% and nothing against snipers. What the pad sent the creator and the wallet, and its CurveTrade.
const CURVE_BUYS = [
  [0x6a470de94b576922f730n, 0x145799a9a76bbb1fb15050n, [0xba72482dd00000n, 0x14c1e0b790b71288d44780n, 0x1c785230d7d18000n, 0x3266c5be83fc92a5f2bb880n]],
  [0x69e10de76676d08000000n, 0x28f208607c9ff2a18000000n, [0x707f74ee8794c9f9n, 0x295be96e640669720000000n, 0x8ac7230489e80000n, 0xa56fa5b99019a5c8000000n]],
  [0x6649e715e37538992349n, 0x1394253b30896fd54fc10dn, [0xb1a2bc2ec50000n, 0x13fa6f22466ce50de8e456n, 0x1c7149642b29c000n, 0x32733cd7d8a1357da171baan]],
];
const CREATOR = addr(0xd3f01), curveBuy = (pad, token, [tax, got, said]) => [[token, [PAD_TOPIC.transfer, topic(pad), topic(CREATOR)], words(tax)], [token, [PAD_TOPIC.transfer, topic(pad), topic(BUYER)], words(got)],
  [pad, [PAD_TOPIC.curveTrade, topic(token), topic(BUYER)], words(1, ...said, said[1], 1797985089)]];

test("a buy on the curve is listed with what the wallet got and gave, whatever the creator's tax and an anti-snipe tax took of it", () => {
  const [PAD] = PLACES.pads, listed = (rates) => digest(CURVE_BUYS.flatMap((x, n) => curveBuy(PAD, TOKEN, x).map((l, i) => log(n + 1, n + 1, i, ...l))), new Map(), { ...PLACES, rates }).book.tokens.get(TOKEN).trades;
  assert.deepEqual(listed(new Map([[PAD, 100]])).map((t) => [t.trader, t.baseAmount, t.tokenAmount]), [[BUYER, 0.1, 24592196.853003684], [BUYER, 10.63264221158958, 792000000], [BUYER, 0.05, 23669187.606733352]]);
  // a token that carries another rate than the pad's: the pad's own figure stands, never a larger one
  for (const rates of [undefined, new Map([[PAD, 50]]), new Map([[PAD, 200]])]) assert.deepEqual(listed(rates).map((t) => t.baseAmount), [0.05248, 8.106326422115895, 0.05]);
});

test("the fee is read with the swaps, in the same question", async () => {
  const E = 10n ** 18n, all = [log(5, 9, 0, addr(0xf001), [PAD_TOPIC.launched, topic(TOKEN), topic(BUYER)], "0x"), log(5, 9, 1, TOKEN, [PAD_TOPIC.transfer, topic(addr(0)), topic(PM)], words(10n ** 27n)), log(5, 9, 2, addr(0xf002), [PAD_TOPIC.opened, topic(TOKEN), POOL], words(1, 1)),
    swap(20, 1, 1, -E, 50n * E), fee(20, 1, 2, TOKEN, E, E), send(20, 1, 3, PM, BUYER, 48n * E)], asked = [];
  const src = { floor: 1, step: 90, head: async () => 40, places: async () => PLACES, pairs: async (l) => new Map(l.map((x) => [x.id, POOLS.get(x.id)])), times: async () => new Map(), signers: async () => new Map(),
    logs: async (f, lo, hi) => { asked.push(f); return all.filter((l) => Number(l.blockNumber) >= lo && Number(l.blockNumber) <= hi && f.address.includes(l.address) && f.topics.every((t, k) => t.includes(l.topics[k]))); } };
  const t = await makePadHistory(src, null, { sizes: [360, 1440], settle: 90, loose: 30, gapMs: 0 }).read(TOKEN);
  assert.equal(t.trades[0].tokenAmount, 48);
  assert.ok(asked.length <= 4, `${asked.length} questions`);
});

// ── the pad's history while a node is slow, silent or wrong (SERVER-9, 18) ──
const E18 = 10n ** 18n, never = new Promise(() => {}), later = (ms) => new Promise((r) => setTimeout(r, ms));
/** What it came to within `ms`, or "still waiting". */
const within = (p, ms) => Promise.race([Promise.resolve(p).then((v) => v, (e) => `failed: ${e?.message ?? e}`), later(ms).then(() => "still waiting")]);
/** The pad's own launch and a buy every tenth block after it. */
const plainChain = (upTo) => [
  log(5, 1, 0, addr(0xf001), [PAD_TOPIC.launched, topic(TOKEN), topic(BUYER)], "0x"), log(5, 1, 1, TOKEN, [PAD_TOPIC.transfer, topic(addr(0)), topic(PM)], words(10n ** 27n)), log(5, 1, 2, addr(0xf002), [PAD_TOPIC.opened, topic(TOKEN), POOL], words(1, 1)),
  ...Array.from({ length: Math.floor(upTo / 10) - 1 }, (_, k) => [swap(20 + k * 10, 100 + k, 1, -E18, 50n * E18), send(20 + k * 10, 100 + k, 2, PM, BUYER, 50n * E18)]).flat(),
];
const sift = (logs) => (f, lo, hi) => logs.filter((l) => Number(l.blockNumber) >= lo && Number(l.blockNumber) <= hi && f.address.includes(l.address) && f.topics.every((t, k) => t.includes(l.topics[k])));
const source = (logs, head, more = {}) => ({ floor: 1, step: 90, head: async () => head, places: async () => PLACES, pairs: async (l) => new Map(l.map((x) => [x.id, POOLS.get(x.id)])), times: async () => new Map(), signers: async () => new Map(), logs: async (f, lo, hi) => sift(logs)(f, lo, hi), ...more });

test("a node that never answers holds nobody for good: the last history is given, and the next reading is a new one", async () => {
  let t = 1_000_000, silent = false, head = 60;
  const all = plainChain(200), src = source(all, 0, { head: async () => head, logs: async (f, lo, hi) => (silent ? never : sift(all)(f, lo, hi)) });
  const h = makePadHistory(src, null, { sizes: [360, 1440], settle: 90, loose: 30, gapMs: 0, waitMs: 40, firstMs: 80, askMs: 120, restMs: 0, now: () => t });
  assert.equal((await h.read(TOKEN)).trades.length, 5);
  silent = true; t += 5_000; head = 80;
  const two = await Promise.all([within(h.read(TOKEN), 1_000), within(h.read(TOKEN), 1_000)]);
  assert.deepEqual(two.map((x) => x.trades?.length ?? x), [5, 5], "what is held, for everybody who asks");
  await later(150); silent = false; t += 5_000;
  assert.equal((await within(h.read(TOKEN), 1_000)).trades?.length, 7, "the silent question was given up, and the chain read on");
  // nothing held yet: the page is told soon, not after the last of the retries
  const cold = makePadHistory(source(all, 60, { logs: () => never }), null, { sizes: [360, 1440], settle: 90, loose: 30, gapMs: 0, firstMs: 80, askMs: 5_000 });
  assert.match(String(await within(cold.read(TOKEN), 1_000)), /did not answer in time/);
});

test("a finished stretch is kept only when two nodes say the same: one wrong \"no logs\" does not wipe ten hours of trades", async () => {
  const all = plainChain(600), store = new Map(), keeper = { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v) };
  let blind = "swaps"; // the first node is building its index again and says "none" for blocks full of swaps
  const isSwaps = (f) => f.topics[0].includes(PAD_TOPIC.swap), first = (f, lo, hi) => (blind === "swaps" && isSwaps(f) ? [] : sift(all)(f, lo, hi));
  const src = source(all, 600, { logs: async (f, lo, hi) => first(f, lo, hi), each: async (f, lo, hi) => [first(f, lo, hi), sift(all)(f, lo, hi)] });
  const make = () => makePadHistory(src, keeper, { sizes: [360, 1440], settle: 90, loose: 30, gapMs: 0 });
  const past = (t) => t.trades.filter((x) => x.time <= 1797000000 + 360).length;
  assert.equal(past(await make().read(TOKEN)), 35, "the node that knows more is believed");
  assert.equal(store.size, 0, "and what they differ in is not kept");
  blind = "";
  assert.equal(past(await make().read(TOKEN)), 35);
  assert.equal(store.size, 1, "two that agree: kept");
  assert.equal(past(await make().read(TOKEN)), 35, "and so on every new server");
});

// ── INK's server over a played-back chain ──
// What Ink's nodes answered on 2026-12-22 for the pad's first four tokens: contract reads in inkpad-pad-reads.json, logs in
// inkpad-padlogs.json. Time and the chain's head go on together; the faults are put in by the tests.
const { decodeFunctionData, encodeFunctionResult, multicall3Abi } = await import("viem");
const fixture = (f) => JSON.parse(readFileSync(new URL(`./${f}`, import.meta.url), "utf8"));
const LIVE = fixture("inkpad-padlogs.json"), READS = fixture("inkpad-pad-reads.json"), LAG = 1733498411; // Ink's block number and its second are this far apart
const CURVE = "0xd4f06e0bba99c5a8be3fc1019ac416507dd9759e", SECOND = "0x27a9165a216545191ae86caaa7eb2fd9e51a3ca4", OWNER = "0xa6274c9b22c127143b201294eddc51c344444444";
const SHARE = "0x172a6db57dd4b1c42f3644c210a1e41520203588", PLATFORM = "0xbeb88d9c755a5d97a285fae067039c2210000000";
const arg = (a) => a.slice(2).toLowerCase().padStart(64, "0");
READS[`${LIVE.pad}.0x75288d95`] = topic(SHARE); READS[`${SHARE}.0xc8b0968e`] = topic(PLATFORM); // platformSupply(), supplyRecipient()
READS[`${LIVE.pad}.0x9d351877`] = words(100); // tokenFeeBps()
READS[`${LIVE.venue}.0xfd2d39c5${arg(TOKEN)}`] = words(-0xd89b4, 0x2fc4c, 0xbe9e536d30add33a0b7n, 0x6b9d1036, 0); // positionOf(token)
READS[`${LIVE.venue}.0xfd2d39c5${arg(SECOND)}`] = words(-0x2fc4c, 0xd89b4, 0xbe9e536d30add33a0b7n, 0x6b9d1225, 0);
for (const [t, at] of [[TOKEN, 0x6b266936], [CURVE, 0x6b25a90c], ["0x432736fbde322595f8cbafa9ec4947ad96611d1b", 0x6b25c4d3], [SECOND, 0x6b266b25]]) READS[`${t}.0x790ca413`] = words(at); // launchTime()

const real = Date.now, wait = globalThis.setTimeout;
const chain = { head: 64_200_000, logs: LIVE.logs.map(([address, topics, data, block, time, transactionHash, i]) => ({ address, topics, data, blockNumber: "0x" + block.toString(16), blockTimestamp: "0x" + time.toString(16), transactionHash, logIndex: "0x" + i.toString(16) })) };
/** (host, method, params, the contract calls in it) -> an answer of its own: a Response, "cut", "silent", "hang", or nothing. */
let fault = () => undefined;
/** Launches beyond the four: address -> the token whose answers it gives, and what is changed in them. */
let twins = new Map(), more = [], usd = 3000, asked = [];
let ahead = (chain.head + LAG) * 1000 - real();
Date.now = () => real() + ahead;
const pass = (seconds) => { ahead += seconds * 1000; chain.head += seconds; };
const json = (x, status = 200, headers = {}) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", ...headers } });
const read = (to, data) => {
  to = to.toLowerCase(); data = data.toLowerCase();
  if (to === LIVE.pad && data.startsWith("0x634282af") && Number("0x" + data.slice(10)) >= 4) { const t = more[Number("0x" + data.slice(10)) - 4]; return t && topic(t); } // allTokens(i)
  const mine = twins.size ? (/facade[0-9a-f]{34}/.exec(to + data) ?? [])[0] : undefined, twin = mine && twins.get("0x" + mine);
  if (!twin) return READS[`${to}.${data}`] ?? (to === LIVE.pad && data.startsWith("0xb3964f23") ? READS[`${to}.0xb3964f23${arg(WETH)}`] : undefined); // getLaunch(address) of a token it never launched: zeros
  const r = READS[`${to}.${data}`.replaceAll(mine, twin.of.slice(2))];
  return r && twin.change ? twin.change(r, to, data) : r;
};
const world = async (input, init) => {
  const url = new URL(String(input?.url ?? input)), q = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : null, call = q?.method === "eth_call" ? q.params[0] : null;
  const inner = !call ? [] : call.data.startsWith("0x82ad56cb") ? decodeFunctionData({ abi: multicall3Abi, data: call.data }).args[0].map((c) => ({ to: c.target, data: c.callData })) : [call];
  asked.push({ method: q?.method ?? "GET", host: url.host, path: url.pathname });
  const f = fault(url.host, q?.method ?? "GET", q?.params ?? url, inner);
  if (f === "cut") throw new TypeError("fetch failed");
  if (f === "silent") return new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
  if (f === "hang") return new Response(new ReadableStream({}), { headers: { "content-type": "application/json" } }); // its head came, its end never does, and no time limit ends the read
  if (f) return f;
  if (!q?.method) return url.host === "api.coinbase.com" && usd ? json({ data: { amount: String(usd), currency: "USD", base: url.pathname.split("/")[3].split("-")[0] } }) : json({}, 404);
  const ok = (result) => json({ jsonrpc: "2.0", id: q.id, result }), no = (code, message) => json({ jsonrpc: "2.0", id: q.id, error: { code, message, data: "0x" } });
  if (q.method === "eth_chainId") return ok("0xdef1");
  if (q.method === "eth_blockNumber") return ok("0x" + chain.head.toString(16));
  if (q.method === "eth_getLogs") { const p = q.params[0], who = [p.address].flat().map((a) => a.toLowerCase()); return ok(chain.logs.filter((l) => Number(l.blockNumber) >= Number(p.fromBlock) && Number(l.blockNumber) <= Number(p.toBlock) && who.includes(l.address) && (p.topics ?? []).every((t, k) => !t || [t].flat().includes(l.topics[k])))); }
  if (!call) return no(-32601, "no such method");
  if (inner[0] === call) { const r = read(call.to, call.data); return r ? ok(r) : no(3, "execution reverted"); }
  return ok(encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: inner.map((c) => { const r = read(c.to, c.data); return { success: !!r, returnData: r ?? "0x" }; }) }));
};
globalThis.fetch = world;
// (the pauses between tries are real ones: a hundred times shorter here; the time limits, all longer, ten times)
const quick = (on) => { globalThis.setTimeout = on ? (f, ms = 0, ...a) => wait(f, ms < 2_500 ? ms / 100 : ms / 10, ...a) : wait; };
const rest = (ms) => new Promise((r) => wait(r, ms));
const Q = "chain=ink-mainnet";
/** One request to the site, as a visitor of its own sends it. */
async function get(path, { by = "203.0.113.7", most = 60_000, ...init } = {}) {
  const [route] = path.split("?"), address = /0x[0-9a-fA-F]{40}/.exec(route)?.[0], mod = await import(new URL(`../app/api/${address ? route.replace(address, "[address]") : route}/route.ts`, import.meta.url).href);
  const r = await Promise.race([mod[init.method ?? "GET"](new Request(`https://inklauncher.fun/launchpad/api/${path}`, { ...init, headers: { "x-forwarded-for": by, ...init.headers } }), { params: Promise.resolve({ address }) }), rest(most / 10).then(() => null)]);
  if (!r) return { status: "no answer", text: "", body: {}, cdn: "" };
  const text = await r.text(); let body = {}; try { body = JSON.parse(text); } catch { /* a picture */ }
  return { status: r.status, text, body, cdn: r.headers.get("cache-control") ?? "", headers: r.headers };
}
const count = (method, from = 0) => asked.slice(from).filter((x) => x.method === method || x.host === method).length;
let place = 100; // (a log's number is its own within the block)
/** Logs of one transaction in the chain's newest block. */
const mined = (tx, ...logs) => { for (const [address, topics, data] of logs) chain.logs.push({ ...log(chain.head, tx, place++, address, topics, data), blockTimestamp: "0x" + (chain.head + LAG).toString(16) }); };
/** A buy of 0.5 ETH in TOKEN's pool; `n` names it. */
const land = (n, price = 3.4e-9) => {
  const sqrt = BigInt(Math.round(Math.sqrt(1 / price) * 1e6)) * 2n ** 96n / 10n ** 6n, got = 140_000_000n * E18;
  mined(n, [PM, [PAD_TOPIC.swap, POOL, topic(ROUTER)], words(-E18 / 2n, got, sqrt, 1, 0, 0)], [TOKEN, [PAD_TOPIC.transfer, topic(PM), topic(BUYER)], words(got)]);
  return { hash: topic(addr(n)), time: chain.head + LAG };
};

test("the platform's share wallet did not read: the holders are unknown, it is not counted as one", async () => {
  quick(true);
  fault = (_h, method, _p, calls) => (calls.some((c) => c.to.toLowerCase() === SHARE) ? json({ error: "too many requests" }, 429) : undefined);
  const one = (await get(`token/${TOKEN}/market?${Q}`)).body.market;
  assert.ok(one.unread.some((u) => /holder/.test(u)), JSON.stringify(one));
  assert.ok(!one.topHolders.some((h) => h.address.toLowerCase() === PLATFORM));
  fault = () => undefined; pass(6);
  const two = (await get(`token/${TOKEN}/market?${Q}`)).body.market;
  assert.deepEqual([two.unread, two.holders], [[], 2]);
  assert.ok(!two.topHolders.some((h) => h.address.toLowerCase() === PLATFORM));
  quick(false);
});

test("nothing recent is known and the log nodes refuse: the page is told at once, and they are not asked again and again", async () => {
  quick(true); pass(3_700);
  fault = (_h, method) => (method === "eth_getLogs" ? json({ error: "too many requests" }, 429) : undefined);
  let from = asked.length;
  const t = await get(`token/${SECOND}/trades?${Q}&limit=2000`, { most: 25_000 });
  assert.equal(t.status, 503); assert.equal(t.body.unread, true); assert.equal(t.body.trades, undefined, "not an empty list");
  assert.ok(count("eth_getLogs", from) <= 40, `${count("eth_getLogs", from)} questions to nodes that refuse`);
  from = asked.length;
  const [m, b, live] = await Promise.all([get(`token/${SECOND}/market?${Q}`), get("ink-board"), get(`token/${SECOND}/trades?${Q}&since=0&fresh=1`)]);
  assert.ok(count("eth_getLogs", from) <= 40, `${count("eth_getLogs", from)} more for three further answers`);
  assert.ok(m.body.market.unread.some((u) => /trade history/.test(u))); assert.equal(b.body.stats[SECOND]?.volume24hUsd, null); assert.equal(live.body.pending, true);
  fault = () => undefined; quick(false); pass(6);
  assert.equal((await get(`token/${SECOND}/trades?${Q}&limit=2000`)).body.trades?.length, 1);
});

test("a trade that has landed is in the list, the chart, the holders' and the day's figures at the very next look, and stays there", async () => {
  const looks = () => Promise.all([get(`token/${TOKEN}/trades?${Q}&limit=2000`), get(`token/${TOKEN}/market?${Q}`), get("ink-board"), get(`token/${TOKEN}/candles?${Q}&tf=60`)]);
  pass(20);
  const was = await looks();
  pass(3);
  const mine = land(0x7001); pass(3);
  const [trades, market, board, candles] = await looks();
  assert.equal(trades.body.trades.at(-1).txHash, mine.hash);
  assert.equal(market.body.market.buys24h, was[1].body.market.buys24h + 1);
  assert.ok(market.body.market.volume24hBase > was[1].body.market.volume24hBase + 0.49);
  assert.ok(board.body.stats[TOKEN].volume24hUsd > was[2].body.stats[TOKEN].volume24hUsd + 1_400);
  // the page draws what is newer than `asOf` by itself: a trade is in the candles or after it, never in neither
  assert.equal(candles.body.asOf, mine.time + 1);
  assert.ok(candles.body.candles.at(-1).volume >= 0.5 && candles.body.candles.at(-1).time <= mine.time);
  pass(2); land(0x7002);
  const next = (await get(`token/${TOKEN}/candles?${Q}&tf=60`)).body, seen = (await get(`token/${TOKEN}/trades?${Q}&since=${mine.time}&fresh=1`)).body.trades;
  assert.ok(seen.filter((x) => x.time >= next.asOf).length + next.candles.at(-1).volume / 0.5 >= 2, "between two readings of the candles too");
});

test("a buy during an anti-snipe tax is listed and counted with all the ETH it took", async () => {
  const had = [...chain.logs]; pass(4);
  const volume = async () => (await get(`token/${CURVE}/market?${Q}`)).body.market.volume24hBase, before = await volume();
  try {
    mined(0x5a1, ...curveBuy(LIVE.pad, CURVE, CURVE_BUYS[0])); pass(4);
    const [row] = (await get(`token/${CURVE}/trades?${Q}&fresh=1`)).body.trades.filter((t) => t.txHash === topic(addr(0x5a1)));
    assert.deepEqual([row.side, row.trader.toLowerCase(), row.baseAmount, row.tokenAmount], ["buy", BUYER, 0.1, 24592196.853003684]);
    assert.ok(Math.abs((await volume()) - before - 0.1) < 1e-12);
  } finally { chain.logs = had; pass(4); }
});

test("who holds a token, for the Bundler's data: every wallet with what the chain gives it, none of the platform's, and what lands a moment later is added once", async () => {
  const { inkBooks, inkCrowd } = await import("../lib/inkpad/holderBook.ts"), had = [...chain.logs], ask = () => get(`ink-token/${TOKEN}/holders`), trades = async () => (await get(`token/${TOKEN}/trades?${Q}&limit=2000&fresh=1`)).body.trades;
  pass(20);
  try {
    const [one, market, rows] = [await ask(), (await get(`token/${TOKEN}/market?${Q}`)).body.market, await trades()], bal = new Map();
    for (const l of chain.logs) if (l.address.toLowerCase() === TOKEN && l.topics[0] === PAD_TOPIC.transfer) for (const [k, sign] of [[1, -1n], [2, 1n]]) { const a = `0x${l.topics[k].slice(26)}`.toLowerCase(); bal.set(a, (bal.get(a) ?? 0n) + sign * BigInt(l.data)); }
    assert.deepEqual([one.status, one.body.count, one.body.rows.length, one.body.n, one.body.cut], [200, market.holders, market.holders, rows.length, undefined]);
    for (const [a, tokens] of one.body.rows) assert.ok(Math.abs(Number(bal.get(a.toLowerCase())) / 1e18 - tokens) < 1e-6, `${a}: ${tokens}`);
    assert.deepEqual(one.body.rows.map(([, n]) => n), one.body.rows.map(([, n]) => n).sort((a, b) => b - a), "largest first");
    assert.ok(!one.body.rows.some(([a]) => [PLATFORM, PM, LIVE.pad, LIVE.venue].includes(a.toLowerCase())), "neither the pool nor the platform");
    assert.ok(one.body.born > 1_766_000_000 && /^0x[0-9a-f]{40}$/.test(one.body.creator)); assert.match(one.cdn, /s-maxage|max-age/);
    // the page holds this answer while a buy of 140M lands: it adds it to the balance, and to the next answer, which has it, not again
    land(0x7101); pass(4);
    const later = await trades(), held = (d) => inkCrowd(d, later, inkBooks(later, new Set()), 1e-9).find((h) => h.address === BUYER).held, two = await ask();
    assert.deepEqual([later.length, two.body.n], [rows.length + 1, rows.length + 1]);
    assert.ok(Math.abs(held(one.body) - 140_000_000 - (one.body.rows.find(([a]) => a.toLowerCase() === BUYER)?.[1] ?? 0)) < 1); assert.ok(Math.abs(held(one.body) - held(two.body)) < 1, `${held(one.body)} and ${held(two.body)}`);
    const no = await get(`ink-token/${addr(0xbad7)}/holders`); assert.deepEqual([no.status, no.body.rows], [404, null]);
  } finally { chain.logs = had; pass(4); }
});

test("a copy of an answer is gone by the time the page asks again", async () => {
  // how often a page asks (seconds) → the longest a copy between the server and it may live
  for (const [path, every] of [[`token/${TOKEN}/trades?${Q}&limit=2000`, 30], [`token/${TOKEN}?${Q}`, 30], [`token/${TOKEN}/market?${Q}`, 30], [`token/${TOKEN}/candles?${Q}&tf=60`, 15], [`tokens?${Q}&listed=1`, 30], ["ink-board", 30]]) {
    const { status, cdn } = await get(path), [, keep, grace] = /s-maxage=(\d+), stale-while-revalidate=(\d+)/.exec(cdn) ?? [];
    assert.equal(status, 200, path);
    assert.ok(Number(keep) + Number(grace) < every, `${path}: ${cdn}`);
  }
});

test("the look after one's own trade is sent what is new, not the last hour", async () => {
  pass(5); const mine = land(0x7003); pass(30);
  const at = (since) => get(`token/${TOKEN}/trades?${Q}&since=${since}&fresh=1`).then((r) => r.body.trades.map((t) => t.txHash));
  assert.deepEqual(await at(mine.time), [mine.hash]);
  assert.deepEqual(await at(mine.time + 1), []);
});

test("the day's change, buys and sales are the same on the board, on the token's page and in its market answer", async () => {
  const { inkWindows } = await import("../lib/inkpad/board.ts");
  pass(66_000); // a day after the recorded trades: what they left is the price the day began with
  const seen = async (a) => {
    const [trades, market, board] = await Promise.all([get(`token/${a}/trades?${Q}&limit=2000`), get(`token/${a}/market?${Q}`), get("ink-board")]), m = market.body.market, page = inkWindows(trades.body.trades, Math.floor(Date.now() / 1000)).at(-1);
    return [[m.priceChange24hPct, board.body.stats[a].changePct, page.changePct].map((x) => (x === null ? null : Math.round(x * 100) / 100)), [m.buys24h, m.sells24h], [page.buys, page.sells]];
  };
  assert.deepEqual(await seen(TOKEN), [[5.9, 5.9, 5.9], [3, 0], [3, 0]]);
  assert.deepEqual(await seen(SECOND), [[0, 0, 0], [0, 0], [0, 0]], "not traded since: it has not moved");
});

/** A launch in the chain's newest block: `of` is the token whose answers it gives, `change` alters them. */
const launch = (n, of, change) => {
  const token = `0xfacade${n.toString(16).padStart(34, "0")}`;
  twins.set(token, { of, change }); more.push(token);
  mined(0x9000 + n, [LIVE.pad, [PAD_TOPIC.launched, topic(token), topic(OWNER)], "0x"], [token, [PAD_TOPIC.transfer, topic(addr(0)), topic(LIVE.pad)], words(10n ** 27n)]);
  return token;
};

test("a launch stands in the list, on the board, on its own page and in its creator's wallet at the next look", async () => {
  const wallet = () => get(`wallet?${Q}&address=${OWNER}`).then((r) => r.body.holdings.map((h) => h.address.toLowerCase()));
  pass(20); await Promise.all([get(`tokens?${Q}&listed=1`), get("ink-board"), wallet()]);
  pass(4); const token = launch(1, CURVE);
  assert.equal((await get(`token/${token}?${Q}`)).status, 200, "its own page, in the very second");
  pass(4);
  const [list, board, mine] = await Promise.all([get(`tokens?${Q}&listed=1`), get("ink-board"), wallet()]);
  assert.equal(list.body.tokens[0].address.toLowerCase(), token);
  assert.deepEqual([board.body.stats[token]?.holders, board.body.stats[token]?.volume24hUsd], [0, 0]);
  assert.ok(mine.includes(token), mine.join(" "));
});

test("an address nobody launched costs the chain one question, and the page is told that it is not the pad's", async () => {
  pass(30); await get(`token/${TOKEN}/trades?${Q}`); // (somebody is on the site)
  const kinds = [(a) => `token/${a}?${Q}`, (a) => `token/${a}/trades?${Q}&limit=2000`, (a) => `token/${a}/market?${Q}`, (a) => `token/${a}/candles?${Q}&tf=60`, (a) => `ink-token/${a}`, (a) => `ink-token/${a}/logo`];
  let n = 0xabc000;
  for (const [i, path] of kinds.entries()) {
    const from = asked.length;
    let last; for (let k = 0; k < 10; k++) last = await get(path(addr(++n)), { by: "198.51.100.4" });
    assert.ok(asked.length - from <= 22, `${path("0x…")}: ${asked.length - from} questions for ten made-up addresses`);
    if (i === 0) assert.deepEqual([last.status, last.body.launchedHere], [404, false]);
    pass(3);
  }
  let seen = 0; for (let k = 0; k < 700 && !seen; k++) if ((await get(`ink-token/${addr(++n)}`, { by: "198.51.100.5" })).status === 429) seen = k;
  assert.ok(seen > 300 && seen <= 600, `the metadata has a limit for one visitor (${seen})`);
});

test("a token's picture and metadata are read out of its launch alone: no search through the chain for a date nobody shows", async () => {
  pass(3_700); // (whatever was known is old)
  for (const [k, path] of [`ink-token/${SECOND}/logo`, `ink-token/${SECOND}`].entries()) {
    const from = asked.length, r = await get(path);
    assert.equal(r.status, 200); if (k) assert.match(r.body.image, /\/api\/ink-token\/0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4\/logo$/);
    assert.deepEqual([...new Set(asked.slice(from).filter((x) => x.host !== "api.coinbase.com").map((x) => x.method))].filter((m) => m !== "eth_call"), [], path);
  }
});

test("the list carries no pictures and no texts: a token's picture is an address", async () => {
  const list = await get(`tokens?${Q}&listed=1`), page = await get(`token/${SECOND}?${Q}`), row = list.body.tokens.find((t) => t.address.toLowerCase() === SECOND);
  assert.match(page.body.token.logo, /^data:image\//); assert.ok(page.body.token.description.length > 20, "its own page has all of it");
  assert.match(row.logo, /\/api\/ink-token\/0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4\/logo$/);
  for (const k of ["description", "pitch", "socials"]) assert.equal(k in row, false, k);
  assert.deepEqual([row.name, row.symbol, row.priceUsd > 0], [page.body.token.name, page.body.token.symbol, true]);
  assert.ok(row.spark.every((p) => String(p) === String(Number(p.toPrecision(5)))));
  assert.ok(list.text.length / list.body.tokens.length < 1_100, `${Math.round(list.text.length / list.body.tokens.length)} bytes a token`);
});

test("the log nodes stay away: the last trades stay on the page and say how old they are, the day's figures turn into \"unknown\"", async () => {
  pass(20); const trades = () => get(`token/${TOKEN}/trades?${Q}&limit=2000`), n = (await trades()).body.trades.length, read = Math.floor(Date.now() / 1000);
  quick(true); fault = (_h, method) => (method === "eth_getLogs" ? "cut" : undefined);
  pass(60); // a minute: nobody notices
  let t = await trades(); assert.equal(t.body.trades.length, n); assert.equal(t.body.stale, undefined);
  assert.deepEqual((await get(`token/${TOKEN}/market?${Q}`)).body.market.unread, []);
  pass(3_600);
  t = await trades();
  assert.equal(t.body.trades.length, n); assert.equal(t.body.stale, true); assert.ok(Math.abs(t.body.asOf - read) <= 5, `${t.body.asOf} ${read}`);
  const [market, board] = await Promise.all([get(`token/${TOKEN}/market?${Q}`), get("ink-board")]);
  assert.ok(market.body.market.unread.some((u) => /trade history/.test(u)));
  assert.deepEqual([board.body.stats[TOKEN].volume24hUsd, board.body.stats[TOKEN].changePct], [null, null]);
  fault = () => undefined; quick(false); pass(6);
  assert.equal((await trades()).body.stale, undefined);
});

test("a price answer that starts and never ends stops nothing: the last known rate stands in, and nobody waits twice", async () => {
  const all = [`token/${TOKEN}?${Q}`, `tokens?${Q}&listed=1`, `token/${TOKEN}/market?${Q}`, "ink-board"];
  pass(20); for (const p of all) await get(p);
  quick(true); pass(700); fault = (_h, method) => (method === "GET" ? "hang" : undefined);
  for (const by of ["203.0.113.21", "203.0.113.22"]) {
    const got = await Promise.all(all.map((p) => get(p, { by, most: 15_000 })));
    assert.deepEqual(got.map((x) => x.status), [200, 200, 200, 200], by);
    assert.ok(got[0].body.token.priceUsd > 0 && got[1].body.tokens.length >= 4);
  }
  fault = () => undefined; quick(false); pass(60);
});

test("a dollar coin is a dollar by its address; what a coin nobody prices is worth is unknown, never $0", async () => {
  const GHO = "0xfc421ad3c883bf9e7c4f42de845c4e4405799e73", KHYPE = "0xad09cd20e513e4d8cb78036f77ab9afde8555929";
  const paidIn = (coin) => (r) => r.replaceAll(arg(WETH), arg(coin));
  const deal = (token, n) => mined(n, [LIVE.pad, [PAD_TOPIC.curveTrade, topic(token), topic(OWNER)], words(1, 25n * E18, 9_000_000n * E18, 30n * E18, 10n ** 27n, 1, chain.head + LAG)], [token, [PAD_TOPIC.transfer, topic(LIVE.pad), topic(OWNER)], words(9_000_000n * E18)]);
  pass(5); const a = launch(2, CURVE, paidIn(GHO)), b = launch(3, CURVE, paidIn(KHYPE)); pass(1); deal(a, 0x7101); deal(b, 0x7102); pass(60);
  await get("ink-board"); pass(5);
  const { stats } = (await get("ink-board")).body;
  assert.equal(stats[a].volume24hUsd, 25);
  assert.equal(stats[b].volume24hUsd, null);
  assert.ok(Math.abs((await get(`token/${a}?${Q}`)).body.token.priceUsd / (await get(`token/${a}?${Q}`)).body.token.priceBase - 1) < 1e-9);
});

test("a pad with 5,200 launches: the newest is in the list, and reading on takes a call for every hundred", async () => {
  while (more.length < 5_196) { const token = `0xfacade${(more.length + 100).toString(16).padStart(34, "0")}`; twins.set(token, { of: more.length % 2 ? CURVE : TOKEN }); more.push(token); }
  pass(120); await get(`tokens?${Q}&listed=1`, { most: 300_000 }); await rest(50);
  pass(120); const newest = launch(9, CURVE); let from = count("eth_call");
  const list = await get(`tokens?${Q}&listed=1`, { most: 300_000 }), calls = count("eth_call") - from;
  assert.equal(list.body.tokens[0].address.toLowerCase(), newest);
  assert.ok(calls <= 60, `${calls} calls to read on`);
});

// ── what the server asks of others for a visitor (SERVER-11, 12, 13, 17) ──
test("one visitor cannot make the server ask Relay for ever, and what was not asked reads \"unknown\"", async () => {
  fault = (host) => (host === "api.relay.link" ? json({ status: "waiting" }) : undefined);
  const from = asked.length, said = {};
  for (let k = 0; k < 12; k++) {
    const requestIds = Array.from({ length: 100 }, (_, i) => topic(addr(0x100000 + k * 100 + i)));
    const r = await get("relay", { method: "POST", by: "198.51.100.11", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "statuses", requestIds }) });
    assert.equal(r.status, 200); assert.equal(r.body.results.length, 100);
    for (const x of r.body.results) said[x.status] = (said[x.status] ?? 0) + 1;
  }
  const out = count("api.relay.link", from);
  assert.ok(out <= 600, `${out} calls out in one minute`);
  assert.deepEqual(Object.keys(said).sort(), ["unknown", "waiting"]); assert.equal(said.waiting, out);
  fault = () => undefined;
});

test("the bridge's token service is over its limit: that is said, not \"no such token\"; an old list is still the list", async () => {
  const USDC = { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", name: "USD Coin", decimals: 6, priceUSD: "1" };
  let mode = "ok"; fault = (host, _m, url) => (host !== "li.quest" ? undefined : mode === "429" ? json({ message: "Rate limit exceeded" }, 429, { "ratelimit-reset": "600" }) : url.pathname === "/v1/tokens" ? json({ tokens: { 8453: [USDC] } }) : url.searchParams.get("token") === USDC.address ? json(USDC) : json({ message: "not found" }, 404));
  const list = () => get("bridge?action=tokens&chain=8453"), one = (a) => get(`bridge?action=token&chain=8453&token=${a}`);
  assert.equal((await one(addr(0xdead1))).status, 404, "there is none");
  assert.equal((await list()).status, 200);
  mode = "429"; pass(3_600);
  const t = await one(USDC.address), l = await list();
  assert.notEqual(t.status, 404); assert.ok(t.status >= 429, `${t.status}`); assert.doesNotMatch(t.text, /not found|no token/i);
  assert.equal(l.status, 200); assert.equal(l.body.tokens[0].symbol, "USDC");
  fault = () => undefined; pass(1_800);
});

test("a picture its host did not give this time is asked for again, and no answer without an end is waited for", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"), pic = (n) => `logo?u=${encodeURIComponent(`https://assets.coingecko.com/coins/images/${n}/small/x.png`)}`;
  let mode = "429"; fault = (host) => (host !== "assets.coingecko.com" ? undefined : mode === "429" ? new Response("slow down", { status: 429 }) : mode === "404" ? new Response("no", { status: 404 }) : mode === "hang" ? "hang" : new Response(png, { headers: { "content-type": "image/png" } }));
  const no = await get(pic(1)); assert.deepEqual([no.status, no.cdn], [404, "no-store"]);
  mode = "ok"; pass(25); assert.equal((await get(pic(1))).status, 200);
  mode = "404"; assert.match((await get(pic(2))).cdn, /max-age=600/, "one that is not there stays known as such");
  quick(true); mode = "hang"; assert.equal((await get(pic(3), { most: 20_000 })).status, 404); quick(false);
  fault = () => undefined;
});

test("the fee records of the other sites are not INK's to answer", async () => {
  const from = asked.length;
  assert.equal((await get(`fee-model?${Q}&ledger=1`)).status, 404); assert.equal(asked.length, from);
  assert.equal((await get(`fee-model?${Q}&app=1`)).status, 200);
});

// ── single files of the site by themselves, with stand-ins for what they import ──
const need = createRequire(import.meta.url), ts = need("typescript");
/** `stubs`: a module's name -> what it gives. What has none and is the site's own is loaded in the same way. `globals`: the
 *  browser's things the file reaches for. */
function part(file, stubs = {}, globals = {}, done = new Map()) {
  if (done.has(file)) return done.get(file).exports;
  const mod = { exports: {} }, here = new URL(`../${file}`, import.meta.url), root = new URL("../", import.meta.url).pathname; done.set(file, mod);
  const get = (id) => {
    if (Object.hasOwn(stubs, id)) return stubs[id];
    if (!/^(@\/|\.)/.test(id)) return need(id);
    const base = (id.startsWith("@/") ? root + id.slice(2) : new URL(id, here).pathname).slice(root.length), found = ["", ".ts", ".tsx", "/index.ts"].map((e) => base + e).find((f) => /\.\w+$/.test(f) && existsSync(root + f));
    return found.endsWith(".json") ? JSON.parse(readFileSync(root + found, "utf8")) : part(found, stubs, globals, done);
  };
  const { outputText } = ts.transpileModule(readFileSync(here, "utf8"), { fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } });
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(get, mod, mod.exports, ...Object.values(globals));
  return mod.exports;
}
/** As much of React as one of the site's parts needs: its hooks, and its effects after each turn. */
function stage() {
  const slots = [], due = []; let k = 0, again = false;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i])), slot = (make) => (slots[k] ??= make(), slots[k++]);
  const react = {
    useState: (v) => { const h = slot(() => { const h = { v: typeof v === "function" ? v() : v }; h.set = (n) => { const to = typeof n === "function" ? n(h.v) : n; if (!Object.is(to, h.v)) { h.v = to; again = true; } }; return h; }); return [h.v, h.set]; },
    useRef: (v) => slot(() => ({ current: v })),
    useMemo: (f, d) => { const h = slot(() => ({})); if (!same(h.d, d)) { h.v = f(); h.d = d; } return h.v; },
    useCallback: (f, d) => react.useMemo(() => f, d),
    useEffect: (f, d) => { const h = slot(() => ({})); if (!same(h.d, d)) { h.d = d; due.push(() => { h.off?.(); h.off = f(); }); } },
    useSyncExternalStore: (_sub, look) => look(), createContext: (v) => ({ v }), useContext: (c) => c.v, createElement: () => null,
  };
  const turn = (Part, props = {}) => { let out; do { k = 0; again = false; out = Part(props); while (due.length) due.shift()(); } while (again); return out; };
  return { react, turn, jsx: { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) } };
}
const turns = async (n = 20) => { for (let k = 0; k < n; k++) await new Promise((r) => setImmediate(r)); };

// ── INK on a server of its own (SERVER-14), its headers (SERVER-20), its share card (SERVER-16) ──
test("INK's own server starts nothing of the other sites, and keeps INK's pages ready", async () => {
  const src = readFileSync(new URL("../instrumentation.ts", import.meta.url), "utf8"), jobs = new Map([...src.matchAll(/const \{ ([^}]+) \} = await import\("([^"]+)"\)/g)].map(([, names, from]) => [from, names.split(",").map((n) => n.trim())]));
  const started = [], stubs = Object.fromEntries([...jobs].filter(([from]) => !/inkpad/.test(from)).map(([from, names]) => [from, Object.fromEntries(names.map((n) => [n, () => (n === "isLeader" ? true : started.push(n))]))]));
  const env = { ...process.env }; Object.assign(process.env, { NEXT_RUNTIME: "nodejs", PORT: "8080" }); for (const k of ["VERCEL", "CACHE_WARMER", "TRADE_INDEXER"]) delete process.env[k];
  const from = asked.length, boot = () => part("instrumentation.ts", { ...stubs, "server-only": {} }).register().then(() => rest(400)); quick(true);
  fault = (host, _m, url) => (host !== "127.0.0.1:8080" ? undefined : url.pathname.endsWith("/api/tokens") ? json({ tokens: [{ address: TOKEN }, { address: SECOND }] }) : json({ ok: true }));
  let still = -1;
  try {
    process.env.TRADE_INDEXER = "off"; await boot(); still = asked.length - from;
    delete process.env.TRADE_INDEXER; await boot();
  } finally { process.env = env; quick(false); fault = () => undefined; }
  assert.equal(still, 0, "told to follow no chain by itself, it asks nothing");
  assert.deepEqual(started.filter((n) => n !== "installServerNet"), []);
  const own = new Set(asked.slice(from).filter((x) => x.host === "127.0.0.1:8080").map((x) => x.path));
  for (const p of ["/api/tokens", "/api/ink-board", "/ink", "/ink/launch", `/ink/token/${TOKEN}`, `/api/token/${TOKEN}/trades`, `/api/token/${SECOND}/market`]) assert.ok(own.has(`/launchpad${p}`), p);
  assert.deepEqual([...own].filter((p) => !/^\/launchpad(\/ink(\/|$)|\/api\/(health|tokens|ink-board|token\/))/.test(p)), []);
});

test("behind INK's own proxy a visitor is the address the proxy saw, whatever he types into a header", async () => {
  const { callerIp } = await import("../lib/server/apiError.ts"), at = (typed) => callerIp(new Request("https://inklauncher.fun/x", { headers: { "x-forwarded-for": "198.51.100.7", "x-real-ip": "198.51.100.7", "cf-connecting-ip": typed } }));
  const env = { ...process.env }; delete process.env.VERCEL; process.env.TRUSTED_PROXY_HEADERS = "1";
  try { assert.deepEqual([at("8.8.8.1"), at("8.8.8.2")], ["198.51.100.7", "198.51.100.7"]); } finally { process.env = env; }
});

test("every page of INK runs this site's scripts alone; the other sites' headers are what they were", async () => {
  const conf = new URL("../next.config.js", import.meta.url).pathname, env = { ...process.env };
  const policy = async (chains, mode, path) => {
    process.env = { ...env, NEXT_PUBLIC_CHAINS: chains, NODE_ENV: mode }; delete need.cache[conf];
    try { return (await need(conf).headers()).filter((r) => r.source === path).flatMap((r) => r.headers).find((h) => h.key === "Content-Security-Policy").value; } finally { process.env = env; }
  };
  const ink = await policy("ink-mainnet", "production", "/:path*"), scripts = ink.split("; ").find((x) => x.startsWith("script-src")) ?? "";
  assert.match(scripts, /^script-src 'self' 'unsafe-inline' /); assert.doesNotMatch(scripts, /https?:|\*|'unsafe-eval'/);
  assert.doesNotMatch(ink, /connect-src|frame-src|child-src|default-src/, "what a wallet talks to is not limited");
  // The Bundler has the keys of many wallets in its page: it may send to this site and to Ink's nodes, and nowhere else
  const strict = await policy("ink-mainnet", "production", "/ink/bundle"), rule = (k) => (strict.split("; ").find((x) => x.startsWith(`${k} `)) ?? "").split(" ").slice(1), { INK_EARLY, INK_SPARE } = await import("../lib/inkpad/nodes.ts"), { CHAINS } = await import("../lib/chains.ts");
  const hosts = (l) => l.filter((x) => /^(https?|wss?):/.test(x)).sort(), nodes = [INK_EARLY, ...INK_SPARE];
  assert.deepEqual(hosts(rule("connect-src")), [...nodes].sort()); for (const u of JSON.stringify(CHAINS.find((c) => c.key === "ink-mainnet")).match(/https:\/\/[\w.-]*(?:rpc|gateway|drpc)[\w.-]*/g) ?? []) assert.ok(nodes.includes(u), `${u} is one of its nodes`);
  assert.deepEqual([hosts(rule("img-src")), hosts(rule("style-src")), hosts(rule("font-src")), hosts(rule("frame-src")), hosts(rule("worker-src"))], [["https://cdn.dexscreener.com"], [], [], [], []]);
  for (const k of ["default-src", "base-uri", "form-action"]) assert.deepEqual(rule(k), ["'self'"], k); for (const k of ["object-src", "frame-ancestors"]) assert.deepEqual(rule(k), ["'none'"], k);
  assert.equal(await policy("ink-mainnet", "production", "/ink/wallets"), strict, "and so has the page that makes new wallets");
  assert.ok(strict.includes(scripts), "its scripts are those of every other page"); assert.doesNotMatch(strict, /\*| https?:[ ;]|'unsafe-eval'/, "no host in general");
  process.env.NEXT_PUBLIC_RPC_INK_MAINNET = "https://own-node.example/v2/some-name?x=1"; env.NEXT_PUBLIC_RPC_INK_MAINNET = process.env.NEXT_PUBLIC_RPC_INK_MAINNET;
  try { const t = await policy("ink-mainnet", "production", "/ink/bundle"); assert.ok(t.includes(" https://own-node.example ")); assert.ok(!t.includes("some-name"), "the rest of a node's address may be a password"); } finally { delete process.env.NEXT_PUBLIC_RPC_INK_MAINNET; delete env.NEXT_PUBLIC_RPC_INK_MAINNET; }
  for (const [chains, mode] of [["ink-mainnet", "development"], ["ink-mainnet,base-mainnet", "production"]]) for (const p of ["/ink/bundle", "/ink/wallets"]) await assert.rejects(policy(chains, mode, p), TypeError, "no rule of its own there");
  for (const [chains, mode] of [["ink-mainnet", "development"], ["ink-mainnet,arc-mainnet", "production"], ["", "production"]]) assert.doesNotMatch(await policy(chains, mode, "/:path*"), /script-src/, `${chains} ${mode}`);
});

test("a share card with letters its face lacks: the picture comes, whatever the hosts of those letters do", async () => {
  const og = await import("next/og.js"), rx = { jsx: (type, props, key = null) => ({ type, props, key }), Fragment: "div" };
  const { inkSiteCard, inkTokenCard } = part("components/inkpad/inkCard.tsx", { "next/og": og, "react/jsx-runtime": { ...rx, jsxs: rx.jsx } });
  const token = (symbol, name) => ({ symbol, name, logo: "", stats: [{ k: "PRICE", v: "$0.0000123" }] });
  const png = async (r) => { const b = Buffer.from(await Promise.race([r.arrayBuffer(), rest(3_000).then(() => { throw new Error("no picture"); })])); return [b.toString("latin1", 1, 4), b.readUInt32BE(16), b.readUInt32BE(20)]; };
  const plain = await inkTokenCard(token("TEST", "Test coin"), "inklauncher.fun");
  assert.deepEqual(await png(plain), ["PNG", 1200, 630]); assert.match(plain.headers.get("cache-control"), /s-maxage=300/);
  quick(true);
  for (const [mode, name] of [["cut", "Fire \u{1F525}"], ["silent", "Ice \u{1F9CA}"], ["hang", "\u91D1\u72D7"]]) {
    fault = (host) => (/jsdelivr|googleapis|gstatic/.test(host) ? mode : undefined);
    const r = await inkTokenCard(token("COIN", name), "inklauncher.fun");
    assert.deepEqual(await png(r), ["PNG", 1200, 630], mode); assert.equal(r.headers.get("cache-control"), "no-store", mode);
  }
  fault = () => undefined; quick(false);
  assert.deepEqual(await png(await inkSiteCard("inklauncher.fun", false)), ["PNG", 1200, 630]);
});

// ── the figures and parts the pages show ──
test("a token's day is measured against the price 24 hours ago, on every page alike; a list that had to be cut says so", async () => {
  const { inkWindows, INK_TAPE_ROWS = 2_000 } = await import("../lib/inkpad/board.ts"), { tapeWindow } = await import("../lib/server/tokenCandles.ts");
  const now = Math.floor(Date.now() / 1000), at = (ago, p, side = "buy") => ({ time: now - ago, side, priceBase: p, baseAmount: 1, tokenAmount: 1 / p });
  const page = (all) => inkWindows(tapeWindow(all, INK_TAPE_ROWS, now, true), now).at(-1), near = (a, b, what) => assert.ok(Math.abs(a - b) < 0.05, `${what}: ${a}, not ${b}`);
  // 300 trades in the last day, the first of them took the price from 1.0 to 1.8; the last trade before that is five hours older
  const jump = [at(200_000, 1), at(104_000, 1), ...Array.from({ length: 300 }, (_, i) => at(86_000 - i * 280, 1.8))];
  near(page(jump).changePct, 80, "a jump right after the day began");
  // nothing sold or bought since: it has not moved
  near(page([at(200_000, 1), at(100_000, 2)]).changePct, 0, "a quiet day");
  // more trades in a day than the page is sent: no made-up figure, and with the server's own count the whole one
  const busy = Array.from({ length: 3_000 }, (_, i) => at(86_000 - i * 28, 1 + i / 1_000, i % 3 ? "buy" : "sell")), sent = tapeWindow([at(90_000, 0.5), ...busy], INK_TAPE_ROWS, now, true);
  const cut = inkWindows(sent, now).at(-1); assert.deepEqual([cut.changePct, cut.cut], [null, true]);
  const full = inkWindows(sent, now, { buys: 2_000, sells: 1_000, changePct: 699.8 }).at(-1); assert.deepEqual([full.buys, full.sells, full.changePct, full.cut], [2_000, 1_000, 699.8, undefined]);
  // a card without the board's figure shows none, not the move of its last two dozen trades, however old
  const { changeOf } = part("components/inkpad/InkToken.tsx", { react: stage().react, "react/jsx-runtime": {}, clsx: {}, "@/components/TokenAvatar": {}, "./inkChain": {} });
  assert.deepEqual([changeOf({ spark: [1, 1.1, 1.3, 1.7, 2] }), changeOf({ spark: [1, 2], stats: { changePct: 4.2 } })], [null, 4.2]);
});

test("a crash and a take-off are drawn; only a stray print between two candles that agree is flattened", async () => {
  const { clampOutlierCandles } = await import("../lib/chartOutliers.ts"), chart = (prices) => prices.map((p, i) => ({ time: i * 60, open: p, high: p, low: p, close: p, volume: 1 }));
  const level = Array(9).fill(78_000), ends = (cs) => clampOutlierCandles(chart(cs)).at(-1).close;
  assert.equal(ends([...level, 3_200]), 3_200); assert.equal(ends([...Array(9).fill(3_000), 74_500]), 74_500);
  assert.equal(Math.max(...clampOutlierCandles(chart([3_000, 3_000, 3_000, 3_000, 3_000, 90_000, 3_100, 3_100, 3_100])).map((c) => c.high)), 3_100, "one candle far off, the ones beside it alike");
  assert.equal(Math.max(...clampOutlierCandles(chart([3_000, 3_000, 3_000, 3_000, 3_000, 90_000, 40_000, 9_000, 9_000])).map((c) => c.high)), 90_000, "a pump that takes two candles to come down");
});

test("search finds a token by its link, and one whose name starts with 0x", async () => {
  const { inkFilter } = await import("../lib/inkpad/board.ts"), rows = [["0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", "Squid", "SQUID"], ["0x99C7A1C652Ee73379b0292318603de5636187743", "0xBEEF", "0xBEEF"], ["0x432736fBdE322595f8CbAfa9EC4947aD96611d1B", "Dead cat", "CAT"]].map(([address, name, symbol]) => ({ address, name, symbol }));
  const find = (q) => inkFilter(rows, q).map((t) => t.symbol).join(" ");
  assert.equal(find("https://inklauncher.fun/ink/token/0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4"), "SQUID");
  assert.equal(find("https://explorer.inkonchain.com/token/0x432736fBdE322595f8CbAfa9EC4947aD96611d1B?tab=holders"), "CAT");
  assert.equal(find("0xbeef"), "0xBEEF"); assert.equal(find("27a9165A216545191aE86cAaA7eB2fD9E51A3CA4"), "SQUID");
  assert.deepEqual([find("0x99c7"), find("squid"), find("dead"), find("")], ["0xBEEF", "SQUID", "CAT", "SQUID 0xBEEF CAT"]);
});

test("the wallet window names the coins its sum is made of", async () => {
  const { accountValues } = await import("../lib/server/accountValue.ts"), coins = new Set();
  pass(3_700); fault = (_h, method, p) => { if (method === "eth_getBalance") return json({ jsonrpc: "2.0", id: 1, result: "0xde0b6b3a7640000" }); const coin = method === "GET" && /\/prices\/([A-Z]+)-USD/.exec(p.pathname)?.[1]; if (coin) coins.add(coin); };
  const { evm } = await Promise.race([accountValues({ evm: OWNER }), rest(5_000).then(() => ({ evm: {} }))]); fault = () => undefined;
  const said = /in ([A-Z]+(?:, [A-Z]+)*)\$\{part\}/.exec(readFileSync(new URL("../components/inkpad/InkWalletSheet.tsx", import.meta.url), "utf8"))?.[1] ?? "";
  assert.ok(evm.usd > 0 && coins.size > 1); assert.deepEqual(said.split(", ").sort(), [...coins].sort());
});

/** A page's own clock and timers: what was planned happens when the test lets the time pass. */
function clock() {
  let now = Date.now(), n = 0; const due = new Map(), plan = (every) => (f, ms = 0) => (due.set(++n, { at: now + ms, f, every: every ? ms : 0 }), n), off = (id) => due.delete(id);
  return {
    globals: { Date: class extends Date { static now() { return now; } }, setTimeout: plan(false), setInterval: plan(true), clearTimeout: off, clearInterval: off },
    async tick(ms, sleeping = false) {
      for (const end = now + ms; ; ) {
        const [id, next] = sleeping ? [] : [...due].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        if (!next) { now = end; return turns(); }
        now = next.at; if (next.every) next.at += next.every; else due.delete(id);
        next.f(); await turns();
      }
    },
  };
}
/** What a page listens to, and how to tell it. */
function ears() { const on = {}; return { addEventListener: (n, f) => void (on[n] ??= new Set()).add(f), removeEventListener: (n, f) => void on[n]?.delete(f), tell: (n, e = {}) => { for (const f of [...(on[n] ?? [])]) f(e); } }; }

test("a release goes out while a page is in use: nothing half done is lost, and the new version comes with the next page", async () => {
  process.env.NEXT_PUBLIC_BUILD_STAMP = "old";
  const field = (value) => ({ type: "text", value, isConnected: true, closest: (q) => (/input/.test(q) ? {} : null) }), button = { closest: (q) => (/button/.test(q) ? {} : null) };
  const scene = async (act) => {
    const c = clock(), s = stage(), e = ears(), did = []; let build = "old", modal = false;
    const document = { ...e, visibilityState: "visible", querySelector: () => (modal ? {} : null) }, window = { ...e, location: { origin: "https://inklauncher.fun", pathname: "/ink", reload: () => did.push("loaded anew"), assign: (h) => did.push(h) } };
    const { UpdateWatcher } = part("components/UpdateWatcher.tsx", { react: s.react, "react/jsx-runtime": s.jsx, "@/components/starknet/brand": { useSiteName: () => "INK Launcher" } }, { ...c.globals, window, document, fetch: async () => json({ build }) });
    s.turn(UpdateWatcher); await turns();
    await act({
      release: async () => { build = "new"; await c.tick(60_000); }, later: c.tick, type: (t) => e.tell("input", { target: t }), press: (target) => { let taken = false; e.tell("click", { target, button: 0, preventDefault() { taken = true; } }); return taken; }, wallet: (open) => { modal = open; },
      away: async (ms) => { document.visibilityState = "hidden"; e.tell("visibilitychange"); await c.tick(ms); document.visibilityState = "visible"; e.tell("visibilitychange"); await turns(); },
    });
    return [did.join(" "), s.turn(UpdateWatcher) ? "bar" : ""];
  };
  const link = { closest: (q) => (/a\[href\]/.test(q) ? { href: "https://inklauncher.fun/ink/discover", origin: "https://inklauncher.fun", pathname: "/ink/discover", target: "", hasAttribute: () => false } : null) };
  assert.deepEqual(await scene(async (p) => { await p.release(); await p.away(4_000); }), ["loaded anew", "bar"], "only looked at");
  assert.deepEqual(await scene(async (p) => { await p.release(); p.type(field("0.01")); p.press(button); await p.away(4_000); }), ["", "bar"], "an amount typed, Buy pressed, back from the wallet's app");
  assert.deepEqual(await scene(async (p) => { p.type(field("My token")); await p.release(); await p.away(3_600_000); }), ["", "bar"], "a form filled in, back after an hour");
  assert.deepEqual(await scene(async (p) => { p.wallet(true); await p.release(); await p.away(3_600_000); }), ["", "bar"], "the wallet window open");
  assert.deepEqual(await scene(async (p) => { await p.release(); assert.equal(p.press(link), true); }), ["https://inklauncher.fun/ink/discover", "bar"], "the next page is opened whole");
  assert.deepEqual(await scene(async (p) => { await p.release(); p.press(button); await p.later(60_000); assert.equal(p.press(link), false); }), ["", "bar"], "but not while something may still be running");
});

test("one answer that never comes: the page asks again, and at once when the phone wakes up", async () => {
  const c = clock(), s = stage(), e = ears(), document = { ...e, hidden: false, visibilityState: "visible" }; let sent = 0, dead = false, q;
  const fetch = (_u, o) => { sent++; return dead ? new Promise((_, no) => o.signal.addEventListener("abort", () => no(new DOMException("aborted", "AbortError")))) : Promise.resolve(json({ price: sent })); };
  const { usePoll } = part("lib/client/poll.ts", { react: s.react }, { ...c.globals, window: { ...e }, document, fetch, localStorage: undefined, sessionStorage: undefined });
  const Page = () => { q = usePoll("/api/token", { every: 5_000 }); return null; }, wait1 = async (ms) => { await c.tick(ms); s.turn(Page); };
  s.turn(Page); await wait1(12_000); assert.ok(q.data?.price >= 2);
  dead = true; await wait1(6_000); let n = sent; dead = false; await wait1(40_000);
  assert.ok(sent > n, "asked again"); assert.equal(q.data.price, sent); assert.ok(!q.error);
  dead = true; await wait1(6_000); n = sent; dead = false;
  document.hidden = true; document.visibilityState = "hidden"; e.tell("visibilitychange"); await c.tick(7_000, true);
  document.hidden = false; document.visibilityState = "visible"; e.tell("visibilitychange"); await turns(); s.turn(Page);
  assert.equal(sent, n + 1, "and on coming back");
});

test("a no in the new wallet leaves the old one connected; a wallet's value is never shown beside another address", async () => {
  const A = "0xAAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa", B = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB", kept = new Map(), NONE = () => null, s = stage(), c = clock(), e = ears();
  const localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) }, window = { ...e, localStorage, dispatchEvent: () => true, location: { hostname: "inklauncher.fun", href: "https://inklauncher.fun/" } }, asks = [];
  const connector = { id: "io.metamask", type: "injected", name: "MetaMask", uid: "m" }, inUse = { address: A, status: "connected", connector };
  const stubs = {
    react: s.react, "react/jsx-runtime": s.jsx, "react-dom": { createPortal: (x) => x }, "next/dynamic": () => NONE, wagmi: { useAccount: () => inUse, useConnect: () => ({ connectors: [connector], connectAsync: NONE }), useDisconnect: () => ({ disconnectAsync: NONE }) },
    "@wallet-standard/app": { getWallets: () => ({ get: () => [], on: () => NONE }) }, "@/lib/client/communityWallets": { walletsFor: () => [], onWalletsChange: () => NONE }, "@/lib/client/starknetWallet": { useStarknetWallet: () => ({ conn: null, address: null }), connectStarknet: NONE, disconnectStarknet: NONE },
    "@/lib/client/visibleInterval": { visiblePoll: () => NONE },
  }, globals = { ...c.globals, window, document: { ...e, visibilityState: "visible" }, localStorage, fetch: (_u, o) => new Promise((ok) => asks.push({ who: JSON.parse(o.body).evm, say: (usd) => ok(json({ nets: { evm: { usd } } })) })) }, done = new Map();
  const load = (f) => part(f, stubs, globals, done), hub = load("lib/client/wallets/hub.ts"), wallets = load("lib/client/wallets/adapters.ts"), rabby = { net: "evm", key: "r", name: "Rabby", icon: "" }, order = [];
  wallets.registerEvm({ connect: async (uid) => { order.push(`asked ${uid}`); throw Object.assign(new Error("User rejected the request."), { code: 4001 }); }, disconnect: async () => { order.push("let the old one go"); } }, [rabby]);
  hub.report("evm", { name: "MetaMask", brand: "metamask", icon: "", address: A });
  const one = wallets.connectOne({ id: "rabby", name: "Rabby", networks: ["evm"], entries: { evm: rabby } }, "evm"); await c.tick(5_000); await one;
  assert.deepEqual([order, hub.getHub().conns.evm?.address], [["asked r"], A]);
  // the wallet window: account A's dollars, then account B is picked inside the wallet
  const { WalletHost } = load("components/wallet/WalletHost.tsx"), value = () => hub.getHub().values?.nets.evm?.usd;
  hub.openWalletSheet({ view: "account" }); s.turn(WalletHost); await c.tick(1_000); s.turn(WalletHost); asks.pop().say(12_345); await turns();
  assert.equal(value(), 12_345);
  inUse.address = B; hub.report("evm", { name: "MetaMask", brand: "metamask", icon: "", address: B }); s.turn(WalletHost); await c.tick(1_000); s.turn(WalletHost);
  assert.equal(value(), undefined, "its own value is not known yet");
  const last = asks.pop(); assert.equal(last.who, B); last.say(7); await turns(); assert.equal(value(), 7);
});

test("a browser that keeps nothing for the site still opens every page", async () => {
  const mods = {}; for (const id of ["wagmi", "wagmi/connectors/injected", "wagmi/connectors/walletConnect", "viem"]) mods[id] = await import(id);
  const refused = { get() { throw Object.assign(new Error("Access is denied for this document."), { name: "SecurityError" }); } }, window = Object.defineProperties({ ...ears(), dispatchEvent: () => true, location: { origin: "https://inklauncher.fun", hostname: "inklauncher.fun", href: "https://inklauncher.fun/", pathname: "/" } }, { localStorage: refused, sessionStorage: refused });
  globalThis.window = window;
  try { assert.ok(part("lib/wagmi.ts", mods, { window }).wagmiConfig.chains.length > 1); } finally { delete globalThis.window; }
});
