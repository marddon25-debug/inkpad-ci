// lib/inkpad/swap/rows.ts on twelve real transactions from Ink (scripts/inkpad-rows.json: only the events that matter).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const R = await import("../lib/inkpad/swap/rows.ts"), P = await import("../lib/inkpad/padBook.ts");
const all = JSON.parse(fs.readFileSync(new URL("inkpad-rows.json", import.meta.url), "utf8")), DEC = { "0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98": 8 };
const FEES = "0x260c299fb916f7a68cbd82ff0f1b9ace02828f7f", OURS = new Set(["0x112908dac86e20e7241b0927479ea3bf935d1fa0", FEES, "0x9e793700f03960629e9ac008621223e2c941a438"]);
const find = (h) => all.find((x) => x.hash.startsWith(h)), market = (x) => R.marketOf(x.route, 18, (c) => DEC[c] ?? 18);
const rows = (h, ours = OURS) => { const x = find(h); return R.rowsIn({ hash: x.hash, from: x.from, time: x.time, logs: x.logs }, x.route.token, [market(x)], ours); };
const near = (a, b) => assert.ok(Math.abs(a / b - 1) < 1e-6, `${a} is not ${b}`);

test("this pad's trades read like the site's own list reads them", () => {
  const [sold] = rows("0x206ba583"), [bought] = rows("0x185c678f");
  assert.equal(sold.side, "sell"); near(sold.tokenAmount, 32507412.98); near(sold.baseAmount, 0.119778200); assert.equal(sold.trader.slice(0, 8), "0x8bfee4"); assert.equal(sold.venue, "pool");
  assert.equal(bought.side, "buy"); near(bought.baseAmount, 0.00000198); // (after the hook's part, which is taken in the coin that comes out)
  const [a, b] = rows("0x4ad21531"); // a launch that buys for two wallets
  assert.deepEqual([a.side, b.side, a.venue], ["buy", "buy", "curve"]); near(a.baseAmount, 0.01); near(b.baseAmount, 0.012); assert.notEqual(a.trader, b.trader); assert.equal(b.trader.slice(0, 8), "0x627674");
  const c = find("0x0a757eeb"), pad = c.route.pad.toLowerCase(), places = { pads: new Set([pad]), venues: new Set(), pm: "", ours: OURS, baseDecimals: 18 };
  const { book } = P.digest(c.logs.map((l, i) => ({ ...l, blockNumber: "1", logIndex: String(i), transactionHash: c.hash, blockTimestamp: String(c.time) })), new Map(), places);
  assert.deepEqual(rows("0x0a757eeb"), book.tokens.get(c.route.token.toLowerCase()).trades);
});

// (played through on the pad's own code by Ink's node: 0.1 ETH into a launch with a 2% creator tax and 50% against snipers, 0.05 ETH
// with 2% and nothing against snipers. What the pad sent the creator and the wallet, and its CurveTrade)
test("a buy on a curve: what the wallet got and gave, the creator's tax and an anti-snipe tax counted, as the site's own list has it", () => {
  const pad = "0x" + "f1".repeat(20), token = "0x" + "7e".repeat(20), creator = "0x" + "c1".repeat(20), me = "0x" + "b2".repeat(20), topic = (a) => `0x${a.slice(2).padStart(64, "0")}`, words = (...n) => `0x${n.map((v) => BigInt(v).toString(16).padStart(64, "0")).join("")}`;
  const buys = [[0x6a470de94b576922f730n, 0x145799a9a76bbb1fb15050n, [0xba72482dd00000n, 0x14c1e0b790b71288d44780n, 0x1c785230d7d18000n, 0x3266c5be83fc92a5f2bb880n]], [0x6649e715e37538992349n, 0x1394253b30896fd54fc10dn, [0xb1a2bc2ec50000n, 0x13fa6f22466ce50de8e456n, 0x1c7149642b29c000n, 0x32733cd7d8a1357da171baan]]];
  const logs = buys.flatMap(([tax, got, said]) => [{ address: token, topics: [R.TOPIC.transfer, topic(pad), topic(creator)], data: words(tax) }, { address: token, topics: [R.TOPIC.transfer, topic(pad), topic(me)], data: words(got) }, { address: pad, topics: [R.TOPIC.curve, topic(token), topic(me)], data: words(1, ...said, said[1], 1797985089) }]);
  const m = R.marketOf({ via: "curve", token, pad, router: pad }, 18, () => 18), mine = R.rowsIn({ hash: "0x1", from: me, time: 1797985089, logs }, token, [m]);
  assert.deepEqual(mine.map((r) => [r.trader, r.baseAmount, r.tokenAmount]), [[me, 0.1, 24592196.853003684], [me, 0.05, 23669187.606733352]]);
  const places = { pads: new Set([pad]), venues: new Set(), pm: "", ours: new Set(), baseDecimals: 18, rates: new Map([[pad, 100]]) };
  assert.deepEqual(mine, P.digest(logs.map((l, i) => ({ ...l, blockNumber: "1", logIndex: String(i), transactionHash: "0x1", blockTimestamp: "1797985089" })), new Map(), places).book.tokens.get(token).trades);
});

test("tokens from elsewhere: every kind of pool, and nobody is given what the launch site's own program did", () => {
  const lewt = rows("0x49a0493b"), orange = rows("0x93a9d585");
  assert.equal(lewt.length, 1); assert.equal(lewt[0].side, "sell"); near(lewt[0].tokenAmount, 878987.4746); // (its two buy-backs are left out)
  assert.equal(orange.length, 1); near(orange[0].baseAmount, 0.00224436); assert.equal(orange[0].trader.slice(0, 8), "0x0cd50e"); // sold through somebody else's contract, against bitcoin's 8 decimals
  near(orange[0].priceBase, 2.1365e-10 * (orange[0].priceBase / 2.1365e-10)); assert.ok(orange[0].priceBase > 2.13e-10 && orange[0].priceBase < 2.14e-10);
  const [v3] = rows("0xf346ff5e"), [arb] = rows("0xbadca6ba"), [v2] = rows("0x20c6d9aa"), [v2b] = rows("0xd869aba2");
  assert.equal(v3.side, "buy"); near(v3.tokenAmount, 8122967.06); assert.equal(v3.trader.slice(0, 8), "0x7e2142");
  assert.equal(arb.trader.slice(0, 8), "0x00fdca"); // its tokens went on into another market: whoever sent it
  assert.equal(v2.side, "sell"); near(v2.baseAmount, 0.00204466744); assert.ok(Math.abs(v2.priceBase / (v2.baseAmount / v2.tokenAmount) - 1) < 0.01);
  assert.equal(v2b.side, "buy"); assert.ok(v2b.priceBase > 9.19e-8 && v2b.priceBase < 9.2e-8);
  assert.deepEqual(rows("0xd39d0f07"), []); // a pool that hands every trade on to another one writes down nothing of its own
});

test("the pool's own number, and the question that finds its trades", () => {
  const x = find("0x49a0493b"), m = market(x);
  assert.equal(m.id.slice(0, 10), "0x0608489e"); assert.equal(m.hook.slice(0, 10), "0x8a29b2c5");
  const curve = market(find("0x0a757eeb")), pair = market(find("0x20c6d9aa")), v3 = market(find("0xf346ff5e"));
  assert.deepEqual(R.askFor([m, curve, pair, v3], x.route.token).map((q) => [[q.address].flat().length, [q.topics].flat(2).length]), [[1, 2], [2, 3], [1, 2]]);
  assert.deepEqual(R.askFor([], x.route.token), []);
});

test("one list out of two: the site's word counts, nothing twice, the chain's order", () => {
  const r = (time, txHash, side, n) => ({ time, txHash, side, tokenAmount: n, baseAmount: 1, priceBase: n, trader: "", venue: "pool" });
  const list = [r(10, "0xB", "buy", 1), r(10, "0xa", "sell", 2), r(12, "0xc", "buy", 3)], seen = [r(12, "0xC", "buy", 3.1), r(11, "0xd", "sell", 4), r(13, "0xe", "buy", 5)];
  assert.deepEqual(R.together(list, seen).map((x) => x.tokenAmount), [1, 2, 4, 3, 5]);
  assert.deepEqual(R.together(list, []).map((x) => x.tokenAmount), [1, 2, 3]); assert.notEqual(R.together(list, []), list);
});

test("how restless the price is: the widest jump of the last minute", () => {
  const at = (time, priceBase) => ({ time, priceBase });
  assert.equal(R.widestJump([at(1, 100), at(50, 150), at(60, 153), at(70, 150)], 55), 200); // 150 to 153 is 2%
  // the visitor's own trade moved it: that is no restless market
  assert.equal(R.widestJump([at(1, 100), { ...at(50, 150), trader: "0xAB" }, { ...at(60, 153), trader: "0xcd" }], 0, "0xab"), 200);
  assert.equal(R.widestJump([at(1, 100), at(50, 150)], 60), 0); assert.equal(R.widestJump([], 0), 0); assert.equal(R.widestJump([at(1, 0), at(2, 5)], 0), 0);
});

test("the visitor's own trade in a pool that is not read stands in the list, and leaves the token's price alone", async () => {
  const x = { side: "buy", hash: "0xabc", who: "0xABCDEF0000000000000000000000000000000001", time: 1_700_000_100, tokens: 2_000n * 10n ** 9n, eth: 10n ** 16n };
  const [row, ...more] = R.ownRow(x, 9);
  assert.deepEqual(row, { time: 1_700_000_100, side: "buy", priceBase: 0.01 / 2_000, baseAmount: 0.01, tokenAmount: 2_000, trader: x.who.toLowerCase(), txHash: "0xabc", venue: "pool", pool: "aside" }); assert.equal(more.length, 0);
  assert.deepEqual(R.ownRow({ ...x, tokens: 0n }, 9), []);
  const { mainPriced } = await import("../lib/inkpad/terminal.ts"), before = { time: 1, side: "buy", priceBase: 1e-6, baseAmount: 1, tokenAmount: 1e6, trader: "0x1", txHash: "0x1", venue: "pool" };
  for (const main of ["0xmain", undefined]) assert.equal(mainPriced([main ? { ...before, pool: main } : before, row], main ?? "0xother").at(-1).priceBase, 1e-6, "the chart keeps the main pool's price");
});
