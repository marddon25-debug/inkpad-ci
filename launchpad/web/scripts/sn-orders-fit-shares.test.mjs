// Owner bug 2026-12-14: "Take-profit sizes add up to 151%: at most 100% of the position." shown when adding a TP.
// The form checked only its own levels, so 100% in the form on top of an open 51% take-profit was refused by the
// server. The page now fits the sizes into the share still free (or swaps the open orders with one tap), so the
// server's check is the last line of defence and not something a user meets. lib/starknet/orderOps.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const O = await import("../lib/starknet/orderOps.ts");
const src = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const sum = (a) => a.reduce((s, p) => s + p, 0);
const leg = (role, sizePct, status = "armed", limitPrice = role === "tp" ? 2 : 0.5) => ({ token: "0x2", side: "sell", kind: role === "tp" ? "limit" : "stop", role, sizePct, status, limitPrice, basis: "price", groupId: "g" });
const input = (role, sizePct, limitPrice = role === "tp" ? 3 : 0.4) => ({ chain: "starknet", maker: "0x1", token: "0x2", symbol: "T", side: "sell", amount: "1", slippageBps: 100, kind: role === "tp" ? "limit" : "stop", role, sizePct, limitPrice, basis: "price" });

test("repro: the form's 100% on top of an open 51% take-profit was sent as 151% and refused; fitted, it is accepted", () => {
  const open = [leg("tp", 51)];
  assert.match(O.validateSnGroup([input("tp", 100)], open), /Take-profit sizes add up to 151%/, "what the owner saw");
  const fit = O.snFitShares([100], 49);
  assert.deepEqual(fit, { pcts: [49], scaled: true, fits: true });
  assert.equal(O.validateSnGroup([input("tp", fit.pcts[0])], open), null);
});
test("sizes that fit are left alone; too many are scaled in proportion to exactly the free share, whole %, never 0", () => {
  assert.deepEqual(O.snFitShares([50, 50], 100), { pcts: [50, 50], scaled: false, fits: true });
  assert.deepEqual(O.snFitShares([25, 25], 60).pcts, [25, 25]);
  assert.deepEqual(O.snFitShares([100, 100], 100).pcts, [50, 50]);
  assert.deepEqual(O.snFitShares([50, 50, 51], 100).pcts.length, 3);
  for (const [p, free] of [[[100, 100, 100], 100], [[33, 33, 34, 51], 100], [[100, 1], 49], [[90, 5, 5], 10], [[100, 100, 100, 100], 4], [[70, 30], 49.5], [[100, 50, 25, 1], 37]]) {
    const f = O.snFitShares(p, free);
    assert.ok(f.fits && f.scaled, JSON.stringify(p));
    assert.equal(sum(f.pcts), Math.floor(free), `${JSON.stringify(p)} into ${free}: ${f.pcts}`);
    assert.ok(f.pcts.every((x) => Number.isInteger(x) && x >= 1));
  }
  assert.deepEqual(O.snFitShares([100, 1], 49).pcts, [48, 1]);
});
test("nothing (or less than 1% a level) free: said, not fitted to 0", () => {
  assert.equal(O.snFitShares([100], 0).fits, false);
  assert.equal(O.snFitShares([50, 50], 1).fits, false);
  assert.equal(O.snFitShares([50, 50], 0.4).fits, false);
});
test("setting one level: it keeps what was asked, the others give way, the total never passes the free share", () => {
  assert.deepEqual(O.snSetShare([50, 50], 0, 80, 100), [80, 20]);
  assert.deepEqual(O.snSetShare([34, 33, 33], 1, 100, 100), [1, 98, 1]);
  assert.deepEqual(O.snSetShare([25, 25], 0, 30, 100), [30, 25], "room left: nothing else moves");
  assert.deepEqual(O.snSetShare([100], 0, 100, 49), [49]);
  assert.deepEqual(O.snSetShare([20, 20], 1, 100, 49), [1, 48]);
  for (let i = 0; i < 3; i++) for (const p of [1, 37, 100]) for (const free of [3, 49, 100]) assert.ok(sum(O.snSetShare([40, 30, 30], i, p, free)) <= free);
});
test("adding a level: it takes the share nothing uses yet; with none left the free share is split evenly", () => {
  assert.deepEqual(O.snAddShare([50], 100), [50, 50]);
  assert.deepEqual(O.snAddShare([100], 100), [50, 50]);
  assert.deepEqual(O.snAddShare([50, 50], 100), [33, 33, 34]);
  assert.deepEqual(O.snAddShare([49], 49), [24, 25]);
  assert.deepEqual(O.snAddShare([25], 49), [25, 24]);
  // four levels added one after another on a fresh position, then on a 49%-free one: always valid
  for (const free of [100, 49]) { let p = O.snFitShares([100], free).pcts; for (let i = 0; i < 3; i++) { p = O.snAddShare(p, free); assert.ok(sum(p) <= free && p.every((x) => x >= 1), `${free}: ${p}`); } }
});
test("Replace existing: the armed orders' share comes back, sold or in-flight legs stay counted", () => {
  const mk = (role, sizePct, status) => ({ id: role + sizePct + status, token: "0x2", chain: "starknet", side: "sell", role, sizePct, status, groupId: "g", kind: role === "tp" ? "limit" : "stop" });
  const book = [mk("tp", 51, "armed"), mk("tp", 20, "done"), mk("tp", 10, "triggered"), mk("sl", 100, "armed")];
  assert.equal(O.snShareLeft(book, "0x2", "tp"), 19);
  assert.equal(O.snShareLeftIfReplaced(book, "0x2", "tp"), 70);
  assert.equal(O.snShareLeftIfReplaced(book, "0x2", "sl"), 100);
  assert.equal(O.snShareLeftIfReplaced([], "0x2", "tp"), 100);
});
test("wiring: form, quick buttons and chart drag all size from the free share; Replace is one tap; the server check stays", () => {
  const card = src("components/starknet/orders/SnOrdersCard.tsx"), ops = src("lib/starknet/orderOps.ts");
  assert.match(card, /const tpFit = snFitShares\(tps\.map\(\(l\) => l\.pct\), freeOf\("tp"\)\);/);
  assert.match(card, /\.\.\.tpEff\.map\(\(l\) => \(\{ token, symbol, side: "sell" as const, kind: "limit" as const, role: "tp" as const, amount: pctAmount\(l\.pct\), sizePct: l\.pct/, "fitted sizes are what is sent");
  assert.match(card, /sizePct: slEff\.pct/);
  assert.match(card, /fitErr \?\? validateSnGroup\(/);
  assert.match(card, /snAddShare\(tpFit\.pcts, freeOf\("tp"\)\)/);
  assert.match(card, /snSetShare\(tpFit\.pcts, i, p, freeOf\("tp"\)\)/);
  assert.match(card, /data-tp-free/); assert.match(card, /data-tp-replace/); assert.match(card, /data-quick-replace=\{role\}/);
  assert.match(card, /const share = snPresetShare\(freeOf\(k\)\);/, "chart drag");
  assert.match(card, /const share = snPresetShare\(freeOf\(quick\.role\), quickShare\);/, "quick buttons");
  assert.equal(card.split("await clearSide(").length, 5, "form TP, form SL, quick, chart drag");
  assert.doesNotMatch(card, /snPresetShare\(left\[/);
  assert.doesNotMatch(card, /Cancel or edit one first/, "no bare refusal");
  assert.match(ops, /sizes add up to \$\{Math\.round\(pct\)\}%: at most 100% of the position\./, "last line of defence kept");
});
