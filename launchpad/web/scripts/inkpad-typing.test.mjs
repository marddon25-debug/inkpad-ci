// How a typed number is read: node --test scripts/inkpad-typing.test.mjs
// (a phone's number pad gives a comma in much of the world, and "1,5" used to become 15)
import test from "node:test";
import assert from "node:assert/strict";

const { plainNumber, commaOf, enterDoes, typedOn } = await import("../lib/inkpad/typing.ts");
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
