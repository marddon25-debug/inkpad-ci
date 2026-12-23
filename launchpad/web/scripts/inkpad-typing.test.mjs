// How a typed number is read: node --test scripts/inkpad-typing.test.mjs
// (a phone's number pad gives a comma in much of the world, and "1,5" used to become 15)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { plainNumber, commaOf, enterDoes, typedOn, mountTyping, typedEarly } = await import("../lib/inkpad/typing.ts");
/** Types a text key by key, the way a field sees it: each step starts from what the last one left. */
const type = (keys, comma) => [...keys].reduce((l, k) => typedOn(l, (l?.clean ?? "") + k, comma), null)?.clean ?? "";

test("typed on a phone, a comma is the decimal sign", () => {
  for (const [keys, want] of [["0,5", "0.5"], ["1,5", "1.5"], ["0,01", "0.01"], [",5", "0.5"], ["12,25", "12.25"], ["0.5", "0.5"], [".5", "0.5"], ["100", "100"]]) assert.equal(type(keys, "decimal"), want, keys);
});
test("a second separator never moves the first", () => {
  for (const [keys, want] of [["1.5,", "1.5"], ["1,5,2", "1.52"], ["1.5.2", "1.52"], ["0,,5", "0.5"], ["1.2,3", "1.23"]]) assert.equal(type(keys, "decimal"), want, keys);
});
test("typed where a comma groups thousands, 5,000 stays five thousand and 0,5 is a half", () => {
  for (const [keys, want] of [["5,000", "5000"], ["1,250,000", "1250000"], ["0,5", "0.5"], ["0,05", "0.05"], ["12.5", "12.5"], ["1,5", "1.5"], ["12,50", "12.50"], ["1234,5", "1234.5"], ["5.000", "5.000"]]) assert.equal(type(keys, "group"), want, keys);
});
test("digits of other scripts are read", () => {
  assert.equal(type("٠٫٥", "decimal"), "0.5"); assert.equal(type("١٢٫٢٥", "group"), "12.25"); assert.equal(type("۱۲۳", "group"), "123"); assert.equal(type("١٬٢٥٠", "group"), "1250"); assert.equal(type("٠،٥", "group"), "0.5");
});
test("a pasted number: its last separator is the decimal one", () => {
  for (const [text, want] of [["1,234.56", "1234.56"], ["1.234,56", "1234.56"], ["1,234,567", "1234567"], ["1234.5", "1234.5"], ["0,5", "0.5"], ["1,234,567.8", "1234567.8"]]) assert.equal(plainNumber(text, "group", true), want, text);
  assert.equal(plainNumber("1,5", "decimal", true), "1.5"); assert.equal(plainNumber("5,000", "group", true), "5000");
});
test("a pasted number written the way a program writes it", () => {
  for (const [text, want] of [["2.5e-3", "0.0025"], ["2.5e-7", "0.00000025"], ["2.5e3", "2500"], ["1e18", "1000000000000000000"], ["1E-3", "0.001"], ["12.34e1", "123.4"], ["0.5e1", "5"], ["1e0", "1"], [" 3e2 ", "300"], ["2,5e1", "25"]]) assert.equal(plainNumber(text, "group", true), want, text);
  for (const text of ["e5", "1e", "1e999"]) assert.equal(plainNumber(text, "group", true), text); // (no number: left as it is, and the field drops the letters)
});
test("what a field reads is a number the trade code accepts, or empty", () => {
  const ok = /^(?:0|[1-9]\d*)(?:\.\d*)?$/; // lib/client/walletWriteGuard.ts exactTradeAmount (a dot still being typed aside)
  for (const keys of ["0,5", "007", "00,7", ",", ".", "1,", "0", "٣٫٥", "1.5,", "000"]) assert.match(type(keys, "decimal"), ok, keys);
});
test("the reader's own decimal sign", () => {
  assert.equal(commaOf("de-DE"), "decimal"); assert.equal(commaOf("en-US"), "group"); assert.equal(commaOf("fr-FR"), "decimal"); assert.equal(commaOf("not a language"), "group");
});
test("Enter in a number field: a finger puts the pad away, a keyboard goes on to the button once there is an amount", () => {
  assert.equal(enterDoes(true, "0.5", true), "close"); assert.equal(enterDoes(true, "", false), "close");
  assert.equal(enterDoes(false, "0.5", true), "button"); assert.equal(enterDoes(false, "0.5", false), "nothing");
  for (const empty of ["", "0", "0.", "."]) assert.equal(enterDoes(false, empty, true), "nothing", empty);
});

test("while a number pad covers the screen the sheet stands in the strip that is left, scrolled to the amount; then it is whole again", async () => {
  const names = ["window", "document", "HTMLInputElement"], was = Object.fromEntries(names.map((k) => [k, globalThis[k]])), on = {}, seen = {}, marks = new Set(), said = new Map();
  class Field { inputMode = "decimal"; type = "text"; value = ""; matches() { return true; } }
  const root = { style: { setProperty: (k, v) => said.set(k, v), removeProperty: (k) => said.delete(k) }, setAttribute: (k) => marks.add(k), removeAttribute: (k) => marks.delete(k), hasAttribute: (k) => marks.has(k), toggleAttribute: (k, yes) => (yes ? marks.add(k) : marks.delete(k)) };
  // the sheet's top edge at 8, the line over the amount 183 under it until the sheet is scrolled
  const sheet = { scrollTop: 0, getBoundingClientRect: () => ({ top: 8 }) }, label = { getBoundingClientRect: () => ({ top: 203 - sheet.scrollTop }) }, amount = new Field();
  amount.closest = (q) => (q === ".amount-box" ? { previousElementSibling: label, closest: () => sheet } : null);
  const view = { height: 553, scale: 1, offsetTop: 0, addEventListener: (k, f) => { seen[k] = f; }, removeEventListener() {} };
  Object.assign(globalThis, { HTMLInputElement: Field, window: { innerHeight: 553, matchMedia: () => ({ matches: true }), visualViewport: view, setTimeout, clearTimeout }, document: { documentElement: root, activeElement: amount, addEventListener: (k, f) => { on[k] = f; }, removeEventListener() {} } });
  try {
    mountTyping(); on.focusin({ target: amount });
    assert.deepEqual([marks.has("data-typing"), marks.has("data-ink-kb"), said.get("--ink-kb"), sheet.scrollTop], [true, false, "0px", 0], "a field alone moves nothing");
    view.height = 510; seen.resize(); assert.deepEqual([marks.has("data-ink-kb"), said.get("--ink-kb")], [false, "0px"], "a browser's own bar is no keyboard");
    view.height = 293; seen.resize(); assert.deepEqual([marks.has("data-ink-kb"), said.get("--ink-kb"), said.get("--ink-see"), sheet.scrollTop], [true, "260px", "293px", 183]);
    sheet.scrollTop = 40; view.offsetTop = 120; seen.scroll(); assert.deepEqual([said.get("--ink-kb"), sheet.scrollTop], ["140px", 40], "the page pushed up: the sheet follows, and stays where the finger left it");
    on.focusout(); await new Promise((r) => setTimeout(r, 220));
    assert.deepEqual([[...marks], [...said], sheet.scrollTop], [[], [], 0]);
    // in some wallets' browsers nothing is covered: the page itself gets smaller
    view.offsetTop = 0; view.height = globalThis.window.innerHeight = 293; on.focusin({ target: amount });
    assert.deepEqual([marks.has("data-ink-kb"), said.get("--ink-kb"), said.get("--ink-see"), sheet.scrollTop], [true, "0px", "293px", 183]);
    on.focusout(); await new Promise((r) => setTimeout(r, 220));
  } finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
});

test("what was typed before the page's scripts were in is told to the form, and stays", async () => {
  // a field as React takes it over: it remembers the text it found, and hears of an "input" only when the text is another one
  class Field {
    constructor(value, defaultValue = "", more = {}) { Object.assign(this, { value, defaultValue, type: "text", inputMode: "", readOnly: false, form: [], ...more }); let known = value; this._valueTracker = { setValue: (v) => { known = v; } }; this.dispatchEvent = (e) => { assert.equal(e.type, "input"); assert.equal(e.bubbles, true); if (this.value !== known) { known = this.value; this.form.push(this.value); } }; }
  }
  const was = { window: globalThis.window }, language = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const run = (finger, lang, fields, between = () => {}) => {
    globalThis.window = { matchMedia: () => ({ matches: finger }) };
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { language: lang } });
    const tell = typedEarly({ querySelectorAll: () => fields }); assert.ok(fields.every((f) => !f.form.length), "not in the middle of React's work");
    between(); tell(); return fields.map((f) => [f.value, ...f.form]);
  };
  try {
    assert.deepEqual(run(false, "en-US", [new Field("hookit", "", { type: "search" }), new Field("0xabc 5\n0xdef 6", "", { type: "textarea" }), new Field("")]), [["hookit", "hookit"], ["0xabc 5\n0xdef 6", "0xabc 5\n0xdef 6"], [""]]);
    assert.deepEqual(run(false, "en-US", [new Field("5000", "5000"), new Field("0x12", "", { readOnly: true })]), [["5000"], ["0x12"]], "nothing was typed here");
    assert.deepEqual(run(false, "en-US", [new Field("", "5000")]), [["", ""]], "a field that was emptied is empty");
    // (something was drawn again in between: the text comes back)
    const f = new Field("hookit"); assert.deepEqual(run(false, "en-US", [f], () => { f.value = ""; }), [["hookit", "hookit"]]);
    // (a phone's number pad gives the comma of its region)
    const n = { inputMode: "decimal" };
    assert.deepEqual(run(true, "en-US", [new Field("0,01", "", n)]), [["0.01", "0.01"]]);
    assert.deepEqual(run(false, "de-DE", [new Field("1,5", "", n)]), [["1.5", "1.5"]]);
    assert.deepEqual(run(false, "en-US", [new Field("1,250", "", n)]), [["1250", "1250"]]);
    assert.deepEqual(run(false, "en-US", [new Field("a, b")]), [["a, b", "a, b"]], "words are left alone");
  } finally { Object.assign(globalThis, was); if (language) Object.defineProperty(globalThis, "navigator", language); else delete globalThis.navigator; }
  const stage = readFileSync(new URL("../components/inkpad/InkStage.tsx", import.meta.url), "utf8");
  assert.match(stage, /export function InkTouch\(\) \{[\s\S]{0,400}useLayoutEffect\(\(\) => queueMicrotask\(typedEarly\(document\)\), \[\]\);/);
});
