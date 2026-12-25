// INK's lists, prices, charts and past trades: each test is named after what a person would see. The server's own modules and the
// page's own hooks play on a made-up Ink (its pools, its logs, a DexScreener that answers as it is told); nothing leaves this
// process. The clock and the small React are those of inkpad-launchfix-world.mjs (ten seconds go by in one).
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { register } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { deflateRawSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import path from "node:path";
for (const k of Object.keys(process.env)) if (/^(KV_|UPSTASH_|NEXT_PUBLIC_|FLY_|LIFI_|INK_MARKET)/.test(k)) delete process.env[k];
Object.assign(process.env, { NEXT_PUBLIC_BASE_PATH: "/launchpad", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun", NEXT_PUBLIC_SITE_URL: "https://inklauncher.fun/launchpad", VERCEL: "1" });
globalThis.AsyncLocalStorage = AsyncLocalStorage;
const X = await import("./inkpad-launchfix-world.mjs"), V = await import("viem");
const js = (s) => `data:text/javascript,${encodeURIComponent(s)}`;
// "next/cache" that keeps, a host that is handed what goes on behind an answer, a list of tokens made here, and a server that
// can be started anew (?cold=2): its own modules once more, nothing else. For the pages: a component that is one hook alone, the
// trades' own client answering as a test says, and nothing in place of the chart and the trade box.
register(js(`const URLS = ${JSON.stringify({ cache: js("export const unstable_cache = (f, k = []) => async () => { const m = globalThis.__kept, id = JSON.stringify([String(f), k]); if (m.has(id)) return m.get(id); const v = await f(); m.set(id, v); return v; };"), after: js("export const after = (f) => { globalThis.__behind.push(f()); };"), tokens: js("export const ALL_TOKENS = globalThis.__tokens;"), hook: js("export const Hook = ({ use }) => use();"),
  none: js("export const TokenChart = () => null, InkTradeBox = TokenChart, TradePanel = TokenChart, InkTokenPage = TokenChart;"), client: js("export const testWays = (...a) => globalThis.__testWays(...a), padWays = (...a) => globalThis.__padWays(...a);"), real: pathToFileURL(X.WEB + "/components/inkpad/InkToken.tsx").href })};
export async function resolve(spec, ctx, next) {
  if (spec === "next/cache") return { url: URLS.cache, shortCircuit: true };
  if (spec === "next/server" && /server\\/behind\\.ts/.test(ctx.parentURL)) return { url: URLS.after, shortCircuit: true };
  if (/__hook[.]ts$/.test(spec)) return { url: URLS.hook, shortCircuit: true };
  if (/[/](TokenChart|InkTradeBox|TradePanel)$/.test(spec) || (/InkTokenPage$/.test(spec) && /InkTerminal/.test(ctx.parentURL))) return { url: URLS.none, shortCircuit: true };
  if (/swap[/]client$/.test(spec)) return { url: URLS.client, shortCircuit: true };
  if (/[/]InkToken$/.test(spec)) return { url: URLS.real, format: "module", shortCircuit: true };
  const cold = /[?]cold=\\d+/.exec(ctx.parentURL ?? "");
  if (/allTokens\\.data/.test(spec)) return { url: URLS.tokens + encodeURIComponent("//" + cold), shortCircuit: true };
  const r = await next(spec, ctx);
  return cold && /\\/lib\\/inkpad\\/server\\//.test(r.url) && !r.url.includes("?") ? { ...r, url: r.url + cold[0] } : r;
}`));
const { packRow } = await X.app("lib/inkpad/market.ts"), nativeTimeout = AbortSignal.timeout;
AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(Object.assign(new Error("The operation timed out."), { name: "TimeoutError" })), ms); return c.signal; };
after(() => { AbortSignal.timeout = nativeTimeout; X.end(); });
afterEach(() => X.leaveAll());
const { pause, skip, until } = X, low = (a) => String(a).toLowerCase(), hx = (n) => `0x${n.toString(16)}`, word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, "0"), addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

// ── A made-up Ink ───────────────────────────────────────────────────────────────────────────────────────────────────────
const ETH = addr(0), WETH = "0x4200000000000000000000000000000000000006", USDC = "0x2d270e6886d130d724215a266106e6832161eaed", HUB = "0xe449e013004db4a5681e9622ca10c5ba0ea610cc", MULTI = "0xca11bde05977b3631167028862be2a173976ca11";
const MAIN = "0x360e68faccca8ca495c1b759fd9eee466db9fb32", COPY = "0x6e4723a612831afb9f5b2a5ae22723c37aab9560", V2 = "0x458c5d5b75ccba22651d2c5b61cb1ea1e0b0f95d", VELO = "0x31832f2a97fd20664d76cc421207669b55ce4bc0", SLIP = "0x04625b046c69577efc40e6c0bb83cdbafab5a55f";
const DAY = 86_400, BORN = 1_733_498_411, headNow = () => Math.floor(Date.now() / 1000) - BORN, ETH_USD = 1_500;
const KEY = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }];
const idOf = (p) => V.keccak256(V.encodeAbiParameters(KEY, [p.a, p.b, p.fee, p.spacing, p.hooks]));
const SEL = Object.fromEntries(["symbol()", "name()", "decimals()", "totalSupply()", "slot0()", "getReserves()", "balanceOf(address)", "extsload(bytes32[])"].map((f) => [V.toFunctionSelector(f), f.split("(")[0]]));
const AGG = V.parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])"]);
/** The world of one test: tokens, pools, and how its sources behave. */
let I;
function ink({ snapshot = headNow() - 7_200 } = {}) {
  for (const no of hanging) no(new Error("the line broke"));
  hanging.clear();
  I = { tokens: new Map(), pools: [], slots: new Map(), at: new Map(), snapshot, dex: "ok", logs: "ok", nodes: "ok", asked: [], given: 0, trades: [], pairs: new Map(), back: new Map(), inside: new Map(), refuse: () => false, frozen: false };
  globalThis.__kept = new Map(); globalThis.__behind = [];
  token(USDC, "USDC", { decimals: 6, supply: 80_000_000 }); token(WETH, "WETH");
  pool({ token: USDC, coin: WETH, usd: 1, depth: 1_000_000, hooks: HUB, fee: 8_388_608 });
}
const decimals = (c) => (c === ETH || c === WETH ? 18 : I.tokens.get(c)?.decimals ?? 18);
function token(address, symbol, o = {}) { const t = { address, symbol, name: o.name ?? symbol, decimals: o.decimals ?? 18, supply: o.supply ?? 1e9 }; I.tokens.set(address, t); return address; }
const worthOf = (c) => (c === ETH || c === WETH ? ETH_USD : c === USDC ? 1 : I.usd?.get(c) ?? 0);
/** A pool with `depth` dollars on its coin's side; `usd`: what the token costs, or a function of the block. `opened`: its block;
 *  `living`: whether the list that travels with the site marks it as holding something. */
function pool({ token: t, kind = "v4", coin = kind === "v4" ? ETH : WETH, usd = 0.001, depth = 20_000, maker = MAIN, hooks = addr(0), fee = 3_000, spacing = 60, opened = 1_000, living = true, coinUsd }) {
  const [a, b] = BigInt(t) < BigInt(coin) ? [t, coin] : [coin, t], p = { kind, maker, a, b, fee, spacing, hooks: kind === "v4" ? hooks : "", opened, living, token: t, coin };
  const cu = coinUsd ?? worthOf(coin), price = (n) => (typeof usd === "function" ? usd(n) : usd), deep = (n) => (typeof depth === "function" ? depth(n) : depth);
  p.root = (n) => { const r = (price(n) / cu) * 10 ** (decimals(coin) - decimals(t)); return Math.sqrt(t === a ? r : 1 / r); };
  p.liquidity = (n) => { const raw = (deep(n) / cu) * 10 ** decimals(coin), r = p.root(n); return coin === a ? raw * r : raw / r; };
  p.holds = (n) => { const l = p.liquidity(n), r = p.root(n); return [l / r, l * r]; };
  if (kind === "v4") { p.id = idOf(p); const s = BigInt(V.keccak256(`${p.id}${word(6)}`)); I.slots.set(maker + word(s), [p, 0]); I.slots.set(maker + word(s + 3n), [p, 1]); }
  else { p.at = addr(0x7000_0000 + I.pools.length); p.id = p.at; I.at.set(p.at, p); }
  I.pools.push(p);
  return p;
}
/** The list that travels with the site: every pool opened up to `I.snapshot`, in the form lib/inkpad/server/allTokens.data.ts has. */
function pack() {
  const pools = I.pools.filter((p) => p.opened <= I.snapshot), used = new Set(pools.flatMap((p) => [p.a, p.b])), tokens = [...I.tokens.values()].filter((t) => used.has(t.address)), at = new Map(tokens.map((t, i) => [t.address, i]));
  const kinds = [], types = [], index = (l, x) => { const k = JSON.stringify(x), i = l.findIndex((y) => JSON.stringify(y) === k); return i < 0 ? l.push(x) - 1 : i; };
  const u16 = (l) => { const b = Buffer.alloc(2 * l.length); l.forEach((v, i) => b.writeUInt16LE(v, 2 * i)); return b; }, hex = (l) => Buffer.from(l.map((a) => a.slice(2)).join(""), "hex"), supply = Buffer.alloc(8 * tokens.length);
  tokens.forEach((t, i) => supply.writeDoubleLE(t.supply, 8 * i));
  const first = (t) => Math.min(...pools.filter((p) => p.a === t.address || p.b === t.address).map((p) => p.opened));
  const parts = [hex(tokens.map((t) => t.address)), supply, Buffer.from(tokens.map((t) => t.decimals)), Buffer.from(tokens.map(() => 80)), u16(tokens.map((t) => Math.floor(first(t) / 1024))), Buffer.from(tokens.map((t) => `${t.symbol}\u001f${t.name === t.symbol ? "" : t.name}`).join("\u001e")),
    Buffer.from(pools.map((p) => index(kinds, [p.kind, p.maker]) | (p.living ? 128 : 0))), u16(pools.map((p) => index(types, [p.fee, p.spacing, p.hooks]))), u16(pools.map((p) => (p.a === ETH ? 65_535 : at.get(p.a)))), u16(pools.map((p) => at.get(p.b))), hex(pools.filter((p) => p.kind !== "v4").map((p) => p.at))];
  const top = Buffer.from(JSON.stringify({ head: I.snapshot, m: pools.length, kinds, types, sizes: parts.map((p) => p.length) })), size = Buffer.alloc(4);
  size.writeUInt32LE(top.length);
  return deflateRawSync(Buffer.concat([size, top, ...parts])).toString("base64");
}
const OPENED = { v4: "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438", v3: "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118", v2: "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9" };
const big = (x) => BigInt(Math.floor(x)), q96 = (r) => BigInt(Math.floor(r * 2 ** 40)) * 2n ** 56n;
const openLog = (p) => ({ address: p.maker, blockNumber: hx(p.opened), ...(p.kind === "v4" ? { topics: [OPENED.v4, p.id, `0x${word(p.a)}`, `0x${word(p.b)}`], data: `0x${word(p.fee)}${word(p.spacing)}${word(p.hooks)}${word(q96(p.root(p.opened)))}${word(0)}` } : { topics: [OPENED.v2, `0x${word(p.a)}`, `0x${word(p.b)}`], data: `0x${word(p.at)}${word(1)}` }) });
function read(to, data, n) {
  const f = SEL[data.slice(0, 10)], t = I.tokens.get(to), p = I.at.get(to), str = (s) => V.encodeAbiParameters([{ type: "string" }], [s]);
  if (f === "balanceOf") { const q = I.at.get(low(`0x${data.slice(34)}`)); return q ? `0x${word(n < q.opened ? 0n : big(q.holds(n)[to === q.a ? 0 : 1]))}` : `0x${word(I.wallet?.[to] ?? 0n)}`; }
  if (p) return n < p.opened ? null : f === "slot0" ? `0x${word(q96(p.root(n)))}` : f === "getReserves" ? `0x${p.holds(n).map((x) => word(big(x))).join("")}` : null;
  if (!t) return null;
  return f === "symbol" ? str(t.symbol) : f === "name" ? str(t.name) : f === "decimals" ? `0x${word(t.decimals)}` : f === "totalSupply" ? `0x${word(big(t.supply) * 10n ** BigInt(t.decimals))}` : null;
}
function node(q) {
  const head = headNow(), blockOf = (b) => (b === undefined || b === "latest" || b === "pending" ? head : Number(b));
  if (q.method === "eth_blockNumber") return hx(head);
  if (q.method === "eth_chainId") return hx(57073);
  if (q.method === "eth_getBlockByNumber") { const n = blockOf(q.params[0]); return { number: hx(n), timestamp: hx(n + BORN) }; }
  if (q.method === "eth_getTransactionByHash") return { from: addr(0x22) };
  if (q.method === "eth_getLogs") { const f = q.params[0], a = blockOf(f.fromBlock), b = blockOf(f.toBlock), all = [...I.pools.filter((p) => p.opened > I.snapshot).map(openLog), ...I.trades], fits = (l) => [f.topics?.[0]].flat().includes(l.topics[0]) && (!f.address || [f.address].flat().map(low).includes(l.address)) && (f.topics?.[1] === undefined || [f.topics[1]].flat().includes(l.topics[1])); const l = all.filter((l) => Number(l.blockNumber) >= a && Number(l.blockNumber) <= b && Number(l.blockNumber) <= head - (I.lag ?? 0) && fits(l)); I.given += l.length; return l; }
  if (q.method === "eth_getTransactionReceipt") { const l = I.trades.filter((t) => t.transactionHash === q.params[0] && Number(t.blockNumber) <= head); return l.length ? { status: "0x1", from: addr(0x22), logs: l } : null; }
  if (q.method === "eth_simulateV1") return tried(q);
  if (q.method === "eth_getStorageAt") { const x = I.inside.get(low(q.params[0])); if (x === "away") throw new Error("this node says nothing"); return `0x${word(x && q.params[1].startsWith("0x3608") ? x : 0n)}`; }
  if (q.method !== "eth_call") throw new Error(`the made-up Ink does not know ${q.method}`);
  const [{ to, data }, tag] = q.params, n = blockOf(tag);
  if (!to) return run(data, n);
  if (low(to) === MULTI) { const { args: [calls] } = V.decodeFunctionData({ abi: AGG, data }); return V.encodeFunctionResult({ abi: AGG, functionName: "aggregate3", result: calls.map((c) => { const r = read(low(c.target), c.callData, n); return { success: r !== null, returnData: r ?? "0x" }; }) }); }
  if (SEL[data.slice(0, 10)] === "extsload") {
    const slots = data.slice(138).match(/.{64}/g) ?? [], v = slots.map((s) => { const [p, which] = I.slots.get(low(to) + s) ?? []; return !p || n < p.opened || I.holes?.(p, n) ? word(0) : which ? word(big(p.liquidity(n))) : word(q96(p.root(n))); });
    return `0x${word(32)}${word(v.length)}${v.join("")}`;
  }
  return read(low(to), data, n) ?? "0x";
}
/** What a node makes of a program that stands in the question itself: the chain's own steps, as many as the site's one takes. */
function run(data, block) {
  const code = Buffer.from(data.slice(2), "hex"), mem = Buffer.alloc(1 << 20), st = [], ALL = (1n << 256n) - 1n, pop = () => st.pop(), n = () => Number(pop()), put = (v) => st.push(v & ALL), at = (from, size) => mem.subarray(from, from + size).toString("hex");
  const steps = { 0x01: () => put(pop() + pop()), 0x02: () => put(pop() * pop()), 0x03: () => { const a = pop(); put(a - pop()); }, 0x11: () => { const a = pop(); put(a > pop() ? 1n : 0n); }, 0x15: () => put(pop() ? 0n : 1n), 0x16: () => put(pop() & pop()), 0x17: () => put(pop() | pop()), 0x1b: () => { const by = pop(); put(pop() << by); },
    0x38: () => put(BigInt(code.length)), 0x39: () => { const to = n(), from = n(); code.copy(mem, to, from, from + n()); }, 0x3d: () => put(BigInt(back.length)), 0x50: pop, 0x51: () => put(BigInt(`0x${at(n(), 32)}`)), 0x52: () => { const to = n(); mem.write(word(pop()), to, "hex"); }, 0x56: () => { pc = n(); }, 0x57: () => { const to = n(); if (pop()) pc = to; }, 0x5b() {},
    0xfa: () => { const [, who, from, size, to, most] = Array.from({ length: 6 }, pop).map((x, i) => (i === 1 ? addr(x) : Number(x))), r = read(who, `0x${at(from, size)}`, block); back = Buffer.from((r ?? "0x").slice(2), "hex"); back.copy(mem, to, 0, Math.min(most, back.length)); put(r === null ? 0n : 1n); } };
  let pc = 0, back = Buffer.alloc(0);
  for (;;) {
    const op = code[pc++];
    if (op === 0xf3) { const from = n(); return `0x${at(from, n())}`; }
    if (op >= 0x60 && op < 0x80) { put(BigInt(`0x${code.subarray(pc, pc + op - 0x5f).toString("hex")}`)); pc += op - 0x5f; }
    else if (op >= 0x80 && op < 0x90) put(st.at(0x7f - op)); else if (op >= 0x90 && op < 0xa0) { const i = st.length - 1, j = i - (op - 0x8f); [st[i], st[j]] = [st[j], st[i]]; }
    else { if (!steps[op]) throw new Error(`a step that is not known here: ${op}`); steps[op](); }
  }
}
/** What a node makes of a small buy and the sale right after it (lib/inkpad/swap/tried.ts). `I.back`: by token, the part of the money that
 *  comes back, or that by the ETH paid and the call that buys; null: the sale is refused; "empty": the pool does not hold as much; "mute":
 *  the token does not say what the test's wallet holds; "away": there is no answer. */
function tried(q) {
  const blocks = q.params[0].blockStateCalls, all = blocks.at(-1).calls, holds = V.toFunctionSelector("balanceOf(address)"), t = low(all.findLast((c) => c.data.startsWith(holds)).to), buy = blocks[0].calls.find((c) => c.value), paid = Number(buy.value);
  const of = I.back.has(t) ? I.back.get(t) : 0.97, back = typeof of === "function" ? of(paid / 1e18, buy.data) : of, E = 10n ** 18n, got = 10n ** 24n, ok = (x) => ({ status: "0x1", returnData: x === undefined ? "0x" : `0x${word(x)}`, logs: [], gasUsed: "0x5208" }), no = { status: "0x0", returnData: "0x", logs: [], gasUsed: "0x5208", error: { code: 3, message: "execution reverted" } };
  if (back === "away") throw new Error("this node plays nothing");
  if (back === "empty") return [{ calls: all.map((c) => (c === buy ? { ...no, returnData: `0x8b063d73${word(1)}${word(0)}` } : ok(E))) }];
  // (the buy: its ETH is gone after it, of a coin in between nothing is left)
  if (blocks.length === 1) return [{ calls: all.map((c, i) => (c.data.startsWith(holds) ? (low(c.to) !== t ? ok(0n) : back === "mute" ? no : ok(got)) : c.data.startsWith("0x4d2301cc") ? ok(i > all.indexOf(buy) ? E - big(paid) : E) : ok())) }];
  const six = [ok(E), back === null ? no : ok(), ok(E + big(paid * (back ?? 0) * 0.98)), ok(0n), ok(), ok(got / 100n)];
  return blocks.map((b, i) => ({ calls: i < blocks.length - 1 ? (b.calls ?? []).map(() => ok()) : [...b.calls.slice(0, -6).map(() => ok()), ...six] }));
}
const hanging = new Set();
/** An answer that does not come (not before the next world begins). */
const never = (init) => new Promise((_, no) => { const s = init?.signal; hanging.add(no); s?.addEventListener("abort", () => no(s.reason ?? new Error("aborted"))); });
/** What DexScreener says of a token: its pairs, the busiest first. */
const said = (t, o = {}) => { const l = [{ chainId: "ink", pairAddress: o.pool ?? I.pools.find((p) => p.token === t)?.id, baseToken: { address: t }, quoteToken: { address: ETH }, priceUsd: String(o.price ?? 0.001), volume: { h24: o.volume ?? 5_000 }, liquidity: "liquidity" in o ? o.liquidity : { usd: 40_000 }, priceChange: { h24: o.change ?? 1 }, txns: { h24: { buys: 5, sells: 4 } }, info: o.info }, ...(o.more ?? [])]; I.pairs.set(t, l); };
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input), "https://inklauncher.fun"), sent = typeof init?.body === "string" ? JSON.parse(init.body) : null, q = Array.isArray(sent) ? null : sent;
  I.asked.push({ host: url.host, path: url.pathname, method: q?.method, q });
  if (I.frozen) return never(init);
  if (I.stuck?.(url, q)) return new Promise(() => {}); // (it never ends, and does not hear its time limit either)
  if (url.host === "api.dexscreener.com") {
    if (I.dex === "silent") return never(init);
    await pause(150);
    if (I.frozen) return never(init);
    const list = url.pathname.split("/").at(-1).split(",").map(low);
    if (I.dex === "refuses" || I.refuse(url.pathname, list)) return json({ error: "too many" }, 429);
    return json(list.flatMap((t) => (url.pathname.startsWith("/token-pairs") ? I.pairs.get(t) ?? [] : (I.pairs.get(t) ?? []).slice(0, 1))));
  }
  if (Array.isArray(sent)) return json(sent.map((x) => ({ jsonrpc: "2.0", id: x.id, result: node(x) })));
  if (!q) return I.site ? I.site(url) : json({}, 404);
  if (I.nodes === "silent" || (I.logs === "silent" && q.method === "eth_getLogs")) return never(init);
  await pause(typeof I.slow === "function" ? I.slow(sent) : I.slow || 120);
  if (I.frozen) return never(init);
  return json({ jsonrpc: "2.0", id: q.id, result: node(q) });
};
let cold = 0;
/** A server that has just started. */
async function server({ kept = false } = {}) { globalThis.__tokens = pack(); if (!kept) globalThis.__kept.clear(); globalThis.__behind = []; cold++; const load = (name) => import(`${pathToFileURL(path.join(X.WEB, `lib/inkpad/server/${name}.ts`)).href}?cold=${cold}`); return { ...(await load("market")), ...(await load("catalogue")) }; }
const timed = async (f) => { const t = Date.now(), r = await f(); return { r, ms: Date.now() - t }; };
const row = (l, t) => l.rows.find((r) => r.address === t), near = (a, b, by = 0.01) => assert.ok(a !== null && a !== undefined && Math.abs(a / b - 1) <= by, `${a} is not about ${b}`);
/** Tokens that are traded all the time: their price goes up a little with every block. */
const busy = (n, o = {}) => Array.from({ length: n }, (_, i) => { const t = token(addr(0x5000_0000 + i), `BUSY${i}`); pool({ token: t, usd: (b) => 0.001 * (1 + b / 1e10), ...o }); return t; });
/** Everything that goes on behind the answers has come to its end. */
const settled = async () => { for (let n = -1; n !== globalThis.__behind.length; ) { n = globalThis.__behind.length; await Promise.all(globalThis.__behind); await pause(50); } };

test("DexScreener gives no answer: a token's page and the whole list are there within seconds, with their prices", async () => {
  ink(); const all = busy(150); I.dex = "silent";
  const one = await server(), page = await timed(() => one.inkTokenMarket(all[3])); // (a fresh server; the time this machine needs to read its code is not counted)
  assert.ok(page.ms < 3_500, `the page took ${page.ms} ms`); near(page.r.row.price, 0.001); assert.equal(page.r.row.volume, null);
  const two = await server(), list = await timed(() => two.inkMarket());
  assert.ok(list.ms < 5_500, `the list took ${list.ms} ms`); assert.ok(all.every((t) => row(list.r, t)?.price > 0)); assert.equal(list.r.part, true, "volumes are missing, and it says so");
});

test("a token launched in the day before the site was built is on the list, and one launched a minute ago as well, with DexScreener silent", async () => {
  ink(); busy(5); I.dex = "silent";
  const eve = token(addr(0xe1), "EVE"), young = token(addr(0xe2), "YOUNG"), snap = I.snapshot;
  pool({ token: eve, opened: snap - 20_000, usd: (b) => 0.002 * (1 + b / 1e10) });
  const s = await server();
  assert.ok(row(await s.inkMarket(), eve)?.price > 0, "launched before the site was built");
  pool({ token: young, opened: headNow() + 1, usd: (b) => 0.004 * (b > headNow() - 30 ? 1.5 : 1) });
  await skip(70_000);
  const r = await until(async () => row(await s.inkMarket(), young), "the token of a minute ago is not on the list", 60_000);
  near(r.price, 0.006); assert.ok(Date.now() / 1000 - r.born < 200);
});

test("one question that DexScreener refuses: no token goes without its volume, and while one does the answer says that a part is missing", async () => {
  ink(); const all = busy(150); all.forEach((t, i) => said(t, { volume: 150_000 - i * 900 }));
  let no = 2; I.refuse = () => no-- > 0;
  const s = await server();
  await s.inkMarket(); await skip(30_000);
  const l = await until(async () => { await skip(8_000); const r = await s.inkMarket(); return r.part ? null : r; }, "the list stays a part", 120_000);
  assert.equal(all.filter((t) => !(row(l, t)?.volume > 0)).length, 0, "tokens without the volume that DexScreener has for them");
  // the question that holds the most traded one is refused again and again
  ink(); const more = busy(150); more.forEach((t, i) => said(t, { volume: 150_000 - i * 900 })); I.refuse = (_, list) => list.includes(more[0]);
  const s2 = await server();
  for (let i = 0; i < 3; i++) { await s2.inkMarket(); await skip(20_000); }
  const l2 = await s2.inkMarket();
  assert.ok(more.every((t) => row(l2, t)?.price > 0)); assert.equal(l2.part, true, "volumes are missing");
  I.refuse = () => false;
  await until(async () => { await skip(20_000); return row(await s2.inkMarket(), more[0])?.volume === 150_000; }, "its volume came back late", 240_000);
});

test("DexScreener refuses for hours: the list is not made five times as often for it, and it says all the same that a part is missing", async () => {
  ink(); busy(20); I.dex = "refuses"; await server(); // (this one's number)
  const list = await import(`${pathToFileURL(path.join(X.WEB, "app/api/ink-market/route.ts")).href}?cold=${cold}`), ask = async () => { const r = await list.GET(new Request("https://inklauncher.fun/api/ink-market", { headers: { "x-forwarded-for": "7.7.7.7" } })); return { keep: Number(/s-maxage=(\d+)/.exec(r.headers.get("cache-control"))[1]), ...(await r.json()) }; };
  const one = await ask(); assert.deepEqual([one.keep, one.part], [5, true]); assert.ok(one.rows.length >= 20);
  await skip(290_000); assert.equal((await ask()).keep, 5); await skip(20_000); const two = await ask(); assert.deepEqual([two.keep, two.part], [25, true]);
  I.dex = "ok"; await settled();
});

test("a host that stands still between two visits: volumes, the day's change and new tokens are renewed all the same", async () => {
  ink(); const all = busy(40); all.forEach((t) => said(t, { volume: 7_000 }));
  const s = await server(), visit = async (gap) => { I.frozen = false; const l = await s.inkMarket(); await Promise.all(globalThis.__behind); I.frozen = true; await skip(gap); return l; };
  for (let i = 0; i < 4; i++) await visit(20_000);
  all.forEach((t) => said(t, { volume: 9_000 }));
  const late = token(addr(0xe3), "LATE"); pool({ token: late, opened: headNow(), usd: (b) => 0.002 * (1 + b / 1e10) });
  let l; for (let i = 0; i < 7; i++) l = await visit(120_000);
  I.frozen = false;
  assert.equal(row(l, all[0]).volume, 9_000, "volumes of a quarter of an hour ago"); assert.ok(row(l, late), "a token launched meanwhile"); assert.equal(l.part, false);
});

test("a read that never ends and does not hear its time limit (Node before 22.23.4, a compressed answer) holds nothing up for good", async () => {
  ink(); const all = busy(40); all.forEach((t) => said(t, { volume: 7_000 }));
  const s = await server(); let n = 0;
  await s.inkMarket(); await skip(30_000); await s.inkMarket();
  for (const [what, hit] of Object.entries({ "DexScreener": (u) => u.host === "api.dexscreener.com", "the pools": (_, q) => q?.method === "eth_call", "the logs": (_, q) => q?.method === "eth_getLogs", "the head": (_, q) => q?.method === "eth_blockNumber" })) {
    await skip(620_000); // (everything is due again)
    let met = 0; I.stuck = (u, q) => hit(u, q) && ++met <= 2;
    for (let i = 0; i < 3; i++) { await s.inkMarket(); await skip(20_000); }
    assert.ok(met > 0, `${what} was not asked`); I.stuck = null;
    const fresh = token(addr(0xf0 + n), `NEW${n}`), volume = 8_000 + n++; pool({ token: fresh, opened: headNow(), usd: (b) => 0.002 * (1 + b / 1e10) }); all.forEach((t) => said(t, { volume }));
    await until(async () => { await skip(20_000); const l = await s.inkMarket(); return row(l, fresh)?.price > 0 && row(l, all[0]).volume === volume; }, `${what}: one read without an end, and the list stands still`, 1_800_000);
  }
});

test("for a minute no node ever answers, nor hears its time limit: the reads of later do not wait with those, and the list goes on", async () => {
  ink(); const all = busy(20); all.forEach((t) => said(t, { volume: 7_000 }));
  const s = await server(); let n = 0;
  await s.inkMarket(); await skip(30_000); await s.inkMarket();
  for (const method of ["eth_blockNumber", "eth_getLogs", "eth_call"]) {
    await skip(620_000); let met = 0; I.stuck = (_, q) => q?.method === method && ++met > 0;
    for (let i = 0; i < 3; i++) { await s.inkMarket(); await skip(20_000); }
    assert.ok(met > 1, `${method} was not asked of a second node`); I.stuck = null;
    const fresh = token(addr(0xf8 + n), `LATER${n++}`); pool({ token: fresh, opened: headNow(), usd: (b) => 0.002 * (1 + b / 1e10) });
    await until(async () => { await skip(20_000); return row(await s.inkMarket(), fresh)?.price > 0; }, `${method}: no node answered for a minute, and the list stands still`, 600_000);
  }
});

test("a coin that only a trap has a price for shows none: no gold at 200,000 dollars, in the search and on its page", async () => {
  ink(); const all = busy(5); all.forEach((t) => said(t));
  const trap = token(addr(0x2a), "ZORC"), gold = token(addr(0x60), "XAUt0", { name: "Tether Gold", supply: 300 }), real = token(addr(0x61), "KRAKT"), pal = token(addr(0x62), "PAL");
  pool({ token: trap, coin: USDC, usd: 1, depth: 900_000 }); pool({ token: gold, coin: trap, usd: 200_000, depth: 12_000, coinUsd: 1 });
  pool({ token: real, usd: (b) => 0.02 * (1 + b / 1e10), depth: 60_000 }); said(real, { volume: 90_000 }); pool({ token: pal, coin: real, usd: (b) => 0.5 * (1 + b / 1e10), depth: 9_000, coinUsd: 0.0201 }); said(pal, { volume: 4_000 });
  const s = await server(); await s.inkMarket(); await settled();
  const page = await s.inkTokenMarket(gold), [hit] = await s.inkSearch("XAUt0");
  assert.equal(page.row.price, null); assert.equal(page.row.cap, null); assert.equal(hit.address, gold); assert.equal(hit.price, null);
  near((await s.inkTokenMarket(pal)).row.price, 0.5, 0.05); // (a coin that people really trade does price others)
});

test("tokens that trade in a copy of Uniswap's manager, or were asleep when the site was built, are on the list with their trades", async () => {
  ink({ snapshot: headNow() - 200_000 }); busy(5).forEach((t) => said(t));
  const squid = token(addr(0x77), "SQUID"), slept = token(addr(0x78), "BEAST"), later = token(addr(0x79), "SLEEPER"), wakes = headNow() - 900, rise = (b) => 0.003 * (b > wakes ? 2 : 1), snap = I.snapshot;
  pool({ token: squid, maker: COPY, hooks: addr(0xabc), usd: (b) => 0.003 * (1 + b / 1e10), living: false }); pool({ token: slept, usd: rise, living: false }); pool({ token: later, usd: rise, opened: snap + 1_000 });
  for (const t of [squid, slept, later]) said(t, { price: 0.006, volume: 8_000 });
  const s = await server(); await s.inkMarket();
  const l = await until(async () => { await settled(); await skip(30_000); const r = await s.inkMarket(); return [squid, slept, later].every((t) => row(r, t)) ? r : null; }, async () => "missing", 400_000).catch(async () => s.inkMarket());
  assert.ok(row(l, squid), "the one in the copy"); assert.ok(row(l, slept), "the one that was empty when the site was built"); assert.ok(row(l, later), "the one that nobody traded on its second day");
  const { markets, ways } = await s.inkTokenMarket(squid);
  assert.deepEqual(markets.map((m) => [m.kind, m.at]), [["v4", COPY]], "where its trades are written down");
  // (that copy is Calamari, which has a router of its own: lib/inkpad/swap/houses.ts)
  assert.deepEqual(ways, [{ via: "uni", token: squid, hops: [{ v: 4, key: { currency0: ETH, currency1: squid, fee: 3_000, tickSpacing: 60, hooks: addr(0xabc) } }], house: "calamari", after: true }], "and how it is bought and sold");
});

test("the trades of a token on Velodrome are read: its page is told where they are written down", async () => {
  ink(); busy(5).forEach((t) => said(t));
  const wide = token(addr(0x81), "OUSDT", { supply: 1e6 }), pair = token(addr(0x82), "SPQR", { supply: 1e6 }), a = pool({ token: wide, kind: "slip", maker: SLIP, usd: 1, depth: 9_000, spacing: 1 }), b = pool({ token: pair, kind: "solid", maker: VELO, fee: 0, usd: 0.2, depth: 9_000 });
  const s = await server(), m1 = await s.inkTokenMarket(wide), m2 = await s.inkTokenMarket(pair);
  assert.deepEqual(m1.markets.map((m) => [m.kind, m.at]), [["v3", a.at]]); assert.deepEqual(m2.markets.map((m) => [m.kind, m.at]), [["v2", b.at]]);
  near(m1.row.price, 1); near(m2.row.price, 0.2);
});

test("the day's volume of a token is that of all its pools", async () => {
  ink(); const all = busy(5); all.forEach((t) => said(t));
  const [t] = all; pool({ token: t, coin: USDC, usd: (b) => 0.001 * (1 + b / 1e10), depth: 90_000 });
  said(t, { volume: 2_000, more: [{ chainId: "ink", pairAddress: addr(0x99), baseToken: { address: t }, volume: { h24: 30_000 }, liquidity: { usd: 5 }, priceUsd: "0.001" }] });
  I.pairs.get(t)[0].volume.h24 = 40_000;
  const s = await server(); await s.inkMarket(); await settled(); await skip(30_000);
  assert.equal(row(await s.inkMarket(), t).volume, 70_000); assert.equal((await s.inkTokenMarket(t)).row.volume, 70_000);
});

test("a token whose pool on DexScreener stands as good as empty has the price of the one it is traded in, and a worthless copy adds nothing to a coin's liquidity", async () => {
  ink(); busy(5).forEach((t) => said(t));
  const up = (usd) => (b) => usd * (1 + b / 1e10), other = { fee: 10_000, spacing: 200 }, staked = token(addr(0xa1), "iETH", { supply: 900 }), thin = token(addr(0xa2), "COLONY", { supply: 200 }), copy = token(addr(0xa3), "USDG", { decimals: 6, supply: 6e8 });
  const dead = pool({ token: staked, usd: 4_700, depth: 2 }); pool({ token: staked, kind: "solid", maker: VELO, fee: 0, usd: up(1_597), depth: 5_600 }); said(staked, { pool: dead.id, price: 4_743, volume: 0, liquidity: { usd: 837 } });
  const own = pool({ token: thin, coin: USDC, usd: up(12.3), depth: 104 }); pool({ token: thin, coin: USDC, usd: 11.4, depth: 1_620, ...other }); said(thin, { pool: own.id, price: 12.3, volume: 1_469, liquidity: { usd: 503 } });
  const bait = pool({ token: copy, coin: USDC, usd: up(0.95), depth: 3 }); pool({ token: copy, coin: USDC, usd: 0.995, depth: 9_400, ...other }); said(copy, { pool: bait.id, price: 0.95, volume: 49, liquidity: { usd: 63_700_000 } });
  said(USDC, { pool: I.pools[0].id, price: 1, volume: 2_000_000, liquidity: { usd: 95_000 }, more: I.pairs.get(copy) });
  const fresh = token(addr(0xa4), "FRESH"); pool({ token: fresh, usd: up(0.000004), depth: 20 }); said(fresh, { price: 0.000004, volume: 30, liquidity: { usd: 4_000 } });
  const s = await server(); await s.inkMarket(); await settled(); await skip(30_000); const l = await s.inkMarket(), page = await s.inkTokenMarket(staked);
  near(row(l, staked)?.price, 1_597, 0.02); near(page.row.price, 1_597, 0.02); near(row(l, staked).depth, 11_200, 0.02); near(page.row.depth, 11_200, 0.02);
  near(row(l, thin)?.price, 12.3, 0.02); near((await s.inkTokenMarket(thin)).row.price, 12.3, 0.02);
  assert.equal(row(l, copy), undefined, "a pool that only looks deep, and in which nobody trades, makes no price"); assert.equal(row(l, USDC).depth, 95_000);
  near((await s.inkTokenMarket(copy)).row.depth, 6, 0.02); assert.equal((await s.inkTokenMarket(fresh)).row.depth, 4_000, "of a launch that has just begun it is as DexScreener says");
});

test("a project whose name is its web address is on the list and found by its name; a name that sends people somewhere is not", async () => {
  ink(); const all = busy(5); all.forEach((t) => said(t));
  const real = token(addr(0x91), "INKUBATOR", { name: "Inkubator.Tech" }), stock = token(addr(0x92), "wAMZNx", { name: "Wrapped Amazon.com xStock" }), bait = [token(addr(0x93), "Visit claim-ink.xyz"), token(addr(0x94), "INKDROP", { name: "ink-airdrop.com" })];
  for (const t of [real, stock, ...bait]) { pool({ token: t, usd: (b) => 0.004 * (1 + b / 1e10) }); said(t); }
  const s = await server(); await s.inkMarket(); await settled(); await skip(30_000); const l = await s.inkMarket();
  assert.ok(row(l, real) && row(l, stock)); assert.ok(!bait.some((t) => row(l, t)));
  assert.equal((await s.inkSearch("inkubator"))[0]?.address, real); assert.equal((await s.inkSearch("amazon"))[0]?.address, stock); assert.deepEqual(await s.inkSearch("ink-airdrop"), []);
  // nor is ETH's token form offered as a token, or a copy of it that somebody has made
  const copy = token(addr(0x95), "WETH", { name: "Wrapped Ether" }); pool({ token: copy, usd: 2_000 }); said(copy); await skip(700_000); await s.inkMarket(); await settled(); await skip(30_000); const later = await s.inkMarket();
  assert.ok(row(later, real) && !row(later, copy) && !row(later, WETH)); for (const q of ["weth", "wrapped", "ether"]) assert.ok(!(await s.inkSearch(q)).some((r) => [copy, WETH].includes(r.address)), q); assert.deepEqual(await s.inkSearch(WETH), []); assert.equal((await s.inkSearch("wrapped"))[0]?.address, stock);
});

test("the market cap follows the number of tokens there are", async () => {
  ink(); const all = busy(5); all.forEach((t) => said(t)); const s = await server();
  await s.inkMarket(); near((await s.inkTokenMarket(all[0])).row.cap, 1e6, 0.02);
  I.tokens.get(all[0]).supply = 2.5e9; I.tokens.get(all[1]).supply = 0.5e9;
  await skip(120_000); const page = await s.inkTokenMarket(all[0]); near(page.row.cap, 2.5e6, 0.02); near(page.supply, 2.5e9);
  for (let i = 0; i < 4; i++) { await skip(620_000); await s.inkMarket(); await settled(); }
  await skip(30_000); near(row(await s.inkMarket(), all[1]).cap, 0.5e6, 0.02);
});

test("the very first list of a server that has just started counts the tokens there are now, not those there were when the site was built", async () => {
  ink(); const all = busy(6); all.forEach((t) => said(t)); const s = await server(); // (the site is built here, with a billion of each)
  I.tokens.get(all[0]).supply = 0.8e9; I.tokens.get(all[1]).supply = 1.25e9; I.slow = (q) => (JSON.stringify(q).includes("18160ddd") ? 600 : 120); // (six hundred of them are counted on Ink: that takes longer than the prices)
  const first = await s.inkMarket(); near(row(first, all[0]).cap, 0.8e6, 0.02); near(row(first, all[1]).cap, 1.25e6, 0.02); near(row(first, all[2]).cap, 1e6, 0.02);
});

test("a coin that others are traded against has no volume and no liquidity of its own until all its pools were heard of", async () => {
  ink(); const all = busy(5); all.forEach((t) => said(t)); const side = token(addr(0xc3), "SIDE", { supply: 1e5 }), small = pool({ token: side, coin: USDC, usd: (b) => 12 * (1 + b / 1e10), depth: 5_000 }); said(side, { price: 12 });
  said(USDC, { pool: small.id, price: 1, volume: 1_041, liquidity: { usd: 457 }, more: [{ chainId: "ink", pairAddress: I.pools[0].id, baseToken: { address: WETH }, quoteToken: { address: USDC }, volume: { h24: 1_300_000 }, liquidity: { usd: 521_000 }, priceUsd: "1500" }] });
  I.refuse = (path) => path.startsWith("/token-pairs");
  const s = await server(); await s.inkMarket(); await settled(); await skip(30_000); const l = await s.inkMarket();
  assert.equal(row(l, USDC).volume, null); assert.ok(row(l, USDC).depth > 100_000, `the chain's own figure stands there (${row(l, USDC).depth})`); near(row(l, USDC).price, 1, 0.02); assert.equal(row(l, all[1]).volume, 5_000); assert.equal(l.part, true, "a figure is on its way");
  I.refuse = () => false; await until(async () => { await skip(20_000); await settled(); return row(await s.inkMarket(), USDC).volume > 1_000_000; }, "all its pools are still not asked for", 400_000);
  assert.equal(row(await s.inkMarket(), USDC).depth, 521_000);
});

test("a market cap that its pools could never pay is not shown, the price is", async () => {
  ink(); busy(5).forEach((t) => said(t)); const vast = token(addr(0xc1), "WRAPPED", { supply: 1e8 }), large = token(addr(0xc2), "LARGE", { supply: 1e7 });
  for (const t of [vast, large]) { pool({ token: t, usd: (b) => 1 + b / 1e10, depth: 3_000 }); said(t, { price: 1, volume: 500, liquidity: { usd: 6_000 } }); }
  const s = await server(); await s.inkMarket(); await settled(); await skip(30_000); const l = await s.inkMarket(), page = await s.inkTokenMarket(vast);
  near(row(l, vast).price, 1); assert.equal(row(l, vast).cap, null); near(page.row.price, 1); assert.equal(page.row.cap, null); near(row(l, large).cap, 1e7, 0.02); near((await s.inkTokenMarket(large)).row.cap, 1e7, 0.02);
});

test("nor one that is more than ten thousand times the liquidity shown beside it, whatever the pool holds by its price", async () => {
  ink(); busy(5).forEach((t) => said(t)); const odd = token(addr(0xc3), "ODD", { supply: 1e8 });
  pool({ token: odd, usd: (b) => 1 + b / 1e10, depth: 12_000 }); said(odd, { price: 1, volume: 500, liquidity: { usd: 7_500 } });
  const s = await server(); await s.inkMarket(); await settled(); await skip(30_000); const r = row(await s.inkMarket(), odd), page = (await s.inkTokenMarket(odd)).row;
  near(r.price, 1); near(r.depth, 7_500, 0.02); assert.equal(r.cap, null); assert.equal(page.cap, null);
});

test("a second pool for an older token does not make it a new one", async () => {
  ink({ snapshot: headNow() - 100_000 }); busy(5).forEach((t) => said(t));
  const snap = I.snapshot, one = token(addr(0xa1), "OLDONE"), two = token(addr(0xa2), "NEWONE");
  pool({ token: one, opened: snap + 800, usd: (b) => 0.002 * (1 + b / 1e10) }); pool({ token: one, opened: snap + 40_000, fee: 500, spacing: 10, usd: (b) => 0.002 * (1 + b / 1e10) }); pool({ token: two, opened: snap + 39_000, usd: (b) => 0.002 * (1 + b / 1e10) });
  const s = await server(), r = (await s.inkTokenMarket(one)).row;
  assert.equal(r.born, BORN + snap + 800); assert.ok((await s.inkTokenMarket(two)).row.born > r.born);
});

test("Ink's logs do not answer: the list says that a part is missing, and has the newest tokens soon after they do", async () => {
  ink(); busy(5).forEach((t) => said(t)); const young = token(addr(0xb1), "YOUNG"); pool({ token: young, opened: I.snapshot + 3_000, usd: (b) => 0.002 * (1 + b / 1e10) });
  I.logs = "silent"; const s = await server(); await s.inkMarket(); await skip(40_000); const l = await s.inkMarket();
  assert.ok(l.rows.length >= 5); assert.ok(!row(l, young)); assert.equal(l.part, true, "tokens are missing");
  I.logs = "ok";
  await until(async () => { await skip(10_000); return row(await s.inkMarket(), young); }, "the young token is still missing", 200_000);
});

test("the pools that a token is bought in here are among those its trades are read from, however many deeper ones there are", async () => {
  ink(); busy(5).forEach((t) => said(t));
  const t = token(addr(0xc1), "MANY"), coin = token(addr(0xc2), "COIN"), mine = pool({ token: t, kind: "v2", maker: V2, usd: 0.01, depth: 3_000 });
  pool({ token: coin, kind: "v2", maker: V2, usd: (b) => 2 * (1 + b / 1e10), depth: 60_000 }); said(coin, { volume: 50_000 });
  for (let i = 0; i < 15; i++) pool({ token: t, coin, hooks: addr(0x9000 + i), usd: 0.01, depth: 20_000, coinUsd: 2.013 });
  const m = await (await server()).inkTokenMarket(t);
  assert.ok(m.ways.length > 0); assert.ok(m.markets.length <= 12); assert.ok(m.markets.some((x) => x.at === mine.at), "the pool it is bought in here");
});

/** Tokens with a pool of their own whose price moves, and what DexScreener says is traded in them. */
const shown = (list) => list.map(([a, symbol, volume, depth, back]) => { const t = token(addr(a), symbol); pool({ token: t, depth, usd: (b) => 0.001 * (1 + b / 1e10) }); said(t, { volume }); if (back !== undefined) I.back.set(t, back); return t; });
const questions = () => I.asked.filter((q) => q.method === "eth_simulateV1").length;
/** The list, once a second look at it knows this. */
const listOnce = (s, know) => until(async () => { await settled(); await skip(26_000); const l = await s.inkMarket(); return know(l) ? l : null; }, "the list does not know it", 120_000);
const { sortMarket: inOrder, trapWords } = await X.app("lib/inkpad/market.ts");

test("a token that shows the most trades of the day and pays next to nothing back does not stand on top of the list; one that cannot be judged stays where it is", async () => {
  ink(); const all = busy(12); all.forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 }));
  // (TINY: too much for its pool, and fine with next to nothing: a small pool is no trap. SLY: it leaves the sale of a dollar alone, and
  // keeps nine tenths of fifteen)
  const [trap, shut, away, tiny, sly] = shown([[0xba1, "TOPS", 2_050_000, 300_000, 0.001], [0xba2, "SHUT", 500_000, 40_000, null], [0xba3, "AWAY", 400_000, 40_000, "away"], [0xba4, "TINY", 300_000, 900, (eth) => (eth > 0.0005 ? "empty" : 0.95)], [0xba8, "SLY", 250_000, 40_000, (eth) => (eth > 0.0005 ? 0.099 : 0.994)]]);
  const s = await server(), first = await s.inkMarket(); assert.equal(row(first, trap).back, undefined, "nobody waits for it"); assert.equal(inOrder(first.rows, "volume")[0].address, trap);
  const l = await listOnce(s, (l) => row(l, trap)?.back !== undefined); near(row(l, trap).back, 0.001, 0.02); near(row(l, sly).back, 0.099, 0.02);
  for (const [name, t] of Object.entries({ shut, away, tiny, busy: all[0] })) assert.equal(row(l, t).back, undefined, `${name} is marked`);
  assert.deepEqual(inOrder(l.rows, "volume").slice(0, 3).map((r) => r.address), [shut, away, tiny]); for (const by of ["volume", "new", "top"]) assert.deepEqual(inOrder(l.rows, by).slice(-2).map((r) => r.address).sort(), [trap, sly].sort(), `by ${by}`);
  assert.deepEqual([trapWords(row(l, trap).back).short, trapWords(0.0004).short, trapWords(0.153).short, trapWords(0.023).long], ["Sells for 0.1%", "Sells for nothing", "Sells for 15%", "A test buy and the sale right after it brought back 2.3% of the money."]);
  // an hour later the good ones are left alone; the others are looked at again, and what has changed counts
  await settled(); const before = questions(); I.back.set(trap, 0.9); await skip(3_650_000);
  const later = await listOnce(s, (l) => row(l, trap) && row(l, trap).back === undefined); assert.equal(inOrder(later.rows, "volume")[0].address, trap); await settled(); assert.ok(questions() - before <= 40, `${questions() - before} questions for three tokens`);
});

test("a server that has just started knows from the first list on what the one before it found out, and asks nothing for it", async () => {
  ink(); const all = busy(6); all.forEach((t) => said(t)); const [trap] = shown([[0xba5, "TOPS", 1_390_000, 300_000, 0.001]]);
  const one = await server(); await one.inkMarket(); await listOnce(one, (l) => row(l, trap)?.back !== undefined); await settled(); assert.ok(questions() > 0);
  I.asked = []; const two = await server({ kept: true }), l = await two.inkMarket(); near(row(l, trap).back, 0.001, 0.02); await settled(); assert.equal(questions(), 0);
});

test("after a quiet night the first list of a new server still knows the traps of the evening, and looks at them again at once", async () => {
  ink(); busy(6).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const [trap, was] = shown([[0xba6, "TOPS", 1_390_000, 300_000, 0.001], [0xba7, "WERE", 1_200_000, 200_000, 0.02]]);
  const one = await server(); await one.inkMarket(); await listOnce(one, (l) => row(l, trap)?.back !== undefined && row(l, was)?.back !== undefined); await settled(); await skip(9 * 3_600_000);
  I.back.set(was, 0.96); // (overnight the second one has let go of its tax)
  const two = await server({ kept: true }), l = await two.inkMarket(); near(row(l, trap)?.back, 0.001, 0.02); assert.equal(inOrder(l.rows, "volume").at(-1).back !== undefined, true, "a trap leads the first list of the morning");
  const later = await listOnce(two, (l) => row(l, was)?.back === undefined); near(row(later, trap).back, 0.001, 0.02);
});
test("a mark is looked at again wherever its token stands by now: one that was only heavily taxed in its first minutes, and then fell far down the list, loses it", async () => {
  ink(); const all = busy(60); all.forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const [t] = shown([[0xba8, "TAXED", 95_000, 40_000, 0.1]]);
  const s = await server(); await s.inkMarket(); await listOnce(s, (l) => row(l, t)?.back !== undefined);
  said(t, { volume: 500 }); await skip(1_300_000); await s.inkMarket(); await settled(); I.back.set(t, 0.96); let l = null;
  for (let i = 0; i < 40; i++) { await skip(31_000); l = await s.inkMarket(); await settled(); if (row(l, t)?.back === undefined) break; }
  assert.ok(row(l, t), "it is not in the list any more"); assert.equal(row(l, t).volume, 500); assert.equal(row(l, t).back, undefined, "the mark of its first minutes stayed");
});

test("a trap that stops answering the test keeps its mark, and is not asked about every minute for it", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const [trap] = shown([[0xba9, "HUSH", 1_390_000, 300_000, 0.001]]);
  const s = await server(); await s.inkMarket(); await listOnce(s, (l) => row(l, trap)?.back !== undefined); await settled(); await skip(700_000); I.back.set(trap, "away"); I.asked = [];
  const rounds = []; for (let i = 0; i < 50; i++) { const n = questions(); near(row(await s.inkMarket(), trap)?.back, 0.001, 0.02); await settled(); if (questions() > n) rounds.push(Math.round((i * 31) / 60)); await skip(31_000); }
  assert.ok(rounds.length >= 2 && rounds.length <= 3, `looked at after ${rounds.join(", ")} minutes`);
});

/** From here on the question where all of Ink's pools stand takes four seconds; what one token needs does not. */
const ALL_AT_ONCE = Object.keys(SEL).find((k) => SEL[k] === "extsload"), slowly = () => { I.slow = (q) => (q.method === "eth_call" && q.params[0].data?.startsWith(ALL_AT_ONCE) && q.params[0].data.length > 40 * 64 ? 4_000 : 120); };
/** A server that has been up for a while: its pools are counted, and what the next one begins with is kept. */
const boards = () => [...globalThis.__kept.keys()].filter((k) => k.includes("ink-stand")), inUse = async () => { const s = await server(); await s.inkMarket(); await settled(); await skip(61_000); await s.inkMarket(); await settled(); assert.equal(boards().length, 2, "nothing was kept"); return s; };
const logsRead = () => I.asked.filter((x) => x.method === "eth_getLogs" && [x.q.params[0].topics?.[0]].flat().includes(OPENED.v4)).reduce((n, x) => n + Number(x.q.params[0].toBlock) - Number(x.q.params[0].fromBlock) + 1, 0);

test("a server that has just started while Ink takes seconds to say where all its pools stand: a token's page does not wait for that, has the price of now and the change since yesterday, and the list is read anew all the same", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(60); all.forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); let cut = Infinity;
  const t = token(addr(0xe7), "MOVES"); pool({ token: t, usd: (b) => (b > cut ? 0.003 : 0.001 * (1 + b / 1e10)), depth: 50_000 }); said(t, { volume: 400_000, change: 7 });
  await inUse(); await skip(1_200_000);
  cut = headNow(); const late = token(addr(0xe8), "LATE"); pool({ token: late, opened: headNow() + 1, usd: 0.005, depth: 30_000 }); await skip(60_000);
  slowly(); I.asked = []; const two = await server({ kept: true }), page = await timed(() => two.inkTokenMarket(t));
  assert.ok(page.ms < 2_500, `the page took ${page.ms} ms`); near(page.r.row.price, 0.003); near(page.r.row.change, 200); near(page.r.eth, ETH_USD); assert.equal(page.r.markets.length, 1); assert.equal(page.r.ways.length, 1);
  assert.ok(logsRead() < 6_000, `the logs of ${logsRead()} blocks were read again`);
  near((await two.inkTokenMarket(late)).row.price, 0.005); assert.equal((await two.inkTokenMarket(all[5])).row.volume, 90_000 - 5 * 900);
  const l = await two.inkMarket(); assert.ok([t, late, ...all].every((x) => row(l, x)?.price > 0), "the list lacks a token"); near(row(l, t).change, 200); await settled();
});

test("the first visitor after a quiet night: the token's page is there as soon, with the price of now, and no change that is counted from another time than yesterday", async () => {
  ink(); const all = busy(60); all.forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); let cut = Infinity;
  const t = token(addr(0xe9), "NIGHT"), up = (b) => (b > cut ? 0.004 : 0.001 * (1 + b / 1e10)); pool({ token: t, usd: up, depth: 50_000 }); said(t, { volume: 400_000, change: 7 });
  await inUse(); await skip(600_000); cut = headNow(); await skip(8 * 3_600_000);
  slowly(); const two = await server({ kept: true }), page = await timed(() => two.inkTokenMarket(t));
  assert.ok(page.ms < 3_000, `the page took ${page.ms} ms`); near(page.r.row.price, 0.004); assert.equal(page.r.row.change, 7);
  // (behind the answer a new board is made, and from then on its change is this server's own)
  I.slow = 0; await settled(); await skip(20_000); near((await two.inkTokenMarket(t)).row.change, 300);
});

test("what another server kept is of no use: the first answer is found out as ever", async () => {
  ink(); const all = busy(20); all.forEach((t) => said(t)); await inUse();
  // (the one of this half hour is cut short, the one of these six hours says nothing)
  boards().forEach((k, i) => globalThis.__kept.set(k, i ? deflateRawSync("{}").toString("base64") : globalThis.__kept.get(k).slice(0, 40)));
  const two = await server({ kept: true }), page = await two.inkTokenMarket(all[3]); near(page.row.price, 0.001); assert.equal(page.markets.length, 1); await settled();
});

/** How often all of Ink's pools were read (a question for more places than a page or a list asks for). */
const allRead = (least) => I.asked.filter((x) => x.method === "eth_call" && x.q.params[0].data?.startsWith(ALL_AT_ONCE) && x.q.params[0].data.length > 138 + 64 * least).length;

test("a server that begins with what another one has read shows the same prices and the same liquidity, also where DexScreener names a pool that is as good as empty", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(6).forEach((t) => said(t));
  const up = (usd) => (b) => usd * (1 + b / 1e10), other = { fee: 10_000, spacing: 200 }, staked = token(addr(0xa1), "iETH", { supply: 900 }), thin = token(addr(0xa2), "COLONY", { supply: 200 }), copy = token(addr(0xa3), "USDG", { decimals: 6, supply: 6e8 }), side = token(addr(0xa5), "SIDES");
  const dead = pool({ token: staked, usd: 4_700, depth: 2 }); pool({ token: staked, kind: "solid", maker: VELO, fee: 0, usd: up(1_597), depth: 5_600 }); said(staked, { pool: dead.id, price: 4_743, volume: 0, liquidity: { usd: 837 } });
  const own = pool({ token: thin, coin: USDC, usd: up(12.3), depth: 104 }); pool({ token: thin, coin: USDC, usd: 11.4, depth: 1_620, ...other }); said(thin, { pool: own.id, price: 12.3, volume: 1_469, liquidity: { usd: 503 } });
  const bait = pool({ token: copy, coin: USDC, usd: up(0.95), depth: 3 }); pool({ token: copy, coin: USDC, usd: 0.995, depth: 9_400, ...other }); said(copy, { pool: bait.id, price: 0.95, volume: 49, liquidity: { usd: 63_700_000 } });
  said(USDC, { pool: I.pools[0].id, price: 1, volume: 2_000_000, liquidity: { usd: 95_000 }, more: I.pairs.get(copy) });
  // (two good pools, and a third with four dollars in it that is said to hold a million)
  pool({ token: side, usd: up(0.002), depth: 30_000 }); pool({ token: side, usd: up(0.002), depth: 9_000, ...other }); const odd = pool({ token: side, usd: 0.002, depth: 4, fee: 500, spacing: 10 });
  said(side, { volume: 8_000, liquidity: { usd: 60_000 }, more: [{ chainId: "ink", pairAddress: odd.id, baseToken: { address: side }, volume: { h24: 3 }, liquidity: { usd: 1_000_000 }, priceUsd: "0.002" }] });
  const all = [staked, thin, copy, USDC, side], figures = async (s) => { const l = await s.inkMarket(), of = (r) => r && [r.price, r.depth, r.volume, r.cap]; return Promise.all(all.map(async (x) => ({ list: of(row(l, x)), page: of((await s.inkTokenMarket(x)).row) }))); };
  const one = await inUse(), was = await figures(one); near(was[0].list[0], 1_597, 0.02); near(was[0].list[1], 11_200, 0.02); near(was[1].list[0], 12.3, 0.02); assert.equal(was[2].list, undefined); near(was[4].list[1], 60_000);
  const two = await server({ kept: true }), first = await figures(two); await settled(); await skip(30_000); const then = await figures(two); await settled(); await skip(700_000); await two.inkMarket(); await settled(); const late = await figures(two);
  for (const [i, x] of all.entries()) for (const [how, is] of [["at once", first], ["a moment later", then], ["when it has asked DexScreener itself", late]]) for (const where of ["list", "page"]) {
    const a = was[i][where], b = is[i][where]; assert.equal(!!a, !!b, `${I.tokens.get(x).symbol}, ${where}, ${how}`);
    a?.forEach((v, k) => (v === null || v === undefined ? assert.equal(b[k] ?? null, v ?? null) : assert.ok(b[k] === v || Math.abs(b[k] / v - 1) < 0.001, `${I.tokens.get(x).symbol}, ${where}, ${how}: figure ${k} is ${b[k]} and was ${v}`)));
  }
});

test("strangers open seventy pools for a token within minutes: on a server that has just started its page has the token's own pool, its price and a way to it all the same", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(8).forEach((t) => said(t)); const t = token(addr(0xea), "FLOOD"), own = pool({ token: t, usd: (b) => 0.003 * (1 + b / 1e10), depth: 60_000 }); said(t, { volume: 300_000, pool: own.id, price: 0.003 });
  await inUse(); const from = headNow(); for (let i = 0; i < 70; i++) pool({ token: t, opened: from + 1 + i, fee: 10_000 + i, spacing: 200, usd: 0.09, depth: 40 }); await skip(120_000);
  const s = await server({ kept: true }), page = await s.inkTokenMarket(t); near(page.row.price, 0.003); near(page.markets[0].depth, 60_000); assert.equal(page.markets[0].pool, own.id); assert.equal(BigInt(page.ways[0].hops.at(-1).key.fee), 3_000n); await settled();
});

test("the list on a server that has just started, while Ink takes seconds to say where all its pools stand: it begins with what another one has read, with the prices of now; what was read more than half an hour ago is not good enough for it", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(24); all.forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); let cut = Infinity;
  const t = token(addr(0xeb), "MOVES"); pool({ token: t, usd: (b) => (b > cut ? 0.003 : 0.001 * (1 + b / 1e10)), depth: 50_000 }); said(t, { volume: 400_000, change: 7 });
  await inUse(); await skip(600_000); cut = headNow(); await skip(60_000);
  slowly(); I.asked = []; const two = await server({ kept: true }), l = await timed(() => two.inkMarket()); assert.equal(allRead(30), 0, "all pools were read"); assert.ok(l.ms < 3_900, `the list took ${l.ms} ms`);
  near(row(l.r, t).price, 0.003); near(row(l.r, t).change, 200); assert.ok(all.every((x, i) => row(l.r, x)?.price > 0 && row(l.r, x).volume === 90_000 - i * 900)); await settled();
  // half an hour later that is too old: the next one reads for itself, and keeps it for the others
  const kept = boards().length; await skip(1_900_000); I.asked = []; const three = await server({ kept: true }), l3 = await timed(() => three.inkMarket()); assert.ok(allRead(30) >= 1, "nothing was read"); assert.ok(l3.ms > 3_900); near(row(l3.r, t).price, 0.003); await settled(); assert.ok(boards().length > kept, "what it read was not kept");
});

test("two servers, open for hours: all pools are read once in half an hour, and not by each of them", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(40); all.forEach((t) => said(t)); const one = await inUse(), two = await server({ kept: true }); await two.inkMarket(); await settled(); I.asked = [];
  for (let i = 0; i < 24; i++) { await skip(300_000); for (const s of [one, two]) { await s.inkMarket(); await settled(); } }
  const n = allRead(41); assert.ok(n >= 3 && n <= 5, `in two hours all pools were read ${n} times`); // (now; the question for a day ago is half as long)
  const late = token(addr(0xec), "LATER"); pool({ token: late, opened: headNow() + 1, usd: (b) => 0.004 * (1 + b / 1e10) }); await skip(1_900_000); for (const s of [one, two]) { await s.inkMarket(); await settled(); await skip(30_000); near(row(await s.inkMarket(), late)?.price, 0.004); await settled(); }
});

test("a node names a block whose logs it does not hand out yet: a token launched just then is on the list a minute later all the same", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(6).forEach((t) => said(t)); const s = await inUse(), t = token(addr(0xed), "GAP"); await skip(50_000);
  pool({ token: t, opened: headNow(), usd: (b) => 0.002 * (1 + b / 1e10) }); await skip(9_000); I.lag = 40; I.asked = []; await s.inkMarket(); await settled(); assert.ok(logsRead() > 0, "the logs were not asked for"); I.lag = 0;
  const l = await until(async () => { await skip(20_000); const l = await s.inkMarket(); return row(l, t) ? l : null; }, "it is missing for good", 300_000); near(row(l, t).price, 0.002);
  assert.equal(l.rows.filter((r) => r.address === t).length, 1); assert.equal((await s.inkTokenMarket(t)).markets.length, 1, "its pool is there twice");
});

test("a reading with holes in it is not handed on: the next server looks for itself and has every token", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(20), out = new Set(all.slice(0, 8)); all.forEach((t) => said(t)); I.holes = (p) => out.has(p.token);
  const one = await server(); await one.inkMarket(); await settled(); await skip(61_000); await one.inkMarket(); await settled(); assert.equal(boards().length, 0, "half a reading was kept");
  I.holes = null; const l = await (await server({ kept: true })).inkMarket(); assert.ok(all.every((t) => row(l, t)?.price > 0), "a token is missing"); await settled();
});

test("a node that knows nothing of yesterday: what it makes of that is not handed on, and the server that has it looks again after ten minutes", async () => {
  ink({ snapshot: headNow() - 200_000 }); const all = busy(20); all.forEach((t) => said(t)); const t = token(addr(0xee), "TWICE"), day = headNow() - 40_000; pool({ token: t, usd: (b) => (b > day ? 0.002 : 0.001), depth: 60_000 }); said(t, { change: null });
  I.holes = (_, n) => n < headNow() - 80_000; const one = await server(); await one.inkMarket(); await settled(); await skip(61_000); await one.inkMarket(); await settled(); assert.equal(boards().length, 0, "a reading without yesterday was kept");
  I.holes = null; const two = await server({ kept: true }); near(row(await two.inkMarket(), t).change, 100, 0.01); await settled();
  await skip(700_000); await one.inkMarket(); await settled(); await skip(30_000); near(row(await one.inkMarket(), t).change, 100, 0.01); await settled();
});

test("a server that has slept for three hours: its list comes with the volumes of now, and with the tokens launched meanwhile", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(20); all.forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); const s = await inUse(), from = headNow(); await skip(3 * 3_600_000);
  const late = token(addr(0xef), "MEANWHILE"); pool({ token: late, opened: from + 5_000, usd: (b) => 0.002 * (1 + b / 1e10), depth: 30_000 }); said(late, { volume: 700_000 }); all.forEach((t, i) => said(t, { volume: 50_000 - i * 900 }));
  const l = await s.inkMarket(); assert.equal(row(l, late)?.volume, 700_000); assert.ok(all.every((t, i) => row(l, t)?.volume === 50_000 - i * 900), `volumes: ${JSON.stringify(all.slice(0, 4).map((t) => row(l, t)?.volume))}`); assert.equal(inOrder(l.rows, "volume")[0].address, late); await settled();
});

test("a server that wakes up while Ink does not answer: everybody gets its last list, marked as one that is not whole, and the new one as soon as Ink is back", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(20); all.forEach((t) => said(t, { volume: 90_000 })); const s = await inUse(); await skip(3 * 3_600_000); all.forEach((t) => said(t, { volume: 50_000 })); I.nodes = "silent";
  for (const n of [1, 3]) for (const l of await timed(() => Promise.all(Array.from({ length: n }, () => s.inkMarket()))).then((x) => { assert.ok(x.ms < 12_000, `${x.ms} ms`); return x.r; })) { assert.equal(l.part, true); assert.ok(all.every((t) => row(l, t)?.price > 0), "a token is missing"); }
  I.nodes = "ok"; await skip(60_000); const l = await until(async () => { const l = await s.inkMarket(); await skip(5_000); return row(l, all[3])?.volume === 50_000 ? l : null; }, "the list is still the old one", 120_000); assert.ok(all.every((t) => row(l, t)?.volume === 50_000)); await settled();
});

test("traps launched since the server looked at all pools are marked and stand last within minutes, not with its next look half an hour later; an honest one with a stranger's pool that keeps nearly everything is not", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(6).forEach((t) => said(t)); const s = await inUse(), up = (usd) => (b) => usd * (1 + b / 1e10), at = headNow() + 1;
  const trap = token(addr(0xbe1), "FRESH"), other = token(addr(0xbe2), "FRESHER"), fine = token(addr(0xbe3), "HONEST"), theirs = token(addr(0xbe4), "ELSEWHERE");
  pool({ token: trap, opened: at, usd: up(0.004), depth: 60_000 }); pool({ token: other, coin: USDC, opened: at, usd: up(0.005), depth: 50_000 }); pool({ token: fine, opened: at, usd: up(0.006), depth: 40_000 });
  // (this one is traded on an exchange that nobody here can read; in Uniswap there is only what a stranger has opened)
  pool({ token: theirs, opened: at, hooks: addr(0xdead), usd: up(0.007), depth: 9_000 });
  [[trap, 950_000, 0.001], [other, 900_000, 0.146], [fine, 700_000, 0.97], [theirs, 600_000, 0.0025]].forEach(([t, volume, back]) => { said(t, { volume, ...(t === theirs ? { pool: addr(0x99aa), price: 0.007 } : {}) }); I.back.set(t, back); });
  const from = Date.now(), l = await until(async () => { await skip(26_000); const l = await s.inkMarket(); await settled(); return [trap, other].every((t) => row(l, t)?.back !== undefined) ? l : null; }, "a trap is not marked", 400_000); assert.ok(Date.now() - from < 300_000, `${(Date.now() - from) / 1000} s`);
  near(row(l, trap).back, 0.001, 0.02); near(row(l, other).back, 0.146, 0.02); for (const [name, t] of Object.entries({ fine, theirs })) { assert.ok(row(l, t), `${name} is not on the list`); assert.equal(row(l, t).back, undefined, `${name} is marked`); } assert.deepEqual(inOrder(l.rows, "volume").slice(-2).map((r) => r.address), [trap, other]);
});

test("two hundred and sixty tokens launched in twenty minutes: every one of them is on the list", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(6).forEach((t) => said(t)); const s = await inUse(), from = headNow(), many = Array.from({ length: 260 }, (_, i) => { const t = token(addr(0x6000_0000 + i), `NEW${i}`); pool({ token: t, opened: from + 1 + 4 * i, usd: (b) => 0.002 * (1 + b / 1e10), depth: 5_000 }); return t; });
  await skip(1_100_000); I.asked = []; const l = await until(async () => { await skip(26_000); const l = await s.inkMarket(); return row(l, many.at(-1)) ? l : null; }, "the newest one is missing", 200_000); assert.equal(many.filter((t) => !(row(l, t)?.price > 0)).length, 0, "launches of the last twenty minutes are missing"); await settled(); assert.equal(allRead(300 * 2), 0, "all pools were read for it");
});

test("a server that began with what another one has read: half an hour later its list comes at once, and nobody waits for the next reading", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(24); all.forEach((t) => said(t)); const sleeper = token(addr(0xbe5), "SLEEPER"); let cut = Infinity; pool({ token: sleeper, usd: (b) => (b > cut ? 0.003 : 0.001), depth: 50_000 }); said(sleeper);
  await inUse(); const two = await server({ kept: true }); assert.ok(!row(await two.inkMarket(), sleeper)); await settled(); await skip(900_000); cut = headNow(); await skip(960_000);
  slowly(); const l = await timed(() => two.inkMarket()); assert.ok(l.ms < 1_800, `the list took ${l.ms} ms`); await settled(); await skip(26_000);
  const then = await two.inkMarket(); near(row(then, sleeper)?.price, 0.003); near(row(then, sleeper).change, 200); await settled();
});

test("a token that does not tell the test's wallet what it holds, and one that no node plays: they are left alone for a while, and a server that has just started knows all the others", async () => {
  for (const how of ["mute", "away"]) {
    ink(); const all = busy(6); all.forEach((t) => said(t)); const [odd] = shown([[0xbd1, "ODD", 1_000_000, 50_000, how]]), one = await server(); await one.inkMarket(); await settled();
    const first = questions(); assert.ok(first >= 13, `${first}: everybody was asked about once`); for (let i = 0; i < 5; i++) { await skip(61_000); await one.inkMarket(); await settled(); } assert.equal(questions(), first, `${how}: asked about again every minute`);
    I.asked = []; const two = await server({ kept: true }), l = await two.inkMarket(); await settled(); assert.equal(questions(), 0, `${how}: a new server asked for all of them again`); assert.equal(row(l, odd).back, undefined);
  }
});

test("the very first server after a release: before it has heard where a token is traded, or read all of its pools, no honest token is called a trap", async () => {
  // (as it was with $WSTRAT on 2026-12-25: its real pool was not among those that came with the site as living, and strangers had opened others that keep 39 to 95%)
  ink({ snapshot: headNow() - 60_000 }); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const t = token(addr(0xab7), "LATE"), up = (b) => 0.001 * (1 + b / 1e10), [trap] = shown([[0xab8, "TRAP", 400_000, 90_000, 0.001]]);
  pool({ token: t, fee: 390_000, usd: up, depth: 900 }); const real = pool({ token: t, usd: up, depth: 70_000, living: false }); I.back.set(t, (_, data) => (data.includes(word(390_000)) ? 0.37 : 0.95)); said(t, { volume: 500_000, pool: real.id }); I.dex = "silent";
  const s = await server(); let l; for (let i = 0; i < 30; i++) { if (i === 4) I.dex = "ok"; l = await s.inkMarket(); await settled(); assert.equal(row(l, t)?.back, undefined, `marked as a trap after ${i * 13} s`); await skip(13_000); }
  near(row(l, trap).back, 0.001, 0.02); assert.equal(inOrder(l.rows, "volume")[0].address, t); assert.ok((await s.inkTokenMarket(t)).ways.length >= 2);
});

test("a trap whose maker has emptied the pool that it was traded in is judged by what is left of its market; an honest token whose own pool nobody could read is not", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const up = (b) => 0.001 * (1 + b / 1e10), KEEPS = 800_000;
  // three tokens, each with a second pool that keeps 80% of a trade: the own pool of the first holds $8, that of the second nothing at all; of the third one's no node says anything
  const [low1, none, unread] = [[0xbb1, "LOWS", 8], [0xbb2, "NONE", 0], [0xbb3, "MUTE", 60_000]].map(([a, symbol, depth], i) => {
    const t = token(addr(a), symbol), own = pool({ token: t, usd: up, depth }); pool({ token: t, fee: KEEPS, usd: up, depth: 900 });
    I.back.set(t, (_, data) => (data.includes(word(KEEPS)) ? 0.146 : i === 2 ? 0.96 : 0.001)); said(t, { volume: 900_000 - i * 1_000, pool: own.id, liquidity: { usd: depth } }); if (i === 2) I.holes = (p) => p === own; return t;
  });
  const s = await server(); await s.inkMarket(); await listOnce(s, (l) => !l.part); const l = await listOnce(s, (l) => row(l, low1)?.back !== undefined && row(l, none)?.back !== undefined);
  for (const t of [low1, none]) near(row(l, t).back, 0.146, 0.02);
  assert.equal(row(l, unread)?.back, undefined, "judged by a stranger's pool"); assert.deepEqual(inOrder(l.rows, "volume").slice(-2).map((r) => r.symbol).sort(), ["LOWS", "NONE"]);
});

test("an honest token on an exchange that this site has no way to, and a stranger's pool for it that keeps nearly everything: it is not called a trap, and nobody is sent to a copy of it", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const [trap] = shown([[0xba6, "TOPS", 80_500, 300_000, 0.001]]), up = (b) => 0.001 * (1 + b / 1e10);
  const real = token(addr(0xaa1), "VELOX"), own = pool({ token: real, kind: "slip", maker: SLIP, usd: up, depth: 60_000 }), copy = token(addr(0xaa2), "VELOX"); pool({ token: copy, usd: up, depth: 6_000 }); pool({ token: real, fee: 950_000, usd: 0.001, depth: 1 });
  said(real, { volume: 500_000, pool: own.at }); said(copy, { volume: 900 }); I.back.set(real, 0.0025);
  const s = await server(); await s.inkMarket(); const l = await listOnce(s, (l) => row(l, trap)?.back !== undefined); assert.equal(row(l, real).back, undefined, "anybody could mark it for a dollar"); assert.equal(inOrder(l.rows, "volume")[0].address, real);
  assert.equal((await s.inkTokenMarket(real)).twin, null, "its page sent people to a copy"); assert.equal((await s.inkSearch("velox"))[0].address, real);
});

test("an ordinary token, and six pools with somebody's program in them that look deeper: it is judged by the pool it is traded in, and that one leads its page's ways", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const [trap] = shown([[0xba7, "TOPS", 80_500, 300_000, 0.001]]);
  const t = token(addr(0xab1), "GOOD"), own = pool({ token: t, usd: (b) => 0.001 * (1 + b / 1e10), depth: 20_000 }), looks = Array.from({ length: 6 }, (_, i) => pool({ token: t, hooks: addr(0x9000 + i), fee: 8_388_608, spacing: 1, usd: 0.001, depth: 60_000 })); said(t, { volume: 500_000, pool: own.id });
  I.back.set(t, (_, data) => (looks.some((p) => data.includes(p.hooks.slice(2))) ? 0.01 : 0.97));
  const s = await server(); await s.inkMarket(); const l = await listOnce(s, (l) => row(l, trap)?.back !== undefined), m = await s.inkTokenMarket(t); assert.equal(row(l, t).back, undefined, "six strangers' pools marked it"); assert.equal(inOrder(l.rows, "volume")[0].address, t);
  assert.equal(m.markets[0].pool, own.id); assert.equal(m.ways.length, 6); assert.equal(BigInt(m.ways[0].hops.at(-1).key.hooks), 0n);
});

test("a trap that is launched while the site is open and shows the most trades of the day: marked within about ten minutes, not after an hour", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const s = await server(), look = async () => { await s.inkMarket(); await settled(); }; await look(); await skip(30_000); await look();
  const t = token(addr(0xad1), "WASH"), began = Date.now(); pool({ token: t, opened: headNow() + 1, usd: (b) => 0.001 * (1 + b / 1e10), depth: 30_000 }); I.back.set(t, 0.001); said(t, { volume: 1_400_000 });
  let after = 0; for (let i = 0; i < 40 && !after; i++) { await skip(60_000); await look(); if (row(await s.inkMarket(), t)?.back !== undefined) after = (Date.now() - began) / 60_000; }
  assert.ok(after > 0 && after <= 15, `marked after ${after} minutes`); assert.equal(inOrder((await s.inkMarket()).rows, "volume").at(-1).address, t);
});

test("a token that keeps most of every sale for its first minutes, as a stop for bots: the mark goes about ten minutes after that does", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const [t] = shown([[0xac1, "FRESH", 400_000, 30_000, 0.19]]), s = await server(); await s.inkMarket(); await listOnce(s, (l) => row(l, t)?.back !== undefined);
  I.back.set(t, 0.96); const began = Date.now(); let after = 0; for (let i = 0; i < 40 && !after; i++) { await skip(60_000); await s.inkMarket(); await settled(); if (row(await s.inkMarket(), t)?.back === undefined) after = (Date.now() - began) / 60_000; }
  assert.ok(after > 0 && after <= 15, `the mark went after ${after} minutes`);
});

test("a copy of a known token that is a trap, with more money shown behind it: the search names the real one first, and neither page sends anybody to the copy", async () => {
  ink(); busy(4).forEach((t) => said(t)); const [real, copy] = shown([[0xbb1, "KRAK", 60_000, 60_000], [0xbb2, "KRAK", 2_050_000, 900_000, 0.001]]), s = await server(); await s.inkMarket();
  assert.equal((await s.inkSearch("krak"))[0].address, copy, "(this is what it looked like)"); assert.equal((await s.inkTokenMarket(real)).twin.address, copy);
  await listOnce(s, (l) => row(l, copy)?.back !== undefined); const found = await s.inkSearch("krak"); assert.deepEqual(found.slice(0, 2).map((r) => r.address), [real, copy]); near(found[1].back, 0.001, 0.02);
  assert.equal((await s.inkTokenMarket(real)).twin, null); const page = await s.inkTokenMarket(copy); assert.equal(page.twin.address, real); near(page.row.back, 0.001, 0.02);
});

test("a pool that runs on a program which somebody can replace is known as one; where no node says so it is asked again", async () => {
  ink(); busy(3).forEach((t) => said(t)); const [shell, plainOne, late, none] = [[0xbc1, 0x6e10], [0xbc2, 0x6e20], [0xbc3, 0x6e30], [0xbc4, 0]].map(([a, h]) => { const t = token(addr(a), `P${a}`); pool({ token: t, hooks: addr(h), usd: 0.002 }); said(t); return t; });
  I.inside.set(addr(0x6e10), BigInt(addr(0x77))); I.inside.set(addr(0x6e30), "away"); const s = await server(), loose = async (t) => (await s.inkTokenMarket(t)).markets[0].loose;
  assert.deepEqual([await loose(shell), await loose(plainOne), await loose(late), await loose(none)], [true, undefined, undefined, undefined]);
  I.inside.set(addr(0x6e30), BigInt(addr(0x78))); await skip(61_000); assert.equal(await loose(late), true); const n = I.asked.filter((q) => q.method === "eth_getStorageAt").length; await skip(61_000); await loose(shell); await loose(plainOne); assert.equal(I.asked.filter((q) => q.method === "eth_getStorageAt").length, n, "one answer is enough");
});

// ── The page's side ─────────────────────────────────────────────────────────────────────────────────────────────────────
Object.assign(globalThis.window, { setTimeout, clearTimeout, setInterval, clearInterval }); globalThis.window.location.hash = ""; Object.assign(document, { hidden: false, getElementById: () => null, querySelector: () => null });
/** One hook of the page on its own; `now()`: what it gave last. */
async function hook(file, use) { const M = await X.app(`components/inkpad/${file}.ts`); let last; const h = await X.draw("components/inkpad/__hook.ts", "Hook", { use: () => { last = use(M); return null; } }); return { now: () => last, end: () => X.leave(h), h }; }
const turned = (hidden) => { document.hidden = hidden; document.visibilityState = hidden ? "hidden" : "visible"; document.dispatchEvent(new Event("visibilitychange")); };
/** Another app is in front for so long. */
const awayFor = async (ms) => { turned(true); await skip(ms); turned(false); };
const TOPICS = { v4: "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f", solid: "0xb3e2773606abfd36b5bd91394b3a54d1398336c65005baf7bf7a05efeffaf75b", moved: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" };
let nth = 0;
/** Somebody buys so many tokens of pool `p` for so many of its coin, in block `block`. */
function bought(p, block, { tokens = 1_000, coins = 0.001, who = addr(0x33) } = {}) {
  const first = p.token === p.a, t = big(tokens * 1e6) * 10n ** 12n, c = big(coins * 1e9) * 10n ** 9n, hash = `0x${word(++nth + 0xabc0000)}`, at = { blockNumber: hx(block), blockTimestamp: hx(block + BORN), transactionHash: hash };
  if (p.kind === "solid") I.trades.push({ ...at, address: p.at, logIndex: "0x1", topics: [TOPICS.solid, `0x${word(who)}`, `0x${word(who)}`], data: `0x${(first ? [0n, c, t, 0n] : [c, 0n, 0n, t]).map(word).join("")}` });
  else I.trades.push({ ...at, address: p.maker, logIndex: "0x1", topics: [TOPICS.v4, p.id, `0x${word(who)}`], data: `0x${(first ? [t, -c] : [-c, t]).map(word).join("")}${word(q96(p.root(block)))}${word(1)}${word(0)}${word(3_000)}` });
  I.trades.push({ ...at, address: p.token, logIndex: "0x2", topics: [TOPICS.moved, `0x${word(p.at ?? p.maker)}`, `0x${word(who)}`], data: `0x${word(t)}` });
  return hash;
}
/** What the server says about a token whose pools these are. */
const pageOf = (...pools) => ({ at: Math.floor(Date.now() / 1000), eth: ETH_USD, decimals: 18, supply: 1e9, ways: [], twin: null, row: { address: pools[0].token, symbol: "T", name: "T", born: null },
  markets: pools.map((p) => ({ kind: p.kind === "solid" ? "v2" : p.kind, at: p.at ?? p.maker, ...(p.kind === "v4" ? { id: p.id } : {}), first: p.token === p.a, token: 18, coin: 18, base: p.coin, pool: p.id, depth: 40_000, symbol: "ETH", fee: 3_000, place: "Uniswap v4" })) });
const many = (method) => I.asked.filter((q) => q.method === method).length;

test("back after ten minutes in another app: every trade of that time is in the list, and so are forty that landed in one block", async () => {
  ink(); const t = token(addr(0xd1), "AWAY"), p = pool({ token: t }), m = pageOf(p), first = Array.from({ length: 5 }, (_, i) => bought(p, headNow() - 300 + i * 40));
  const { now, end } = await hook("useInkMarket", (M) => M.useInkPast(m)), has = (l) => l.every((h) => now().rows.some((r) => r.txHash === h));
  await until(() => now()?.since && has(first), "the trades from before");
  await pause(5_000);
  const meanwhile = Array.from({ length: 20 }, (_, i) => bought(p, headNow() + 40 + i * 25)); await awayFor(600_000);
  await until(() => has(meanwhile), () => `${meanwhile.filter((h) => !has([h])).length} of 20 trades are missing`, 40_000);
  const burst = Array.from({ length: 40 }, () => bought(p, headNow() + 3));
  await until(() => has(burst), () => `${burst.filter((h) => !has([h])).length} of 40 trades are missing`, 40_000);
  assert.equal(new Set(now().rows.map((r) => r.txHash)).size, 65); assert.ok(now().rows.every((r, i, l) => !i || l[i - 1].time <= r.time)); end();
});

test("an open page asks Ink one small question every second and a half, and has a new trade within seconds", async () => {
  ink(); const t = token(addr(0xd2), "LOOP"), p = pool({ token: t }), m = pageOf(p).markets, { now, end } = await hook("useInkLive", (M) => M.useInkLive(t, m)), third = async () => { const n = I.asked.length; await pause(20_000); return I.asked.length - n; };
  await pause(4_000); const open = await third();
  assert.ok(open <= 15, `${open} questions in twenty seconds`);
  const h = bought(p, headNow() + 1); const { ms } = await timed(() => until(() => now().rows.some((r) => r.txHash === h), "the new trade")); assert.ok(ms < 6_000, `seen after ${ms} ms`);
  end();
});

test("the wallet's app opened and closed four times leaves one reading of the trades, not five", async () => {
  ink(); const t = token(addr(0xd3), "LOOPS"), p = pool({ token: t }), m = pageOf(p).markets, { end } = await hook("useInkLive", (M) => M.useInkLive(t, m)), logs = async () => { const n = many("eth_getLogs"); await pause(6_000); return many("eth_getLogs") - n; };
  await pause(3_000); const before = await logs();
  I.slow = 2_500; // (each time he leaves while a question is on its way, and is back before its answer)
  for (let i = 0; i < 4; i++) { const n = I.asked.length; await until(() => I.asked.length > n); turned(true); await pause(1_600); turned(false); await pause(50); }
  I.slow = 0; await pause(4_000); const after = await logs();
  assert.ok(after <= before + 2, `${before} questions in six seconds before, ${after} after`); end();
});

test("a pool token's page reads once how it is traded; when a curve closes under the visitor's eyes it is read afresh", async () => {
  ink(); const asked = []; globalThis.__padWays = async (t, again) => { asked.push(again); await pause(250); return [{ via: "x", token: t, n: asked.length }]; };
  let open; const { now, end, h } = await hook("useInkLive", (M) => M.useInkWays(addr(0xd4), open));
  await pause(100); open = true; h.poke(); await pause(600);
  assert.deepEqual(asked, [false], "read twice while the page opens"); assert.equal(now().ways[0].n, 1); end();
  let shut = false; const second = await hook("useInkLive", (M) => M.useInkWays(addr(0xd5), shut)); await pause(400); shut = true; second.h.poke(); await pause(600);
  assert.deepEqual(asked.slice(1), [false, true]); assert.equal(second.now().ways[0].n, 3); second.end();
});

test("the first test trade fails while the visitor is in another app for half a minute: it is played again when he is back", async () => {
  ink(); let n = 0; globalThis.__testWays = async (routes) => { await pause(300); if (!n++) throw new Error("the line broke"); return routes.map((route) => ({ route, buys: true, back: 0.98 })); };
  const p = pool({ token: token(addr(0xd6), "TEST") }), m = { ...pageOf(p), ways: [{ via: "v2", token: addr(0xd6), pair: addr(1), path: [WETH, addr(0xd6)] }] }, { now, end } = await hook("useInkMarket", (M) => M.useInkTrials(m));
  await pause(200); await awayFor(30_000);
  await until(() => now(), "still testing", 20_000); assert.equal(now()[0].back, 0.98); end();
});

test("each way is tried with a trade that fits the pool it leads to: a hundredth of what stands in it, from about a dollar to fifteen", async () => {
  ink(); await skip(3_600_000); const t = addr(0xec), ps = [40_000, 1_000, 30].map((depth, i) => pool({ token: i ? t : token(t, "SIZES"), depth, fee: 3_000 + i })), m = pageOf(...ps), asked = new Map();
  const way = (p) => ({ via: "uni", token: t, hops: [{ v: 4, key: { currency0: p.a, currency1: p.b, fee: p.fee, tickSpacing: p.spacing, hooks: p.hooks } }] });
  m.markets.forEach((x, i) => { x.depth = [40_000, 1_000, 30][i]; }); m.ways = [...ps.map(way), { ...way(ps[0]), house: "calamari" }]; m.eth = 2_500;
  globalThis.__testWays = async (routes, amount) => { for (const r of routes) asked.set(`${r.house ?? ""}${r.hops[0].key.fee}`, Number(amount(r)) / 1e18); return routes.map((route) => ({ route, buys: true, back: 0.98, no: "" })); };
  const { now, end } = await hook("useInkMarket", (M) => M.useInkTrials(m)); await until(() => now(), "the test trades", 20_000); end();
  // (the last one is a pool of the same number at another house, of which nothing is known: next to nothing is tried there)
  assert.deepEqual([...asked], [["3000", 0.01], ["3001", 0.004], ["3002", 0.0005], ["calamari3000", 0.0005]]);
});

test("a way that no node played is asked for again at once: a worse one is not offered in its place for a minute, and no is not said too early", async () => {
  const way = (n) => ({ via: "v2", token: addr(0xe1), router: addr(9), pair: addr(n), path: [WETH, addr(0xe1)] }), ways = [way(1), way(2), way(3)];
  // `back`: what each way brings back, by its place; null: refused. `silent`: which of them no node plays, turn by turn
  const run = async (back, silent, ms = 40_000) => {
    ink(); const turns = [], seen = [], when = []; // (`when`: after how many turns each of `seen` was offered)
    globalThis.__testWays = async (routes) => {
      const n = turns.length, at = routes.map((r) => ways.findIndex((w) => w.pair === r.pair)), heard = at.filter((i) => !silent(n, i));
      turns.push(at.join("")); await pause(100);
      if (!heard.length) throw new Error("The node did not play the trade.");
      return heard.map((i) => ({ route: { ...ways[i] }, buys: back[i] !== null, back: back[i], no: back[i] === null ? "refused" : "" }));
    };
    const m = { ...pageOf(pool({ token: token(addr(0xe1), "WAYS") })), ways }, { now, end } = await hook("useInkMarket", (M) => { const t = M.useInkTrials(m), s = t && t.map((x) => ways.findIndex((w) => w.pair === x.route.pair)).join(""); if (s !== null && s !== seen.at(-1)) { seen.push(s); when.push(turns.length); } return t; });
    await pause(ms); end(); return { turns, seen, when, now: now() };
  };
  // the deepest one is not played at first: the page goes on testing for a second, and then has all of them
  let r = await run([0.9, 0.5, 0.4], (n, i) => n === 0 && i === 0, 5_000);
  assert.deepEqual(r.turns, ["012", "0"]); assert.deepEqual(r.seen, ["012"], "the worse ones were offered first");
  // a smaller one is not played at first: what works is offered at once
  r = await run([0.9, 0.5, 0.4], (n, i) => n === 0 && i === 2, 5_000);
  assert.deepEqual(r.turns, ["012", "2"]); assert.deepEqual(r.seen, ["01", "012"]);
  // the deepest one never answers: another that costs little is offered from the second look on, and the deepest is asked for a few
  // times, then once a minute
  r = await run([0.9, 0.85, 0.4], (n, i) => i === 0, 50_000);
  assert.deepEqual(r.seen, ["12"]); assert.deepEqual(r.when, [2]); assert.ok(r.turns.length >= 5 && r.turns.length <= 7, `${r.turns.length} turns`); assert.deepEqual(r.turns.slice(1), r.turns.slice(1).map(() => "0"));
  // it never answers, and the others keep half of the money: they are not offered before it was asked for in vain six times
  r = await run([0.9, 0.5, 0.4], (n, i) => i === 0, 50_000);
  assert.deepEqual(r.seen, ["12"]); assert.deepEqual(r.when, [6], "a way that keeps half of the money was offered while the good one was still awaited");
  // it answers at the third asking: nobody has been offered less in the meantime
  r = await run([0.9, 0.5, 0.4], (n, i) => n < 2 && i === 0, 12_000);
  assert.deepEqual(r.turns, ["012", "0", "0"]); assert.deepEqual(r.seen, ["012"]); assert.equal(r.now[0].back, 0.9);
  // two of them say no and one says nothing: that is no "no" yet
  r = await run([null, 0.7, null], (n, i) => n < 2 && i === 1, 8_000);
  assert.deepEqual(r.seen, ["012"]); assert.equal(r.now[1].back, 0.7);
});

test("the three hundred past trades of a busy token come with little more than they weigh, and a quiet one takes no more questions than before", async () => {
  ink(); const b = pool({ token: token(addr(0xd7), "BUSY") }), q = pool({ token: token(addr(0xd8), "QUIET") }), head = headNow();
  for (let i = 0; i < 1_000; i++) bought(b, head - i * 28); // two a minute, for eight hours
  let at = await hook("useInkMarket", (M) => M.useInkPast(pageOfOnce(b))); await until(() => at.now()?.rows.length >= 300, "three hundred trades"); await pause(3_000); at.end();
  assert.ok(I.given < 300 * 2 * 1.25, `${I.given / 2} trades were sent for`);
  for (let i = 0; i < 20; i++) bought(q, head - i * 4_000);
  const n = many("eth_getLogs"); I.given = 0; at = await hook("useInkMarket", (M) => M.useInkPast(pageOfOnce(q))); await until(() => at.now()?.rows.length === 20, "the day's twenty trades"); at.end();
  assert.ok(many("eth_getLogs") - n <= 11 * 2 + 8, `${many("eth_getLogs") - n} questions`);
});
const once = new Map(), pageOfOnce = (p) => once.get(p.id) ?? once.set(p.id, pageOf(p)).get(p.id);

/** The site's own routes, as a page asks them. */
const routes = (of) => { I.site = (url) => { const k = Object.keys(of).find((x) => url.pathname.endsWith(x)); return k ? of[k](url) : json({}, 404); }; }, asks = (end) => I.asked.filter((q) => q.path.endsWith(end)).length;
const listed = (address, o = {}) => ({ address, symbol: "T", name: "T", image: null, price: 0.001, change: 1, volume: 5_000, cap: 1e6, depth: 20_000, born: BORN + 1_000, line: "", ...o }), packed = (...r) => r.map(packRow);

test("the trades of a token on Velodrome stand on its page, and its pool's fee is not made up", async () => {
  ink(); busy(3).forEach((t) => said(t)); const t = token(addr(0x83), "SPQR", { supply: 1e6 }), p = pool({ token: t, kind: "solid", maker: VELO, fee: 0, usd: 0.2, depth: 9_000 });
  const m = JSON.parse(JSON.stringify(await (await server()).inkTokenMarket(t))), h = bought(p, headNow() - 100, { tokens: 500, coins: 0.066, who: addr(0x44) });
  const { now, end } = await hook("useInkMarket", (M) => M.useInkPast(m)); await until(() => now()?.since, "its trades"); end();
  const [r] = now().rows; assert.ok(r, "no trade"); assert.deepEqual([r.txHash, r.side, r.tokenAmount, r.trader], [h, "buy", 500, addr(0x44)]); near(r.priceBase, 0.000132); assert.equal(m.markets[0].fee, null);
});

test("the day's volume and trades on a token's page are those of all its pools together", async () => {
  ink(); const [t] = busy(1); said(t, { volume: 40_000, more: [{ pairAddress: addr(0x9a), baseToken: { address: t }, volume: { h24: 30_000 }, liquidity: { usd: 90_000 }, txns: { h24: { buys: 7, sells: 1 } } }, { pairAddress: addr(0x9b), baseToken: { address: addr(0x9c) }, quoteToken: { address: t }, volume: { h24: 1_000 }, txns: { h24: { buys: 2, sells: 0 } }, priceChange: { h24: 99 } }] });
  const { now, end } = await hook("useInkMarket", (M) => M.useDexSaid(t)); const d = await until(() => now(), "what DexScreener says"); end();
  assert.equal(d.volume.h24, 71_000); assert.deepEqual(d.txns.h24, { buys: 12, sells: 7 }); assert.equal(d.liquidity.usd, 90_000); assert.equal(d.priceChange.h24, 1);
});

test("the first look after a quiet night: the list of hours ago is followed by today's within seconds, and a visitor with a wrong clock does not ask for ever", async () => {
  ink(); await skip(3_600_000); const t = addr(0xe5); let n = 0, late = 21_600_000;
  routes({ "/api/ink-market": () => { n++; return json({ at: Date.now() - (n === 1 || late < 0 ? Math.abs(late) : 0), eth: ETH_USD, rows: packed(listed(t, { price: n === 1 ? 0.0021 : 0.0035 })) }); } });
  let at = await hook("useInkMarket", (M) => M.useInkMarket()); await until(() => at.now()?.rows?.[0].price === 0.0021, "the old list");
  const { ms } = await timed(() => until(() => at.now().rows[0].price === 0.0035, "today's prices")); assert.ok(ms < 8_000, `after ${ms} ms`); at.end();
  await skip(3_600_000); late = -21_600_000; n = 1; at = await hook("useInkMarket", (M) => M.useInkMarket()); await pause(16_000); assert.ok(n - 1 <= 4, `${n - 1} questions in sixteen seconds`); at.end();
});

test("a search that the server could not answer is asked again until it is, and an answer of an hour ago is renewed", async () => {
  ink(); await skip(3_600_000); const t = addr(0xe6); let no = 1, price = 0.0021; routes({ "/api/ink-market/search": () => (no-- > 0 ? json({ error: "Ink did not answer." }, 503) : json({ rows: packed(listed(t, { symbol: "INKY", price })) })) });
  let at = await hook("useInkMarket", (M) => M.useInkSearch("inky")); await pause(500); assert.equal(at.now().busy, true, "it says that nothing was found");
  await until(() => at.now().more?.[0]?.price === 0.0021 && !at.now().busy, "the search is not asked again", 15_000); at.end();
  await skip(3_600_000); price = 0.0099; at = await hook("useInkMarket", (M) => M.useInkSearch("inky")); await until(() => at.now().more?.[0]?.price === 0.0099, "the price of an hour ago", 15_000); at.end();
  // a private key, or a recovery phrase, is asked of nobody
  for (const secret of ["7c".repeat(32), `0x${"7C".repeat(32)}`, "abandon ability able about above absent absorb abstract absurd abuse access accident"]) { const n = I.asked.length; at = await hook("useInkMarket", (M) => M.useInkSearch(secret)); await pause(2_000); assert.deepEqual([at.now().busy, at.now().more, I.asked.length - n], [false, null, 0]); at.end(); }
  no = 1e9; at = await hook("useInkMarket", (M) => M.useInkSearch("nothing answers")); await until(() => at.now().failed, "it does not say so", 15_000); assert.equal(at.now().busy, true); at.end();
});

/** What stands in the page's elements with this hook, in their order. */
const hooked = (h, name) => X.all(h).filter((e) => e.type !== "#" && e.props?.[name] !== undefined);
const ownToken = (t, o = {}) => ({ address: t, name: "Own", symbol: "OWN", priceBase: 1e-6, priceUsd: 0.0015, mcapBase: 1_000, mcapUsd: 1.5e6, quote: WETH, quoteSymbol: "ETH", mode: "DIRECT", graduated: true, taxBps: 0, currentTaxBps: 0, creator: addr(0x55), pool: addr(0), progressBps: 10_000, createdAt: BORN + 1_000, spark: [], ...o });

test("the portfolio shows a token that was bought in the terminal, with its value in the total, and one that has left the list since", async () => {
  ink(); await skip(3_600_000); X.setAccount(X.ME); const hkt = token(addr(0xf1), "HKT"), btc = token(addr(0xf2), "kBTC", { decimals: 8 }), gone = token(addr(0xf3), "GONE"), none = token(addr(0xf4), "NONE"), trap = token(addr(0xf5), "TRAP");
  let n = 0; // (the first answer is the list of six hours ago, which does not know HKT yet)
  I.wallet = { [hkt]: 7_500_000n * 10n ** 18n, [btc]: 440_000n, [gone]: 50n * 10n ** 18n, [trap]: 900n * 10n ** 18n }; localStorage.setItem("ink.traded", JSON.stringify([gone]));
  routes({ "/api/wallet": () => json({ address: X.ME, ethBalance: 0.0001, wethBalance: 0, holdings: [], unread: [] }), "/api/tokens": () => json({ tokens: [ownToken(addr(0xf9))] }), "/api/ink-board": () => json({ stats: {} }), "/api/ink-market": () => json({ at: Date.now() - (n ? 0 : 21_600_000), eth: ETH_USD, rows: packed(...(n++ ? [listed(hkt, { symbol: "HKT", name: "HKT", price: 0.0035 })] : []), listed(btc, { symbol: "kBTC", name: "kBTC", price: 67_500 }), listed(none, { symbol: "NONE", name: "NONE" }), listed(trap, { symbol: "TRAP", name: "TRAP", price: 40, back: 0.001 })) }), [gone]: () => json({ row: packed(listed(gone, { symbol: "GONE", name: "GONE", price: 2 }))[0] }) });
  const h = await X.draw("components/inkpad/InkPortfolio.tsx", "InkPortfolio"), total = () => X.say(h, "data-ink-total"), page = () => X.text(X.at(h, "data-ink-portfolio"));
  await until(() => /HKT/.test(page() ?? "") && /GONE/.test(page()), () => `the page says: ${X.text(h).slice(0, 300)}`, 12_000);
  assert.equal(total(), "$26.6K", "a price that nobody is paid counts for nothing"); assert.match(page(), /4 held/); assert.match(page(), /0\.0044/); assert.ok(!/NONE/.test(page())); assert.ok(many("eth_call") <= 3, "one question for all of them, again when the list has a new one"); X.leave(h);
});

test("a wallet that holds more tokens than one answer carries is asked about in halves; a node that is busy is not asked twice", async () => {
  ink(); const all = Array.from({ length: 900 }, (_, i) => token(addr(0xa000 + i), `T${i}`)), M = await X.app("lib/inkpad/held.ts");
  I.wallet = Object.fromEntries(all.map((t, i) => [t, BigInt(i + 1) * 10n ** 18n])); let asked = 0;
  const ask = async (_, [{ data }]) => { asked++; const r = run(data, headNow()); if (r.length > 2 + 2 * 24_576) throw new Error("EVM error: CreateContractSizeLimit"); return r; };
  const held = await M.heldBy(ask, X.ME, all);
  assert.equal(held.length, 900); assert.ok(held.every((h, i) => h.address === all[i] && h.balance === i + 1), "every token with its own balance, in the list's order"); assert.equal(asked, 7);
  I.wallet = { [all[7]]: 5n * 10n ** 18n }; asked = 0;
  assert.deepEqual(await M.heldBy(ask, X.ME, all), [{ address: all[7], balance: 5 }]); assert.equal(asked, 1);
  asked = 0; await assert.rejects(M.heldBy(async () => { asked++; throw new Error("rate limit exceeded"); }, X.ME, all), /rate limit/); assert.equal(asked, 1);
  assert.deepEqual(await M.heldBy(ask, X.ME, []), []); assert.equal(asked, 1);
});

test("one visitor who asks without end is told to wait, on every one of the three routes, and the others are answered", async () => {
  ink(); busy(4).forEach((t) => said(t)); globalThis.__tokens = pack(); const [t] = I.pools.slice(1).map((p) => p.token), from = (ip, url) => new Request(`https://inklauncher.fun${url}`, { headers: { "x-forwarded-for": ip } });
  const list = await X.app("app/api/ink-market/route.ts"), one = await X.app("app/api/ink-market/[address]/route.ts"), find = await X.app("app/api/ink-market/search/route.ts");
  for (const [name, ask, real] of [["list", (ip, i) => list.GET(from(ip, `/api/ink-market?x=${i}`)), 30], ["token", (ip) => one.GET(from(ip, `/api/ink-market/${t}`), { params: Promise.resolve({ address: t }) }), 60], ["search", (ip, i) => find.GET(from(ip, `/api/ink-market/search?q=busy${i % 4}`)), 60]]) {
    const all = await Promise.all(Array.from({ length: 150 }, (_, i) => ask("9.9.9.9", i))), ok = all.filter((r) => r.status === 200).length;
    assert.ok(ok < 150, `${name}: 150 questions in a second, all answered`); assert.ok(ok >= real, `${name}: only ${ok}`); assert.ok(all.every((r) => r.status === 200 || (r.status === 429 && /no-store/.test(r.headers.get("cache-control")))));
    assert.equal((await ask("8.8.8.8", 1)).status, 200, `${name}: somebody else`);
  }
  await settled();
});

test("the page of WETH says what it is", async () => {
  ink(); const h = await X.draw("components/inkpad/InkAnyToken.tsx", "InkAnyToken", { address: WETH }); await pause(3_000);
  assert.match(X.text(h), /ETHThis is what you pay with here\./); assert.ok(!/weth|wrap/i.test(X.text(h))); assert.ok(!/no token/i.test(X.text(h))); assert.deepEqual(I.asked.map((q) => `${q.host}${q.path} ${q.method ?? ""}`), []); X.leave(h);
});

test("a token whose pools here keep most of every trade: buying is off, with what the test lost and where it is really traded, and what somebody holds can still be sold", async () => {
  const drawn = async (t, back, main, loose) => { // `back`: what each of its ways leaves of the money; `main`: whether the first of them is its main pool; `loose`: its program can be replaced
    ink(); await skip(3_600_000); const real = pool({ token: token(t, "TRAP") }), mine = back.map((_, i) => pool({ token: t, fee: 850_000 + i, spacing: 8_500 })), way = (p) => ({ via: "uni", token: t, hops: [{ v: 4, key: { currency0: p.a, currency1: p.b, fee: p.fee, tickSpacing: p.spacing, hooks: p.hooks } }] });
    const m = pageOf(main ? mine[0] : real); m.markets[0].place = main ? "Uniswap v4" : "Calamari"; if (loose) m.markets[0].loose = true; m.ways = mine.map(way);
    routes({ [t]: () => json({ ...m, at: Date.now(), row: packed(listed(t))[0] }) });
    globalThis.__testWays = async (all) => all.map((route) => ({ route, buys: true, back: back[mine.findIndex((p) => p.fee === route.hops[0].key.fee)], no: "" }));
    const h = await X.draw("components/inkpad/InkAnyToken.tsx", "InkAnyToken", { address: t }), box = () => X.all(h).find((e) => e.props?.ways !== undefined && e.props?.stirBps !== undefined)?.props;
    await until(() => box()?.ways, () => `the test trades: ${X.text(h).slice(0, 200)}`, 30_000); const b = box(), said = X.text(h); X.leave(h);
    return { off: b.closed, fees: b.ways.map((w) => w.hops[0].key.fee - 850_000), main: b.main, back: b.back(b.ways[0]), said };
  };
  let r = await drawn(addr(0xe7), [0.0223, 0.0113], false);
  assert.equal(r.off, "A test buy and the sale right after it lost 98% of the money, so buying is off here. It is traded on Calamari, which this page cannot reach."); assert.deepEqual(r.fees, [0, 1], "the way out stays, for a sale"); assert.equal(r.main.place, "Calamari"); assert.equal(r.back, 0.0223); assert.doesNotMatch(r.said, /That is what a buy and a sale/);
  r = await drawn(addr(0xe8), [0.001], true); assert.equal(r.off, "A test buy and the sale right after it lost more than 99% of the money, so buying is off here.", "its main pool is this very one: there is no better place to name"); assert.match(r.said, /Fees per tradeAbout 96\.5%/); assert.doesNotMatch(r.said, /Pool fee|Pool program/);
  // a good pool beside a bad one: the good one alone is offered
  r = await drawn(addr(0xe9), [0.0223, 0.97], false); assert.equal(r.off, ""); assert.deepEqual(r.fees, [1]);
  // (the pool states 0.3%: right where the test paid about that, and not the whole of it where its program or the token takes more)
  r = await drawn(addr(0xea), [0.985], true); assert.match(r.said, /Pool fee0\.3%/); r = await drawn(addr(0xeb), [0.94], true, true); assert.match(r.said, /Fees per tradeAbout 2\.7%/); assert.match(r.said, /Pool programCan be replaced/);
});

test("small amounts stand in the list of trades as they are, not as 0", async () => {
  const row = (tokens) => ({ key: String(tokens), time: 1, side: "buy", tokens, base: 0.1, trader: addr(1), txHash: "0x1" }), h = await X.draw("components/inkpad/InkTape.tsx", "InkTape", { rows: [0.004442, 0.0000071, 3.14159, 1_234_567].map(row), symbol: "kBTC", worth: () => "$300", txUrl: () => null, whoUrl: () => null });
  assert.deepEqual(X.all(h).filter((e) => e.type === "td" && e.props["data-c"] === "amount").map((e) => X.text(e)), ["0.004442 kBTC", "0.0\u208571 kBTC", "3.14 kBTC", "1.23M kBTC"]); X.leave(h);
});

test("a wallet is written one way in the list of trades, whether its trade came out of a receipt or from the site's list", async () => {
  const W = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", row = (trader, i) => ({ key: `k${i}`, time: 1, side: "buy", tokens: 1, base: 0.1, trader, txHash: `0x${i}` });
  const h = await X.draw("components/inkpad/InkTape.tsx", "InkTape", { rows: [W.toLowerCase(), W, "", "0x12"].map(row), symbol: "DROP", worth: () => "$300", me: W, txUrl: () => null, whoUrl: () => null });
  assert.deepEqual(X.all(h).filter((e) => e.type === "td" && e.props["data-c"] === "who").map((e) => X.text(e)), ["0x7099…79C8You", "0x7099…79C8You", "-", "0x12…0x12"]); X.leave(h);
});

/** The screen the page stands on: a wide one has the terminal's list beside the token, on a phone it is folded away. */
const screen = (wide) => { window.matchMedia = () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }); };

test("while something is searched for none of the three orders is lit, and pressing one puts what was found in that order", async () => {
  ink(); await skip(3_600_000); const [x, y, z] = [0xa01, 0xa02, 0xa03].map(addr);
  routes({ "/api/tokens": () => json({ tokens: [] }), "/api/ink-board": () => json({ stats: {} }), "/api/ink-market/search": () => json({ error: "Ink did not answer." }, 503), "/api/ink-market": () => json({ at: Date.now(), eth: ETH_USD, rows: packed(listed(x, { symbol: "AINK", depth: 90_000, volume: 10, born: BORN + 9_000 }), listed(y, { symbol: "BINK", depth: 9_000, volume: 1.4e6, born: BORN + 5_000 }), listed(z, { symbol: "CINK", depth: 30_000, volume: 500, born: BORN + 20_000 })) }) });
  screen(true); const h = await X.draw("components/inkpad/InkTerminal.tsx", "InkTerminal"), rows = () => hooked(h, "data-ink-term-row").map((e) => e.props["data-ink-term-row"]), lit = () => X.all(h).filter((e) => e.type === "button" && e.props["aria-pressed"] === true && /^(Volume|New|Market cap)$/.test(X.text(e))).map((e) => X.text(e));
  await until(() => rows().length >= 3, "the list"); assert.deepEqual([lit(), rows()], [["Volume"], [y, z, x]]);
  await X.type(h, "data-ink-term-search", "ink"); await pause(100); assert.deepEqual([lit(), rows()], [[], [x, z, y]]);
  await X.press(h, "Volume", 50); assert.deepEqual([lit(), rows()], [["Volume"], [y, z, x]]); await X.press(h, "New", 50); assert.deepEqual([lit(), rows()], [["New"], [z, x, y]]);
  await until(() => /The search could not be read just now\. Retrying\./.test(X.text(h)), "it does not say that the search failed", 15_000);
  await X.type(h, "data-ink-term-search", ""); await pause(100); assert.deepEqual([lit(), rows()], [["Volume"], [y, z, x]]); X.leave(h); screen(false);
});

test("a trap in the terminal: it stands at the end in every order with what its sale pays, and is not the token that opens by itself", async () => {
  ink(); await skip(3_600_000); const [x, y, z] = [0xa01, 0xa02, 0xa03].map(addr);
  routes({ "/api/tokens": () => json({ tokens: [] }), "/api/ink-board": () => json({ stats: {} }), "/api/ink-market/search": () => json({ rows: [] }), "/api/ink-market": () => json({ at: Date.now(), eth: ETH_USD, rows: packed(listed(x, { symbol: "WINK", depth: 900_000, volume: 2.05e6, cap: 9e8, born: BORN + 90_000, back: 0.00104 }), listed(y, { symbol: "BINK", depth: 9_000, volume: 1.4e6, born: BORN + 5_000 }), listed(z, { symbol: "CINK", depth: 30_000, volume: 500, born: BORN + 20_000 })) }) });
  screen(true); const h = await X.draw("components/inkpad/InkTerminal.tsx", "InkTerminal"), rows = () => hooked(h, "data-ink-term-row").map((e) => e.props["data-ink-term-row"]), line = (a) => X.text(hooked(h, "data-ink-term-row").find((e) => e.props["data-ink-term-row"] === a));
  await until(() => rows().length >= 3, "the list"); assert.deepEqual(rows(), [y, z, x]); await until(() => hooked(h, "data-ink-terminal")[0]?.props["data-ink-terminal"] === y, "the first good token opens", 30_000);
  assert.match(line(x), /Sells for 0\.1%/); assert.doesNotMatch(line(x), /Vol/); assert.match(line(y), /Vol \$1\.4M/); assert.equal(hooked(h, "data-ink-trap")[0].props.title, "A test buy and the sale right after it brought back 0.1% of the money.");
  await X.press(h, "New", 50); assert.deepEqual(rows(), [z, y, x]); await X.press(h, "Market cap", 50); assert.equal(rows().at(-1), x);
  await X.type(h, "data-ink-term-search", "ink"); await pause(100); assert.deepEqual(rows(), [z, y, x], "the search does not go by the money it shows"); X.leave(h); screen(false);
});

test("on a phone the folded list has no rows while the page loads: they are there once it is opened, and gone when it is folded again", async () => {
  ink(); await skip(3_600_000); const [x, y, z] = [0xa01, 0xa02, 0xa03].map(addr);
  routes({ "/api/tokens": () => json({ tokens: [] }), "/api/ink-board": () => json({ stats: {} }), "/api/ink-market/search": () => json({ error: "Ink did not answer." }, 503), "/api/ink-market": () => json({ at: Date.now(), eth: ETH_USD, rows: packed(listed(x, { symbol: "AINK", depth: 90_000, volume: 10, born: BORN + 9_000 }), listed(y, { symbol: "BINK", depth: 9_000, volume: 1.4e6, born: BORN + 5_000 }), listed(z, { symbol: "CINK", depth: 30_000, volume: 500, born: BORN + 20_000 })) }) });
  screen(false); const h = await X.draw("components/inkpad/InkTerminal.tsx", "InkTerminal"), rows = () => hooked(h, "data-ink-term-row").length;
  await until(() => hooked(h, "data-ink-terminal")[0]?.props["data-ink-terminal"] === y, "the most traded token is open", 30_000); assert.equal(rows(), 0);
  await X.press(h, "data-ink-term-toggle", 50); assert.equal(rows(), 3); assert.match(X.text(h), /Hide list/);
  await X.press(h, "data-ink-term-toggle", 50); assert.equal(rows(), 0); assert.doesNotMatch(X.text(h), /No token/); X.leave(h);
});

test("the site is asked for its lists and for an open token once in half a minute, the CDN holds each for as long, and what failed is asked for again within seconds", async () => {
  ink(); await skip(3_600_000); busy(4).forEach((t) => said(t)); globalThis.__tokens = pack(); const t = I.pools.at(-1).token, held = async (r) => /s-maxage=(\d+)/.exec((await r).headers.get("cache-control"))?.[1], req = new Request("https://inklauncher.fun/", { headers: { "x-forwarded-for": "7.7.7.7" } });
  const all = { "/api/tokens": () => json({ tokens: [] }), "/api/ink-board": () => json({ stats: {} }), "/api/ink-market": () => json({ at: Date.now(), eth: ETH_USD, rows: [] }), [t]: () => json({ ...pageOf(I.pools.at(-1)), at: Date.now(), row: packed(listed(t))[0] }) }; routes(all);
  const T = await X.app("components/inkpad/InkToken"), { end } = await hook("useInkMarket", (M) => [T.useInkTokens(), M.useInkMarket(), M.useInkTokenMarket(t)]);
  await pause(1_000); await skip(25_500); assert.deepEqual(Object.keys(all).map(asks), [1, 1, 1, 1]); end();
  const one = await X.app("app/api/ink-market/[address]/route.ts"), list = await X.app("app/api/ink-market/route.ts"); await list.GET(req); await settled(); await skip(30_000); await until(async () => { await pause(3_000); return (await held(list.GET(req))) === "25"; }, "the list", 60_000);
  assert.equal(await held(one.GET(req, { params: Promise.resolve({ address: t }) })), "25");
  await skip(3_600_000); let no = 1, n = 0; routes({ ...all, "/api/ink-market": () => { n++; return no-- > 0 ? json({ error: "Ink did not answer." }, 503) : json({ at: Date.now(), eth: ETH_USD, rows: packed(listed(t)) }); } });
  const next = await hook("useInkMarket", (M) => M.useInkMarket()); await until(() => n > 0); const { ms } = await timed(() => until(() => next.now().rows?.length === 1, "the list after a failure", 90_000)); assert.ok(ms < 9_000, `after ${ms} ms`); next.end();
});

test("on the page of a token launched here a trade counts as soon as it lands: the visitor's own out of his receipt, anybody else's a moment later, with the figures behind it", async () => {
  ink(); await skip(3_600_000); const t = token(addr(0xf8), "OWN"), p = pool({ token: t, usd: 0.0015 }); X.setAccount(X.ME);
  globalThis.__padWays = async () => [{ via: "uni", token: t, hops: [{ v: 4, key: { currency0: p.a, currency1: p.b, fee: p.fee, tickSpacing: p.spacing, hooks: p.hooks } }] }];
  const old = Array.from({ length: 3 }, (_, i) => ({ time: Math.floor(Date.now() / 1000) - 5_000 + i, side: "buy", priceBase: 1e-6, baseAmount: 0.001, tokenAmount: 1_000, trader: addr(0x33), txHash: `0x${word(i + 1)}`, venue: "pool" }));
  routes({ "/trades": () => json({ trades: old, total: 500 }), "/market": () => json({ market: { quoteUsd: ETH_USD, volume24hUsd: 100, volume24hBase: 0.1, liquidityUsd: 9_000, liquidityBase: 6, holders: 12, topHolders: [], buys24h: 3, sells24h: 0 } }), [`/api/token/${t}`]: () => json({ token: ownToken(t) }) });
  const h = await X.draw("components/inkpad/InkTokenPage.tsx", "InkTokenPage", { address: t }), trades = () => /Trades ([\d,.K]+)/.exec(X.text(X.at(h, "data-ink-tape-tab", "trades")))?.[1], page = `/api/token/${t}`;
  await until(() => trades() === "500", () => X.text(h).slice(0, 300), 30_000); const n = asks(page); await pause(16_000); assert.equal(asks(page) - n, 0, "asked while nothing happens");
  bought(p, headNow() + 1); await until(() => trades() === "501", () => `${trades()} trades`, 6_000); await until(() => asks(page) > n, "the figures behind it", 13_000);
  const box = X.all(h).find((e) => e.props?.onDone && e.props.ways !== undefined), hash = bought(p, headNow(), { who: X.ME, tokens: 77 }); box.props.onDone({ hash, who: X.ME, time: Math.floor(Date.now() / 1000), receipt: { to: addr(0x99), logs: I.trades.filter((l) => l.transactionHash === hash) } }); await pause(100);
  assert.equal(trades(), "502"); assert.match(X.text(h), /77 OWN/); X.leave(h);
});

test("while a token's history cannot be read, its page lists the trades it knows of: the visitor's own out of the receipt, and says that the rest is still being read", async () => {
  ink(); await skip(3_600_000); const t = token(addr(0xf9), "OWN"), p = pool({ token: t, usd: 0.0015 }); X.setAccount(X.ME); let deaf = true;
  globalThis.__padWays = async () => [{ via: "uni", token: t, hops: [{ v: 4, key: { currency0: p.a, currency1: p.b, fee: p.fee, tickSpacing: p.spacing, hooks: p.hooks } }] }];
  const old = [{ time: Math.floor(Date.now() / 1000) - 5_000, side: "sell", priceBase: 1e-6, baseAmount: 0.001, tokenAmount: 1_234, trader: addr(0x33), txHash: `0x${word(9)}`, venue: "pool" }];
  routes({ "/trades": () => (deaf ? json({ error: "Ink did not answer." }, 503) : json({ trades: old, total: 1 })), "/market": () => json({ market: { quoteUsd: ETH_USD, volume24hUsd: 100, volume24hBase: 0.1, liquidityUsd: 9_000, liquidityBase: 6, holders: 12, topHolders: [], buys24h: 3, sells24h: 0 } }), [`/api/token/${t}`]: () => json({ token: ownToken(t) }) });
  const h = await X.draw("components/inkpad/InkTokenPage.tsx", "InkTokenPage", { address: t }), box = () => X.all(h).find((e) => e.props?.onDone && e.props.ways !== undefined);
  // (its pools are known: before that nobody can trade here)
  await until(() => box()?.props.ways?.length && /history could not be read just now/.test(X.text(h)), () => X.text(h).slice(-400), 30_000); assert.doesNotMatch(X.text(h), /Reading history/);
  const hash = bought(p, headNow(), { who: X.ME, tokens: 77 }); box().props.onDone({ hash, who: X.ME, time: Math.floor(Date.now() / 1000), receipt: { to: addr(0x99), logs: I.trades.filter((l) => l.transactionHash === hash) } }); await pause(100);
  assert.match(X.text(h), /77 OWN/); assert.match(X.text(h), /Reading history/); assert.doesNotMatch(X.text(h), /could not be read just now|No trade has landed/);
  deaf = false; await until(() => /1\.23K OWN|1,234 OWN/.test(X.text(h)), () => X.text(h).slice(-500), 60_000); assert.match(X.text(h), /77 OWN/); assert.doesNotMatch(X.text(h), /Reading history/); X.leave(h);
});

test("the four tokens from before $INKLAUNCH stand on no list; who asks for one by its address, holds it or launched it still finds it", async () => {
  ink(); await skip(3_600_000); const OLD = ["0x99C7A1C652Ee73379b0292318603de5636187743", "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", "0x432736fBdE322595f8CbAfa9EC4947aD96611d1B", "0xd4F06E0bba99C5a8BE3FC1019Ac416507DD9759E"], NEW = "0x17057D3237Fb4848aF4b5822300b90eb253f7beF", x = addr(0xa01), told = listed(low(OLD[0]), { symbol: "launcher", depth: 900_000, volume: 9e6, born: BORN + 9_000 });
  const mine = [...OLD, NEW].map((a, i) => ownToken(a, { name: `Launcher ${i}`, symbol: `LAUNCH${i}`, creator: X.ME, mode: "V3LP", createdAt: BORN + 1_000 + i }));
  routes({ "/api/tokens": () => json({ tokens: mine }), "/api/ink-board": () => json({ stats: {} }), "/api/ink-market/search": () => json({ rows: packed(told) }), "/api/ink-market": () => json({ at: Date.now(), eth: ETH_USD, rows: packed(told, listed(x, { symbol: "LAUNCHX", depth: 90_000, volume: 10, born: BORN + 9_000 })) }) });
  X.setAccount(X.ME); screen(true); const links = (h) => [...new Set(X.all(h).map((e) => /\/token\/(0x[0-9a-fA-F]{40})/.exec(e.props?.href ?? "")?.[1]).filter(Boolean).map(low))].sort(), all = mine.map((t) => low(t.address)).sort();
  for (const [file, name, props] of [["InkTicker", "InkTicker", {}], ["InkDiscover", "InkDiscover", {}], ["InkPick", "InkPick", { title: "Pick a token", href: (a) => `/ink/token/${a}` }]]) { const h = await X.draw(`components/inkpad/${file}.tsx`, name, props); await until(() => links(h).length, name); assert.deepEqual(links(h), [low(NEW)], name); X.leave(h); }
  const yours = await X.draw("components/inkpad/InkDeployer.tsx", "InkYours"); await until(() => links(yours).length, "your launches"); assert.deepEqual(links(yours), all); X.leave(yours);
  const own = await X.draw("components/inkpad/InkPick.tsx", "InkPick", { title: "Your launches", every: true, href: (a) => `/ink/token/${a}` }); await until(() => links(own).length, "his own in the Bundler"); assert.deepEqual(links(own), all); X.leave(own);
  // (what the browser still has at first is the list of the test before: the terminal is opened again once it has this one)
  const was = await X.draw("components/inkpad/InkTerminal.tsx", "InkTerminal"); await until(() => hooked(was, "data-ink-term-row").some((e) => e.props["data-ink-term-row"] === x), "this test's list", 30_000); X.leave(was);
  const h = await X.draw("components/inkpad/InkTerminal.tsx", "InkTerminal"), rows = () => hooked(h, "data-ink-term-row").map((e) => low(e.props["data-ink-term-row"])), open = () => hooked(h, "data-ink-terminal")[0]?.props["data-ink-terminal"];
  await until(() => open() !== "none" && [...rows()].sort().join() === [low(NEW), x].sort().join(), () => `the terminal's list: ${rows().join()}`, 30_000); assert.equal(open(), x, "the most traded one of all is a hidden one, and is not opened by itself either");
  await X.press(h, "Launched here", 50); assert.deepEqual(rows(), [x, low(NEW)], "the open one stands on top of every list"); await X.type(h, "data-ink-term-search", "launch"); await pause(400); assert.deepEqual(rows(), [low(NEW)]); await X.press(h, "All of Ink", 50); await pause(400); assert.ok(!rows().some((a) => OLD.map(low).includes(a)), rows().join());
  // (an address is pasted as the explorers write it, and the list has it in the same letters: found all the same)
  await X.type(h, "data-ink-term-search", NEW); await until(() => rows().join() === low(NEW), () => `the token's own address finds ${rows().length} rows`, 5_000); await X.type(h, "data-ink-term-search", low(NEW).slice(0, 12)); await until(() => rows().join() === low(NEW), "the beginning of it", 5_000);
  await X.type(h, "data-ink-term-search", OLD[0]); await until(() => rows().includes(low(OLD[0])), "it is found by its address"); assert.deepEqual(rows(), [low(OLD[0])]); X.leave(h); screen(false);
});
