// STARKPad staged launch access for bonding-curve launches (2026-12-16): curve launches made since
// STARKPAD_CURVE_STAGED_FROM start "dev" when first seen; the curve board, token lists and the curve trade / bundle
// planners follow the same stages as pool launches. Unset cutoff = no curve launch is ever staged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const S = await import("../lib/starknet/launchStage.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("curveStagedFrom: unix seconds only; unset or junk = off", () => {
  assert.equal(S.curveStagedFrom(undefined), null);
  assert.equal(S.curveStagedFrom(""), null);
  assert.equal(S.curveStagedFrom("abc"), null);
  assert.equal(S.curveStagedFrom("12.5"), null);
  assert.equal(S.curveStagedFrom("-1765900000"), null);
  assert.equal(S.curveStagedFrom("1000"), null, "not a plausible time");
  assert.equal(S.curveStagedFrom(" 1765915000 "), 1765915000);
});

test("curveStagedAt: at or after the cutoff; seconds or ms; never with the cutoff off", () => {
  const from = 1765915000;
  assert.equal(S.curveStagedAt(from, from), true);
  assert.equal(S.curveStagedAt(from - 1, from), false, "older launches are never closed");
  assert.equal(S.curveStagedAt(from * 1000 + 5, from), true, "ms");
  assert.equal(S.curveStagedAt(from + 10, null), false);
  assert.equal(S.curveStagedAt(0, from), false);
  assert.equal(S.curveStagedAt(Number.NaN, from), false);
});

test("wiring: server syncs curve stages (flag + cutoff), writes only if absent, and resolves curve creators", () => {
  const s = read("lib/server/starknet/launchStage.ts");
  assert.match(s, /export async function syncCurveStages[\s\S]*?if \(!stagedOn\(\) \|\| from === null\) return;/);
  assert.match(s, /curveStagedAt\(e\.createdAt, from\)\) continue;\s*await initStage\(t, e\.creator\);/);
  assert.match(s, /export async function stagedLaunch[\s\S]*?getLaunch\(t\)[\s\S]*?curveIndex\(\)/, "pool registry first, then the curve index");
});

test("wiring: curve board hides staged launches; curve trade and bundle refuse staged buys after syncing", () => {
  const c = read("lib/server/starknet/curve.ts");
  assert.match(c, /await syncCurveStages\(all\)\.catch\(\(\) => \{\}\);\s*const idx = onlyListed\(all, await hiddenLaunches\(\)\)\.slice\(0, limit\);/);
  const trade = c.slice(c.indexOf("export async function planCurveTrade"), c.indexOf("export async function planCurveTrade") + 2500);
  assert.match(trade, /if \(side === "buy"\) \{\s*await syncCurveStages\(\[\{ token, creator: r\.launch\.creator, createdAt: r\.launch\.createdAt \}\]\)/);
  assert.match(trade, /const why = await stageBuyRefusal\(token, taker\);\s*if \(why\) throw bad\(why, 403\);/);
  assert.ok(trade.indexOf("stageBuyRefusal") > trade.indexOf("const r = await readCurve(token)"), "after the curve is read");
  const bundle = c.slice(c.indexOf("export async function planBundle"), c.indexOf("export async function planBundle") + 2500);
  assert.match(bundle, /const why = await stageBuyRefusal\(token, payer\); if \(why\) throw bad\(why, 403\);/);
  assert.ok(bundle.indexOf("stageBuyRefusal") < bundle.indexOf("return planCurveBundle"), "before any bundle is planned");
  assert.match(read("app/api/starknet/swap/batch/route.ts"), /leg\.kind === "curve" \? \(leg\.side === "buy" \? await stageBuyRefusal\(leg\.token, leg\.taker\) : ""\)/);
});

test("wiring: token lists hide staged curve and pool launches; the curve page shows the stage card", () => {
  assert.match(read("lib/server/starknet/tokenList.ts"), /cur\.value = onlyListed\(cur\.value, hidden\.value\);/);
  const t = read("lib/server/starknet/tokens.ts");
  assert.match(t, /const index = onlyListed\(indexGot === MISS \? lastIndex \?\? \[\] : indexGot, stagedHidden\);/);
  assert.match(t, /const curveIdx = onlyListed\(curveGot === MISS \? lastCurveIdx \?\? \[\] : curveGot, stagedHidden\);/);
  const p = read("app/(site)/starknet/curve/[token]/page.tsx");
  assert.match(p, /<LaunchStagePanel token=\{d\.token\} \/>/);
  assert.ok(p.indexOf("<LaunchStagePanel") < p.indexOf("<DevPanel token={d.token} />"));
});

test("wiring: the stage API resolves pool AND curve launches (stagedLaunch), never the pool registry alone", () => {
  const r = read("app/api/starknet/launch-stage/route.ts");
  assert.doesNotMatch(r, /getLaunch/);
  assert.equal((r.match(/await stagedLaunch\(/g) || []).length, 2, "GET ?token and POST");
  assert.match(r, /tokens\.slice\(-50\)\.map\(\(t\) => stagedLaunch\(t\)/, "holders list too");
});
