// Paying for a token here with money on another chain: what is remembered of a payment, what is said of it, and the calls
// that Relay is given to run on Ink.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ended, KEEP_MS, LATE_MS, nextLook, paidFor, paidLine, paidList } = await import("../lib/inkpad/brought.ts");
const { checkDestinationCalls, encodeBuyTxs, GAS_TOPUP, NATIVE_EVM, RELAY_ORIGINS } = await import("../lib/relayBuy.ts");

const NOW = 1_800_000_000_000, T = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", WHO = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const paid = (o = {}) => ({ request: "0x" + "ab".repeat(32), hash: "0x" + "cd".repeat(32), chain: "Base", chainId: 8453, coin: "ETH", token: T, symbol: "launcher", who: WHO, at: NOW, ...o });

test("a payment is remembered over a reload, for its token and its wallet, for a day", () => {
  const l = paidList(JSON.stringify([paid({ at: NOW - KEEP_MS - 1 }), paid({ at: NOW - 5_000 }), { request: "rubbish" }, null, paid({ token: WHO })]), NOW);
  assert.equal(l.length, 2);
  assert.equal(paidFor(l, T.toLowerCase(), WHO.toLowerCase())?.at, NOW - 5_000);
  assert.equal(paidFor(l, T, T), null);
  for (const t of [null, "", "{", "{}", "7", '"x"']) assert.deepEqual(paidList(t, NOW), []);
});

test("what is said of it: never that it is bought, and not to pay again while it may still come", () => {
  assert.equal(paidLine(paid(), NOW + 3_000), "Paid on Base. Buying $launcher on Ink…");
  assert.match(paidLine(paid(), NOW + 90_000), /not bought yet.*Do not pay again/);
  assert.match(paidLine(paid(), NOW + LATE_MS + 1), /nothing heard since.*sent back/);
  for (const age of [0, 90_000, LATE_MS + 1]) assert.doesNotMatch(paidLine(paid(), NOW + age), /[Bb]ought \$/);
  assert.deepEqual(["waiting", "pending", "unknown", null].map(ended), [false, false, false, false]);
  assert.deepEqual(["success", "failure", "refund"].map(ended), [true, true, true]);
  assert.ok(nextLook(1_000) < nextLook(60_000) && nextLook(60_000) < nextLook(400_000));
});

const plan = (venue, gas) => ({ venue, token: T, quote: "0x4200000000000000000000000000000000000006", quoteIsWrappedNative: true, target: "0xABA58478EccDEeD0d2399684fD45d9724173E8Ff", amountIn: 10n ** 16n, minOut: 5n, recipient: WHO, deadline: 9n, feeTo: "0xa6274c9b22C127143B201294EDdc51C344444444", ...(gas ? { gas } : {}) });
/** Relay's own layout of a call in its order. */
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const orderCall = (t) => { const d = t.data.slice(2), n = d.length / 2; return "0x" + t.to.slice(2).toLowerCase().padStart(64, "0") + word(96) + word(t.value) + word(32) + word(n) + d.padEnd(Math.ceil(n / 32) * 64, "0"); };

test("a buyer with no ETH on Ink gets a little along with the tokens, paid on top, by a plain transfer to their own wallet", () => {
  const gas = GAS_TOPUP[57073];
  assert.ok(gas >= 10n ** 14n && gas <= 5n * 10n ** 14n, "enough for many trades, and no more than cents");
  for (const venue of ["curve", "router"]) {
    const without = encodeBuyTxs(plan(venue)), along = encodeBuyTxs(plan(venue, gas));
    assert.equal(along.destCurrency, NATIVE_EVM);
    assert.equal(along.amount, without.amount + gas);
    assert.deepEqual(along.txs.slice(0, -1), without.txs, "the buy itself is the same");
    assert.deepEqual(along.txs.at(-1), { to: WHO, value: gas.toString(), data: "0x" });
    // what Relay is asked to deliver is what the calls spend
    assert.equal(along.txs.reduce((n, t) => n + BigInt(t.value), 0n), along.amount);
    checkDestinationCalls({ calls: along.txs.map(orderCall) }, along.txs);
    assert.throws(() => checkDestinationCalls({ calls: along.txs.map((t, i) => orderCall(i === along.txs.length - 1 ? { ...t, to: T } : t)) }, along.txs), /destination call/);
  }
});

test("the site's fee of such a purchase goes out as ETH before the rest is wrapped: nobody is paid in ETH's token form", () => {
  const gas = GAS_TOPUP[57073], p = plan("router", gas), [before, now] = [encodeBuyTxs(p), encodeBuyTxs({ ...p, feeNative: true })], fee = 3n * 10n ** 13n;
  assert.deepEqual([now.amount, now.destCurrency], [before.amount, NATIVE_EVM], "it costs the buyer the same");
  assert.deepEqual(now.txs.map((t) => [t.to, BigInt(t.value)]), [[p.feeTo, fee], [p.quote, p.amountIn - fee], [p.quote, 0n], [p.target, 0n], [WHO, gas]]);
  assert.equal(now.txs[0].data, "0x");
  assert.equal(now.txs.reduce((n, t) => n + BigInt(t.value), 0n), now.amount, "what is delivered is what the calls spend");
  assert.deepEqual(now.txs.slice(2), before.txs.slice(-3), "allowance, buy and the ETH that comes along are the same calls");
  assert.equal(now.txs.some((t) => t.data.startsWith("0xa9059cbb")), false, "no transfer of a token to anybody");
  // on a curve the pad takes its own part, and without a wallet for the fee there is none
  assert.deepEqual(encodeBuyTxs({ ...plan("curve", gas), feeNative: true }), encodeBuyTxs(plan("curve", gas)));
  assert.deepEqual(encodeBuyTxs({ ...p, feeTo: null, feeNative: true }), encodeBuyTxs({ ...p, feeTo: null }));
});

test("ETH on another network is called ETH in the list of what can be paid with", () => {
  assert.deepEqual(RELAY_ORIGINS.filter((o) => /^w/i.test(o.symbol)).map((o) => `${o.symbol} on ${o.chain}`), []);
});
