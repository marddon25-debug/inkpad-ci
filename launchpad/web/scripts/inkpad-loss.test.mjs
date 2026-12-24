// What a trade may cost before it is stopped or asked for twice: lib/inkpad/swap/loss.ts, with the buy of 2026-12-24 that lost more
// than nine tenths in a pool that keeps 85% of every trade.
import test from "node:test";
import assert from "node:assert/strict";
import { carried, covers, lossLine, lossPress, TooDear, weigh } from "../lib/inkpad/swap/loss.ts";

const E = 10n ** 18n, money = (n) => `$${n.toFixed(2)}`;
/** A trade by its two figures, in hundredths of a percent: what arrives is of no account unless a price stands beside it. */
const played = (impactBps, feesBps, side = "buy", used = E, out = 1000n * E) => ({ side, used, out, impactBps, feesBps });
const by = (w) => [w.verdict, w.by, w.bps];

test("the buy that lost 94%: the pool keeps 85%, and the rest of the money drives its price up; it is not sent", () => {
  // 0.08312 ETH for 92,668.93 tokens that cost 0.0000143 dollars where they are really traded, with ETH at 1,528 dollars
  const t = played(9_224, 8_509, "buy", 83_120_844_520_834_330n, 92_668_932_731_718_358_509_345n), price = 0.0000143 / 1_528;
  const alone = weigh(t), beside = weigh(t, { price, back: 0.0223 });
  assert.equal(alone.verdict, "stop"); assert.ok(alone.bps > 9_800, String(alone.bps)); assert.equal(alone.less, false, "a smaller buy loses 85% as well: nobody is told to buy less");
  assert.equal(beside.verdict, "stop"); assert.equal(weigh(played(null, null, "buy", t.used, t.out), { price }).verdict, "stop", "without the pool's own figures, by the real price alone");
  assert.equal(lossLine(alone, "buy", { usd: 127, token: "$IINK", feesBps: 8_509, money }), "This buy is blocked: you would pay $127.00 and get about $1.47 worth of $IINK. The pool and the fees keep 85%.");
  // the other pool, with 89.342%: a small amount in it loses less than all, and more than half
  assert.deepEqual(by(weigh(played(20, 8_938))), ["stop", "fees", 8_940]);
});

test("ordinary trades go out on one press: the site's fee, the pad's 1%, a creator's tax, a price that moves a little", () => {
  for (const [impact, fees] of [[0, 30], [12, 160], [80, 430], [300, 730], [900, 430], [1_000, 500], [0, 1_130]]) for (const side of ["buy", "sell"]) assert.equal(weigh(played(impact, fees, side)).verdict, "fine", `${impact} ${fees} ${side}`);
  assert.equal(weigh(played(100, 160), { back: 0.96 }).verdict, "fine"); assert.equal(weigh(played(100, 160), { back: null }).verdict, "fine", "(a way that nobody has tested: the trade box is not open for it anyway)");
  assert.deepEqual(by(weigh(played(100, null))), ["fine", "size", 100], "fees that nobody can tell from the rest are in the one figure there is");
});

test("from 15% on it is asked for twice, from a half on a buy is not sent; a sale is never refused", () => {
  assert.equal(weigh(played(1_499, 0)).verdict, "fine"); assert.deepEqual(by(weigh(played(1_500, 0))), ["ask", "size", 1_500]); assert.deepEqual(by(weigh(played(4_999, 0))), ["ask", "size", 4_999]); assert.deepEqual(by(weigh(played(5_000, 0))), ["stop", "size", 5_000]);
  // both together: 10% and 10% are 19%
  assert.deepEqual(by(weigh(played(1_000, 1_000))), ["ask", "fees", 1_900]); assert.deepEqual(by(weigh(played(3_500, 2_500))), ["stop", "size", 5_125]);
  for (const x of [5_000, 8_500, 10_000]) assert.equal(weigh(played(x, 0, "sell")).verdict, "ask", `a sale that loses ${x / 100}%`);
});

test("\"Buy less\" is said only where that helps", () => {
  assert.equal(weigh(played(6_000, 430)).less, true); assert.equal(weigh(played(100, 6_000)).less, false); assert.deepEqual([weigh(played(9_900, 6_000)).by, weigh(played(9_900, 6_000)).less], ["fees", false], "the fees alone are too much, whatever the size adds"); assert.equal(weigh(played(3_000, 4_000)).less, true);
  assert.equal(lossLine(weigh(played(6_000, 0)), "buy", { usd: 100, token: "$X", money }), "This buy is blocked: you would pay $100.00 and get about $40.00 worth of $X. An amount this large moves the price against you. Buy less.");
});

test("a pool that asks far more than the token costs elsewhere: seen by the real price, though its own fees are small", () => {
  // 1 ETH for 100 tokens in a pool with a fee of 0.3%, where one costs 0.001 ETH in its main pool: a tenth of what it is paid with
  const w = weigh(played(20, 60, "buy", E, 100n * E), { price: 0.001 });
  assert.deepEqual(by(w), ["stop", "price", 9_000]); assert.equal(w.less, false);
  assert.equal(lossLine(w, "buy", { usd: 1_500, token: "$X", place: "Calamari", money }), "This buy is blocked: you would pay $1500.00 and get about $150.00 worth of $X. On Calamari it costs far less.");
  // a third off is asked, a fifth is what a price read a moment ago can be off by
  assert.equal(weigh(played(20, 60, "buy", E, 650n * E), { price: 0.001 }).verdict, "ask"); assert.equal(weigh(played(20, 60, "buy", E, 800n * E), { price: 0.001 }).verdict, "fine");
  // cheaper than elsewhere is no loss
  assert.deepEqual(by(weigh(played(20, 60, "buy", E, 5_000n * E), { price: 0.001 })), ["fine", "fees", 80]);
  // no price, or one that is none
  for (const price of [undefined, 0, -1, NaN, Infinity]) assert.equal(weigh(played(20, 60, "buy", E, 100n * E), { price }).verdict, "fine", String(price));
});

test("a sale counts by the real price where that is known: a trap that stands at six times the price takes 85% and still pays about what the token is worth", () => {
  const sale = played(0, 8_509, "sell", 1_000n * E, (9n * E) / 10n); // 1,000 tokens at 0.001 ETH, 0.9 ETH arrive
  assert.deepEqual(by(weigh(sale, { price: 0.001 })), ["fine", "price", 1_000]); assert.deepEqual(by(weigh(sale)), ["ask", "fees", 8_509]);
  const poor = weigh(played(0, 60, "sell", 1_000n * E, E / 2n), { price: 0.001 });
  assert.deepEqual(by(poor), ["ask", "price", 5_000]);
  assert.equal(lossLine(poor, "sell", { usd: 750, token: "$X", money }), "You give about $1500.00 worth of $X and get $750.00. That is far from the price on this page.");
  assert.match(lossLine(poor, "sell", { usd: 750, token: "$X", place: "a v2 exchange", money }), /On a v2 exchange it is worth far more\.$/);
});

test("the sale of 2026-12-23 into a curve that had no ETH left: three million tokens for nothing; only the price on the page tells it", () => {
  const w = weigh(played(null, null, "sell", 3_000_000n * E, 307_000_000n), { price: 0.006 / 3_000_000 });
  assert.deepEqual(by(w), ["ask", "price", 10_000]);
  assert.equal(lossLine(w, "sell", { usd: 0.00000047, worth: 9.2, token: "$TEST", money: (n) => (n < 0.01 ? "<$0.01" : money(n)) }), "You give about $9.20 worth of $TEST and get <$0.01. That is far from the price on this page.");
  assert.equal(lossLine(w, "sell", { usd: 0.00000047, token: "$TEST", money }), "You lose more than 99% of what it is worth. That is far from the price on this page.");
  assert.equal(lossPress(w, "sell"), "Sell anyway, lose more than 99%");
});

test("a token that is cheap to buy and dear to sell: the test trade tells it before the money is in", () => {
  const w = weigh(played(10, 160), { back: 0.6 });
  assert.deepEqual(by(w), ["ask", "sale", 4_000]); assert.equal(lossLine(w, "buy", { usd: 100, token: "$X", money }), "A test buy and the sale right after it lost 40% of the money.");
  assert.equal(weigh(played(10, 160), { back: 0.45 }).verdict, "stop"); assert.equal(weigh(played(10, 160), { back: 0.76 }).verdict, "fine"); assert.equal(weigh(played(10, 160, "sell"), { back: 0.3 }).verdict, "fine", "who holds it already is not told so when they leave");
});

test("a price that nobody can check is asked for twice, and never told as a number", () => {
  const w = weigh(played(null, null), { back: 0.98 });
  assert.deepEqual(by(w), ["ask", null, null]); assert.equal(lossLine(w, "buy", { usd: 100, token: "$X", money }), "The price of this trade could not be checked. You may get far less than it is worth."); assert.equal(lossPress(w, "buy"), "Buy anyway");
  assert.equal(weigh(played(null, null, "sell")).verdict, "ask"); assert.deepEqual(by(weigh(played(null, null, "buy", E, 900n * E), { price: 0.001 })), ["fine", "price", 1_000], "the real price is enough");
  assert.equal(weigh(played(null, null), { back: 0.2 }).verdict, "stop");
});

test("money that is brought over from another chain: what that costs is a part of the loss", () => {
  assert.equal(weigh(played(100, 430), { carryBps: 300 }).verdict, "fine");
  const w = weigh(played(100, 430), { carryBps: 2_000 }); assert.deepEqual([w.verdict, w.by, w.less], ["ask", "carry", false], "a part of that cost is the same for any amount: a smaller one does not help");
  assert.equal(weigh(played(100, 430), { carryBps: 6_000 }).verdict, "stop"); assert.equal(weigh(played(100, 430, "sell"), { carryBps: 6_000 }).verdict, "fine");
});

test("what the way over takes: both ends in the carrier's own dollars, else its fees, else nothing that is known", () => {
  const fees = { relayerUsd: 2, gasUsd: 1 };
  assert.equal(carried({ in: { usd: 100 }, out: { usd: 90 }, fees }), 1_000); assert.equal(carried({ in: { usd: 100 }, out: { usd: 88 }, gasTopupUsd: 2, fees }), 1_000, "what comes along for the network fees is not lost");
  assert.equal(carried({ in: { usd: 100 }, out: {}, fees }), 300); assert.equal(carried({ in: { usd: 100 }, out: { usd: null }, fees: { relayerUsd: null, gasUsd: null } }), 0); assert.equal(carried({ in: { usd: null }, out: { usd: 5 }, fees }), 0);
  assert.equal(carried({ in: { usd: 100 }, out: { usd: 140 }, fees }), 0, "more than was given is no loss");
});

test("what was agreed to covers the same trade a moment later, not one that has become much worse", () => {
  assert.equal(covers(undefined, { bps: 100 }), false, "nobody was asked"); assert.equal(covers(2_000, { bps: 1_600 }), true); assert.equal(covers(2_000, { bps: 2_300 }), true); assert.equal(covers(2_000, { bps: 2_301 }), false);
  assert.equal(covers(null, { bps: null }), true); assert.equal(covers(null, { bps: 4_000 }), false, "a loss that nobody could tell, and now it is known to be large"); assert.equal(covers(2_000, { bps: null }), false);
});

test("the words without a dollar price, and for the largest losses", () => {
  assert.equal(lossLine(weigh(played(2_200, 0)), "buy", { usd: 0, token: "$X", money }), "You lose about 22% of what you pay. An amount this large moves the price against you.");
  assert.equal(lossLine(weigh(played(0, 9_990)), "buy", { usd: 0, token: "$X", feesBps: 9_990, money }), "This buy is blocked: you would lose more than 99% of what you pay. The pool and the fees keep more than 99%."); // (never "about more than")
  assert.equal(lossPress(weigh(played(2_200, 0)), "buy"), "Buy anyway, lose about 22%"); assert.equal(lossPress(weigh(played(0, 9_990, "sell")), "sell"), "Sell anyway, lose more than 99%");
  const e = new TooDear(weigh(played(9_000, 0))); assert.equal(e.name, "TooDear"); assert.equal(e.loss.bps, 9_000);
});
