// What a group's trade does to the price is played and said before the first of its wallets signs (lib/inkpad/groupLoss.ts in
// components/bundle/MultiChainBundle.tsx): a buy that would lose half or more is not sent, what loses a lot takes a second press, and
// no wallet of a long run pays much more than the last of the group would have paid at the press. Played on the made-up Ink of
// inkpad-launchfix-world.mjs, whose pool is moved by every trade.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { parseAbi } from "viem";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, draw, E, end, leaveAll, makeInk, ME, pause, press, say, skip, text, toasts, TOKEN, type, until } = WORLD;

beforeEach(() => WORLD.speed(30));
afterEach(async () => { WORLD.speed(60); await calm(); leaveAll(); await skip(120_000, 100); });
after(end);
const BILLION = 10n ** 27n, low = (a) => String(a).toLowerCase();
const free = (h, ms = 120_000) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, ms);
const listOf = (h) => all(at(h, "data-desk-wallets")).filter((e) => e.type === "a").map((e) => e.props.href.split("/").at(-1));
const results = (h) => all(h).filter((e) => e.props?.["data-leg"] !== undefined).map(text);
/** A token that is still on its curve, which stands in the pad: the pad names what the curve holds, has the tokens that nobody has bought
 *  yet, and is traded through the site's own router. */
function bends(C, T) {
  const was = C.pad.getLaunch, ROUTER = "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F", trade = (x, buy, n) => { const [e, t] = x.S.own.get("pool"), out = buy ? (t * n) / (e + n) : (e * n) / (t + n); x.S.own.set("pool", buy ? [e + n, t - out] : [e - out, t + n]); return out; };
  C.token(T, { symbol: "bend" }); C.setTok(WORLD.PAD, 3n * BILLION, T); C.setTok(WORLD.PAD, 1_000n * E, WORLD.WETH);
  C.pad.getLaunch = ([t], x) => { if (low(t) !== low(T)) return was([t], x); const [e, n] = x.S.own.get("pool"); return { ...C.row, mode: 1, virtualBase: e, virtualToken: n }; };
  const paid = (x, coin, out, least, to) => { if (out < least) throw new WORLD.Revert("execution reverted", "0x7dd37f70"); C.move(x, coin, WORLD.PAD, to, out); return out; };
  C.put(ROUTER, parseAbi(["function appFeeBps() view returns (uint16)", "function feeRecipient() view returns (address)", "function curveBuy(address,address,uint256,uint256,address,uint256) returns (uint256)", "function curveSell(address,address,uint256,uint256,address,uint256) returns (uint256)"]), {
    appFeeBps: () => 30, feeRecipient: () => "0xa6274c9b22c127143b201294eddc51c344444444",
    curveBuy: ([, t, n, least, to], x) => { x.use(260_000n); x.pull(WORLD.WETH, n); return paid(x, t, trade(x, true, (n * 9_970n) / 10_000n), least, to); },
    curveSell: ([, t, n, least, to], x) => { x.use(260_000n); x.pull(t, n); return paid(x, WORLD.WETH, (trade(x, false, n) * 9_970n) / 10_000n, least, to); },
  });
}
/** The Bundler with `n` open wallets on a pool with 2 ETH and a billion tokens in it: a buy of 1 ETH loses a third. */
async function bundle(n, { eth = 5n * E, tokens = 0n, pool = [2n * E, BILLION], price = 0, curve = "" } = {}) {
  const C = await makeInk(), T = curve || TOKEN; C.setPool(...pool);
  if (curve) bends(C, T);
  if (price) C.api["/market"] = { market: { priceBase: price, priceUsd: price * 2_500, quoteUsd: 2_500, quoteSymbol: "WETH" } };
  (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); (await app("lib/inkpad/bundleSeed.ts")).forgetInkSeeds();
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: T, only: true });
  await until(() => button(h, "Unlock bundle wallets"), () => `the token is loaded: ${text(h).slice(0, 600)}`, 20_000);
  await type(h, "Wallets", String(n)); await press(h, "Unlock bundle wallets"); await free(h, 60_000);
  const ws = listOf(h); for (const w of ws) { C.setEth(w, eth); C.setTok(w, tokens, T); }
  await press(h, "Refresh"); await pause(300); await free(h);
  return { C, h, ws };
}
const amount = async (h, eth) => { if (!at(h, "Buy per wallet")) await press(h, "Same amount", 50); await type(h, "Buy per wallet", eth); };
const tap = async (h, says) => { await press(h, says, 200); await free(h); };
const loss = (h) => at(h, "data-desk-loss")?.props["data-desk-loss"], line = (h) => (loss(h) ? say(h, "data-desk-loss") : ""), group = (h) => (at(h, "data-desk-group") ? say(h, "data-desk-group") : "");
const buyButton = (h) => text(button(h, /^Buy( anyway.*)?$/)), sellButton = (h) => text(button(h, /^Sell( anyway.*)?$/));
const sent = (C) => C.log.filter((l) => l.name === "execute").length;
const whole = (h) => (at(h, "data-desk-whole") ? say(h, "data-desk-whole") : ""), tick = async (h, name) => { at(h, `Pick ${name}`).props.onChange(); await pause(50); };

test("a group's buy that would lose half or more of the money is not sent, however often the button is pressed; a smaller one goes", async () => {
  const { C, h } = await bundle(5, { price: 2e-9 });
  await amount(h, "0.6"); await tap(h, "Buy"); // (3 ETH into a pool that holds 2)
  assert.equal(loss(h), "stop"); assert.equal(line(h), "This buy is blocked: you would pay $7,500.00 and get about $2,988.00 worth of $launcher. An amount this large moves the price against you. Buy 0.039 ETH each instead");
  assert.equal(buyButton(h), "Buy", "there is nothing to agree to"); assert.equal(group(h), "");
  await pause(900); await tap(h, "Buy"); await pause(900); await tap(h, "Buy"); assert.equal(loss(h), "stop"); assert.equal(C.log.length, 0, "a wallet signed it all the same");
  await amount(h, "0.01"); assert.equal(loss(h), undefined, "another amount is worked out again"); await tap(h, "Buy"); assert.equal(line(h), "", "2.4% are nothing to ask about"); assert.match(group(h), /Checkers such as Codex/, "that these are one person's wallets is still said once");
  await pause(900); await tap(h, "Buy anyway"); assert.match(toasts.at(-1), /^5 landed$/); assert.equal(sent(C), 5);
});

test("a desk that is closed while its buy is still being worked out sends nothing; one that stays open sends it", async () => {
  const { C, h } = await bundle(5, { price: 2e-9 });
  await amount(h, "0.01"); await tap(h, "Buy"); assert.match(group(h), /Checkers such as Codex/); await pause(900); assert.equal(C.log.length, 0);
  await press(h, "Buy anyway", 0); WORLD.leave(h); await skip(60_000, 3_000); assert.equal(C.log.length, 0, "a wallet signed after the desk was gone");
  assert.equal(toasts.at(-1), "You left the Bundler before anything was sent. Nothing left your wallets.");
  const two = await bundle(5, { price: 2e-9 }); await amount(two.h, "0.01"); await tap(two.h, "Buy"); await pause(900); await press(two.h, "Buy anyway", 0); await skip(60_000, 3_000); assert.equal(sent(two.C), 5);
});

test("while the wallets trade no other token is looked up over them on the desk; afterwards it is", async () => {
  const { C, h } = await bundle(5, { price: 2e-9 }), OTHER = `0x${"5e".repeat(20)}`; C.token(OTHER, { symbol: "other" });
  const field = () => all(h).find((e) => e.type === "input" && /^Token address/.test(e.props.placeholder ?? "")), enter = async () => { field().props.onKeyDown({ key: "Enter" }); await pause(400); };
  field().props.onChange({ target: { value: OTHER } }); await pause(50); await amount(h, "0.01"); await tap(h, "Buy"); await pause(900);
  await press(h, "Buy anyway", 0); await until(() => button(h, "Load").props.disabled, () => "the trade runs", 5_000);
  await enter(); await free(h); assert.equal(sent(C), 5); assert.equal(results(h).length, 5); assert.doesNotMatch(text(h), /\$other/, "another token was looked up over the run");
  assert.ok(!button(h, "Load").props.disabled); await enter(); await until(() => /\$other was not launched here/.test(text(h)), () => text(h).slice(0, 300), 20_000); assert.equal(results(h).length, 5, "and a token that cannot be traded here takes nothing away");
});

test("a group's buy that loses a lot: what it loses stands there, and it goes on the next press, not on a double tap", async () => {
  const { C, h, ws } = await bundle(5, { price: 2e-9 });
  await amount(h, "0.2"); await tap(h, "Buy"); // (1 ETH into 2)
  assert.equal(loss(h), "ask"); assert.equal(line(h), "You pay $2,500.00 and get about $1,655.50 worth of $launcher. An amount this large moves the price against you. Buy 0.039 ETH each instead"); assert.match(group(h), /Checkers such as Codex/);
  assert.equal(buyButton(h), "Buy anyway, lose about 34%"); assert.equal(C.log.length, 0);
  await press(h, /^Buy anyway/, 0); await pause(100); assert.equal(C.log.length, 0, "the second half of a double tap sent it"); assert.equal(loss(h), "ask");
  await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^5 landed$/); assert.ok(ws.every((w) => C.tok(w) > 0n)); assert.equal(loss(h), undefined); assert.equal(buyButton(h), "Buy");
  // what was agreed to was this buy: the next one is asked about again
  const n = sent(C); await tap(h, "Buy"); assert.equal(loss(h), "ask"); assert.equal(group(h), "", "that is said before the first one only"); assert.equal(sent(C), n);
});

test("the amount that would go out on one press is a tap away: each wallet's ETH, or the part of what they hold", async () => {
  const { C, h, ws } = await bundle(5, { price: 2e-9, tokens: BILLION / 50n });
  await amount(h, "0.2"); await tap(h, "Buy"); assert.equal(loss(h), "ask"); await press(h, "data-desk-less", 50);
  assert.equal(at(h, "Buy per wallet").props.value, "0.039"); assert.equal(loss(h), undefined, "another amount: what was said about the one before is gone"); assert.equal(C.log.length, 0);
  await tap(h, "Buy"); assert.equal(line(h), "", "that amount is asked about as well"); await pause(900); await tap(h, "Buy anyway"); assert.match(toasts.at(-1), /^5 landed$/); // (only that these are one person's wallets)
  await type(h, "Sell portion", "100"); await tap(h, "Sell"); assert.equal(loss(h), "ask", `${toasts.at(-1)} | ${results(h).join(" / ")} | ${text(h).slice(-1_600)}`); const n = /Sell (\d+)% instead$/.exec(line(h))?.[1]; assert.ok(Number(n) > 0 && Number(n) < 100, line(h));
  await press(h, "data-desk-less", 50); assert.equal(String(at(h, "Sell portion").props.value), n); await tap(h, "Sell"); assert.equal(line(h), ""); assert.match(toasts.at(-1), /^5 landed$/); assert.ok(ws.every((w) => C.tok(w) > 0n));
});

test("one ticked wallet sells, and the tick is taken away: Sell means all of them again, and the first press only says so", async () => {
  const { C, h, ws } = await bundle(4, { price: 2e-9, eth: E / 100n, tokens: BILLION / 1_000n }), had = () => ws.map((w) => C.tok(w));
  await tick(h, "W1"); await tap(h, "Sell"); assert.match(toasts.at(-1), /^1 landed$/); assert.deepEqual(had(), [BILLION / 2_000n, ...ws.slice(1).map(() => BILLION / 1_000n)], "a wallet that is ticked sells on one press");
  await tick(h, "W1"); const n = C.log.length, held = had(); await tap(h, "Sell"); assert.equal(C.log.length, n, "one press sold out of every wallet"); assert.deepEqual(had(), held); assert.equal(whole(h), "All 4 wallets sell 50% of what they hold, about $8.75."); assert.equal(text(button(h, /^Sell from/)), "Sell from all 4");
  // a tap on 100% is no yes to all of them either
  await press(h, "100%", 50); assert.equal(whole(h), ""); await tap(h, "Sell"); assert.equal(C.log.length, n, "100% was tapped, and one press emptied all of them"); assert.equal(whole(h), "All 4 wallets sell 100% of what they hold, about $17.50.");
  await pause(900); await tap(h, "Sell from all 4"); assert.match(toasts.at(-1), /^4 landed$/); assert.ok(had().every((x) => x === 0n));
});

test("a part that all of them sold on somebody's word: the same or a smaller one goes on one press after that, a larger one is asked about, a random one by its upper end", async () => {
  const { C, h } = await bundle(4, { price: 2e-9, eth: E / 100n, tokens: BILLION / 1_000n }), n = () => sent(C);
  await type(h, "Sell portion", "25"); await tap(h, "Sell"); assert.match(whole(h), /^All 4 wallets sell 25% of what they hold, about \$/); await pause(900); await tap(h, "Sell from all 4"); assert.equal(n(), 4);
  await tap(h, "Sell"); assert.equal(n(), 8, "the same again"); await type(h, "Sell portion", "10"); await tap(h, "Sell"); assert.equal(n(), 12, "less"); await type(h, "Sell portion", "40"); await tap(h, "Sell"); assert.equal(n(), 12, "more than anybody said yes to"); assert.match(whole(h), /^All 4 wallets sell 40% /);
  await press(h, "Random %", 50); await type(h, "Random sell minimum %", "5"); await type(h, "Random sell maximum %", "20"); await tap(h, "Sell"); assert.equal(n(), 16); await type(h, "Random sell maximum %", "60"); await tap(h, "Sell"); assert.equal(n(), 16); assert.match(whole(h), /^All 4 wallets sell 5% to 60% of what they hold, about \$/);
});

test("an amount typed for one ticked wallet is not one for all of them", async () => {
  const { C, h } = await bundle(4, { price: 2e-9 }), n = () => sent(C);
  await tick(h, "W1"); await amount(h, "0.01"); await tap(h, "Buy"); assert.equal(n(), 1); await tick(h, "W1"); await tap(h, "Buy"); assert.equal(n(), 1, "one press bought with every wallet"); assert.equal(whole(h), "All 4 wallets spend 0.01 ETH each, about $100.00.");
  await type(h, "Buy per wallet", "0.012"); await tap(h, "Buy"); assert.equal(whole(h), "", "typed with all of them in it: that was said"); assert.match(group(h), /Checkers/); await pause(900); await tap(h, "Buy anyway"); assert.equal(n(), 5);
  await press(h, "Random range", 50); await type(h, "Random buy minimum", "0.001"); await type(h, "Random buy maximum", "0.002"); await tap(h, "Buy"); assert.equal(n(), 9); await tick(h, "W2"); await tick(h, "W2"); await tap(h, "Buy"); assert.equal(n(), 9); assert.match(whole(h), /^All 4 wallets spend 0\.001 to 0\.002 ETH each, about \$\d/);
});

test("the range is changed while the group is still being played: nothing is sent, and the next press is about what stands there then", async () => {
  const { C, h, ws } = await bundle(3, { price: 2e-9 }); C.delay = 400;
  await press(h, "Random range", 50); await type(h, "Random buy minimum", "0.02"); await type(h, "Random buy maximum", "0.03");
  await press(h, "Buy", 60); await type(h, "Random buy minimum", "0.001"); await type(h, "Random buy maximum", "0.002"); await free(h); C.delay = 0;
  assert.equal(C.log.length, 0); assert.equal(toasts.at(-1), "Something was changed while this was worked out, so nothing was sent. Press again."); assert.equal(buyButton(h), "Buy", "a yes to amounts that nobody sees any more was offered"); assert.equal(group(h), "");
  await pause(900); await tap(h, "Buy"); await pause(900); await tap(h, "Buy anyway"); assert.match(toasts.at(-1), /^3 landed$/); for (const w of ws) { const paid = 5n * E - C.eth(w); assert.ok(paid >= E / 1_000n && paid <= (E * 25n) / 10_000n, `paid ${paid}`); }
});

test("nobody knows what an ETH costs: a sale whose size costs 0.03 ETH or more is asked about all the same, a small one is not", async () => {
  const { C, h, ws } = await bundle(4, { pool: [40n * E, 20n * BILLION], tokens: BILLION / 4n }); for (const w of ["W1", "W2", "W3", "W4"]) await tick(h, w); // (all of them hold what is worth two ETH)
  await press(h, "100%", 50); await tap(h, "Sell"); assert.equal(C.log.length, 0, "a tenth of an ETH was lost on one press"); assert.equal(loss(h), "ask"); assert.match(line(h), /^You lose about 6% of what it is worth\. An amount this large moves the price against you\. Sell \d+% instead$/);
  await type(h, "Sell portion", "10"); await tap(h, "Sell"); assert.match(toasts.at(-1), /^4 landed$/); assert.ok(ws.every((w) => C.tok(w) === (BILLION * 9n) / 40n));
});

test("somebody taps the button on and on: that agrees to nothing, a press after a moment does", async () => {
  const { C, h } = await bundle(5, { price: 2e-9 }); await amount(h, "0.2"); await tap(h, "Buy"); assert.equal(loss(h), "ask");
  for (let i = 0; i < 20; i++) { void button(h, /^Buy anyway/).props.onClick({ preventDefault() {}, stopPropagation() {} }); await pause(150); }
  assert.equal(C.log.length, 0, "a row of taps sent it"); assert.equal(loss(h), "ask"); await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^5 landed$/);
});

test("a sweep counts as being sent from its press on, not only once the first payment is out", async () => {
  const { C, h } = await bundle(3, { tokens: BILLION / 100n }); await type(h, "Sweep destination", ME); assert.equal(at(h, "data-desk-sending"), undefined); C.delay = 400;
  await press(h, "Sweep", 0); await until(() => at(h, "data-desk-sending"), () => "the desk counts as sending", 20_000); assert.equal(C.sent.length, 0, "somebody could leave the page without a word until then"); C.delay = 0;
  await free(h); assert.match(toasts.at(-1), /^3 landed$/); assert.equal(at(h, "data-desk-sending"), undefined);
});

test("every wallet is in it and nobody has set how much: the first press only says what it would move", async () => {
  const { C, h, ws } = await bundle(4, { price: 2e-9, eth: E / 100n, tokens: BILLION / 1_000n }), whole = () => (at(h, "data-desk-whole") ? say(h, "data-desk-whole") : "");
  assert.match(text(at(h, "data-fee-preview", "sell")), /^Sells 50% of what 4 wallets hold \(about \$10\.00\) · fee 1% of the ETH each sale returns, to INK Launcher/, "how much it is stands there before any press");
  await tap(h, "Sell"); assert.equal(C.log.length, 0, "one tap sold half of everything"); assert.equal(whole(), "All 4 wallets sell 50% of what they hold, about $10.00."); assert.equal(text(button(h, /^Sell from/)), "Sell from all 4"); assert.equal(loss(h), undefined);
  await pause(900); await tap(h, "Sell from all 4"); assert.match(toasts.at(-1), /^4 landed$/); assert.ok(ws.every((w) => C.tok(w) === BILLION / 2_000n)); assert.equal(whole(), "");
  await tap(h, "Sell"); assert.match(toasts.at(-1), /^4 landed$/); assert.ok(ws.every((w) => C.tok(w) === BILLION / 4_000n), "it was seen and pressed again: the next one goes at once");
  await tap(h, "Buy"); assert.equal(whole(), "All 4 wallets spend 50% of their ETH, about $57.40."); /* (0.01 ETH each, and what the two sales brought) */ assert.equal(buyButton(h), "Buy anyway", "together with what one person's wallets mean for a token");
  await type(h, "Portion", "40"); assert.equal(whole(), ""); const n = C.log.length; await tap(h, "Buy"); assert.equal(whole(), "", "set by hand"); assert.equal(C.log.length, n); assert.match(group(h), /Checkers/);
});

test("a sweep to an address that is not the wallet at hand: the address stands there in full first, and a double tap does not send it", async () => {
  const { C, h, ws } = await bundle(2, { tokens: BILLION / 100n }), far = `0x${"9".repeat(40)}`, there = () => (at(h, "data-desk-there") ? say(h, "data-desk-there") : "");
  await type(h, "Sweep destination", far); await press(h, "Sweep", 0); await pause(50); await press(h, "Sweep there", 100); await free(h);
  assert.equal(C.tok(far), 0n, "a double tap sent it"); assert.equal(there(), `Everything goes to ${far}. That is not the wallet you are connected with, and it cannot be undone.`);
  await type(h, "Sweep destination", ME); assert.equal(there(), "", "another address is asked about anew"); await type(h, "Sweep destination", far); assert.equal(there(), ""); await press(h, "Sweep", 100); await pause(900); await press(h, "Sweep there", 200); await free(h); assert.equal(C.tok(far), BILLION / 50n);
  for (const w of ws) C.setTok(w, E); await press(h, "Refresh"); await pause(300); await free(h); await type(h, "Sweep destination", ME); await press(h, "Sweep", 200); await free(h); assert.equal(there(), ""); assert.equal(C.tok(ME), 2n * E, "the wallet at hand is not asked about");
});

test("the price gets worse between the two presses: what was agreed to does not cover it, and the new figure is asked about", async () => {
  const { C, h } = await bundle(5);
  await amount(h, "0.1"); await tap(h, "Buy"); assert.equal(buyButton(h), "Buy anyway, lose about 21%"); assert.equal(line(h), "You lose about 21% of what you pay. An amount this large moves the price against you. Buy 0.039 ETH each instead", "without a price in dollars it is said as a part");
  await pause(900); C.setPool(E, 2n * BILLION); await tap(h, /^Buy anyway/); // (half the money left in the pool)
  assert.equal(C.log.length, 0); assert.equal(buyButton(h), "Buy anyway, lose about 34%");
  await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^5 landed$/);
});

test("a sale is asked about and never refused: whoever holds a token must be able to leave", async () => {
  const { C, h, ws } = await bundle(4, { tokens: BILLION / 2n, price: 2e-9 }); // (twice what the pool holds)
  for (const w of ws) C.setTok(w, BILLION / 100n); await press(h, "Refresh"); await pause(300); await free(h); await type(h, "Sell portion", "1"); await tap(h, "Sell"); assert.equal(loss(h), undefined, "a small one loses nothing to speak of"); assert.equal(whole(h), "All 4 wallets sell 1% of what they hold, about $2.00."); await pause(900); await tap(h, "Sell from all 4"); assert.match(toasts.at(-1), /^4 landed$/);
  for (const w of ws) C.setTok(w, BILLION / 2n); C.setPool(2n * E, BILLION); await press(h, "Refresh"); await pause(300); await free(h); const n = C.log.length;
  await type(h, "Sell portion", "100"); await tap(h, "Sell"); assert.equal(loss(h), "ask"); assert.equal(line(h), "You give about $10,000.00 worth of $launcher and get $3,300.00. An amount this large moves the price against you. Sell 4% instead");
  assert.equal(sellButton(h), "Sell anyway, lose about 67%"); assert.equal(buyButton(h), "Buy", "that was about the sale"); assert.equal(C.log.length, n);
  await type(h, "Sell portion", "50"); assert.equal(sellButton(h), "Sell", "another part is worked out again"); await tap(h, "Sell"); await pause(900); await tap(h, /^Sell anyway, lose about 51%$/);
  assert.match(toasts.at(-1), /^4 landed$/); assert.ok(ws.every((w) => C.tok(w) === BILLION / 4n));
  assert.equal(loss(h), undefined); assert.equal(sellButton(h), "Sell");
});

test("a token that is still on its curve is judged the same way: a sale that brings almost nothing is asked about, a buy that would lose half is not sent", async () => {
  const T = `0x5eed${"c5".padStart(36, "0")}`, { C, h, ws } = await bundle(4, { price: 2e-9, tokens: BILLION / 2n, curve: T }), n = () => C.log.length;
  await type(h, "Sell portion", "100"); await tap(h, "Sell"); assert.equal(loss(h), "ask", `${toasts.at(-1)} | ${results(h).join(" / ")}`); assert.match(line(h), /^You give about \$10,000\.00 worth of \$bend and get \$3,[\d,.]+\. An amount this large moves the price against you\. Sell \d+% instead$/); assert.match(sellButton(h), /^Sell anyway, lose about 6\d%$/); assert.equal(n(), 0);
  await amount(h, "0.6"); await tap(h, "Buy"); assert.equal(loss(h), "stop", line(h)); assert.match(line(h), /^This buy is blocked: you would pay \$6,000\.00/); assert.equal(n(), 0);
  // next to nothing left in it (two sales on 2026-12-23 brought not one cent for nine dollars each), then nothing at all: what a sale
  // brings cannot be told there, and that is not taken for "nothing is lost"
  C.setPool(E / 10_000n, BILLION); await type(h, "Sell portion", "10"); await tap(h, "Sell"); assert.equal(loss(h), "ask"); assert.match(sellButton(h), /^Sell anyway, lose more than 99%$/); assert.equal(n(), 0);
  C.setPool(0n, 0n); await type(h, "Sell portion", "50"); await tap(h, "Sell"); assert.equal(loss(h), "ask"); assert.equal(line(h), "The price of this trade could not be checked. You may get far less than it is worth."); assert.equal(n(), 0); assert.ok(ws.every((w) => C.tok(w, T) === BILLION / 2n));
});

test("the pool's price is far from the one on the page, which may be some seconds behind: that is asked about, however small the buy, and never refused", async () => {
  const { C, h } = await bundle(2, { price: 1e-9 }); await amount(h, "0.001"); await tap(h, "Buy");
  assert.equal(loss(h), "ask"); assert.match(line(h), /^You pay \$5\.00 and get about \$2\.\d+ worth of \$launcher\. That is far from the price on this page\.$/); assert.equal(C.log.length, 0); assert.match(buyButton(h), /^Buy anyway, lose about 5\d%$/);
  await pause(900); await tap(h, /^Buy anyway/); assert.match(toasts.at(-1), /^2 landed$/);
  C.setPool((E * 115n) / 100n, BILLION); await tap(h, "Buy"); assert.match(toasts.at(-1), /^2 landed$/); assert.equal(sent(C), 4, "an eighth off is what a few seconds can do");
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
