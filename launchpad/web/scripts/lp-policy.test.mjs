// The EVM LP policy (owner, 2026-10-17): no LP choice on the create page, every EVM launch sends
// LOCK + 90 days. The lib still computes ONE plain line about the liquidity and the create page
// prints it beside the launch button. Owner 2026-11: the token page (trading UI) no longer shows
// any LP lock/burn/custody status - the lib + create-page line stay, the token-page surface is
// gone. Offline: real TSX rendered with react-dom/server, plus source placement checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const LINE = "LP locked 90 days, then held by the platform";
const CREATOR = "LP locked 90 days, then released to the creator";

function load(relative) {
  const filename = path.join(root, relative);
  const out = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (id) => {
    if (id.startsWith("@/")) {
      const p = path.join(root, id.slice(2));
      return load(path.relative(root, [p + ".ts", p + ".tsx"].find((c) => fs.existsSync(c))));
    }
    assert.ok(["react", "react/jsx-runtime"].includes(id), `unexpected dependency ${id}`);
    return require(id);
  };
  vm.runInThisContext(`(function(require,module,exports){\n${out}\n})`, { filename })(localRequire, mod, mod.exports);
  return mod.exports;
}

const policy = load("lib/lpPolicy.ts");
const { EvmLpLine } = load("components/LpPolicyLine.tsx");

test("the policy: LOCK, exactly 90 days (every live pad's MIN_LOCK), and the one line", () => {
  assert.equal(policy.EVM_LP_MODE, 0);
  assert.equal(policy.EVM_LOCK_DAYS, 90);
  assert.equal(policy.EVM_LOCK_SECONDS, 7_776_000);
  assert.equal(policy.EVM_LP_LINE, LINE);
  assert.doesNotMatch(LINE, /[–—]/, "no en or em dashes in UI copy");
});

test("both lines render: the create page's pre-sign line and the token page's lock row", () => {
  for (const text of [LINE, CREATOR]) {
    const create = renderToStaticMarkup(React.createElement(EvmLpLine, { text }));
    assert.match(create, /^<p data-testid="evm-lp-line"[^>]*>/);
    assert.ok(create.includes(text));
    const row = renderToStaticMarkup(React.createElement(EvmLpLine, { text, as: "li" }));
    assert.match(row, /^<li data-testid="lp-platform-line">/);
    assert.ok(row.includes(text));
  }
});

test("token page shows the line only for platform custody or Arc v4, never on a live curve", () => {
  const s = policy.showsPlatformLpLine;
  assert.equal(s({ onCurve: false, lpPlatformHeld: true }), true);
  assert.equal(s({ onCurve: false, arcLaunched: true }), true);
  assert.equal(s({ onCurve: false }), false, "older launches keep their lock as read");
  assert.equal(s({ onCurve: false, lpPlatformHeld: false }), false);
  assert.equal(s({ onCurve: true, lpPlatformHeld: true, arcLaunched: true }), false);
});

test("create page: no LP choice, LOCK + 90 days sent, the line sits right before the launch button", () => {
  const src = read("app/(site)/create/page.tsx");
  for (const gone of [/setLpMode/, /setLockDays/, /Burn LP/, /"6 months"/, /lpMode === "burn"/, /locked forever/i]) {
    assert.doesNotMatch(src, gone);
  }
  assert.equal((src.match(/lockDuration: EVM_LOCK_SECONDS/g) ?? []).length, 3, "gated, connected and the V2Launcher call all send 90 days");
  assert.equal((src.match(/lpMode: EVM_LP_MODE/g) ?? []).length, 2, "gated + connected launch both send LOCK");
  assert.doesNotMatch(src, /<EvmLpLine/, "owner 2026-10-17: no LP policy line on the create page");
  assert.match(src, /<KeepSupplyAside/, "Arc's Keep supply aside stays");
});

test("token page: the LP lock/burn status is NOT shown in the trading UI", () => {
  // Owner 2026-11: the LP lock stays on-chain (90-day platform-held) but the app must not
  // DISPLAY lock/burn/custody status anywhere in the trading UI. The chain-read custody flag
  // and the per-launch line are gone from the token page.
  const src = read("app/(site)/token/[address]/TokenPageClient.tsx");
  assert.doesNotMatch(src, /showsPlatformLpLine\(/, "no platform-custody LP line on the token page");
  assert.doesNotMatch(src, /tokenLpLine\(/, "no per-launch LP lock line on the token page");
  assert.doesNotMatch(src, /<EvmLpLine/, "owner 2026-10-17: no LP policy line on the token page");
  assert.doesNotMatch(src, /LP locked forever/);
  assert.doesNotMatch(src, /What holds the liquidity/, "no LP-custody section heading");
  assert.doesNotMatch(src, /Why it can't rug/, "no 'can't rug' LP claim");
  assert.doesNotMatch(src, /with our position/, "no 'LP burned/locked' disposition on the graduation card");
  // The data layer is untouched: the API still reads platform custody onto the summary; it
  // just has no UI surface on this page any more.
  const route = read("app/api/token/[address]/route.ts");
  assert.match(route, /lpPlatformCustody\(chain, token\)/);
  assert.match(route, /if \(custody === true\) token\.lpPlatformHeld = true;/);
});

// Live pads today register the CREATOR as the lock beneficiary; only a new pad's v2 locker
// (with `platformCustody`) registers the platform. Chain entries come from the real table.
process.env.NEXT_PUBLIC_CHAINS = "bsc-mainnet,robinhood-mainnet,base-mainnet";
const { register } = await import("node:module");
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const chains = await import("../lib/chains.ts");
const real = await import("../lib/lpPolicy.ts");

test("create page line per chain: live pad (bsc-mainnet) says creator, a new pad says platform", () => {
  const bsc = chains.CHAINS.find((c) => c.key === "bsc-mainnet");
  assert.ok(bsc, "bsc-mainnet in the chain table");
  const v2Graduation = chains.curveGraduatesToV2(bsc);
  // Live BSC pad: its V2LpLocker has no platformCustody -> the creator, on every market type.
  for (const mode of ["CURVE", "V3LP", "V2PAIR", "V4HOOK"]) {
    const after = real.lpAfterLock({ mode, v2Graduation, padPlatformCustody: false, arcV4: false });
    assert.equal(after, "creator", mode);
    assert.equal(real.lpLineFor(after), CREATOR);
  }
  // Probe not read yet: still the creator (the fact on every live pad).
  assert.equal(real.lpAfterLock({ mode: "CURVE", v2Graduation, padPlatformCustody: null, arcV4: false }), "creator");
  // New pad (same chain shape, locker with platformCustody): a v2-graduating curve -> platform.
  assert.equal(v2Graduation, true, "BSC curves graduate onto a v2 pair");
  const after = real.lpAfterLock({ mode: "CURVE", v2Graduation, padPlatformCustody: true, arcV4: false });
  assert.equal(after, "platform");
  assert.equal(real.lpLineFor(after), LINE);
  // ...but its direct v3 launch still registers the creator.
  assert.equal(real.lpAfterLock({ mode: "V3LP", v2Graduation, padPlatformCustody: true, arcV4: false }), "creator");
  // Arc v4 (new venue) -> platform; bin pool -> no lock line.
  assert.equal(real.lpAfterLock({ mode: "V3LP", v2Graduation: false, padPlatformCustody: null, arcV4: true }), "platform");
  assert.equal(real.lpAfterLock({ mode: "DLMM", v2Graduation: false, padPlatformCustody: null, arcV4: false }), null);
});

test("token page line: older and live-pad launches say creator (real date when read), custody says platform", () => {
  const t = real.tokenLpLine;
  const now = 1_800_000_000;
  // live-pad / older lock, date read: the real date, creator withdraws
  assert.equal(t({ onCurve: false, lpMode: "lock", unlockTime: now + 86_400, nowSec: now, lockDate: "Jan 15, 2027" }),
    "LP locked until Jan 15, 2027, then released to the creator");
  assert.equal(t({ onCurve: false, lpMode: "lock", unlockTime: now - 1, nowSec: now, lockDate: "Jan 15, 2027" }),
    "LP lock ended Jan 15, 2027, creator can withdraw");
  assert.equal(t({ onCurve: false, lpMode: "lock" }), CREATOR, "lock date unread");
  // new pad: the chain records platform custody
  assert.equal(t({ onCurve: false, lpMode: "lock", lpPlatformHeld: true, unlockTime: now + 1, nowSec: now, lockDate: "x" }), LINE);
  assert.equal(t({ onCurve: false, lpMode: "burn", arcLaunched: true }), LINE);
  // burned and live curves keep their own wording
  assert.equal(t({ onCurve: false, lpMode: "burn" }), null);
  assert.equal(t({ onCurve: true, lpMode: "lock", lpPlatformHeld: true }), null);
});

test("pad probe: the graduator must CALL registerPlatform (live lockers already have platformCustody)", async () => {
  const { toFunctionSelector } = await import("viem");
  const sel = toFunctionSelector("registerPlatform(address,address,uint256,uint64)").slice(2);
  const src = read("lib/client/padCustody.ts");
  assert.match(src, /toFunctionSelector\("registerPlatform\(address,address,uint256,uint64\)"\)/);
  assert.match(src, /contracts\.curveGraduator/);
  assert.doesNotMatch(src, /platformCustody\(address\)"\)/, "the locker selector is not the signal");
  const has = (code) => !!code && code.toLowerCase().includes(sel);
  assert.equal(has(`0x6080${sel}00`), true);
  assert.equal(has("0x6080604052"), false);
  // and the create page also needs the pad's v3.2 switch
  const page = read("app/(site)/create/page.tsx");
  assert.match(page, /padCustody\.v && !!padFee && padFee\.key === chain && padFee\.v3lpOff/);
});

test("direct v2 launches: lpMode 3 + 90 days only on a V2Launcher that supports it; the v3 pad keeps 0", () => {
  assert.equal(real.EVM_V2_LP_MODE_PLATFORM, 3);
  assert.equal(real.v2LaunchLpMode(true), 3);
  assert.equal(real.v2LaunchLpMode(false), 0, "an older V2Launcher (Monad mainnet today) would refuse 3");
  assert.equal(real.v2LaunchLpMode(null), 0, "unread: the mode every live launcher accepts");
  assert.equal(real.lpAfterLock({ mode: "V2PAIR", v2Graduation: true, padPlatformCustody: null, arcV4: false, v2LauncherPlatform: true }), "platform");
  assert.equal(real.lpAfterLock({ mode: "V2PAIR", v2Graduation: true, padPlatformCustody: null, arcV4: false, v2LauncherPlatform: false }), "creator");
  assert.equal(real.lpAfterLock({ mode: "V3LP", v2Graduation: true, padPlatformCustody: true, arcV4: false, v2LauncherPlatform: true }), "creator");
  const src = read("app/(site)/create/page.tsx");
  const v2 = src.slice(src.indexOf("? await launchV2Client(chain, {"), src.indexOf("quoteAmount: v2Liq.trim()"));
  assert.match(v2, /lpMode: v2LaunchLpMode\(await v2LauncherLocksForPlatform\(cfg\)\),/);
  assert.match(v2, /lockDuration: EVM_LOCK_SECONDS,/);
  // every other launch call still sends LOCK (0) through `common`
  assert.match(src, /lpMode: EVM_LP_MODE as 0 \| 1, \/\/ always LOCK/);
  // token page: the V2Launcher's own disposition is the custody read for those launches
  const scan = read("lib/server/scanner.ts");
  assert.match(scan, /functionName: "lpDisposition"/);
  assert.match(scan, /Number\(d\[0\]\) === 3/);
});
