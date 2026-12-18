// The Starknet bundle desk's flexible amounts, selection and presets (pass 2, 2026-12-11): lib/starknet/bundleAmounts.ts
// and its wiring in components/bundle/StarknetDesk.tsx. What the review previews is what is sent (random amounts are a
// seeded draw), every amount is clamped to what a wallet can spend, presets store settings only, address lists only
// select the desk's own wallets. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const F = await import("../lib/starknet/bundleAmounts.ts");

const E18 = 10n ** 18n, KEEP = 15n * 10n ** 17n;
const W = (n, quote, tokens = 0n) => Array.from({ length: n }, (_, i) => ({ address: "0x" + (0xa00 + i).toString(16), bal: { quote, tokens, ok: true } }));

test("% mode: the wallet's own percent of its room (buy keeps the gas back) or of its tokens; 100% sell = all", () => {
  const ws = W(2, 11n * E18 + KEEP, 1000n);
  const buy = F.legAmounts({ side: "buy", mode: "pct", wallets: ws, keep: KEEP, pctOf: (a) => (a === ws[0].address ? 50 : 100) });
  assert.deepEqual(buy.map((l) => l.amount), [55n * 10n ** 17n, 11n * E18]);
  assert.ok(buy.every((l) => !l.all), "a buy is never 'all'");
  const sell = F.legAmounts({ side: "sell", mode: "pct", wallets: ws, keep: KEEP, pctOf: (a) => (a === ws[0].address ? 33 : 100) });
  assert.deepEqual(sell.map((l) => [l.amount, l.all]), [[330n, false], [1000n, true]]);
  // a higher keep-back leaves more behind
  assert.equal(F.legAmounts({ side: "buy", mode: "pct", wallets: ws, keep: 5n * E18, pctOf: () => 100 })[0].amount, 11n * E18 + KEEP - 5n * E18);
});

test("each / split / random: clamped to what each wallet can spend; unread balances sit out", () => {
  const ws = [...W(2, 10n * E18 + KEEP), { address: "0xbad", bal: { quote: 0n, tokens: 0n, ok: false } }, { address: "0xpoor", bal: { quote: KEEP, tokens: 0n, ok: true } }];
  assert.deepEqual(F.legAmounts({ side: "buy", mode: "each", wallets: ws, keep: KEEP, pctOf: () => 0, each: 4n * E18 }).map((l) => l.amount), [4n * E18, 4n * E18, 0n, 0n]);
  assert.deepEqual(F.legAmounts({ side: "buy", mode: "each", wallets: ws, keep: KEEP, pctOf: () => 0, each: 40n * E18 }).map((l) => l.amount), [10n * E18, 10n * E18, 0n, 0n], "clamped to the room");
  const split = F.legAmounts({ side: "buy", mode: "split", wallets: W(3, 100n * E18), keep: KEEP, pctOf: () => 0, total: 10n * E18 + 2n });
  assert.deepEqual(split.map((l) => l.amount), [(10n * E18 + 2n) / 3n, (10n * E18 + 2n) / 3n, (10n * E18 + 2n) / 3n], "even split, floor");
  const t = F.legTotals(split);
  assert.ok(t.total <= 10n * E18 + 2n && t.count === 3 && t.out === 0);
  const r1 = F.legAmounts({ side: "sell", mode: "random", wallets: W(20, 0n, 10n ** 9n), keep: KEEP, pctOf: () => 0, min: 10n ** 6n, max: 5n * 10n ** 6n, seed: 42 });
  const r2 = F.legAmounts({ side: "sell", mode: "random", wallets: W(20, 0n, 10n ** 9n), keep: KEEP, pctOf: () => 0, min: 10n ** 6n, max: 5n * 10n ** 6n, seed: 42 });
  assert.deepEqual(r1, r2, "the same seed: the previewed amounts are the sent amounts");
  assert.ok(r1.every((l) => l.amount >= 10n ** 6n && l.amount <= 5n * 10n ** 6n));
  assert.ok(new Set(r1.map((l) => l.amount)).size > 5, "actually random");
  assert.deepEqual(F.legAmounts({ side: "sell", mode: "random", wallets: W(2, 0n, 9n), keep: KEEP, pctOf: () => 0, min: 5n, max: 1n }).map((l) => l.amount), [0n, 0n], "min above max: nothing");
});

test("amount text to raw units is bigint end to end", () => {
  assert.equal(F.toRaw("1.5", 18), 15n * 10n ** 17n);
  assert.equal(F.toRaw("0.000000000000000001", 18), 1n);
  assert.equal(F.toRaw("1.1234567", 6), 1_123_456n, "extra decimals are cut, never rounded up");
  for (const bad of ["", ".", "-1", "1e3", "abc", "1.2.3"]) assert.equal(F.toRaw(bad, 18), 0n, bad);
});

test("selection: ranges and address lists pick among the desk's own wallets only", () => {
  assert.deepEqual(F.parseRange("3-5, 1, #9, 12-10, 99, x", 10), [0, 2, 3, 4, 8, 9]);
  assert.deepEqual(F.parseRange("", 10), []);
  const list = F.parseAddressList("address\n0x0A01\n0xa01,foo\n0x0\nnot an address\n0xa05");
  assert.deepEqual(list, ["0xa01", "0xa05"]);
  const m = F.matchAddresses(["0x0a00", "0x0a01", "0x0a02"], list);
  assert.deepEqual(m.picked, ["0x0a01"]);
  assert.equal(m.unknown, 1);
});

test("presets: settings only, every field checked; junk and extra fields (an address, a key) are never kept", () => {
  const ok = { name: "ladder", side: "buy", mode: "random", pct: 50, each: "", total: "", min: "1", max: "2.5", slipBps: 300, keep: "2", staggerS: 3 };
  assert.deepEqual(F.cleanPreset(ok), ok);
  const dirty = { ...ok, secret: "0x" + "1".repeat(64), wallets: ["0xa01"] };
  assert.deepEqual(Object.keys(F.cleanPreset(dirty)).sort(), Object.keys(ok).sort(), "extra fields dropped");
  for (const bad of [{ ...ok, mode: "all-in" }, { ...ok, slipBps: 9_999 }, { ...ok, each: "1e9" }, { ...ok, staggerS: 600 }, { ...ok, name: "" }, null]) assert.equal(F.cleanPreset(bad), null);
  let l = F.savePreset([], ok);
  l = F.savePreset(l, { ...ok, pct: 25 });
  assert.equal(l.length, 1, "same name replaces");
  const text = F.serializePresets(l);
  assert.doesNotMatch(text, /0x[0-9a-f]{20}/i, "no address or key in storage");
  assert.deepEqual(F.parsePresets(text), l);
  assert.deepEqual(F.parsePresets("{bad json"), []);
  assert.equal(F.parsePresets(JSON.stringify(Array(40).fill(ok))).length, F.MAX_PRESETS);
});

test("desk wiring: the preview's legs are what is sent; keep-back and timing reach the adapter; one bulk action at a time", () => {
  const D = read("components/bundle/StarknetDesk.tsx");
  const T = D.slice(D.indexOf("function TradeCard(p: {"), D.indexOf("function WalletTable(p: {"));
  assert.match(T, /const parts = runBatches\(legsIn, RUN_BATCH\);[\s\S]*p\.ad\.trade\(\{ token: token\.address, side: st\.side, legs: parts\[k\],/);
  assert.match(T, /keepQuote: keep, (?:onTiming: p\.onTiming, )?\.\.\.\(st\.staggerS > 0 \? \{ staggerMs: st\.staggerS \* 1000 \} : \{\}\)/);
  assert.match(T, /if \(reason \|\| p\.busy \|\| p\.bulkLock\.current\) return;\n\s+p\.bulkLock\.current = true;/);
  assert.match(T, /finally \{ p\.setBusy\(""\); p\.bulkLock\.current = false; \}/);
  assert.match(D, /const keepOf = \(v: string\): bigint => \{ const k = toUnits\(v, 18\); return k > BUY_RESERVE \? k : BUY_RESERVE; \};/, "keep-back never below the reserve");
  // wallets with a send from before a reload sit out every new run (no second transaction for one intent)
  assert.match(D, /const pendingSet = useMemo\(\(\) => new Set\(store\.pending\.map\(\(x\) => legKey\(x\.address\)\)\), \[store\.pending\]\);/);
  assert.match(D, /wallets: (?:picked|ws)\.filter\(\(w\) => !pendingSet\.has\(legKey\(w\.address\)\)\)/, 'Collect (and its retry after a gas top-up) leaves out wallets with a send still confirming');
  assert.match(D, /p\.pending\.has\(legKey\(w\.address\)\)\) return;/);
  // the review shows the least the run receives
  assert.match(D, /row\("Receives at least", c\.receiveMin === undefined \? "-"/);
  // the adapter honours both (keep never below SN_GAS_RESERVE; stagger sends one at a time, capped at a minute)
  const A = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(A, /const stagger = p\.staggerMs && p\.staggerMs > 0 \? Math\.min\(p\.staggerMs, 60_000\) : 0;/);
  assert.match(read("lib/bundle/adapter.ts"), /staggerMs\?: number; .*keepQuote\?: bigint/);
});

test("UI rules: brand, no emoji, reduced motion, unknown = '-', mobile wrap", () => {
  const D = read("components/bundle/StarknetDesk.tsx");
  for (const p of ["lib/starknet/bundleAmounts.ts", "lib/starknet/bundleGuard.ts"]) assert.doesNotMatch(read(p), /UniPad|Launchy/i, p);
  const T = D.slice(D.indexOf("function TradeCard(p: {"), D.indexOf("/** Import existing accounts"));
  assert.doesNotMatch(T, /UniPad|Launchy/);
  assert.doesNotMatch(T, /\p{Extended_Pictographic}/u, "no emoji");
  assert.match(T, /motion-reduce:transition-none/);
  assert.match(T, /data-desk-timing/);
  assert.match(T, /flex flex-wrap items-center gap-x-4 gap-y-2/, "timing row wraps on phones");
});
