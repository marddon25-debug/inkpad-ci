// Review C1 (curve launch form): the allowlist-minutes box took 0 and 61-99 minutes while its label said "max 60", the
// form didn't check it, and the server (lib/server/starknet/curve.ts planCurveLaunch: 1-3600 s) refused it only at
// Preview, in seconds, on a minutes field. Now: the form checks 1-60 minutes before the request (minutes-worded), and the
// box clamps on blur. The rule lives in lib/starknet/launchRules.ts; CurveLaunch.tsx is pinned to use it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const R = await import("../lib/starknet/launchRules.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

// the form's request field (CurveLaunch.tsx preview: minutes x 60) and the server's bound for it
const sent = (minutes) => Math.round(Number(minutes || "0") * 60);
const serverOk = (secs) => Number.isInteger(secs) && secs >= 1 && secs <= CP.MAX_WINDOW_SECS;

test("C1: every value the box can hold is either refused in minutes by the form or accepted by the server", () => {
  assert.equal(R.ALLOWLIST_MINUTES_MAX * 60, CP.MAX_WINDOW_SECS, "the form's 60 minutes is the server's 3600 s");
  for (let m = 0; m <= 99; m++) {
    const typed = String(m);
    const err = R.allowlistMinutesError(typed, true);
    if (m >= 1 && m <= 60) {
      assert.equal(err, "", typed);
      assert.ok(serverOk(sent(typed)), typed);
    } else {
      assert.equal(err, "Allowlist window: 1 to 60 minutes", typed);
      assert.ok(!serverOk(sent(typed)), `${typed}: the server would refuse it too`);
    }
  }
  for (const bad of ["", " ", "1.5", "abc", "-5"]) assert.equal(R.allowlistMinutesError(bad, true), R.COPY.allowMinutes, JSON.stringify(bad));
  // no allowlist: no window is sent, nothing is asked
  for (const any of ["", "0", "90", "10"]) assert.equal(R.allowlistMinutesError(any, false), "");
});

test("C1: the box clamps on blur to 1-60 minutes; an emptied box goes back to the default", () => {
  assert.equal(R.clampAllowlistMinutes("90"), "60");
  assert.equal(R.clampAllowlistMinutes("61"), "60");
  assert.equal(R.clampAllowlistMinutes("60"), "60");
  assert.equal(R.clampAllowlistMinutes("0"), "1");
  assert.equal(R.clampAllowlistMinutes("00"), "1");
  assert.equal(R.clampAllowlistMinutes("07"), "7");
  assert.equal(R.clampAllowlistMinutes(""), "10");
  assert.equal(R.clampAllowlistMinutes("", "5"), "5");
  for (let m = 0; m <= 99; m++) assert.equal(R.allowlistMinutesError(R.clampAllowlistMinutes(String(m)), true), "", `${m} clamped`);
});

test("CurveLaunch uses the rule: in formErr before the request, and the clamp on the box's blur", () => {
  const src = read("components/starknet/curve/CurveLaunch.tsx");
  assert.match(src, /const allowMinErr = allowlistMinutesError\(f\.allowSecs, allowlist\.length > 0\);/);
  assert.match(src, /const formErr = [^\n]*: allowMinErr \? allowMinErr :/);
  assert.match(src, /onBlur=\{\(e\) => \{ const v = clampAllowlistMinutes\(e\.target\.value\); if \(v !== f\.allowSecs\) set\("allowSecs", v\); \}\}/);
  assert.match(src, /aria-label="Allowlist minutes"/);
  // the request still sends seconds, only when there is an allowlist
  // (2026-12-11: the body is built by lib/starknet/launcherFlow.ts curveLaunchBody from the box's minutes)
  assert.match(src, /allowlist, allowMinutes: f\.allowSecs,/);
  assert.match(read("lib/starknet/launcherFlow.ts"), /allowlistSecs: i\.allowlist\.length \? Math\.round\(Number\(i\.allowMinutes \|\| "0"\) \* 60\) : 0/);
});
