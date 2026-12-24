// What a group's trade does to the price is played and said before the first of its wallets signs (lib/inkpad/groupLoss.ts in
// components/bundle/MultiChainBundle.tsx): a buy that would lose half or more is not sent, from 15% on it takes a second press, and
// no wallet of a long run pays much more than the last of the group would have paid at the press. Played on the made-up Ink of
// inkpad-launchfix-world.mjs, whose pool is moved by every trade.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, draw, E, end, leaveAll, makeInk, ME, pause, press, say, skip, text, toasts, TOKEN, type, until } = WORLD;

beforeEach(() => WORLD.speed(30));
afterEach(async () => { WORLD.speed(60); await calm(); leaveAll(); await skip(120_000, 100); });
after(end);
const BILLION = 10n ** 27n, low = (a) => String(a).toLowerCase();
const free = (h, ms = 120_000) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, ms);
const listOf = (h) => all(at(h, "data-desk-wallets")).filter((e) => e.type === "a").map((e) => e.props.href.split("/").at(-1));
const results = (h) => all(h).filter((e) => e.props?.["data-leg"] !== undefined).map(text);
/** The Bundler with `n` open wallets on a pool with 2 ETH and a billion tokens in it: a buy of 1 ETH loses a third. */
async function bundle(n, { eth = 5n * E, tokens = 0n, pool = [2n * E, BILLION], price = 0 } = {}) {
  const C = await makeInk(); C.setPool(...pool);
  if (price) C.api["/market"] = { market: { priceBase: price, priceUsd: price * 2_500, quoteUsd: 2_500, quoteSymbol: "WETH" } };
  (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); (await app("lib/inkpad/bundleSeed.ts")).forgetInkSeeds();
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => button(h, "Unlock bundle wallets"), () => `the token is loaded: ${text(h).slice(0, 600)}`, 20_000);
  await type(h, "Wallets", String(n)); await press(h, "Unlock bundle wallets"); await free(h, 60_000);
  const ws = listOf(h); for (const w of ws) { C.setEth(w, eth); C.setTok(w, tokens); }
  await press(h, "Refresh"); await pause(300); await free(h);
  return { C, h, ws };
}
const amount = async (h, eth) => { if (!at(h, "Buy per wallet")) await press(h, "Same amount", 50); await type(h, "Buy per wallet", eth); };
const tap = async (h, says) => { await press(h, says, 200); await free(h); };
const loss = (h) => at(h, "data-desk-loss")?.props["data-desk-loss"], line = (h) => (loss(h) ? say(h, "data-desk-loss") : ""), group = (h) => (at(h, "data-desk-group") ? say(h, "data-desk-group") : "");
const buyButton = (h) => text(button(h, /^Buy( anyway.*)?$/)), sellButton = (h) => text(button(h, /^Sell( anyway.*)?$/));
const sent = (C) => C.log.filter((l) => l.name === "execute").length;

test("a group's buy that would lose half or more of the money is not sent, however often the button is pressed; a smaller one goes", async () => {
  const { C, h } = await bundle(5, { price: 2e-9 });
  await amount(h, "0.6"); await tap(h, "Buy"); // (3 ETH into a pool that holds 2)
  assert.equal(loss(h), "stop"); assert.equal(line(h), "This buy is blocked: you would pay $7,500.00 and get about $2,988.00 worth of $launcher. An amount this large moves the price against you. Buy less.");
  assert.equal(buyButton(h), "Buy", "there is nothing to agree to"); assert.equal(group(h), "");
  await pause(900); await tap(h, "Buy"); await pause(900); await tap(h, "Buy"); assert.equal(loss(h), "stop"); assert.equal(C.log.length, 0, "a wallet signed it all the same");
  await amount(h, "0.01"); assert.equal(loss(h), undefined, "another amount is worked out again"); await tap(h, "Buy"); assert.equal(line(h), "", "2.4% are nothing to ask about"); assert.match(group(h), /Checkers such as Codex/, "that these are one person's wallets is still said once");
  await pause(900); await tap(h, "Buy anyway"); assert.match(toasts.at(-1), /^5 landed$/); assert.equal(sent(C), 5);
});

test("a group's buy that loses 15% or more: what it loses stands there, and it goes on the next press, not on a double tap", async () => {
  const { C, h, ws } = await bundle(5, { price: 2e-9 });
  await amount(h, "0.2"); await tap(h, "Buy"); // (1 ETH into 2)
  assert.equal(loss(h), "ask"); assert.equal(line(h), "You pay $2,500.00 and get about $1,655.50 worth of $launcher. An amount this large moves the price against you."); assert.match(group(h), /Checkers such as Codex/);
  assert.equal(buyButton(h), "Buy anyway, lose about 34%"); assert.equal(C.log.length, 0);
  await press(h, /^Buy anyway/, 0); await pause(100); assert.equal(C.log.length, 0, "the second half of a double tap sent it"); assert.equal(loss(h), "ask");
  await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^5 landed$/); assert.ok(ws.every((w) => C.tok(w) > 0n)); assert.equal(loss(h), undefined); assert.equal(buyButton(h), "Buy");
  // what was agreed to was this buy: the next one is asked about again
  const n = sent(C); await tap(h, "Buy"); assert.equal(loss(h), "ask"); assert.equal(group(h), "", "that is said before the first one only"); assert.equal(sent(C), n);
});

test("the price gets worse between the two presses: what was agreed to does not cover it, and the new figure is asked about", async () => {
  const { C, h } = await bundle(5);
  await amount(h, "0.1"); await tap(h, "Buy"); assert.equal(buyButton(h), "Buy anyway, lose about 21%"); assert.equal(line(h), "You lose about 21% of what you pay. An amount this large moves the price against you.", "without a price in dollars it is said as a part");
  await pause(900); C.setPool(E, 2n * BILLION); await tap(h, /^Buy anyway/); // (half the money left in the pool)
  assert.equal(C.log.length, 0); assert.equal(buyButton(h), "Buy anyway, lose about 34%");
  await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^5 landed$/);
});

test("a sale is asked about and never refused: whoever holds a token must be able to leave", async () => {
  const { C, h, ws } = await bundle(4, { tokens: BILLION / 2n, price: 2e-9 }); // (twice what the pool holds)
  for (const w of ws) C.setTok(w, BILLION / 100n); await press(h, "Refresh"); await pause(300); await free(h); await type(h, "Sell portion", "1"); await tap(h, "Sell"); assert.match(toasts.at(-1), /^4 landed$/, "a small one goes on one press"); assert.equal(loss(h), undefined);
  for (const w of ws) C.setTok(w, BILLION / 2n); C.setPool(2n * E, BILLION); await press(h, "Refresh"); await pause(300); await free(h); const n = C.log.length;
  await type(h, "Sell portion", "100"); await tap(h, "Sell"); assert.equal(loss(h), "ask"); assert.equal(line(h), "You give about $10,000.00 worth of $launcher and get $3,300.00. An amount this large moves the price against you.");
  assert.equal(sellButton(h), "Sell anyway, lose about 67%"); assert.equal(buyButton(h), "Buy", "that was about the sale"); assert.equal(C.log.length, n);
  await type(h, "Sell portion", "50"); assert.equal(sellButton(h), "Sell", "another part is worked out again"); await tap(h, "Sell"); await pause(900); await tap(h, /^Sell anyway, lose about 51%$/);
  assert.match(toasts.at(-1), /^4 landed$/); assert.ok(ws.every((w) => C.tok(w) === BILLION / 4n));
  assert.equal(loss(h), undefined); assert.equal(sellButton(h), "Sell");
});

test("the pool's price is far from the one on the page, which may be some seconds behind: that is asked about, however small the buy, and never refused", async () => {
  const { C, h } = await bundle(2, { price: 1e-9 }); await amount(h, "0.001"); await tap(h, "Buy");
  assert.equal(loss(h), "ask"); assert.match(line(h), /^You pay \$5\.00 and get about \$2\.\d+ worth of \$launcher\. That is far from the price on this page\.$/); assert.equal(C.log.length, 0); assert.match(buyButton(h), /^Buy anyway, lose about 5\d%$/);
  await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^2 landed$/);
  C.setPool((E * 13n) / 10n, BILLION); await tap(h, "Buy"); assert.match(toasts.at(-1), /^2 landed$/); assert.equal(sent(C), 4, "a quarter off is what a few seconds can do");
});

test("random amounts stay what they were between the two presses", async () => {
  const { C, h, ws } = await bundle(3); await press(h, "Random range", 50); await type(h, "Random buy minimum", "0.1"); await type(h, "Random buy maximum", "1");
  for (let n = 0; n < 8 && !/^Buy anyway, lose/.test(buyButton(h)); n++) { await pause(900); await tap(h, "Buy"); } // (more than two ETH in all is refused: drawn again)
  const said = buyButton(h); await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^3 landed$/, `it was asked about again: ${said}, then ${buyButton(h)}`);
  assert.ok(ws.every((w) => 5n * E - C.eth(w) >= E / 10n && 5n * E - C.eth(w) <= E + E / 1_000n));
});

test("more wallets than go at once, and somebody drives the price up behind the first of them: the others do not pay it", async () => {
  const { C, h, ws } = await bundle(40); let n = 0;
  C.refuse = () => { if (++n === 36) { const [e, t] = C.state().own.get("pool"); C.setPool(e * 2n, t / 2n); } }; // (four times the price)
  await amount(h, "0.01"); await tap(h, "Buy"); assert.equal(buyButton(h), "Buy anyway, lose about 17%"); await pause(900); await tap(h, /^Buy anyway/);
  const late = results(h).slice(36); assert.ok(late.length === 4 && late.every((r) => /Failed · The price moved more than 5% since you pressed\. Nothing was sent from this wallet\. Press again at the new price\./.test(r)), late.join(" / "));
  assert.ok(ws.slice(36).every((w) => C.tok(w) === 0n && C.eth(w) === 5n * E)); assert.ok(ws.some((w) => C.tok(w) > 0n));
});

test("what the last wallet of a group gets is known before the press, for a buy and for a sale", async () => {
  const { C, h, ws } = await bundle(40), { inkGroupLoss } = await app("lib/inkpad/groupLoss.ts"), of = (side, a) => inkGroupLoss({ token: TOKEN, symbol: "x", decimals: 18, side, amount: a, feeBps: 100, price: 0, usd: 0 });
  const buy = await of("buy", (40n * E) / 50n), rate = (r) => Number(r.out) / Number(r.amount);
  assert.equal(buy.loss.verdict, "ask"); await amount(h, "0.02"); await tap(h, "Buy"); await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^40 landed$/);
  const got = ws.map((w) => Number(C.tok(w)) / Number((E / 50n) * 99n / 100n)), least = Math.min(...got); assert.ok(rate(buy.last) <= least && rate(buy.last) > least * 0.98, `${rate(buy.last)} before, ${least} after`);
  const all = ws.map((w) => C.tok(w)), sale = await of("sell", all.reduce((a, b) => a + b, 0n)), had = ws.map((w) => C.eth(w));
  await type(h, "Sell portion", "100"); await tap(h, "Sell"); await pause(900); await tap(h, /^Sell anyway/); assert.match(toasts.at(-1), /^40 landed$/);
  const paid = ws.map((w, i) => Number(C.eth(w) - had[i]) / Number(all[i])), worst = Math.min(...paid); assert.ok(rate(sale.last) <= worst * 1.001 && rate(sale.last) > worst * 0.97, `${rate(sale.last)} before, ${worst} after`);
});

test("no node plays it: nothing is sent, and that is said; a chain that says no leaves each wallet its own reason", async () => {
  const { C, h } = await bundle(3); C.fault = (method) => (method === "eth_simulateV1" ? "away" : undefined);
  await amount(h, "0.01"); await tap(h, "Buy"); assert.equal(toasts.at(-1), "Ink did not answer. Nothing was sent. Try again."); assert.equal(C.log.length, 0); assert.equal(loss(h), undefined); assert.equal(buyButton(h), "Buy");
  C.fault = null; await tap(h, "Buy"); assert.equal(line(h), ""); assert.match(group(h), /Checkers/);
  // (nobody can say what it loses: that is asked about as well, and it is the wallets' own trades that tell why)
  C.setPool(0n, 0n); await amount(h, "0.02"); await tap(h, "Buy"); assert.equal(loss(h), "ask"); assert.equal(line(h), "The price of this trade could not be checked. You may get far less than it is worth."); assert.equal(buyButton(h), "Buy anyway");
  await pause(900); await tap(h, "Buy anyway"); assert.equal(sent(C), 0); assert.ok(results(h).length === 3 && results(h).every((r) => /Failed/.test(r)), results(h).join(" / "));
});
