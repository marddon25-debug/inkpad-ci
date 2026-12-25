// A made-up Ink for the tests of INK's lists, prices, charts and past trades (inkpad-second-market*.test.mjs): the server's own modules and
// the page's own hooks play on it (its pools, its logs, a DexScreener that answers as it is told); nothing leaves the process. The clock and
// the small React are those of inkpad-launchfix-world.mjs (ten seconds go by in one).
import assert from "node:assert/strict";
import { after, afterEach } from "node:test";
import { register } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { deflateRawSync, inflateRawSync } from "node:zlib";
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

/** Tokens with a pool of their own whose price moves, and what DexScreener says is traded in them. */
const shown = (list) => list.map(([a, symbol, volume, depth, back]) => { const t = token(addr(a), symbol); pool({ token: t, depth, usd: (b) => 0.001 * (1 + b / 1e10) }); said(t, { volume }); if (back !== undefined) I.back.set(t, back); return t; });
const questions = () => I.asked.filter((q) => q.method === "eth_simulateV1").length;
/** The list, once a second look at it knows this. */
const listOnce = (s, know) => until(async () => { await settled(); await skip(26_000); const l = await s.inkMarket(); return know(l) ? l : null; }, "the list does not know it", 120_000);
const { sortMarket: inOrder, trapWords } = await X.app("lib/inkpad/market.ts");
/** From here on the question where all of Ink's pools stand takes four seconds; what one token needs does not. */
const ALL_AT_ONCE = Object.keys(SEL).find((k) => SEL[k] === "extsload"), slowly = () => { I.slow = (q) => (q.method === "eth_call" && q.params[0].data?.startsWith(ALL_AT_ONCE) && q.params[0].data.length > 40 * 64 ? 4_000 : 120); };
/** A server that has been up for a while: its pools are counted, and what the next one begins with is kept. */
const boards = () => [...globalThis.__kept.keys()].filter((k) => k.includes("ink-stand")), inUse = async () => { const s = await server(); await s.inkMarket(); await settled(); await skip(61_000); await s.inkMarket(); await settled(); assert.equal(boards().length, 2, "nothing was kept"); return s; };
const logsRead = () => I.asked.filter((x) => x.method === "eth_getLogs" && [x.q.params[0].topics?.[0]].flat().includes(OPENED.v4)).reduce((n, x) => n + Number(x.q.params[0].toBlock) - Number(x.q.params[0].fromBlock) + 1, 0);
/** How often all of Ink's pools were read (a question for more places than a page or a list asks for). */
const allRead = (least) => I.asked.filter((x) => x.host.startsWith("rpc-gel") && x.method === "eth_call" && x.q.params[0].data?.startsWith(ALL_AT_ONCE) && x.q.params[0].data.length > 138 + 64 * least).length;
/** When the newest of the readings that were kept for others was made. Until a moment of the made-up clock. A price that goes up a little with every block. */
const lastRead = () => Math.max(...boards().map((k) => JSON.parse(inflateRawSync(Buffer.from(globalThis.__kept.get(k), "base64")).toString("utf8")).at)), till = async (t) => { if (t > Date.now() + 2_050) await skip(t - Date.now() - 2_000); else if (t > Date.now()) await pause(t - Date.now()); }, up = (usd) => (b) => usd * (1 + b / 1e10);
/** For so many minutes the lists of these servers are looked at in turn: how many minutes after `from` one of the tokens was missing for the last time. */
async function missing(servers, tokens, from, minutes) {
  let last = 0;
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await skip(26_000)) { for (const s of servers) { const there = new Set((await s.inkMarket()).rows.map((r) => r.address)); if (tokens.some((t) => !there.has(t))) last = Date.now() - from; } await settled(); }
  return last / 60_000;
}
export { X, V, js, packRow, pause, skip, until, low, hx, word, addr, json, ETH, WETH, USDC, HUB, MULTI, MAIN, COPY, V2, VELO, SLIP, DAY, BORN, headNow, ETH_USD, idOf, SEL, I, ink, decimals, token, worthOf, pool, OPENED, big, q96, never, run, pack, said, cold, server, timed, row, near, busy, settled, shown, questions, listOnce, inOrder, trapWords, ALL_AT_ONCE, slowly, boards, inUse, logsRead, allRead, lastRead, till, up, missing };
