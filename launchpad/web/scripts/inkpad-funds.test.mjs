// Buying on Ink with a coin from another chain: how much of it can be spent, which one is offered, in what order they stand.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { byMoney, payable, payFrom } = await import("../lib/inkpad/funds.ts");
const { NATIVE_EVM, originKey, RELAY_ORIGINS } = await import("../lib/relayBuy.ts");
const { unitsToInput } = await import("../lib/format.ts");
const of = (chainId, symbol) => RELAY_ORIGINS.find((o) => o.chainId === chainId && o.symbol === symbol);
const [ethBase, usdcBase, ethMain, ethArb, usdcArb] = [of(8453, "ETH"), of(8453, "USDC"), of(1, "ETH"), of(42161, "ETH"), of(42161, "USDC")];
const eth = (n) => BigInt(Math.round(n * 1e9)) * 10n ** 9n, usdc = (n) => BigInt(Math.round(n * 1e6)), USD = 1464;
const holds = (...l) => new Map(l.map(([o, v]) => [originKey(o), v]));

/** What Relay asked for on 2026-12-22, from quotes of the live site: [coin, ETH bought with on Ink, what it charged]. */
const ASKED = [[ethBase, eth(0.001), eth(0.001017469)], [ethBase, eth(0.01), eth(0.010027318)], [ethBase, eth(0.1), eth(0.100125875)], [ethBase, eth(0.5), eth(0.500563869)], [ethMain, eth(0.1), eth(0.100166378)], [usdcBase, eth(0.01), usdc(14.715213)], [usdcArb, eth(0.1), usdc(146.936511)]];

test("Max leaves room for Relay's cost and the paying chain's own fee, at every size that was asked for", () => {
  for (const [o, out, charged] of ASKED) {
    // somebody who holds exactly this much more than twice the measured cost gets at most what can be paid
    const cost = charged - (o.symbol === "ETH" ? out : (out * BigInt(USD)) / 10n ** 12n), held = charged + cost;
    const most = payable(o, held, 100, USD), asFor = o.symbol === "ETH" ? most : (most * BigInt(USD)) / 10n ** 12n;
    assert.ok(most > 0n, `${o.symbol} on ${o.chain}: ${out}`);
    assert.ok(asFor + (cost * asFor) / (o.symbol === "ETH" ? out : (out * BigInt(USD)) / 10n ** 12n) <= held, `${o.symbol} on ${o.chain}: ${most} of ${held}`);
    assert.ok(Number(asFor) / Number(held) > (out < eth(0.005) ? 0.9 : 0.98), "and not much more than that");
  }
});

test("a quarter, a half: of what can be spent, never more than Max", () => {
  const held = eth(0.12), all = [25, 50, 75, 100].map((p) => payable(ethBase, held, p, USD));
  assert.deepEqual([...all].sort((a, b) => (a < b ? -1 : 1)), all);
  assert.equal(all[1], ((held - 3n * 10n ** 13n) * 50n) / 100n);
  for (const h of [0n, 1n, eth(0.00001), eth(0.00003)]) for (const p of [25, 100]) assert.equal(payable(ethBase, h, p, USD), 0n);
  assert.equal(payable(usdcBase, usdc(50), 100, 0), 0n, "no dollar price: how much ETH that is, is not known");
  assert.ok(payable(ethBase, eth(0.12), 100, 0) > eth(0.118), "ETH is ETH, price or not");
  assert.equal(payable(of(56, "BNB"), eth(3), 100, USD), 0n);
  assert.match(unitsToInput(payable(usdcBase, usdc(41.5), 100, USD), 18), /^0\.02[78]\d*$/);
});

test("the offer when ETH on Ink does not reach: the coin that buys the most, and only one that covers what is typed", () => {
  const all = [ethBase, usdcBase, ethMain, ethArb, usdcArb];
  assert.equal(payFrom(all, new Map(), 0n, USD), null, "nothing read: nothing claimed");
  assert.equal(payFrom(all, holds([ethBase, eth(0.12)], [ethMain, eth(0.05)]), 0n, USD), ethBase);
  assert.equal(payFrom(all, holds([ethBase, eth(0.12)], [ethMain, eth(0.5)]), eth(0.3), USD), ethMain);
  assert.equal(payFrom(all, holds([ethBase, eth(0.12)]), eth(0.3), USD), null);
  assert.equal(payFrom(all, holds([ethBase, eth(0.0001)]), 0n, USD), null, "too little to be worth a trade");
  assert.equal(payFrom(all, holds([usdcBase, usdc(500)], [ethBase, 0n]), 0n, USD), null, "no ETH there for that chain's fee");
  assert.equal(payFrom(all, holds([usdcBase, usdc(500)], [ethBase, eth(0.001)]), 0n, USD), usdcBase);
  assert.equal(payFrom(all, holds([usdcArb, usdc(500)], [ethBase, eth(0.001)]), 0n, USD), ethBase, "another chain's ETH does not pay it");
});

test("the list: where the money is stands first, then what did not read, then the empty ones", () => {
  const all = [ethBase, usdcBase, ethMain, ethArb, usdcArb];
  assert.deepEqual(byMoney(all, new Map(), USD), all, "nothing read: as they come");
  assert.deepEqual(byMoney(all, holds([ethBase, 0n], [usdcBase, usdc(100)], [ethMain, eth(0.5)], [usdcArb, 0n]), USD), [ethMain, usdcBase, ethArb, ethBase, usdcArb]);
  assert.equal(originKey({ chainId: 1, currency: NATIVE_EVM }), originKey(ethMain));
});
