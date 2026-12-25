// The visitor's own wallets on the Bundler's page (components/inkpad/InkOwnWallets.tsx in components/bundle/MultiChainBundle.tsx):
// brought in by their keys, tied to the address that brought them in, and traded like the others. Played on the made-up Ink of
// inkpad-launchfix-world.mjs, where an account is a name: a key here is any 64 characters.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, draw, E, end, files, leave, leaveAll, makeInk, ME, pause, press, privateKeyToAddress, say, setAccount, skip, store, text, toasts, TOKEN, type, until, wallet } = WORLD;
const FEES = "0xa6274c9b22C127143B201294EDdc51C344444444";

beforeEach(() => WORLD.speed(30));
afterEach(async () => { WORLD.speed(60); setAccount(ME); await calm(); leaveAll(); await skip(120_000, 100); });
after(end);
const low = (a) => String(a).toLowerCase(), who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`;
const keyOf = (n) => `0x${n.toString(16).padStart(4, "0").repeat(16)}`, mine = (...n) => n.map(keyOf), names = (keys) => keys.map(privateKeyToAddress);
const signed = () => wallet.asked.filter((q) => q.name === "sign").length;

/** What the page keeps in its memory is gone, as after a reload. */
async function forget() { (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); (await app("lib/inkpad/bundleSeed.ts")).forgetInkSeeds(); (await app("lib/inkpad/ownWallets.ts")).forgetOwnWallets(); }
async function bundler(token = TOKEN) {
  await forget();
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: token, only: true });
  await until(() => button(h, "Unlock bundle wallets"), () => `the token is loaded: ${text(h).slice(0, 600)}`, 20_000);
  return h;
}
const free = (h, ms = 120_000) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, ms);
async function unlocked(h, n = 0) { if (n) await type(h, "Wallets", String(n)); await press(h, "Unlock bundle wallets"); await free(h, 60_000); return h; }
const listOf = (h) => { const l = at(h, "data-desk-wallets"); return l ? all(l).filter((e) => e.type === "a").map((e) => e.props.href.split("/").at(-1)) : []; };
const marked = (h) => all(h).filter((e) => e.props?.["data-desk-own"] !== undefined).length;
const results = (h) => all(h).filter((e) => e.props?.["data-leg"] !== undefined).map(text);
/** Opens the field, puts the text in, and presses the button that says how many there are. */
async function bring(h, t) {
  if (!at(h, "data-ink-own-keys")) await press(h, "data-ink-own-open", 20);
  await type(h, "data-ink-own-keys", t); await press(h, "data-ink-own-go", 50);
  await until(() => at(h, "data-ink-own-said"), () => `what became of it: ${text(h).slice(0, 900)}`, 60_000);
}
/** (the first buy of a token with several wallets is asked about and pressed once more: lib/inkpad/groupBuy.ts) */
async function goBuy(h) { await press(h, "Buy", 200); await free(h); await anyway(h, /^Buy anyway/); }
/** (a trade that is asked about first: the second press, and not the second half of a double tap) */
async function anyway(h, says) { if (!button(h, says)) return; await pause(900); await press(h, says, 200); await free(h); }
async function buy(h, eth) { if (!at(h, "Buy per wallet")) await press(h, "Same amount", 50); await type(h, "Buy per wallet", eth); await goBuy(h); }
async function sell(h, pct = 100) { await type(h, "Sell portion", String(pct)); await press(h, "Sell", 200); await free(h); await anyway(h, /^Sell (anyway|from all)/); }
const fill = async (C, h, ws, eth, tokens = 0n) => { for (const w of ws) { C.setEth(w, eth); C.setTok(w, tokens); } await press(h, "Refresh"); await pause(300); await free(h); };

test("wallets brought in before anything was unlocked: the desk opens with just these, and they buy, sell and are swept like the others", async () => {
  const C = await makeInk(), keys = mine(0xa1, 0xb2, 0xc3), h = await bundler(), n = signed(); C.setEth(ME, 10n * E);
  await press(h, "data-ink-own-open", 20); await type(h, "data-ink-own-keys", keys.join("\n")); assert.equal(text(at(h, "data-ink-own-go")), "Import 3 wallets");
  await press(h, "data-ink-own-go", 50); await until(() => listOf(h).length, () => text(h).slice(-600), 60_000); await free(h);
  assert.equal(signed() - n, 2, "the first time in a browser it signs twice, as for the other wallets"); assert.deepEqual(listOf(h), names(keys)); assert.equal(marked(h), 3); assert.equal(say(h, "data-ink-own-said"), "3 wallets imported.");
  assert.equal(at(h, "data-ink-own-keys"), undefined, "the field is closed, and nothing waits in it when it opens again"); await press(h, "data-ink-own-open", 20); assert.equal(at(h, "data-ink-own-keys").props.value, ""); assert.equal(at(h, "data-ink-own-held"), undefined); await press(h, "data-ink-own-open", 20);
  const ws = listOf(h), fees = C.eth(FEES); await fill(C, h, ws, E / 2n);
  await buy(h, "0.1"); assert.deepEqual(ws.map((w) => C.tok(w) / E), ws.map(() => 99_000n), results(h).join(" / ")); assert.equal(C.eth(FEES) - fees, 3n * (E / 1_000n), "1%, as for every wallet of a bundle");
  await sell(h, 50); assert.deepEqual(ws.map((w) => C.tok(w) / E), ws.map(() => 49_500n), results(h).join(" / ")); await calm(); assert.deepEqual([...new Set(C.sent.map((t) => low(t.from)))].sort(), ws.map(low).sort(), "each pays and signs for itself");
  await press(h, "Sweep", 200); await free(h); assert.ok(ws.every((w) => C.tok(w) === 0n), results(h).join(" / ")); assert.equal(C.tok(ME) / E, 148_500n); assert.ok(C.eth(ME) > 11n * E);
});

test("tied to the address: after a reload its one signature opens them, another address is not told of them, and the first gets them back", async () => {
  const C = await makeInk(), keys = mine(0xd4, 0xe5); let h = await bundler(); await bring(h, keys.join(" ")); await free(h); leave(h);
  for (const k of keys) assert.ok(![...store.values()].join(" ").toLowerCase().includes(k.slice(2)), "no key stands in the browser's store");
  h = await bundler(); let n = signed(); await unlocked(h); assert.equal(signed() - n, 1); assert.deepEqual(listOf(h), names(keys)); assert.equal(marked(h), 2);
  setAccount(who(9)); await pause(500); assert.equal(marked(h), 0); assert.deepEqual(listOf(h), []); assert.equal(at(h, "data-ink-own-use"), undefined); assert.ok(button(h, "Unlock bundle wallets"));
  await unlocked(h, 2); assert.equal(listOf(h).filter((a) => names(keys).includes(a)).length, 0); assert.equal(at(h, "data-ink-own-use"), undefined); await press(h, "data-ink-own-open", 20); assert.match(say(h, "data-ink-own-box"), /Tied to 0x5eed…0009/); assert.equal(at(h, "data-ink-own-forget"), undefined);
  setAccount(ME); await pause(500); n = signed(); await unlocked(h); assert.deepEqual(listOf(h), names(keys)); assert.equal(C.sent.length, 0);
});

test("on another token's desk they are offered, and come with one press", async () => {
  const C = await makeInk(), T = who(500), keys = mine(0xf6, 0x17), was = C.pad.getLaunch; C.token(T, { symbol: "bend" }); C.pad.getLaunch = ([t], x) => (low(t) === T ? { ...C.row, mode: 1 } : was([t], x));
  let h = await bundler(); await bring(h, keys.join("\n")); await free(h); leave(h);
  h = await bundler(T); assert.equal(text(at(h, "data-ink-own-use")), "Use your 2 imported wallets"); await unlocked(h, 3); assert.equal(listOf(h).length, 3); assert.equal(marked(h), 0); const numbered = listOf(h);
  await press(h, "data-ink-own-use", 50); await until(() => listOf(h).length === 5, () => text(h).slice(0, 900), 30_000); await free(h);
  assert.deepEqual(listOf(h), [...numbered, ...names(keys)]); assert.equal(say(h, "data-ink-own-said"), "2 wallets added."); assert.equal(at(h, "data-ink-own-use"), undefined);
  await press(h, "Imported"); await pause(30); assert.match(text(h), /2 of 5 picked/);
});

test("the numbered wallets' own file, brought back: nothing is listed twice", async () => {
  await makeInk(); const h = await unlocked(await bundler(), 3), ws = listOf(h), n = files.length; await press(h, "Export keys", 20); await until(() => button(h, "Save the keys"), "the signature", 20_000); await press(h, "Save the keys"); await until(() => files.length > n, "the file", 20_000);
  await bring(h, files.at(-1).text); await free(h); assert.deepEqual(listOf(h), ws); assert.equal(say(h, "data-ink-own-said"), "3 were here already."); assert.equal(at(h, "data-ink-own-use"), undefined);
  await bring(h, [keyOf(0x28), files.at(-1).text].join("\n")); await free(h); assert.deepEqual(listOf(h), [...ws, privateKeyToAddress(keyOf(0x28))]); assert.equal(say(h, "data-ink-own-said"), "1 wallet imported. 3 were here already.");
  // put away, a wallet with two names is away under both
  all(h).filter((e) => e.type === "input" && e.props.type === "checkbox")[3].props.onChange(); await pause(20); await press(h, /^Archive \d* ?selected$/); await free(h); assert.deepEqual(listOf(h), ws);
  await bring(h, keyOf(0x28)); await free(h); assert.equal(listOf(h).length, 4, "brought in again it is back");
});

test("forgetting asks once more, says what they hold, and takes them off every list; the numbered ones stay", async () => {
  const C = await makeInk(), keys = mine(0x39, 0x4a), h = await unlocked(await bundler(), 2), ws = listOf(h); await bring(h, keys.join("\n")); await free(h); await fill(C, h, names(keys), E / 4n, 1_000n * E);
  await press(h, "data-ink-own-open", 20); assert.equal(text(at(h, "data-ink-own-forget")), "Forget all 2 imported"); await press(h, "data-ink-own-forget", 20);
  assert.equal(say(h, "data-ink-own-sure"), "Their keys leave this browser. They hold 0.5 ETH and 2,000 $launcher."); assert.equal(listOf(h).length, 4, "nothing has happened yet");
  await until(() => text(at(h, "data-ink-own-forget")) !== "Yes, forget", "after a while it asks from the start", 15_000);
  // only the picked one
  all(h).filter((e) => e.type === "input" && e.props.type === "checkbox")[2].props.onChange(); await pause(20); assert.equal(text(at(h, "data-ink-own-forget")), "Forget the 1 picked"); await press(h, "data-ink-own-forget", 20); assert.match(say(h, "data-ink-own-sure"), /^Its key leaves this browser\. It holds 0\.25 ETH and 1,000 \$launcher\.$/);
  await press(h, "data-ink-own-forget", 50); await free(h); assert.deepEqual(listOf(h), [...ws, privateKeyToAddress(keys[1])]); assert.equal(say(h, "data-ink-own-said"), "1 wallet forgotten.");
  if (!at(h, "data-ink-own-forget")) await press(h, "data-ink-own-open", 20); assert.equal(text(at(h, "data-ink-own-forget")), "Forget the imported one"); await press(h, "data-ink-own-forget", 20); await press(h, "data-ink-own-forget", 50); await free(h);
  assert.deepEqual(listOf(h), ws); assert.ok(![...store.keys()].some((k) => k.startsWith("ink:bundle:own"))); assert.equal(C.eth(privateKeyToAddress(keys[0])), E / 4n, "what they hold stays where it is");
});

test("a browser that has lost the keys but not the list: the desk opens, says so, and takes them once more", async () => {
  await makeInk(); const keys = mine(0x5b, 0x6c); let h = await bundler(); await bring(h, keys.join("\n")); await free(h); leave(h);
  store.delete([...store.keys()].find((k) => k.startsWith("ink:bundle:own")));
  h = await unlocked(await bundler(), 2); assert.equal(listOf(h).length, 2, "numbered ones, so that there is a desk"); assert.equal(marked(h), 0); assert.match(say(h, "data-ink-own-lost"), /^2 imported wallets on this list have no key in this browser\. Import them once more\./);
  await bring(h, keys[0]); await free(h); assert.equal(at(h, "data-ink-own-lost").props["data-ink-own-lost"], 1); assert.ok(listOf(h).includes(privateKeyToAddress(keys[0])));
  await press(h, "Put it away"); await free(h); assert.equal(at(h, "data-ink-own-lost"), undefined); await press(h, "data-desk-archived"); await until(() => /imported/.test(say(h, "data-desk-archive")), () => text(h).slice(0, 900), 20_000);
  assert.match(say(h, "data-desk-archive").toLowerCase(), new RegExp(low(privateKeyToAddress(keys[1])).slice(0, 6)), "its address is still there to see");
});

test("what cannot be taken is said at the field: a phrase does not stay in it, and the connected wallet is not one of its own bundle", async () => {
  await makeInk(); const h = await unlocked(await bundler(), 1), n = signed(), field = () => at(h, "data-ink-own-keys").props.value; await press(h, "data-ink-own-open", 20);
  await type(h, "data-ink-own-keys", "abandon ability able about above absent absorb abstract absurd abuse access accident"); assert.equal(field(), ""); assert.match(say(h, "data-ink-own-no"), /^Recovery phrases are not taken here/); assert.ok(at(h, "data-ink-own-go").props.disabled);
  await type(h, "data-ink-own-keys", who(3)); assert.match(say(h, "data-ink-own-no"), /^These are addresses/); await type(h, "data-ink-own-keys", keyOf(7).slice(0, 60)); assert.match(say(h, "data-ink-own-no"), /^Line 1: not a private key/);
  setAccount(privateKeyToAddress(keyOf(0x7d))); await pause(300); await unlocked(h, 1); await press(h, "data-ink-own-open", 20).catch(() => {}); if (!at(h, "data-ink-own-keys")) await press(h, "data-ink-own-open", 20); assert.equal(field(), "", "what was typed for one address is not another one's"); assert.equal(at(h, "data-ink-own-held"), undefined);
  await type(h, "data-ink-own-keys", keyOf(0x7d)); await press(h, "data-ink-own-go", 50); await until(() => at(h, "data-ink-own-said"), "an answer", 20_000); assert.equal(say(h, "data-ink-own-said"), "The wallet you are connected with was left out."); assert.equal(listOf(h).length, 1); assert.equal(at(h, "data-ink-own-held").props["data-ink-own-held"], 1, "the key waits, to be put right"); await press(h, "data-ink-own-drop", 20); assert.equal(at(h, "data-ink-own-held"), undefined); assert.ok(signed() >= n);
});

test("refused in the wallet: nothing is imported, the keys wait, and the next press asks again", async () => {
  await makeInk(); const h = await bundler(), keys = mine(0x8e); wallet.sign = () => { throw WORLD.refused(); };
  try { await bring(h, keys[0]); assert.equal(at(h, "data-ink-own-said").props.role, "alert"); assert.deepEqual(listOf(h), []); assert.equal(at(h, "data-ink-own-keys").props.value, ""); assert.equal(say(h, "data-ink-own-held"), "1 key read, not saved yet.Clear"); assert.ok(![...store.keys()].some((k) => k.startsWith("ink:bundle:own"))); } finally { wallet.sign = null; }
  await press(h, "data-ink-own-go", 50); await until(() => listOf(h).length === 1, () => text(h).slice(-600), 60_000); assert.deepEqual(listOf(h), names(keys)); assert.deepEqual(toasts.filter((t) => t.includes(keys[0].slice(2, 20))), [], "no message has a key in it");
});

test("no key ever stands in the field: what is pasted, dropped, typed or read from a file waits in the page's memory, for a while", async () => {
  await makeInk(); const h = await bundler(), keys = mine(0x91, 0x92, 0x93, 0x94, 0x95), box = () => at(h, "data-ink-own-keys"), held = () => at(h, "data-ink-own-held")?.props["data-ink-own-held"] ?? 0, take = (t) => ({ prevented: 0, preventDefault() { this.prevented++; }, clipboardData: { getData: () => t }, dataTransfer: { getData: () => t, files: [] } });
  await press(h, "data-ink-own-open", 20); let e = take(`${keys[0]}\n${keys[1]}`); box().props.onPaste(e); await pause(20); assert.equal(e.prevented, 1, "the browser does not put it into the field"); assert.equal(held(), 2); assert.equal(box().props.value, "");
  // more of them, some again, and a line that is none
  e = take([keys[1], keys[4].slice(0, 60), keys[2]].join("\n")); box().props.onPaste(e); await pause(20); assert.equal(held(), 3); assert.equal(say(h, "data-ink-own-no"), "Line 2: not a private key."); assert.equal(text(at(h, "data-ink-own-go")), "Import 3 wallets");
  e = take(keys[3]); box().props.onDrop(e); await pause(20); assert.equal(e.prevented, 1); assert.equal(held(), 4); assert.equal(at(h, "data-ink-own-no"), undefined);
  // typed by hand: it stands there until it is whole, and no longer
  for (const i of [1, 2, 20, 40, 60, 63, 64, 65, 66]) { await type(h, "data-ink-own-keys", keys[4].slice(0, i)); assert.equal(box().props.value, i < 66 ? keys[4].slice(0, i) : ""); } assert.equal(held(), 5);
  await press(h, "data-ink-own-drop", 20); assert.equal(held(), 0); assert.ok(at(h, "data-ink-own-go").props.disabled);
  // closed: gone
  box().props.onPaste(take(keys[0])); await pause(20); assert.equal(held(), 1); await press(h, "data-ink-own-open", 20); await press(h, "data-ink-own-open", 20); assert.equal(held(), 0);
  // a file, and ten minutes without an import
  at(h, "data-ink-own-file").props.onChange({ target: { files: [new Blob([keys.slice(0, 2).join("\n")])], value: "x" } }); await until(() => held() === 2, "the file is read", 5_000); await until(() => !held(), "they are let go of", 700_000);
  assert.ok(![...store.values()].join(" ").includes("0091".repeat(3))); assert.deepEqual(toasts.filter((t) => /0091|0092/.test(t)), []);
});

test("after an import the page offers to empty the clipboard, or says that the file still has the keys", async () => {
  const C = await makeInk(), h = await bundler(), put = []; assert.ok(C); let refuse = false; Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { if (refuse) throw new Error("NotAllowedError"); put.push(t); } } });
  const left = () => at(h, "data-ink-own-left")?.props["data-ink-own-left"], file = (k) => ({ target: { files: [new Blob([k])], value: "x" } });
  await bring(h, keyOf(0xa1)); await free(h); assert.equal(left(), "clip"); assert.equal(say(h, "data-ink-own-left"), "Clear the clipboardThe keys you copied are still in it."); assert.deepEqual(put, [], "never by itself"); await press(h, "data-ink-own-clip", 50); assert.deepEqual(put, [""]); assert.equal(left(), "gone");
  await bring(h, keyOf(0xa2)); await free(h); refuse = true; await press(h, "data-ink-own-clip", 50); assert.equal(left(), "stays"); assert.match(say(h, "data-ink-own-left"), /Copy any other text instead\./);
  await press(h, "data-ink-own-open", 20); at(h, "data-ink-own-file").props.onChange(file(keyOf(0xa3))); await until(() => at(h, "data-ink-own-held"), "the file is read", 5_000); assert.equal(left(), undefined); await press(h, "data-ink-own-go", 50); await until(() => left(), "said", 30_000); await free(h);
  assert.equal(say(h, "data-ink-own-left"), "The file still has the keys in it. Keep it somewhere safe."); assert.deepEqual(listOf(h), names(mine(0xa1, 0xa2, 0xa3)));
});

test("without a wallet, and with the earlier wallets, nothing can be imported", async () => {
  await makeInk(); setAccount(undefined); const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => at(h, "data-ink-own-open"), () => text(h).slice(0, 500), 20_000); await press(h, "data-ink-own-open", 20); assert.match(say(h, "data-ink-own"), /Connect your wallet first\./); assert.equal(at(h, "data-ink-own-keys"), undefined);
  setAccount(ME); await pause(200); assert.ok(at(h, "data-ink-own-keys")); leave(h); window.location.search = "?old=1";
  try { const o = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true }); await until(() => button(o, "Unlock bundle wallets") && button(o, "Earlier wallets"), () => text(o).slice(0, 500), 20_000); assert.equal(at(o, "data-ink-own"), undefined); } finally { window.location.search = ""; }
});
