// STARKPad's fee schedule switch (lib/starknet/feeSchedule.ts, NEXT_PUBLIC_STARKPAD_FEES_V2), offline:
//  - OFF: every fee number, swap quote and its calls, a direct launch's calls, the bridge fee quotes and a curve bundle
//    plan are byte for byte what they were BEFORE the switch existed (scripts/fixtures/starknet-fees-v1.snapshot.json,
//    recorded from the unchanged code by scripts/starknet-fees-v2-snap.mjs);
//  - ON: the new schedule reaches the same code paths (0.3% swaps, 0% app fee on tokens with an on-chain fee, free
//    launches, 0.2% on-chain platform fee proposed, 0.3% bridge, 0.5% curve bundles, curve 0.4% + 0.3%).
// The chain is mocked inside the worker; nothing is signed or sent.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const ROOT = new URL("..", import.meta.url).pathname;
const FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"];
function snap(env) {
  const e = { ...process.env, ...env };
  for (const k of ["NEXT_PUBLIC_STARKPAD_FEES_V2", "SNAP_LOCKER_MIN"]) if (!(k in env)) delete e[k];
  return execFileSync(process.execPath, [...FLAGS, "scripts/starknet-fees-v2-snap.mjs"], { cwd: ROOT, env: e, encoding: "utf8", maxBuffer: 1 << 24, timeout: 120_000 });
}
const FIXTURE = fs.readFileSync(ROOT + "scripts/fixtures/starknet-fees-v1.snapshot.json", "utf8");

test("flag OFF: quotes, launch calls, bridge quotes and bundle plans are byte for byte today's", () => {
  assert.equal(snap({}), FIXTURE);
});

test("flag set to anything but \"1\" is OFF", () => {
  assert.equal(snap({ NEXT_PUBLIC_STARKPAD_FEES_V2: "true" }), FIXTURE);
});

test("flag ON: the new schedule everywhere the server computes a fee", () => {
  const off = JSON.parse(FIXTURE);
  const on = JSON.parse(snap({ NEXT_PUBLIC_STARKPAD_FEES_V2: "1", SNAP_LOCKER_MIN: "20" }));
  const c = on.constants;
  assert.equal(c.SN_SWAP_FEE_BPS, 30);
  assert.equal(c.STARKPAD_SWAP_FEE_BPS, 30);
  assert.equal(c.STARKPAD_FEE_BPS, 30);
  assert.equal(c.BRIDGE_FEE_BPS, 30);
  assert.equal(c.BRIDGE_FEE_CAP_BPS, 30);
  assert.equal(c.STARKPAD_SUPPLY_BPS, 0);
  assert.equal(c.DEFAULT_ONCHAIN_PLATFORM_FEE_BPS, 20);
  assert.equal(c.MAX_ONCHAIN_PLATFORM_FEE_BPS, 600);
  assert.equal(c.SN_REFERRAL_PCT, 20);
  assert.deepEqual(c.curve, { protocolFeeBps: 40, creatorFeeBps: 30, lpCreatorShareBps: 8000 });
  assert.deepEqual(c.v6, { minBps: 20, maxBps: 600, defaultBps: 20 });
  assert.deepEqual(c.tiers, off.constants.tiers, "Ekubo tiers are Ekubo's: unchanged");

  const s = on.server;
  assert.equal(s.swapFeeBps, 30);
  assert.equal(s.feeConfig.bps, 30);
  assert.equal(s.supplyShareBps, 0);
  assert.equal(s.swapFeeForPlain.bps, 30);
  assert.deepEqual(s.swapFeeForOnchain, { bps: 0, starknet: "", evm: "", onchainBps: 100 }, "no app fee on a token that pays an on-chain fee");
  assert.deepEqual(s.bundleAppFee, { ...off.server.bundleAppFee, bps: 50, amount: `${(3n * 10n ** 19n + 7n) * 50n / 10_000n}n` });

  // bridge: 0.3% of the amount, its label from the same number
  assert.equal(on.bridge.bps, 30);
  assert.equal(on.bridge.of1000Usdc, "3000000n");
  assert.equal(on.bridge.line.label, "Platform fee (0.3%)");
  assert.equal(on.bridge.arrivalSwap.platformFee.bps, 30);
  assert.equal(on.bridge.arrivalSwap.platformFee.kind, "bridge");

  // swaps: 0.3% of the input to the fee wallet; none at all on the on-chain-fee token; curve trades untouched
  const fee = (p) => p.calls.filter((x) => x.fn === "transfer" && BigInt(x.cd[0]) === BigInt(s.feeConfig.starknet));
  assert.deepEqual(on.swaps.plain100.platformFee, { bps: 30, on: "input", amount: String(3n * 10n ** 17n), kind: "app" });
  assert.equal(BigInt(fee(on.swaps.plain100)[0].cd[1]), 3n * 10n ** 17n);
  assert.equal(on.swaps.onchain100.platformFee, null);
  assert.equal(on.swaps.onchain100.onchainPlatformBps, 100);
  assert.equal(fee(on.swaps.onchain100).length, 0);
  assert.deepEqual(on.swaps.curveBuy, off.swaps.curveBuy);

  // curve bundle: 0.5% on top of the legs, as one transfer; the legs themselves unchanged
  const b = on.bundles.curveBundle, b0 = off.bundles.curveBundle;
  assert.equal(b.appFee.bps, 50);
  assert.equal(BigInt(b.appFee.amount), BigInt(b.spend) * 50n / 10_000n);
  assert.deepEqual(b.calls.slice(0, 2), b0.calls.slice(0, 2));

  // direct launch: no supply share; the opening buy pays the 0.3% swap fee; the proposed platform fee is 0.2%
  const l = on.launches.direct;
  assert.equal(l.platformFee.bps, 0);
  assert.equal(l.platformFee.tokens, "0");
  assert.equal(l.platformFee.buyBps, 30);
  assert.equal(l.onchainFee.platformBps, 20);
  assert.deepEqual(l.onchainFee.range, [20, 600]);
  assert.equal(on.launches.directTier03.onchainFee.poolFeeBps, 50, "0.3% tier + 0.2% platform = 0.5% all-in");

  // the whitepaper's Starknet table reads the same schedule
  const wp = Object.fromEntries(on.whitepaper.map((r) => [r.key, r]));
  assert.equal(wp["sn-app-fee"].value, "0.3%");
  assert.match(wp["sn-app-fee"].who, /0% on tokens that already pay STARKPad an on-chain platform fee/);
  assert.equal(wp["sn-supply-fee"].value, "Free");
  assert.equal(wp["sn-bridge"].value, "0.3%");
  assert.equal(wp["sn-curve-protocol"].value, "0.4%");
  assert.equal(wp["sn-curve-creator"].value, "0.3%");
  assert.equal(wp["sn-desk"].value, "0.5%");
  assert.equal(wp["sn-launch-bundle"].value, "0.5%");
});

test("flag ON with the fee locker still at its old range: the app proposes what the chain allows (1%), never below it", () => {
  const on = JSON.parse(snap({ NEXT_PUBLIC_STARKPAD_FEES_V2: "1" })); // mock range 100-600, as on mainnet today
  assert.equal(on.launches.direct.onchainFee.platformBps, 100);
  assert.deepEqual(on.launches.direct.onchainFee.range, [100, 600]);
});

test("the schedule module: both schedules, one switch, a public table with no other brand", async () => {
  const S = await import("../lib/starknet/feeSchedule.ts");
  assert.equal(S.STARKPAD_FEES_V2_ON, false);
  assert.equal(S.STARKPAD_FEES, S.FEES_V1);
  for (const [k, v] of Object.entries({ swapBps: 30, bridgeBps: 30, supplyBps: 0, deskBundleBps: 50, launchBundleBps: 50, referralPct: 20, defaultTier: "0.3" })) assert.deepEqual(S.FEES_V2[k], v, k);
  assert.deepEqual(S.FEES_V2.curve, { protocolBps: 40, creatorBps: 30, lpCreatorShareBps: 8000 });
  assert.deepEqual(S.FEES_V2.onchainPlatform, { defaultBps: 20, minBps: 20, maxBps: 600 });
  for (const [k, v] of Object.entries({ swapBps: 100, bridgeBps: 100, supplyBps: 50, deskBundleBps: 300, launchBundleBps: null, referralPct: 20, defaultTier: "1" })) assert.deepEqual(S.FEES_V1[k], v, k);
  const rows = Object.fromEntries(S.publicFeeRows(S.FEES_V2).map((r) => [r.key, r]));
  assert.equal(rows.launch.fee, "Free");
  assert.equal(rows.curve.fee, "0.7%");
  assert.equal(rows["direct-platform"].fee, "0.2%");
  assert.equal(rows["direct-tier"].fee, "0.3% (default) or 1%");
  assert.equal(rows.swap.fee, "0.3%");
  assert.equal(rows.bridge.fee, "0.3%");
  assert.equal(rows.desk.fee, "0.5%");
  assert.equal(rows["launch-bundle"].fee, "0.5%");
  assert.equal(rows["bulk-send"].fee, "Free");
  assert.equal(rows.referral.fee, "20% of the platform fee");
  assert.equal(rows["lp-lock"], undefined, "the LP lock is not deployed: not announced");
  const v1 = Object.fromEntries(S.publicFeeRows(S.FEES_V1).map((r) => [r.key, r]));
  assert.equal(v1.launch.fee, "0.5% of supply");
  assert.equal(v1.curve.fee, "1.3%");
  assert.equal(v1.desk.fee, "3%");
  const text = JSON.stringify([S.publicFeeRows(S.FEES_V1), S.publicFeeRows(S.FEES_V2)]);
  assert.doesNotMatch(text, /UniPad|Launchy|Qubyt|Hokori|Pad/i);
  assert.doesNotMatch(text, /[–—]/);
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
});

test("the public Fees block on the docs page is behind the same switch and renders the schedule", () => {
  const docs = fs.readFileSync(ROOT + "app/(site)/starknet/docs/page.tsx", "utf8");
  assert.match(docs, /\{STARKPAD_FEES_V2_ON && \(\s*<Section id="fees" title="Fees">/);
  assert.match(docs, /<FeeTable \/>/);
  const t = fs.readFileSync(ROOT + "components/starknet/FeeTable.tsx", "utf8");
  assert.match(t, /publicFeeRows\(schedule\)/);
  assert.doesNotMatch(t, /"use client"/);
  // the switch is read in exactly one place, as a literal (Next inlines it into both bundles)
  const hits = [];
  for (const dir of ["lib", "components", "app"]) for (const f of fs.readdirSync(ROOT + dir, { recursive: true })) {
    if (!/\.(ts|tsx)$/.test(f)) continue;
    if (fs.readFileSync(`${ROOT}${dir}/${f}`, "utf8").includes("process.env.NEXT_PUBLIC_STARKPAD_FEES_V2")) hits.push(`${dir}/${f}`);
  }
  assert.deepEqual(hits, ["lib/starknet/feeSchedule.ts"]);
});
