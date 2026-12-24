// What of the money is gone on the way over a bridge, and when the page says so (lib/inkpad/bridge/lost.ts). No network.
// Run: node --experimental-strip-types --test scripts/inkpad-bridge-lost.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const L = await import("../lib/inkpad/bridge/lost.ts");
const C = await import("../lib/inkpad/bridge/chains.ts");

const coin = (id, symbol) => C.chainOf(id).coins.find((c) => c.symbol === symbol).address, ME = `0x${"1".repeat(40)}`;
const ask = (from, x, to, y, amount) => ({ from, coin: coin(from, x), to, get: coin(to, y), amount, owner: ME, recipient: ME });
const E = 10n ** 18n, U = 10n ** 6n, P = { ETH: 1_500, BTC: 60_000, USD: 1 }, usd = (n) => `$${n.toFixed(2)}`;
const at = (a, out, feeUsd = null, p = P) => { const l = L.lostOf(a, { out, feeUsd }, p); return [l.verdict, l.bps]; };

test("one kind of coin says it itself, whatever a price or the bridge says", () => {
  const eth = ask(42161, "ETH", 57073, "ETH", E);
  assert.deepEqual(at(eth, (E * 999n) / 1000n), ["fine", 10]); assert.deepEqual(at(eth, (E * 89n) / 100n), ["ask", 1_100]); assert.deepEqual(at(eth, (E * 49n) / 100n), ["stop", 5_100]);
  assert.deepEqual(at(eth, (E * 999n) / 1000n, 900), ["fine", 10], "the bridge's own dollars are not needed"); assert.deepEqual(at(eth, (E * 49n) / 100n, 0, {}), ["stop", 5_100], "nor any price");
  assert.deepEqual(at(eth, E + 5n), ["fine", 0], "more than was sent is no loss");
  // (eighteen digits on one side, six on the other)
  const bnb = ask(56, "USDC", 57073, "USDC", 100n * E); assert.deepEqual(at(bnb, 99n * U), ["fine", 100]); assert.deepEqual(at(bnb, 45n * U), ["stop", 5_500]);
  assert.deepEqual(at(ask(8453, "ETH", 57073, "WETH", E), (E * 88n) / 100n), ["ask", 1_200]);
});

test("two different coins: this site's prices say it, the worse word is asked about, only ours stops it", () => {
  const swap = ask(8453, "ETH", 57073, "USDC", E); // $1,500 are sent
  assert.deepEqual(at(swap, 1_490n * U, 8), ["fine", 67]); assert.deepEqual(at(swap, 1_300n * U, 8), ["ask", 1_333]); assert.deepEqual(at(swap, 700n * U, 8), ["stop", 5_333], "a bridge that calls it cheap changes nothing");
  assert.deepEqual(at(swap, 1_490n * U, 300), ["ask", 2_000], "the bridge says that a fifth is gone"); assert.deepEqual(at(swap, 1_490n * U, 1_400), ["ask", 9_333], "its word alone asks, it does not stop");
  // no price here: the bridge's own dollars. No price anywhere: asked
  assert.deepEqual(at(swap, 1_490n * U, 10, {}), ["fine", 67]); assert.deepEqual(at(swap, 700n * U, 900, {}), ["stop", 5_625]); assert.deepEqual(at(swap, 700n * U, null, {}), ["ask", null]);
  const kbtc = ask(57073, "kBTC", 42161, "ETH", 100_000n); assert.deepEqual(at(kbtc, (E * 39n) / 1000n, 1), ["fine", 250]); assert.deepEqual(at(kbtc, E / 100n, null), ["stop", 7_500]);
});

test("a small amount is not asked about: less than a dollar is lost; without a price nobody can say that it is small", () => {
  const eth = ask(42161, "ETH", 57073, "ETH", E / 1000n); // $1.50
  assert.deepEqual(at(eth, E / 1500n), ["fine", 3_333], "50 cents of $1.50"); assert.equal(at(eth, E / 10_000n)[0], "stop", "$1.35 of it"); assert.equal(at(eth, E / 1500n, null, {})[0], "ask");
});

test("Solana's card: from dollars alone", () => {
  const at2 = (own, theirs) => { const l = L.lostBy(own, theirs); return [l.verdict, l.bps, l.usd]; };
  assert.deepEqual(at2([100, 99], [100, 99.2]), ["fine", 100, 100]); assert.deepEqual(at2([100, 80], [100, 99]), ["ask", 2_000, 100]); assert.deepEqual(at2([100, 40], [100, 99]), ["stop", 6_000, 100]);
  assert.deepEqual(at2([null, 40], [100, 99]), ["fine", 100, 100]); assert.deepEqual(at2([null, null], [100, 40]), ["stop", 6_000, 100]); assert.deepEqual(at2([null, null], [null, null]), ["ask", null, null]); assert.deepEqual(at2([3, 2.2], [3, 2.2]), ["fine", 2_667, 3]);
  assert.deepEqual(at2([0, 5], [0, 5]), ["ask", null, 0]);
});

test("what was agreed to covers three percent more, and no figure covers a figure", () => {
  const l = (bps) => ({ bps, usd: 1, verdict: "ask" });
  assert.equal(L.agreedTo(2_000, l(2_300)), true); assert.equal(L.agreedTo(2_000, l(2_301)), false); assert.equal(L.agreedTo(2_000, l(1_000)), true); assert.equal(L.agreedTo(null, l(null)), true); assert.equal(L.agreedTo(null, l(2_000)), false); assert.equal(L.agreedTo(2_000, l(null)), false);
});

test("of a list the line that loses the most is told, one that is blocked before all others", () => {
  const f = (verdict, bps) => ({ verdict, bps, usd: 5 }), a = f("fine", 9_000), b = f("ask", 1_200), c = f("ask", 2_200), d = f("stop", 5_100), e = f("ask", null);
  assert.equal(L.worst([a, b, c, e]), c); assert.equal(L.worst([a, d, c]), d); assert.equal(L.worst([a, e]), e); assert.equal(L.worst([]), null);
});

test("the words: what is sent and what arrives, no jargon, and short enough for the button", () => {
  assert.equal(L.lostLine({ bps: 2_200, usd: 100, verdict: "ask" }, usd), "You send $100.00 and get about $78.00 worth. A smaller amount, or another coin, can cost less.");
  assert.equal(L.lostLine({ bps: 6_000, usd: 100, verdict: "stop" }, usd, "Wallet 3: "), "Wallet 3: This transfer is blocked: you would send $100.00 and get about $40.00 worth. Send less, or pick another coin.");
  assert.equal(L.lostLine({ bps: 2_200, usd: null, verdict: "ask" }, usd), "You lose about 22% on the way. A smaller amount, or another coin, can cost less."); assert.match(L.lostLine({ bps: 9_990, usd: null, verdict: "stop" }, usd), /you would lose more than 99% on the way/);
  assert.match(L.lostLine({ bps: null, usd: null, verdict: "ask" }, usd), /could not be checked/);
  assert.equal(L.lostPress({ bps: 2_200 }, "Bridge"), "Bridge anyway, lose about 22%"); assert.equal(L.lostPress({ bps: null }, "Send"), "Send anyway"); assert.equal(L.lostShort({ bps: 2_200 }), "You would lose about 22% on the way");
  for (const bps of [1_000, 4_999, 9_999, null]) for (const v of ["Bridge", "Send"]) assert.ok(L.lostPress({ bps }, v).length <= 36);
});
