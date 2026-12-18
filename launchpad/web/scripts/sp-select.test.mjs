// Modern dropdowns + logos on STARKPad's market toolbar (owner 2026-12-07: "those pop up needs to be shown in modern ..
// and everything needs to be with logos"): components/SpSelect.tsx (keyboard rules lib/spSelectNav.ts), quote chips'
// logos (lib/starknet/quoteLogos.ts), section tab icons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));

const N = await import("../lib/spSelectNav.ts");
const L = await import("../lib/starknet/quoteLogos.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("keyboard: arrows move without wrapping, Home / End jump, PageUp / PageDown by 5, other keys are not navigation", () => {
  assert.equal(N.navIndex("ArrowDown", 2, 5), 3);
  assert.equal(N.navIndex("ArrowDown", 4, 5), 4);
  assert.equal(N.navIndex("ArrowUp", 0, 5), 0);
  assert.equal(N.navIndex("ArrowDown", -1, 5), 0, "nothing active: the first");
  assert.equal(N.navIndex("ArrowUp", -1, 5), 4, "nothing active: the last");
  assert.equal(N.navIndex("Home", 3, 5), 0);
  assert.equal(N.navIndex("End", 0, 5), 4);
  assert.equal(N.navIndex("PageDown", 1, 12), 6);
  assert.equal(N.navIndex("PageUp", 3, 12), 0);
  assert.equal(N.navIndex("a", 0, 5), null);
  assert.equal(N.navIndex("ArrowDown", 0, 0), null);
});

test("typeahead: the next option starting with the letter, wrapping; none keeps the current one", () => {
  const labels = ["Trending", "Newest", "Market cap", "Volume 24h", "24h change", "Tek"];
  assert.equal(N.typeahead(labels, "t", 0), 5, "after the current one");
  assert.equal(N.typeahead(labels, "T", 5), 0, "wraps; any case");
  assert.equal(N.typeahead(labels, "2", -1), 4);
  assert.equal(N.typeahead(labels, "z", 2), 2);
});

test("quote logos: a pair coin STARKPad knows draws its local file by address (strkBTC, ZEC); others read the list; never 'all'", () => {
  const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
  const STRKBTC = "0x0787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135";
  const ZEC = "0x05ce53b9b68fb8e9ecab9283a96d97948914733fd6ed8d9a53a276a419497841";
  // the list: a lookalike "STRK" first (the real list carries one), no strkBTC, no ZEC, one unknown coin twice
  const list = [{ symbol: "STRK", address: "0x0538", logo: "https://x/fake-strk.png" }, { symbol: "FOO", address: "0x77", logo: "" }, { symbol: "FOO", address: "0x77", logo: "https://x/foo.png" }, { symbol: "BAR", address: "0x9" }];
  const m = L.quoteLogos(list, ["all", "STRK", "zec", "STRKBTC", "strkBTC", "FOO", "BAR", "NOPE"]);
  assert.equal(m.has("ALL"), false);
  // owner 2026-12-08: strkBTC and ZEC were letters (not in the list). Now: the canonical address + the local file.
  assert.deepEqual(m.get("STRKBTC"), { logo: "/logos/tokens/strkbtc.svg", address: STRKBTC, label: "strkBTC" }, "and its own spelling, not STRKBTC");
  assert.deepEqual(m.get("ZEC"), { logo: "/logos/tokens/zec.png", address: ZEC, label: "ZEC" });
  // a lookalike in the list never lends its logo or its address to a pair coin's chip
  assert.deepEqual(m.get("STRK"), { logo: "/logos/tokens/strk.png", address: STRK, label: "STRK" });
  // other symbols: the list, a logo'd entry first; none = a letter avatar
  assert.deepEqual(m.get("FOO"), { logo: "https://x/foo.png", address: "0x77", label: "FOO" });
  assert.deepEqual(m.get("BAR"), { logo: undefined, address: "0x9", label: "BAR" });
  assert.deepEqual(m.get("NOPE"), { logo: undefined, address: undefined, label: "NOPE" }, "unknown: the chip draws a letter avatar");
  assert.equal(L.quoteLogos(null, ["NOPE"]).get("NOPE").logo, undefined);
  assert.equal(L.quoteLogos(null, ["ZEC"]).get("ZEC").logo, "/logos/tokens/zec.png", "no list at all: a pair coin still has its logo");
  // every pair coin a launch can use has a local file that exists (no chip of ours is ever a letter)
  for (const sym of ["STRK", "USDC", "ETH", "USDT", "WBTC", "strkBTC", "tBTC", "SolvBTC", "ZEC", "DAI"]) {
    const { logo, address } = L.quoteLogos(null, [sym]).get(sym.toUpperCase());
    assert.ok(address && /^0x[0-9a-f]{64}$/.test(address), sym + " address");
    assert.ok(logo && logo.startsWith("/logos/tokens/"), sym + " local logo");
    assert.ok(readFileSync(new URL("../public" + logo, import.meta.url)).length > 100, sym + " file exists");
  }
  assert.equal(L.knownQuoteAddress("zec"), ZEC);
  assert.equal(L.knownQuoteAddress("nope"), undefined);
});

test("toolbar: no native selects; listbox semantics, bottom sheet on phones; logos on chips; icons on tabs", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  assert.doesNotMatch(ui, /<select/);
  assert.match(ui, /<SpSelect label="Status" prefix=\{status === "all" \? "Status:" : undefined\}/);
  assert.match(ui, /<SpSelect label="Sort" value=\{sort\}/);
  assert.match(ui, /<TokenAvatar src=\{chipLogos\.get\(c\)\?\.logo\} symbol=\{c\}/, "TokenAvatar: a failed / missing logo becomes a letter avatar");
  assert.equal((ui.match(/\{ k: "[a-z]+", label: "[^"]+", icon: </g) || []).length, 6, "every section tab has an icon");
  assert.doesNotMatch(read("components/starknet/TerminalBoard.tsx"), /<select/);
  assert.doesNotMatch(read("components/PriceChart.tsx"), /<select/);
  const s = read("components/SpSelect.tsx");
  assert.match(s, /aria-haspopup="listbox" aria-expanded=\{open\}/);
  assert.match(s, /role="listbox"/);
  assert.match(s, /role="option" aria-selected=\{o\.v === value\}/);
  assert.match(s, /aria-activedescendant=/);
  assert.match(s, /const PHONE = "\(max-width: 639px\)";/);
  assert.match(s, /if \(e\.key === "Escape"\) \{ e\.preventDefault\(\); close\(\); return; \}/);
  assert.match(s, /createPortal\(/);
});
