// STARKPad v7 launch form, the four-bucket fee split (owner 2026-12-07): presets (Balanced default), Custom linked
// sliders that always sum to 100%, caps and errors from lib/starknet/feeSplit.ts validateSplit (never repeated), the
// plain summary line, the payload sent as `split`, and the read-back shown on the success screen and token page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const P = await import("../lib/starknet/launchPresets.ts");
const F = await import("../lib/starknet/feeSplit.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const sum = (s) => s.holdersBps + s.buybackBps + s.marketingBps + s.creatorBps;
const W = "0x" + "1".repeat(63);

test("presets: Balanced by default, each preset recognised, anything else is Custom", () => {
  assert.equal(P.DEFAULT_SPLIT_PRESET, "balanced");
  const d = P.splitFromPreset(P.DEFAULT_SPLIT_PRESET);
  assert.deepEqual(d, { holdersBps: 3000, buybackBps: 3000, marketingBps: 0, creatorBps: 4000, marketingWallet: "" });
  for (const p of F.PRESETS) assert.equal(P.splitPresetOf(P.splitFromPreset(p.id)), p.id);
  assert.equal(P.splitPresetOf({ holdersBps: 3500, buybackBps: 2500, marketingBps: 0, creatorBps: 4000 }), "custom");
  assert.equal(P.splitFromPreset("nope").holdersBps, 3000, "unknown id falls back to Balanced");
});

test("linked sliders: any move keeps the sum at exactly 100%, snapped to 5%, clamped 0-100%", () => {
  let s = P.splitFromPreset("balanced");
  const moves = [["holdersBps", 9000], ["marketingBps", 2000], ["creatorBps", 0], ["buybackBps", 12000], ["holdersBps", -500], ["marketingBps", 3333], ["creatorBps", NaN], ["buybackBps", 0], ["holdersBps", 10000]];
  for (const [k, v] of moves) {
    s = P.setSplitBucket(s, k, v);
    assert.equal(sum(s), 10000, `${k}=${v}`);
    for (const x of P.SPLIT_KEYS) { assert.ok(s[x] >= 0 && s[x] <= 10000); assert.equal(s[x] % P.SPLIT_STEP_BPS, 0); }
  }
  // raising holders takes from the creator first; lowering gives the freed share to the creator
  const b = P.splitFromPreset("balanced");
  assert.deepEqual(P.setSplitBucket(b, "holdersBps", 5000), { ...b, holdersBps: 5000, creatorBps: 2000 });
  assert.deepEqual(P.setSplitBucket(b, "holdersBps", 1000), { ...b, holdersBps: 1000, creatorBps: 6000 });
  // lowering the creator gives its share to holders
  assert.deepEqual(P.setSplitBucket(b, "creatorBps", 2000), { ...b, creatorBps: 2000, holdersBps: 5000 });
  assert.equal(P.setSplitBucket(b, "marketingBps", 3333).marketingBps, 3500, "snapped to 5%");
});

test("caps from feeSplit.ts: creator + marketing <= 70%, holders + buyback >= 30%, wallet needed for marketing", () => {
  assert.deepEqual(P.splitErrors(P.splitFromPreset("balanced")), []);
  const greedy = P.setSplitBucket(P.splitFromPreset("balanced"), "creatorBps", 8000); // holders + buyback 20%
  assert.equal(sum(greedy), 10000);
  const e = P.splitErrors(greedy);
  assert.ok(e.some((x) => /creator \+ marketing must be at most 70%/.test(x)), e.join());
  assert.ok(e.some((x) => /holders \+ buyback must be at least 30%/.test(x)), e.join());
  assert.equal(F.SPLIT_CAPS.maxCreatorPlusMarketingBps, 7000);
  // exactly at the caps is fine
  assert.deepEqual(P.splitErrors({ holdersBps: 3000, buybackBps: 0, marketingBps: 0, creatorBps: 7000, marketingWallet: "" }), []);
  // Growth pays marketing: needs a valid wallet
  const g = P.splitFromPreset("growth");
  assert.match(P.splitErrors(g).join(), /needs a marketing wallet/);
  assert.match(P.splitErrors({ ...g, marketingWallet: "0xnothex" }).join(), /not a valid Starknet address/);
  assert.deepEqual(P.splitErrors({ ...g, marketingWallet: W }), []);
});

test("payload: the wallet only when marketing is paid ('0x0' otherwise), and it passes validateSplit", () => {
  assert.equal(P.splitPayload({ ...P.splitFromPreset("balanced"), marketingWallet: W }).marketingWallet, "0x0", "a stale wallet is never sent");
  const g = P.splitPayload({ ...P.splitFromPreset("growth"), marketingWallet: ` ${W} ` });
  assert.equal(g.marketingWallet, W);
  assert.equal(F.validateSplit(g).ok, true);
});

test("summary line: plain words, 0% buckets left out, translatable", () => {
  assert.equal(P.splitSummary(P.splitFromPreset("balanced")), "Of every trade fee: 30% to holders, 30% buys back and burns, 40% to you");
  assert.equal(P.splitSummary(P.splitFromPreset("growth")), "Of every trade fee: 25% to holders, 25% buys back and burns, 20% to marketing, 30% to you");
  const t = (en, v) => `[${en}]${JSON.stringify(v ?? {})}`;
  assert.match(P.splitSummary(P.splitFromPreset("burn"), t), /^\[Of every trade fee: \{parts\}\]/);
});

test("read-back: sane splits only, else null ('-')", () => {
  assert.deepEqual(P.readSplit({ holdersBps: 2000, buybackBps: 6000, marketingBps: 0, creatorBps: 2000, marketingWallet: "0x0" }), { holdersBps: 2000, buybackBps: 6000, marketingBps: 0, creatorBps: 2000 });
  for (const bad of [null, undefined, "x", {}, { holdersBps: 5000, buybackBps: 5000, marketingBps: 0, creatorBps: 1 }, { holdersBps: 1.5, buybackBps: 0, marketingBps: 0, creatorBps: 9998.5 }]) assert.equal(P.readSplit(bad), null);
});

test("wiring: v7 step 2 is the picker, `split` rides in the plan request, caps not duplicated, shown after launch", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  // (2026-12-13: the picker sits in the always-open Fees step)
  assert.match(lf, /\{v7ui \? \(\s*<div role="group" aria-label="Your fee share" data-fee-split>\s*<FeeSplitPicker value=\{split\} onChange=\{setSplit\}/);
  assert.match(lf, /\.\.\.\(v7ui \? \{ split: splitPayload\(split\) \} : \{\}\)/);
  assert.match(lf, /const formErr = basicsErr \|\| advErr \|\| buyErr \|\| splitErr;/);
  assert.match(lf, /marketingBps=\{split\.marketingBps\}/);
  assert.match(lf, /split=\{done\.split\}/);
  const pk = read("components/starknet/FeeSplitPicker.tsx");
  assert.match(pk, /splitErrors\(value\)/);
  assert.match(pk, /Locked forever at launch/);
  assert.match(pk, /value\.marketingBps > 0 && \(/, "wallet field only when marketing > 0");
  for (const f of ["components/starknet/FeeSplitPicker.tsx", "lib/starknet/launchPresets.ts"]) assert.doesNotMatch(read(f), /\b7000\b|\b3000\b/, `${f}: caps come from feeSplit.ts`);
  assert.match(read("components/starknet/LaunchSuccess.tsx"), /<SplitShown split=\{split\}/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /<SplitShown split=\{d\.starknetLaunch\.split\}/);
  for (const f of ["components/starknet/FeeSplitPicker.tsx", "components/starknet/BuybackSplitPreview.tsx"]) assert.doesNotMatch(read(f), /\p{Emoji_Presentation}/u);
});
