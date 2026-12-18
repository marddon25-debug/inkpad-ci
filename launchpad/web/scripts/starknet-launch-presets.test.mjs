// STARKPad easy launch (2026-12-07): the four reward presets (lib/starknet/launchPresets.ts), the plain
// "On every trade" line, v6 unchanged with the v7 flag off, the Advanced "Rewarding users" options (only what the
// launch route takes), the look-alike block while typing, and the success screen's next steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url)); // (v7.ts imports v7.json)

const P = await import("../lib/starknet/launchPresets.ts");
const W = await import("../lib/starknet/v7.ts");
const R = await import("../lib/starknet/launchRules.ts");
const { protectedLookalike } = await import("../lib/starknet/tokenSearch.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const HOLDER_SHARES = [0, 25, 50, 75, 100];

test("HOLDER_SHARES here matches lib/starknet/v2.ts (the server's list)", () => {
  assert.match(read("lib/starknet/v2.ts"), /export const HOLDER_SHARES = \[0, 25, 50, 75, 100\] as const;/);
});

test("four presets, Rewards first and the default", () => {
  assert.deepEqual(P.LAUNCH_PRESETS.map((p) => p.key), ["rewards", "community", "creator", "utility"]);
  assert.equal(P.DEFAULT_PRESET, "rewards");
  for (const p of P.LAUNCH_PRESETS) assert.doesNotMatch(p.name + p.hint, /\p{Emoji_Presentation}|[–—]/u);
});

test("v6 (flag off): Rewards is exactly the old form default; every preset is a value the server accepts", () => {
  assert.deepEqual(P.presetParams("rewards", false, HOLDER_SHARES), { holdersPct: 50, kind: "meme", taxPct: 0, burnPct: 0, buybackPct: 0 });
  assert.equal(P.presetParams("community", false, HOLDER_SHARES).holdersPct, 75);
  assert.equal(P.presetParams("creator", false, HOLDER_SHARES).holdersPct, 25);
  assert.deepEqual(P.presetParams("utility", false, HOLDER_SHARES), { holdersPct: 50, kind: "utility", taxPct: 2, burnPct: 0, buybackPct: 0 });
  for (const p of P.LAUNCH_PRESETS) {
    for (const v7 of [false, true]) {
      const q = P.presetParams(p.key, v7, HOLDER_SHARES);
      assert.ok(v7 ? P.v7SplitError(q.holdersPct, q.buybackPct) === "" : HOLDER_SHARES.includes(q.holdersPct), `${p.key}: holders share the server accepts`);
      assert.ok(q.taxPct * 100 <= (q.kind === "utility" ? 600 : 200), `${p.key}: tax under the kind's cap`);
      assert.ok(q.holdersPct + q.buybackPct <= 100);
      assert.equal(P.presetOf(q, v7, HOLDER_SHARES), p.key, `${p.key} round-trips`);
    }
  }
  assert.equal(P.presetOf({ holdersPct: 0, kind: "meme", taxPct: 0, burnPct: 0, buybackPct: 0 }, false, HOLDER_SHARES), "", "custom");
});

test("v7: the contracts' 30/30/40 is sent as is (v7 takes any 5-step share); holderShareFor still snaps v6 values", () => {
  assert.deepEqual(P.presetParams("rewards", true, HOLDER_SHARES), { holdersPct: 30, buybackPct: 30, kind: "meme", taxPct: 0, burnPct: 0 });
  assert.equal(P.holderShareFor(30, HOLDER_SHARES), 25);
  assert.equal(P.holderShareFor(50, HOLDER_SHARES), 50);
  assert.equal(P.holderShareFor(10, [25, 50]), 25, "nothing lower: the smallest allowed");
});

test("buybackPctFor is lib/starknet/v7.ts buybackBpsFor in %", () => {
  for (const [h, fee, ask] of [[25, 200, 30], [30, 100, 30], [50, 99, 30], [90, 300, 30], [0, 130, 100], [75, 600, 50]])
    assert.equal(P.buybackPctFor(h, fee, ask) * 100, W.buybackBpsFor(h * 100, fee, ask * 100), `${h}/${fee}/${ask}`);
});

test("trade split and the plain summary line", () => {
  // fee locker, 1% tier, 1% STARKPad, holders 50: 0.5 / 0 / 0.5 (+1 STARKPad)
  const v6 = P.tradeSplit({ tierBps: 100, taxBps: 0, holdersPct: 50, v2: true, onchainPlatformBps: 100 });
  assert.deepEqual(v6, { total: 200, holders: 50, buyback: 0, you: 50, platform: 100, tax: 0 });
  assert.equal(P.tradeSummary(v6), "On every trade: 0.5% to holders, 0% burned, 0.5% to you (plus 1% to STARKPad).");
  // v7 30/30/40 with a 2% utility tax: the tax is the creator's
  const v7 = P.tradeSplit({ tierBps: 100, taxBps: 200, holdersPct: 30, buybackPct: 30, v2: true, onchainPlatformBps: 100 });
  assert.equal(P.tradeSummary(v7), "On every trade: 0.3% to holders, 0.3% burned, 2.4% to you (plus 1% to STARKPad).");
  // 0.3% tier: fractions of a bps print to 3 decimals
  assert.equal(P.tradeSummary(P.tradeSplit({ tierBps: 30, taxBps: 0, holdersPct: 25, v2: true, onchainPlatformBps: 100 })), "On every trade: 0.075% to holders, 0% burned, 0.225% to you (plus 1% to STARKPad).");
  // older locker: STARKPad takes 20% of the base, holders a share of the rest
  assert.deepEqual(P.tradeSplit({ tierBps: 100, taxBps: 0, holdersPct: 50, v2: true, legacyPlatformShareBps: 2000 }), { total: 100, holders: 40, buyback: 0, you: 40, platform: 20, tax: 0 });
  // v1: no split
  assert.equal(P.tradeSummary(P.tradeSplit({ tierBps: 100, taxBps: 0, holdersPct: 50, v2: false })), "On every trade: a 1% fee in the pool.");
  assert.equal(P.bpsPct(100), "1%");
});

test("look-alike block: said while typing, same rule as the server", () => {
  assert.equal(protectedLookalike("5TARKPAD", "x"), "STARKPAD");
  assert.equal(R.COPY.lookalike("STARKPAD"), "This reads like $STARKPAD, a ticker STARKPad protects. Pick another name and ticker.");
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /const lookalike = !isOwner && \(f\.symbol \|\| f\.name\.trim\(\)\) \? protectedLookalike\(f\.symbol, f\.name\) : "";/);
  assert.match(lf, /\|\| \(lookalike \? COPY\.lookalike\(lookalike\) : ""\)/, "blocks the button");
  assert.match(lf, /data-lookalike>\{COPY\.lookalike\(lookalike\)\}/);
});

test("form: no preset cards (owner 2026-12-13: tax, cap and split are set directly), the summary line, review rows with -", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.doesNotMatch(lf, /LAUNCH_PRESETS\.map|pickReward|aria-label="Launch preset"/);
  assert.match(lf, /data-trade-summary>\{tradeSummary\(splitNow\)\}/);
  assert.match(lf, /\["Opens at", mcapOk && capUsd > 0 \? fmtUsd\(capUsd\) : "-"\]/);
  assert.ok(lf.indexOf("<CostBox") < lf.indexOf("onClick={launch}"), "cost box before the button");
  assert.doesNotMatch(lf, /\p{Emoji_Presentation}/u);
});

test("v6 unchanged with the flag off: buybackPct only on v7; default fields come from the Rewards preset", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /const v7ui = v7UiOn\(BUYBACK_UI_ON, v2, onchainFee\);/); // (snap12 audit M1: + the server's signal)
  assert.match(lf, /\.\.\.\(v7ui \? \{ buybackPct: effBuyback \} : \{\}\)/);
  assert.match(lf, /\.\.\.rewardFields\(presetParams\(DEFAULT_PRESET, v7ui, HOLDER_SHARES\)\) \}\);/);
  // buybackPct is NOT in the spread form state (it would ride in every v6 request)
  const fInit = lf.slice(lf.indexOf("const [f, setF] = useState({"), lf.indexOf("});", lf.indexOf("const [f, setF] = useState({")));
  assert.doesNotMatch(fInit, /buybackPct/);
});

test("Fees step, your split: only what the deployed locker takes (v6 holders steps; buyback and a marketing share greyed until v7); lock is fixed", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  // (owner 2026-12-13: the split lives in the always-open Fees step, before the button)
  const ru = lf.indexOf("data-rewarding-users");
  assert.ok(ru > lf.indexOf("data-fees-step") && ru < lf.indexOf("onClick={launch}"), "in the Fees step");
  const block = lf.slice(ru, lf.indexOf("Your share goes to (optional)"));
  assert.match(block, /<input type="range" min=\{0\} max=\{100\} step=\{25\} value=\{f\.holdersPct\} onChange=\{\(e\) => set\("holdersPct", holderStepOf\(Number\(e\.target\.value\)\)\)\}/);
  assert.match(block, /\{v6Buckets\(f\.holdersPct\)\.map\(\(b\) => \(/);
  assert.match(lf, /Liquidity locked forever ·/, "the lock is stated in the summary card");
  assert.doesNotMatch(block, /referral|vesting|unlock after/i, "no option the server lacks");
  assert.match(lf, /holdersBps=\{f\.holdersPct \* 100\} buybackBps=\{effBuyback \* 100\}/, "v7 preview shows the chosen split");
  const bp = read("components/starknet/BuybackSplitPreview.tsx");
  assert.match(bp, /holdersBps = DEFAULT_SPLIT\.holdersBps, buybackBps = DEFAULT_SPLIT\.buybackBps/);
});

test("success screen: share links (X, Telegram), how holders claim, claim creator fees, Run buyback only on v7", () => {
  const s = R.shareLinks({ pageUrl: "https://starkpad.fun/launchpad/starknet", token: "0xabc", symbol: "MOON" });
  assert.equal(s.telegram, `https://t.me/share/url?url=${encodeURIComponent(s.link)}&text=${encodeURIComponent("$MOON is live on STARKPad")}`);
  const ls = read("components/starknet/LaunchSuccess.tsx");
  assert.match(ls, /href=\{share\.x\}/);
  assert.match(ls, /href=\{share\.telegram\}/);
  assert.match(ls, /data-holder-claim/);
  assert.match(ls, /href="\/starknet#portfolio"/);
  assert.match(ls, /data-claim-hint>Claim creator fees:[\s\S]*href="\/starknet\/creator"/);
  assert.match(ls, /\{rewards\.buyback && V7 && \(/);
  assert.match(ls, /<BuybackRun token=\{token\} symbol=\{symbol\} \/>/);
  assert.doesNotMatch(ls, /\p{Emoji_Presentation}|[–—]/u);
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /rewards: \{ holdersPct: f\.holdersPct, buyback: !!p\.onchainFee\?\.buybackBps, quote: p\.quote\.symbol \}/);
  assert.match(lf, /<LaunchSuccess [^>]*rewards=\{done\.rewards\}/);
});

// ── snap12 audit M1: v7 in the form only when the SERVER says v7 is live (board onchainFee.buyback) ──
test("v7UiOn: flag AND v2 AND the server's buyback signal; the flag alone is v6", () => {
  assert.equal(P.v7UiOn(true, true, { buyback: true }), true);
  assert.equal(P.v7UiOn(true, true, { minBps: 100 }), false); // v6 fee locker live, v7 not
  assert.equal(P.v7UiOn(true, true, null), false);
  assert.equal(P.v7UiOn(false, true, { buyback: true }), false);
  assert.equal(P.v7UiOn(true, false, { buyback: true }), false);
});
test("presetOnModeChange: an untouched default follows v6 <-> v7; a creator's change is kept", () => {
  const v6d = P.presetParams(P.DEFAULT_PRESET, false, [0, 25, 50, 75, 100]);
  const v7d = P.presetParams(P.DEFAULT_PRESET, true, [0, 25, 50, 75, 100]);
  assert.deepEqual(P.presetOnModeChange(v6d, true, [0, 25, 50, 75, 100]), v7d);
  assert.deepEqual(P.presetOnModeChange(v7d, false, [0, 25, 50, 75, 100]), v6d);
  assert.equal(P.presetOnModeChange({ ...v6d, holdersPct: 75 }, true, [0, 25, 50, 75, 100]), null);
});
test("form + server wiring: v7ui from v7UiOn; a v7-asked launch is refused (503) rather than landing on v6", () => {
  const form = readFileSync(new URL("../components/starknet/LaunchForm.tsx", import.meta.url), "utf8");
  assert.match(form, /const v7ui = v7UiOn\(BUYBACK_UI_ON, v2, onchainFee\);/);
  assert.doesNotMatch(form, /BUYBACK_UI_ON && v2 && !!onchainFee/);
  const srv = readFileSync(new URL("../lib/server/starknet/launch.ts", import.meta.url), "utf8");
  assert.match(srv, /if \(V7 && !useV7 && \(askedPct !== undefined \|\| splitAsked\)\) throw bad\([^)]*, 503\);/);
});
