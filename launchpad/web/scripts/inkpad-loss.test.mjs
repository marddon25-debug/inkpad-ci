// What a trade may cost before it is stopped or asked for twice: lib/inkpad/swap/loss.ts, with the buy of 2026-12-24 that lost more
// than nine tenths in a pool that keeps 85% of every trade.
import test from "node:test";
import assert from "node:assert/strict";
import { carried, covers, instead, lossLine, lossPress, olderWord, partOf, plainly, TooDear, weigh } from "../lib/inkpad/swap/loss.ts";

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
  // (a tenth of an ETH either way: what the size of it costs is less than anybody asks about)
  for (const [impact, fees] of [[0, 30], [12, 160], [80, 430], [300, 430], [500, 430], [200, 730], [900, 60]]) for (const side of ["buy", "sell"]) assert.equal(weigh(played(impact, fees, side, side === "buy" ? E / 10n : 100n * E, side === "buy" ? 100n * E : E / 10n)).verdict, "fine", `${impact} ${fees} ${side}`);
  assert.equal(weigh(played(100, 160), { back: 0.96 }).verdict, "fine"); assert.equal(weigh(played(100, 160), { back: null }).verdict, "fine", "(a way that nobody has tested: the trade box is not open for it anyway)");
  assert.deepEqual(by(weigh(played(100, null))), ["fine", "size", 100], "fees that nobody can tell from the rest are in the one figure there is");
});

test("from 10% on it is asked for twice, from a half on a buy is not sent; a sale is never refused", () => {
  assert.equal(weigh(played(999, 0, "buy", E / 10n)).verdict, "fine"); assert.deepEqual(by(weigh(played(1_000, 0, "buy", E / 10n))), ["ask", "size", 1_000]); assert.deepEqual(by(weigh(played(4_999, 0))), ["ask", "size", 4_999]); assert.deepEqual(by(weigh(played(5_000, 0))), ["stop", "size", 5_000]);
  // both together: 10% and 10% are 19%
  assert.deepEqual(by(weigh(played(1_000, 1_000))), ["ask", "fees", 1_900]); assert.deepEqual(by(weigh(played(3_500, 2_500))), ["stop", "size", 5_125]);
  for (const x of [5_000, 8_500, 10_000]) assert.equal(weigh(played(x, 0, "sell")).verdict, "ask", `a sale that loses ${x / 100}%`);
});

test("a size that costs fifty dollars or more is asked about from 3% on: the sale of 2026-12-24, tokens worth $715 for $609 on one press", () => {
  const eth = (n) => BigInt(Math.round(n * 1e6)) * 10n ** 12n, usd = 1_500;
  // 1 ETH = $1,500: 5% of it are $75, and 5% of 0.6 ETH are $45; 2.9% are too little of any amount
  assert.deepEqual(by(weigh(played(500, 0, "buy", eth(1)), { usd })), ["ask", "size", 500]); assert.equal(weigh(played(500, 0, "buy", eth(0.6)), { usd }).verdict, "fine"); assert.equal(weigh(played(500, 0, "buy", eth(0.67)), { usd }).verdict, "ask"); assert.equal(weigh(played(300, 0, "buy", eth(2)), { usd }).verdict, "ask"); assert.equal(weigh(played(290, 0, "buy", eth(90)), { usd }).verdict, "fine");
  // nobody knows what an ETH costs: 0.03 of them stand for the fifty dollars. (A sale of $12,000 that lost $617 went out on one press while
  // the page had no dollar price)
  for (const usd of [undefined, 0, NaN, -1]) assert.deepEqual([played(500, 0, "buy", eth(0.5)), played(500, 0, "buy", eth(0.61)), played(900, 0, "buy", eth(50)), played(290, 0, "buy", eth(90)), played(500, 0, "sell", 10n ** 24n, eth(0.5)), played(500, 0, "sell", 10n ** 24n, eth(7.6))].map((t) => weigh(t, { usd }).verdict), ["fine", "ask", "ask", "fine", "fine", "ask"], String(usd));
  // fees and taxes are the same for every amount and stand on the page: by themselves they are asked about from a tenth on
  assert.equal(weigh(played(100, 730, "buy", eth(50)), { usd }).verdict, "fine"); assert.deepEqual(by(weigh(played(350, 430, "buy", eth(5)), { usd })), ["ask", "size", 765], "the size is the reason, though the fees are more");
  // a sale by what arrives: 0.95 ETH for what was worth 1 ETH
  assert.equal(weigh(played(500, 0, "sell", 10n ** 24n, eth(0.95)), { usd }).verdict, "ask"); assert.equal(weigh(played(500, 0, "sell", 10n ** 24n, eth(0.5)), { usd }).verdict, "fine");
  const sale = played(1_100, 430, "sell", 106_769_644n * E, 395_950_000_000_000_000n), w = weigh(sale, { usd: 1_538 });
  assert.deepEqual([w.verdict, w.by, w.bps], ["ask", "size", 1_483]); assert.equal(lossLine(w, "sell", { usd: 609, worth: 715, token: "$INKLAUNCH", money }), "You give about $715.00 worth of $INKLAUNCH and get $609.00. An amount this large moves the price against you.");
  // the page's own price can be off by a few percent: by that alone nobody is asked for dollars
  assert.equal(weigh(played(20, 30, "buy", eth(10), 9_200n * E), { price: 0.001, usd }).verdict, "fine");
  // the same money, brought over from another chain for 6% of it: that is no matter of size
  assert.equal(weigh(played(0, 30, "buy", eth(1)), { usd, carryBps: 600 }).verdict, "fine");
});

test("what loses too much for its size alone: the largest amount that would go out on one press stands beside it", () => {
  const of = (impact, fees, side, used, out, b = {}) => { const t = played(impact, fees, side, used, out), w = weigh(t, b); return [w.verdict, instead(w, t, b)]; };
  // one ETH that moves the price by a fifth, with 4.3% in fees. The pool holds four ETH beside it: 0.24 ETH move it by 5.7%
  const [verdict, less] = of(2_000, 430, "buy", E, 1000n * E); assert.equal(verdict, "ask"); assert.ok(less >= (22n * E) / 100n && less <= (24n * E) / 100n, String(less));
  // and that amount is fine by the same rule: what it moves is what a pool of that depth says
  const k = Number(less) / 1e18, m = (0.25 * k) / (1 + 0.25 * k); assert.equal(weigh(played(Math.round(m * 1e4), 430, "buy", less)).verdict, "fine"); assert.equal(weigh(played(Math.round(((0.25 * k * 1.12) / (1 + 0.25 * k * 1.12)) * 1e4), 430, "buy", (less * 112n) / 100n)).verdict, "ask", "a tenth more would be asked about");
  // a blocked buy is offered the same, a sale too, in whole figures
  assert.ok(of(7_000, 430, "buy", E, 1000n * E)[1] > 0n); assert.equal(of(3_000, 430, "sell", 123_456_789n * E, E)[1].toString().replace(/0+$/, "").length <= 2, true);
  // where fifty dollars are the reason, an amount whose size costs less than that, or less than 3%
  const big = of(700, 60, "buy", 10n * E, 1000n * E, { usd: 1_500 }); assert.equal(big[0], "ask"); assert.ok(big[1] >= (38n * E) / 10n && big[1] <= (41n * E) / 10n, String(big[1]));
  // nothing to offer: the fees alone are too much, nobody can tell, it is fine, or only crumbs would do
  assert.equal(of(100, 6_000, "buy", E, E)[1], 0n); assert.equal(of(null, null, "buy", E, E)[1], 0n); assert.equal(of(100, 100, "buy", E, E)[1], 0n); assert.equal(of(9_990, 430, "buy", 100n * E, E)[1], 0n); assert.equal(of(3_000, 430, "buy", E / 1_000n, E, { usd: 1_500 })[1], 0n);
  assert.equal(of(1_200, 1_500, "buy", E, E)[1], 0n, "most of it are fees: a smaller amount helps little and is not offered");
  assert.equal(partOf(played(0, 100)), 0); assert.equal(partOf(played(10_000, 100)), 0);
  assert.equal(plainly(437_123_000_000_000_000n), 430_000_000_000_000_000n); assert.equal(plainly(7n), 7n); assert.equal(plainly(99n), 99n); assert.equal(plainly(1_999n), 1_900n);
  // the line does not say it twice
  const w = weigh(played(7_000, 0)); assert.match(lossLine(w, "buy", { usd: 100, token: "$X", money }), / Buy less\.$/); assert.doesNotMatch(lossLine(w, "buy", { usd: 100, token: "$X", offer: true, money }), /Buy less/);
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
  // a sixth off is asked, a little less is what a price read a moment ago can be off by
  assert.equal(weigh(played(20, 60, "buy", E, 840n * E), { price: 0.001 }).verdict, "ask"); assert.equal(weigh(played(20, 60, "buy", E, 860n * E), { price: 0.001 }).verdict, "fine");
  // cheaper than elsewhere is no loss
  assert.deepEqual(by(weigh(played(20, 60, "buy", E, 5_000n * E), { price: 0.001 })), ["fine", "fees", 80]);
  // no price, or one that is none
  for (const price of [undefined, 0, -1, NaN, Infinity]) assert.equal(weigh(played(20, 60, "buy", E, 100n * E), { price }).verdict, "fine", String(price));
});

test("a sale right after somebody's own large buy: the page still has the price from before it, and the pool's own figures count", () => {
  // 187 million tokens for 0.3723 ETH: by the page's old price that is what they are worth, by the pool's own 17% are gone
  const t = { side: "sell", used: 187n * 10n ** 24n, out: 368_600_000_000_000_000n, impactBps: 1_700, feesBps: 100 }, price = 2e-9;
  assert.equal(weigh(t, { price }).verdict, "fine", "a real price from another place counts by itself"); const w = weigh(t, { price, behind: true, usd: 2_500 }); assert.deepEqual([w.verdict, w.by, w.bps, w.less], ["ask", "size", 1_783, true]);
  assert.equal(lossLine(w, "sell", { usd: 921.5, worth: 935, token: "$X", money }), "You give about $1121.46 worth of $X and get $921.50. An amount this large moves the price against you.", "the two sums and the percentage agree");
});

test("a sale counts by the real price where that is known: a trap that stands at six times the price takes 85% and still pays about what the token is worth", () => {
  const sale = played(0, 8_509, "sell", 1_000n * E, (9n * E) / 10n); // 1,000 tokens at 0.001 ETH, 0.9 ETH arrive
  assert.deepEqual(by(weigh(sale, { price: 0.001 })), ["fine", "price", 1_000]); assert.deepEqual(by(weigh(sale)), ["ask", "fees", 8_509]);
  const poor = weigh(played(0, 60, "sell", 1_000n * E, E / 2n), { price: 0.001 });
  assert.deepEqual(by(poor), ["ask", "price", 5_000]);
  assert.equal(lossLine(poor, "sell", { usd: 750, token: "$X", money }), "You give about $1500.00 worth of $X and get $750.00. That is far from the price on this page.");
  assert.match(lossLine(poor, "sell", { usd: 750, token: "$X", place: "a v2 exchange", money }), /On a v2 exchange it is worth far more\.$/);
});

test("a sale through a side pool that stands below the real price: what its size costs there is asked about as well", () => {
  // tokens worth $2,240 bring $1,922. By the real price that is 14.2% less, too little to be asked about by itself; and the pool's own
  // figures, 8% of them the size, were left out because another price was known
  const sale = played(800, 100, "sell", 1_493n * E, 1_281_300_000_000_000_000n), w = weigh(sale, { price: 0.001, usd: 1_500 });
  assert.deepEqual(by(w), ["ask", "size", 892]); assert.equal(w.less, true); assert.equal(weigh(played(20, 100, "sell", 1_493n * E, 1_281_300_000_000_000_000n), { price: 0.001, usd: 1_500 }).verdict, "fine", "a small one in the same pool is not");
  assert.equal(weigh(played(800, 100, "sell", 15n * E, 12_813_000_000_000_000n), { price: 0.001, usd: 1_500 }).verdict, "fine", "nor one of twenty dollars");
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
  assert.equal(weigh(played(10, 160), { back: 0.45 }).verdict, "stop"); assert.equal(weigh(played(10, 160), { back: 0.79 }).verdict, "ask"); assert.equal(weigh(played(10, 160), { back: 0.81 }).verdict, "fine"); assert.equal(weigh(played(10, 160, "sell"), { back: 0.3 }).verdict, "fine", "who holds it already is not told so when they leave");
});

test("a price that nobody can check is asked for twice, and never told as a number", () => {
  const w = weigh(played(null, null), { back: 0.98 });
  assert.deepEqual(by(w), ["ask", null, null]); assert.equal(lossLine(w, "buy", { usd: 100, token: "$X", money }), "The price of this trade could not be checked. You may get far less than it is worth."); assert.equal(lossPress(w, "buy"), "Buy anyway");
  assert.equal(weigh(played(null, null, "sell")).verdict, "ask"); assert.deepEqual(by(weigh(played(null, null, "buy", E, 900n * E), { price: 0.001 })), ["fine", "price", 1_000], "the real price is enough");
  assert.equal(weigh(played(null, null), { back: 0.2 }).verdict, "stop");
});

test("a price that can be some seconds old asks, and never ends a buy by itself", () => {
  // the page still says 0.001 while somebody has just bought and it costs three times that; the pool takes 3% and this buy moves it by 1%
  const t = played(100, 300, "buy", E, 320n * E);
  assert.deepEqual(by(weigh(t, { price: 0.001 })), ["stop", "price", 6_800]); assert.deepEqual(by(weigh(t, { price: 0.001, behind: true })), ["ask", "price", 6_800]);
  assert.deepEqual(by(weigh(played(6_000, 300, "buy", E, 320n * E), { price: 0.001, behind: true })).slice(0, 2), ["stop", "size"], "what the pool itself takes ends it as ever");
});

test("a sale that is large for its pool is told so, and not that the price is far off", () => {
  // a thousand tokens at 0.001 are worth one ETH; the pool keeps 1% and this sale pushes its price down by 22%
  const t = (out) => played(2_200, 100, "sell", 1000n * E, out);
  assert.deepEqual(by(weigh(t(772n * E / 1000n), { price: 0.001, behind: true })), ["ask", "size", 2_278]);
  assert.deepEqual(by(weigh(t(4n * E / 10n), { price: 0.001, behind: true })), ["ask", "price", 6_000], "a pool that stands far below the real price is another matter");
  assert.deepEqual(by(weigh(t(772n * E / 1000n))), ["ask", "size", 2_278], "without a price to compare with, the same");
});

test("money that is brought over from another chain: what that costs is a part of the loss", () => {
  assert.equal(weigh(played(100, 430), { carryBps: 300 }).verdict, "fine");
  const w = weigh(played(100, 430), { carryBps: 2_000 }); assert.deepEqual([w.verdict, w.by, w.less], ["ask", "carry", false], "a part of that cost is the same for any amount: a smaller one does not help");
  assert.equal(weigh(played(100, 430), { carryBps: 6_000 }).verdict, "stop"); assert.equal(weigh(played(100, 430, "sell"), { carryBps: 6_000 }).verdict, "fine");
});

test("this very amount, bought and sold again: a token that lets the sale of a few dollars through and keeps most of a larger one, or refuses it", () => {
  const t = played(100, 30, "buy", E / 10n), small = { back: 0.97 }, says = (w) => lossLine(w, "buy", { usd: 250, token: "$X", money }), w = (whole, back = 0.97) => weigh(t, { back, whole });
  assert.equal(w(0.95).verdict, "fine"); assert.equal(weigh(t, { ...small, whole: null }).verdict, "fine", "an amount that nobody has tried yet, or that no node has played");
  assert.deepEqual(by(w(0.65)), ["ask", "sale", 3_500]); assert.equal(says(w(0.65)), "A test buy and the sale right after it lost 35% of the money. A smaller buy loses less."); assert.equal(lossPress(w(0.65), "buy"), "Buy anyway, lose about 35%");
  assert.deepEqual(by(w(0.1)), ["stop", "sale", 9_000]); assert.equal(says(w(0.1)), "This buy is blocked: a test buy and the sale right after it lost 90% of the money. Buy less.");
  assert.deepEqual(by(w(0)), ["stop", "sale", 10_000]); assert.equal(says(w(0)), "This buy is blocked: the sale of what it brings was refused in a test. Buy less.");
  assert.equal(instead(w(0), t, { ...small, whole: 0 }), 0n, "how much less it has to be, nobody knows"); assert.equal(w(0.28, 0.3).less, false, "where a few dollars are treated no better, nobody is told to buy less");
  assert.equal(says(w(0.28, 0.3)), "This buy is blocked: a test buy and the sale right after it lost 72% of the money."); assert.equal(weigh({ ...t, side: "sell" }, { whole: 0 }).verdict, "fine", "a sale is measured by what it brings");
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

test("the older box, for a token that ETH does not lead to: from a tenth on it asks, a buy that loses half is not sent, a sale always can be", () => {
  const taxed = { feesBps: 999, usd: 1e6 }; // (a tax of nearly a tenth, which stands on the page)
  assert.deepEqual([999, 1_000, 4_999, 5_000, 9_990].map((bps) => olderWord(bps, true, taxed)), ["", "ask", "ask", "stop", "stop"]);
  assert.deepEqual([999, 1_000, 5_000, 9_990].map((bps) => olderWord(bps, false, taxed)), ["", "ask", "ask", "ask"]);
  // what the size of it costs: from 3% on where that is fifty dollars, or nobody knows how much it is
  assert.deepEqual([[290, {}], [300, {}], [400, { usd: 1_000 }], [400, { usd: 1_300 }], [900, { feesBps: 300, usd: 100 }], [900, { feesBps: 300, usd: 1_000 }], [500, { feesBps: 490, usd: 1e6 }], [400, { usd: NaN }]].map(([bps, o]) => olderWord(bps, true, o)), ["", "ask", "", "ask", "", "ask", "", "ask"]);
  assert.deepEqual([olderWord(null, true), olderWord(undefined, false), olderWord(NaN, true)], ["ask", "ask", "ask"], "a figure that nobody knows is asked about");
});

test("the words without a dollar price, and for the largest losses", () => {
  assert.equal(lossLine(weigh(played(2_200, 0)), "buy", { usd: 0, token: "$X", money }), "You lose about 22% of what you pay. An amount this large moves the price against you.");
  assert.equal(lossLine(weigh(played(0, 9_990)), "buy", { usd: 0, token: "$X", feesBps: 9_990, money }), "This buy is blocked: you would lose more than 99% of what you pay. The pool and the fees keep more than 99%."); // (never "about more than")
  assert.equal(lossPress(weigh(played(2_200, 0)), "buy"), "Buy anyway, lose about 22%"); assert.equal(lossPress(weigh(played(0, 9_990, "sell")), "sell"), "Sell anyway, lose more than 99%");
  const e = new TooDear(weigh(played(9_000, 0))); assert.equal(e.name, "TooDear"); assert.equal(e.loss.bps, 9_000);
});
