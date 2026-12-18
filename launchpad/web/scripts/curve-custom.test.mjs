#!/usr/bin/env node
// THE CUSTOM CURVE ON THE READ SIDE: which launches are asked `curveOf`, what an answer (or a
// non-answer) turns into, what the graduation progress is measured against, and which chains
// offer custom curves at all. lib/curveCustom.ts is pure; lib/chains.ts and lib/client/curveSim.ts
// are imported for real through the TS hook; lib/server/read.ts is "server-only" and is checked
// for its wiring by source.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const cc = await import("../lib/curveCustom.ts");
const chains = await import("../lib/chains.ts");
const sim = await import("../lib/client/curveSim.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(path.join(here, "..", p), "utf8");
const E = 10n ** 18n;
const GWEI = 10n ** 9n;

test("the default curve is the contract's 2 / 8, and every curve graduates at 4x its open", () => {
  assert.equal(cc.DEFAULT_CURVE.virtualBase, 2n * E);
  assert.equal(cc.DEFAULT_CURVE.gradTarget, 8n * E);
  assert.equal(cc.DEFAULT_CURVE.custom, false);
  assert.deepEqual(cc.curveAt(5n * E), { virtualBase: 5n * E, gradTarget: 20n * E, custom: true });
  assert.equal(cc.curveAt(2n * E).custom, false);
  assert.equal(sim.GRAD_BASE_TARGET, 8n * E);
  assert.equal(sim.V_BASE0, 2n * E);
  assert.equal(sim.gradTargetFor(), 8n * E);
  assert.equal(sim.gradTargetFor(40_000n * E), 160_000n * E);
});

test("curveOf fallback: only a real (v, t) answer is a custom curve; everything else is the default", () => {
  assert.deepEqual(cc.resolveCurveOf([7n * E, 28n * E]), { virtualBase: 7n * E, gradTarget: 28n * E, custom: true });
  assert.deepEqual(cc.resolveCurveOf([2n * E, 8n * E]), { ...cc.DEFAULT_CURVE }, "a default launch on an upgraded pad");
  for (const raw of [undefined, null, [0n, 0n], [1n, 0n], [0n, 4n], "x", [1, 4], [5n], {}]) {
    assert.equal(cc.resolveCurveOf(raw), cc.DEFAULT_CURVE, `fallback for ${String(raw)}`);
  }
});

test("needsCurveOf: only the current pad, only when it is marked, only an un-graduated curve", () => {
  const pad = "0x00000000000000000000000000000000000000Aa";
  const legacy = "0x00000000000000000000000000000000000000bB";
  const marked = { curveCustom: { minVirtualBase: (40_000n * E).toString() }, contracts: { launchpad: pad } };
  const unmarked = { contracts: { launchpad: pad } };
  const curve = { mode: 1, graduated: false };
  assert.equal(cc.needsCurveOf(marked, pad.toLowerCase(), curve), true, "address case does not matter");
  assert.equal(cc.needsCurveOf(unmarked, pad, curve), false, "a pad without curveCustom is never asked");
  assert.equal(cc.needsCurveOf(marked, legacy, curve), false, "a legacy pad predates custom curves");
  assert.equal(cc.needsCurveOf(marked, pad, { mode: 0, graduated: false }), false, "V3LP");
  assert.equal(cc.needsCurveOf(marked, pad, { mode: 1, graduated: true }), false, "graduated: progress is 100% either way");
  assert.equal(cc.needsCurveOf({ ...marked, curveCustom: { minVirtualBase: "nonsense" } }, pad, curve), false, "malformed = absent");
});

test("progress is realBase / the launch's own target, capped", () => {
  assert.equal(cc.curveProgressBps(4n * E, 8n * E), 5000, "default curve, half way");
  assert.equal(cc.curveProgressBps(4n * E, 160_000n * E), 0, "4 base on a 160k-base target is nowhere");
  assert.equal(cc.curveProgressBps(80_000n * E, 160_000n * E), 5000);
  assert.equal(cc.curveProgressBps(9n * E, 8n * E), 10000);
  assert.equal(cc.curveProgressBps(1n, 0n), 0);
});

test("parseCurveCustom takes the config field or the deploy plan's raw string, inside the contract's bounds", () => {
  assert.deepEqual(cc.parseCurveCustom({ minVirtualBase: "40000000000000000000000" }), { minVirtualBase: "40000000000000000000000" });
  assert.deepEqual(cc.parseCurveCustom("1000000000"), { minVirtualBase: "1000000000" }, "1 gwei is the absolute floor");
  for (const bad of [undefined, null, "", "0", "-5", "1.5", "0x10", "999999999", "1000000001", { minVirtualBase: 5 }, (200_000_001n * E).toString()]) {
    assert.equal(cc.parseCurveCustom(bad), undefined, `rejects ${JSON.stringify(String(bad))}`);
  }
  assert.equal(cc.curveCustomMin({}), null);
  assert.equal(cc.curveCustomMin({ curveCustom: { minVirtualBase: "2000000000" } }), 2n * GWEI);
});

test("virtualBaseProblem mirrors BadVBase exactly", () => {
  const min = 3n * E;
  assert.equal(cc.virtualBaseProblem(min, min, "WETH"), "");
  assert.equal(cc.virtualBaseProblem(cc.MAX_CURVE_VIRTUAL_BASE, min), "");
  assert.match(cc.virtualBaseProblem(min - GWEI, min, "WETH"), /at least 3 WETH/);
  assert.match(cc.virtualBaseProblem(min + 1n, min), /whole number of gwei/);
  assert.match(cc.virtualBaseProblem(cc.MAX_CURVE_VIRTUAL_BASE + GWEI, min), /at most 200000000/);
  assert.equal(cc.formatWei(1_234_500_000_000_000_000n), "1.2345");
  assert.equal(cc.formatWei(40_000n * E), "40000");
});

test("the curveOf ABI matches the generated pad ABI", async () => {
  const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
  const gen = launchpadAbi.find((x) => x.type === "function" && x.name === "curveOf");
  assert.ok(gen, "sync-web-abis must have written curveOf");
  assert.deepEqual(gen.inputs.map((i) => i.type), cc.curveOfAbi[0].inputs.map((i) => i.type));
  assert.deepEqual(gen.outputs.map((o) => o.type), cc.curveOfAbi[0].outputs.map((o) => o.type));
  for (const name of ["launchCurve", "launchCurveAndBuy", "MIN_CURVE_VIRTUAL_BASE", "MAX_CURVE_VIRTUAL_BASE"]) {
    assert.ok(launchpadAbi.some((x) => x.type === "function" && x.name === name), name);
  }
  assert.ok(launchpadAbi.some((x) => x.type === "event" && x.name === "CurveConfigured"));
  assert.ok(launchpadAbi.some((x) => x.type === "error" && x.name === "BadVBase"));
});

test("curveCustom only ever sits on a deployed pad (the deploy rewire writes both together)", () => {
  // Was "no served chain has curveCustom yet": true until the first pad v3.1 publish, after which
  // publish.sh's own `npm test` would have failed on the very rewire it was checking.
  const all = chains.venueChainCatalog();
  for (const c of all.filter((x) => x.curveCustom)) {
    assert.ok(chains.isDeployed(c), `${c.key} has curveCustom but no deployed pad`);
    assert.match(String(c.curveCustom.minVirtualBase), /^[1-9][0-9]*000000000$/, `${c.key}: floor is not whole gwei`);
  }
  for (const c of chains.CHAINS.filter((x) => chains.hasCustomCurve(x))) assert.ok(c.curveCustom, `${c.key} lists custom curves without a floor`);
});

test("custom curves on Monad: offered even though the default curve stays too cheap", () => {
  const mon = chains.venueChainCatalog().find((c) => c.key === "monad-mainnet");
  assert.ok(mon && chains.hasV3(mon));
  assert.equal(chains.curveTooCheap(mon), true);
  assert.equal(chains.hasCurve(mon), false, "the default curve is still off");
  assert.equal(chains.hasCustomCurve(mon), false, "not marked yet");
  assert.doesNotMatch(chains.curveUnavailableReason(mon), /Pro launch/);
  const upgraded = { ...mon, curveCustom: { minVirtualBase: (40_000n * E).toString() } };
  assert.equal(chains.curveTooCheap(upgraded), true, "curveTooCheap keeps its default-curve meaning");
  assert.equal(chains.hasCurve(upgraded), false, "the create page still does not launch the 2-WMON default");
  assert.equal(chains.hasCustomCurve(upgraded), true);
  assert.match(chains.curveUnavailableReason(upgraded), /opens at 2 WMON.*Pro launch page \(\/dev\)/);
});

test("custom curves never apply where the curve cannot run: a 6-dp base or no pad", () => {
  const arc = chains.venueChainCatalog().find((c) => c.key === "arc-mainnet");
  assert.equal(chains.hasCustomCurve({ ...arc, curveCustom: { minVirtualBase: "1000000000" } }), false, "USDC is 6 dp: BASE_IS_18 is false");
  const noPad = chains.venueChainCatalog().find((c) => c.key === "polygon-mainnet");
  assert.equal(chains.hasCustomCurve({ ...noPad, curveCustom: { minVirtualBase: "1000000000" } }), chains.hasV3(noPad));
});

test("curveSim at a custom virtual base: the curve sells out exactly at 4x, like the default", () => {
  for (const vb of [2n * E, 40_000n * E, 123_456_789n * GWEI]) {
    const gross = sim.gradTargetFor(vb) * 2n; // more than enough to fill
    const s = sim.simulateBundle([gross], 0, 0, vb);
    assert.equal(s.filledCurve, true);
    assert.equal(s.totalTokens, sim.CURVE_SUPPLY);
    assert.equal(s.startMcapWei, vb, "opens at vb of fully diluted value (vT == total supply)");
    // At sell-out the virtual base is 5 vb and the virtual token 200M: price x supply = 25 vb.
    const exact = sim.simulateBundle([sim.gradTargetFor(vb)], 0, 0, vb);
    assert.equal(exact.filledCurve, true, "a net buy of exactly the target fills the curve");
  }
  // The default call is unchanged by the new parameter.
  assert.deepEqual(sim.simulateBundle([E], 100, 0), sim.simulateBundle([E], 100, 0, 2n * E));
  assert.equal(sim.presaleHardcapWei(1000, 10), sim.presaleHardcapWei(1000, 10, 2n * E));
  // A presale hard-cap scales with the curve (the same reserve costs twice the base on a curve
  // twice as deep), up to the contract's ceil rounding.
  const a = sim.presaleHardcapWei(1000, 0, 2n * E), b = sim.presaleHardcapWei(1000, 0, 4n * E);
  assert.ok(b - 2n * a <= 2n && 2n * a - b <= 2n, `${a} ${b}`);
});

test("the reader measures progress against the launch's own target, and batches curveOf", () => {
  const src = read("lib/server/read.ts");
  assert.doesNotMatch(src, /8n \* 10n \*\* 18n/, "no hard-coded 8-base target left");
  assert.match(src, /progressBps = curveProgressBps\(st\.realBase, p\.curve\.gradTarget\)/);
  // Batched path: curveOf rides in wave A (the multicall that already carries getLaunch), and a
  // dropped answer drops the token to the per-token path instead of publishing the default.
  assert.match(src, /p\.curve = push\(lpCall\(c, curveOfAbi, "curveOf", \[token\]\)\)/);
  assert.match(src, /if \(raw === undefined\) continue;/);
  // Per-token path: the owning pad, the shared gate, and a dropped read is rethrown.
  assert.match(src, /const curve = await curveFor\(c, pad, token, st\)/);
  assert.match(src, /if \(!needsCurveOf\(c\.cfg, pad, st\)\) return DEFAULT_CURVE;/);
  assert.match(src, /if \(chainRefused\(e\)\) return DEFAULT_CURVE;\s*throw e;/);
});

test("the token page states the launch's own graduation target", () => {
  const page = read("app/(site)/token/[address]/TokenPageClient.tsx");
  assert.doesNotMatch(page, /of 8 \{cfg\.baseSymbol\}/);
  assert.match(page, /of \{fmtBase\(token\.curveGradTarget \?\? 8, cfg\.baseSymbol\)\}/);
});

test("the /dev EVM panel launches only through the exec variants and lists only marked chains", () => {
  const panel = read("components/dev/EvmCurveLaunch.tsx");
  assert.match(panel, /CHAINS\.filter\(\(c\) => hasCustomCurve\(c\)\)/);
  assert.match(panel, /await launchCurveAndBuyClient\(cfg\.key,/);
  assert.match(panel, /await launchCurveClient\(cfg\.key, common\)/);
  assert.doesNotMatch(panel, /writeContract|ensureApproval|functionName: "launch/, "no money logic of its own");
  assert.match(panel, /The upgraded EVM pads are being deployed/);
  const pro = read("components/dev/ProLaunch.tsx");
  assert.match(pro, /<EvmCurveLaunch presets=\{presets\} savePresets=\{savePresets\} \/>/);
  assert.doesNotMatch(pro, /curve contracts are being upgraded/);
});
