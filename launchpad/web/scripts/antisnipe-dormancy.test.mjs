#!/usr/bin/env node
// THE ANTI-SNIPE CODE IS DORMANT FOR EVERY TOKEN THAT EXISTS TODAY. Pinned on real data: every token of every pad
// (current and legacy) on Arc, Robinhood Chain and BNB Chain, recorded from the live chains by
// scripts/antisnipe-dormancy-collect.mjs, plus the two shapes measured on a BNB Chain fork (an old-pad curve token
// with a 30% launch tax; a new-pad one). For all of today's tokens the one switch every new code path hangs on is
// false, and with it false the summary, the buy box and the launch form run the expressions they ran before.
// Offline: reads the fixture and the sources.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { isQuoteSideLaunch } = await import("../lib/padAntiSnipeMath.ts");
const fx = JSON.parse(readFileSync(new URL("./fixtures/antisnipe-dormancy.json", import.meta.url), "utf8"));
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("no token on any Arc, Robinhood or BNB Chain pad today is treated as a quote-side launch", () => {
  let seen = 0;
  for (const [key, c] of Object.entries(fx.chains)) {
    assert.ok(c.tokens.length > 0, `${key}: the fixture has tokens`);
    for (const t of c.tokens) {
      seen++;
      assert.equal(isQuoteSideLaunch(t, t.snipe), false, `${key} ${t.token}`);
    }
  }
  assert.ok(seen >= 10, `${seen} live tokens checked`);
});

test("the live pads have no quote-side caps, and their own caps are the 30% / 7 days the form keeps", () => {
  for (const key of ["arc-mainnet", "robinhood", "bsc-mainnet"]) {
    const c = fx.chains[key];
    assert.equal(c.quoteSideCaps, null, `${key}: MAX_CURVE_LAUNCH_TAX reverts on the live pad`);
    assert.equal(c.maxLaunchTaxBps, 3000);
    assert.equal(c.maxLaunchTaxDuration, 7 * 86400);
  }
  const form = src("app/(site)/create/page.tsx");
  // no caps read -> quoteSnipe false -> the limits the form always had (3000 bps, 10080 minutes = 7 days)
  assert.match(form, /const quoteSnipe = !!padCaps && mode === "CURVE";/);
  assert.match(form, /const snipeMax = quoteSnipe \? padCaps!\.taxBps : 3000;/);
  assert.match(form, /const snipeMaxMin = quoteSnipe \? Math\.max\(1, Math\.floor\(padCaps!\.windowSec \/ 60\)\) : 10080;/);
  assert.match(form, /step=\{quoteSnipe \? 10 : 100\}/);
  // the whitelist box, the staging transaction and the bundle rule exist only behind quoteSnipe
  assert.match(form, /const exemptOn = quoteSnipe && antiSnipeOn && exempt\.wallets\.length > 0;/);
  assert.match(form, /\{quoteSnipe && antiSnipeOn && \(\s*<div className="mt-3 border-t border-white\/\[0\.06\] pt-2" data-form="anti-snipe-quote">/);
  // presale + anti-snipe is refused only on the quote-side pad
  assert.match(form, /if \(quoteSnipe && antiSnipeOn && gated\) \{/);
  assert.match(form, /A presale cannot be combined with the anti-snipe tax/);
  // a pad without the getter answers null, a dropped read is not cached and leaves the old control
  const client = src("lib/client/padAntiSnipe.ts");
  assert.match(client, /if \(!isRevert\(e\)\) throw e;\s*caps = null;/);
});

test("the switch itself: old-pad curve with a launch tax is NOT quote-side; only the new pad's shape is", () => {
  const curve = { mode: 1, graduated: false, baseTaxBps: 100, launchTaxBps: 3000, launchTaxDuration: 600 };
  // measured on the BNB Chain fork 2026-11-12: token.antiSnipe() on the old pad, then on the new pad
  assert.equal(isQuoteSideLaunch(curve, [3000, 100, 3000, 600, 2e25]), false);
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 9990 }, [100, 100, 0, 0, 0]), true);
  // and every way of not being one
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 9990 }, null), false); // antiSnipe() not read: never guessed
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 9990, mode: 0 }, [100, 100, 0, 0, 0]), false); // V3LP
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 9990, mode: 2 }, [100, 100, 0, 0, 0]), false); // direct v2
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 9990, graduated: true }, [100, 100, 0, 0, 0]), false);
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 100 }, [100, 100, 0, 0, 0]), false); // no launch tax recorded
  assert.equal(isQuoteSideLaunch({ ...curve, launchTaxBps: 9990, launchTaxDuration: 0 }, [100, 100, 0, 0, 0]), false);
});

test("with the switch false the server summary runs its previous expressions, unchanged", () => {
  const read = src("lib/server/read.ts");
  // qsStart is undefined unless the switch is true ...
  assert.match(read, /const qsStart = quoteSideSnipe\(st, snipe\) \? \(p\.quoteSnipe\?\.startedAt \?\? knownStart\(c, token\) \?\? null\) : undefined;/);
  assert.match(read, /return isQuoteSideLaunch\(st, snipe\);/);
  // ... and then the three fields fall through to exactly what they were before this feature
  assert.match(read, /: qsStart === null \? 0 : snipe \? Number\(snipe\[0\]\) : p\.snipeUnread \? 0 : Number\(st\.baseTaxBps\),/);
  assert.match(read, /launchTaxLeftSec: typeof qsStart === "number" \? Math\.max\(0, qsStart \+ qsDur - qsNow\) : snipe \? Number\(snipe\[3\]\) : 0,/);
  assert.match(read, /launchTaxVolumeLeft: snipe \? Number\(snipe\[4\]\) \/ baseDiv : 0,/);
  // no extra field and no extra read for such a token
  assert.match(read, /\} : qsStart === null \? \{ antiSnipePending: true as const \} : \{\}\),/);
  assert.match(read, /const quoteSnipe = quoteSideSnipe\(st, snipe\.snipe\)\s*\? await/);
  assert.match(read, /if \(!t\.antiSnipePending && !\(q && \(!q\.pad \|\| q\.exemptCount === null\)\)\) return t;/);
});

test("the buy box is untouched without the seed field, and a sell never gets an anti-snipe line", () => {
  const panel = src("components/TradePanel.tsx");
  // only a buy, only with the seed field; otherwise the hook returns null and every figure passes through as it was
  assert.match(panel, /const snipeNow = useSnipeNow\(side === "buy" \? antiSnipe : undefined, cfg\.chainId, token, address\);/);
  assert.match(panel, /const snipeEstBps = snipeNow && snipeNow\.premiumBps > 0 \? snipeNow\.premiumBps : 0;/);
  assert.match(panel, /const snipeNet = \(x: bigint\) => \(snipeEstBps && quote\?\.source === "est" \? \(x \* BigInt\(10000 - snipeEstBps\)\) \/ 10000n : x\);/);
  assert.match(panel, /\.\.\.\(snipeEstBps \? \[\{ label: `Anti-snipe tax \(in \$\{payAsset\}\)`, bps: snipeEstBps \}\] : \[\]\),/);
  assert.match(panel, /\{snipeNow && \(\s*<AntiSnipeBuyNotice/);
  const hook = src("lib/client/padAntiSnipe.ts");
  // no seed field, or the window is over: null (the fee row and the notice are gone)
  assert.match(hook, /const open = !!a && now < a\.endsAt;/);
  assert.match(hook, /if \(!a \|\| !open\) return null;/);
  const page = src("app/(site)/token/[address]/TokenPageClient.tsx");
  assert.match(page, /\{token\.antiSnipeQuote && <AntiSnipePanel /);
});
