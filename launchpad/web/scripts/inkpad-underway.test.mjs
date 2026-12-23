// INK Launcher's launch form: a token is launched once, its page is shown to whoever asked for it, and the other wallets get their
// shares once. The page is reloaded or left while the wallet asks, the wallet answers late, twice, with an error or never, and the
// Multisender is opened meanwhile. (lib/inkpad/underway.ts, components/inkpad/InkLaunchForm.tsx, inkDistribute.ts)
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, at, button, calm, draw, E, end, GEL, leave, leaveAll, locks, makeInk, ME, pause, press, refused, say, skip, store, text, type, until, wallet } = WORLD;

beforeEach(() => { WORLD.speed(20); locks(false); });
afterEach(async () => { await calm(); leaveAll(); locks(false); });
after(end);
const who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`, low = (a) => String(a).toLowerCase(), LAUNCH = /^Launch on Ink$/;
const asked = (name) => wallet.asked.filter((q) => q.name === name), kept = (what) => [...store.keys()].filter((k) => k.startsWith(`ink:${what}`)).length;
const alerts = (h) => all(h).filter((e) => e.props?.role === "alert").map(text).join(" | ");
const page = () => draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"), card = (h) => at(h, "data-ink-launched");
const isCard = (h, ms = 60_000) => until(() => card(h), () => `its card: ${text(h).slice(-400)}`, ms);
async function form(C, { buy = "0.1", legs = [] } = {}) {
  C.api["/api/dev/price"] = { usd: 2500, live: true }; C.setEth(ME, 10n * E);
  const h = await page();
  await type(h, "data-ink-f", "Proof", "name"); await type(h, "data-ink-f", "PROOF", "symbol"); await type(h, "data-ink-f", "example.com", "link");
  all(h).find((e) => e.props?.type === "file").props.onChange({ target: { files: [{ type: "image/png", size: 9 }], value: "" } });
  await until(() => button(h, LAUNCH), () => `the form is complete: ${text(h).slice(-300)}`);
  if (legs.length) await press(h, "data-ink-adv-toggle", 30);
  if (buy) await type(h, "data-ink-pool-buy", buy);
  for (const [i, [w, amount]] of legs.entries()) {
    await press(h, "Add a wallet", 30);
    const [wallets, amounts] = ["0x wallet", undefined].map((p) => all(h).filter((e) => (p ? e.props?.placeholder === p && e.props?.maxLength === 42 : e.props?.["data-ink-wallet-amount"] !== undefined)));
    wallets[i].props.onChange({ target: { value: w } }); amounts[i].props.onChange({ target: { value: amount } }); await pause(20);
  }
  return h;
}
const TWO = { buy: "0.05", legs: [[who(1), "0.02"], [who(2), "0.03"]] };
/** How often each of the two has its share: a fifth and three tenths of what the opening buy got. */
const shares = (C) => { const l = C.launches()[0]; return [[who(1), (l.out * 2n) / 10n], [who(2), (l.out * 3n) / 10n]].map(([w, right]) => Number((C.tok(w, l.token) * 100n) / right) / 100); };
const multi = async () => { const m = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"); await pause(6_000); return m; };
const lines = (m) => String(at(m, "data-ink-airdrop-list").props.value).split("\n").filter(Boolean).length;
async function sendAll(m) {
  await until(() => !at(m, "data-ink-airdrop-send").props.disabled, () => text(m).slice(-300), 60_000); await press(m, "data-ink-airdrop-send");
  await until(() => !at(m, "data-ink-airdrop-list").props.value, () => text(m).slice(-300), 60_000); await pause(3_000);
}

for (const [what, no] of [["confirms the first and rejects the second", true], ["confirms both", false]]) for (const ms of no ? [0, 150_000] : [0]) test(`Two equal launches with a first buy stand in the wallet, because the page was reloaded and pressed again: he ${what}${ms ? ", minutes later" : ""}: one token, and its card`, async () => {
  const C = await makeInk(); let h = await form(C), older;
  wallet.says = async (q, send) => {
    if (q.name !== "launchAt") return;
    if (asked("launchAt").length === 1) { older = send; return new Promise(() => {}); }
    await skip(ms); older(); await pause(3_000); if (no) throw refused();
  };
  await press(h, LAUNCH); await until(() => older, "the wallet shows the launch", 60_000); leave(h); h = await form(C);
  await press(h, LAUNCH); await until(() => asked("launchAt").length === 2, "the wallet shows a second launch", 60_000);
  assert.equal(say(h, "data-ink-twice"), "Your wallet may show this request twice. Confirm one of them.");
  await isCard(h, 400_000); await pause(8_000); assert.equal(C.launches().length, 1); assert.match(text(h), new RegExp(C.launches()[0].token)); assert.equal(kept("launch"), 0);
});

for (const confirms of [true, false]) test(`A launch without a first buy, reloaded and pressed again: the page asks him to reject the first one, once${confirms ? "; he confirms it instead, and the page finds it" : ""}`, async () => {
  const C = await makeInk(); let h = await form(C, { buy: "" }), older;
  wallet.says = (q, send) => { if (q.name === "launchAt" && !older) { older = send; return new Promise(() => {}); } };
  await press(h, LAUNCH); await until(() => older, "the wallet shows the launch", 60_000); leave(h); h = await form(C, { buy: "" });
  await press(h, LAUNCH); await until(() => alerts(h), () => text(h).slice(-300), 60_000);
  assert.equal(alerts(h), "Your wallet may still show this launch from before. Reject it there first, then press again."); assert.equal(asked("launchAt").length, 1);
  if (confirms) older(); else await press(h, LAUNCH);
  await isCard(h); assert.equal(C.launches().length, 1); assert.equal(asked("launchAt").length, confirms ? 1 : 2);
});

for (const [lag, words] of [[0, "every node is up to date"], [1, "the first node names a newest block that is a second old"]]) test(`Pressed again around the block of the first launch: ${words}: one token, and its card`, async () => {
  WORLD.speed(10);
  for (let from = -800; from <= (lag ? 1_600 : 200); from += lag ? 400 : 200) {
    const C = await makeInk(); C.delay = 120; let h = await form(C), older;
    wallet.says = (q, send) => { if (q.name === "launchAt" && !older) { older = send; return new Promise(() => {}); } };
    await press(h, LAUNCH); await until(() => older, "the wallet shows the launch", 60_000); leave(h); h = await form(C);
    const blocks = setInterval(() => C.land(), 10);
    if (lag) C.fault = (m, host) => (m === "eth_blockNumber" && host === GEL ? { result: `0x${(Number(C.block().number) - lag).toString(16)}` } : undefined);
    const born = Number(C.block().number); await until(() => Number(C.block().number) > born, "a new block", 5_000); // (just after a block)
    older(); await pause(1_000 + from);
    const b = button(h, LAUNCH); if (b && !b.props.disabled) await press(h, LAUNCH);
    await isCard(h, 120_000); await pause(6_000); clearInterval(blocks); assert.equal(C.launches().length, 1, `${from} ms from its block`); leave(h); await calm();
  }
});

test("Reloaded while the launch lands: its card offers the shares; reloaded once more, the launch page and the Multisender still know them", async () => {
  const C = await makeInk(); let h = await form(C, TWO);
  wallet.says = (q, send) => { if (q.name === "launchAt") { send(); return new Promise(() => {}); } }; // (the wallet's app took the page's place)
  await press(h, LAUNCH); await until(() => asked("launchAt").length === 1, "the wallet is asked", 90_000); await pause(1_000); leave(h); wallet.says = null;
  h = await page(); await until(() => at(h, "data-ink-send-problem"), () => text(h).slice(0, 400), 90_000);
  assert.equal(say(h, "data-ink-send-problem"), "The tokens for the other wallets are still in your wallet."); assert.equal(text(at(h, "data-ink-send-retry")), "Send to the 2 wallets now");
  leave(h); h = await page(); await pause(3_000);
  assert.equal(say(h, "data-ink-owed"), "2 wallets of your $PROOF launch are not paid yet. Send now"); leave(h);
  const m = await multi(); assert.equal(lines(m), 2); await sendAll(m); assert.deepEqual(shares(C), [1, 1]); leave(m);
  h = await page(); await pause(3_000); assert.equal(at(h, "data-ink-owed"), undefined, "nobody is owed anything any more");
});

for (const [name, o] of [["with other wallets", TWO], ["without", { buy: "0.05" }]]) test(`He looks at another page of the site while it launches, ${name}, and comes back when it is done: its card is there`, async () => {
  const C = await makeInk(); let h = await form(C, o); wallet.takes = 3_000;
  await press(h, LAUNCH); await until(() => asked("launchAt").length === 1, "the wallet is asked", 60_000); leave(h);
  await until(() => C.launches().length === 1, "it launches", 60_000); await pause(30_000);
  assert.equal(asked("send").length, 0, "a page that nobody sees asks for nothing");
  h = await page(); await isCard(h); await pause(2_000);
  if (o.legs) { await press(h, "data-ink-send-retry"); await until(() => at(h, "data-ink-sent"), () => text(h).slice(0, 400), 60_000); assert.deepEqual(shares(C), [1, 1]); }
});
for (const ms of [500, 2_100, 3_700]) test(`He looks at another page of the site while the wallet asks, comes back, and confirms the launch ${ms} ms after a look`, async () => {
  const C = await makeInk(), block = setInterval(() => C.land(), 50); let h = await form(C, { buy: "0.05" }), go = null;
  wallet.says = (q) => (q.name === "launchAt" && !go ? new Promise((yes) => { go = yes; }) : undefined);
  await press(h, LAUNCH); await until(() => go, "the wallet asks for the launch", 60_000); leave(h); await pause(1_500);
  h = await page(); await pause(4_000 + ms); go(); await until(() => C.launches().length === 1, "it launches", 60_000); await isCard(h); clearInterval(block);
});

test("He cancels the hand-over and sells a few of his own tokens: the others' shares are still theirs, and go out", async () => {
  const C = await makeInk(), h = await form(C, TWO); let no = true;
  wallet.says = (q) => { if (no && q.name === "approve" && C.launches().length) { no = false; throw refused(); } };
  await press(h, LAUNCH); await until(() => at(h, "data-ink-send-problem"), () => text(h).slice(0, 400), 90_000);
  const l = C.launches()[0]; C.setTok(ME, C.tok(ME, l.token) - 1_000n * E, l.token);
  await press(h, "data-ink-send-retry"); await until(() => at(h, "data-ink-sent"), () => text(h).slice(0, 400), 60_000);
  assert.equal(say(h, "data-ink-sent"), "Sent to 2 other wallets."); assert.deepEqual(shares(C), [1, 1]); assert.equal(kept("multisend"), 0);
});
test("He has sold what the others were to get: nothing is asked for, and it is said", async () => {
  const C = await makeInk(), h = await form(C, TWO); let no = true;
  wallet.says = (q) => { if (no && q.name === "approve" && C.launches().length) { no = false; throw refused(); } };
  await press(h, LAUNCH); await until(() => at(h, "data-ink-send-problem"), () => text(h).slice(0, 400), 90_000);
  C.setTok(ME, 10n * E, C.launches()[0].token); const n = wallet.asked.length;
  await press(h, "data-ink-send-retry"); await until(() => at(h, "data-ink-send-problem") && !at(h, "data-ink-send-retry"), () => text(h).slice(0, 400), 60_000);
  assert.equal(say(h, "data-ink-send-problem"), "The tokens for the other wallets are not in your wallet any more."); assert.equal(wallet.asked.length, n);
});

test("The wallet answers the hand-over with an error and sends it seconds later: the card finds it, and nothing is left on the Multisender", async () => {
  const C = await makeInk(), h = await form(C, TWO); let first = true;
  wallet.says = (q, send) => { if (q.name === "send" && first) { first = false; setTimeout(send, 12_000); throw new Error("The connection to the wallet was closed."); } };
  await press(h, LAUNCH); await until(() => at(h, "data-ink-send-problem"), () => text(h).slice(0, 400), 90_000); assert.deepEqual(shares(C), [0, 0]);
  await until(() => at(h, "data-ink-sent"), () => text(h).slice(0, 400), 90_000); assert.equal(at(h, "data-ink-send-retry"), undefined);
  assert.deepEqual(shares(C), [1, 1]); leave(h); const m = await multi(); assert.equal(lines(m), 0);
});
test("Reloaded while the wallet shows the hand-over, which he confirms then: the card says so, and nobody is paid again", async () => {
  const C = await makeInk(); let h = await form(C, TWO), confirm;
  wallet.says = (q, send) => { if (q.name === "send" && !confirm) { confirm = send; return new Promise(() => {}); } };
  await press(h, LAUNCH); await until(() => confirm, () => text(h).slice(0, 400), 90_000); await pause(1_000); leave(h); h = await page();
  await until(() => at(h, "data-ink-send-problem"), () => text(h).slice(0, 400), 60_000); confirm();
  await until(() => at(h, "data-ink-sent"), () => text(h).slice(0, 400), 90_000); leave(h);
  const m = await multi(); assert.equal(lines(m), 0); assert.deepEqual(shares(C), [1, 1]);
});
for (const same of [true, false]) test(`He opens the Multisender ${same ? "in place of the launch page" : "in a second tab"} while the hand-over waits for its approval: everybody is paid once`, async () => {
  locks(true); const C = await makeInk(), h = await form(C, TWO); let allow = null;
  wallet.says = (q) => (q.name === "approve" && C.launches().length && !allow ? new Promise((yes) => { allow = yes; }) : undefined);
  await press(h, LAUNCH); await until(() => allow, () => text(h).slice(0, 400), 90_000); await pause(1_000); if (same) leave(h);
  const m = await multi(); assert.equal(lines(m), 2); allow(); await pause(30_000);
  if (same) { assert.deepEqual(shares(C), [0, 0], "a page that was left asks for nothing more"); assert.equal(lines(m), 2); await sendAll(m); }
  else {
    await until(() => at(h, "data-ink-sent"), () => text(h).slice(0, 400), 60_000);
    window.dispatchEvent(Object.assign(new Event("storage"), { key: null })); // (as a browser tells its other tabs)
    await until(() => !lines(m), () => text(m).slice(-300), 60_000); assert.match(text(at(m, "data-ink-airdrop-done")), /to 2 wallets/);
  }
  assert.deepEqual(shares(C), [1, 1]);
});

test("A Safe names an id that is no transaction on Ink: the launch and its shares are known by what they leave there", async () => {
  const C = await makeInk(); wallet.by = who(77); let n = 0;
  C.fault = (m, _, P) => (low(P[0]) !== low(ME) ? undefined : m === "eth_getCode" ? { result: "0x6001" } : m === "eth_getTransactionCount" ? { result: "0x1" } : undefined);
  wallet.says = async (q, send) => { send(); await pause(500); return `0x${(++n).toString(16).padStart(2, "0")}${"5a".repeat(31)}`; };
  const h = await form(C, TWO); await press(h, LAUNCH); await until(() => at(h, "data-ink-sent"), () => text(h).slice(0, 600), 300_000);
  assert.equal(C.launches().length, 1); assert.match(text(h), new RegExp(C.launches()[0].token)); assert.deepEqual(shares(C), [1, 1]);
});

test("Launch another: an empty form after its own launch, and the form as it was left under one that was found", async () => {
  const C = await makeInk(); let h = await form(C, { buy: "" }), older = null;
  await press(h, LAUNCH); await isCard(h); await press(h, "data-ink-launch-another", 200);
  assert.equal(card(h), undefined); assert.equal(at(h, "data-ink-f", "name").props.value, ""); assert.equal(at(h, "data-ink-f", "symbol").props.value, ""); leave(h);
  h = await form(C, { buy: "" }); wallet.says = (q, send) => { if (q.name === "launchAt" && !older) { older = send; return new Promise(() => {}); } };
  await press(h, LAUNCH); await until(() => older, "the wallet shows the launch", 60_000); leave(h); h = await form(C, { buy: "" }); await type(h, "data-ink-f", "SECOND", "symbol");
  older(); await isCard(h); assert.match(text(h), /\$PROOF is live on Ink/); await press(h, "data-ink-launch-another", 200);
  assert.equal(at(h, "data-ink-f", "symbol").props.value, "SECOND"); assert.equal(alerts(h), "");
});
