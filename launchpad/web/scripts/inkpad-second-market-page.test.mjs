// INK's charts, past trades and lists as its pages show them: each test is named after what a person would see. The page's own hooks play on the
// made-up Ink of inkpad-second-market-world.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { X, packRow, pause, skip, until, low, hx, word, addr, json, WETH, VELO, BORN, headNow, ETH_USD, I, ink, token, pool, big, q96, said, server, timed, row, near, busy, settled, run, pack } from "./inkpad-second-market-world.mjs";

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
  const way = (n) => ({ via: "v2", token: addr(0xe1), router: addr(9), pair: addr(n), path: [WETH, addr(0xe1)] }), all = [way(1), way(2), way(3)];
  // `back`: what each way brings back, by its place; null: refused. `silent`: which of them no node plays, turn by turn
  const run = async (back, silent, ms = 40_000, ways = all) => {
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
  // that other one leads into next to nothing beside it: it may be bait, and is not offered before the deepest was asked for in vain six times
  r = await run([0.9, 0.85, 0.4], (n, i) => i === 0, 50_000, [way(1), { via: "uni", token: addr(0xe1), pair: addr(2), hops: [{ v: 3, pool: addr(2), a: WETH, b: addr(0xe1), fee: 10_000 }], slight: true }, way(3)]);
  assert.deepEqual(r.seen, ["12"]); assert.deepEqual(r.when, [6], "a small pool was offered while nobody knew what the token's own one keeps");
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

test("a token whose own pool keeps nearly everything, and small pools beside it that give most back: buying is off all the same, and who holds it can sell in any of them", async () => {
  // `back`: what each way leaves of the money, its own pool's first; `slight`: whether next to nothing stands in the others
  // `later`: the marks come half a minute after the page was opened (the server had not heard where it is traded)
  const drawn = async (t, back, slight = true, later = false) => {
    ink(); await skip(3_600_000); const mine = back.map((_, i) => pool({ token: i ? t : token(t, "BAIT"), fee: i ? 100_000 - i : 100, spacing: i ? 200 : 1, depth: i ? 40 : 54_000 }));
    const way = (p, i) => ({ via: "uni", token: t, hops: [{ v: 4, key: { currency0: p.a, currency1: p.b, fee: p.fee, tickSpacing: p.spacing, hooks: p.hooks } }], ...(i && slight && !late ? { slight: true } : {}) }), m = pageOf(mine[0]); let late = later; m.markets[0].fee = 100;
    routes({ [t]: () => json({ ...m, ways: mine.map(way), at: Date.now(), row: packed(listed(t))[0] }) });
    globalThis.__testWays = async (all) => all.map((route) => { const b = back[mine.findIndex((p) => p.fee === route.hops[0].key.fee)]; return { route, buys: true, back: b, no: b === null ? "refused" : "" }; });
    const h = await X.draw("components/inkpad/InkAnyToken.tsx", "InkAnyToken", { address: t }), box = () => X.all(h).find((e) => e.props?.ways !== undefined && e.props?.stirBps !== undefined)?.props;
    await until(() => box()?.ways, () => `the test trades: ${X.text(h).slice(0, 200)}`, 30_000);
    if (later) { assert.equal(box().closed, "", "(nothing is known against it yet)"); late = false; await until(() => box().closed, "buying is still on", 45_000); }
    const b = box(), said = X.text(h); X.leave(h); return { off: b.closed, fees: b.ways.map((w) => w.hops[0].key.fee), said };
  };
  let r = await drawn(addr(0xed1), [0.001, 0.8, 0.83]);
  assert.equal(r.off, "A test buy and the sale right after it lost more than 99% of the money, so buying is off here."); assert.deepEqual(r.fees, [100, 99_999, 99_998], "the way out stays, for a sale"); assert.match(r.said, /Test trade0\.1% came back/);
  r = await drawn(addr(0xed5), [0.001, 0.8, 0.83], true, true); assert.match(r.off, /lost more than 99% of the money/); assert.deepEqual(r.fees, [100, 99_999, 99_998]);
  // the others hold real money: they are what it is traded in here
  r = await drawn(addr(0xed2), [0.001, 0.97, 0.96], false); assert.equal(r.off, ""); assert.deepEqual(r.fees, [99_999, 99_998]); assert.match(r.said, /Test trade97(\.0)?% came back/);
  // its own pool is fine, or says nothing certain: a small one beside it is a way like any other
  r = await drawn(addr(0xed3), [0.97, 0.99]); assert.equal(r.off, ""); assert.deepEqual(r.fees, [100, 99_999]); r = await drawn(addr(0xed4), [null, 0.9]); assert.equal(r.off, ""); assert.deepEqual(r.fees, [99_999]);
});

test("nothing stands in any pool that this page can use: a launch that nobody has bought yet can be bought, an emptied token says so, and one that is traded elsewhere says where", async () => {
  const drawn = async (t, trial, place = "") => {
    ink(); await skip(3_600_000); const mine = pool({ token: token(t, "BARE"), depth: 0 }), far = pool({ token: t, kind: "slip" }), m = pageOf(place ? far : mine);
    Object.assign(m.markets[0], { place: place || "Uniswap v4", depth: 0 }); m.ways = [{ via: "uni", token: t, hops: [{ v: 4, key: { currency0: mine.a, currency1: mine.b, fee: mine.fee, tickSpacing: mine.spacing, hooks: mine.hooks } }] }];
    routes({ [t]: () => json({ ...m, at: Date.now(), row: packed(listed(t, { price: null, change: null, volume: null, cap: null, depth: null }))[0] }) }); globalThis.__testWays = async (all) => all.map((route) => ({ route, ...trial }));
    const h = await X.draw("components/inkpad/InkAnyToken.tsx", "InkAnyToken", { address: t }), box = () => X.all(h).find((e) => e.props?.ways !== undefined && e.props?.stirBps !== undefined)?.props;
    await until(() => box()?.ways || /cannot be traded here/.test(X.text(h)), () => `the test trade: ${X.text(h).slice(0, 200)}`, 30_000); const b = box(), text = X.text(h); X.leave(h); return { b, text };
  };
  let r = await drawn(addr(0x7f1), { buys: true, back: 0.93, no: "" }); assert.equal(r.b.closed, ""); assert.equal(r.b.price, 0); assert.equal(r.b.ways.length, 1); assert.match(r.text, /93(\.0)?% came back/);
  r = await drawn(addr(0x7f2), { buys: false, back: null, no: "empty" }); assert.equal(r.b.closed, "Its pool is empty, so it cannot be bought here right now.");
  r = await drawn(addr(0x7f3), { buys: false, back: null, no: "empty" }, "Aero"); assert.equal(r.b, undefined, "a trade box for a token that no way leads to"); assert.match(r.text, /cannot be traded here\s*It is traded on Aero, which this page cannot reach\./);
  r = await drawn(addr(0x7f4), { buys: false, back: null, no: "refused" }); assert.equal(r.b.closed, "A test buy of this token was refused, so it cannot be bought here right now.");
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
