import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { referralVolumeBps, referralEarnUsd, pitchUsd, shareLinks, PITCH_FRIENDS, PITCH_VOLUME_USD } = await import("../lib/starknet/referralPitch.ts");

test("the cut is the real fee times the real share", () => {
  assert.equal(referralVolumeBps(100, 20), 20);
  assert.equal(referralEarnUsd(10, 1000, 20), 20);
  assert.equal(referralEarnUsd(1, 100, 20), 0.2);
  for (const bad of [0, -1, NaN, Infinity]) { assert.equal(referralEarnUsd(bad, 100, 20), 0); assert.equal(referralEarnUsd(5, bad, 20), 0); }
  assert.equal(referralEarnUsd(5, 100, 0), 0);
});

test("money text", () => {
  assert.equal(pitchUsd(0), "$0");
  assert.equal(pitchUsd(0.2), "$0.20");
  assert.equal(pitchUsd(1234.4), "$1,234");
  assert.equal(pitchUsd(250_000), "$250K");
  assert.equal(pitchUsd(1_250_000), "$1.3M");
  assert.equal(pitchUsd(NaN), "$0");
});

test("slider steps ascend", () => {
  for (const a of [PITCH_FRIENDS, PITCH_VOLUME_USD]) for (let i = 1; i < a.length; i++) assert.ok(a[i] > a[i - 1]);
});

test("share links carry the link encoded and nothing else of the user's", () => {
  const s = shareLinks("https://starkpad.fun/starknet?ref=0x1&x=y");
  assert.ok(s.x.startsWith("https://x.com/intent/post?") && s.x.includes(encodeURIComponent("?ref=0x1&x=y")));
  assert.ok(s.telegram.startsWith("https://t.me/share/url?"));
});

test("the page: no emoji, STARKPad only, says it is an example", () => {
  const src = readFileSync(new URL("../app/(site)/starknet/referrals/page.tsx", import.meta.url), "utf8");
  assert.ok(!/\p{Extended_Pictographic}/u.test(src.replace(/[←→]/g, "")));
  assert.ok(!/unipad/i.test(src));
  assert.ok(/Example only/.test(src));
  assert.ok(/referralVolumeBps\(SN_SWAP_FEE_BPS, SN_REFERRAL_PCT\)/.test(src));
});
