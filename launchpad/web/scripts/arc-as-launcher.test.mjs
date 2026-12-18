// Anti-snipe Arc launcher (ArcV4LauncherAS) alongside the Dyn launcher: param building, per-token launcher resolution,
// the fee resolver's AS hook, the generated ABI's AS-only shape and the NEXT_PUBLIC_ARC_AS gating. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); } catch (e) {
    if (e.code === "ERR_MODULE_NOT_FOUND" && spec.startsWith(".") && !/\\.[mc]?[jt]s$/.test(spec)) return next(spec + ".ts", ctx);
    throw e;
  }
}`), import.meta.url);

const AS = await import("../lib/arcAntiSnipe.ts");
const { resolveArcTokenLauncher } = await import("../lib/arcLaunchers.ts");
const { resolveArcTokenFees, ARC_DYN_FEE_HOOK_AS } = await import("../lib/arcFeeResolver.ts");

const is = (a, b) => a.toLowerCase() === b.toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";
const DYN = "0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34";
const ASL = "0x39A8F2ca509596e60C10bE200c98a87E4484A52e";
const DEF = { premiumBps: 3000, windowSecs: 300 };

test("anti-snipe params: blank = owner default (0/0), half-set completed from the live default, allowlist off", () => {
  assert.deepEqual(AS.arcAntiSnipeParams(undefined, DEF), { openingPremiumBps: 0, openingWindowSecs: 0, minOpeningBuyUsdc: 0n, useAllowlist: false, allowlistWindowSecs: 0n });
  assert.equal(AS.arcAntiSnipeParams({ openingPremiumBps: 1000 }, DEF).openingWindowSecs, 300);
  assert.equal(AS.arcAntiSnipeParams({ openingWindowSecs: 60 }, DEF).openingPremiumBps, 3000);
  const full = AS.arcAntiSnipeParams({ openingPremiumBps: 5000, openingWindowSecs: 259200, minOpeningBuyUsdc: 5_000_000n }, DEF);
  assert.deepEqual([full.openingPremiumBps, full.openingWindowSecs, full.minOpeningBuyUsdc], [5000, 259200, 5_000_000n]);
  // a half-set override against an owner default of OFF would silently disable it: refused
  assert.throws(() => AS.arcAntiSnipeParams({ openingPremiumBps: 1000 }, { premiumBps: 0, windowSecs: 0 }));
});

test("anti-snipe validation mirrors ArcASLib caps (premium <= 50%, window 30 s .. 3 days)", () => {
  assert.equal(AS.arcAntiSnipeError({ openingPremiumBps: 5000, openingWindowSecs: 30 }), null);
  assert.ok(AS.arcAntiSnipeError({ openingPremiumBps: 5001 }));
  assert.ok(AS.arcAntiSnipeError({ openingWindowSecs: 29 }));
  assert.ok(AS.arcAntiSnipeError({ openingWindowSecs: 259201 }));
  assert.ok(AS.arcAntiSnipeError({ minOpeningBuyUsdc: -1n }));
});

test("bundle shares follow ArcASLib.disperse (pro-rata, last absorbs dust)", () => {
  const s = AS.arcAsBundleShares([1n, 1n, 1n], 100n);
  assert.deepEqual(s, [33n, 33n, 34n]);
  assert.equal(s.reduce((a, b) => a + b, 0n), 100n);
});

test("per-token launcher: first launcher whose getLaunch(token).creator != 0, venue/hook read from THAT launcher, cached", async () => {
  const calls = [];
  const asToken = "0x00000000000000000000000000000000000000a5";
  const dynToken = "0x00000000000000000000000000000000000000d1";
  const read = async ({ address, functionName, args }) => {
    calls.push(`${address}:${functionName}`);
    if (functionName === "getLaunch") {
      const mine = (is(address, ASL) && is(args[0], asToken)) || (is(address, DYN) && is(args[0], dynToken));
      return { creator: mine ? "0x000000000000000000000000000000000000c0de" : ZERO };
    }
    if (functionName === "venue") return is(address, ASL) ? "0x6Cc0342c8596d274455207a49b66607f59915954" : "0x5acC37E70b1eBbc567260470d3762960703323a5";
    if (functionName === "hook") return is(address, ASL) ? "0x8b752B43cD08Be78757CF90589e7A91C7b582044" : "0x043eFE7c1f5F20e87f7b01ba6068029a018e6044";
    throw new Error("unexpected " + functionName);
  };
  const a = await resolveArcTokenLauncher(read, asToken, [ASL, DYN]);
  assert.ok(is(a.launcher, ASL) && is(a.venue, "0x6Cc0342c8596d274455207a49b66607f59915954"));
  const d = await resolveArcTokenLauncher(read, dynToken, [ASL, DYN]);
  assert.ok(is(d.launcher, DYN) && is(d.venue, "0x5acC37E70b1eBbc567260470d3762960703323a5") && is(d.hook, "0x043eFE7c1f5F20e87f7b01ba6068029a018e6044"));
  assert.equal(await resolveArcTokenLauncher(read, "0x00000000000000000000000000000000000000ff", [ASL, DYN]), null);
  const n = calls.length;
  await resolveArcTokenLauncher(read, dynToken, [ASL, DYN]);
  assert.equal(calls.length, n, "a resolved token is cached");
});

test("fee resolver reads an AS token on the AS hook, with the live opening premium", async () => {
  const token = "0x1111111111111111111111111111111111111111";
  const read = async ({ address, functionName }) => {
    if (!is(address, ARC_DYN_FEE_HOOK_AS)) {
      if (functionName === "feeConfigOf") return [0, 0, 0, 0, false];
      throw new Error("revert");
    }
    if (functionName === "feeConfigOf") return [100, 100, 200, 300, true, 3000, 300, 1n];
    if (functionName === "buyFeeBps") return [100n, 200n];
    if (functionName === "sellFeeBps") return [100n, 300n];
    if (functionName === "currentOpeningPremiumBps") return 2500n;
    throw new Error("unexpected " + functionName);
  };
  const r = await resolveArcTokenFees(read, token);
  assert.equal(r.shape, "dyn");
  assert.ok(is(r.hook, ARC_DYN_FEE_HOOK_AS));
  assert.deepEqual([r.buyBps, r.sellBps, r.openingPremiumBps], [300, 400, 2500]);
});

test("generated AS ABI: LaunchParams has the 5 trailing anti-snipe fields, launch takes a trailing allowlist", () => {
  const src = fs.readFileSync(new URL("../lib/generated/arcV4LauncherAS.abi.ts", import.meta.url), "utf8");
  const abi = JSON.parse(src.slice(src.indexOf("["), src.lastIndexOf("]") + 1));
  const launch = abi.find((f) => f.type === "function" && f.name === "launch");
  assert.deepEqual(launch.inputs[0].components.slice(-5).map((c) => c.name), ["openingPremiumBps", "openingWindowSecs", "minOpeningBuyUsdc", "useAllowlist", "allowlistWindowSecs"]);
  assert.equal(launch.inputs.at(-1).type, "address[]");
  assert.equal(abi.find((f) => f.name === "launchWithAllocations").inputs.at(-1).type, "address[]");
  const gl = abi.find((f) => f.name === "getLaunch").outputs[0].components;
  assert.equal(gl.length, 12);
});

test("NEXT_PUBLIC_ARC_AS gating: literal env ref, default address, Dyn var keeps its meaning", () => {
  const chains = fs.readFileSync(new URL("../lib/chains.ts", import.meta.url), "utf8");
  assert.match(chains, /export const ARC_AS_ON = process\.env\.NEXT_PUBLIC_ARC_AS === "1";/);
  assert.match(chains, /ARC_AS_LAUNCHER_MAINNET_DEFAULT = "0x39A8F2ca509596e60C10bE200c98a87E4484A52e"/);
  assert.match(chains, /ARC_ASX_LAUNCHER_MAINNET_DEFAULT = "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40"/);
  assert.match(chains, /process\.env\.NEXT_PUBLIC_ARC_AS_LAUNCHER_MAINNET/);
  assert.match(chains, /"arc-mainnet": process\.env\.NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET,/);
  const page = fs.readFileSync(new URL("../app/(site)/create/page.tsx", import.meta.url), "utf8");
  assert.match(page, /const arcAs = ARC_AS_ON && arcDyn;/);
  assert.match(page, /\{arcAs && \(\n\s+<details[^>]*>\n\s+<summary[^>]*>Anti-snipe \(advanced\)<\/summary>/);
});
