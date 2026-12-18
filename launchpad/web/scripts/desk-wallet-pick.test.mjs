// The Starknet bundle desk's wallet list: rank by token / STRK balance and pick by size (owner 2026-12-12), exact bigint
// compares (lib/starknet/deskWalletPick.ts); plus the trade history and STRK side chart wiring (same release).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { bounds, inRange, pickEdge, sortWallets, toBase, totalsOf } from "../lib/starknet/deskWalletPick.ts";
import { parseKlines, parseTicker } from "../lib/strkKlines.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const E18 = 10n ** 18n;
const W = (address) => ({ address });
const wallets = ["0x1", "0x2", "0x3", "0x4", "0x5"].map(W);
const bal = {
  "0x1": { ok: true, quote: 5n * E18, tokens: 1000n * E18 },
  "0x2": { ok: true, quote: 1n * E18, tokens: 3000n * E18 },
  "0x3": { ok: false, quote: 0n, tokens: 0n },
  "0x4": { ok: true, quote: 5n * E18, tokens: 1000n * E18 + 1n },
};
const balOf = (a) => bal[a];
const ids = (l) => l.map((w) => w.address);

test("exact decimal parsing: no float, extra decimals cut", () => {
  assert.equal(toBase("1000", 18), 1000n * E18);
  assert.equal(toBase("1,000.5", 18), 1000n * E18 + 5n * 10n ** 17n);
  assert.equal(toBase("0.000000000000000001", 18), 1n);
  assert.equal(toBase("0.0000000000000000019", 18), 1n);
  assert.equal(toBase("abc", 18), null);
  assert.equal(toBase("1e3", 18), null);
  assert.equal(toBase("", 18), null);
});

test("range edges are inclusive and exact to one base unit", () => {
  const r = bounds("tokens", "1000", "1000", 18);
  assert.ok(!("error" in r));
  assert.equal(inRange(bal["0x1"], r, null), true); // exactly the bound
  assert.equal(inRange(bal["0x4"], r, null), false); // one wei over the max
  const r2 = bounds("tokens", "1000.000000000000000001", "", 18);
  assert.equal(inRange(bal["0x4"], r2, null), true);
  assert.equal(inRange(bal["0x1"], r2, null), false);
  const s = bounds("strk", "", "1", 18);
  assert.deepEqual(ids(wallets.filter((w) => inRange(balOf(w.address), s, null))), ["0x2"]);
  // unknown / unread balances are never in range
  assert.equal(inRange(bal["0x3"], bounds("tokens", "0", "", 18), null), false);
  assert.equal(inRange(undefined, bounds("tokens", "0", "", 18), null), false);
  assert.ok("error" in bounds("tokens", "5", "1", 18));
  assert.ok("error" in bounds("tokens", "", "", 18));
  assert.ok("error" in bounds("tokens", "x", "", 18));
});

test("% of supply: exact, inclusive, needs the supply", () => {
  const supply = 1_000_000n * E18; // 1000 tokens = 0.1%
  const r = bounds("pct", "0.1", "0.1", 18);
  assert.equal(inRange(bal["0x1"], r, supply), true);
  assert.equal(inRange(bal["0x4"], r, supply), false); // 0.1% + one wei
  assert.equal(inRange(bal["0x2"], bounds("pct", "0.3", "", 18), supply), true);
  assert.equal(inRange(bal["0x1"], r, null), false);
  assert.ok("error" in bounds("pct", "", "101", 18));
});

test("ranking: high to low / low to high, ties in desk order, unknown last", () => {
  assert.deepEqual(ids(sortWallets(wallets, balOf, "default")), ["0x1", "0x2", "0x3", "0x4", "0x5"]);
  assert.deepEqual(ids(sortWallets(wallets, balOf, "tokens-desc")), ["0x2", "0x4", "0x1", "0x3", "0x5"]);
  assert.deepEqual(ids(sortWallets(wallets, balOf, "tokens-asc")), ["0x1", "0x4", "0x2", "0x3", "0x5"]);
  assert.deepEqual(ids(sortWallets(wallets, balOf, "strk-desc")), ["0x1", "0x4", "0x2", "0x3", "0x5"]);
  assert.deepEqual(ids(sortWallets(wallets, balOf, "strk-asc")), ["0x2", "0x1", "0x4", "0x3", "0x5"]);
});

test("top / bottom N and totals skip unknown balances", () => {
  assert.deepEqual(ids(pickEdge(wallets, balOf, "tokens", 2, "top")), ["0x2", "0x4"]);
  assert.deepEqual(ids(pickEdge(wallets, balOf, "strk", 1, "bottom")), ["0x2"]);
  assert.deepEqual(ids(pickEdge(wallets, balOf, "tokens", 10, "bottom")), ["0x1", "0x4", "0x2"]);
  const t = totalsOf(wallets, balOf);
  assert.equal(t.quote, 11n * E18);
  assert.equal(t.tokens, 5000n * E18 + 1n);
  assert.equal(t.unknown, 2);
});

test("STRK klines: parsed oldest first, malformed and out-of-order rows dropped", () => {
  const bars = parseKlines([[2000, "1", "2", "0.5", "1.5"], [1000, "1", "1", "1", "1"], ["x"], [3000, "1", "1", "1", "0"], [4000, "1", "3", "1", "2"]]);
  assert.deepEqual(bars.map((b) => b.time), [2, 4]);
  assert.deepEqual(parseKlines(null), []);
  assert.deepEqual(parseTicker({ lastPrice: "0.0387", priceChangePercent: "-2.5" }), { price: 0.0387, change24hPct: -2.5 });
  assert.deepEqual(parseTicker(null), { price: null, change24hPct: null });
});

test("wiring: rank + size pick in the wallet list, trade history and STRK chart on the desk", () => {
  const desk = read("components/bundle/StarknetDesk.tsx");
  assert.match(desk, /sortWallets\(wallets, p\.balOf, sort\)/);
  assert.match(desk, /sessionStorage\.setItem\(SORT_KEY, v\)/);
  assert.match(desk, />Select in range</);
  assert.match(desk, />Add to selection</);
  assert.match(desk, / in range, \$\{fmt\(inTot\.quote, 18\)\} STRK \/ /);
  const chart = read("components/bundle/DeskChart.tsx");
  assert.match(chart, /<DeskTrades termUrl=\{m\.termUrl\} trades=\{m\.allTrades\} /);
  assert.match(chart, /<DeskStrkChart height=\{h\} \/>/);
  const trades = read("components/bundle/DeskTrades.tsx");
  assert.match(trades, /mergeTxLegs\(list\)/);
  assert.match(trades, /&before=\$\{encodeURIComponent\(cur\)\}/);
  assert.doesNotMatch(trades, /trade-index|optimistic/i);
  const strk = read("app/api/starknet/strk-chart/route.ts");
  assert.match(strk, /coalesced\(`strkchart:\$\{tf\}`, ttl, /);
  // TradingView only as a sandboxed iframe (owner 2026-12-12), never a script on our page
  const sc = read("components/bundle/DeskStrkChart.tsx");
  assert.doesNotMatch(sc, /<script|createElement\("script"\)|tv\.js/i);
  assert.match(sc, /<iframe [^>]*src=\{tvStrkSrc\(STRK_TV_INTERVAL\[tf\]\)\}[\s\S]*?sandbox="allow-scripts allow-same-origin allow-popups" referrerPolicy="no-referrer" loading="lazy"/);
});
