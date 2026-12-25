// New wallets for the airdrop of a launch: components/inkpad/InkWalletMaker.tsx, lib/inkpad/{makeWallets,made}.ts, and the launch form
// that takes their addresses over. A key stays in the page that made it and in the file that is saved, a wallet nobody saved the key of
// gets on no list, and nobody but INK Launcher's own wallet is offered any of it. Every key here is made up on the spot.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, draw, end, files, leave, leaveAll, makeInk, ME, pause, press, privateKeyToAddress, say, setAccount, skip, store, text, type, until } = WORLD;

const DEV = "0xa6274c9b22C127143B201294EDdc51C344444444", OTHER = "0x00000000000000000000000000000000000000b2", PLACE = "ink:drop:made";
// (this document is the page's own: lib/inkpad/ownPage.ts looks once, when it is loaded)
let reloads = 0; window.location.pathname = "/launchpad/ink/wallets"; window.location.reload = () => { reloads++; };
beforeEach(() => WORLD.speed(30));
afterEach(async () => { WORLD.speed(60); setAccount(ME); await calm(); leaveAll(); store.clear(); await skip(120_000, 100); });
after(end);

const page = () => draw("components/inkpad/InkWalletMaker.tsx", "InkWalletMaker"), rows = (h) => { const l = at(h, "data-ink-maker-list"); return l ? all(l).filter((e) => e.type === "li").map((e) => /0x[0-9a-fA-F]{40}/.exec(text(e))[0]) : []; };
const make = async (h, n) => { await type(h, "data-ink-maker-many", String(n)); await press(h, "data-ink-maker-make"); await until(() => say(h, "data-ink-maker-made"), () => text(h).slice(0, 600), 60_000); return rows(h); };
const saved = () => { const [head, ...lines] = files.at(-1).text.split("\n"); return { head, name: files.at(-1).name, lines: lines.map((l) => l.split(",")) }; };
/** Everything a page of this browser can find: its stores, and what stands on the page. */
const about = (h) => `${JSON.stringify([...store])} ${text(h)} ${JSON.stringify(all(h).map((e) => Object.entries(e.props ?? {}).filter(([, v]) => typeof v === "string")))}`;

test("nobody but INK Launcher's own wallet is offered it: not the page, not the way to it on the launch form", async () => {
  await makeInk(); setAccount(OTHER); const h = await page(); assert.equal(say(h, "data-ink-maker-off"), "This page works with INK Launcher's own wallet only."); assert.equal(at(h, "data-ink-maker-many"), undefined); assert.equal(at(h, "data-ink-maker-make"), undefined);
  setAccount(undefined); await pause(50); assert.equal(at(h, "data-ink-maker"), undefined, "nor anybody who is not connected"); assert.equal(at(h, "data-ink-maker-off"), undefined); leave(h);
  setAccount(OTHER); const f = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"); assert.ok(at(f, "data-ink-drop-list")); assert.equal(at(f, "data-ink-drop-make"), undefined);
  // (and wallets that wait for the owner stay where they are)
  store.set(PLACE, JSON.stringify({ owner: DEV.toLowerCase(), at: Date.now(), wallets: [OTHER] })); window.dispatchEvent(new Event("storage")); await pause(50); assert.equal(at(f, "data-ink-drop-list").props.value, ""); assert.ok(store.has(PLACE));
  setAccount(DEV); await until(() => at(f, "data-ink-drop-make"), "the owner's wallet is shown the way"); const a = at(f, "data-ink-drop-make"); assert.match(a.props.href, /\/ink\/wallets$/); assert.deepEqual([a.props.target, a.props.rel], ["_blank", "noopener"]); assert.equal(at(f, "data-ink-drop-list").props.value, OTHER);
  assert.equal(reloads, 0);
});

test("the wallets are made with their keys, the file has each beside its own, and no key is anywhere else", async () => {
  await makeInk(); setAccount(DEV); const h = await page(), n = files.length; for (const [v, ok] of [["0", false], ["501", false], ["", false], ["500", true], ["20", true]]) { await type(h, "data-ink-maker-many", v); assert.equal(!at(h, "data-ink-maker-make").props.disabled, ok, v || "nothing"); }
  const ws = await make(h, 40); assert.equal(ws.length, 40); assert.equal(new Set(ws).size, 40); assert.equal(say(h, "data-ink-maker-made"), "40 wallets, ready"); assert.equal(files.length, n, "nothing is saved by itself");
  const add = () => at(h, "data-ink-maker-give"); assert.equal(add().props.disabled, true); assert.equal(text(add()), "Save the keys first"); assert.equal(at(h, "data-ink-maker-addresses"), undefined, "nor are the addresses given out before that");
  await press(h, "data-ink-maker-save", 50); const f = saved(); assert.equal(f.head, "address,private_key"); assert.equal(f.name, "ink-wallets-40.csv"); assert.deepEqual(f.lines.map((l) => l[0]), ws);
  for (const [a, k] of f.lines) { assert.match(k, /^0x[0-9a-f]{64}$/); assert.equal(privateKeyToAddress(k), a); }
  // the Bundler's import box reads it
  const { inkKeysIn, inkOwnRead } = await app("lib/inkpad/ownWallets.ts"), back = await inkOwnRead(inkKeysIn(files.at(-1).text), DEV); assert.deepEqual([back.wallets.map((w) => w.address), back.broken, back.other, back.self], [ws, [], [], false]);
  assert.equal(add().props.disabled, false); assert.equal(text(add()), "I have the file: add 40 wallets to the airdrop"); await press(h, "data-ink-maker-give", 50); assert.deepEqual(JSON.parse(store.get(PLACE)).wallets, ws);
  const seen = about(h).toLowerCase(); for (const [, k] of f.lines) assert.ok(!seen.includes(k.slice(2, 22)) && !seen.includes(k.slice(-20)), "a key is on the page or in a store");
  assert.match(say(h, "data-ink-maker-notice"), /^These will be your own wallets, not other holders, and everybody can see on Ink who paid them\. Checkers such as Codex can flag a token that one person holds in many wallets\. pump\.fun then hides it and stops buys there\.$/);
});

test("the launch form in the other tab takes the addresses over, once, beside what stands there; the page says so", async () => {
  await makeInk(); setAccount(DEV); const f = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"), list = () => at(f, "data-ink-drop-list").props.value.split("\n").filter(Boolean), h = await page(); await type(f, "data-ink-drop-list", OTHER);
  const ws = await make(h, 3); await press(h, "data-ink-maker-save", 20); await press(h, "data-ink-maker-give", 20); assert.equal(at(h, "data-ink-maker-given").props["data-ink-maker-given"], "waits"); assert.equal(say(h, "data-ink-maker-given"), "3 wallets ready for the airdrop on the launch page.");
  window.dispatchEvent(new Event("storage")); await pause(50); assert.deepEqual(list(), [OTHER, ...ws]); assert.equal(say(f, "data-ink-drop-brought"), "3 wallets added."); assert.ok(!store.has(PLACE));
  window.dispatchEvent(new Event("storage")); await pause(50); assert.equal(say(h, "data-ink-maker-given"), "3 wallets added to the airdrop in your other tab."); assert.deepEqual(list(), [OTHER, ...ws], "and not a second time");
  assert.match(say(f, "data-ink-group"), /^If these wallets are your own, checkers such as Codex can flag the token\./);
  // a launch form that is opened later finds them too
  leave(f); const two = await make(h, 2); await press(h, "data-ink-maker-save", 20); await press(h, "data-ink-maker-give", 20);
  const g = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"); await until(() => at(g, "data-ink-drop-list")?.props.value === two.join("\n"), () => at(g, "data-ink-drop-list")?.props.value, 20_000); assert.ok(!store.has(PLACE)); leave(g);
});

test("the keys can be copied where no file can be saved, and the clipboard emptied again; a browser that refuses is said to", async () => {
  await makeInk(); setAccount(DEV); let clip = "", shut = false; Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { if (shut) throw new Error("no"); clip = t; } } });
  try {
    const h = await page(), ws = await make(h, 2); await press(h, "data-ink-maker-copy", 50); const [head, ...lines] = clip.split("\n"); assert.equal(head, "address,private_key"); assert.deepEqual(lines.map((l) => l.split(",")[0]), ws); for (const l of lines) assert.equal(privateKeyToAddress(l.split(",")[1]), l.split(",")[0]);
    assert.equal(at(h, "data-ink-maker-give").props.disabled, false); await press(h, "data-ink-maker-clear", 50); assert.equal(clip, ""); assert.equal(at(h, "data-ink-maker-clear"), undefined); assert.equal(at(h, "data-ink-maker-give").props.disabled, false, "they were somewhere, and the owner says where");
    await press(h, "data-ink-maker-addresses", 50); assert.equal(clip, ws.join("\n")); assert.equal(say(h, "data-ink-maker-said"), "Copied 2 addresses.");
    // refused: the keys count as nowhere
    const make3 = await make(h, 3); shut = true; const was = document.createElement; document.createElement = () => ({ style: {}, focus() {}, setSelectionRange() {}, remove() {}, click() {} }); document.body = { append() {} }; document.execCommand = () => false;
    try { await press(h, "data-ink-maker-copy", 50); } finally { document.createElement = was; delete document.body; delete document.execCommand; } assert.equal(make3.length, 3); assert.equal(say(h, "data-ink-maker-said"), "Your browser did not allow it. Save the file instead."); assert.equal(at(h, "data-ink-maker-give").props.disabled, true);
  } finally { delete globalThis.navigator.clipboard; }
});

test("keys that were only on the clipboard are not taken for saved once something else was copied: not before the wallets go on the list, nor after", async () => {
  await makeInk(); setAccount(DEV); let clip = ""; Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { clip = t; } } });
  const closing = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; }, GONE = "Copied 2 addresses. The keys are not on your clipboard any more: save them now.", MIN = 60_000;
  try {
    const h = await page(), give = () => at(h, "data-ink-maker-give"), one = await make(h, 2);
    await press(h, "data-ink-maker-copy", 50); assert.equal(text(give()), "I saved the keys: add 2 wallets to the airdrop"); await press(h, "data-ink-maker-addresses", 50); assert.equal(clip, one.join("\n")); assert.equal(say(h, "data-ink-maker-said"), GONE);
    assert.equal(give().props.disabled, true); assert.equal(text(give()), "Save the keys first"); assert.equal(at(h, "data-ink-maker-clear"), undefined, "nothing of theirs is on it"); assert.equal(closing(), true); assert.ok(!store.has(PLACE));
    // in a file they stay saved, whatever is copied then
    await press(h, "data-ink-maker-save", 50); await press(h, "data-ink-maker-copy", 50); await press(h, "data-ink-maker-addresses", 50); assert.equal(say(h, "data-ink-maker-said"), "Copied 2 addresses."); assert.equal(give().props.disabled, false);
    // they are on the airdrop's list already, and then nowhere but on this page: it lets go of them neither by a press nor by itself
    const two = await make(h, 2); await press(h, "data-ink-maker-copy", 50); await press(h, "data-ink-maker-give", 50); assert.equal(closing(), false, "somebody said that they are safe"); await press(h, "data-ink-maker-addresses", 50); assert.equal(say(h, "data-ink-maker-said"), GONE); assert.equal(closing(), true);
    assert.equal(at(h, "data-ink-maker-make").props.disabled, true); assert.equal(text(at(h, "data-ink-maker-make")), "Save the keys first"); WORLD.speed(2_000); await pause(45 * MIN); WORLD.speed(30); assert.deepEqual(rows(h), two, "nobody was there for 45 minutes");
    await press(h, "data-ink-maker-save", 50); assert.deepEqual(saved().lines.map((l) => l[0]), two); assert.equal(closing(), false); assert.equal(at(h, "data-ink-maker-make").props.disabled, false);
  } finally { WORLD.speed(30); delete globalThis.navigator.clipboard; }
});

test("wallets that are made while the first ones still wait for the launch form come to them", async () => {
  const { inkGiveMade, inkTakeMade } = await app("lib/inkpad/made.ts"); store.clear();
  assert.ok(inkGiveMade(DEV, [OTHER])); assert.ok(inkGiveMade(DEV, [ME, OTHER])); assert.deepEqual(inkTakeMade(DEV), [OTHER, ME]); assert.deepEqual(inkTakeMade(DEV), []);
  inkGiveMade(ME, [OTHER]); inkGiveMade(DEV, [ME]); assert.deepEqual(inkTakeMade(DEV), [ME], "not another wallet's"); inkGiveMade(DEV, [OTHER]); await skip(61 * 60_000); inkGiveMade(DEV, [ME]); assert.deepEqual(inkTakeMade(DEV), [ME], "nor any that are an hour old"); store.set(PLACE, "{"); assert.ok(inkGiveMade(DEV, [ME])); assert.deepEqual(inkTakeMade(DEV), [ME]);
  await makeInk(); setAccount(DEV); const h = await page(), all = []; for (const n of [3, 2]) { all.push(...(await make(h, n))); await press(h, "data-ink-maker-save", 20); await press(h, "data-ink-maker-give", 20); }
  const f = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"); await until(() => at(f, "data-ink-drop-list")?.props.value === all.join("\n"), () => at(f, "data-ink-drop-list")?.props.value, 20_000); assert.equal(say(f, "data-ink-drop-brought"), "5 wallets added.");
});

test("handed over are addresses alone, to the wallet they were made for, and not for longer than an hour", async () => {
  const { inkGiveMade, inkMadeWaits, inkTakeMade } = await app("lib/inkpad/made.ts"), ws = [OTHER, ME]; store.clear();
  assert.deepEqual(inkTakeMade(DEV), []); assert.equal(inkMadeWaits(), false); assert.ok(inkGiveMade(DEV, ws)); assert.ok(inkMadeWaits()); assert.deepEqual(inkTakeMade(ME), [], "another wallet"); assert.deepEqual(inkTakeMade(DEV.toLowerCase()), ws); assert.deepEqual(inkTakeMade(DEV), [], "once");
  inkGiveMade(DEV, ws); await skip(61 * 60_000); assert.deepEqual(inkTakeMade(DEV), [], "an hour later"); assert.equal(inkMadeWaits(), false);
  for (const v of ["null", "{", "[]", JSON.stringify({ owner: DEV.toLowerCase(), at: Date.now(), wallets: "x" }), JSON.stringify({ owner: DEV.toLowerCase(), at: Date.now() + 9e6, wallets: ws })]) { store.set(PLACE, v); assert.deepEqual(inkTakeMade(DEV), [], v); }
  store.set(PLACE, JSON.stringify({ owner: DEV.toLowerCase(), at: Date.now(), wallets: [OTHER, "0x12", 7, null, `${ME} 5`, ME] })); assert.deepEqual(inkTakeMade(DEV), ws, "nothing but addresses");
});

test("the keys go with the page: when it is left, when another wallet is connected, and when nobody touches it for half an hour", async () => {
  await makeInk(); setAccount(DEV); const h = await page(), min = 60_000;
  await make(h, 2); window.dispatchEvent(new Event("pagehide")); await pause(50); assert.deepEqual(rows(h), []); assert.equal(say(h, "data-ink-maker-said"), "");
  await make(h, 2); setAccount(OTHER); await pause(50); setAccount(DEV); await pause(50); assert.deepEqual(rows(h), []);
  await make(h, 2); WORLD.speed(2_000); for (let i = 0; i < 3; i++) { await pause(12 * min); window.dispatchEvent(new Event("pointermove")); } assert.equal(rows(h).length, 2, "36 minutes, and somebody was there every twelve");
  await until(() => !rows(h).length, "they are cleared", 40 * min); assert.equal(say(h, "data-ink-maker-said"), "Cleared: nobody touched this page for 30 minutes.");
});

test("a page with keys asks before it closes, until somebody has said that they are safe: a file may not have come", async () => {
  await makeInk(); setAccount(DEV); const h = await page(), closing = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  assert.equal(closing(), false); await make(h, 2); assert.equal(closing(), true); await press(h, "data-ink-maker-save", 50); assert.equal(closing(), true); await press(h, "data-ink-maker-give", 50); assert.equal(closing(), false);
  await make(h, 3); assert.equal(closing(), true, "made anew"); assert.equal(rows(h).length, 3); assert.equal(at(h, "data-ink-maker-give").props.disabled, true);
});
