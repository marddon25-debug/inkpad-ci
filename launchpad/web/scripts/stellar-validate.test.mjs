// lib/stellar/validate.ts mirrors pad/src/validate.rs byte for byte: ASCII only, markup refused,
// reserved roots (+ digit / "E" suffixes), URI schemes.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const v = await import("../lib/stellar/validate.ts");

test("names: printable ASCII, no markup, no leading/trailing/double spaces", () => {
  for (const ok of ["Cat", "Stellar Cat", "a", "x".repeat(32), "Doge 2.0!", "Moon & Back"]) assert.ok(v.validName(ok), ok);
  for (const bad of ["", " Cat", "Cat ", "Ca  t", "x".repeat(33), "Ca‍t", "Cat Coin", "Сat", "Catㅤ", "Ca\tt", "<b>Cat</b>", "Cat's", 'Cat"', "Cat`", "Cat>"]) {
    assert.equal(v.validName(bad), false, JSON.stringify(bad));
  }
});

test("names: reserved roots after stripping non-alphanumerics, with the suffix rule", () => {
  for (const bad of ["USDC", "usdc", "U.S.D.C", "USD Coin", "USDCoin 2", "Stellar", "Stellar 2", "stellar lumens", "Tether", "Tether USD", "XLM", "XLM2", "xlm e", "USDCe", "EURC10", "Lumens", "Aqua", "yXLM", "USDT0", "USDT0E1", "PYUSD"]) {
    assert.equal(v.validName(bad), false, bad);
  }
  for (const ok of ["Stellar Cat", "XLM Cat", "USDC Killer", "Tethered", "Aquaman", "Lumens Party", "XLMEOW"]) assert.ok(v.validName(ok), ok);
});

test("symbols: 1-10 alphanumerics, reserved roots refused with digit/E suffixes", () => {
  for (const ok of ["CAT", "cat", "XLMCAT", "XLMEOW", "USDCX", "A1", "AQUAMAN", "EURCAT"]) assert.ok(v.validSymbol(ok), ok);
  for (const bad of ["", "TOOLONGSYMB", "CA T", "C-T", "ЅOL", "XLM", "xlm", "XLM2", "XLMe", "XLME12", "USDC0", "USDCe", "EURC10", "usdt", "USDT0", "NATIVE", "LUMENS", "PYUSD", "AQUA", "YXLM", "YUSDC1"]) {
    assert.equal(v.validSymbol(bad), false, bad);
  }
});

test("URIs: https/ipfs/ar only, plain bytes, no userinfo or markup", () => {
  for (const ok of ["https://x.io/a.png", "ipfs://bafy", "ar://abc", `https://${"a".repeat(248)}`]) assert.ok(v.validUri(ok, true), ok);
  for (const bad of ["", "https://", "http://x.io", "javascript:alert(1)", "data:image/png;base64,AA", "https://user@x.io", "https://x.io/a b", "https://x.io/<x>", "https://x.io/é", "HTTPS://x.io", `https://${"a".repeat(249)}`, "https://x.io/{a}", "https://x.io/a|b", "https://x.io/'a'"]) {
    assert.equal(v.validUri(bad, true), false, bad);
  }
  assert.ok(v.validUri("", false));
  assert.equal(v.validUri("", true), false);
});

test("descriptions: <= 500 bytes of printable ASCII or newline, no markup", () => {
  assert.ok(v.validDescription(""));
  assert.ok(v.validDescription("line one\nline two"));
  assert.ok(v.validDescription("x".repeat(500)));
  for (const bad of ["x".repeat(501), "tab\there", "emoji \u{1F680}", "café", "<script>", "it's", 'say "hi"', "back`tick", "a\r\nb"]) {
    assert.equal(v.validDescription(bad), false, JSON.stringify(bad));
  }
});

test("metaProblem names the first problem in plain words", () => {
  const base = { name: "Stellar Cat", symbol: "SCAT", icon: "https://x.io/a.png", description: "", website: "" };
  assert.equal(v.metaProblem(base), "");
  assert.match(v.metaProblem({ ...base, symbol: "USDC" }), /reserved/);
  assert.match(v.metaProblem({ ...base, name: "USD Coin" }), /reserved/);
  assert.match(v.metaProblem({ ...base, name: "Ca‍t" }), /^Name/);
  assert.match(v.metaProblem({ ...base, icon: "http://x.io/a.png" }), /^Image/);
  assert.match(v.metaProblem({ ...base, website: "javascript:alert(1)" }), /^Website/);
  assert.match(v.metaProblem({ ...base, description: "<b>" }), /^Description/);
});
