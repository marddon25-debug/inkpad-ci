// lib/bundle/evmCapacity.ts: the EVM pads' measured 200-wallet bundle capacity (per-tx gas ceiling x
// measured leg gas) and the exact curve leg quotes (Launchpad._buyTo mirrored).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/bundle/evmCapacity.ts");
const { planBundle, describePlan, MAX_BUNDLE_WALLETS } = await import("../lib/bundle/plan.ts");

const CHAINS = Object.keys(c.TX_GAS_CEILING);
const E = 10n ** 18n;

test("every measured chain carries 200 wallets in launch legs + follow-ups that fit its ceiling with headroom", () => {
  for (const k of CHAINS) {
    const cap = c.evmBundleCapacity(k, "curve", { atomic: true, floors: true });
    const ceil = c.txGasCeiling(k).gas;
    assert.ok(cap.atLaunch >= 1 && cap.atLaunch <= 50, `${k} atLaunch ${cap.atLaunch}`);
    assert.ok(cap.perChunk >= 1 && cap.perChunk <= 200, `${k} perChunk ${cap.perChunk}`);
    const lim = ceil * c.GAS_HEADROOM;
    const g = c.bundleGas(k);
    assert.ok(g.launch.base + g.launch.perLeg * cap.atLaunch <= lim, `${k} launch tx over the ceiling`);
    assert.ok(g.curveChunk.base + g.curveChunk.perLeg * cap.perChunk <= lim, `${k} chunk over the ceiling`);
    const p = planBundle(MAX_BUNDLE_WALLETS, cap);
    assert.equal(p.launch.length + p.chunks.flat().length, 200);
    const v3 = c.evmBundleCapacity(k, "v3lp", { atomic: true, floors: true });
    assert.equal(v3.atLaunch, 0, "V3LP launches buy for the creator only");
    assert.ok(g.v3Chunk.base + g.v3Chunk.perLeg * v3.perChunk <= lim);
  }
});

test("the tight chains: 2^24 caps, Sei's 12.5M block, HyperEVM small blocks", () => {
  for (const k of ["base-mainnet", "bsc-mainnet", "op-mainnet", "ink-mainnet", "unichain-mainnet", "worldchain-mainnet", "berachain-mainnet", "arc-mainnet"]) {
    assert.equal(c.txGasCeiling(k).gas, 2 ** 24, k);
  }
  assert.equal(c.txGasCeiling("sei-mainnet").gas, 12_500_000);
  assert.equal(c.txGasCeiling("hyperevm-mainnet").gas, 30_000_000);
  assert.equal(c.txGasCeiling("hyperevm-mainnet", { bigBlocks: false }).gas, 3_000_000);
  const small = c.evmBundleCapacity("hyperevm-mainnet", "curve", { atomic: true, floors: true, postLaunch: true, bigBlocks: false });
  const hg = c.bundleGas("hyperevm-mainnet").curveChunk;
  assert.ok(small.perChunk >= 1 && hg.base + hg.perLeg * small.perChunk <= 3_000_000 * c.GAS_HEADROOM);
  assert.equal(c.txGasCeiling("some-new-chain").gas, 2 ** 24, "unmeasured chains assume the tightest cap");
});

test("post-launch bulk buys have no launch legs; legacy bundlers stay at 20 wallets", () => {
  const post = c.evmBundleCapacity("base-mainnet", "curve", { atomic: true, floors: true, postLaunch: true });
  assert.equal(post.atLaunch, 0);
  assert.ok(planBundle(200, post).chunks.length >= 1);
  const legacy = c.evmBundleCapacity("base-mainnet", "curve", { atomic: true, floors: false });
  assert.equal(legacy.maxWallets, 20);
  assert.equal(legacy.floors, false);
  assert.match(legacy.note, /slippage floors/);
  assert.deepEqual(planBundle(20, legacy), { launch: Array.from({ length: 20 }, (_, i) => i), chunks: [] });
  const legacyTwoStep = c.evmBundleCapacity("base-mainnet", "curve", { atomic: false, floors: false });
  assert.equal(legacyTwoStep.atLaunch, 0);
  assert.equal(planBundle(20, legacyTwoStep).chunks.length, 1, "today's one bundle after the launch");
  assert.throws(() => planBundle(201, post));
});

test("gas limits: measured limit + 10%, never above the ceiling", () => {
  const g = c.gasLimitFor(c.BUNDLE_GAS.curveChunk, 10, 2 ** 24);
  assert.equal(g, BigInt(Math.ceil((c.BUNDLE_GAS.curveChunk.base + 10 * c.BUNDLE_GAS.curveChunk.perLeg) * 1.1)));
  assert.equal(c.gasLimitFor(c.BUNDLE_GAS.curveChunk, 500, 2 ** 24), BigInt(2 ** 24));
});

test("effective tax: the pad's stepped launch tax", () => {
  assert.equal(c.effectiveTaxBps(200, 0, 0, 0, 100), 200);
  assert.equal(c.effectiveTaxBps(200, 3000, 3600, 1000, 1000), 3000);
  // 28% extra in 6 steps of 5% over an hour: after 600 s one step down
  assert.equal(c.effectiveTaxBps(200, 3000, 3600, 1000, 1600), 2500);
  assert.equal(c.effectiveTaxBps(200, 3000, 3600, 1000, 1000 + 3599), 500);
  assert.equal(c.effectiveTaxBps(200, 3000, 3600, 1000, 1000 + 3600), 200);
});

test("curve quotes: the default curve walks up, the tax is on the gross, the supply clamp graduates", () => {
  const s = c.freshCurve();
  const q = c.quoteCurveChunk(s, [E, E], 10, 100);
  // leg 0: effIn 0.999 ether on 2 ether / 1e9 tokens
  const eff = E - E / 1000n;
  const out0 = c.CURVE_VIRTUAL_TOKEN - (2n * E * c.CURVE_VIRTUAL_TOKEN) / (2n * E + eff);
  assert.equal(q.legs[0].gross, out0);
  assert.equal(q.legs[0].net, out0 - (out0 * 100n) / 10000n);
  assert.ok(q.legs[1].gross < q.legs[0].gross, "later legs pay more");
  assert.equal(q.graduatesAt, null);
  const fill = c.quoteCurveChunk(s, [3n * E, 3n * E, 4n * E], 10, 0);
  assert.equal(fill.graduatesAt, 2);
  assert.equal(fill.totalGross, c.CURVE_SUPPLY, "the curve sells exactly its supply");
  assert.ok(fill.legs[2].spent < 4n * E, "the clamped leg is refunded");
  assert.equal(c.chunkQuoteProblem(fill), null, "graduating on the LAST leg is fine");
  const mid = c.quoteCurveChunk(s, [3n * E, 9n * E, E], 10, 0);
  assert.match(c.chunkQuoteProblem(mid), /Wallet 2 of this chunk would fill the curve/);
  assert.equal(c.chunkValue([E, 2n * E], 100), 3n * E + (3n * E) / 100n);
});

test("plan text for the 200 case on a 2^24 chain", () => {
  const cap = c.evmBundleCapacity("unichain-mainnet", "curve", { atomic: true, floors: true });
  assert.match(describePlan(planBundle(200, cap)), /in the launch transaction \+ \d follow-up transactions?/);
});

test("Arc (USDC base, V3LP only): 200 wallets = 3 bundleBuyV3LPFrom chunks under the 2^24 cap", () => {
  const cap = c.evmBundleCapacity("arc-mainnet", "v3lp", { atomic: false, floors: true });
  assert.equal(cap.atLaunch, 0); // launchAt buys for the creator only
  assert.equal(cap.ceiling.gas, 2 ** 24);
  assert.equal(cap.perChunk, 96); // measured on real Arc state (eth_simulateV1): 111.2k gasUsed/leg, x1.3
  assert.deepEqual(planBundle(200, cap).chunks.map((x) => x.length), [96, 96, 8]);
  const g = c.bundleGas("arc-mainnet").v3Chunk;
  assert.ok(c.gasLimitFor(g, cap.perChunk, cap.ceiling.gas) < BigInt(2 ** 24));
  // a curve can never run on Arc (BASE_IS_18 false), and no launch legs are planned there
  assert.equal(c.evmBundleCapacity("arc-mainnet", "v3lp", { atomic: true, floors: true }).atLaunch, 0);
});
