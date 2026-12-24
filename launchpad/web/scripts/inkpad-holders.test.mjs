// Who holds a token and what each made of it: lib/inkpad/holderBook.ts (the Bundler's data).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const B = await import("../lib/inkpad/holderBook.ts");
const { inkAddsUp } = await import("../lib/inkpad/bundleBook.ts");

const T0 = 1_766_000_000, who = (n) => `0x${n.toString(16).padStart(40, "0")}`, near = (a, b, what = "") => assert.ok(Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b)), `${what} ${a} ≠ ${b}`);
let at = T0;
const t = (trader, side, baseAmount, tokenAmount, time = (at += 10)) => ({ trader, side, baseAmount, tokenAmount, time });
const none = new Set();
const of = (rows, held, price = 1e-6, bundle = none) => B.inkHolder(who(1), held, B.inkBooks(rows, bundle).get(who(1)) ?? null, price);

test("a wallet that only bought: what it holds is worth more or less than it cost", () => {
  const h = of([t(who(1), "buy", 1, 1_000_000), t(who(1), "buy", 1, 500_000)], 1_500_000, 2e-6);
  near(h.worth, 3); near(h.open, 1); near(h.total, 1); near(h.pct, 50); near(h.entry, 2 / 1_500_000);
  assert.deepEqual([h.extra, h.sent, h.book.buys, h.book.sells], [false, false, 2, 0]);
});

test("a sale has gained what it brought above the average cost of what was sold; the rest keeps its cost", () => {
  const h = of([t(who(1), "buy", 1, 1_000_000), t(who(1), "buy", 2, 1_000_000), t(who(1), "sell", 3, 1_000_000)], 1_000_000, 1e-6);
  near(h.book.made, 1.5); near(h.book.cost, 1.5); near(h.open, 1 - 1.5); near(h.total, 1); near(h.pct, (1 / 3) * 100);
  // (in all: what it got and still has, less what it paid)
  near(h.total, h.book.got + h.worth - h.book.paid);
});

test("sold out: the result stands, and does not move with the price", () => {
  const rows = [t(who(1), "buy", 1, 1_000_000), t(who(1), "sell", 0.7, 1_000_000)];
  for (const price of [0, 1e-9, 1]) { const h = of(rows, 0, price); near(h.total, -0.3); assert.equal(h.worth, 0); assert.ok(B.inkLeft(h)); }
});

test("tokens that came without a trade have no cost and no part in the sum; tokens sent on leave the result unknown", () => {
  const got = of([t(who(1), "buy", 1, 1_000_000)], 5_000_000, 2e-6);
  assert.equal(got.extra, true); near(got.total, 1); near(got.worth, 10);
  const sold = of([t(who(1), "buy", 1, 1_000_000), t(who(1), "sell", 4, 2_000_000)], 0, 2e-6); // (half of that sale was never bought)
  assert.equal(sold.extra, true); near(sold.total, 1);
  const on = of([t(who(1), "buy", 1, 1_000_000)], 400_000, 2e-6);
  assert.deepEqual([on.sent, on.open, on.total, on.pct], [true, null, null, null]); near(on.worth, 0.8);
  const gift = B.inkHolder(who(1), 7, null, 1);
  assert.deepEqual([gift.extra, gift.total, gift.entry, gift.worth], [true, null, null, 7]);
  const soldGift = of([t(who(1), "sell", 1, 10)], 0);
  assert.equal(soldGift.total, null); assert.equal(B.inkLeft(soldGift), false, "it never bought");
});

test("what did not read is unknown, never 0", () => {
  const rows = [t(who(1), "buy", 1, 1_000_000)];
  assert.deepEqual((({ held, worth, open, total, pct }) => [held, worth, open, total, pct])(of(rows, null)), [null, null, null, null, null]);
  assert.deepEqual((({ worth, open, total }) => [worth, open, total])(of(rows, 1_000_000, 0)), [null, null, null], "no price");
});

test("the Bundler's own 1% counts for the wallets it trades with, and for them alone", () => {
  const rows = [t(who(1), "buy", 0.99, 1_000_000), t(who(2), "buy", 0.99, 1_000_000)], b = B.inkBooks(rows, new Set([who(1)]));
  near(b.get(who(1)).paid, 1); near(b.get(who(2)).paid, 0.99);
  near(B.inkBooks(rows, "all").get(who(2)).paid, 1);
});

test("bought again after selling out: the time it has held starts anew", () => {
  const rows = [t(who(1), "buy", 1, 100, 10), t(who(1), "sell", 1, 97, 20), t(who(1), "buy", 1, 50, 30), t(who(1), "sell", 1, 10, 40), t(who(1), "buy", 1, 10, 50)];
  const b = B.inkBooks(rows, none).get(who(1));
  assert.deepEqual([b.back, b.since, b.first, b.last, b.out], [1, 30, 10, 50, false]);
});

test("everybody: what was traded after the balances were read is added to them", () => {
  const rows = [t(who(1), "buy", 1, 100), t(who(2), "buy", 1, 50), t(who(1), "sell", 1, 100), t(who(3), "buy", 1, 30)], books = B.inkBooks(rows, none);
  const read = { rows: [[who(1).toUpperCase().replace("X", "x"), 100], [who(2), 50], [who(9), 5]], n: 2, count: 3 };
  const list = B.inkCrowd(read, rows, books, 1);
  assert.deepEqual(list.map((h) => [h.address, h.held]), [[who(2), 50], [who(3), 30], [who(9), 5], [who(1), 0]]);
  assert.ok(list.every((h) => !h.sent), "nobody seems to have sent anything on");
  const s = B.inkSpread(list, read, at);
  assert.deepEqual([s.holders, s.left, s.back, s.fresh], [3, 1, 0, 2]); near(s.top10, (85 / 1e9) * 100);
  // the balances are newer than the list of trades: nothing is counted twice
  assert.deepEqual(B.inkCrowd({ ...read, n: 9 }, rows, books, 1).find((h) => h.address === who(2)).held, 50);
  // a list of the largest alone: whoever is not on it has some that nobody read
  const cut = B.inkCrowd({ rows: [[who(2), 50]], n: 2, count: 700, cut: true }, rows, books, 1);
  assert.equal(cut.find((h) => h.address === who(1)).held, null); assert.equal(B.inkSpread(cut, { rows: [], n: 2, count: 700, cut: true }, at).holders, 700);
});

test("the lists: largest, winners, losers, newest, longest, left", () => {
  const rows = [t(who(1), "buy", 1, 1_000_000), t(who(2), "buy", 3, 1_000_000), t(who(3), "buy", 1, 2_000_000), t(who(3), "sell", 1.5, 2_000_000), t(who(4), "buy", 9, 3_000_000)], held = [[who(1), 1_000_000], [who(2), 1_000_000], [who(4), 3_000_000]];
  const list = B.inkCrowd({ rows: held, n: rows.length, count: 3 }, rows, B.inkBooks(rows, none), 2e-6), names = (by) => B.inkRanked(list, by).map((h) => Number(h.address));
  assert.deepEqual(names("largest"), [4, 1, 2]); assert.deepEqual(names("winners"), [1, 3]); assert.deepEqual(names("losers"), [4, 2]);
  assert.deepEqual(names("newest"), [4, 2, 1]); assert.deepEqual(names("longest"), [1, 2, 4]); assert.deepEqual(names("left"), [3]);
  const s = B.inkSums(list, at);
  near(s.paid, 14); near(s.got, 1.5); near(s.worth, 10); near(s.total, 1.5 + 10 - 14); near(s.made + s.open, s.total);
  assert.deepEqual([s.known, s.up, s.unsure], [4, 2, 0]);
});

test("a thousand made-up trades: every wallet's result is what it got and has, less what it paid", () => {
  let seed = 7; const rnd = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
  const bal = new Map(), rows = [];
  for (let i = 0; i < 1_000; i++) {
    const w = who(1 + Math.floor(rnd() * 40)), has = bal.get(w) ?? 0, sell = has > 0 && rnd() < 0.45, tokens = sell ? (rnd() < 0.3 ? has : has * rnd()) : 1 + rnd() * 1e6;
    rows.push(t(w, sell ? "sell" : "buy", tokens * 1e-6 * (0.5 + rnd()), tokens)); bal.set(w, sell && tokens === has ? 0 : has + (sell ? -tokens : tokens));
  }
  const price = 1.3e-6, books = B.inkBooks(rows, none);
  // (balances read in the middle of it and at its end say the same)
  const mid = new Map(); for (const x of rows.slice(0, 600)) mid.set(x.trader, (mid.get(x.trader) ?? 0) + (x.side === "buy" ? x.tokenAmount : -x.tokenAmount));
  for (const read of [{ rows: [...bal].filter(([, n]) => n > 1e-6), n: 1_000, count: 0 }, { rows: [...mid].filter(([, n]) => n > 1e-6), n: 600, count: 0 }]) {
    const list = B.inkCrowd(read, rows, books, price);
    assert.equal(list.length, 40);
    for (const h of list) {
      assert.ok(!h.extra && !h.sent, `${h.address}: ${h.held} against ${h.book.bought - h.book.sold}`); assert.ok(inkAddsUp(h.book.bought, h.book.sold, h.held));
      assert.ok(Math.abs(h.total - (h.book.got + h.held * price - h.book.paid)) < 1e-6, `${h.address} ${h.total}`);
    }
  }
});

test("how long, and the list as a table", () => {
  assert.deepEqual([null, 5, 300, 3_600, 7_500, 90_000, 86_400 * 12 + 9_000].map(B.inkFor), ["-", "<1m", "5m", "1h", "2h 5m", "1d 1h", "12d"]);
  const csv = B.inkHoldersCsv([of([t(who(1), "buy", 0.000001, 1_000_000, T0)], 1_000_000, 2e-12), B.inkHolder(who(2), null, null, 1)], "ETH", (a) => (a === who(1) ? "W1" : "")).split("\n");
  assert.equal(csv.length, 3); assert.match(csv[0], /^address,name,tokens,percent_of_supply,buys,sells,bought_eth,/);
  assert.equal(csv[1], `${who(1)},W1,1000000,0.1,1,0,0.000001,0,0,0.000001,0.000001,100,2025-12-17T19:33:20.000Z,2025-12-17T19:33:20.000Z`);
  assert.equal(csv[2], `${who(2)},,,,0,0,0,0,,,,,,`); assert.equal(new Set(csv.map((l) => l.split(",").length)).size, 1);
});
