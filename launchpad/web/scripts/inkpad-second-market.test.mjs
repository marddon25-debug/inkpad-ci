// INK's lists and prices: each test is named after what a person would see. They play on the made-up Ink of inkpad-second-market-world.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { X, skip, until, word, addr, ETH, WETH, USDC, HUB, COPY, V2, VELO, SLIP, BORN, headNow, I, ink, token, pool, said, cold, server, timed, row, near, busy, settled, shown, questions, listOnce, inOrder, trapWords, up } from "./inkpad-second-market-world.mjs";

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

/** Asked for the list again and again until all of these stand on it (or for so long). */
const onList = async (s, tokens, forMs = 400_000) => until(async () => { await settled(); await skip(30_000); const r = await s.inkMarket(); return tokens.every((t) => row(r, t)) ? r : null; }, async () => "missing", forMs).catch(async () => s.inkMarket());
const RISES = (usd) => (b) => usd * (1 + b / 1e10), DOLLAR = "0x0200c29006150606b650577bbe7b6248f58470c1";

test("an old pool of any kind that got its money after the site was built: its token is on the list, and what holds next to nothing is not read again and again", async () => {
  ink({ snapshot: headNow() - 27 * 3_600 }); busy(5).forEach((t) => said(t)); const snap = I.snapshot, paid = (b) => (b > snap + 3_600 ? 250_000 : 0);
  token(DOLLAR, "USDT0", { decimals: 6, supply: 90_000_000 }); I.usd = new Map([[DOLLAR, 1]]); pool({ token: DOLLAR, coin: USDC, usd: 1, depth: 900_000, hooks: HUB, fee: 8_388_608 });
  const blot = token(addr(0x7a01), "BLOT", { supply: 20_000 }), blp = token(addr(0x7a02), "BLP", { supply: 1e6 }), pair = token(addr(0x7a03), "PAIR"), run = token(addr(0x7a04), "RUNNY"), dust = token(addr(0x7a05), "DUST");
  pool({ token: blot, kind: "v3", usd: RISES(77), depth: paid, living: false }); pool({ token: blp, kind: "v3", coin: DOLLAR, usd: RISES(2.1), depth: paid, living: false }); pool({ token: pair, kind: "v2", usd: RISES(0.02), depth: paid, living: false });
  pool({ token: run, kind: "v3", coin: blp, coinUsd: 2.1, usd: RISES(0.004), depth: paid, living: false }); // (its other coin is none that others are paid with)
  const small = Array.from({ length: 40 }, () => pool({ token: dust, kind: "v2", usd: RISES(0.001), depth: 5, living: false })); let looked = 0; for (const p of small) { const holds = p.holds; p.holds = (n) => (looked++, holds(n)); }
  for (const [t, price] of [[blot, 77], [blp, 2.1], [pair, 0.02], [run, 0.004]]) said(t, { price, volume: 160_000 });
  const s = await server(); await s.inkMarket(); const l = await onList(s, [blot, blp, pair, run]);
  for (const [t, name] of [[blot, "a v3 pool against ETH"], [blp, "a v3 pool against a dollar"], [pair, "a pair"], [run, "a v3 pool against another token"]]) assert.ok(row(l, t), name);
  near(row(l, blot).price, 77, 0.02); assert.equal(row(l, blot).volume, 160_000); near(row(l, blp).price, 2.1, 0.02);
  await settled(); looked = 0; for (let i = 0; i < 3; i++) { await skip(660_000); await s.inkMarket(); await settled(); }
  assert.equal(looked, 0, "forty pools with five dollars each are left alone by the lists after that");
});

test("a pool that sleeps when the pools are counted and is traded an hour later: its token is on the list the same day", async () => {
  ink({ snapshot: headNow() - 27 * 3_600 }); busy(5).forEach((t) => said(t)); const start = headNow(), wakes = (b) => b > start + 3_600;
  const four = token(addr(0x7b01), "LATEV4"), three = token(addr(0x7b02), "LATEV3");
  pool({ token: four, usd: (b) => (wakes(b) ? RISES(0.004)(b) : 0.002), depth: (b) => (wakes(b) ? 60_000 : 0), living: false }); pool({ token: three, kind: "v3", usd: (b) => (wakes(b) ? RISES(0.004)(b) : 0.002), depth: (b) => (wakes(b) ? 60_000 : 0), living: false });
  const s = await server(); await s.inkMarket(); for (let i = 0; i < 6; i++) { await settled(); await skip(30_000); await s.inkMarket(); }
  for (const t of [four, three]) said(t, { price: 0.004, volume: 9_000 });
  await skip(7 * 3_600_000); await s.inkMarket(); const l = await onList(s, [four, three], 1_500_000);
  assert.ok(row(l, four), "a pool of Uniswap's newest kind"); assert.ok(row(l, three), "an older one");
  // a server that starts after a night without a single visitor takes the last count there is, and does not call the list unfinished for that
  await settled(); await skip(13 * 3_600_000); const next = await server({ kept: true }), r = await next.inkMarket(); assert.ok(row(r, four) && row(r, three), "both are on the first list of the next server");
});

test("a pair with money in it stays on the list however many made-up ones are opened after it", async () => {
  ink({ snapshot: headNow() - 30 * 3_600 }); busy(5).forEach((t) => said(t)); const snap = I.snapshot, first = token(addr(0x7c01), "FIRST"), dust = token(addr(0x7c02), "DUST");
  pool({ token: first, kind: "v2", usd: RISES(0.02), depth: 40_000, opened: snap + 50 }); said(first, { price: 0.02, volume: 12_000 });
  for (let i = 0; i < 320; i++) pool({ token: dust, kind: "v2", usd: RISES(0.001), depth: 1, opened: snap + 100 + i });
  const s = await server(); await s.inkMarket(); const l = await onList(s, [first]); assert.ok(row(l, first));
});

test("launches that sleep with next to nothing paid into them are not read with every list, while what people paid into is; they are found by name and by address with their pool, and stand on the list again after somebody trades them", async () => {
  ink({ snapshot: headNow() - 40 * 3_600 }); busy(5).forEach((t) => said(t)); const snap = I.snapshot, start = headNow(), wakes = (b) => b > start + 3_600; let looked = [];
  const watch = (p) => { const root = p.root; p.root = (n) => (n === p.opened || looked.push(p), root(n)); return p; }, launch = (n, name, usd, o = {}) => { const t = token(addr(n), name); return [t, watch(pool({ token: t, opened: snap + 2_000, hooks: addr(0xbeef), usd, depth: 3_000, ...o }))]; };
  const first = (b, then) => (b < snap + 2_400 ? 0.0001 : then), sleepers = Array.from({ length: 60 }, (_, i) => launch(0x7d00 + i, `SLEEPY${i}`, (b) => (i === 7 && wakes(b) ? RISES(0.0002)(b) : first(b, 0.00010001))));
  const [paid, itsPool] = launch(0x7e01, "PAIDFOR", (b) => first(b, 0.0004)), [quiet, still] = launch(0x7e02, "QUIET", () => 0.02, { hooks: addr(0), depth: 50_000 }), [trap, greedy] = launch(0x7e03, "GREEDY", () => 0.02, { hooks: addr(0), fee: 850_000 });
  const s = await server(); await s.inkMarket(); for (let i = 0; i < 6; i++) { await settled(); await skip(30_000); await s.inkMarket(); } await settled();
  looked = []; for (let i = 0; i < 3; i++) { await skip(660_000); await s.inkMarket(); await settled(); }
  assert.ok(looked.includes(itsPool), "people have paid into it"); assert.ok(looked.includes(still), "somebody has filled it at the market's price, and nobody has traded there yet");
  assert.equal(new Set(looked.filter((p) => sleepers.some(([, x]) => x === p) || p === greedy)).size, 0, "pools that sleep are read with every list");
  const [t, p] = sleepers[7], [other, its] = sleepers[8]; said(other, { price: 0.0001, volume: 0, liquidity: { usd: 100_000 } });
  assert.deepEqual((await s.inkSearch("sleepy7")).map((r) => r.address), [t]); assert.deepEqual((await s.inkSearch(other)).map((r) => r.address), [other]); const m = await s.inkTokenMarket(other); assert.equal(m.markets[0].pool, its.id); assert.equal(m.ways.length, 1); near(m.row.price, 0.0001, 0.01);
  const copy = token(addr(0x7e04), "QUIET"); pool({ token: copy, opened: headNow() - 30, usd: RISES(0.02), depth: 300 }); await skip(70_000); await s.inkMarket(); await settled(); assert.equal((await s.inkTokenMarket(copy)).twin?.address, quiet, "a copy's page names the one with the money, though nobody has traded that for a day"); void paid; void trap;
  said(t, { price: 0.0002, volume: 9_000 }); await skip(7 * 3_600_000); await s.inkMarket(); assert.ok(row(await onList(s, [t], 1_500_000), t), "traded again: on the list the same day"); void p;
});

test("the page of a launch that sleeps: what can be got out of its pool stands there, not what all its tokens would be worth", async () => {
  ink({ snapshot: headNow() - 40 * 3_600 }); busy(5).forEach((t) => said(t)); const snap = I.snapshot, t = token(addr(0x7e11), "GIVENUP"), p = pool({ token: t, opened: snap + 2_000, hooks: addr(0xbeef), usd: (b) => (b < snap + 2_400 ? 0.0001 : 0.00010001), depth: 3 });
  said(t, { price: 0.0001, volume: 0, liquidity: { usd: 90_000 } }); const s = await server(); await s.inkMarket(); for (let i = 0; i < 6; i++) { await settled(); await skip(30_000); await s.inkMarket(); } await settled();
  for (const r of [(await s.inkTokenMarket(t)).row, (await s.inkSearch("givenup"))[0]]) assert.ok(r.depth < 100, `$${r.depth} are told as its liquidity`); void p;
});

test("a launch that nobody has bought yet: its page is told the way to its pool, and no price; one that is traded where no router of this site goes says where that is", async () => {
  ink({ snapshot: headNow() - 4_000 }); busy(5).forEach((t) => said(t)); const first = token(addr(0x5a1), "FIRST"), p = pool({ token: first, usd: 0.0001, depth: 0, opened: headNow() - 900 });
  const away = token(addr(0x5a2), "AWAY"), there = pool({ token: away, kind: "slip", usd: 0.002, depth: 30_000 }); pool({ token: away, usd: 0.0021, depth: 0, opened: headNow() - 800 }); said(away, { pool: there.id, price: 0.002, volume: 9_000 });
  const s = await server(); await s.inkMarket(); await settled(); await skip(12_000);
  const m = await s.inkTokenMarket(first); assert.equal(m.ways.length, 1, "no way to a launch that nobody has bought yet"); assert.equal(m.ways[0].hops[0].key.fee, p.fee); assert.equal(m.row.price, null, "nobody has traded at that price"); assert.deepEqual(m.markets.map((x) => [x.pool, x.depth]), [[p.id, 0]]);
  const far = await s.inkTokenMarket(away); assert.equal(far.markets[0].pool, there.id); assert.ok(far.row.price > 0); assert.ok(far.ways.length <= 1);
  await settled();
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

test("fifteen coins that others are paid with and forty tokens in two pools each: of every one it is told what is traded in all its pools, and one that DexScreener names with a stranger's pool on the side is on the list with its own trades and its own price", async () => {
  const rise = (usd, by = 1e10) => (b) => usd * (1 + b / by), range = (n, from, f) => Array.from({ length: n }, (_, i) => f(addr(from + i), i));
  const two = (t, named, other, volume, rest, price) => said(t, { pool: named.id, price, volume, liquidity: { usd: 900 }, more: [{ chainId: "ink", pairAddress: other.id, baseToken: { address: t }, quoteToken: { address: ETH }, volume: { h24: rest }, liquidity: { usd: 40_000 }, priceUsd: "0.001" }] });
  ink(); busy(930, { opened: 5_000_000 }).forEach((t) => said(t)); const drawn = token(addr(0xd7f), "DRAWN"); pool({ token: drawn, usd: rise(0.001, 1e7), opened: 5_000_000 }); said(drawn); // (its price moves enough for a price line)
  const coins = range(15, 0xd00, (a, i) => { const t = token(a, `COIN${i}`, { supply: 1_500 }), main = pool({ token: t, coin: WETH, usd: rise(600), depth: 1_000_000, hooks: HUB, fee: 8_388_608 }); two(t, pool({ token: t, usd: rise(600), depth: 900 }), main, 40, 900_000, 600); return t; });
  const twice = range(40, 0xd20, (a, i) => { const t = token(a, `TWICE${i}`), one = pool({ token: t, usd: rise(0.001), depth: 30_000 }); two(t, one, pool({ token: t, coin: USDC, usd: rise(0.001), depth: 20_000 }), 7_000, 60_000, 0.001); return t; });
  const beside = token(addr(0xd70), "BESIDE"), real = pool({ token: beside, usd: rise(0.001), depth: 9_000 }); two(beside, pool({ token: beside, coin: USDC, usd: rise(0.002), depth: 900, fee: 850_000 }), real, 12, 17_600, 0.002);
  const s = await server(), look = async (minutes) => { let l = await s.inkMarket(); for (const end = Date.now() + minutes * 60_000; Date.now() < end; ) { await settled(); await skip(26_000); l = await s.inkMarket(); } return l; };
  for (const minutes of [6, 12]) { // (and again after the next round of questions, which names the stranger's pool once more)
    const l = await look(minutes), wrong = (list, volume) => list.filter((t) => row(l, t)?.volume !== volume).map((t) => `${I.tokens.get(t).symbol} ${row(l, t)?.volume}`);
    assert.deepEqual(wrong(coins, 900_040), []); assert.deepEqual(wrong(twice, 67_000), [], "told with the trades of one of their pools");
    assert.ok(row(l, beside), "its quick answer names a pool with $12 of trades, and it is not on the list"); assert.equal(row(l, beside).volume, 17_612); near(row(l, beside).price, 0.001, 0.02);
    assert.equal((await s.inkTokenMarket(beside)).markets[0].pool, real.id, "its page begins with the pool it is traded in");
  }
});

test("a token whose second pool was emptied: the trades of its best day are told for two hours at most, on this server and on the next one", async () => {
  const rise = (b) => 0.001 * (1 + b / 1e10); ink(); busy(5).forEach((t) => said(t)); const t = token(addr(0xd80), "WASBUSY"), shut = headNow() + 1_500, one = pool({ token: t, usd: rise, depth: 30_000 }), other = pool({ token: t, coin: USDC, usd: rise, depth: (b) => (b < shut ? 20_000 : 0) });
  said(t, { pool: one.id, volume: 5_000, more: [{ chainId: "ink", pairAddress: other.id, baseToken: { address: t }, quoteToken: { address: USDC }, volume: { h24: 400_000 }, liquidity: { usd: 40_000 }, priceUsd: "0.001" }] });
  const s = await server(); await until(async () => { await settled(); await skip(30_000); return row(await s.inkMarket(), t)?.volume === 405_000; }, "both its pools are still not heard of", 400_000);
  await skip(1_500_000); said(t, { pool: one.id, volume: 3_000 }); let l; for (let i = 0; i < 26; i++) { l = await s.inkMarket(); await settled(); await skip(300_000); }
  l = await s.inkMarket(); assert.equal(row(l, t).volume, 3_000); assert.equal((await s.inkTokenMarket(t)).row.volume, 3_000); assert.equal(row(l, t).depth, 40_000, "nor what stood in them");
  await settled(); const next = await server({ kept: true }); assert.equal(row(await next.inkMarket(), t).volume, 3_000);
});

test("bitcoin and a stock that others are paid with, among a thousand tokens with trades of their own: they lead the list with what is traded in all their pools, on this server and on the next one, and stay on it while that is not known", async () => {
  const rise = (usd, by = 1e10) => (b) => usd * (1 + b / by); ink(); busy(950, { opened: 5_000_000 }).forEach((t) => said(t));
  const drawn = token(addr(0xb7f), "DRAWN"); pool({ token: drawn, usd: rise(0.001, 1e7), opened: 5_000_000 }); said(drawn); // (its price moves enough for a price line: without a single one the list says that a part is missing)
  const coins = [["kBTC", 50_000, 4_000_000], ["wSPYx", 600, 900_000]].map(([symbol, usd, volume], i) => {
    const t = token(addr(0xb70 + i), symbol, { supply: 1_500 }), main = pool({ token: t, coin: WETH, usd: rise(usd), depth: 1_000_000, hooks: HUB, fee: 8_388_608 }), side = pool({ token: t, usd: rise(usd), depth: 900 });
    said(t, { pool: side.id, price: usd, volume: 40, liquidity: { usd: 900 }, more: [{ chainId: "ink", pairAddress: main.id, baseToken: { address: t }, quoteToken: { address: WETH }, volume: { h24: volume }, liquidity: { usd: 1_100_000 }, priceUsd: String(usd) }] });
    return t;
  }), look = async (s, minutes) => { let l = await s.inkMarket(); for (const end = Date.now() + minutes * 60_000; Date.now() < end; ) { await settled(); await skip(26_000); l = await s.inkMarket(); } return l; };
  // (all pools of one coin are not told for a while: it is there all the same, and nobody makes a figure up)
  I.refuse = (path) => path.startsWith("/token-pairs"); const s = await server(), poor = await look(s, 3);
  for (const t of coins) { assert.ok(row(poor, t), `${I.tokens.get(t).symbol} is not on the list while its trades are not known`); assert.equal(row(poor, t).volume, null); }
  I.refuse = () => false; const l = await look(s, 4);
  assert.deepEqual(inOrder(l.rows, "volume").slice(0, 2).map((r) => [r.symbol, r.volume]), [["kBTC", 4_000_040], ["wSPYx", 900_040]]); await until(async () => !(await look(s, 1)).part, "the list says for ever that a part is missing", 900_000);
  const next = await look(await server({ kept: true }), 3); assert.deepEqual(inOrder(next.rows, "volume").slice(0, 2).map((r) => [r.symbol, r.volume]), [["kBTC", 4_000_040], ["wSPYx", 900_040]]);
});

test("a token launched today, asked of a server that has just started and is slow to read the day's pools, and one launched a moment ago: it is never said to have no pool", async () => {
  ink(); const old = token(addr(0xf101), "OLD"), day = token(addr(0xf102), "TODAY"), none = token(addr(0xf104), "NOPOOL"); pool({ token: old }); said(old); busy(5).forEach((t) => said(t));
  pool({ token: day, opened: headNow() - 3_000, usd: up(0.004), depth: 40_000 }); said(day, { price: 0.004 });
  I.logs = "silent"; const lost = await server();
  await assert.rejects(lost.inkTokenMarket(day), /not read yet/, "nobody knows its pools: that is said, and the page asks again within seconds");
  const known = await timed(() => lost.inkTokenMarket(old)); assert.ok(known.r.ways.length > 0 && known.ms < 8_000, `one that came with the site does not wait for that (${known.ms} ms)`);
  I.logs = "ok"; I.slow = (q) => (q.method === "eth_getLogs" ? 7_500 : 120); const s = await server(), first = await s.inkTokenMarket(day);
  assert.ok(first.ways.length > 0 && first.markets.length > 0, "the first look took longer than others wait for it: this page waits a little more");
  I.slow = 0; await settled(); await s.catalogue(1); await skip(12_000);
  const now = token(addr(0xf103), "JUSTNOW"); pool({ token: now, opened: headNow() - 4, usd: up(0.004), depth: 40_000 }); I.slow = (q) => (q.method === "eth_getLogs" ? 3_000 : 120);
  assert.ok((await s.inkTokenMarket(now)).ways.length > 0, "launched four seconds ago");
  I.slow = 0; await settled(); const bare = await s.inkTokenMarket(none); assert.equal(bare.row.symbol, "NOPOOL"); assert.deepEqual([bare.ways, bare.markets], [[], []], "one that nobody ever opened a pool for is known as that");
  await settled(); await skip(3_000_000); const away = token(addr(0xf105), "MEANWHILE"); pool({ token: away, opened: headNow() - 600, usd: up(0.004), depth: 40_000 }); I.slow = (q) => { if (q.method === "eth_getLogs") throw new Error("refused"); return 120; };
  for (let i = 0; i < 4; i++) { await assert.rejects(s.inkTokenMarket(away), /not read yet/, `launched while nobody asked, and no node hands out its logs (question ${i + 1})`); await skip(3_000); }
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

test("a token whose own pool keeps nearly everything stands marked at the end, also when small pools beside it give most of a test trade back; one with a second market worth the name does not, nor one for which a stranger's later pool is named", async () => {
  ink(); busy(12).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 }));
  // `own`, `side`: what the pool that is named as its own and the others beside it leave of the money (null: the sale is refused; "away": no node plays it).
  // `others`: the dollars in those, which are opened a few minutes later (`later`: or that much)
  const made = (a, symbol, volume, own, side, others, { later = 100, ...o } = {}) => {
    const t = token(addr(a), symbol), opened = I.snapshot + 900, p = pool({ token: t, usd: up(0.001), depth: 54_000, opened, ...(o.fee ? { spacing: 200 } : { hooks: addr(0xab560000 + a) }), ...o }), mark = o.fee ? word(o.fee) : p.hooks.slice(2);
    others.forEach((depth, i) => pool({ token: t, fee: 100_000 - i, spacing: 200, usd: up(0.001), depth, opened: opened + later + i })); said(t, { volume, pool: p.id });
    const says = { own }; I.back.set(t, (_, data) => (data.includes(mark) ? says.own : side)); return [t, says];
  };
  // (a copy of $I/ACC, 2026-12-25: second on the list by volume. A thousandth came back from its own pool with $54,000 in it, 83% from one with a few dollars and a fee of 10%)
  const [bait] = made(0xbd1, "BAIT", 1_350_000, 0.001, 0.83, [400, 300]), [two] = made(0xbd2, "TWO", 900_000, 0.001, 0.97, [15_000]), [named] = made(0xbd3, "NAMED", 800_000, 0.02, 0.97, [900], { fee: 850_000 }), [shut] = made(0xbd4, "SHUT", 700_000, null, 0.9, [400]);
  // (its first pool is an honest small one; the one with the money, which keeps nearly everything, somebody opened later)
  const [first] = made(0xbd6, "FIRST", 650_000, 0.001, 0.97, [900], { later: -500 });
  // (nobody plays its own pool for a while: what a small one gives back proves nothing until then)
  const [late, says] = made(0xbd5, "LATER", 600_000, "away", 0.83, [400]);
  const s = await server(), l = await listOnce(s, (l) => row(l, bait)?.back !== undefined); near(row(l, bait).back, 0.001, 0.02); assert.equal(trapWords(row(l, bait).back).short, "Sells for 0.1%");
  for (const [name, t] of Object.entries({ two, named, shut, first, late })) assert.equal(row(l, t).back, undefined, `${name} is marked`); assert.equal(inOrder(l.rows, "volume").at(-1).address, bait);
  says.own = 0.001; const from = Date.now(); await until(async () => { await settled(); await skip(56_000); return row(await s.inkMarket(), late)?.back !== undefined; }, "it stands there as a good one", 1_500_000); assert.ok(Date.now() - from < 900_000, `after ${((Date.now() - from) / 60_000).toFixed(1)} minutes`);
  // its own page is told which of the ways lead into next to nothing
  const ways = async (t) => (await s.inkTokenMarket(t)).ways.map((w) => (w.slight ? "slight" : "-")).join(" ");
  assert.equal(await ways(bait), "- slight slight"); assert.equal(await ways(shut), "- slight"); assert.equal(await ways(two), "- -"); assert.equal(await ways(named), "- -"); assert.equal(await ways(first), "- -");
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

test("a pool that runs on a program which somebody can replace is known as one; where no node says so it is asked again", async () => {
  ink(); busy(3).forEach((t) => said(t)); const [shell, plainOne, late, none] = [[0xbc1, 0x6e10], [0xbc2, 0x6e20], [0xbc3, 0x6e30], [0xbc4, 0]].map(([a, h]) => { const t = token(addr(a), `P${a}`); pool({ token: t, hooks: addr(h), usd: 0.002 }); said(t); return t; });
  I.inside.set(addr(0x6e10), BigInt(addr(0x77))); I.inside.set(addr(0x6e30), "away"); const s = await server(), loose = async (t) => (await s.inkTokenMarket(t)).markets[0].loose;
  assert.deepEqual([await loose(shell), await loose(plainOne), await loose(late), await loose(none)], [true, undefined, undefined, undefined]);
  I.inside.set(addr(0x6e30), BigInt(addr(0x78))); await skip(61_000); assert.equal(await loose(late), true); const n = I.asked.filter((q) => q.method === "eth_getStorageAt").length; await skip(61_000); await loose(shell); await loose(plainOne); assert.equal(I.asked.filter((q) => q.method === "eth_getStorageAt").length, n, "one answer is enough");
});
