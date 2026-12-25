// Every token on Ink in the terminal: what a token is worth out of the pools alone, which ways lead to it, whether it can be
// sold again, its trades read backwards, and the list as it is ordered and searched.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { encodeAbiParameters, encodeEventTopics, keccak256, parseAbi, stringToHex, toFunctionSelector } from "viem";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
const M = await import("../lib/inkpad/market.ts"), T = await import("../lib/inkpad/terminal.ts"), R = await import("../lib/inkpad/swap/rows.ts");
const { ETH, WETH } = await import("../lib/inkpad/swap/route.ts"), { POOL_MANAGER } = await import("../lib/inkpad/swap/sim.ts"), W = await import("../lib/inkpad/swap/ways.ts");
const near = (a, b, by = 1e-6) => assert.ok(Math.abs(a / b - 1) < by, `${a} is not ${b}`);
const addr = (c) => "0x" + c.repeat(40).slice(0, 40), PM = POOL_MANAGER.toLowerCase(), HUB = "0xe449e013004db4a5681e9622ca10c5ba0ea610cc", USDC = W.USDC.toLowerCase();

// ---- a made-up set of pools: ETH at $2,000
const A = addr("a1"), B = addr("b2"), C = addr("c3"), J = addr("d4");
const dec = (c) => (c === USDC ? 6 : 18), sorted = (x, y) => (x < y ? [x, y] : [y, x]);
const books = new Map();
/** A v4 pool in which one x costs `price` y, with `depth` whole y standing in it. */
const pool = (x, y, price, depth, o = {}) => {
  const [a, b] = sorted(x, y), root = Math.sqrt((a === x ? price : 1 / price) * 10 ** (dec(b) - dec(a))), raw = depth * 10 ** dec(y);
  const p = { kind: "v4", maker: PM, a, b, fee: 3000, spacing: 60, hooks: "0x" + "0".repeat(40), ...o };
  books.set(p, { root, liquidity: y === b ? raw / root : raw * root });
  return p;
};
const hub = pool(WETH, USDC, 2000, 1_000_000, { hooks: HUB, fee: 8_388_608, spacing: 1 });
const state = (p) => books.get(p);

test("what one coin costs in another, with their own decimals, and how much stands there", () => {
  near(M.rateOf(hub, state(hub), WETH, dec), 2000); near(M.rateOf(hub, state(hub), USDC, dec), 1 / 2000);
  near(M.standsOf(hub, state(hub), USDC, dec), 1_000_000); near(M.standsOf(hub, state(hub), WETH, dec), 500);
  const pair = { kind: "v2", maker: addr("e5"), a: A, b: WETH, fee: 3000, spacing: 0, hooks: "", at: addr("f6") }, s = A < WETH ? { a: 1000e18, b: 2e18 } : { a: 2e18, b: 1000e18 };
  near(M.rateOf({ ...pair, a: A, b: WETH }, { a: 1000e18, b: 2e18 }, A, dec), 0.002);
  assert.equal(M.rateOf(pair, { a: 0, b: 0 }, A, dec), 0); void s;
});

test("a token is priced by its deepest pool, never by a shallow one that says otherwise", () => {
  const deep = pool(A, WETH, 0.001, 50), junk = pool(A, WETH, 5, 0.2, { fee: 100, spacing: 1 }), all = [junk, hub, deep];
  const w = M.worthOf(all, state, dec);
  near(w.get(WETH).usd, 2000); near(w.get(USDC).usd, 1); near(w.get(A).usd, 2); near(w.get(A).depth, 100_000); assert.equal(w.get(A).pool, deep);
  // ...and a token that is paired with it is worth something too, but never with more behind it than can leave through that token
  const next = pool(B, A, 10, 1e9), v = M.worthOf([...all, next], state, dec);
  near(v.get(B).usd, 20); near(v.get(B).depth, 100_000);
  // a pool against a coin nobody pays for makes nothing worth anything
  assert.equal(M.worthOf([...all, pool(C, J, 1, 1e12)], state, dec).get(C), undefined);
  // what DexScreener names as its main pool counts, even when somebody opens one that looks deeper
  const fake = pool(A, WETH, 9, 400, { fee: 500, spacing: 10 }), main = new Map([[A, M.idOf(deep)]]);
  near(M.worthOf([...all, fake], state, dec).get(A).usd, 18_000); near(M.worthOf([...all, fake], state, dec, { main }).get(A).usd, 2);
  // a day before, by the same pool
  const before = (p) => (p === deep ? { ...state(p), root: state(p).root * (A < WETH ? Math.SQRT1_2 : Math.SQRT2) } : state(p));
  near(M.priceBy(A, w, before, dec), 1); near(M.priceBy(A, w, state, dec), 2); assert.equal(M.priceBy(C, w, state, dec), null); assert.equal(M.priceBy(USDC, w, state, dec), 1);
});

test("the dollars, bitcoin and the stocks are priced by the hub's pools and by no others", () => {
  const S = addr("5a"), real = pool(S, USDC, 137, 20_000, { hooks: HUB, fee: 8_388_608, spacing: 1 }), odd = pool(S, WETH, 1.35, 4000);
  const w = M.worthOf([hub, odd, real], state, dec);
  near(w.get(S).usd, 137); assert.equal(w.get(S).pool, real); assert.ok(M.inHub(real, state(real))); assert.ok(!M.inHub(odd, state(odd)));
  // without the hub's reading nothing has a price in dollars, rather than a wrong one
  assert.equal(M.worthOf([odd, real], state, dec).size, 0);
});

test("the ways to a token: straight, through a coin the site knows, through any other token that has a price", () => {
  const straight = pool(A, WETH, 0.001, 50), thin = pool(A, USDC, 2, 900), far = pool(B, A, 10, 1e6), lone = pool(C, B, 1, 1e6), all = [hub, straight, thin, far, lone];
  const w = M.worthOf(all, state, dec), ways = (t) => M.waysTo(t, all, state, w, dec);
  const a = ways(A);
  assert.deepEqual(a.map((x) => x.pool), [straight, thin], "the deepest first, and none that would have to come through the token itself");
  assert.equal(a[0].way.hops.length, 1); assert.equal(a[0].way.token, A);
  const b = ways(B);
  assert.equal(b[0].way.via, "uni"); assert.deepEqual(b[0].way.hops.map((h) => [h.key.currency0, h.key.currency1]), [[straight.a, straight.b], [far.a, far.b]], "ETH to A, A to B");
  assert.equal(ways(C)[0].way.hops.length, 3); // ETH to A, A to B, B to C
  // no way goes through its own token, and none is longer than that
  for (const t of [A, B, C]) for (const x of ways(t)) assert.ok(x.way.hops.filter((h) => [h.key.currency0, h.key.currency1].includes(t)).length === 1);
  const D = addr("7e"), four = pool(D, C, 1, 1e6);
  assert.equal(M.waysTo(D, [...all, four], state, M.worthOf([...all, four], state, dec), dec).length, 0);
  // a pool on another exchange's program has no router here
  assert.equal(M.usable({ ...straight, maker: addr("99") }), null); assert.equal(M.usable({ kind: "solid", maker: addr("99"), a: A, b: B, fee: 0, spacing: 0, hooks: "", at: addr("98") }), null);
});

test("pools that keep most of a trade cannot push a token's good way off the list, however much money they show", () => {
  const good = pool(A, WETH, 0.001, 50), traps = Array.from({ length: 9 }, (_, i) => pool(A, WETH, 0.001, 5_000 + i, { fee: 850_000 + i, spacing: 8_500 })), all = [hub, good, ...traps], w = M.worthOf(all, state, dec), list = M.waysTo(A, all, state, w, dec);
  assert.equal(list[0].pool, good); assert.equal(list.length, 6); assert.ok(list.slice(1).every((x) => traps.includes(x.pool)), "they stay behind it: somebody may hold what was bought there");
  assert.deepEqual([3_000, 100_000, 100_001, 893_420, 1_000_000, 8_388_608].map((fee) => M.greedy({ ...good, fee })), [false, false, true, true, true, false]);
});

test("the pool that a token is traded in leads its ways, and it and the deepest plain one stay on the list whatever stands beside them", () => {
  // six pools with somebody's program in them that look deeper: a handful of dollars at one price is enough for that
  const own = pool(A, WETH, 0.001, 10), looks = Array.from({ length: 6 }, (_, i) => pool(A, WETH, 0.001, 40 + i, { hooks: addr(`${i + 1}7`), fee: 8_388_608, spacing: 1 })), all = [hub, ...looks, own], ids = (l) => l.map((x) => x.pool);
  const told = M.worthOf(all, state, dec, { main: new Map([[A, M.idOf(own)]]) }), list = M.waysTo(A, all, state, told, dec);
  assert.equal(list[0].pool, own, "the pool it is traded in was crowded out"); assert.deepEqual(list.map((x) => x.main), [true, false, false, false, false, false]); assert.deepEqual(ids(list).slice(1), looks.slice(1).reverse());
  // nobody says where it is traded: the deepest counts as that, and the one without a program is still on the list
  const list2 = M.waysTo(A, all, state, M.worthOf(all, state, dec), dec); assert.equal(list2.length, 6); assert.equal(list2[0].pool, looks[5]); assert.ok(ids(list2).includes(own), "six pools with a program pushed the plain one off");
  // traded in a pool that keeps a fifth of every trade: that one stays too, behind the others
  const dear = pool(A, WETH, 0.001, 9, { fee: 200_000, spacing: 4_000 }), more = [...all, dear], list3 = M.waysTo(A, more, state, M.worthOf(more, state, dec, { main: new Map([[A, M.idOf(dear)]]) }), dec); assert.equal(list3.length, 6); assert.equal(list3.at(-1).pool, dear); assert.equal(list3.at(-1).main, true); assert.ok(ids(list3).includes(own));
  // traded in a pool of an exchange that this site has no way to: no way of the list is called the main one
  const away = pool(A, WETH, 0.001, 30, { kind: "slip", maker: addr("ab"), hooks: "", at: addr("cd") }), far = [hub, own, away], list4 = M.waysTo(A, far, state, M.worthOf(far, state, dec, { main: new Map([[A, M.idOf(away)]]) }), dec); assert.deepEqual(ids(list4), [own]); assert.equal(list4[0].main, false);
});

test("a launch that nobody has bought yet holds nothing at its present price: its pools are tried all the same, three at most, and only while no real market is known", () => {
  const dry = Array.from({ length: 5 }, (_, i) => pool(A, WETH, 0.001, 0, { fee: 500 + i })), of = (...p) => { const all = [hub, ...p, ...dry]; return M.waysTo(A, all, state, M.worthOf(all, state, dec, { least: 1 }), dec); };
  const list = of(); assert.deepEqual(list.map((x) => x.pool), dry.slice(0, 3), "in the order they are given"); assert.ok(list.every((x) => x.depth === 0 && !x.main && x.way.via === "uni" && x.way.hops.length === 1));
  // a few dollars in a pool of somebody's do not hide them, a real market does
  const crumbs = pool(A, WETH, 0.5, 0.004, { fee: 100, spacing: 1 }), real = pool(A, WETH, 0.001, 5);
  assert.deepEqual(of(crumbs).map((x) => x.pool), [crumbs, ...dry.slice(0, 3)]); assert.deepEqual(of(real).map((x) => x.pool), [real]);
  // a pair without anything in it has no price to begin with, and neither has a pool that was never given one
  const [a, b] = sorted(A, WETH), pair = { kind: "v2", maker: addr("e5"), a, b, fee: 3000, spacing: 0, hooks: "", at: addr("f6") }, unset = pool(A, WETH, 0.001, 0, { fee: 77 }), all = [hub, pair, unset]; books.set(pair, { a: 0, b: 0 }); books.set(unset, { root: 0, liquidity: 0 });
  assert.deepEqual(M.waysTo(A, all, state, M.worthOf(all, state, dec), dec), []);
});

test("a pool that nobody has traded in for a day: the hub's, this site's own, one that was filled at the market's price and one that people have paid into count on; unsold supply left at its last price and a trap's pool do not", () => {
  const enough = new Map([[ETH, 5e16], [WETH, 5e16], [USDC, 1e8]]), HOOK = addr("9a"), OURS = addr("9b"), LOW = addr("11"), Q = 2n ** 56n;
  // (`from`: its price in the other coin when it was opened, as a part of today's)
  const awake = (p, from = 1, ours) => { const s = state(p); return M.staysAwake({ ...p, start: String(BigInt(Math.floor((s.root * Math.sqrt(p.up ? from : 1 / from)) * 2 ** 40)) * Q) }, s, enough, ours); };
  const of = (t, coin, depth, o = {}) => pool(t, coin, 0.0001, depth, { hooks: HOOK, up: sorted(t, coin)[0] === t, ...o });
  for (const [t, coin, depth] of [[A, ETH, 3], [LOW, WETH, 3], [LOW, USDC, 6_000]]) { // (the coin on either side)
    assert.equal(awake(of(t, coin, depth), 0.9999), false, "three ETH stand at its price, and nobody has paid a cent"); assert.equal(awake(of(t, coin, depth, { hooks: addr("0") }), 1), true, "no program, an ordinary fee: filled at the market's price");
    assert.equal(awake(of(t, coin, depth, { hooks: addr("0"), fee: 850_000 }), 1), false, "it keeps 85% of every trade"); assert.equal(awake(of(t, coin, depth), 0.25), true, "bought up to four times its price"); assert.equal(awake(of(t, coin, 0), 0.25), false, "and emptied");
    assert.equal(awake(of(t, coin, depth), 1, new Set([OURS])), false); assert.equal(awake(of(t, coin, depth, { hooks: OURS }), 1, new Set([OURS])), true, "launched here");
  }
  // (0.01 ETH paid: with 3 ETH at its price that is a move of 0.67%)
  assert.equal(awake(of(A, ETH, 3), 1 - 0.0055), false); assert.equal(awake(of(A, ETH, 3), 1 - 0.0085), true); assert.equal(awake(of(A, ETH, 0.01, { hooks: addr("0") }), 1), false, "twenty dollars of somebody's");
  assert.equal(awake(of(A, B, 3)), false); assert.equal(awake(of(A, B, 3), 0.95), true, "against another token: once it has moved"); assert.equal(awake(of(A, B, 3, { hooks: addr("0") })), true);
  assert.equal(M.staysAwake({ ...hub, start: "1" }, state(hub), enough), true);
});

test("ETH's clock: one block a second", () => { assert.equal(M.timeOfBlock(1), 1_733_498_412); assert.equal(M.timeOfBlock(64_000_000), 1_797_498_411); });

// ---- the list
const row = (o) => ({ address: addr("1"), symbol: "ONE", name: "One", price: 1, change: null, volume: 0, cap: 0, depth: 0, born: 0, image: null, line: "", ...o });
test("the list's order: volume, newest, and by market cap only what has money behind it", () => {
  const l = [row({ symbol: "x", volume: 5, depth: 9_000, cap: 1e12, born: 3 }), row({ symbol: "y", volume: 900, depth: 8_000, cap: 5e6, born: 1 }), row({ symbol: "z", volume: null, depth: 10, cap: null, born: 9 })], by = (s) => M.sortMarket(l, s).map((r) => r.symbol).join("");
  assert.equal(by("volume"), "yxz"); assert.equal(by("new"), "zxy"); assert.equal(by("top"), "yxz", "a price nobody trades at stands behind");
  const r = row({ price: 0.000012345678, change: 12.3456, volume: 1234.567, cap: 98_765_432, depth: 1000.4, born: 1_797_000_000, line: "Az" }), back = M.openRow(M.packRow(r));
  near(back.price, r.price, 1e-5); assert.equal(back.change, 12.35); assert.equal(back.volume, 1235); assert.equal(back.name, "One"); assert.equal(back.born, r.born); assert.equal(back.line, "Az");
  assert.deepEqual(M.packRow(row({ name: "ONE", price: NaN, volume: Infinity })).slice(2, 6), ["", null, null, null]); assert.equal(M.openRow(M.packRow(row({ name: "ONE" }))).name, "ONE");
  const line = M.lineOf([1, 2, 4]); assert.equal(line.length, 3); assert.deepEqual(M.heightsOf(line).map((x) => Math.round(x * 100)), [0, 51, 100]); assert.equal(M.lineOf([1, 1, 1]), ""); assert.equal(M.lineOf([3]), "");
});

test("names somebody else chose: no turned text, no pictures, no bait, and not a page long", () => {
  assert.equal(M.plainName("  HKT\u202egnp.exe \n ok", 40), "HKTgnp.exe ok"); assert.equal(M.plainName("\u{1F680}MOON\u{1F1FA}\u{1F1F8}", 40), "MOON"); assert.equal(M.plainName("x".repeat(50), 10), `${"x".repeat(9)}…`); assert.equal(M.plainName(null, 9), "");
  for (const s of ["Visit claim-ink.xyz", "https://a.b", "Claim your airdrop", "www.free", "t.me/ink"]) assert.ok(M.isBait(s), s);
  for (const s of ["Inku the Cat", "USD₮0", "Kraken Wrapped Bitcoin", "INKAT", "Mr. Drip"]) assert.ok(!M.isBait(s), s);
  // ETH's token form is no token to trade here, and a token that goes by ETH's names is a copy
  const t = (symbol, name, address = "0x00000000000000000000000000000000000000ab") => ({ symbol, name, address });
  assert.ok(M.leftOut(t("COIN", "Some coin", WETH))); for (const [s, n] of [["WETH", "x"], ["weth", "x"], ["x", "Wrapped Ether"], ["x", "Wrapped ETH"], ["ETH", "x"], ["x", "Ethereum"], ["x", "Visit claim-ink.xyz"]]) assert.ok(M.leftOut(t(s, n)), `${s} ${n}`);
  for (const [s, n] of [["iETH", "Ink Staked ETH"], ["ultraETH", "Ultra Staked Ether"], ["arjoon", "Arjoon Sethy"], ["kBTC", "Kraken Wrapped Bitcoin"], ["wAMZNx", "Wrapped Amazon.com xStock"], ["METH", "Meth"]]) assert.ok(!M.leftOut(t(s, n)), `${s} ${n}`);
});

test("the search: a whole ticker first, the one with money behind it before its hundred copies, and addresses also out of a link", () => {
  const hkt = row({ address: "0xcf010ba185fd6ee6027b141e2c32614d673f8258", symbol: "HKT", name: "HOOKIT", depth: 220_000 }), copy = row({ address: addr("2"), symbol: "HKT", name: "hkt", depth: 0 }), other = row({ address: addr("3"), symbol: "HKTINU", name: "x", depth: 50 }), usdt = row({ address: addr("4"), symbol: "USD₮0", name: "USDT", depth: 1e6 });
  const all = [copy, other, usdt, hkt], find = (q) => M.searchTokens(all, q, (r) => r.depth).map((r) => r.address);
  assert.deepEqual(find("$hkt"), [hkt.address, other.address, copy.address].sort((x, y) => find("hkt").indexOf(x) - find("hkt").indexOf(y))); assert.equal(find("hkt")[0], hkt.address);
  assert.deepEqual(find("usdt0"), [usdt.address]); assert.deepEqual(find("  "), []); assert.deepEqual(find("0xCF010BA1"), [hkt.address]); assert.deepEqual(find("nothing like it"), []);
  assert.equal(M.queryOf("https://dexscreener.com/ink/0xCF010ba185fd6ee6027b141e2c32614d673f8258?x=1"), hkt.address); assert.equal(M.queryOf(" $INKU "), "inku"); assert.equal(M.queryOf("0x" + "a".repeat(64)).length, 60, "a pool's number is no token address");
  assert.equal(M.twinOf(copy, all, (r) => r.depth), hkt); assert.equal(M.twinOf(hkt, all, (r) => r.depth), null); assert.equal(M.twinOf(copy, [row({ address: addr("5"), symbol: "HKT", depth: 4_000 })], (r) => r.depth), null, "a few dollars are not the known one");
});

test("pictures come from one place, in the widths it hands out", () => {
  const at = "https://cdn.dexscreener.com/cms/images/AbC_-9";
  assert.equal(M.pictureOf(`${at}?width=96&height=96`), at); assert.equal(M.pictureOf("https://evil.example/cms/images/AbC"), null); assert.equal(M.pictureOf(null), null); assert.ok(M.isPicture(at)); assert.ok(!M.isPicture("data:image/png;base64,AAAA"));
  assert.deepEqual([36, 64, 72, 128, 168, 900].map((n) => /width=(\d+)&height=\1&/.exec(M.pictureAt(at, n))[1]), ["64", "64", "128", "128", "256", "256"]);
});

// ---- the terminal's list
const own = (o) => ({ address: addr("9"), name: "Drop", symbol: "DROP", logo: "", priceUsd: 0, mcapUsd: 0, mcapBase: 0, priceBase: 0, quoteSymbol: "WETH", createdAt: 1_797_000_000, spark: null, stats: null, ...o });
test("terminal: both lists as one, and a token launched here says its own figures first", () => {
  assert.equal(T.inkTerminalPick(` ${addr("A")} `), addr("a")); assert.equal(T.inkTerminalPick("nope"), ""); assert.equal(T.inkTerminalPick(null), "");
  assert.equal(T.termRows(null, null, null), null);
  const mine = own({ address: "0x" + "9".repeat(39) + "A", priceUsd: 0.5, mcapUsd: 500, stats: { volume24hUsd: 7, changePct: -3, createdAt: 1_797_000_500 } }), market = [row({ address: mine.address.toLowerCase(), symbol: "DROP", price: 9, cap: 9, volume: 9, depth: 77 }), row({ address: addr("2"), symbol: "HKT", volume: 100 })];
  const [a, b, ...rest] = T.termRows([mine], market, 2000);
  assert.deepEqual(rest, []); assert.deepEqual([a.own, a.price, a.cap, a.volume, a.change, a.depth], [true, 0.5, 500, 7, -3, 77]); assert.equal(b.own, false); assert.equal(b.symbol, "HKT");
  const [c] = T.termRows([own({ priceBase: 0.001, mcapBase: 2 })], null, 2000); assert.deepEqual([c.price, c.cap, c.volume, c.change], [2, 4000, null, null], "its own dollars did not read: by ETH's price");
  assert.equal(T.termRows([own({ priceBase: 0.001 })], null, null)[0].price, null, "not known is not nought");
});

test("terminal: its order, its search, and the open token always in sight", () => {
  const rows = [row({ address: addr("1"), symbol: "USDC", price: 1.0004, volume: 9e6, depth: 1e6 }), row({ address: addr("2"), symbol: "HKT", price: 0.004, volume: 400, depth: 2e5 }), row({ address: addr("3"), symbol: "DROP", volume: 1, born: 50 })].map((r, i) => ({ ...r, own: i === 2 }));
  assert.deepEqual(T.termSort(rows, "volume").map((r) => r.symbol), ["HKT", "DROP", "USDC"], "a dollar is money, not a token to open"); assert.deepEqual(T.termSort(rows, "new").map((r) => r.symbol)[0], "DROP"); assert.deepEqual(T.termSort(rows, "volume", true).map((r) => r.symbol), ["DROP"]);
  assert.ok(T.isDollar({ symbol: "USD₮0", price: 0.999 })); assert.ok(!T.isDollar({ symbol: "USDOG", price: 0.0004 })); assert.ok(!T.isDollar({ symbol: "USDC", price: null }));
  const more = [row({ address: addr("4"), symbol: "HKTX", depth: 10 }), row({ address: addr("2"), symbol: "HKT" })];
  assert.deepEqual(T.termSearch(rows, more, "hkt").map((r) => r.address), [addr("2"), addr("4")], "each once, the list's own line kept"); assert.deepEqual(T.termSearch(rows, more, "hkt", true), []); assert.deepEqual(T.termSearch(rows, null, "dro").map((r) => r.symbol), ["DROP"]);
  const open = rows[2]; assert.equal(T.termShown(rows, 2, open.address, open).top, open); assert.equal(T.termShown(rows, 3, open.address, open).top, null); assert.equal(T.termShown(rows, 2, "", open).top, null); assert.equal(T.termShown([], 9, addr("f"), null).top, null);
});

test("terminal: a list that came without its volumes is filled in by the visitor's own browser", () => {
  const rows = [row({ address: addr("1"), volume: null }), row({ address: addr("2"), volume: null, image: "https://cdn.dexscreener.com/cms/images/own" }), row({ address: addr("3"), volume: 5 })];
  assert.ok(T.unCounted(rows)); assert.ok(!T.unCounted(rows.slice(1).map((r, i) => (i ? r : { ...r, volume: 0 })))); assert.ok(!T.unCounted(null)); assert.ok(!T.unCounted([]));
  const said = [{ baseToken: { address: addr("1").toUpperCase().replace("0X", "0x") }, volume: { h24: 12 }, info: { imageUrl: "https://cdn.dexscreener.com/cms/images/pic?width=800" } }, { baseToken: { address: addr("2") }, volume: { h24: 7 } }, { baseToken: { address: addr("3") }, volume: { h24: 99 } }, { baseToken: {} }, null];
  const of = new Map(T.volumesIn(said)), full = T.withVolumes(rows, of);
  assert.deepEqual(full.map((r) => r.volume), [12, 7, 5], "what the server did say stands"); assert.equal(full[0].image, "https://cdn.dexscreener.com/cms/images/pic"); assert.equal(full[1].image, rows[1].image); assert.deepEqual(T.volumesIn({ error: "no" }), []);
});

test("terminal: trades in a token's other pools do not say what it costs", () => {
  const t = (priceBase, pool, time) => ({ time, side: "buy", priceBase, baseAmount: 1, tokenAmount: 1, trader: "", txHash: `0x${time}`, venue: "pool", ...(pool ? { pool } : {}) });
  assert.deepEqual(T.mainPriced([t(9, "side", 1), t(2, "main", 2), t(7, "side", 3), t(3, "main", 4), t(8, "side", 5)], "main").map((r) => r.priceBase), [2, 2, 2, 3, 3]);
  const same = [t(1, "main", 1), t(2, undefined, 2)]; assert.equal(T.mainPriced(same, "main"), same); assert.equal(T.mainPriced(same, undefined), same);
  assert.deepEqual([30, 5 * 60, 7_200, 3 * 86_400, 90 * 86_400, 3 * 365 * 86_400, NaN].map(T.ageOf), ["1m", "5m", "2h", "3d", "2mo", "3y", "-"]);
  const now = 1_000_000, rows = [t(1, "", now - 7_000), t(2, "", now - 100)], said = { txns: { h6: { buys: 40, sells: 2 }, h24: { buys: 90, sells: 9 } }, priceChange: { h6: 5 } };
  const w = Object.fromEntries(T.anyWindows(rows, { now, since: now - 8_000, said, day: 12.5 }).map((x) => [x.k, x]));
  assert.deepEqual([w["5M"].buys, w["1H"].buys, w["6H"].buys, w["6H"].sells, w["6H"].changePct, w["24H"].buys, w["24H"].changePct], [1, 1, 40, 2, 5, 90, 12.5], "counted where the trades reach back far enough, told where they do not");
  assert.ok(T.anyWindows(rows, { now, since: now - 8_000, said: null, day: null })[3].cut, "neither: marked as cut short");
});

// ---- the catalogue that travels with the site
test("every pool ever opened: the events are the exchanges' own, and the packed list opens", async () => {
  const K = await import("../lib/inkpad/server/catalogue.ts");
  const abi = parseAbi(["event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)", "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)", "event PairCreated(address indexed token0, address indexed token1, address pair, uint256 n)"]);
  const log = (eventName, args, types, values) => ({ address: POOL_MANAGER, blockNumber: "0x3d00001", topics: encodeEventTopics({ abi, eventName, args }), data: encodeAbiParameters(types.map((type) => ({ type })), values) });
  const v4 = K.poolIn(log("Initialize", { id: keccak256("0x01"), currency0: A, currency1: B }, ["uint24", "int24", "address", "uint160", "int24"], [3000, -60, C, 79228162514264337593543950336n, 0]));
  assert.deepEqual(v4, { kind: "v4", maker: PM, born: 0x3d00001, a: A, b: B, fee: 3000, spacing: -60, hooks: C, start: "79228162514264337593543950336" });
  const v3 = K.poolIn(log("PoolCreated", { token0: A, token1: B, fee: 500 }, ["int24", "address"], [10, C])); assert.deepEqual([v3.kind, v3.fee, v3.spacing, v3.at], ["v3", 500, 10, C]);
  const v2 = K.poolIn(log("PairCreated", { token0: A, token1: B }, ["address", "uint256"], [C, 5n])); assert.deepEqual([v2.kind, v2.at, v2.a, v2.b], ["v2", C, A, B]);
  assert.equal(K.poolIn({ address: PM, blockNumber: "0x1", topics: [keccak256(stringToHex("Transfer(address,address,uint256)"))], data: "0x" }), null);
  const c = K.atHome(), hkt = "0xcf010ba185fd6ee6027b141e2c32614d673f8258";
  assert.ok(c.head > 64_000_000); assert.ok([...c.all()].length > 14_000); assert.ok(c.living.length > 4_000);
  assert.equal(c.token(USDC).decimals, 6); assert.equal(c.token(hkt).symbol, "HKT"); assert.ok(c.poolsOf(hkt).some((p) => M.idOf(p).startsWith("0xdc2f8c6d")), "HKT's known pool, its number worked out from its parts");
  for (const p of c.living) assert.ok(/^0x[0-9a-f]{40}$/.test(p.a) && /^0x[0-9a-f]{40}$/.test(p.b) && p.a !== p.b);
  // no name of the site's old brand travels along (its letters stand here one by one)
  const old = ["u", "n", "i", "p", "a", "d"].join(""); assert.ok(![...c.all()].some((t) => `${t.symbol} ${t.name}`.toLowerCase().includes(old)));
});

// ---- can it be sold again?
test("a token is played through before it can be bought: bought, and sold again a few blocks later", async () => {
  const { tryOut, worthUsing } = await import("../lib/inkpad/swap/tried.ts"), word = (n) => `0x${n.toString(16).padStart(64, "0")}`, fee = { bps: 30, recipient: addr("8") };
  const route = { via: "uni", token: A, hops: [{ v: 4, key: { currency0: A, currency1: WETH, fee: 3000, tickSpacing: 60, hooks: addr("0") } }] };
  const { SWAP_PROXY, UNI_ROUTER, PERMIT2 } = await import("../lib/inkpad/oneStep.ts"), low = (a) => a.toLowerCase();
  // plays the node: a buy, or a buy and its sale some blocks later. `proxy`: what the sale through the one-approval contract does,
  // `paid`/`noSale`: any sale; `keeps`: the part of every transfer that the token keeps
  const seen = [], chain = (o) => async (method, [q, at]) => {
    seen.push({ method, at, blocks: q.blockStateCalls });
    if (o.dead) return null;
    let eth = 5n * 10n ** 18n, nowhere = 0n, bought = false;
    return q.blockStateCalls.map((b, i) => ({ number: "0x64", timestamp: "0x3e8", calls: b.calls.map((c) => {
      const f = c.data.slice(0, 10), to = low(c.to), yes = (returnData = "0x") => ({ status: "0x1", returnData }), no = (returnData) => ({ status: "0x0", returnData });
      if (f === "0x4d2301cc") return yes(word(eth));
      if (f === "0x70a08231" && to !== low(A)) return yes(word(bought ? o.left ?? 0n : 0n)); // (a coin in between: what is left of it after the buy)
      if (f === "0x70a08231" && o.got === "mute") return no("0x");
      if (f === "0x70a08231") return yes(word(c.from ? 0n : BigInt(`0x${c.data.slice(34)}`) === 0x1ab0b1n ? nowhere : o.got ?? 1000n));
      if (f === "0xa9059cbb") { if (o.still) return no("0x"); const n = BigInt(`0x${c.data.slice(-64)}`); nowhere += (n * BigInt(100 - (o.keeps ?? 0))) / 100n; return yes(word(1n)); }
      if (to !== low(UNI_ROUTER) && to !== low(SWAP_PROXY)) return yes(word(1n)); // (an allowance)
      if (c.value) { bought = true; eth -= o.spent ?? 0n; return o.noBuy ? no(o.noBuy) : yes(); }
      assert.equal(i, 12, "the sale is played some blocks later");
      const said = to === low(SWAP_PROXY) ? o.proxy ?? o : o; if (said.noSale) return no(said.noSale);
      eth += said.paid ?? 0n; return yes();
    }) }));
  };
  const through = (blocks) => blocks.at(-1).calls.map((c) => low(c.to)).find((a) => a === low(UNI_ROUTER) || a === low(SWAP_PROXY)), allowed = (blocks) => blocks.at(-1).calls.filter((c) => /^0x(095ea7b3|87517c45)/.test(c.data)).length;
  const amount = 10n ** 16n, good = await tryOut(chain({ paid: 9_702_000_000_000_000n }), route, amount, fee);
  assert.equal(good.buys, true); near(good.back, 0.99); assert.equal(good.no, ""); assert.equal(good.route, route); // (98% of what came was sold for 0.9702 of the money)
  assert.equal(seen.length, 2, "one question for the buy, one for the sale"); assert.equal(through(seen.at(-1).blocks), low(SWAP_PROXY)); assert.equal(allowed(seen.at(-1).blocks), 1);
  assert.ok(seen.every((s) => s.method === "eth_simulateV1" && s.at === "latest"), "a question to the chain, nothing sent");
  const blocks = seen.at(-1).blocks; assert.equal(blocks.length, 13, "twelve blocks later: some launch sites refuse both in one block"); assert.ok(blocks[0].calls.length >= 1); assert.ok(blocks.slice(1, -1).every((b) => !b.calls.length));
  assert.ok(blocks.every((b) => !b.blockOverrides), "their numbers and times are the node's own: one that fills a gap by itself refuses a time that is not later than what it filled in");
  // it is played by somebody new every time: a token that knew the one who tests could treat that one better than everybody else
  const player = () => { const all = seen.at(-1).blocks; return [...new Set([...all.flatMap((b) => Object.keys(b.stateOverrides ?? {})), ...all.flatMap((b) => b.calls).flatMap((c) => c.from ?? [])])]; }, before = player();
  await tryOut(chain({ paid: 9_702_000_000_000_000n }), route, amount, fee); assert.equal(before.length, 1); assert.match(before[0], /^0x[0-9a-f]{40}$/); assert.equal(player().length, 1); assert.notEqual(player()[0], before[0]);
  assert.deepEqual(await tryOut(chain({ noSale: "0x" }), route, amount, fee), { route, buys: true, back: null, no: "refused" });
  assert.equal(through(seen.at(-2).blocks), low(UNI_ROUTER), "refused: tried through Permit2 as well before it is called unsellable"); assert.equal(allowed(seen.at(-2).blocks), 2);
  assert.equal(through(seen.at(-1).blocks), low(SWAP_PROXY), "and once with the swap before the payment: inkpad-calamari.test.mjs"); assert.equal(allowed(seen.at(-1).blocks), 1);
  // a token that does not let the one-approval contract move it is sold through Permit2, and the way says so
  const other = await tryOut(chain({ proxy: { noSale: "0x" }, paid: 9_702_000_000_000_000n }), route, amount, fee); near(other.back, 0.99); assert.deepEqual(other.route, { ...route, permit2: true });
  // one that keeps 5% of every transfer would keep them twice on the way through that contract
  const taxed = await tryOut(chain({ keeps: 5, proxy: { paid: 8_700_000_000_000_000n }, paid: 9_200_000_000_000_000n }), route, amount, fee); assert.equal(taxed.route.permit2, true); near(taxed.back, 0.92 / 0.98);
  // ... but where Permit2 gives no more, one allowance is enough; and a way that asks for Permit2 already is played as it is
  assert.equal((await tryOut(chain({ keeps: 5, proxy: { paid: 9_200_000_000_000_000n }, paid: 9_200_000_000_000_000n }), route, amount, fee)).route, route); assert.equal((await tryOut(chain({ still: true, paid: 9n * 10n ** 15n }), route, amount, fee)).route, route);
  const n = seen.length, asked = { ...route, permit2: true }; assert.equal((await tryOut(chain({ paid: 9n * 10n ** 15n }), asked, amount, fee)).route, asked); assert.equal(seen.length - n, 2); assert.equal(through(seen.at(-1).blocks), low(UNI_ROUTER));
  assert.equal((await tryOut(chain({ noBuy: toFunctionSelector("NotRouter()") }), route, amount, fee)).no, "elsewhere"); assert.equal((await tryOut(chain({ got: 0n }), route, amount, fee)).buys, false);
  assert.equal((await tryOut(chain({ paid: 0n }), route, amount, fee)).back, null, "a sale that pays nothing is no sale");
  await assert.rejects(tryOut(chain({ dead: true }), route, amount, fee), /did not play/, "no answer is no verdict");
  // a v3 pool that has tokens for a tenth of the money takes a tenth, and the rest comes back: the token has lost nobody anything
  const v3 = { via: "uni", token: A, hops: [{ v: 3, pool: addr("e1"), a: WETH, b: A, fee: 3000 }] }, tenth = await tryOut(chain({ spent: amount / 10n, paid: 970_200_000_000_000n }), v3, amount, fee); near(tenth.back, 0.99); assert.equal(tenth.no, "");
  // what comes back of a coin in between is money too: that pool is empty, and the token is no trap for it
  const two = { via: "uni", token: A, hops: [{ v: 3, pool: addr("e2"), a: WETH, b: USDC, fee: 500 }, { v: 3, pool: addr("e3"), a: USDC, b: A, fee: 3000 }] }; assert.deepEqual(await tryOut(chain({ left: 5n, paid: 970_200_000_000_000n }), two, amount, fee), { route: two, buys: false, back: null, no: "empty" }); near((await tryOut(chain({ paid: 9_702_000_000_000_000n }), two, amount, fee)).back, 0.99);
  // a token that does not say what this wallet holds: that is an answer, and every other node would give the same
  assert.deepEqual(await tryOut(chain({ got: "mute" }), route, amount, fee), { route, buys: false, back: null, no: "refused" });
  const t = (n, back, buys = true) => ({ route: { n }, buys, back, no: "" }), names = (l) => worthUsing(l).map((r) => r.n).join("");
  assert.equal(names([t("a", 0.9), t("b", 0.99), t("c", 0.98), t("d", 0.97), t("e", 0.3)]), "abc", "the deepest good one, and the two that give back most"); assert.equal(names([t("a", null), t("b", 0.01), t("c", 0.5, false)]), ""); assert.equal(names([t("a", 0.2), t("b", 0.9)]), "b", "a deep pool that keeps most of it is not offered");
  // the pool of 2026-12-24 that keeps 85% of every trade left 2.2% of the test's money: it is no way for a buyer, alone or beside another like it
  assert.equal(names([t("a", 0.0223)]), ""); assert.equal(names([t("a", 0.0223), t("b", 0.0113)]), ""); assert.equal(names([t("a", 0.49)]), ""); assert.equal(names([t("a", 0.5)]), "a");
});

test("a token that leaves the sale of a dollar alone and keeps nine tenths of ten: what the larger test lost stands", async () => {
  const { CRUMB, playFitting, worthUsing } = await import("../lib/inkpad/swap/tried.ts"), ten = 10n ** 16n, asked = [], play = (f) => playFitting(async (n) => { asked.push(n); return { route: { n: 1 }, buys: true, back: null, no: "", ...f(n) }; }, ten);
  const trap = await play((n) => ({ back: n > CRUMB ? 0.099 : 0.994 })); assert.equal(trap.back, 0.099, "the dollar was asked about, and only that counted"); assert.deepEqual(asked, [ten]); assert.deepEqual(worthUsing([trap]), []);
  assert.equal((await play((n) => (n > CRUMB ? { no: "refused" } : { back: 0.99 }))).back, null, "a sale that is refused is refused"); assert.equal((await play((n) => (n > CRUMB ? { buys: false, no: "elsewhere" } : { back: 0.99 }))).no, "elsewhere"); assert.equal(asked.length, 3);
  // a pool that does not hold as much is asked once more with next to nothing, and where nobody plays that, the first answer stands
  assert.equal((await play((n) => (n > CRUMB ? { buys: false, no: "empty" } : { back: 0.96 }))).back, 0.96); assert.deepEqual(asked.slice(3), [ten, CRUMB]);
  assert.equal((await playFitting(async (n) => { if (n === CRUMB) throw new Error("no answer"); return { route: {}, buys: false, back: null, no: "empty" }; }, ten)).no, "empty");
});

// ---- the trades, read backwards
test("a token's trades from the newest back: in order, each once, and through a node that is busy or hands out too little", async () => {
  const { readBack } = await import("../lib/inkpad/swap/history.ts"), all = JSON.parse(fs.readFileSync(new URL("inkpad-rows.json", import.meta.url), "utf8"));
  const x = all.find((y) => y.hash.startsWith("0x49a0493b")), token = x.route.token.toLowerCase(), market = R.marketOf(x.route, 18, () => 18), head = { block: 64_000_000, time: 1_797_498_411 };
  // the same real trade, 400 times over: one every 100 blocks
  const logs = Array.from({ length: 400 }, (_, i) => x.logs.map((l, k) => ({ ...l, transactionHash: `0x${(i + 1).toString(16).padStart(64, "0")}`, blockNumber: `0x${(head.block - i * 100).toString(16)}`, logIndex: `0x${k.toString(16)}` }))).flat();
  const is = (want, got) => want === null || want === undefined || [want].flat().some((w) => w.toLowerCase() === got?.toLowerCase());
  const chain = (o = {}) => { let n = 0; const asked = []; return { asked, node: async (method, [q]) => {
    assert.equal(method, "eth_getLogs"); n++; const from = Number(q.fromBlock), to = Number(q.toBlock); asked.push([from, to]);
    if (o.busy && n <= o.busy) throw Object.assign(new Error("too many requests"), { status: 429 });
    const hit = logs.filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to && is(q.address, l.address) && (q.topics ?? []).every((t, i) => is(t, l.topics[i])));
    if (o.most && hit.length > o.most) throw Object.assign(new Error("query returned more than 60 results"), { said: true });
    return hit;
  } }; };
  const go = async (o, want, born) => { const c = chain(o), got = []; let sinces = []; const since = await readBack(c.node, token, [market], { head, want, born, alive: () => true, onRows: (r, s) => { got.unshift(...r); sinces.push(s); } }); return { got, sinces, since, asked: c.asked }; };
  const a = await go({}, 1000);
  assert.equal(a.got.length, 400); assert.ok(a.got.every((r, i) => !i || r.time > a.got[i - 1].time), "oldest first"); assert.equal(new Set(a.got.map((r) => r.txHash)).size, 400); assert.equal(a.got.at(-1).time, head.time); assert.equal(a.got[0].side, "sell");
  assert.equal(a.since, head.time - 86_400, "a whole day"); assert.ok(a.sinces.every((s, i) => !i || s < a.sinces[i - 1])); assert.ok(a.asked.every(([f, t]) => t - f < 9_000), "no longer a stretch than the node allows");
  const b = await go({}, 50); assert.ok(b.got.length >= 50 && b.got.length < 120, `${b.got.length}: stops once there are enough`); assert.ok(b.since > head.time - 20_000);
  const c = await go({ busy: 2 }, 1000); assert.equal(c.got.length, 400, "a busy node is asked again");
  const d = await go({ most: 60 }, 1000); assert.equal(d.got.length, 400, "a stretch with too much in it is cut"); assert.equal(new Set(d.got.map((r) => r.txHash)).size, 400);
  // what a page shows comes first; the rest is asked for once the page has come to rest
  { const c = chain(), got = []; let calm = null, asked = 0; const done = readBack(c.node, token, [market], { head, want: 300, first: 60, later: () => new Promise((ok) => { asked = c.asked.length; calm = ok; }), alive: () => true, onRows: (r) => got.unshift(...r) });
    for (let i = 0; i < 200 && !calm; i++) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 30));
    assert.ok(got.length >= 60 && got.length < 130, `${got.length} at once`); assert.equal(c.asked.length, asked, "nothing more until the page is at rest"); calm(); await done;
    assert.ok(got.length >= 300 && got.length < 420, `${got.length} in the end`); assert.equal(new Set(got.map((r) => r.txHash)).size, got.length); assert.ok(got.every((r, i) => !i || r.time > got[i - 1].time)); }
  { let waited = 0; const c = chain(), got = []; await readBack(c.node, token, [market], { head, want: 300, first: 60, later: async () => { waited++; }, born: head.time - 3_000, alive: () => true, onRows: (r) => got.unshift(...r) }); assert.equal(got.length, 31); assert.equal(waited, 0, "few trades: all of them at once"); }
  const e = await go({}, 1000, head.time - 3_000); assert.equal(e.since, head.time - 3_005, "not further back than its first pool"); assert.equal(e.got.length, 31);
});

test("a token of today is counted from its first trade, and only from figures about the same price", () => {
  near(M.firstPrice({ price: 2, change: 100 }, 2.1), 1); near(M.firstPrice({ price: 0.7, change: -30 }, 0.69), 1);
  for (const [d, usd] of [[null, 1], [{ price: null, change: 5 }, 1], [{ price: 1, change: null }, 1], [{ price: 1, change: -100 }, 1], [{ price: 1, change: 5 }, 2.5], [{ price: 1, change: 5 }, 0.4], [{ price: 0, change: 5 }, 0]]) assert.equal(M.firstPrice(d, usd), null, JSON.stringify([d, usd]));
  // (about the very pool that it is priced by: that first trade stays what it was, however far the price has gone since)
  near(M.firstPrice({ price: 2, change: 100 }, 0.3, true), 1); near(M.firstPrice({ price: 1, change: 0 }, 9, true), 1); assert.equal(M.firstPrice({ price: null, change: 5 }, 1, true), null); assert.equal(M.firstPrice({ price: 1, change: -100 }, 1, true), null);
});
