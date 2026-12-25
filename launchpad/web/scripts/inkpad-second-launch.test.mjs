// The faults the second look of 2026-12-23 found in launching, the Bundler and the Multisender, each played through on the made-up
// Ink of inkpad-launchfix-world.mjs with the app's real pages.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { encodeFunctionResult, keccak256, multicall3Abi } from "viem";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, code, draw, E, end, files, GEL, leave, leaveAll, makeInk, MC3, ME, pause, press, refused, say, setAccount, skip, store, text, toasts, TOKEN, type, until, VENUE, wallet, WETH } = WORLD;

// (nearly all of a test is waiting; where many wallets trade the machine has to count, and a faster clock only makes the pages ask more)
beforeEach((t) => WORLD.speed(/^Bundler/.test(t.name) ? 30 : 60)); // (with many wallets the work itself takes time)
afterEach(async () => { WORLD.speed(60); await calm(); leaveAll(); await skip(120_000, 100); }); // (what the app remembers of a node that failed, or of how much it has asked, is over)
after(end);
const who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`;
const low = (a) => String(a).toLowerCase();
const asked = (name) => wallet.asked.filter((q) => q.name === name);
const NAMELESS = "Request timed out", MAYBE = /Your wallet may have sent this\. Look at your balance before you press again\./;
/** What stands in the way of knowing, when the wallet has sent something and answers with an error. */
const DARK = {
  "the line is fine": () => () => undefined,
  "the line is away for the next ten seconds": () => { let from = 0; return (method, sent) => { if (sent && !from) from = Date.now(); return from && Date.now() - from < 10_000 ? "away" : undefined; }; },
  "nobody knows how many it had sent before": () => (method, sent) => (!sent && method === "eth_getTransactionCount" ? "away" : undefined),
};
/** So many seconds of the page's life, in a moment. */
const seconds = async (n) => { for (let i = 0; i < n; i++) await skip(850, 150); };

// ── The Bundler ─────────────────────────────────────────────────────────────────────────────────────────────────────
/** What the site keeps in its memory for as long as the page is open is gone, as after a reload. */
async function forget() { (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); await app("lib/inkpad/bundleSeed.ts").then((m) => m.forgetInkSeeds(), () => {}); }
async function bundler({ token = TOKEN } = {}) {
  await forget();
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: token, only: true });
  await until(() => button(h, "Unlock bundle wallets"), () => `the token is loaded: ${text(h).slice(0, 600)}`, 20_000);
  return h;
}
const free = (h, ms = 120_000) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, ms);
async function unlocked(h, n = 0) {
  if (n) await type(h, "Wallets", String(n));
  await press(h, "Unlock bundle wallets");
  await until(() => button(h, "Refresh"), () => `its wallets: ${text(h).slice(-400)} ${toasts.join(" | ")}`, 60_000); await free(h);
  return h;
}
/** The addresses of the wallets it shows. */
const listOf = (h) => all(at(h, "data-desk-wallets")).filter((e) => e.type === "a").map((e) => e.props.href.split("/").at(-1));
async function fill(C, h, ws, { eth, tokens }) { for (const w of ws) { C.setEth(w, eth); C.setTok(w, tokens); } await press(h, "Refresh"); await pause(300); await free(h); }
/** The Bundler with `n` open wallets, `eth` and `tokens` in each. */
async function bundle(C, { n = 5, eth = E / 2n, tokens = 0n } = {}) {
  const h = await unlocked(await bundler(), n), ws = listOf(h);
  await fill(C, h, ws, { eth, tokens });
  return { h, ws };
}
const results = (h) => all(h).filter((e) => e.props?.["data-leg"] !== undefined).map(text);
const PUT_AWAY = /^Archive \d* ?selected$/;
async function fund(h, eth) { await type(h, "Amount per wallet", eth); await press(h, "Fund", 200); await free(h); }

for (const [name, first] of Object.entries({
  "answers with an error and has sent it": (send) => { send(); throw new Error("The connection to the wallet was closed."); },
  "answers with an error and sends it ten seconds later": (send) => { setTimeout(send, 10_000); throw new Error("The connection to the wallet was closed."); },
  "names one transaction and lands another (sped up)": (send) => { send(); return `0x${"cd".repeat(32)}`; },
})) test(`Fund: the wallet ${name}: the rows say it landed, and the next press does not pay it again`, async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 3, eth: 0n });
  let n = 0; wallet.says = (_, send) => (n++ ? undefined : first(send));
  await fund(h, "0.1");
  await until(() => results(h).every((r) => /Landed · funded/.test(r)), () => results(h).join(" / "), 60_000); await skip(6_000);
  await fund(h, "0.1"); assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 5n), "a press after that pays once more: it is a new one");
});

for (const [name, dark] of Object.entries(DARK).slice(1)) test(`Fund: the wallet sends it and answers with an error, and ${name}: it is found, and paid once`, async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 3, eth: 0n }), out = dark(); let sent = false;
  wallet.takes = 600; C.fault = (method) => out(method, sent); wallet.says = (_, send) => { send(); sent = true; throw new Error(NAMELESS); };
  await fund(h, "0.1"); await until(() => results(h).length === 3 && results(h).every((r) => /Landed · fund/.test(r)), () => results(h).join(" / "), 60_000);
  assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n));
});

test("Fund: more than the wallet has: it says how much is needed and how much is there, and the wallet is not asked", async () => {
  const C = await makeInk(); C.setEth(ME, E / 4n); const { h, ws } = await bundle(C, { n: 3, eth: 0n });
  await fund(h, "0.1"); assert.match(`${results(h).join(" / ")} ${toasts.join(" / ")}`, /Not enough ETH in your wallet: this takes 0\.3 ETH and the network fee, it holds 0\.25 ETH\./);
  assert.equal(wallet.asked.filter((q) => q.value > 0n).length, 0); assert.ok(ws.every((w) => C.eth(w) === 0n));
});

test("A node that answers \"OutOfFunds\" has not refused a transaction: the wallet has too little ETH, and the words say so", async () => {
  const { explainTradeError } = await app("lib/client/tradeErrors.ts"), { explainWriteError } = await app("lib/client/arcSwap.ts"), e = new Error("Transaction creation failed.\n\nDetails: EVM error: OutOfFunds");
  assert.match(explainTradeError(e), /^Not enough balance for this transaction plus its gas\./); assert.match(explainWriteError(e, "ink-mainnet"), /^Not enough ETH/);
});

test("Fund: pressed again before the page has seen the first payment: the press finds it and sends nothing", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 3, eth: 0n });
  let yes = null; wallet.says = (_, send) => { if (!yes) { yes = send; throw new Error("The connection to the wallet was closed."); } };
  await fund(h, "0.1"); assert.match(results(h)[0], /Failed · The connection/); await pause(300); yes(); await pause(1_300); C.land();
  await fund(h, "0.1");
  assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n), "paid twice"); assert.equal(wallet.asked.filter((q) => q.value > 0n).length, 1, "and the wallet is not asked");
  assert.match(results(h)[0], /Landed · funded already, nothing was sent now/); assert.match(toasts.at(-1), /3 landed/);
});

test("Fund: the page is reloaded while the wallet is asked: what it sent is found, and not paid again", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); let { h, ws } = await bundle(C, { n: 3, eth: 0n });
  let yes = null; wallet.says = (_, send) => new Promise(() => { yes = send; });
  await type(h, "Amount per wallet", "0.1"); await press(h, "Fund", 500); await until(() => yes, "asked"); leave(h); wallet.says = null;
  h = await unlocked(await bundler()); yes(); await pause(1_500); C.land();
  await fund(h, "0.1");
  assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n), "paid twice"); assert.match(results(h)[0], /Landed · fund/);
});

test("Fund: reloaded while it lands, the page says what became of it", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); let { h, ws } = await bundle(C, { n: 3, eth: 0n });
  let quiet = true; C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: method === "eth_getBlockReceipts" ? [] : null } : undefined);
  await type(h, "Amount per wallet", "0.1"); await press(h, "Fund", 3_000); leave(h);
  h = await unlocked(await bundler());
  await until(() => results(h).some((r) => /Sent/.test(r)), "its rows", 20_000); quiet = false;
  await until(() => results(h).every((r) => /Landed · funded/.test(r)) && results(h).length === 3, () => results(h).join(" / "), 30_000);
  assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n));
});

test("Fund: refused, or turned back, nothing is remembered: the next press pays", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 3, eth: 0n });
  let n = 0; wallet.says = () => { if (n++ === 0) throw refused(); };
  await fund(h, "0.1"); assert.match(results(h)[0], /Failed/); assert.equal([...store.keys()].filter((k) => /^ink:fund/.test(k)).length, 0);
  await fund(h, "0.1"); assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n)); assert.match(results(h)[0], /Landed · funded/);
});

/** "Fund" is pressed, the page is reloaded while the wallet shows the payment, and "Fund" is pressed again: `answer` to the second one. */
async function fundedTwice(answer) {
  const C = await makeInk(); C.setEth(ME, 10n * E); let { h, ws } = await bundle(C, { n: 3, eth: 0n }), older = null; const pays = () => wallet.asked.filter((q) => q.value > 0n).length;
  wallet.says = (q, send) => { if (!(q.value > 0n)) return; if (!older) { older = send; return new Promise(() => {}); } return answer?.(older); };
  await type(h, "Amount per wallet", "0.1"); await press(h, "Fund", 500); await until(() => older, "the wallet shows the payment"); leave(h); h = await unlocked(await bundler());
  await fund(h, "0.1"); assert.equal(pays(), 1, "the wallet is not asked for a second one"); assert.ok(results(h).length === 3 && results(h).every((r) => /Failed · Your wallet may still show the payment from before\. Reject it there first, then press Fund again\./.test(r)), results(h).join(" / "));
  return { C, h, ws, older, pays };
}
test("Fund: an earlier payment stands open in the wallet, and he confirms that one: the rows say it landed, by themselves", async () => {
  const { C, h, ws, older } = await fundedTwice(); older();
  await until(() => results(h).every((r) => /Landed · funded/.test(r)), () => results(h).join(" / "), 60_000); assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n));
});
for (const [what, ms, no] of [["rejects the second", 0, true], ["rejects the second, minutes later", 150_000, true], ["confirms the second", 0, false]]) test(`Fund: an earlier payment stands open in the wallet, he presses again, confirms the first and ${what}: no row says that a funded wallet is not`, async () => {
  const { C, h, ws, pays } = await fundedTwice(async (older) => { if (ms) await skip(ms); older(); await pause(3_000); if (no) throw refused(); });
  await press(h, "Fund", 200); await free(h, 400_000); assert.equal(pays(), 2); await until(() => results(h).every((r) => /Landed · funded/.test(r)), () => results(h).join(" / "), 60_000);
  assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => (no ? E / 10n : E / 5n))); assert.equal([...store.keys()].filter((k) => /^ink:fund/.test(k)).length, 0);
});
test("Fund: an earlier payment stands open in the wallet, and he rejects it as he was told: the next press pays", async () => {
  const { C, h, ws } = await fundedTwice(); await press(h, "Fund", 200); await free(h);
  assert.ok(results(h).every((r) => /Landed · funded/.test(r)), results(h).join(" / ")); assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n));
});
test("Fund: the page finds the earlier payment just as he presses again: that press does not pay the same wallets once more, one after it does", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 3, eth: 0n });
  let yes = null; wallet.says = (_, send) => { if (!yes) { yes = send; throw new Error("The connection to the wallet was closed."); } };
  await fund(h, "0.1"); assert.ok(results(h).length === 3 && results(h).every((r) => /Failed/.test(r)), results(h).join(" / ")); yes();
  await until(() => results(h).every((r) => /Landed · funded/.test(r)), () => results(h).join(" / "), 60_000); await press(h, "Fund", 200); await free(h);
  assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n), "paid twice"); assert.ok(results(h).every((r) => /Landed · funded already, nothing was sent now/.test(r)), results(h).join(" / "));
  await skip(6_000); await press(h, "Fund", 200); await free(h); assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 5n), "he has read it, and means one more");
});
test("Fund: an earlier payment to some of the wallets turns up: the press goes on with the others, and every one has its row", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 5, eth: 0n }), pick = (i) => all(h).filter((e) => e.type === "input" && e.props.type === "checkbox")[i].props.onChange();
  let yes = null; wallet.says = (_, send) => { if (!yes) { yes = send; throw new Error("The connection to the wallet was closed."); } };
  pick(0); await pause(20); pick(1); await pause(20); await fund(h, "0.1"); assert.equal(results(h).length, 2); yes(); await pause(1_300); C.land();
  await press(h, "None", 50); await fund(h, "0.1");
  assert.deepEqual(results(h).map((r) => (/Landed · funded already, nothing was sent now/.test(r) ? "before" : /Landed · funded/.test(r) ? "now" : r)), ["before", "before", "now", "now", "now"]); assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => E / 10n)); assert.match(toasts.at(-1), /^5 landed$/);
});
test("Fund: from a smart account: its transaction stands although what it was to do did not, and the balances tell which", async () => {
  for (const paid of [true, false]) {
    const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 3, eth: 0n }), hash = `0x${"ab".repeat(32)}`; let at = null;
    C.fault = (m, _, P) => (/Receipt$/.test(m) && P[0] === hash && at ? { result: { transactionHash: hash, blockHash: `0x${"1".repeat(64)}`, blockNumber: at, transactionIndex: "0x0", from: who(77), to: who(78), status: "0x1", type: "0x2", logs: [], logsBloom: `0x${"0".repeat(512)}`, contractAddress: null, gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x1" } } : undefined);
    wallet.says = (q, send) => { if (paid) send(); C.land(); at = `0x${Number(C.block().number).toString(16)}`; return hash; };
    await fund(h, "0.1"); await until(() => results(h).every((r) => (paid ? /Landed · funded/ : /Failed · The payment was turned back\./).test(r)), () => results(h).join(" / "), 60_000);
    assert.deepEqual(ws.map((w) => C.eth(w)), ws.map(() => (paid ? E / 10n : 0n))); leave(h);
  }
});

for (const [name, to, says] of [
  ["an address with one wrong letter", "0x71C7656EC7ab88b098defB751B7401B5f6d8976e", /typo/],
  ["the token's own address", TOKEN, /cannot be paid: it is a contract/],
]) test(`Sweep: to ${name}: refused in words, and nothing leaves the wallets`, async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 3, tokens: 1_000n * E });
  await type(h, "Sweep destination", to); await press(h, "Sweep", 200); await free(h);
  assert.match(toasts.at(-1), says); assert.equal(C.sent.length, 0); assert.deepEqual(ws.map((w) => C.tok(w)), ws.map(() => 1_000n * E));
  await type(h, "Sweep destination", ME); await press(h, "Sweep", 200); await free(h);
  assert.match(toasts.at(-1), /3 landed/); assert.equal(C.tok(ME), 3_000n * E);
});

test("Sweep: the desk is busy from the press on, so that a second press starts no second sweep", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 3, tokens: 1_000n * E }), sweep = () => button(h, "Sweep");
  await type(h, "Sweep destination", ME); sweep().props.onClick(); await pause(1); assert.ok(sweep().props.disabled, "the address is still being looked at"); await free(h);
  assert.equal(toasts.filter((x) => /landed|failed/.test(x)).length, 1); assert.equal(C.tok(ME), 3_000n * E); assert.deepEqual(ws.map((w) => C.tok(w)), [0n, 0n, 0n]);
});

test("Sweep of wallets that were put away: a mistyped address is refused there too", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 3, tokens: 1_000n * E });
  all(h).filter((e) => e.type === "input" && e.props.type === "checkbox")[0].props.onChange(); await pause(20); await press(h, PUT_AWAY); await free(h);
  await press(h, "data-desk-archived"); await until(() => button(h, /^Sweep 1 with funds$/), () => text(h).slice(-900), 20_000);
  await type(h, "Sweep destination", "0x71C7656EC7ab88b098defB751B7401B5f6d8976e"); await press(h, /^Sweep 1 with funds$/, 200); await free(h);
  assert.match(toasts.at(-1), /typo/); assert.equal(C.sent.length, 0); assert.equal(C.tok(ws[0]), 1_000n * E);
});

test("Sweep: what the wallets have earned as holders of a token that shares its tax is shown, and goes with the rest", async () => {
  const C = await makeInk(), M = 10n ** 24n; C.setEth(ME, 10n * E); const f = await launchForm(C, { tax: "2", holders: "50" });
  await press(f, LAUNCH); await until(() => live(f) && C.vault(C.launches()[0].vault).taxTokenToHolders, () => `${wallet.asked.map((q) => q.name)} ${text(f).slice(-700)}`); leave(f);
  const { token, vault } = C.launches()[0], h = await unlocked(await bundler({ token }), 4), ws = listOf(h), n = wallet.asked.length;
  // (nobody has shared it out yet, and the last wallet was emptied before)
  C.keep(vault, 80n * M, token); C.setTok(vault, E, WETH); C.vault(vault).shares = Object.fromEntries(ws.map((w) => [low(w), M])); for (const w of ws.slice(0, 3)) { C.setEth(w, E / 10n); C.setTok(w, M, token); }
  C.setEth(ME, 0n); await press(h, "Refresh"); await until(() => at(h, "data-desk-rewards"), () => text(h).slice(-700), 20_000);
  assert.equal(say(h, "data-desk-rewards"), "Rewards waiting for these wallets: 0.5 ETH + 40M $PROOF. Sweep collects them.");
  await press(h, "Sweep", 200); await free(h); assert.equal(wallet.asked.length, n, "the wallet is not asked");
  assert.deepEqual(results(h).map((r) => /Landed/.test(r)), [true, true, true, false]); assert.match(results(h)[3], /its rewards stay in the token's contract: This wallet has 0/);
  assert.equal(C.tok(ME, token), 73n * M, "3M they held, 30M they had earned, and his own 40M as the creator"); assert.ok(C.eth(ME) > (E * 67n) / 100n && C.eth(ME) < (E * 675n) / 1_000n, String(C.eth(ME)));
  await until(() => /: 0\.125 ETH \+ 10M/.test(say(h, "data-desk-rewards")), () => say(h, "data-desk-rewards"), 20_000);
  // put away, that one has nothing but its rewards: it is still among those with something to sweep
  all(h).filter((e) => e.type === "input" && e.props.type === "checkbox")[3].props.onChange(); await pause(20); await press(h, PUT_AWAY); await free(h); C.setEth(ws[3], 5n * 10n ** 12n);
  await press(h, "data-desk-archived"); await until(() => /rewards 0\.125 ETH \+ 10M/.test(say(h, "data-desk-archive")), () => text(h).slice(-900), 20_000);
  await press(h, /^Sweep 1 with funds$/, 200); await free(h); await until(() => C.tok(ME, token) === 83n * M, () => results(h).join(" / "), 20_000);
});

test("Sweep: rewards that cannot be paid out, and a coin that the address does not take, are named; everything else goes", async () => {
  const C = await makeInk(), COIN = who(500); C.setEth(ME, 10n * E); const f = await launchForm(C, { tax: "2", holders: "50" }); await press(f, LAUNCH); await until(() => live(f) && C.vault(C.launches()[0].vault).taxTokenToHolders, () => text(f).slice(-700)); leave(f);
  const { token, vault } = C.launches()[0], h = await unlocked(await bundler({ token }), 3), ws = listOf(h), [a, b, c] = ws.map(low); for (const w of ws) { C.setEth(w, E / 2n); C.setTok(w, 1_000n * E, token); }
  C.token(COIN, { symbol: "USDX", blocks: [a, low(ME)] }); C.setTok(vault, E / 25n, WETH); C.setTok(vault, 40n * E, COIN); C.setTok(ME, 0n, token);
  Object.assign(C.vault(vault), { creator: who(900), marketing: who(901), rewardToken: COIN, rewardAsset: COIN, reservedQuote: E / 25n, reservedReward: 40n * E, q: { [a]: E / 50n, [b]: E / 50n }, r: { [a]: 20n * E, [b]: 20n * E } });
  await press(h, "Refresh"); await pause(300); await free(h); const had = C.eth(ME);
  await press(h, "Sweep", 200); await free(h); const [one, two, three] = results(h);
  assert.match(one, /Failed · Moved, but a part of its rewards stays in the token's contract: it could not be paid out/); assert.match(two, /Failed · The rest was moved, its USDX not: /); assert.match(three, /Landed/);
  assert.equal(C.tok(ME, token), 3_000n * E); assert.ok(C.eth(ME) - had > (E * 153n) / 100n, "their ETH, with what they had earned in it"); assert.deepEqual([a, b, c, vault].map((w) => C.tok(w, COIN)), [0n, 20n * E, 0n, 20n * E]);
});

test("Sweep: the address can be emptied and another one typed", async () => {
  const C = await makeInk(), { h } = await bundle(C, { n: 2, tokens: E }), to = () => at(h, "Sweep destination").props.value;
  assert.equal(low(to()), low(ME)); await type(h, "Sweep destination", ""); await pause(50); assert.equal(to(), ""); await type(h, "Sweep destination", who(9)); assert.equal(to(), who(9));
  await press(h, "Sweep", 200); await pause(900); await press(h, "Sweep there", 200); await free(h); assert.equal(C.tok(who(9)), 2n * E);
});

// ── A bundle's trades on a pool: one transaction per wallet, one price for all of them ─────────────────────────────────
const FEES = "0xa6274c9b22c127143b201294eddc51c344444444", ROUTER = "0x112908daC86e20e7241B0927479Ea3Bf935d1fa0", BILLION = 10n ** 27n;
/** (the first buy of a token with several wallets is asked about and pressed once more: lib/inkpad/groupBuy.ts) */
async function goBuy(h) { await press(h, "Buy", 200); await free(h); await anyway(h, /^Buy anyway/); }
/** (a trade that is asked about first: the second press, and not the second half of a double tap) */
async function anyway(h, says) { if (!button(h, says)) return; await pause(900); await press(h, says, 200); await free(h); }
async function buy(h, eth) { if (!at(h, "Buy per wallet")) await press(h, "Same amount", 50); await type(h, "Buy per wallet", eth); await goBuy(h); }
async function sell(h, pct = 100) { await type(h, "Sell portion", String(pct)); await press(h, "Sell", 200); await free(h); await anyway(h, /^Sell (anyway|from all)/); }
const each = (C, ws, name) => ws.map((w) => C.log.filter((l) => l.from === low(w) && (!name || l.name === name)).length);

test("Bundler: twenty wallets on a pool that has just opened: all of them buy and all of them sell, each with one transaction, and the 1% is what it was", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 20 });
  await buy(h, "0.05");
  assert.match(toasts.at(-1), /^20 landed$/); assert.deepEqual(each(C, ws), ws.map(() => 1), "one transaction for each");
  assert.ok(ws.every((w) => C.tok(w) > 0n)); assert.equal(C.eth(FEES), E / 100n, "1% of 20 times 0.05 ETH, to the wei, in ETH"); assert.ok(ws.every((w) => C.weth(w) === 0n));
  const had = ws.map((w) => C.eth(w)), before = C.eth(FEES); C.log.length = 0;
  await sell(h);
  assert.match(toasts.at(-1), /^20 landed$/); assert.ok(ws.every((w) => C.tok(w) === 0n)); assert.deepEqual(each(C, ws, "execute"), ws.map(() => 1));
  const got = ws.reduce((s, w, i) => s + C.eth(w) - had[i], 0n), fee = C.eth(FEES) - before;
  assert.ok(fee > 0n && Number(fee) / Number(got + fee) > 0.0099 && Number(fee) / Number(got + fee) < 0.0101, `1% of the sales: ${fee} of ${got + fee}`);
});

test("Bundler: a pasted token opens after two rounds of questions, not five one after the other; what is no token is still told apart", async () => {
  const C = await makeInk(); leave(await bundler()); // (the page's code is here)
  C.delay = 1_000; const from = Date.now(), h = // (a node that takes a second for each answer)
    await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => button(h, "Unlock bundle wallets"), "the token is loaded", 20_000);
  assert.ok(Date.now() - from < 3_500, `${Date.now() - from} ms`);
  // judged as before: a word for an address with nothing at it, for a contract that is no token, for a token from elsewhere, and for no answer
  C.delay = 0; const DAI = who(77); C.token(DAI, { symbol: "DAI" });
  for (const [token, says, fault] of [[who(5), /Nothing is deployed at that address/], [MC3, /isn't a token or a pool/], [DAI, /\$DAI was not launched here/], [who(6), /could not be read just now/, () => "busy"]]) {
    C.fault = fault ?? null; toasts.length = 0;
    const other = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: token, only: true });
    await until(() => toasts.length, `a word about ${token}`, 60_000); assert.match(toasts[0], says); leave(other);
  }
});

test("Bundler: the desk and its chart read the price and the trades once, not each for itself", async () => {
  const C = await makeInk(); wallet.polls = true; C.api["/market"] = { market: { priceBase: 1e-6, priceUsd: 0.0025, quoteUsd: 2500, quoteSymbol: "WETH" } }; C.api["/trades"] = { trades: [{ time: 1_766_000_000, side: "buy", venue: "pool", trader: who(1), baseAmount: 0.4, tokenAmount: 400_000, priceBase: 1e-6, txHash: `0x${"ab".repeat(32)}` }] };
  const got = [], through = globalThis.fetch; globalThis.fetch = (u, o) => { if (String(u).startsWith("/")) got.push([String(u), Date.now()]); return through(u, o); };
  const h = await unlocked(await bundler(), 2);
  C.api["/holders"] = { n: 1, count: 1, born: 1, creator: who(1), rows: [[who(1), 400_000]] };
  const chart = await draw("components/inkpad/InkDeskData.tsx?real", "InkDeskData", { token: TOKEN, symbol: "launcher", wallets: [who(1)], look: null, onLook() {} });
  await until(() => /W1/.test(text(chart)), () => `the list beside it has the trade: ${text(chart).slice(0, 300)}`, 10_000);
  await pause(500); got.length = 0; await seconds(30);
  const n = (part) => got.filter(([u]) => u.includes(`/${part}`)).length;
  assert.ok(n("trades") >= 4 && n("trades") <= 6 && n("market") <= 6, `in half a minute: ${n("trades")} times the trades, ${n("market")} times the price`);
  leave(chart); got.length = 0; await seconds(31); assert.ok(n("trades") >= 1 && n("trades") <= 3, `the desk alone goes on at its own pace: ${n("trades")}`);
  leave(h); got.length = 0; await seconds(16); assert.equal(got.length, 0, "nobody listens, nobody asks");
});

test("Bundler: the site's list has a one-transaction trade under the wallet that made it, and what it calls spent and received is what the wallet spent and received", async () => {
  // (the events the live contracts gave for exactly these two orders)
  const x = JSON.parse(readFileSync(new URL("./inkpad-second-launch.json", import.meta.url), "utf8")), fee = { bps: 100n, to: x.feeTo };
  const [{ bundleCall }, { wayThrough }, { digest }, { inkRow, inkAddsUp }] = await Promise.all(["lib/inkpad/bundleOrder.ts", "lib/inkpad/swap/ways.ts", "lib/inkpad/padBook.ts", "lib/inkpad/bundleBook.ts"].map(app));
  const way = wayThrough(x.token, { v: 4, key: x.key }), hash = { buy: `0x${"1".repeat(64)}`, sell: `0x${"2".repeat(64)}` };
  for (const side of ["buy", "sell"]) assert.equal(keccak256(bundleCall(way, side, { who: x.who, amount: BigInt(x[side].amount) }, 1n, fee, BigInt(x.deadline)).data), x[side].call, "it is still that order");
  const logs = ["buy", "sell"].flatMap((side, b) => x[side].logs.map(([address, topics, data], i) => ({ address, topics, data, blockNumber: `0x${(100 + b).toString(16)}`, blockTimestamp: "0x6949c000", transactionHash: hash[side], logIndex: `0x${i.toString(16)}` })));
  const places = { pads: new Set([low(WORLD.PAD)]), venues: new Set([low(VENUE)]), pm: "0x360e68faccca8ca495c1b759fd9eee466db9fb32", hooks: new Set([low(WORLD.HOOK)]), baseDecimals: 18, ours: new Set([low(WORLD.PAD), low(VENUE), low(WORLD.HOOK)]) };
  const { book, unnamed } = digest(logs, new Map([[x.id, { token: low(x.token), isT0: BigInt(x.token) < BigInt(WETH), decimals: 18 }]]), places), rows = book.tokens.get(low(x.token)).trades;
  assert.equal(unnamed.length, 0); assert.deepEqual(rows.map((r) => [r.side, r.trader]), [["buy", low(x.who)], ["sell", low(x.who)]]);
  const is = (a, b, what) => assert.ok(Math.abs(a - Number(b) / 1e18) <= a * 1e-9, `${what}: the page says ${a}, the wallet ${Number(b) / 1e18}`), [bought, sold] = rows.map(inkRow);
  is(bought.quote, x.buy.spent, "spent"); is(bought.tokens, x.buy.tokens, "bought"); is(sold.quote, x.sell.got, "received"); is(sold.tokens, x.sell.tokens, "sold");
  assert.ok(inkAddsUp(bought.tokens, sold.tokens, Number(BigInt(x.buy.tokens) - BigInt(x.sell.tokens)) / 1e18));
  assert.equal(BigInt(x.buy.fee), BigInt(x.buy.amount) / 100n); assert.equal(BigInt(x.sell.fee), (BigInt(x.sell.got) + BigInt(x.sell.fee)) / 100n);
});

test("Bundler: how the answer to a wave is read: a sale that the pool takes only a part of is none, and no price comes from crumbs", async () => {
  const x = JSON.parse(readFileSync(new URL("./inkpad-second-launch.json", import.meta.url), "utf8")), [{ waveAsk, waveFloor }, { wayThrough }] = await Promise.all(["lib/inkpad/bundleOrder.ts", "lib/inkpad/swap/ways.ts"].map(app));
  const legs = [1_000n * E, 900n * E, 990_000_000n].map((amount, i) => ({ who: who(i + 1), amount })), ask = waveAsk(wayThrough(x.token, { v: 4, key: x.key }), "sell", legs, { bps: 100n, to: x.feeTo });
  const word = (n) => `0x${n.toString(16).padStart(64, "0")}`, many = (list) => ({ status: "0x1", returnData: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: list.map((returnData) => ({ success: true, returnData })) }) });
  const done = { status: "0x1", returnData: "0x", gasUsed: "0x5208" };
  const played = (after) => ask.read([{ timestamp: "0x1", calls: [many(legs.flatMap((l) => [word(E), word(0n), word(l.amount), word(0n)]))] }, { calls: [...Array(ask.params[0].blockStateCalls[1].calls.length - 1).fill(done), many(after.flat().map(word))] }]);
  const said = played([[3n * E, 0n], [2n * E, 500n * E], [E + 1n, 0n]]); // (what each has then: ETH, tokens)
  assert.deepEqual(said.legs.map((l) => l.no?.why ?? "through"), ["through", "empty", "through"]); assert.equal(said.legs[1].no.message, "The pool does not hold enough for this amount."); assert.deepEqual(said.last, { out: 2n * E, amount: 1_000n * E });
  assert.equal(waveFloor(1_000n * E, said.last, 500, 2n * E), (19n * E) / 10n); assert.equal(waveFloor(legs[2].amount, said.last, 500, 1n), 1n, "crumbs are not held to a price that they round away");
  assert.deepEqual(played([[E, 1_000n * E], [E, 900n * E], [E + 1n, 0n]]).last, { out: 1n, amount: 990_000_000n }, "where there is nothing else, they are what there is");
});

test("Bundler: more wallets than go at once, with amounts of their own: the next ones are priced after the first have landed, and all of them trade", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 40 }); let most = 0, now = 0;
  const go = C.refuse; C.refuse = (tx) => { now++; most = Math.max(most, now); setTimeout(() => { now--; }, 400); return go?.(tx); };
  await press(h, "Random range", 50); await type(h, "Random buy minimum", "0.01"); await type(h, "Random buy maximum", "0.05"); await goBuy(h);
  assert.match(toasts.at(-1), /^40 landed$/); assert.deepEqual(each(C, ws, "execute"), ws.map(() => 1)); assert.ok(most <= 36, `${most} at once`);
  await sell(h, 50); await sell(h, 100);
  assert.match(toasts.at(-1), /^40 landed$/); assert.ok(ws.every((w) => C.tok(w) === 0n));
  assert.deepEqual(each(C, ws), ws.map(() => 4), "a buy, the first sale with its one allowance, and the second sale alone"); assert.ok(ws.every((w) => C.weth(w) === 0n));
});

/** Somebody else moves the price while one wallet's trade is under way; `back`: and it is what it was a moment after the trade. */
const jump = (C, w, { times = 1, back = false, by = 2n } = {}) => {
  let left = times, was = null;
  C.refuse = (tx) => { if (low(tx.from) === low(w) && left-- > 0) { was = C.state().own.get("pool"); C.setPool(was[0] * by, was[1] / by); } };
  C.fault = (method) => { if (back && was && method === "eth_simulateV1") { C.setPool(...was); was = null; } };
};
test("Bundler: somebody else moves the price while a wallet's trade is under way: it is tried again, but for no less than the price at the press allowed", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 5 });
  jump(C, ws[2], { back: true }); await buy(h, "0.01"); // (four times the price, and back)
  assert.match(toasts.at(-1), /^5 landed$/); assert.ok(ws.every((w) => C.tok(w) > 0n)); assert.ok(each(C, ws).every((n) => n <= 2) && C.log.filter((l) => l.ok && l.name === "execute").length === 5, JSON.stringify(each(C, ws)));
  // it stays there: whoever has not bought by then is told, and pays nothing but the network fee
  const [had, held] = [ws.map((w) => C.eth(w)), ws.map((w) => C.tok(w))]; C.log.length = 0; jump(C, ws[4]); await buy(h, "0.01");
  const out = results(h).filter((r) => /Failed/.test(r)); assert.ok(out.length >= 1, results(h).join(" / "));
  assert.ok(out.every((r) => /The price moved more than 5% since you pressed\. Nothing was bought, only the network fee was spent\. Press again at the new price\./.test(r)), out.join(" / "));
  assert.equal(ws.filter((w, i) => C.tok(w) === held[i]).length, out.length); assert.ok(ws.every((w, i) => C.tok(w) > held[i] || had[i] - C.eth(w) < E / 10_000n)); assert.ok(each(C, ws).every((n) => n <= 2));
  // pressed again, they buy at the new price
  C.refuse = null; await press(h, `Pick the ${out.length === 1 ? "one" : out.length} that failed`, 50); await press(h, "Buy", 200); await free(h);
  assert.match(toasts.at(-1), new RegExp(`^${out.length} landed$`)); assert.ok(ws.every((w, i) => C.tok(w) > held[i]));
});
test("Bundler: some of the wallets failed: one press picks them, and the next one is for them alone", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 5 }); C.refuse = (tx) => ([ws[1], ws[3]].map(low).includes(low(tx.from)) ? "the node is busy" : undefined);
  await buy(h, "0.01"); assert.match(toasts.at(-1), /^3 landed · 2 failed$/); C.refuse = null; const n = C.log.length;
  await press(h, "Pick the 2 that failed", 50); assert.match(text(h), /2 of 5 picked/); await press(h, "Buy", 200); await free(h);
  assert.match(toasts.at(-1), /^2 landed$/); assert.equal(C.log.length - n, 2); assert.ok(ws.every((w) => C.tok(w) > 0n)); assert.equal(button(h, /^Pick the/), undefined, "nothing failed, nothing to pick");
});
test("Bundler: a price that runs away each time a wallet tries: it stops after the third try and says so", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 1 });
  jump(C, ws[0], { times: 9, back: true }); await buy(h, "0.01");
  assert.match(results(h)[0], /The price moved more than 5% each time it was tried\. Nothing was bought, only the network fee was spent\./); assert.deepEqual(each(C, ws), [3]);
});
test("Bundler: a sale is never made at a price far under the one at the press, whatever dust another wallet holds", async () => {
  for (const dust of [0n, 990_000_000n]) {
    const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 3 }); C.setTok(ws[0], BILLION / 1_000n); C.setTok(ws[1], BILLION / 1_000n); C.setTok(ws[2], dust);
    await press(h, "Refresh"); await pause(300); await free(h); const had = C.eth(ws[0]), first = C.log.length; let fell = false;
    C.refuse = () => { if (!fell) { fell = true; const [e, t] = C.state().own.get("pool"); C.setPool((e * 775n) / 1_000n, (t * 1_000n) / 775n); } }; // (40% under it)
    await sell(h, 100); assert.ok(C.eth(ws[0]) <= had, "nothing was sold for so little"); assert.equal(C.tok(ws[0]), BILLION / 1_000n);
    assert.match(results(h).join(" / "), /The price moved more than 5% since you pressed\. Nothing was sold, only the network fee was spent\. Press again at the new price\./);
    assert.ok(C.log.slice(first).filter((l) => l.name === "execute" && l.ok).length <= (dust ? 1 : 0)); C.refuse = null; leave(h);
  }
});

test("Bundler: no node answers: nothing is sent, the page says so, and the next press trades", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 3 });
  C.fault = (method) => (method === "eth_simulateV1" ? "away" : undefined); await buy(h, "0.01");
  assert.equal(C.log.length, 0); assert.ok(results(h).every((r) => /Ink did not answer\. Nothing was sent from this wallet\./.test(r)), results(h).join(" / "));
  C.fault = null; await buy(h, "0.01"); assert.match(toasts.at(-1), /^3 landed$/);
  // (the first node says nothing at all: the next one is asked, and nobody waits for the first)
  C.fault = (method, host) => (method === "eth_simulateV1" && host === GEL ? "busy" : undefined); const from = Date.now(); await buy(h, "0.01");
  assert.match(toasts.at(-1), /^3 landed$/); assert.ok(Date.now() - from < 8_000);
});

test("Bundler: a wallet that holds less than the list says sells what it holds; one whose ETH a cut-short trade set aside buys with it", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 3, tokens: 1_000_000n * E });
  C.setTok(ws[0], 400_000n * E); C.setTok(ws[1], 0n); await sell(h);
  const row = (i) => results(h).find((r) => r.toLowerCase().includes(low(ws[i]).slice(2, 6)));
  assert.match(row(0), /Landed.*sold all it held/s); assert.match(row(1), /This wallet holds none of this token now/); assert.match(row(2), /Landed/); assert.ok(ws.every((w) => C.tok(w) === 0n));
  C.setEth(ws[0], E / 100n); C.setTok(ws[0], E / 2n, WETH); await press(h, "Refresh"); await pause(300); await free(h); C.log.length = 0;
  await buy(h, "0.1"); assert.match(row(0), /Landed/); assert.deepEqual(C.log.filter((l) => l.from === low(ws[0])).map((l) => l.name), ["withdraw", "execute"]); assert.equal(C.weth(ws[0]), 0n);
});

test("Bundler: a wallet that got its ETH a moment ago takes part and buys what was typed, though the page had not read it yet", async () => {
  const C = await makeInk(); C.setPool(2n * E, BILLION); const { h, ws } = await bundle(C, { n: 3 }), read = async () => { await press(h, "Refresh"); await pause(300); await free(h); };
  // Buy is pressed while the balances are on their way
  C.setEth(ws[1], 0n); await read(); C.setEth(ws[1], E / 2n);
  let slow = true; C.fault = (method, _, [q]) => (slow && method === "eth_call" && low(q?.data).includes(low(ws[1]).slice(2)) ? pause(4_000).then(() => undefined) : undefined);
  await press(h, "Refresh", 50); await buy(h, "0.01"); slow = false; C.fault = null;
  assert.deepEqual(each(C, ws, "execute"), [1, 1, 1], `${toasts.at(-1)} ${results(h).join(" / ")}`); assert.match(toasts.at(-1), /^3 landed$/);
  // nobody has asked for them since
  C.setEth(ws[2], 0n); await read(); C.setEth(ws[2], E / 2n); await buy(h, "0.01"); assert.deepEqual(each(C, ws, "execute"), [2, 2, 2], toasts.at(-1));
  // the last figure covers a part of what was typed
  C.setEth(ws[0], E / 500n); await read(); C.setEth(ws[0], E / 2n); await buy(h, "0.01"); assert.deepEqual(each(C, ws, "execute"), [3, 3, 3]); assert.ok(E / 2n - C.eth(ws[0]) >= E / 100n, `it spent ${E / 2n - C.eth(ws[0])}`);
  // and one that has nothing sits out, and is named
  C.setEth(ws[1], 0n); await read(); await buy(h, "0.01"); assert.deepEqual(each(C, ws, "execute"), [4, 3, 4]); assert.match(toasts.at(-1), /^2 landed · 1 sat out$/); assert.match(results(h).join(" / "), /not enough ETH to buy/);
});

test("Bundler: a token that still trades on its curve is bought and sold as before, once each, and a lost answer pays nothing twice", async () => {
  const C = await makeInk(), T = who(500), was = C.pad.getLaunch; C.token(T, { symbol: "bend" }); C.pad.getLaunch = ([t], x) => (low(t) === T ? { ...C.row, mode: 1 } : was([t], x));
  const h = await unlocked(await bundler({ token: T }), 5), ws = listOf(h), fees = C.eth(FEES); await fill(C, h, ws, { eth: E / 2n, tokens: 0n });
  const once = (to) => { let left = 1; C.lose = (tx) => low(tx.to) === low(to) && left-- > 0; };
  once(WORLD.PAD); await buy(h, "0.1"); await calm();
  assert.match(toasts.at(-1), /^5 landed$/); assert.deepEqual(ws.map((w) => C.tok(w, T) / E), ws.map(() => 99_000n)); assert.equal(C.eth(FEES) - fees, 5n * (E / 1_000n)); assert.ok(ws.every((w) => C.weth(w) === 0n));
  once(WETH); await sell(h); await calm();
  assert.ok(ws.every((w) => C.tok(w, T) === 0n && C.weth(w) === 0n)); assert.deepEqual(each(C, ws, "sell"), ws.map(() => 1)); assert.equal(C.eth(FEES) - fees, 5n * (E / 1_000n) + 5n * (E * 99n / 100_000n));
});

test("Bundler: \"100%\" pressed for a sale leaves the share of the next buy as it was", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 2, eth: E / 10n, tokens: 1_000n * E }), share = (l) => String(at(h, l).props.value);
  await type(h, "Portion", "10"); await press(h, "100%", 30); assert.deepEqual([share("Portion"), share("Sell portion")], ["10", "100"]); assert.match(say(h, "data-fee-preview"), /^Spends 0\.02 ETH across 2 wallets/);
  await press(h, "Sell", 200); await free(h); await anyway(h, /^Sell from all/); assert.ok(ws.every((w) => C.tok(w) === 0n)); await goBuy(h);
  assert.ok(ws.every((w) => C.eth(w) > (E * 85n) / 1_000n), ws.map((w) => C.eth(w)).join(" "));
});

test("Bundler: the file with the keys is saved at the second press, once the wallet has signed and the page has said what it is, and away from \"Refresh\"", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 2 }), n = files.length, sure = "Save the keys";
  assert.doesNotMatch(text(all(h).filter((e) => e.type === "div" && /Refresh/.test(text(e))).at(-1)), /Export keys/);
  await press(h, "Export keys", 50); await until(() => button(h, sure), "the wallet has signed", 20_000); assert.equal(files.length, n, "nothing is saved yet"); assert.match(text(h), /Whoever has this file has the wallets\./);
  await until(() => button(h, "Export keys"), "it is forgotten again", 90_000); await press(h, "Export keys", 50); await until(() => button(h, sure), "signed again", 20_000); await press(h, sure, 50);
  assert.equal(files.length, n + 1); for (const w of ws) assert.match(files.at(-1).text, new RegExp(w, "i")); assert.ok(button(h, "Export keys"));
});

test("Bundler: opened on another device, it finds the wallets behind a long stretch of empty ones too", async () => {
  const C = await makeInk(); let { h, ws } = await bundle(C, { n: 70, eth: 0n }); C.setEth(ws[69], E); C.setTok(ws[69], 500n * E);
  leave(h); store.clear(); h = await unlocked(await bundler(), 5); await until(() => at(h, "data-bundle-more"), () => text(h).slice(-600), 30_000);
  assert.match(say(h, "data-bundle-more"), /1 more of your wallets holds 1 ETH · 500 /); await press(h, "Add it"); await free(h); assert.ok(listOf(h).map(low).includes(low(ws[69])));
});

// ── The launch ──────────────────────────────────────────────────────────────────────────────────────────────────────
const LAUNCH = /^Launch on Ink$/;
const alerts = (h) => all(h).filter((e) => e.props?.role === "alert").map(text).join(" | ");
/** The launch form, filled in. `legs`: the wallets of its airdrop, each with its tokens. */
async function launchForm(C, { buy = "", legs = [], pair = "", tax = "", holders = "", symbol = "PROOF", how = "" } = {}) {
  C.api["/api/dev/price"] = { usd: 2500, live: true };
  const h = await draw(`components/inkpad/InkLaunchForm.tsx${how}`, "InkLaunchForm");
  await type(h, "data-ink-f", "Proof", "name"); await type(h, "data-ink-f", symbol, "symbol"); await type(h, "data-ink-f", "example.com", "link");
  all(h).find((e) => e.props?.type === "file").props.onChange({ target: { files: [{ type: "image/png", size: 9 }], value: "" } });
  await until(() => button(h, LAUNCH), () => `the form is complete: ${text(h).slice(-300)}`);
  if (pair || tax) await press(h, "data-ink-adv-toggle", 30);
  if (pair) { await pickPair(h, pair); await until(() => at(h, "data-ink-cap-note"), "the pair coin's cap"); }
  if (tax) await type(h, "data-ink-tax", tax);
  if (holders) { all(at(h, "data-ink-split")).find((e) => e.type === "input").props.onChange({ target: { value: holders } }); await pause(20); }
  if (buy) await type(h, "data-ink-pool-buy", buy);
  if (legs.length) { await type(h, "data-ink-drop-list", legs.map((l) => l.join(" ")).join("\n")); await pause(20); }
  return h;
}
/** (On the code from before it was the browser's own list.) */
const pickPair = async (h, a) => { if (!at(h, "data-ink-pair-open")) return type(h, "data-ink-pair", a); await press(h, "data-ink-pair-open", 20); at(h, "data-ink-pair-is", low(a)).props.onClick(); await pause(20); };
const live = (h) => !!at(h, "data-ink-launched");
/** The launch is over: shown, with its shares handed over or not, or refused with a reason. */
const over = (h) => until(() => (live(h) && (at(h, "data-ink-sent") || at(h, "data-ink-send-problem"))) || (!live(h) && alerts(h)), () => `the launch's end: ${text(h).slice(-500)}`, 90_000);
for (const [name, dark] of Object.entries(DARK)) test(`Launch: the wallet sends it and answers with an error, and ${name}: it is found, and goes on like any other`, async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "0.05", legs: [[who(1), "8000000"]] });
  const f = dark(); let sent = false; C.fault = (method) => f(method, sent); wallet.takes = 600; // (a person looks at it first)
  wallet.says = (q, send) => { if (q.name === "launchAt") { send(); sent = true; throw new Error(NAMELESS); } };
  await press(h, LAUNCH); await over(h);
  assert.ok(live(h), `not shown: ${alerts(h)}`); assert.equal(C.launches().length, 1, "launched once"); assert.equal(say(h, "data-ink-sent"), "Sent to 1 other wallet.", alerts(h));
  assert.ok(C.tok(who(1), C.launches()[0].token) > 0n); assert.equal([...store.keys()].filter((k) => /^ink:launch/.test(k)).length, 0, "nothing is left to look for");
});

test("Launch: a wallet that signs at once, a node that is slower than that, and an answer that is an error: it is not told as not sent", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "0.05", legs: [[who(1), "8000000"]] });
  let on = false; wallet.takes = 400; wallet.says = (q, send) => { if (q.name === "launchAt") { send(); throw new Error(NAMELESS); } };
  // (how many it had sent is asked when the wallet is, and answered once the launch is in a block)
  C.fault = (method) => { on ||= !!asked("launchAt").length; return on && method === "eth_getTransactionCount" && !C.launches().length ? until(() => (C.land(), C.launches().length)).then(() => undefined) : undefined; };
  await press(h, LAUNCH); await over(h); assert.ok(live(h), `not shown: ${alerts(h)}`); assert.equal(C.launches().length, 1); assert.equal(say(h, "data-ink-sent"), "Sent to 1 other wallet.", alerts(h));
});

test("Launch: the wallet's answer is an error: whether it was sent is said only where it is known", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "0.05" });
  let blind = false; C.fault = (method) => (blind && method === "eth_getTransactionCount" ? "away" : undefined);
  const go = async (e) => { let from = 0; wallet.says = (q) => { if (q.name === "launchAt") { from = Date.now(); throw e; } }; await press(h, LAUNCH); await until(() => alerts(h) && button(h, LAUNCH), () => text(h).slice(-300), 60_000); return Date.now() - from; };
  assert.ok((await go(refused())) < 3_000, "a refusal is told at once"); assert.match(alerts(h), /cancel/i);
  assert.ok((await go(new Error("insufficient funds"))) < 9_000); assert.doesNotMatch(alerts(h), MAYBE, "its count of transactions is what it was: not sent, and the wallet's own words");
  blind = true; await go(new Error(NAMELESS)); assert.match(alerts(h), MAYBE);
  blind = false; const count = C.fault; C.fault = (method, ...r) => (method === "eth_getCode" ? { result: "0x6001" } : count(method, ...r)); await go(new Error(NAMELESS)); assert.match(alerts(h), MAYBE, "a smart account's transactions are not counted at its own address");
  C.fault = null; wallet.says = null; await press(h, LAUNCH); await until(() => live(h), () => text(h).slice(-300)); assert.equal(C.launches().length, 1);
});

/** How many the wallet has sent is answered only once `there()`: too late to tell what is new (a phone's page sleeps while the wallet is in front). */
const countsLate = (C, there) => { C.fault = (m, host, P) => (m === "eth_getTransactionCount" && !/^0x/.test(P[1]) && C.log.some((x) => x.name === "approve") && !there() ? until(() => (C.land(), there()), "it has landed", 60_000).then(() => undefined) : undefined); };
for (const late of [false, true]) for (const again of [false, true]) test(`Launch: sped up in the wallet${late ? ", which answered before the page knew how many it had sent" : ""}, it lands under another name${again ? ", and the page was reloaded meanwhile" : ""}: shown as live, its shares handed over, and made once`, async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); let h = await launchForm(C, { buy: "0.05", legs: [[who(1), "8000000"]] });
  if (late && !again) countsLate(C, () => C.launches().length > 0);
  const first = `0x${"ab".repeat(32)}`; wallet.says = (q, send) => { if (q.name === "launchAt") { send(); return again ? new Promise(() => {}) : first; } };
  await press(h, LAUNCH);
  if (again) { // (a page that is gone runs nothing any more: it had written down the name it was told, and its number)
    await until(() => asked("launchAt").length, "asked"); await pause(300); leave(h);
    const key = [...store.keys()].find((k) => /^ink:launch/.test(k)), kept = JSON.parse(store.get(key)), one = kept.all?.[0] ?? kept; one.hash = first; one.count = late ? 3 : 2; store.set(key, JSON.stringify(kept));
    h = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm");
  }
  await over(h); assert.ok(live(h), alerts(h)); assert.equal(C.launches().length, 1);
  if (again) { await press(h, "data-ink-send-retry"); await until(() => at(h, "data-ink-sent"), () => text(h).slice(-400), 60_000); } // (a page that was left asks the wallet for nothing by itself)
  assert.equal(say(h, "data-ink-sent"), "Sent to 1 other wallet."); assert.ok(C.tok(who(1), C.launches()[0].token) > 0n);
});

test("Launch: two at once, in two tabs: the end of one is not the end of what is remembered of the other", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const a = await launchForm(C, { buy: "0.05", legs: [[who(1), "8000000"]], symbol: "AAA" }), b = await launchForm(C, { symbol: "BBB" });
  let yes = null; wallet.says = (q, send) => (q.name === "launchAt" && !yes ? new Promise(() => { yes = send; }) : undefined);
  void press(a, LAUNCH); await until(() => yes, "the first tab's launch is in the wallet", 30_000);
  await press(b, LAUNCH); await until(() => live(b), () => text(b).slice(-300)); leave(a); yes(); await until(() => (C.land(), C.launches().length === 2), "the first one lands as well");
  leave(b); const n = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"); await until(() => live(n), () => `opened again: ${text(n).slice(-300)}`, 30_000);
  assert.match(text(at(n, "data-ink-launched")), /\$AAA is live/); assert.match(say(n, "data-ink-send-retry"), /Send to the 1 wallet now/);
});

test("Launch: a second tab has the same token filled in that was just launched in the first one: it asks before it makes another one; a new ticker and another wallet are not asked", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { inkLaunchedAs, inkLaunchShown } = await app("lib/inkpad/underway.ts"), b = await launchForm(C, { buy: "0.05" }), first = who(500);
  const note = (h) => say(h, "data-ink-twin"), link = (h) => all(at(h, "data-ink-twin")).find((e) => e.props?.href).props.href.toLowerCase(), asks = "You already launched $PROOF from this wallet. This would make a second token with the same ticker. See the first one";
  assert.equal(note(b), ""); inkLaunchShown(ME, "PROOF", first); // (what the first tab leaves once it has shown its launch)
  await press(b, LAUNCH); assert.equal(note(b), asks); assert.ok(link(b).endsWith(first)); button(b, /^Launch it anyway$/).props.onClick({}); await pause(200); assert.equal(wallet.asked.length, 0, "the second half of a double tap agrees to nothing");
  await type(b, "data-ink-f", "PROOFS", "symbol"); assert.equal(note(b), ""); assert.ok(button(b, LAUNCH), "another ticker is another token"); await type(b, "data-ink-f", "PROOF", "symbol"); assert.equal(note(b), asks);
  setAccount(who(70)); await pause(50); assert.equal(note(b), "", "another wallet has launched nothing"); setAccount(ME); await pause(1_000);
  await press(b, /^Launch it anyway$/); await until(() => live(b), () => text(b).slice(-300)); assert.equal(C.launches().length, 1); assert.equal(note(b), ""); const second = C.launches()[0].token.toLowerCase(); leave(b);
  const h = await launchForm(C, { buy: "0.05" }), n = wallet.asked.length; await press(h, LAUNCH); assert.equal(note(h), asks); assert.ok(link(h).endsWith(second), "the newest one is named"); assert.equal(wallet.asked.length, n);
  assert.equal(inkLaunchedAs(who(70), "PROOF"), null); await skip(25 * 3_600_000); assert.equal(inkLaunchedAs(ME, "PROOF"), null, "a day later nobody is asked");
});

test("Launch: \"Bundle it\", pressed a second after: the Bundler knows the token", async () => {
  const C = await makeInk();
  C.fault = (method, host, params) => (method === "eth_getCode" && params[1] !== "pending" ? { result: "0x" } : undefined); // (the finished blocks do not have it yet)
  await forget(); const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => button(h, "Unlock bundle wallets") || /Nothing is deployed/.test(text(h)), () => text(h).slice(0, 400), 20_000); assert.doesNotMatch(text(h), /Nothing is deployed/);
});

/** The large button at the end of the form. */
const main = (h) => all(h).find((e) => e.type === "button" && /btn-lg/.test(e.props?.className ?? ""));
test("Launch: a first buy larger than what the wallet has: its balance stands over the field, the button says so, and it is not put to the wallet", async () => {
  const C = await makeInk(); C.setEth(ME, 3n * E / 10n); const h = await launchForm(C, { buy: "0.5" });
  await until(() => /0\.3 ETH/.test(say(h, "data-ink-has")), () => `its balance: ${say(h, "data-ink-has")}`, 10_000);
  assert.equal(text(main(h)), "Not enough ETH"); assert.equal(main(h).props.disabled, true);
  await type(h, "data-ink-pool-buy", "0.2"); assert.equal(text(main(h)), "Launch on Ink"); assert.equal(main(h).props.disabled, false);
  await type(h, "data-ink-pool-buy", "0.3"); assert.equal(text(main(h)), "Not enough ETH", "the network fee has to be paid too");
  await type(h, "data-ink-pool-buy", "0.2"); C.setEth(ME, E / 100n); await press(h, LAUNCH); await until(() => alerts(h), "an answer"); // (spent elsewhere a moment ago)
  assert.match(alerts(h), /^Not enough ETH in your wallet: this takes 0\.2 ETH and the network fee, it holds 0\.01 ETH\.$/); assert.equal(asked("deposit").length, 0);
  await press(h, "data-ink-adv-toggle", 30); await pickPair(h, WORLD.USDC); await until(() => at(h, "data-ink-cap-note"), "the pair coin's cap"); await type(h, "data-ink-pool-buy", "5");
  await until(() => text(main(h)) === "Not enough USDC", () => text(main(h)), 10_000); assert.equal(main(h).props.disabled, true);
});

test("Launch: refused after its ETH was set aside, or made with less the next time: the page shows how much waits, and one press brings it back", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "0.05" }); assert.equal(at(h, "data-ink-unwrap"), undefined);
  wallet.says = (q) => { if (q.name === "launchAt") throw refused(); };
  await press(h, LAUNCH); await until(() => alerts(h), "refused"); await until(() => at(h, "data-ink-unwrap-go"), () => text(h).slice(-400), 15_000); assert.equal(say(h, "data-ink-unwrap-held"), "0.05");
  assert.match(say(h, "data-ink-has"), /^9\.9\d* ETH$/, "it is counted among what the first buy can use");
  await press(h, "data-ink-unwrap-go"); await until(() => C.weth(ME) === 0n && !at(h, "data-ink-unwrap"), () => text(h).slice(-300), 15_000); assert.match(text(h), /0\.05 ETH is in your balance now\./); assert.doesNotMatch(text(h), /WETH|wrap/i);
  await press(h, LAUNCH); await until(() => C.weth(ME) > 0n && button(h, LAUNCH) && !button(h, LAUNCH).props.disabled, "refused once more", 30_000);
  wallet.says = null; await type(h, "data-ink-pool-buy", "0.02"); await press(h, LAUNCH); await until(() => live(h), () => text(h).slice(-300)); await until(() => say(h, "data-ink-unwrap-held") === "0.03", () => text(h), 15_000);
  assert.equal(C.launches().length, 1);
});

for (const [name, o, says, n] of [
  ["paired with ETH", {}, /^Up to 5 confirmations, 2 of them after the launch\./, 5],
  ["paired with another coin", { pair: WORLD.USDC, buy: "5", legs: [[who(1), "400000"]] }, /^Up to 4 confirmations, 2 of them after the launch\./, 4],
  ["with its tax shared with holders", { tax: "2", holders: "50" }, /^Up to 6 confirmations, 3 of them after the launch\./, 6],
]) test(`Launch: buying for another wallet, ${name}: the form says how many times the wallet will ask, and so often it asks`, async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); C.setTok(ME, 100n * E, WORLD.USDC); const h = await launchForm(C, { buy: "0.05", legs: [[who(1), "8000000"]], ...o });
  assert.match(say(h, "data-ink-bundle-steps"), says); if (!o.pair) assert.match(text(h), /Your wallet first allows the ETH for the opening buys?/);
  await press(h, LAUNCH); await until(() => at(h, "data-ink-sent") && wallet.asked.length >= n, () => `${wallet.asked.map((q) => q.name)} ${text(h).slice(0, 300)}`, 60_000); await pause(1_500); assert.equal(wallet.asked.length, n);
});

test("Launch: a first buy as large as the whole opening: the shares of the supply can still be chosen, None too", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "5" }), pick = (t) => at(h, `Share of the supply: ${t}`);
  assert.match(alerts(h), /as large as the whole opening market cap/); for (const t of ["None", "1%", "2%", "5%"]) assert.ok(!pick(t).props.disabled, t);
  pick("1%").props.onClick(); await pause(30); const buy = Number(at(h, "data-ink-pool-buy").props.value); assert.ok(buy > 0.01 && buy < 0.05, String(buy)); assert.equal(alerts(h), "");
  await type(h, "data-ink-pool-buy", "5"); pick("None").props.onClick(); await pause(30); assert.equal(at(h, "data-ink-pool-buy").props.value, ""); assert.equal(alerts(h), "");
});

test("Launch: the form says what cannot be changed afterwards, picks its pair from the site's own list, and does not cut the share of the supply", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "0.05" });
  assert.match(say(h, "data-ink-lp-line"), /Name, ticker, logo, links and tax cannot be changed after the launch\./);
  assert.match(all(h).find((e) => e.type === "dd" && /^About /.test(text(e))).props.className, /shrink-0/);
  await press(h, "data-ink-adv-toggle", 30); assert.equal(all(h).some((e) => e.type === "select"), false); assert.equal(at(h, "data-ink-pair").props["data-ink-pair"], "ETH");
  await press(h, "data-ink-pair-open", 20); const rows = all(h).filter((e) => e.props?.role === "option"); assert.ok(rows.length > 1); assert.deepEqual(rows.filter((r) => r.props["aria-selected"]).map((r) => text(r)), ["ETH"]);
  rows.find((r) => text(r) === "ETH").props.onClick(); await pause(20); assert.equal(at(h, "data-ink-pool-buy").props.value, "0.05", "the same coin again changes nothing");
});

test("Launch: pressed before the code that sends has come: the press waits for it; where it cannot be fetched the page says so, and the next press launches", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); code[0] = 1;
  try {
    const h = await launchForm(C, { buy: "0.05", how: "?late" }); await press(h, LAUNCH, 3_000); assert.match(text(main(h)), /^Getting ready/); assert.equal(wallet.asked.length, 0); assert.equal(alerts(h), "");
    code[0] = 2; await until(() => alerts(h), "an answer", 30_000); assert.equal(alerts(h), "The page could not load what a launch needs. Check your connection, then press again."); assert.equal(main(h).props.disabled, false);
    code[0] = 0; await press(h, LAUNCH); await until(() => live(h), () => text(h).slice(-300)); assert.equal(C.launches().length, 1);
  } finally { code[0] = 0; }
});

test("The launch page, the Multisender and the burn panel do not bring the code that sends with their first load", () => {
  /** What a file brings along by itself. */
  const brings = (file, seen = new Set()) => {
    if (seen.has(file)) return seen; seen.add(file);
    for (const [, types, what, from] of readFileSync(file, "utf8").matchAll(/^[ \t]*(?:import|export)[ \t]+(type[ \t]+)?([^;"']*?)[ \t]*\bfrom[ \t]*["']([^"']+)["']/gm)) {
      const names = /^\s*\{([\s\S]*)\}\s*$/.exec(what)?.[1].split(",").map((x) => x.trim()).filter(Boolean);
      if (types || names?.every((n) => n.startsWith("type "))) continue;
      const base = from.startsWith("@/") ? path.join(WORLD.WEB, from.slice(2)) : from.startsWith(".") ? path.resolve(path.dirname(file), from) : ""; // (a package is not looked into)
      const to = base && ["", ".ts", ".tsx", "/index.ts"].map((e) => base + e).find((f) => /\.tsx?$/.test(f) && existsSync(f)); if (to) brings(to, seen);
    }
    return seen;
  };
  for (const page of ["InkLaunchForm", "InkAirdrop", "InkBurnPanel"]) {
    const all = [...brings(path.join(WORLD.WEB, `components/inkpad/${page}.tsx`))].map((f) => path.relative(WORLD.WEB, f)); assert.ok(all.length > 10, page);
    for (const heavy of ["lib/client/exec.ts", "lib/client/arcSwap.ts", "lib/client/directSell.ts", "lib/inkpad/oneStepClient.ts", "lib/generated/publicKeyWallets.ts"]) assert.ok(!all.includes(heavy), `${page} brings ${heavy}`);
  }
});

// ── The Multisender ─────────────────────────────────────────────────────────────────────────────────────────────────
const SEND = "data-ink-airdrop-send";
/** The Multisender with a list of `n` wallets, 1,000 for each. */
async function sender(C, { n = 3, token = TOKEN, list = Array.from({ length: n }, (_, i) => `${who(i + 1)} 1000`).join("\n") } = {}) {
  C.setTok(ME, 1_000_000n * E); const h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  if (token) { await type(h, "data-ink-airdrop-token", token); await until(() => /holds/.test(text(h)), "the token is read"); }
  await type(h, "data-ink-airdrop-list", list); return h;
}
const got = (C, n) => C.tok(who(n)) / E, inField = (h) => (at(h, "data-ink-airdrop-list")?.props.value ?? "").split("\n").filter(Boolean).length;
const idle = (h) => until(() => text(at(h, SEND)) === "Send airdrop" && !at(h, "data-ink-late"), () => `the end: ${text(h).slice(-400)}`, 90_000);
for (const [name, dark] of Object.entries(DARK)) test(`Multisender: the wallet sends a part and answers with an error, and ${name}: it is found, and the list is paid once`, async () => {
  const C = await makeInk(), h = await sender(C); const f = dark(); let sent = false; C.fault = (method) => f(method, sent); wallet.takes = 600;
  wallet.says = (q, send) => { if (q.name === "send" && !sent) { send(); sent = true; throw new Error(NAMELESS); } };
  await press(h, SEND); await until(() => at(h, "data-ink-airdrop-done") || alerts(h), () => text(h).slice(-400), 90_000);
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\./, alerts(h)); assert.equal(inField(h), 0); assert.deepEqual([1, 2, 3].map((n) => got(C, n)), [1000n, 1000n, 1000n]);
});

test("Multisender: whether a part was sent cannot be told: it says so, and the next press looks before it pays", async () => {
  const C = await makeInk(), h = await sender(C); let dark = false; C.fault = () => (dark ? "away" : undefined);
  wallet.says = (q, send) => { if (q.name === "send") { send(); dark = true; throw new Error(NAMELESS); } };
  await press(h, SEND); await until(() => alerts(h), "an answer", 120_000); assert.match(alerts(h), MAYBE); assert.equal(inField(h), 3, "the list stays: it may not be paid");
  dark = false; wallet.says = null; await idle(h); await press(h, SEND); await until(() => at(h, "data-ink-airdrop-done"), () => text(h).slice(-400));
  assert.deepEqual([1, 2, 3].map((n) => got(C, n)), [1000n, 1000n, 1000n]); assert.equal(inField(h), 0);
});

for (const again of [false, true]) test(`Multisender: a part is sped up in the wallet, and the line breaks after it${again ? ", and the page was reloaded" : ""}: the list is kept as not known, and the next press does not pay it again`, async () => {
  const C = await makeInk(); let h = await sender(C), dark = false; C.fault = (method, host, params) => (dark && (method === "eth_getLogs" || (method === "eth_call" && JSON.stringify(params).includes("dd62ed3e"))) ? "away" : undefined);
  wallet.says = (q, send) => { if (q.name === "send") { send(); dark = true; return `0x${"ab".repeat(32)}`; } };
  await press(h, SEND);
  if (again) { await until(() => asked("send").length, "asked"); await pause(300); leave(h); h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"); }
  await until(() => alerts(h), () => text(h).slice(-400), 120_000); assert.match(alerts(h), /It is not known yet whether your last list was paid\./); assert.equal(inField(h), 3);
  dark = false; wallet.says = null; if (!at(h, SEND).props.disabled) await press(h, SEND); // (else the page has found it by itself)
  await until(() => at(h, "data-ink-airdrop-done"), () => text(h).slice(-400)); assert.equal(alerts(h), "");
  assert.deepEqual([1, 2, 3].map((n) => got(C, n)), [1000n, 1000n, 1000n]); assert.equal(inField(h), 0);
});

test("Multisender: a part is sped up in the wallet, which answered before the page knew how many it had sent: found within the minute, and paid once", async () => {
  const C = await makeInk(), h = await sender(C); countsLate(C, () => got(C, 1) > 0n);
  wallet.says = (q, send) => { if (q.name === "send") { send(); return `0x${"ab".repeat(32)}`; } };
  await press(h, SEND); await until(() => at(h, "data-ink-airdrop-done"), () => text(h).slice(-400), 60_000); assert.equal(alerts(h), ""); assert.equal(inField(h), 0);
  assert.deepEqual([1, 2, 3].map((n) => got(C, n)), [1000n, 1000n, 1000n]); assert.equal(asked("send").length, 1); assert.equal([...store.keys()].filter((k) => /^ink:multisend/.test(k)).length, 0, "nothing is left to look for");
});

test("Multisender: two lists at once, in two tabs: the end of one is not the end of what is remembered of the other", async () => {
  const C = await makeInk(); C.setTok(ME, 100n * E, WETH); const a = await sender(C), b = await sender(C, { token: WETH, list: `${who(8)} 2\n${who(9)} 3` });
  let yes = null; wallet.says = (q, send) => (q.name === "send" && !yes ? new Promise(() => { yes = send; }) : undefined);
  void press(a, SEND); await until(() => yes, "the first tab's list is in the wallet", 30_000);
  await press(b, SEND); await until(() => at(b, "data-ink-airdrop-done"), () => text(b).slice(-400)); assert.deepEqual([8, 9].map((n) => C.tok(who(n), WETH) / E), [2n, 3n]);
  leave(a); yes(); await until(() => (C.land(), got(C, 1) === 1000n), "the first list is paid as well"); leave(b);
  const h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"); await until(() => at(h, "data-ink-airdrop-done"), () => `opened again: ${text(h).slice(-300)}`, 30_000);
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\./); assert.equal(inField(h), 0); assert.equal([...store.keys()].filter((k) => /^ink:multisend/.test(k)).length, 0, "nothing is left to look for");
});

test("Multisender: a list that went out at the second try does not come back into the form", async () => {
  const C = await makeInk(); let h = await sender(C), first = true;
  wallet.says = (q) => { if (q.name === "send" && first) { first = false; throw new Error("The connection to the wallet was closed."); } };
  await press(h, SEND); await until(() => alerts(h), "an answer", 90_000); await idle(h); await type(h, "data-ink-airdrop-list", `${who(1)} 1000\n${who(2)} 1000`);
  await press(h, SEND); await until(() => at(h, "data-ink-airdrop-done"), () => text(h).slice(-400)); leave(h);
  h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"); await seconds(5); assert.equal(inField(h), 0); assert.deepEqual([1, 2, 3].map((n) => got(C, n)), [1000n, 1000n, 0n]);
});

test("Multisender: a list pasted before its token: its faults are told, and the button leads to the address", async () => {
  const C = await makeInk(), h = await sender(C, { token: "", list: `${who(1)} 10\nhello 5` });
  assert.match(say(h, "data-ink-airdrop-problem"), /^Line 2: /); assert.equal(text(at(h, SEND)), "Enter the token's address"); assert.equal(at(h, SEND).props.disabled, false);
  for (const amount of ["1,000", "1,5", "1,000.5"]) { await type(h, "data-ink-airdrop-list", `${who(1)} ${amount}`); assert.equal(say(h, "data-ink-airdrop-problem"), "Line 1: write the amount without commas."); }
  for (const fine of [" 10", ",2.5", ", 7"]) { await type(h, "data-ink-airdrop-list", `${who(1)}${fine}`); assert.equal(at(h, "data-ink-airdrop-problem"), undefined, fine); }
  await type(h, "data-ink-airdrop-list", `${who(1)} 5 6`); assert.match(say(h, "data-ink-airdrop-problem"), /write the wallet, then the amount/);
});
