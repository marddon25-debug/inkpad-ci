// A wallet's private key must not leave the browser by a wrong paste, an open page or a strange script: lib/inkpad/secrets.ts,
// components/inkpad/InkKeyGuard.tsx, lib/inkpad/ownPage.ts, the Bundler's token field, "Lock" and "Export keys"
// (components/bundle/MultiChainBundle.tsx), the reports of errors and the search. (Where the Bundler's page may
// send to: scripts/inkpad-numbers.test.mjs. The import box: scripts/inkpad-own-desk.test.mjs. The bridge's list:
// scripts/inkpad-second-bridge.test.mjs.) Every key here is made up on the spot.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, beforeEach, test } from "node:test";
import { getAddress } from "viem";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, draw, end, files, leave, leaveAll, makeInk, ME, pause, press, say, setAccount, skip, store, text, toasts, TOKEN, type, until, wallet } = WORLD;

beforeEach(() => WORLD.speed(30));
afterEach(async () => { WORLD.speed(60); setAccount(ME); await calm(); leaveAll(); await skip(120_000, 100); });
after(end);
const S = await app("lib/inkpad/secrets.ts"), hex = () => randomBytes(32).toString("hex").replace(/^0/, "7"), WORDS = "abandon ability able about above absent absorb abstract absurd abuse access accident";
const signed = () => wallet.asked.filter((q) => q.name === "sign").length;
/** No piece of the key that anybody could begin with: twelve signs in a row. */
const clean = (t, k) => { for (let i = 0; i + 12 <= k.length; i++) if (String(t).toLowerCase().includes(k.slice(i, i + 12))) return false; return true; };

test("a key is known however it is written, and nothing else is taken for one", () => {
  const k = hex(), sol = "5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe6E3AgLr5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR";
  for (const t of [k, `0x${k}`, `0X${k.toUpperCase()}`, `  ${k}\n`, `PRIVATE_KEY=0x${k}`, `"${k}"`, `${TOKEN},0x${k}`, `Wallet 1: 0x${k}.`, `0x${k.slice(0, 60)}`, `${k.slice(0, 30)}\u200b${k.slice(30)}`, JSON.stringify({ key: `0x${k}` }), sol.slice(0, 88), "5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe6E3AgLr"]) assert.ok(S.inkHasKey(t), t.replace(/[0-9a-fA-F]{12,}/g, "#"));
  for (const t of ["", TOKEN, `0x${"0".repeat(24)}${TOKEN.slice(2).slice(0, 16)}`, `https://explorer.inkonchain.com/tx/0x${k}`, `dexscreener.com/ink/0x${k}`, "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", "1000000000000000000000000", "The first token of its kind, launched on Ink. 100% fair.", `${TOKEN} 1000\n${ME} 250.5`]) assert.ok(!S.inkHasKey(t), t);
  assert.equal(S.inkWithoutKeys(`${TOKEN},0x${k}`), `${TOKEN},`); assert.equal(S.inkWithoutKeys(`gm 0x${k} see /tx/0x${k}`), `gm  see /tx/0x${k}`); assert.equal(S.inkWithoutKeys(` ${TOKEN} `), ` ${TOKEN} `, "a text without one stays as it is");
});

test("a recovery phrase is known, and a sentence is not one", () => {
  for (const t of [WORDS, WORDS.toUpperCase(), WORDS.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n"), WORDS.replaceAll(" ", ", "), `${WORDS} ${WORDS}`]) assert.ok(S.inkIsPhrase(t), t);
  for (const t of ["", "ink", WORDS.split(" ").slice(1).join(" "), "launch your own token on the ink chain and trade it at once with everyone", `${WORDS}!`, `${TOKEN} ${WORDS}`]) assert.ok(!S.inkIsPhrase(t), t);
  assert.ok(S.inkIsSecret(WORDS) && S.inkIsSecret(hex()) && !S.inkIsSecret("0x12"));
});

// ── The guard of every field ────────────────────────────────────────────────────────────────────────────────────────
class Field { constructor(o = {}) { Object.assign(this, { tagName: "INPUT", type: "text", in: [], v: "" }, o); } get value() { return this.v; } set value(x) { this.v = String(x); this.set = true; } closest(s) { return this.in.includes(s) ? this : null; } }
globalThis.HTMLInputElement = Field; globalThis.HTMLTextAreaElement = Field;
/** Something happens to an element, as the page's document hears of it first. */
function happen(kind, target, o = {}) {
  const e = new Event(kind, { cancelable: o.cancelable ?? true, bubbles: true }); Object.defineProperty(e, "target", { value: target });
  if (o.text !== undefined) Object.defineProperty(e, kind === "drop" ? "dataTransfer" : "clipboardData", { value: { getData: () => o.text, files: [] } });
  for (const k of ["data", "button", "metaKey", "ctrlKey", "shiftKey", "altKey"]) Object.defineProperty(e, k, { value: o[k] ?? (k === "button" ? 0 : k === "data" ? null : false) });
  let heard = false; const later = () => { heard = true; }; document.addEventListener(kind, later, true); document.dispatchEvent(e); document.removeEventListener(kind, later, true);
  return { stopped: !heard, refused: e.defaultPrevented };
}

test("a key does not stay in any field but the import box, whichever way it gets there", async () => {
  const h = await draw("components/inkpad/InkKeyGuard.tsx", "InkKeyGuard"), k = hex(), LEFT = /^That looks like a private key, so it was left out\. Keys go only into the Bundler's import box\.$/; toasts.length = 0;
  // pasted and dropped: it never goes in, and nobody else on the page hears of it
  for (const kind of ["paste", "drop"]) for (const t of [`0x${k}`, k, `${TOKEN},0x${k}`]) assert.deepEqual(happen(kind, new Field(), { text: t }), { stopped: true, refused: true }, kind);
  assert.equal(toasts.length, 6); for (const t of toasts) assert.match(t, LEFT); toasts.length = 0;
  for (const t of [TOKEN, "launch", `https://explorer.inkonchain.com/tx/0x${k}`]) assert.deepEqual(happen("paste", new Field(), { text: t }), { stopped: false, refused: false });
  const own = new Field({ tagName: "TEXTAREA", in: ["[data-ink-own-keys]"], v: k }); for (const kind of ["paste", "drop", "input", "beforeinput"]) assert.deepEqual(happen(kind, own, { text: `0x${k}`, data: k }), { stopped: false, refused: false }, `the import box, ${kind}`); assert.equal(own.v, k);
  // typed or dictated: gone with the last sign of it, and the rest stays
  const f = new Field({ v: `ink ${k}` }); assert.deepEqual(happen("input", f), { stopped: false, refused: false }, "the page hears that the field changed"); assert.equal(f.v, "ink"); assert.match(toasts.pop(), LEFT); assert.equal(toasts.length, 0);
  const g = new Field({ v: "ink" }); happen("input", g); assert.ok(!g.set, "nothing is written into a field that has no key in it"); happen("input", { tagName: "DIV" }); happen("input", null);
  // a phone's keyboard puts in what was copied, into a field that takes 42 signs: what is left of the key would pass for an address
  assert.deepEqual(happen("beforeinput", new Field(), { data: `0x${k}` }), { stopped: true, refused: true }); assert.match(toasts.pop(), LEFT);
  const cut = new Field({ v: "0x" }); assert.deepEqual(happen("beforeinput", cut, { data: `0x${k}`, cancelable: false }), { stopped: false, refused: false }); cut.v = `0x${k.slice(0, 40)}`; assert.ok(!S.inkHasKey(cut.v)); happen("input", cut); assert.equal(cut.v, "0x"); assert.match(toasts.pop(), LEFT);
  happen("beforeinput", cut, { data: "a" }); cut.v = "0xa"; happen("input", cut); assert.equal(cut.v, "0xa"); assert.equal(toasts.length, 0);
  // a recovery phrase as well; a token's description may be a dozen short words
  assert.deepEqual(happen("paste", new Field(), { text: WORDS }), { stopped: true, refused: true }); assert.match(toasts.pop(), /^That looks like a recovery phrase, so it was left out\. This site never needs one\.$/);
  const prose = new Field({ tagName: "TEXTAREA", in: ["[data-ink-prose]"] }); assert.ok(!happen("paste", prose, { text: WORDS }).refused); assert.ok(happen("paste", prose, { text: k }).refused); toasts.length = 0;
  leave(h); assert.deepEqual(happen("paste", new Field(), { text: k }), { stopped: false, refused: false }, "it goes with the page");
});

test("the Bundler, and the page that makes new wallets, are opened as documents of their own, and left as such", async () => {
  const went = [], L = window.location, A = (path, o = {}) => ({ tagName: "A", origin: "https://inklauncher.fun", pathname: path, href: `https://inklauncher.fun${path}`, target: "", hasAttribute: (x) => x === o.has, ...o, closest(s) { return s === "a[href]" ? this : null; } });
  L.assign = (to) => { went.push(to); }; L.pathname = "/launchpad/ink/tools"; let going = null; document.querySelector = (s) => (s === "[data-desk-sending]" ? going : null); toasts.length = 0;
  const h = await draw("components/inkpad/InkKeyGuard.tsx", "InkKeyGuard");
  assert.ok(!happen("click", A("/launchpad/ink/launch")).refused, "every other page follows inside the one that is open"); assert.deepEqual(went, []);
  assert.ok(happen("click", A("/launchpad/ink/bundle")).refused); assert.deepEqual(went.splice(0), ["https://inklauncher.fun/launchpad/ink/bundle"]);
  for (const [o, how] of [[{ ctrlKey: true }, "a new tab"], [{ metaKey: true }, "a new tab on a Mac"], [{ button: 1 }, "the middle button"]]) assert.ok(!happen("click", A("/launchpad/ink/bundle"), o).refused, how);
  for (const a of [A("/launchpad/ink/bundle", { target: "_blank" }), A("/launchpad/ink/bundle", { has: "download" }), A("/launchpad/ink/bundle", { origin: "https://example.org" })]) assert.ok(!happen("click", a).refused);
  assert.ok(happen("click", A("/launchpad/ink/wallets")).refused); assert.deepEqual(went.splice(0), ["https://inklauncher.fun/launchpad/ink/wallets"]); assert.ok(!happen("click", A("/launchpad/ink/wallets", { target: "_blank" })).refused, "the launch form's way there: a tab of its own");
  L.pathname = "/launchpad/ink/bundle"; assert.ok(!happen("click", A("/launchpad/ink/bundle")).refused, "another token, or the earlier wallets: the same page"); assert.deepEqual(went, []);
  // what is still being sent is not cut off by one press
  L.pathname = "/launchpad/ink/tools"; going = { gone: 0, removeAttribute() { this.gone++; going = null; } }; const was = going;
  assert.deepEqual(happen("click", A("/launchpad/ink/bundle")), { stopped: true, refused: true }); assert.deepEqual(went, []); assert.deepEqual(toasts.splice(0), ["Your transactions are still being sent. Press again to leave."]);
  happen("click", A("/launchpad/ink/bundle")); assert.equal(went.length, 1); assert.equal(was.gone, 1, "and the browser does not ask a second time"); leave(h);
  // which links are loaded whole, seen from a document that is the Bundler's own
  const P = await app("lib/inkpad/ownPage.ts"); L.pathname = "/launchpad/ink/bundle"; const own = await app("lib/inkpad/ownPage.ts?desk");
  assert.deepEqual([P.inkDeskLoaded(), own.inkDeskLoaded(), own.isInkDesk("/ink/bundle/"), own.isInkDesk("/launchpad/ink/bundles"), own.isInkDesk("/launchpad/ink")], [false, true, true, false, false]);
  L.pathname = "/launchpad/ink/wallets"; const made = await app("lib/inkpad/ownPage.ts?made"); assert.deepEqual([made.inkDeskLoaded(), made.isInkDesk("/ink/wallets"), made.isInkDesk("/launchpad/ink/wallets/"), made.isInkDesk("/launchpad/ink/wallet"), made.isInkDesk("/wallets")], [true, true, true, false, false]);
  assert.deepEqual([made.inkWhole("/launchpad/ink/wallets", "/launchpad/ink/launch"), made.inkWhole("/launchpad/ink/wallets", "/launchpad/ink/bundle"), P.inkWhole("/launchpad/ink/launch", "/launchpad/ink/wallets")], [true, true, true]);
  assert.deepEqual([own.inkWhole("/launchpad/ink/bundle", "/launchpad/ink"), own.inkWhole("/launchpad/ink/bundle", "/launchpad/ink/bundle"), P.inkWhole("/launchpad/ink", "/launchpad/ink/bundle"), P.inkWhole("/launchpad/ink", "/launchpad/ink/launch")], [true, false, true, false]);
  delete L.pathname; delete L.assign; delete document.querySelector;
});

test("while wallets still send, the menu's own \"Bundler\" and \"Back\" take the desk away on the second press only, and cut it off then", async () => {
  const WAIT = "Your transactions are still being sent. Press again to leave.", SITE = "https://inklauncher.fun", at = "/launchpad/ink/bundle", L = window.location, was = { ...L }, did = [];
  const go = (search) => { L.pathname = at; L.search = search; L.href = `${SITE}${at}${search}`; }, A = (search) => ({ tagName: "A", origin: SITE, pathname: at, search, href: `${SITE}${at}${search}`, target: "", hasAttribute: () => false, closest(s) { return s === "a[href]" ? this : null; } });
  let going = null; const send = () => (going = { removeAttribute() { did.push("cut"); going = null; } }); document.querySelector = (s) => (s === "[data-desk-sending]" ? going : null);
  L.assign = (to) => did.push(`to ${to}`); L.reload = () => did.push("reload"); const state = { __NA: true, n: 7 }, H = globalThis.window.history; globalThis.window.history = { state, pushState: (s, _, to) => { did.push(`push ${to}`); assert.equal(s, state, "the desk's own place in the history"); L.href = to; L.search = new URL(to).search; } };
  const later = Date.now, clock = (ms) => { Date.now = () => later() + ms; }; toasts.length = 0; go(`?token=${TOKEN}`);
  const h = await draw("components/inkpad/InkKeyGuard.tsx", "InkKeyGuard"), page = { tagName: "BUTTON", closest: () => null };
  /** the browser has gone back already when the page hears of it */
  const back = (to) => { const e = new Event("popstate"); let heard = false; const hear = () => { heard = true; }; window.addEventListener("popstate", hear); go(to); window.dispatchEvent(e); window.removeEventListener("popstate", hear); return heard; };
  try {
    // nothing is being sent: the page's own business
    happen("click", page); assert.ok(!happen("click", A("")).refused); assert.ok(back(""), "Next hears of it"); assert.deepEqual([did, toasts], [[], []]);
    // the menu's "Bundler"
    go(`?token=${TOKEN}`); send(); happen("click", page);
    assert.ok(!happen("click", A(`?token=${TOKEN}`)).refused, "a link to the very desk that is open closes nothing");
    assert.deepEqual(happen("click", A("")), { stopped: true, refused: true }); assert.deepEqual(did, []); assert.deepEqual(toasts.splice(0), [WAIT]);
    assert.ok(happen("click", A("")).refused); assert.deepEqual(did.splice(0), ["cut", `to ${SITE}${at}`]);
    // "Back": the desk stays, and its address is back; a second one a moment later leaves
    clock(60_000); send(); happen("click", page); assert.ok(!back(""), "nobody else hears of it: the desk is not taken away"); assert.deepEqual(did.splice(0), [`push ${SITE}${at}?token=${TOKEN}`]); assert.equal(L.search, `?token=${TOKEN}`); assert.deepEqual(toasts.splice(0), [WAIT]);
    assert.ok(!back("")); assert.deepEqual(did.splice(0), ["cut", "reload"]); assert.deepEqual(toasts, []);
    // a jump inside the page ("Skip to content") is no leaving; and with the page the guard goes
    clock(120_000); go(`?token=${TOKEN}`); send(); happen("click", page); assert.ok(back(`?token=${TOKEN}`)); assert.deepEqual([did, toasts], [[], []]);
    leave(h); assert.ok(back("")); assert.deepEqual([did, toasts], [[], []]);
  } finally { Date.now = later; delete document.querySelector; if (H === undefined) delete globalThis.window.history; else globalThis.window.history = H; for (const k of Object.keys(L)) if (!(k in was)) delete L[k]; Object.assign(L, was); }
});

// ── The Bundler ─────────────────────────────────────────────────────────────────────────────────────────────────────
async function forget() { (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); (await app("lib/inkpad/bundleSeed.ts")).forgetInkSeeds(); (await app("lib/inkpad/ownWallets.ts")).forgetOwnWallets(); }
const free = (h, ms = 60_000) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, ms);
async function desk(n = 2) {
  await forget(); const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => button(h, "Unlock bundle wallets"), () => text(h).slice(0, 600), 20_000); await type(h, "Wallets", String(n)); await press(h, "Unlock bundle wallets"); await free(h); return h;
}
const listOf = (h) => { const l = at(h, "data-desk-wallets"); return l ? all(l).filter((e) => e.type === "a").map((e) => e.props.href.split("/").at(-1)) : []; };

test("a key in the Bundler's token field goes nowhere: no question to a node, no message with it, no report, and the field is empty", async () => {
  const C = await makeInk(), k = hex(), h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", only: true }), field = () => all(h).find((e) => e.type === "input" && /^Token address/.test(e.props.placeholder ?? "")); await until(field, () => text(h).slice(0, 400), 20_000);
  for (const [t, left] of [[`0x${k}`, ""], [k, ""], [`${"0x"}${k.slice(0, 61)}`, ""], ["ink launcher", "ink launcher"], ["0x12", "0x12"]]) {
    const asked = C.requests; toasts.length = 0; field().props.onChange({ target: { value: t } }); await pause(20); await press(h, "Load", 300);
    assert.equal(say(h, "data-bundle-refused"), "A token's address starts with 0x and has 42 characters."); assert.equal(field().props.value, left); assert.deepEqual(toasts, []); assert.equal(C.requests, asked); assert.ok(clean(JSON.stringify([...store]), k)); assert.ok(clean(text(h), k));
  }
  // an address with something around it is an address
  field().props.onChange({ target: { value: ` https://inklauncher.fun/launchpad/ink/token/${TOKEN} ` } }); await pause(20); await press(h, "Load"); await until(() => button(h, "Unlock bundle wallets"), () => text(h).slice(0, 600), 20_000);
});

test("Lock: the wallets, their keys and the signature leave the page, and one signature brings them back", async () => {
  await makeInk(); const h = await desk(3), ws = listOf(h), n = signed(); assert.equal(ws.length, 3); await press(h, "data-desk-lock", 100);
  assert.deepEqual(listOf(h), []); assert.equal(at(h, "data-desk-lock"), undefined); const { inkSeedAtHand } = await app("lib/inkpad/bundleSeed.ts"), { INK_BUNDLE_TEXT } = await app("lib/inkpad/bundleText.ts"); assert.equal(inkSeedAtHand(ME, INK_BUNDLE_TEXT), null);
  await press(h, "Unlock bundle wallets"); await free(h); assert.equal(signed() - n, 1); assert.deepEqual(listOf(h), ws);
});

test("an open desk that nobody touches locks itself, one that is used does not, and one that is left is wiped", async () => {
  await makeInk(); const h = await desk(2), min = 60_000, rested = () => say(h, "data-desk-rested"); WORLD.speed(2_000);
  for (let i = 0; i < 4; i++) { await pause(12 * min); window.dispatchEvent(new Event("pointermove")); } assert.equal(listOf(h).length, 2, "48 minutes, and somebody was there every twelve");
  await until(() => !listOf(h).length, "it locks", 40 * min); assert.equal(rested(), "Locked: nobody touched this page for 30 minutes."); WORLD.speed(30);
  const n = signed(); await press(h, "Unlock bundle wallets"); await free(h); assert.equal(signed() - n, 1); assert.equal(rested(), "");
  // a browser that puts the page aside when it is left, to show it again with "Back"
  window.dispatchEvent(new Event("pagehide")); await pause(100); assert.deepEqual(listOf(h), []); assert.equal(rested(), ""); const { inkSeedAtHand } = await app("lib/inkpad/bundleSeed.ts"), { INK_BUNDLE_TEXT } = await app("lib/inkpad/bundleText.ts"); assert.equal(inkSeedAtHand(ME, INK_BUNDLE_TEXT), null);
});

test("Export keys: the wallet signs once more, then one press saves the file; without that signature there is none", async () => {
  await makeInk(); const h = await desk(2), ws = listOf(h), n = files.length, s = signed();
  wallet.sign = () => { throw WORLD.refused(); }; try { await press(h, "Export keys", 200); } finally { wallet.sign = null; } assert.equal(signed() - s, 1); assert.ok(button(h, "Export keys"), "refused: as before"); assert.equal(files.length, n);
  // (another key answers, as when the wallet app was changed under the page)
  wallet.sign = () => `0x${"ab".repeat(64)}1b`; toasts.length = 0; try { await press(h, "Export keys", 200); } finally { wallet.sign = null; } assert.ok(button(h, "Export keys")); assert.equal(files.length, n); assert.match(toasts.join(" "), /not the signature that made your bundle wallets/);
  await press(h, "Export keys"); await until(() => button(h, "Save the keys"), () => text(h).slice(0, 900), 10_000); assert.equal(files.length, n, "nothing is saved by the signature alone"); assert.match(text(h), /Whoever has this file has the wallets\./);
  await press(h, "Save the keys", 200); assert.equal(files.length, n + 1); const lines = files.at(-1).text.split("\n"); assert.equal(lines[0], "address,private_key"); assert.deepEqual(lines.slice(1).map((l) => l.split(",")[0]), ws); assert.ok(lines.slice(1).every((l) => l.split(",")[1]?.length > 10), "each address beside its key"); assert.ok(button(h, "Export keys"));
  await press(h, "Export keys"); await until(() => button(h, "Save the keys"), "again", 10_000); await until(() => button(h, "Export keys"), "after a minute it is shut again", 90_000); assert.equal(files.length, n + 1);
});

test("a wallet's key is in no copy and no text of it", async () => {
  const { inkSealed } = await app("lib/inkpad/ownWallets.ts"), k = `0x${hex()}`, w = inkSealed({ address: TOKEN, secret: k });
  assert.equal(w.secret, k); assert.equal(JSON.stringify([w]), JSON.stringify([{ address: TOKEN }])); assert.deepEqual(Object.values({ ...w }), [TOKEN]); assert.equal(w.address, TOKEN);
});

// ── What the page asks, keeps and reports ───────────────────────────────────────────────────────────────────────────
test("a search with a key in it: the server asks nobody, and nothing on the way keeps the answer (the page: scripts/inkpad-second-market.test.mjs)", async () => {
  const asked = [], real = globalThis.fetch; globalThis.fetch = async (u) => { asked.push(String(u)); return new Response(JSON.stringify({ rows: [] }), { headers: { "content-type": "application/json" } }); };
  try {
    const k = hex(), route = await app("app/api/ink-market/search/route.ts");
    for (const q of [`0x${k}`, k, WORDS]) { const r = await route.GET(new Request(`https://inklauncher.fun/launchpad/api/ink-market/search?q=${encodeURIComponent(q)}`)); assert.deepEqual(await r.json(), { rows: [] }); assert.equal(r.headers.get("cache-control"), "no-store"); }
    assert.deepEqual(asked, []);
  } finally { globalThis.fetch = real; }
});

test("no report of an error has a key in it: not from the page, and not in the server's log", async () => {
  const k = hex(), sent = [], logged = [], error = console.error; Object.defineProperty(globalThis.navigator, "sendBeacon", { configurable: true, value: (u, b) => { sent.push(b); return true; } }); window.location.pathname = "/launchpad/ink/bundle"; globalThis.location = window.location;
  const T = await app("components/Toast.tsx?real"), h = await draw("components/Toast.tsx?real", "ToastProvider", { children: null }), push = all(h).find((e) => e.type === "Provider").props.value, { explainTradeError } = await app("lib/client/tradeErrors.ts"), route = await app("app/api/client-error/route.ts"); assert.ok(T.useToast);
  const why = (t) => { try { getAddress(t); } catch (e) { return explainTradeError(e); } };
  const texts = [why(k), why(`0x${k}`), why(`${TOKEN},0x${k}`), why(`${k}\n${k}`), why(WORDS), `Failed at 0x${k}: no route`, `"${WORDS}" is not a token`];
  for (const t of texts) push({ kind: "err", text: t }); assert.equal(sent.length, texts.length);
  console.error = (t) => { logged.push(t); };
  try {
    for (const b of sent) { const body = await b.text(); assert.ok(clean(body, k), "what the page sends"); assert.ok(!body.includes("absorb")); await route.POST(new Request("https://inklauncher.fun/launchpad/api/client-error", { method: "POST", body, headers: { "content-type": "application/json" } })); }
    // (an older page that is still open sends it as it is)
    for (const t of texts) await route.POST(new Request("https://inklauncher.fun/launchpad/api/client-error", { method: "POST", body: JSON.stringify({ path: "/ink/bundle", text: t }), headers: { "content-type": "application/json" } }));
  } finally { console.error = error; delete window.location.pathname; delete globalThis.location; }
  assert.equal(logged.length, texts.length * 2); for (const t of logged) { assert.ok(clean(t, k), "what the server writes down"); assert.ok(!t.includes("absorb")); assert.match(t, /^\[client-error\] \/(launchpad\/)?ink\/bundle :: \S/); }
  assert.match(logged[0], /invalid/, "what went wrong is still said"); assert.match(S.inkHideSecrets(`No pool for ${TOKEN} on Ink`), new RegExp(TOKEN), "an address stays"); assert.equal(S.inkHideSecrets("Don't press 'Buy' twice, it isn't faster than once and never was in the whole of history, isn't it"), "Don't press 'Buy' twice, it isn't faster than once and never was in the whole of history, isn't it");
});
