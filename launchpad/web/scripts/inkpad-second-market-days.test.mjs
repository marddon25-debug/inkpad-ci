// What was opened since the site was built, days and weeks ago, in stretches of ten hours: the lists leave most of it out, and nothing that is in use may
// be missing for that. Each test is named after what a person would see. They play on the made-up Ink of inkpad-second-market-world.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { skip, until, addr, ETH, MULTI, BORN, headNow, I, ink, token, pool, said, server, row, near, busy, settled, listOnce, up } from "./inkpad-second-market-world.mjs";

/** Every kept stretch that is taken out of the store from here on, by its key. */
const taken = () => { const got = []; globalThis.__kept = new (class extends Map { get(k) { if (k.includes("ink-pools")) got.push(k); return super.get(k); } })(globalThis.__kept); return got; };
/** A server that is asked for the list until it has read everything and counted its pools. */
const countedOnce = async (rounds = 7) => { const s = await server(); await s.inkMarket(); for (let i = 0; i < rounds; i++) { await settled(); await skip(61_000); await s.inkMarket(); } await settled(); return s; };
/** Launches that nobody trades any more: one in each of the first stretches. */
const sleepers = (n, from, o = () => ({})) => Array.from({ length: n }, (_, i) => { const t = token(addr(from + i), `ASLEEP${i}`); return [t, pool({ token: t, opened: I.snapshot + 36_000 * i + 2_000, hooks: addr(0xbeef), usd: 0.0001, depth: 3_000, ...o(i) })]; });

test("a server that has just started, days after the site was built, reads the last stretches of it only: every token that is traded is on its list with its age and all its pools, and what has slept for days is found by name and by address, with its pool and a way to buy it", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((t) => said(t)); const snap = I.snapshot, asleep = sleepers(5, 0xf110);
  const old = token(addr(0xf101), "OLDTIMER"), main = pool({ token: old, opened: snap + 2_000, usd: up(0.002), depth: 40_000 }), side = pool({ token: old, opened: snap + 30 * 3_600, hooks: addr(0xbeef), fee: 10_000, usd: 0.002, depth: 900 });
  const again = token(addr(0xf102), "AGAIN"); pool({ token: again, opened: snap + 3_000, hooks: addr(0xbeef), usd: 0.003, depth: 3_000 }); pool({ token: again, opened: snap + 55 * 3_600, usd: up(0.003), depth: 30_000 }); const none = token(addr(0xf103), "NOPOOL");
  await countedOnce(); const got = taken(), two = await server({ kept: true }), l = await two.inkMarket(), read = got.length;
  assert.ok(row(l, old) && row(l, again), "the list lacks a token"); assert.equal(row(l, old).born, BORN + snap + 2_000); assert.equal(row(l, again).born, BORN + snap + 3_000, "a token is as old as its first pool");
  const m = await two.inkTokenMarket(old); assert.deepEqual(m.markets.map((x) => x.pool), [main.id, side.id]); await settled(); assert.equal(got.length, read, "a token that is traded needs no older stretch");
  assert.ok(read <= 3, `${read} of 7 stretches were read for the first list`);
  assert.deepEqual((await two.inkSearch("asleep0")).map((r) => r.address), [asleep[0][0]]);
  for (const [i, s] of [[0, two], [3, two], [1, await server({ kept: true })]]) { const [t, its] = asleep[i], x = await s.inkTokenMarket(t); assert.equal(x.markets[0]?.pool, its.id, "its page lacks its pool"); assert.equal(x.ways.length, 1); assert.equal(x.row.born, BORN + its.opened); assert.equal(x.row.symbol, `ASLEEP${i}`); }
  assert.deepEqual((await (await server({ kept: true })).inkSearch(asleep[2][0])).map((r) => r.symbol), ["ASLEEP2"]);
  const bare = await two.inkTokenMarket(none); assert.deepEqual([bare.markets.length, bare.ways.length], [0, 0]); await settled();
});

test("a launch that slept for days and is traded again is on the list the same day, though the server that counts then has only read the last stretches", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((t) => said(t)); const start = headNow(), wakes = (b) => b > start + 2 * 3_600, [[t]] = sleepers(1, 0xf120, () => ({ usd: (b) => (wakes(b) ? up(0.0002)(b) : 0.0001) }));
  await countedOnce(); const got = taken(), two = await server({ kept: true }); assert.ok(!row(await two.inkMarket(), t)); assert.ok(got.length <= 3, `${got.length} stretches`);
  await skip(9 * 3_600_000); said(t, { price: 0.0002, volume: 9_000 }); 
  await until(async () => { await settled(); await skip(60_000); return row(await two.inkMarket(), t) ?? null; }, "it has not come back onto the list", 1_500_000); await settled();
  // (and so on the next server, which has it from that count)
  const three = await server({ kept: true }); assert.ok(row(await three.inkMarket(), t), "a server after that one lacks it"); await settled();
});

test("a month without a new version: what is traded stays on the list however long ago it was launched", async () => {
  ink({ snapshot: headNow() - 585 * 3_600 }); busy(8).forEach((t) => said(t)); const snap = I.snapshot, old = token(addr(0xf131), "MONTH"), main = pool({ token: old, opened: snap + 2_000, usd: up(0.002), depth: 40_000 }), [[asleep, its]] = sleepers(1, 0xf132);
  const s = await countedOnce(16); assert.ok(row(await listOnce(s, (l) => row(l, old)), old)); await skip(27 * 3_600_000);
  const two = await server({ kept: true }); assert.ok(row(await listOnce(two, (l) => row(l, old)), old)); await skip(7 * 3_600_000); await two.inkMarket(); await settled(); await skip(61_000); await two.inkMarket(); await settled();
  const got = taken(), three = await server({ kept: true }); assert.ok(row(await three.inkMarket(), old), "it has fallen out"); assert.ok(got.length <= 4, `${got.length} stretches were read`); assert.equal((await three.inkTokenMarket(old)).markets[0].pool, main.id);
  assert.equal((await three.inkTokenMarket(asleep)).markets[0].pool, its.id); await settled();
  await skip(5 * 86_400_000); const four = await server({ kept: true }); assert.ok(row(await four.inkMarket(), old), "after five days without a visitor it has fallen out"); await settled();
});

test("one of the older stretches does not read: a token that slept in it is not said to have no pool, its page asks again, and no list has it at the price of a pool that somebody else opened for it", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((t) => said(t)); const [[t, its]] = sleepers(5, 0xf140); await countedOnce();
  for (const k of [...globalThis.__kept.keys()]) if (k.includes("ink-pools") && k.includes(":s:0\"")) globalThis.__kept.delete(k);
  const two = await server({ kept: true }), l = await two.inkMarket(); assert.ok(l.rows.length >= 8); I.logs = "silent";
  await assert.rejects(two.inkTokenMarket(t), /not read yet/); I.logs = "ok"; await skip(30_000); assert.equal((await two.inkTokenMarket(t)).markets[0].pool, its.id); await settled();
  // (its first stretch is lost again, and Ink takes half a minute for each question about those days)
  const lose = () => { for (const k of [...globalThis.__kept.keys()]) if (k.includes("ink-pools") && k.includes(":s:0\"")) globalThis.__kept.delete(k); }; lose();
  I.slow = (q) => (q.method === "eth_getLogs" && Number(q.params[0].fromBlock) < I.snapshot + 36_000 ? 30_000 : 120); pool({ token: t, fee: 500, spacing: 10, usd: 0.005, depth: 900, opened: headNow() + 1 }); await skip(20_000);
  const three = await server({ kept: true }), first = await three.inkMarket(); assert.ok(first.rows.length >= 8); assert.equal(row(first, t)?.price, undefined, "it stands on the list by the other one's price");
  I.slow = 0; for (let i = 0; i < 4; i++) { await skip(61_000); await three.inkMarket(); await settled(); } const r = row(await three.inkMarket(), t); assert.ok(r, "it does not come onto the list when they do read"); near(r.price, 0.0001, 0.01); await settled();
});

/** Whether one of the ways that a page offers goes through this pool, and what a page says in short. */
const through = (m, p) => m.ways.some((w) => w.hops?.some((h) => h.key?.hooks === p.hooks && h.key?.fee === p.fee));
const tell = (m) => JSON.stringify({ price: m.row.price, ways: m.ways.map((w) => w.hops?.map((h) => h.key?.fee)), markets: m.markets.map((x) => [x.fee, Math.round(x.depth)]) });

test("a launch that has slept for days, and somebody opens another pool for it, an empty one, one at fifty times the price or one that keeps 89%: its page, the search and the list go by the pool it came with, on every server, and its page still does when the pools have been counted again", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((t) => said(t)); let wakes = Infinity;
  const [[empty, its], [dear, dears], [woken, wokens]] = sleepers(3, 0xf150, (i) => (i < 2 ? {} : { depth: 9_000, usd: (b) => (b < wakes ? 0.0001 : 0.00013 * (1 + (b - wakes) / 1e7)) }));
  const s = await countedOnce(), look = async (n) => { for (let i = 0; i < n; i++) { await skip(61_000); await s.inkMarket(); await settled(); } };
  wakes = headNow() + 5; said(woken, { price: 0.00013, volume: 4_000 }); await skip(20_000); const at = headNow() + 1;
  pool({ token: empty, fee: 500, spacing: 10, usd: 0.0001, depth: 0, opened: at }); pool({ token: dear, fee: 500, spacing: 10, usd: 0.005, depth: 900, opened: at }); pool({ token: woken, fee: 893_420, spacing: 200, usd: 0.00013, depth: 40, opened: at });
  const right = async (of, when, listed = true) => {
    const l = await of.inkMarket();
    for (const [t, p, usd] of [[empty, its, 0.0001], [dear, dears, 0.0001], [woken, wokens, 0.00013]]) {
      const m = await of.inkTokenMarket(t), [found] = await of.inkSearch(t), r = row(l, t), who = `${when}, ${m.row.symbol}`;
      assert.ok(through(m, p) && m.markets.some((x) => x.pool === p.id), `${who}: its page lacks the pool it came with: ${tell(m)}`);
      near(m.row.price, usd, 0.01); near(found.price, usd, 0.01); assert.equal(m.row.born, BORN + p.opened, `${who}: it is as old as its first pool`);
      if (listed) assert.ok(!r || Math.abs(r.price / usd - 1) < 0.01, `${who}: the list has it at $${r?.price}`);
    }
    return l;
  };
  await look(3); assert.ok(row(await right(s, "minutes later"), woken), "what is traded again is back on the list");
  assert.ok(row(await right(await server({ kept: true }), "on a server that has just started"), woken), "and on that of a server that has just started");
  await skip(7 * 3_600_000); await look(4); await right(s, "counted again", false); await right(await server({ kept: true }), "counted again, another server", false); await settled();
});

test("what the lists leave out costs a server that has just started next to nothing: the page of a launch that sleeps reads the one stretch it came in, that of a token without a pool none, and a list one more when somebody has opened another pool for such a launch", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((t) => said(t)); const asleep = sleepers(5, 0xf160), none = token(addr(0xf16a), "NOPOOL"), today = token(addr(0xf16b), "TODAY");
  pool({ token: today, opened: headNow() - 3_000, usd: up(0.004), depth: 40_000 }); said(today, { price: 0.004 });
  const s = await countedOnce(), got = taken(), cost = async (f) => { const n = got.length, r = await f(); await settled(); return [r, got.length - n]; };
  const two = await server({ kept: true }), [, usual] = await cost(() => two.inkMarket()), [m, one] = await cost(() => two.inkTokenMarket(asleep[1][0]));
  assert.equal(m.markets[0]?.pool, asleep[1][1].id); assert.equal(one, 1, `${one} stretches for one page`);
  for (const [t, what] of [[asleep[1][0], "the same page once more"], [none, "one that nobody ever opened a pool for"], [today, "one of today"]]) { const [x, n] = await cost(() => two.inkTokenMarket(t)); assert.equal(n, 0, `${what}: ${n} stretches`); assert.equal(x.ways.length, t === none ? 0 : 1, what); }
  pool({ token: asleep[3][0], fee: 500, spacing: 10, usd: 0.0001, depth: 0, opened: headNow() + 1 }); await skip(70_000); await s.inkMarket(); await settled();
  const three = await server({ kept: true }), [, n] = await cost(() => three.inkMarket()); assert.equal(n, usual + 1, `${n} stretches for a list, and ${usual} before`);
});

test("four weeks after the site was built nothing is left of the counts (the store was emptied, or a new version keeps them under another name): what was launched on the first day and is traded every day is on the list", async () => {
  ink({ snapshot: headNow() - 640 * 3_600 }); busy(8).forEach((t) => said(t)); const t = token(addr(0xf170), "EVERYDAY"), its = pool({ token: t, opened: I.snapshot + 2_000, hooks: addr(0xbeef), depth: 6_000, usd: up(0.0001) }); said(t, { price: 0.0001, volume: 50_000 });
  const s = await countedOnce(18); assert.ok(row(await listOnce(s, (l) => row(l, t)), t)); const two = await server({ kept: true }); assert.ok(row(await two.inkMarket(), t), "nor is it on that of a server that starts now");
  assert.equal((await two.inkTokenMarket(t)).markets[0].pool, its.id); await settled();
});

test("four weeks after the site was built somebody opens another pool, at fifty times the price, for a launch that slept all the time: the list, the search and its page go by the pool it came with, also when the pools have been counted again, and its page names each pool once", async () => {
  ink({ snapshot: headNow() - 640 * 3_600 }); busy(8).forEach((t) => said(t)); let wakes = Infinity;
  const [[t, its]] = sleepers(1, 0xf1a0, () => ({ depth: 9_000, usd: (b) => (b < wakes ? 0.0001 : 0.00013 * (1 + (b - wakes) / 1e7)) }));
  const s = await countedOnce(18), look = async (n) => { for (let i = 0; i < n; i++) { await skip(61_000); await s.inkMarket(); await settled(); } };
  const right = async (of, when) => {
    const r = row(await of.inkMarket(), t), m = await of.inkTokenMarket(t), [found] = await of.inkSearch(t), pools = m.markets.map((x) => x.pool);
    assert.ok(r, `${when}: it is not on the list`); near(r.price, 0.00013, 0.01); near(found.price, 0.00013, 0.01); near(m.row.price, 0.00013, 0.01);
    assert.ok(through(m, its) && pools.includes(its.id), `${when}: ${tell(m)}`); assert.equal(new Set(pools).size, pools.length, `${when}: a pool stands twice on its page`); assert.equal(r.born, BORN + its.opened);
  };
  wakes = headNow() + 5; await skip(20_000); pool({ token: t, fee: 500, spacing: 10, usd: 0.005, depth: 900, opened: headNow() + 1 });
  await look(3); await right(s, "minutes later"); await skip(7 * 3_600_000); await look(4); await right(s, "counted again"); await right(await server({ kept: true }), "counted again, another server");
  await skip(7 * 3_600_000); await look(4); await right(await server({ kept: true }), "counted twice more");
  pool({ token: t, fee: 100, spacing: 1, usd: 0.005, depth: 0, opened: headNow() + 1 }); await look(2); await right(s, "a third pool"); await right(await server({ kept: true }), "a third pool, another server"); await settled();
});

test("nine hundred launches since the site was built, and a node that takes a second for the names of a hundred and fifty: a server that has just started has them on its first list", async () => {
  ink(); const all = busy(900, { opened: I.snapshot + 600 }); all.forEach((t) => said(t));
  I.slow = (q) => (q.method === "eth_call" && String(q.params[0].to ?? "").toLowerCase() === MULTI ? 1_000 : 120); const s = await server(), l = await s.inkMarket(); I.slow = 0;
  const there = l.rows.filter((r) => all.includes(r.address)).length; await settled(); assert.ok(there >= 800, `${there} of them`);
});

test("a token whose first pool was given up with three dollars in it, and which is traded in its second one: the list tells what stands in that one", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((x) => said(x)); const [[t, dead]] = sleepers(1, 0xf180, () => ({ depth: 3 })), live = pool({ token: t, opened: I.snapshot + 3_000, usd: up(0.0001), depth: 9_000 });
  said(t, { pool: dead.id, price: 0.0001, volume: 0, liquidity: { usd: 90_000 }, more: [{ chainId: "ink", pairAddress: live.id, baseToken: { address: t }, quoteToken: { address: ETH }, volume: { h24: 4_000 }, liquidity: { usd: 18_000 }, priceUsd: "0.0001" }] });
  const s = await countedOnce(); // (what DexScreener says of all its pools is asked for again after an hour and a half)
  for (let i = 0; i < 14; i++) { await skip(660_000); await s.inkMarket(); await settled(); await skip(30_000); await s.inkMarket(); await settled(); }
  const r = row(await s.inkMarket(), t); assert.ok(r, "it is not on the list"); assert.ok(r.depth < 30_000, `$${r.depth} are told as its liquidity`);
});

test("sixty empty pools that strangers opened for a launch that sleeps, and three for one that nobody has bought yet: pages and search still know its own pool", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((x) => said(x)); const [[t, its]] = sleepers(1, 0xf190); for (let i = 0; i < 60; i++) pool({ token: t, fee: 100 + i, spacing: 1, usd: 0.0001, depth: 0, opened: I.snapshot + 3_000 + i });
  const first = token(addr(0xf191), "UNBOUGHT"), own = pool({ token: first, usd: 0.0001, depth: 0, hooks: addr(0xbeef), opened: headNow() - 900 }); for (let i = 0; i < 3; i++) pool({ token: first, usd: 0.0001, depth: 0, fee: 500 + i, opened: headNow() - 800 + i });
  const s = await countedOnce(), m = await s.inkTokenMarket(t), [r] = await s.inkSearch("asleep0"); assert.ok(through(m, its), `the page of the one that sleeps: ${tell(m)}`); near(m.row.price, 0.0001); near(r.price, 0.0001);
  assert.ok(through(await s.inkTokenMarket(first), own), "the page of the one that nobody has bought yet"); await settled();
});
