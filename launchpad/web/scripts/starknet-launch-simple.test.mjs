#!/usr/bin/env node
// STARKPad launch page, simplest path (owner 2026-12-13: "make things even simpler on the launcher"): tax or no tax,
// a starting-cap slider on fixed stops, a Fees step (tier, STARKPad's fixed fee, the creator split the DEPLOYED locker
// takes), and $STARKPAD as a pair (open since 2026-12-14; a greyed row only if its flag closes it). Pure logic (lib/starknet/launchSimple.ts) and wiring
// (components/starknet/LaunchForm.tsx, PairSelect.tsx). Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const L = await import("../lib/starknet/launchSimple.ts");
const LPM = await (async () => { const { register } = await import("node:module"); register(new URL("./ts-esm-hook.mjs", import.meta.url)); delete process.env.NEXT_PUBLIC_STARKPAD_PAIR; return import("../lib/starknet/launchPairs.ts"); })();
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("cap slider: fixed stops from the minimum, the default $5K is a stop, nearest stop by ratio", () => {
  const s = L.mcapStops(1_000);
  assert.equal(s[0], 1_000, "a creator's minimum");
  assert.ok(s.includes(5_000), "the default cap is a stop");
  assert.equal(s[s.length - 1], 1_000_000);
  assert.ok(s.every((v, i) => i === 0 || v > s[i - 1]), "increasing");
  assert.equal(L.mcapStops(100)[0], 100, "STARKPad's own wallet may open lower");
  assert.equal(s[L.stopIndexOf("5000", s)], 5_000);
  assert.equal(s[L.stopIndexOf(6_000, s)], 5_000);
  assert.equal(s[L.stopIndexOf(7_000, s)], 7_500);
  assert.equal(L.stopIndexOf("", s), 0);
  assert.equal(L.stopIndexOf("x", s), 0);
  assert.equal(s[L.stopIndexOf(5e9, s)], 1_000_000);
  assert.equal(L.stopIndexOf(5_000, []), 0);
});

test("tax: No tax clears tax and burn; Tax starts at 1%; over 2% the token becomes utility (the server's cap)", () => {
  assert.deepEqual(L.taxChoice(false, { kind: "utility", taxPct: 4, burnPct: 30 }), { kind: "utility", taxPct: 0, burnPct: 0 });
  assert.deepEqual(L.taxChoice(true, { kind: "meme", taxPct: 0, burnPct: 0 }), { kind: "meme", taxPct: 1, burnPct: 0 });
  assert.deepEqual(L.taxChoice(true, { kind: "meme", taxPct: 2, burnPct: 20 }), { kind: "meme", taxPct: 2, burnPct: 20 });
  assert.equal(L.kindForTax(2, "meme"), "meme");
  assert.equal(L.kindForTax(3, "meme"), "utility");
  assert.equal(L.kindForTax(1, "utility"), "utility");
  assert.deepEqual([...L.TAX_STEPS], [0.5, 1, 1.5, 2, 3, 4, 5, 6]);
  assert.equal(Math.max(...L.TAX_STEPS), L.TAX_MAX_PCT);
  const c = read("lib/starknet/constants.ts");
  assert.match(c, /export const MEME_TAX_CAP_BPS = 200;/);
  assert.match(c, /export const UTILITY_TAX_CAP_BPS = 600;/);
});

test("fee split: v6 holders steps sum to 100 with you; buyback and a separate marketing share greyed with the reason", () => {
  for (const h of L.V6_HOLDER_STEPS) {
    const b = L.v6Buckets(h);
    assert.equal(b.find((x) => x.key === "holders").pct + b.find((x) => x.key === "you").pct, 100);
    for (const k of ["buyback", "marketing"]) {
      const r = b.find((x) => x.key === k);
      assert.equal(r.pct, null);
      assert.equal(r.off, L.V7_MISSING);
    }
  }
  assert.equal(L.v6Buckets(33).find((x) => x.key === "holders").pct, 50, "off-step input falls back to the default");
  assert.deepEqual([...L.V6_HOLDER_STEPS], [...JSON.parse(read("lib/starknet/v2.ts").match(/export const HOLDER_SHARES = (\[[^\]]+\])/)[1])], "same steps as the planner's HOLDER_SHARES");
  assert.equal(L.holderStepOf(60), 50);
  assert.equal(L.holderStepOf(70), 75);
  assert.equal(L.holderStepOf(100), 100);
  // v7 (buyback + marketing buckets) is not deployed in this checkout: the form only shows it when the flag and the server agree
  assert.equal(JSON.parse(read("lib/starknet/v7.json")).locker, "");
});

test("$STARKPAD pair: open (owner 2026-12-14), so no greyed row; a greyed row second only if closed, never pickable", () => {
  const { LAUNCH_PAIRS } = LPM;
  const open = L.pairRows(LAUNCH_PAIRS, "0x39d");
  assert.equal(open[1].symbol, "STARKPAD");
  assert.ok(open.every((r) => !r.disabled), "open: every row pickable");
  assert.equal(L.STARKPAD_PAIR_SOON, "Closed for now");
  const live = [{ address: "0x1", symbol: "STRK", name: "Starknet" }, { address: "0x2", symbol: "USDC", name: "USD Coin" }];
  const rows = L.pairRows(live, "0x39d");
  assert.deepEqual(rows.map((r) => r.symbol), ["STRK", "STARKPAD", "USDC"]);
  assert.equal(rows[1].disabled, L.STARKPAD_PAIR_SOON);
  assert.ok(!rows[0].disabled && !rows[2].disabled);
  const on = L.pairRows([live[0], { address: "0x9", symbol: "STARKPAD", name: "STARKPad" }, live[1]], "0x39d");
  assert.deepEqual(on.map((r) => [r.symbol, !!r.disabled]), [["STRK", false], ["STARKPAD", false], ["USDC", false]]);
  const ps = read("components/starknet/PairSelect.tsx");
  assert.match(ps, /const pick = \(i: number\) => \{ const o = options\[i\]; if \(o\?\.disabled\) return;/, "a greyed row is never picked");
  assert.match(ps, /aria-disabled=\{o\.disabled \? "true" : undefined\}/);
  assert.match(ps, /\{o\.disabled \? <span className="block truncate text-\[11px\] text-mut">\{o\.disabled\}<\/span>/, "the reason is on the row");
});

test("form wiring: tax, cap slider and Fees before the button; STARKPad fee fixed; same plan request; no emoji", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  const go = lf.indexOf("onClick={launch}");
  for (const x of ['role="radiogroup" aria-label="Tax"', "data-mcap-slider", "data-fees-step", "data-platform-fee-fixed", "data-fee-split"]) assert.ok(lf.indexOf(x) > 0 && lf.indexOf(x) < go, x);
  assert.match(lf, /\{fmtBps\(onBps\)\} of every trade · fixed/);
  assert.match(lf, /placeholder="Your wallet or a marketing wallet" aria-label="Wallet your fees go to"/);
  assert.match(lf, /\{b\.pct === null \? "Soon" : `\$\{b\.pct\}%`\}/);
  assert.match(lf, /postJson<Plan>\("\/api\/starknet\/launch", \{ creator: address, \.\.\.f, supply: Number\(f\.supply\), startMcapUsd: Number\(f\.startMcapUsd\), allocations, expectV2: v2,/);
  assert.doesNotMatch(lf, /\p{Emoji_Presentation}|[–—]/u);
  assert.doesNotMatch(read("lib/starknet/launchSimple.ts"), /\p{Emoji_Presentation}|[–—]/u);
});
