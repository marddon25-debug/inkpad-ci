// INK Launcher's Multisender: nobody on a list is paid twice, and nobody is called paid who is not. What a page asked the wallet for is
// remembered (lib/inkpad/sendBook.ts), and who was paid is read off Ink itself, by the airdrop contract's own event: through a reload,
// in a second tab, after a change of account, and when the wallet answers twice, late or never. (lib/inkpad/multisend.ts)
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { encodeFunctionData, erc20Abi } from "viem";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { AIR, all, app, at, calm, draw, E, end, GEL, leave, leaveAll, locks, makeInk, ME, pause, press, refused, setAccount, skip, store, text, TOKEN, type, until, wallet } = WORLD;

beforeEach(() => { WORLD.speed(20); locks(false); });
afterEach(async () => { await calm(); leaveAll(); locks(false); });
after(end);
const who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`, low = (a) => String(a).toLowerCase(), OTHER = "0x00000000000000000000000000000000000000b2";
const asked = (name) => wallet.asked.filter((q) => q.name === name), kept = () => [...store.keys()].filter((k) => /^ink:multisend/.test(k)).length;
const SEND = "data-ink-airdrop-send", LIST = "data-ink-airdrop-list";
const page = () => draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"), done = (h) => text(at(h, "data-ink-airdrop-done")).trim();
const alerts = (h) => all(h).filter((e) => e.props?.role === "alert").map(text).join(" | ");
const lines = (h) => String(at(h, LIST).props.value).split("\n").filter(Boolean).length;
const listOf = (n, each = 1000) => Array.from({ length: n }, (_, i) => `${who(i + 1)} ${each}`).join("\n");
const holds = (C, n) => Number(C.tok(who(n)) / E), hold = (C, n, x) => Array.from({ length: n }, (_, i) => holds(C, i + 1)).filter((y) => y === x).length;
const open = (h) => until(() => text(at(h, SEND)) === "Send airdrop" && !at(h, SEND).props.disabled, () => `the button is open: ${text(h).slice(-500)}`, 90_000);
const resting = (h) => until(() => text(at(h, SEND)) === "Send airdrop", () => `the end: ${text(h).slice(-400)}`, 400_000);
async function filled(list) {
  const h = await page();
  await type(h, "data-ink-airdrop-token", TOKEN); await until(() => /holds/.test(text(h)), "the token is read");
  await type(h, LIST, list); return h;
}
/** Ink says nothing about the first send until `C.fault` is taken away. */
function silent(C) {
  let quiet = false;
  wallet.says = (q) => { if (q.name === "send" && asked("send").length === 1) quiet = true; };
  C.fault = (m) => (quiet && /Receipt/.test(m) ? { result: null } : undefined);
}
const onItsWay = (h) => until(() => [...store.values()].some((v) => /"hash":"0x/.test(v)), () => `the first part is on its way: ${text(h).slice(-300)}`, 90_000);
const long = async () => { const C = await makeInk(); C.token(TOKEN, { newHolder: 58_000n }); C.setTok(ME, 10_000_000n * E); return C; }; // (420 wallets take two transactions)
const short = async () => { const C = await makeInk(); C.setTok(ME, 1_000_000n * E); return C; };

for (const locked of [false, true]) test(`A second tab is opened while the first part of a long list lands: once the first tab is through it has nothing left to send${locked ? " (a browser with locks)" : ""}`, async () => {
  locks(locked);
  const C = await long(), first = await filled(listOf(420)); silent(C);
  await press(first, SEND); await onItsWay(first);
  const second = await page(); await pause(1_000); C.fault = null;
  await until(() => !at(first, LIST).props.value, () => `the first tab is through: ${text(first).slice(-400)}`, 120_000); await pause(5_000);
  assert.equal(hold(C, 420, 1000), 420); assert.match(done(first), /^Sent 420,000 launcher to 420 wallets\./); assert.equal(kept(), 0, "nothing is left to remember");
  await skip(130_000); if (lines(second)) { await open(second); await press(second, SEND); await resting(second); await pause(4_000); }
  assert.equal(hold(C, 420, 1000), 420, "nobody is paid twice"); assert.equal(lines(second), 0);
});

for (const locked of [false, true]) test(`A second tab is opened while the wallet is asked, which is answered after three minutes: its list is taken away${locked ? " (a browser with locks)" : ""}`, async () => {
  locks(locked);
  const C = await short(), first = await filled(listOf(3)); let confirm;
  wallet.says = (q) => (q.name === "send" && !confirm ? new Promise((r) => { confirm = r; }) : undefined);
  await press(first, SEND); await until(() => confirm, "the wallet shows the request", 60_000);
  const second = await page(); await open(second); assert.equal(lines(second), 3);
  if (locked) { await press(second, SEND, 3_000); assert.equal(alerts(second), "This token is being sent in another tab. Wait for it, then press again."); }
  await skip(180_000); confirm();
  await until(() => !at(first, LIST).props.value, () => `the first tab is through: ${text(first).slice(-400)}`, 60_000); await pause(25_000);
  if (lines(second)) { await open(second); await press(second, SEND); await resting(second); await pause(4_000); }
  assert.deepEqual([1, 2, 3].map((n) => holds(C, n)), [1000, 1000, 1000], "nobody is paid twice"); assert.equal(lines(second), 0);
});

/** The page is reloaded while the wallet shows a request, and the same list is sent again before he has answered it. */
async function twoRequests(n, second) {
  let h = await filled(listOf(n)), older;
  wallet.says = async (q, send) => {
    if (q.name !== "send") return;
    if (asked("send").length === 1) { older = send; return new Promise(() => {}); } // (the page is gone before he has answered)
    if (asked("send").length === 2) return second(older, send);
  };
  await press(h, SEND); await until(() => older, "the wallet shows the first request", 60_000);
  leave(h); h = await page(); await open(h);
  await press(h, SEND); await until(() => asked("send").length === 2, "the wallet shows a second request", 60_000);
  assert.equal(text(at(h, "data-ink-airdrop-twice")), "Your wallet may show this request twice. Confirm one of them.");
  await resting(h); await pause(3_000); return h;
}
for (const [what, answers] of [["confirms the first of two equal requests and rejects the second", async () => { throw refused(); }], ["confirms both of two equal requests", async () => {}]]) for (const ms of [0, 150_000]) test(`He ${what}, ${ms ? "minutes later" : "at once"}: the list is paid once, and the page says so`, async () => {
  const C = await short(), h = await twoRequests(3, async (older) => { await skip(ms); older(); await pause(3_000); return answers(); });
  assert.equal(holds(C, 1), 1000); assert.doesNotMatch(alerts(h), /Nothing was sent/);
  if (lines(h)) { await open(h); await press(h, SEND); await pause(2_000); await resting(h); await pause(3_000); }
  assert.deepEqual([1, 2, 3].map((n) => holds(C, n)), [1000, 1000, 1000], "nobody is paid twice"); assert.match(done(h), /^Sent 3,000 launcher to 3 wallets\./);
});
test("He confirms both of two equal requests, for a list of two equal parts: nobody is paid twice", async () => {
  const C = await long(); await twoRequests(500, async (older) => { older(); await pause(3_000); });
  assert.equal(hold(C, 500, 2000), 0);
});

test("The first tab's list is turned back on Ink: a second tab that waited for it does not say that it was sent", async () => {
  const C = await short(); C.token(TOKEN, { blocks: [who(2)] }); // (the token does not let one of the wallets have it)
  const second = await filled(`${who(9)} 5`), first = await filled(listOf(3)); let quiet = false;
  wallet.says = (q) => { if (q.name === "send") quiet = true; }; C.fault = (m) => (quiet && /Receipt/.test(m) ? { result: null } : undefined);
  await press(first, SEND); await onItsWay(first); await press(second, SEND); await pause(2_000);
  quiet = false; await resting(second); await resting(first);
  assert.equal(holds(C, 1), 0); assert.match(alerts(first), /^The airdrop transaction failed\. Nothing was sent\.$/);
  assert.equal(alerts(second), "Your last list was turned back: the wallets still on it were not paid. Look through this one before you send it.");
});
test("Only the first part of a list has landed when its tab is closed: a second tab says that it was a part, and the rest comes back", async () => {
  const C = await long(), second = await filled(`${who(900)} 5`), first = await filled(listOf(420)); silent(C);
  await press(first, SEND); await onItsWay(first); leave(first); await press(second, SEND); await pause(2_000);
  C.fault = null; await resting(second); await pause(3_000);
  assert.equal(hold(C, 420, 1000), 250); assert.equal(alerts(second), "Part of your last list was sent. Look through this one before you send it."); assert.equal(lines(second), 1);
  leave(second); wallet.says = null;
  const h = await page(); await pause(3_000); assert.equal(lines(h), 170, "whoever was not paid stands on the list again");
  await open(h); await press(h, SEND); await until(() => !at(h, LIST).props.value, () => text(h).slice(-400), 60_000); assert.equal(hold(C, 420, 1000), 420);
});

/** The wallet was asked, and the page was gone before it answered. He rejects it there. */
async function askedAndLeft() {
  const h = await filled(listOf(3)); wallet.says = (q) => (q.name === "send" ? new Promise(() => {}) : undefined);
  await press(h, SEND); await until(() => asked("send").length === 1, "the wallet is asked", 60_000); await pause(1_000); leave(h); wallet.says = null;
}
const DAY = 24 * 3_600_000;
for (const [what, days, n] of [["a day and an hour", 25 / 24, 3], ["six days", 6, 3], ["eight days", 8, 0]]) test(`A list that was never sent, ${what} later: ${n ? "it is back, and one press sends it" : "it is forgotten"}`, async () => {
  const C = await short(); await askedAndLeft(); await skip(days * DAY); const h = await page(); await pause(8_000); assert.equal(lines(h), n); if (!n) return;
  // (the days before are looked through once, by the page: the press does not do it again)
  const was = C.asked.eth_getLogs; await open(h); await press(h, SEND); await pause(200); assert.equal(at(h, "data-ink-airdrop-twice"), undefined, "the old request is not waited for any more"); await resting(h); await pause(3_000);
  assert.match(done(h), /^Sent 3,000 launcher to 3 wallets\./); assert.deepEqual([1, 2, 3].map((i) => holds(C, i)), [1000, 1000, 1000]); assert.equal(asked("send").length, 2); assert.equal(kept(), 0); assert.ok(C.asked.eth_getLogs - was < 12, `${C.asked.eth_getLogs - was} questions for events at the press`);
});
test("A list was paid while no page was there to see it, and nobody comes back for six days: it is said, and nothing of it is left to send", async () => {
  const C = await short(), first = await filled(listOf(3)); wallet.says = (q, send) => { if (q.name === "send") { send(); return new Promise(() => {}); } };
  await press(first, SEND); await until(() => asked("send").length === 1, "the wallet is asked", 60_000); await pause(1_000); leave(first); wallet.says = null; await skip(6 * DAY);
  const h = await page(); await until(() => done(h), () => text(h).slice(-400), 90_000); assert.match(done(h), /^Sent 3,000 launcher to 3 wallets\./); assert.equal(lines(h), 0); assert.equal(kept(), 0); assert.deepEqual([1, 2, 3].map((i) => holds(C, i)), [1000, 1000, 1000]);
});
for (const [what, ms, own] of [["while that one still waits", 2_000, false], ["after that one was told nothing", 0, false], ["and another list is typed there by then", 0, true]]) test(`A page is left while its list is on its way, and learns the end before the one that is open now, ${what}: that one says it`, async () => {
  const C = await short(), h = await filled(listOf(3)); let dark = false; C.fault = (m) => (dark && m === "eth_getLogs" ? "away" : undefined);
  wallet.says = (q, send) => { if (q.name === "send") { send(); dark = true; return `0x${"ab".repeat(32)}`; } };
  await press(h, SEND); await onItsWay(h); leave(h);
  const now = await page(); if (own) { await type(now, "data-ink-airdrop-token", TOKEN); await type(now, LIST, `${who(9)} 5`); }
  if (ms) { await pause(ms); assert.equal(text(at(now, SEND)), "Landing on Ink…"); assert.equal(alerts(now), ""); }
  else { await until(() => alerts(now), () => text(now).slice(-400), 200_000); assert.match(alerts(now), /^It is not known yet whether your last list was paid\./); assert.equal(lines(now), own ? 1 : 3); }
  const { inkKeptSends, inkLanded } = await app("lib/inkpad/sendBook.ts"), k = inkKeptSends(ME)[0]; C.land(); inkLanded(ME, k, k.sent, C.log.at(-1).hash, true); dark = false; // (what the code of the page that was left does)
  await until(() => at(now, "data-ink-airdrop-done"), () => text(now).slice(-400), 25_000); assert.match(done(now), /^Sent 3,000 launcher to 3 wallets\./); assert.equal(alerts(now), ""); await pause(6_000);
  assert.equal(lines(now), own ? 1 : 0, "what is paid stands there no more, and what he typed himself does"); assert.equal(text(at(now, SEND)), own ? "Send airdrop" : text(at(now, SEND))); assert.equal(kept(), 0, "it is said, and nothing is left to remember");
  assert.equal(hold(C, 3, 1000), 3); assert.equal(asked("send").length, 1);
});

test("What a page has looked through is not read again by the one that is opened next, and what is paid afterwards is still found", async () => {
  const C = await short(); await askedAndLeft(); await skip(5 * DAY); let h; const logs = async () => { const n = C.asked.eth_getLogs ?? 0; h = await page(); await pause(9_000); assert.equal(lines(h), 3); return C.asked.eth_getLogs - n; };
  const first = await logs(); leave(h); const then = await logs(); leave(h); assert.ok(first >= 48, `${first} questions for five days`); assert.ok(then <= 6, `${then} questions the second time`);
  const [q] = asked("send"); C.pay({ from: ME, to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AIR, 3_000n * E] }) }); C.pay({ from: ME, to: q.to, data: q.data, value: 0n }); await pause(5_000);
  h = await page(); await until(() => done(h), () => text(h).slice(-400), 90_000); assert.match(done(h), /^Sent 3,000 launcher to 3 wallets\./); assert.equal(lines(h), 0); assert.equal(kept(), 0);
});

test("A list that was never sent is not called paid when its first wallet gets something by hand", async () => {
  const C = await short(); await askedAndLeft(); await skip(3_600_000);
  C.pay({ from: ME, to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [who(1), 10n * E] }) }); await pause(5_000);
  const h = await page(); await pause(8_000); assert.equal(done(h), ""); assert.equal(lines(h), 3);
});
test("A list that was never sent is not called paid when another list that begins with the same wallet is", async () => {
  const C = await short(), second = await page(); await askedAndLeft(); // (that tab knows nothing of it)
  await type(second, "data-ink-airdrop-token", TOKEN); await until(() => /holds/.test(text(second)), "the token is read"); await type(second, LIST, `${who(1)} 7\n${who(8)} 7`);
  await press(second, SEND); await until(() => /^Sent 14 launcher to 2 wallets/.test(done(second)) || alerts(second), () => text(second).slice(-300), 60_000);
  leave(second); const h = await page(); await pause(8_000);
  assert.doesNotMatch(done(h), /3 wallets/); assert.equal(lines(h), 3); assert.deepEqual([1, 2, 3].map((n) => holds(C, n)), [7, 0, 0]);
});

for (const [lag, words] of [[0, "every node is up to date"], [1, "the first node names a newest block that is a second old, as Ink's own does"]]) test(`Reloaded while the wallet is in front, confirmed there, and pressed again a moment later: ${words}`, async () => {
  WORLD.speed(10);
  for (const ms of [300, 1_300, 2_300]) {
    const C = await short(); C.delay = 120; let h = await filled(listOf(3)), older = null;
    wallet.says = (q, send) => { if (q.name === "send" && !older) { older = send; return new Promise(() => {}); } };
    await press(h, SEND); await until(() => older, "the wallet shows the request", 60_000); leave(h); h = await page(); await open(h);
    older(); const blocks = setInterval(() => C.land(), 50); // (its block comes whether somebody asks or not)
    if (lag) C.fault = (m, host) => (m === "eth_blockNumber" && host === GEL ? { result: `0x${(Number(C.block().number) - lag).toString(16)}` } : undefined);
    await pause(ms); if (at(h, LIST).props.value) await press(h, SEND);
    await resting(h); await pause(6_000); clearInterval(blocks); assert.equal(holds(C, 1), 1000, `${ms} ms after`); leave(h); await calm();
  }
});

test("The rest of a long list waits while another one is typed, is named, and comes back", async () => {
  const C = await long(); let h = await filled(listOf(420)); silent(C);
  await press(h, SEND); await onItsWay(h); leave(h); h = await page(); await pause(1_000);
  await type(h, "data-ink-airdrop-token", TOKEN); await type(h, LIST, `${who(900)} 5`);
  C.fault = null; await until(() => done(h), "part 1 is known", 60_000); await pause(2_000);
  assert.match(done(h), /^Sent 250,000 launcher to 250 wallets\./);
  assert.equal(text(at(h, "data-ink-airdrop-rest")), "170 wallets of your last list were not paid yet. They come back here once this list is sent.");
  await open(h); await press(h, SEND); await until(() => holds(C, 900) === 5, "the new list is sent", 60_000); await pause(5_000);
  assert.equal(lines(h), 170); await open(h); await press(h, SEND); await until(() => !at(h, LIST).props.value, () => text(h).slice(-400), 60_000);
  assert.equal(hold(C, 420, 1000), 420); assert.equal(kept(), 0);
});

test("The list of one account, sent on with another one: the first account's request, confirmed after all, takes it away", async () => {
  const C = await short(); C.setTok(OTHER, 1_000_000n * E); let h = await filled(listOf(3)), first = null;
  wallet.says = (q) => { if (q.name === "send" && !first) { first = q; return new Promise(() => {}); } };
  await press(h, SEND); await until(() => first, "the wallet is asked", 60_000); leave(h); h = await page(); await open(h);
  setAccount(OTHER); await pause(300); C.pay({ from: ME, to: first.to, data: first.data, value: 0n }); await pause(20_000);
  if (lines(h)) { await open(h); await press(h, SEND); await pause(12_000); }
  assert.deepEqual([1, 2, 3].map((n) => holds(C, n)), [1000, 1000, 1000], "nobody is paid twice");
});

/** A Safe names an id of its own, which is no transaction on Ink: its transactions are carried by somebody else, and its count stands still. */
async function safe() {
  const C = await short(); wallet.by = who(77); let n = 0;
  C.fault = (m, _, P) => (low(P[0]) !== low(ME) ? undefined : m === "eth_getCode" ? { result: "0x6001" } : m === "eth_getTransactionCount" ? { result: "0x1" } : undefined);
  wallet.says = async (q, send) => { send(); await pause(500); return `0x${(++n).toString(16).padStart(2, "0")}${"5a".repeat(31)}`; };
  return C;
}
test("A Safe's approval and send are known by what they leave on Ink", async () => {
  const C = await safe(); let h = await filled(listOf(3)); await press(h, SEND);
  await until(() => done(h), () => text(h).slice(-400), 120_000); assert.match(done(h), /^Sent 3,000 launcher to 3 wallets\./); assert.equal(asked("send").length, 1); assert.equal(kept(), 0);
  assert.deepEqual([1, 2, 3].map((n) => holds(C, n)), [1000, 1000, 1000]); leave(h); h = await page(); await pause(5_000); assert.equal(lines(h), 0);
});

test("The lines of a list, and what of it a send has paid", async () => {
  const B = await app("lib/inkpad/sendBook.ts"), row = (n, x) => ({ wallet: who(n), amount: x * E, line: n });
  const rows = [row(1, 5n), row(2, 6n), row(3, 7n)], sent = (to, total, wallets = to.length) => ({ hash: "0x1", block: 1, wallets, total: total * E, to: new Set(to.map(who)) });
  assert.deepEqual(B.inkPaidBy(rows, sent([1, 3], 12n)).map((r) => r.line), [1, 3]);
  assert.equal(B.inkPaidBy(rows, sent([1, 3], 13n)).length, 0, "another amount"); assert.equal(B.inkPaidBy(rows, sent([1, 9], 12n)).length, 0, "somebody else as well"); assert.equal(B.inkPaidBy(rows, sent([], 0n)).length, 0);
  const text = B.inkLinesOf(rows, 18), left = B.inkUnpaid({ text, each: "", decimals: 18 }, new Set([B.inkLine(rows[1])]));
  assert.deepEqual(left.split("\n"), [`${who(1)} 5`, `${who(3)} 7`]); assert.equal(B.inkUnpaid({ text, each: "", decimals: 18 }, new Set(rows.map(B.inkLine))), "");
});
