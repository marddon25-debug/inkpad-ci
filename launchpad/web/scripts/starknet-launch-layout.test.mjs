// Launch page redesign (2026-12-07): three numbered steps on the left (name it, starting cap, pair and first
// buy), a sticky live preview on the right (the token as typed, opening cap, price path) and "Every launch gets"
// beside it instead of a chip cloud under the button; the pair picker gets half the row (it was cut off at
// "STRK · Mediu"); the connect button is full width; the takeover disclosure stays, before anything is signed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const lf = read("components/starknet/LaunchForm.tsx");
const form = lf.slice(lf.indexOf('<div className="sp-form'), lf.indexOf("function Step("));

test("launch form (owner 2026-12-13: the very minimum): token, pair, Launch, then ONE Advanced; a summary card", () => {
  const at = ['<Step n={1} title="Your token"', '<PairSelect id="sp-pair"', "onClick={launch}", '<Section k="advanced"'].map((x) => form.indexOf(x));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), JSON.stringify(at));
  assert.doesNotMatch(form, /<Step n=\{2\}|<Section k="rewards"/, "no second step, no second toggle");
  assert.doesNotMatch(lf, /<CurveChart|data-launch-checklist|data-launch-gets/, "no chart, checklist or chip list");
  assert.match(form, /<aside className="hidden self-start lg:sticky lg:top-24 lg:block" aria-label="Launch summary" data-launch-preview>/);
  assert.match(form, /\{f\.name \|\| "Your token"\}/);
  assert.match(lf, /\["Opens at", mcapOk && capUsd > 0 \? fmtUsd\(capUsd\) : "-"\]/, "unknown or invalid cap reads -");
});

test("launch form: pair dropdown on the main path, fee tier in the Fees step, full-width connect, takeover disclosed before signing, icon not emoji", () => {
  assert.match(form, /<section aria-label="Paired with" data-pair-row>\s*<span id="sp-pair-label" className="text-\[12px\] font-medium text-mut">Paired with<\/span>\s*<PairSelect id="sp-pair"/);
  assert.ok(form.indexOf('label="Fee tier"') > form.indexOf("data-fees-step") && form.indexOf('label="Fee tier"') < form.indexOf("onClick={launch}"));
  // phones: one line above the button; every figure (takeover included) is on the review step before anything is signed
  assert.match(form, /data-phone-summary>Opens at /);
  assert.match(read("lib/starknet/launcherFlow.ts"), /if \(r\.takeover\) warnings\.push\("STARKPad can move this token's creator fees/);
  assert.match(form, /<ConnectNetworkButton network="starknet" label=\{COPY\.connect\} fullWidth/);
  assert.ok(lf.indexOf("STARKPad can move this token&apos;s creator fees") < lf.indexOf("disabled={!ready} onClick={launch}"));
  const tb = readFileSync(new URL("../components/starknet/TokenBasics.tsx", import.meta.url), "utf8");
  assert.match(tb, /<ImagePlus size=\{26\}/);
  assert.doesNotMatch(lf, /\p{Emoji_Presentation}/u);
  assert.doesNotMatch(tb, /\p{Emoji_Presentation}/u);
});

test("Discover on phones: compact virtualized list under 768 px, desktop table unchanged", () => {
  const tb = readFileSync(new URL("../components/starknet/TerminalBoard.tsx", import.meta.url), "utf8");
  assert.match(tb, /matchMedia\("\(max-width: 767px\)"\)/);
  assert.match(tb, /if \(narrow\) \{[\s\S]*role="list" aria-label="Starknet tokens"/);
  assert.match(tb, /function MobileRow\([\s\S]*href=\{buyHref\(r\.token, buy\)\}/, "phone rows buy through the same link");
  assert.doesNotMatch(tb, /⚡/);
});

test("SwapBox polish is visual only: Pay with label above the chips, quote/flow logic pinned", () => {
  const sb = readFileSync(new URL("../components/starknet/SwapBox.tsx", import.meta.url), "utf8");
  // (owner 2026-12-07: "Pay with" is the main selector, Starknet tokens and other chains with balances,
  // later the same day: ONE pill opening components/starknet/PayPicker.tsx; Starknet picks still go through pickOther)
  assert.match(sb, /<PayPicker mode=\{payable \? "pay" : "receive"\} value=\{value\} onPick=\{pick\}/);
  assert.match(sb, /if \(token\) pickOther\(toSn\(a\)\);/);
  // (2026-12-07 buy-speed pass: one normalized key per account+pair+amount+slippage, and every swap quote through the
  // shared askPlan, so a hover prefetch and the click share one dry run; the "auto"-refused fallback asks directly)
  assert.match(sb, /const ck = ckOf\(taker, sell\.address, buy\.address, amount, slip\);/);
  assert.equal((sb.match(/postJson<Plan>\("\/api\/starknet\/swap"/g) ?? []).length, 3);
});
