// What INK's servers read once and share with each other, and what they never take from there: each test is named after what a person would see.
// They play on the made-up Ink of inkpad-second-market-world.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { pause, skip, until, word, addr, USDC, VELO, SLIP, BORN, headNow, ETH_USD, I, ink, token, pool, said, server, timed, row, near, busy, settled, shown, questions, listOnce, inOrder, slowly, boards, inUse, logsRead, allRead, lastRead, till, up, missing } from "./inkpad-second-market-world.mjs";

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

test("the list on a server that has just started, while Ink takes seconds to say where all its pools stand: it begins with what another one has read, also hours ago, with the prices of now; then it reads all of them itself and keeps that for the others", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(24); all.forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); let cut = Infinity;
  const t = token(addr(0xeb), "MOVES"); pool({ token: t, usd: (b) => (b > cut ? 0.003 : 0.001 * (1 + b / 1e10)), depth: 50_000 }); said(t, { volume: 400_000, change: 7 });
  await inUse(); await skip(600_000); cut = headNow(); await skip(60_000);
  slowly(); I.asked = []; const two = await server({ kept: true }), l = await timed(() => two.inkMarket()); assert.equal(allRead(30), 0, "all pools were read"); assert.ok(l.ms < 3_900, `the list took ${l.ms} ms`);
  near(row(l.r, t).price, 0.003); near(row(l.r, t).change, 200); assert.ok(all.every((x, i) => row(l.r, x)?.price > 0 && row(l.r, x).volume === 90_000 - i * 900)); await settled();
  // what was read hours ago is good enough to begin with: the prices are those of now, a token launched meanwhile is there, and no change is counted from another time than yesterday
  const kept = boards().length, late = token(addr(0xebb), "NIGHTLY"); await skip(3 * 3_600_000); pool({ token: late, opened: headNow() + 1, usd: 0.005, depth: 30_000 }); await skip(120_000); I.asked = [];
  const three = await server({ kept: true }), l3 = await timed(() => three.inkMarket()); assert.ok(l3.ms < 3_900, `the list took ${l3.ms} ms`); near(row(l3.r, t).price, 0.003); assert.equal(row(l3.r, t).change, 7); near(row(l3.r, late)?.price, 0.005); assert.ok(all.every((x) => row(l3.r, x)?.price > 0)); assert.equal(l3.r.part, true, "what the pools hold is that of hours ago, and it does not say so");
  await settled(); assert.ok(allRead(24) >= 1, "nothing was read"); assert.ok(boards().length > kept, "what it read was not kept"); await skip(26_000); near(row(await three.inkMarket(), t).change, 200); await settled();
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

test("the terminal after a quiet night asks for a token and for the list at the same moment: the list has the prices of now, all pools are read once, and it is whole at its next look", async () => {
  for (const [wait, late] of [[0, true], [0, false], [1_000, true], [2_500, true]]) {
    ink({ snapshot: headNow() - 30_000 }); const all = busy(30); all.forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); let cut = Infinity; const t = token(addr(0xebd), "TRIPLED"); pool({ token: t, usd: (b) => up(b > cut ? 0.003 : 0.001)(b), depth: 50_000 }); said(t, { volume: 400_000 });
    await inUse(); await skip(late ? 9 * 3_600_000 : 300_000); cut = headNow(); await skip(60_000);
    slowly(); I.asked = []; const s = await server({ kept: true }), page = s.inkTokenMarket(all[3]); await pause(wait); const first = await timed(() => s.inkMarket()); near((await page).row.price, 0.001); assert.ok(first.ms < 3_900, `the list took ${first.ms} ms`); near(row(first.r, t).price, 0.003); if (late) assert.equal(first.r.part, true);
    await settled(); await skip(6_000); await s.inkMarket(); await settled(); await skip(20_000); const l = await s.inkMarket(); await settled(); assert.equal(l.part, false, `asked ${wait} ms later: the list still goes by the old one`); near(row(l, t).price, 0.003); assert.equal(allRead(40), late ? 1 : 0);
  }
});

test("a pool that no node says anything about, on a server that begins with what was read hours ago: its token is not told at the price of then", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(20).forEach((t) => said(t)); let cut = Infinity; const t = token(addr(0xebc), "OLDER"); pool({ token: t, usd: (b) => (b > cut ? 0.004 : 0.001 * (1 + b / 1e10)), depth: 50_000 }); said(t, { volume: 400_000 });
  await inUse(); await skip(300_000); cut = headNow(); await skip(4 * 3_600_000); I.holes = (p, n) => p.token === t && n > cut; const s = await server({ kept: true }), l = await s.inkMarket(); assert.ok(!(row(l, t)?.price > 0), `told at ${row(l, t)?.price}`); await settled();
  I.holes = null; await skip(620_000); await s.inkMarket(); await settled(); await skip(26_000); near(row(await s.inkMarket(), t)?.price, 0.004); await settled();
});

test("at the half hour's renewal: a token launched seconds before another server reads all pools, and one whose logs come half a minute late, are on both servers' lists within three minutes, and stay there", async () => {
  for (const lag of [0, 30]) {
    ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const one = await inUse(), at = lastRead(), two = await server({ kept: true }); await two.inkMarket(); await settled();
    for (const m of [10, 20, 29.8]) { await till(at + m * 60_000); for (const s of [one, two]) await s.inkMarket(); await settled(); }
    const t = token(addr(0xf001), "JUSTNOW"), from = Date.now(); pool({ token: t, opened: headNow() + 2, usd: up(0.004), depth: 40_000 }); said(t, { volume: 250_000 }); I.lag = lag;
    await till(from + 20_000); await one.inkMarket(); await settled(); await till(from + 45_000); I.lag = 0; const m = await missing([one, two], [t], from, 6); assert.ok(m < 3, `logs ${lag} s late: missing for ${m.toFixed(1)} minutes`);
    await skip(900_000); assert.equal(await missing([one, two], [t], from, 1), 0);
  }
});

test("forty minutes on three servers with 250 launches an hour: no token is missing from any list for more than three minutes", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(20).forEach((t) => said(t)); let seed = 11; const rnd = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647, servers = [await inUse(), await server({ kept: true }), await server({ kept: true })], start = Date.now() + 5_000, born = [];
  for (let t = start; t < start + 36 * 60_000; t -= Math.log(1 - rnd()) * 14_400) { const a = token(addr(0x6000_0000 + born.length), `N${born.length}`); pool({ token: a, opened: Math.ceil(t / 1000) - BORN, usd: up(0.002), depth: 8_000 }); born.push({ a, t, gone: 0 }); }
  for (const due = servers.map((_, i) => start + 7_000 * i); Math.min(...due) < start + 40 * 60_000; ) {
    const i = due.indexOf(Math.min(...due)); await till(due[i]); const l = new Set((await servers[i].inkMarket()).rows.map((r) => r.address)), now = Date.now();
    for (const x of born) if (x.t < now && !l.has(x.a)) x.gone = now - x.t;
    due[i] = Date.now() + 15_000 + 45_000 * rnd();
  }
  await settled(); assert.ok(born.length > 120); assert.deepEqual(born.filter((x) => x.gone > 180_000).map((x) => (x.gone / 60_000).toFixed(1)), [], "minutes that they were missing");
});

test("the most traded launch of the last half hour, among a hundred others: a server that has just started has its volume within a minute", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(30).forEach((t, i) => said(t, { volume: 90_000 - i * 900 })); await inUse(); const at = lastRead(), from = headNow();
  const many = Array.from({ length: 104 }, (_, i) => { const t = token(addr(0x6100_0000 + i), `N${i}`); pool({ token: t, opened: from + 5 + 14 * i, usd: up(0.002), depth: 8_000 }); if (i % 5 < 2) said(t, { volume: 300 + i }); return t; }), hot = many[70]; said(hot, { volume: 900_000 });
  await till(at + 26 * 60_000); const s = await server({ kept: true }), began = Date.now(), l = await until(async () => { const l = await s.inkMarket(); if (row(l, hot)?.volume) return l; await skip(24_000); return null; }, "its volume is missing", 300_000);
  assert.ok(Date.now() - began < 60_000, `after ${(Date.now() - began) / 1000} s`); assert.equal(inOrder(l.rows, "volume")[0].address, hot); await settled();
});

test("a server that nobody asked for five hours reads all pools and keeps that for the others: its own list, and that of the next one, have every token launched meanwhile", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(20).forEach((t) => said(t)); const one = await inUse(), from = Date.now(), b0 = headNow();
  const many = Array.from({ length: 700 }, (_, i) => { const t = token(addr(0x6500_0000 + i), `N${i}`); pool({ token: t, opened: b0 + 60 + 25 * i, usd: up(0.002), depth: 8_000 }); said(t, { volume: 1_000 + i }); return t; });
  await till(from + 18_000_000); I.slow = (q) => (q.method === "eth_getLogs" ? 900 : 300); let began = Date.now(), m = await missing([one], many, began, 3); assert.ok(m < 2, `its own list: missing for ${m.toFixed(1)} minutes`);
  I.slow = 0; const two = await server({ kept: true }); began = Date.now(); m = await missing([two], many, began, 3); assert.ok(m < 1, `the next one's: missing for ${m.toFixed(1)} minutes`);
  const l = await two.inkMarket(); assert.ok(many.every((t) => row(l, t).volume > 0), "volumes are missing"); await settled();
});

test("tokens that stand empty when they are launched, and that everybody buys five minutes later, are on the list ten minutes after that at the latest", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const s = await inUse(), b0 = headNow() + 5, many = Array.from({ length: 24 }, (_, i) => {
    const cut = b0 + 75 * i + 300, t = token(addr(0x6300_0000 + i), `S${i}`); pool({ token: t, opened: cut - 300, usd: (b) => up(b > cut ? 0.004 : 0.002)(b), depth: (b) => (b > cut ? 60_000 : 45) }); said(t, { volume: 80_000 + i }); return { t, cut, gone: 0 }; });
  while (headNow() < b0 + 24 * 75 + 1_000) { const l = await s.inkMarket(), now = headNow(); for (const x of many) if (now > x.cut && !row(l, x.t)) x.gone = now - x.cut; await settled(); await skip(40_000); }
  const worst = Math.max(...many.map((x) => x.gone)) / 60; assert.ok(worst < 11, `one was missing for ${worst.toFixed(1)} minutes`);
});

test("a trap launched after all pools were read, with a second pool of its owner's that looks deeper: marked within a quarter of an hour", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(8).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const s = await inUse(), t = token(addr(0xbf8), "TWOPOOLS"), o = headNow() + 1, own = pool({ token: t, opened: o, usd: up(0.001), depth: 30_000 });
  pool({ token: t, opened: o, fee: 10_000, spacing: 200, usd: up(0.001), depth: 45_000 }); I.back.set(t, 0.001); said(t, { volume: 1_400_000, pool: own.id });
  let first = 0; for (let i = 0; i < 25; i++) { await skip(56_000); const l = await s.inkMarket(); await settled(); if (inOrder(l.rows, "volume")[0].address === t) first++; } assert.ok(first <= 15, `it led the list for ${first} minutes`);
});

test("the first hours after a new snapshot of all tokens, whose pools do not say when they were opened: what one server has read serves the others all the same", async () => {
  const head = headNow(), back = 3_600; ink({ snapshot: head - back }); for (let i = 0; i < 100; i++) { const t = token(addr(0x6400_0000 + i), `H${i}`); pool({ token: t, opened: i < 25 ? head - back - 3_000 * (i + 1) : head - back - 500_000 - i, usd: up(0.002), depth: 20_000 }); said(t); }
  await inUse(); I.asked = []; for (let i = 0; i < 3; i++) { const s = await server({ kept: true }); assert.equal((await s.inkMarket()).rows.length, 101 - 1); await settled(); await skip(240_000); } assert.equal(allRead(110), 0, "each server read all pools");
});

test("a real token launched after all pools were read, and an older copy with $1,500 behind it: the search names the real one first, also on a server that nobody asks for lists", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const copy = token(addr(0xfc1), "KRAKN"); pool({ token: copy, usd: up(0.001), depth: 1_500 }); said(copy, { volume: 300 }); const lists = await inUse(), pages = await server({ kept: true }); await pages.inkTokenMarket(copy); await settled();
  const real = token(addr(0xfc2), "KRAKN"), from = Date.now(); pool({ token: real, opened: headNow() + 1, usd: up(0.004), depth: 80_000 }); said(real, { volume: 900_000 }); await skip(60_000);
  for (let i = 0; i < 24; i++) { for (const [what, s] of [["lists", lists], ["pages", pages]]) { if (s === lists) await s.inkMarket(); const f = await s.inkSearch("krakn"); if (Date.now() - from > 130_000) assert.deepEqual(f.map((r) => r.address), [real, copy], `${what}: ${((Date.now() - from) / 60_000).toFixed(1)} minutes later the copy comes first`); } await settled(); await skip(118_000); }
});

test("an honest token that keeps 80% of every sale for its first four minutes, as a stop for bots, is called a trap for no longer than three minutes more", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(8).forEach((t, i) => said(t, { volume: 90_000 - i * 1_000 })); const s = await inUse(), lines = [], start = Date.now(), waits = [1, 7, 12, 18.5, 24]; let marked = 0;
  while (Date.now() < start + 34 * 60_000) {
    if (waits.length && Date.now() >= start + waits[0] * 60_000) { waits.shift(); const k = lines.length, t = token(addr(0xe00 + k), `TAXED${k}`), end = Date.now() + 240_000; pool({ token: t, opened: headNow() + 1, usd: up(0.001), depth: 30_000 }); I.back.set(t, () => (Date.now() < end ? 0.2 : 0.97)); said(t, { volume: 900_000 + k }); lines.push({ t, end, bad: 0 }); }
    const l = await s.inkMarket(); await settled(); for (const x of lines) if (row(l, x.t)?.back !== undefined) { marked++; x.bad = Math.max(x.bad, Date.now() - x.end); } await skip(26_000);
  }
  assert.ok(marked > 0, "(none was ever marked)"); assert.deepEqual(lines.filter((x) => x.bad > 180_000).map((x) => (x.bad / 60_000).toFixed(1)), [], "minutes after the tax had ended");
});

test("a token launched ten minutes before all pools are read, that falls to a quarter of its first price after it: every server says so", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const s = await inUse(), at = lastRead(); await till(at + 1_200_000); await s.inkMarket(); await settled(); const o = headNow() + 1, t = token(addr(0xfd1), "FELL"); let cut = Infinity;
  pool({ token: t, opened: o, usd: (b) => up(b > cut ? 0.00000126 : b <= o + 5 ? 0.00000125 : 0.000005)(b), depth: 30_000 }); said(t, { volume: 80_000, price: 0.000005, change: 0 }); await till(at + 1_806_000); await s.inkMarket(); await settled(); await skip(26_000); await s.inkMarket(); await settled();
  // (all pools have been read again; what DexScreener counts from is its first trade, not the price that its pool was opened with)
  cut = headNow(); said(t, { volume: 80_000, price: 0.00000126, change: -74.8 }); await skip(660_000); const two = await server({ kept: true });
  for (let i = 0; i < 4; i++) { for (const [what, x] of [["the one that read them", s], ["a new one", two]]) { const c = row(await x.inkMarket(), t)?.change; if (i) assert.ok(c < -70 && c > -80, `${what}: ${c}%`); } await settled(); await skip(300_000); }
});

test("a token launched today that has just fallen to a quarter: a server that starts minutes later, with the volumes another one kept before that, says so from its first list on", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const s = await inUse(), half = 1_800_000, turn = Math.ceil((Date.now() + 900_000) / half) * half, look = async () => { await s.inkMarket(); await settled(); await skip(26_000); await s.inkMarket(); await settled(); };
  await till(turn - 660_000); const o = headNow() + 1, t = token(addr(0xfd2), "DROPPED"); let cut = Infinity; pool({ token: t, opened: o, usd: (b) => up(b > cut ? 0.00000126 : b <= o + 5 ? 0.00000125 : 0.000005)(b), depth: 30_000 }); said(t, { volume: 80_000, price: 0.000005, change: 0 });
  await till(turn - 60_000); await look(); await till(turn + 640_000); await look(); assert.ok([...globalThis.__kept.keys()].some((k) => k.includes("ink-volumes") && k.includes(`${turn / half}`)), "(its volumes were not kept)");
  cut = headNow(); said(t, { volume: 80_000, price: 0.00000126, change: -74.8 }); await skip(120_000); const two = await server({ kept: true }), c = row(await two.inkMarket(), t)?.change; assert.ok(c < -70 && c > -80, `${c}%`); await settled();
});

test("a token launched minutes ago is counted from its first trade on the list as on its own page, and not from the price that its pool was opened with", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const s = await inUse(), o = headNow() + 1, t = token(addr(0xfd3), "SNIPED"); pool({ token: t, opened: o, usd: (b) => up(b <= o + 2 ? 0.000001 : 0.000002)(b), depth: 30_000 }); said(t, { volume: 80_000, price: 0.000002, change: -50 });
  await skip(60_000); await s.inkMarket(); await settled(); await skip(26_000); near(row(await s.inkMarket(), t)?.change, -50, 0.05); near((await s.inkTokenMarket(t)).row.change, -50, 0.05); await settled();
});

test("the page of a token launched today, on a server that has just started and has heard of no volumes yet: its change is counted from the first trade there, too", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const s = await inUse(), at = lastRead(); await till(at + 1_300_000); const o = headNow() + 1, t = token(addr(0xfd4), "SNIPED2"); pool({ token: t, opened: o, usd: (b) => up(b <= o + 2 ? 0.000001 : 0.000002)(b), depth: 30_000 });
  said(t, { volume: 80_000, price: 0.000002, change: -50 }); await till(at + 1_806_000); await s.inkMarket(); await settled(); await skip(26_000); await s.inkMarket(); await settled(); for (const k of globalThis.__kept.keys()) if (k.includes("ink-volumes")) globalThis.__kept.delete(k);
  const two = await server({ kept: true }), page = await two.inkTokenMarket(t); near(page.row.price, 0.000002); near(page.row.change, -50, 0.05); await settled();
});

test("no node knows yesterday any more: the list goes on out of what was read before, on a server that has just started as well, and new tokens come onto it", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(20); all.forEach((t) => said(t)); const one = await inUse(); I.holes = (_, n) => { if (n < headNow() - 80_000) throw new Error("missing trie node"); return false; };
  const two = await server({ kept: true }), first = await two.inkMarket(); assert.ok(all.every((t) => row(first, t)?.price > 0)); await settled();
  await skip(2_000_000); const t = token(addr(0xfe1), "AFTER"), from = Date.now(); pool({ token: t, opened: headNow() + 1, usd: up(0.002), depth: 30_000 }); said(t, { volume: 700_000 }); all.forEach((x) => said(x, { volume: 6_000 }));
  const m = await missing([one, two], [t], from, 14); assert.ok(m < 3, `missing for ${m.toFixed(1)} minutes`); const three = await server({ kept: true }), l3 = await three.inkMarket(); assert.ok(row(l3, t)?.price > 0 && all.every((x) => row(l3, x)?.price > 0)); await settled(); await skip(26_000);
  for (const [what, s] of [["the first", one], ["the second", two], ["one that has just started", three]]) { const l = await s.inkMarket(); assert.equal(row(l, t)?.volume, 700_000, what); assert.ok(all.every((x) => row(l, x)?.volume === 6_000), `${what}: the volumes of before`); await settled(); }
});

test("the money is taken out of a token's old pool right after all pools were read, and the empty pool's price is moved up: it does not lead by market cap, on a server that starts then as little as on one that runs on", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(40).forEach((t, i) => said(t, { volume: 5_000 + i })); let cut = Infinity, top = 0;
  const t = token(addr(0xfe2), "EMPTIED"); pool({ token: t, opened: headNow() - 200_000, usd: (b) => (b > cut ? 10 : up(0.001)(b)), depth: (b) => (b > cut ? 0 : 20_000) }); said(t, { volume: 500, price: 0.001, liquidity: { usd: 0 } });
  const one = await inUse(), leads = (l) => inOrder(l.rows, "top")[0].address === t; await till(lastRead() + 1_801_000); await one.inkMarket(); await settled(); await skip(27_000); assert.ok(row(await one.inkMarket(), t)?.price > 0); await settled();
  cut = headNow() + 1; await skip(40_000); const two = await server({ kept: true }), first = await two.inkMarket(); assert.ok(!leads(first), `the first list begins with it, as a token of ${row(first, t)?.cap} dollars`); await settled();
  const from = Date.now(); for (let i = 0; i < 40; i++) { await skip(26_000); for (const s of [one, two]) if (leads(await s.inkMarket())) top = Date.now() - from; await settled(); } assert.ok(top < 660_000, `it led for ${(top / 60_000).toFixed(1)} minutes`);
});

test("a server whose own look at all pools came back with holes in it, seconds after another server's: it has every token within ten minutes, and not only with its next look half an hour later", async () => {
  ink({ snapshot: headNow() - 30_000 }); const all = busy(120); all.forEach((t) => said(t)); await inUse(); const kept = new Map(globalThis.__kept);
  // (what the first one has read is there a moment after the second one asked for it, and about every fifth pool no node says anything that once)
  for (const k of boards()) globalThis.__kept.delete(k); let holes = true; const lost = new Set(I.pools.filter((p) => p.token !== USDC).filter((_, i) => i % 5 === 0)); I.holes = (p) => holes && lost.has(p);
  const two = await server({ kept: true }), first = await two.inkMarket(); holes = false; for (const [k, v] of kept) globalThis.__kept.set(k, v); await settled(); assert.ok(all.some((t) => !row(first, t)));
  const from = Date.now(); let few = 0; for (let i = 0; i < 45; i++) { await skip(26_000); const l = await two.inkMarket(); if (all.some((t) => !row(l, t))) few = Date.now() - from; await settled(); } assert.ok(few < 660_000, `tokens were missing for ${(few / 60_000).toFixed(1)} minutes`);
});

test("the logs of new pools did not come when a server read all pools, seconds after another one: ten minutes later nobody is told any more that a part is missing", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(60).forEach((t) => said(t)); await inUse(); const kept = new Map(globalThis.__kept); for (const k of boards()) globalThis.__kept.delete(k);
  I.logs = "silent"; const two = await server({ kept: true }), first = await two.inkMarket(); I.logs = "ok"; for (const [k, v] of kept) globalThis.__kept.set(k, v); await settled(); assert.equal(first.part, true);
  const from = Date.now(); let part = 0; for (let i = 0; i < 45; i++) { await skip(26_000); if ((await two.inkMarket()).part) part = Date.now() - from; await settled(); } assert.ok(part < 660_000, `it said so for ${(part / 60_000).toFixed(1)} minutes`);
});

test("DexScreener refuses this server: a token that keeps nearly all of every trade by itself is marked within minutes all the same; an honest one is not, whatever pools strangers have opened for it", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(20).forEach((t) => said(t)); I.dex = "refuses"; const old = headNow() - 40_000, trap = token(addr(0xfe3), "KEEPS"); pool({ token: trap, opened: old, usd: up(0.002), depth: 400_000 }); I.back.set(trap, 0.001);
  // (one with a stranger's pool that looks deeper and takes 39% of each trade, and one whose deepest pool runs a stranger's program)
  const [fee, program] = [[0xfe4, "FEE", { fee: 390_000 }], [0xfe5, "PROGRAM", { hooks: addr(0xdead) }]].map(([a, symbol, o]) => { const t = token(addr(a), symbol); pool({ token: t, opened: old, usd: up(0.003), depth: 90_000 }); pool({ token: t, opened: old + 9, usd: up(0.003), depth: 300_000, ...o }); I.back.set(t, (_, data) => (data.includes(word(390_000)) || data.includes(addr(0xdead).slice(2)) ? 0.02 : 0.96)); return t; });
  const s = await server(), from = Date.now(); let marked = null; for (let i = 0; i < 40; i++) { const l = await s.inkMarket(); await settled(); if (marked === null && row(l, trap)?.back !== undefined) marked = Date.now() - from; for (const t of [fee, program]) assert.equal(row(l, t)?.back, undefined, "an honest token is marked"); await skip(26_000); }
  assert.ok(marked !== null && marked < 300_000, `marked after ${marked === null ? "more than 17" : (marked / 60_000).toFixed(1)} minutes`);
});

test("a token that is paid with a coin launched minutes ago, on a server that has just started and is only asked for pages: its page has a price and a way to buy it", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(30).forEach((t) => said(t)); await inUse(); await skip(300_000);
  const c = token(addr(0xfe6), "NEWCOIN"), t = token(addr(0xfe7), "ONCOIN"); pool({ token: c, opened: headNow() + 1, usd: up(0.01), depth: 80_000 }); said(c, { volume: 200_000, price: 0.01 }); (I.usd ??= new Map()).set(c, 0.01);
  pool({ token: t, coin: c, opened: headNow() + 2, usd: up(0.002), depth: 40_000 }); said(t, { volume: 90_000, price: 0.002 }); await skip(120_000);
  const two = await server({ kept: true }); let without = 0; const from = Date.now(); for (let i = 0; i < 30; i++) { const p = await two.inkTokenMarket(t); if (!(p.row.price > 0) || !p.ways.length) without = Date.now() - from; await settled(); await skip(28_000); }
  assert.ok(without < 660_000, `nothing of that for ${(without / 60_000).toFixed(1)} minutes`); assert.equal((await two.inkTokenMarket(t)).ways.length, 1);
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

test("launches that DexScreener names a minute later, while it does not say all about the dollar and is asked again every minute: every one is on the list within three minutes, and stays there", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const side = token(addr(0xc3), "SIDE", { supply: 1e5 }), small = pool({ token: side, coin: USDC, usd: up(12), depth: 5_000 }); said(side, { price: 12 }); said(USDC, { pool: small.id, price: 1, volume: 1_000 }); I.refuse = (path) => path.startsWith("/token-pairs"); const s = await inUse(), b0 = headNow() + 5, many = Array.from({ length: 24 }, (_, i) => { const t = token(addr(0x6800_0000 + i), `FRESH${i}`); pool({ token: t, opened: b0 + 60 * i, usd: up(0.002), depth: 3_000 + 500 * i }); return { t, cut: b0 + 60 * i, known: false, gone: 0 }; });
  while (headNow() < b0 + 24 * 60 + 900) {
    const l = await s.inkMarket(), now = headNow();
    many.forEach((x, i) => { if (now > x.cut && !row(l, x.t)) x.gone = now - x.cut; if (!x.known && now > x.cut + 60) { x.known = true; said(x.t, { price: 0.002, volume: 2_000 + i, liquidity: { usd: 6_000 + 1_000 * i } }); } });
    await settled(); await skip(26_000);
  }
  assert.deepEqual(many.filter((x) => x.gone > 180).map((x) => (x.gone / 60).toFixed(1)), [], "minutes after the launch at which one was missing");
});

test("small launches, with $60 to $405 in their pools, that DexScreener knows at once: none of them is on the list, gone when all pools are looked at again, and back later", async () => {
  ink({ snapshot: headNow() - 30_000 }); busy(12).forEach((t) => said(t)); const s = await inUse(), b0 = headNow() + 5, many = Array.from({ length: 24 }, (_, i) => { const t = token(addr(0x6700_0000 + i), `SMALL${i}`); pool({ token: t, opened: b0 + 60 * i, usd: up(0.002), depth: 60 + 15 * i }); said(t, { price: 0.002, volume: 900 + i, liquidity: { usd: 120 + 30 * i } }); return { t, usd: 60 + 15 * i, seen: false, gone: 0, away: 0 }; });
  while (headNow() < b0 + 24 * 60 + 1_900) {
    const l = await s.inkMarket(), now = Date.now();
    for (const x of many) { const on = !!row(l, x.t); if (on) { if (x.gone) x.away = Math.max(x.away, now - x.gone); x.seen = true; x.gone = 0; } else if (x.seen && !x.gone) x.gone = now; }
    await settled(); await skip(26_000);
  }
  assert.deepEqual(many.filter((x) => x.away > 60_000 || x.gone).map((x) => `$${x.usd}: ${x.gone ? "gone" : `away for ${(x.away / 60_000).toFixed(1)} minutes`}`), [], "these came and went"); assert.deepEqual(many.filter((x) => x.usd >= 210 && !x.seen).map((x) => x.usd), [], "these never came");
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

// ── What was opened since the site was built, in stretches of ten hours ─────────────────────────────────────────────────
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

test("one of the older stretches does not read: a token that slept in it is not said to have no pool, its page asks again", async () => {
  ink({ snapshot: headNow() - 74 * 3_600 }); busy(8).forEach((t) => said(t)); const [[t, its]] = sleepers(5, 0xf140); await countedOnce();
  for (const k of [...globalThis.__kept.keys()]) if (k.includes("ink-pools") && k.includes(":s:0\"")) globalThis.__kept.delete(k);
  const two = await server({ kept: true }), l = await two.inkMarket(); assert.ok(l.rows.length >= 8); I.logs = "silent";
  await assert.rejects(two.inkTokenMarket(t), /not read yet/); I.logs = "ok"; await skip(30_000); assert.equal((await two.inkTokenMarket(t)).markets[0].pool, its.id); await settled();
});
