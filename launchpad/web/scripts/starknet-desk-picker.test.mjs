// The bundle desk's token picker (owner 2026-12-12: "can check with name, and contracts needs to be shown or prev
// browses, rather than inputing ca always"): recents newest first, one per contract (canonical felt), at most 10, pins
// kept on top; the wiring (site search, groups, URL ?token=).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { capRecent, feltKey, mergeRecents, pickerGroups, pushRecentToken, readRecentTokens, removeRecentToken, togglePinToken, RECENT_MAX } from "../lib/starknet/deskRecent.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const A = (i) => "0x" + (i + 1).toString(16).padStart(63, "0");

test("newest first; the same contract (any case, any leading zeros) is one entry moved to the front", () => {
  let l = [];
  l = pushRecentToken(l, { address: A(0), symbol: "AAA" }, 1);
  l = pushRecentToken(l, { address: A(1), symbol: "BBB" }, 2);
  l = pushRecentToken(l, { address: "0x" + "0".repeat(10) + (1).toString(16).toUpperCase(), symbol: "" }, 3);
  assert.deepEqual(l.map((x) => x.address), ["0x1", "0x2"]);
  assert.equal(l[0].symbol, "AAA", "an entry keeps its ticker when re-opened without one");
  assert.equal(feltKey("0x000ABC"), "0xabc");
  assert.equal(feltKey("hello"), "");
  assert.equal(feltKey("0x0"), "");
});

test("capped at 10; pinned ones stay on top and are never pushed out", () => {
  let l = [];
  for (let i = 0; i < 15; i++) l = pushRecentToken(l, { address: A(i), symbol: `T${i}` }, i);
  assert.equal(l.length, RECENT_MAX);
  assert.equal(l[0].symbol, "T14");
  assert.equal(l.at(-1).symbol, "T5");
  l = togglePinToken(l, A(5));
  for (let i = 15; i < 30; i++) l = pushRecentToken(l, { address: A(i), symbol: `T${i}` }, i);
  assert.equal(l.length, RECENT_MAX);
  assert.equal(l[0].symbol, "T5");
  assert.equal(l[0].pinned, true);
  assert.equal(l[1].symbol, "T29");
  l = removeRecentToken(l, A(5).toUpperCase().replace("0X", "0x"));
  assert.ok(!l.some((x) => x.symbol === "T5"));
  assert.equal(capRecent(l, 3).length, 3);
});

test("stored and terminal recents read defensively and merged after the desk's own", () => {
  const raw = [{ address: A(0), symbol: "A<b>", at: 5 }, { address: A(0), symbol: "dup" }, { address: "nope" }, { address: A(1), logo: "javascript:x", at: 9 }];
  const l = readRecentTokens(raw);
  assert.deepEqual(l.map((x) => [x.address, x.symbol]), [["0x2", ""], ["0x1", "Ab"]]);
  assert.equal(l[0].logo, "");
  const m = mergeRecents(l, [{ address: A(1), symbol: "X" }, { address: A(7), symbol: "TERM" }]);
  assert.deepEqual(m.map((x) => x.symbol), ["", "Ab", "TERM"]);
  assert.deepEqual(readRecentTokens("x"), []);
});

test("groups: a contract shows once, in the first group that has it; empty groups dropped", () => {
  const g = pickerGroups([{ key: "recent", label: "Recent", items: [{ address: A(0) }] }, { key: "desk", label: "Your desk tokens", items: [{ address: A(0).replace(/^0x0+/, "0x") }, { address: A(1) }] }, { key: "featured", label: "Featured", items: [] }]);
  assert.deepEqual(g.map((x) => [x.key, x.items.length]), [["recent", 1], ["desk", 1]]);
});

test("wiring: the site's token search, Starknet only, keyboard, URL ?token=, recents saved on load", () => {
  const ui = read("components/bundle/DeskTokenPicker.tsx");
  const desk = read("components/bundle/StarknetDesk.tsx");
  assert.match(ui, /fetch\(withBase\(`\/api\/search\?q=\$\{encodeURIComponent\(q\)\}&chain=starknet`\)/); // the server answers Starknet only
  assert.match(ui, /res\.hits\.filter\(\(h\) => h\.chain === "starknet"\)/);
  assert.match(ui, /e\.key === "ArrowDown"/);
  assert.match(ui, /e\.key === "ArrowUp"/);
  assert.match(ui, /e\.key === "Enter"/);
  assert.match(ui, /"Your desk tokens"/);
  assert.match(ui, /label: "Featured"/);
  assert.match(desk, /router\.replace\(`\$\{pathname\}\?token=\$\{k\}`, \{ scroll: false \}\)/);
  assert.match(desk, /saveRecent\(\(l\) => pushRecentToken\(l, \{ address: r\.token, symbol: r\.symbol \}, Date\.now\(\)\)\);/);
  assert.match(ui, /placeholder="Search by name or ticker, or paste a contract"/);
});
