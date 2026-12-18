// Audit 2026-12-07 (code changed today): regressions for the swap/search findings. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("A2: after a send whose answer was lost, a failed retry never says 'Nothing was sent'", () => {
  const src = read("lib/client/virtualStarknet.ts");
  const i = src.indexOf("for (let attempt = 0; ; attempt++)");
  const body = src.slice(i, src.indexOf("sending = run.catch", i));
  assert.match(body, /if \(attempt\) throw new Error\("The network dropped the answer and this trade may already be on its way/);
  assert.ok(body.indexOf("refused(e)") > 0 && body.indexOf("if (attempt)") < body.indexOf("refused(e)"), "the retry check comes before refused()");
});

test("B1: Enter never opens a look-alike row the user didn't pick", () => {
  const src = read("components/TerminalSearch.tsx");
  assert.match(src, /if \(h && !picked\.current && h\.flags\.some\(\(f\) => \/look-\?alike\|not the official\/i\.test\(f\)\)\)/);
});

test("B2: stroked / hooked / syllabic homoglyphs read as the ticker they imitate", async () => {
  const L = await import("../lib/starknet/lookalike.ts");
  for (const [sym, real] of [["STARKPAĐ", "STARKPAD"], ["STARKPAƊ", "STARKPAD"], ["STARKᑭAD", "STARKPAD"], ["ՏTRK", "STRK"], ["SŦRK", "STRK"], ["LØRDS", "LORDS"]]) {
    assert.ok(L.lookalikeOf({ token: "0x123", symbol: sym, name: sym }), `${sym} should be flagged as ${real}`);
  }
});

test("B3: tape-flash memory stays bounded while the read is syncing", async () => {
  const F = await import("../lib/tapeFlash.ts");
  const st = F.newFlashState();
  F.pickFlashes(st, [], 0, true);
  let n = 0;
  for (let poll = 0; poll < 2000; poll++) {
    const rows = Array.from({ length: 60 }, (_, i) => { const id = n + 60 - i; return { key: `k${id}`, txHash: `0x${id.toString(16)}`, side: "buy", valueUsd: 10, time: 1 }; });
    n += 4;
    F.pickFlashes(st, rows, 1, false);
  }
  assert.ok(st.seen.size <= 4000, String(st.seen.size));
});

test("F1b: a listing with no stored fee rule asks the creator's own rate, not the lowest holder rate", () => {
  const src = read("lib/server/starknet/launches.ts");
  assert.match(src, /const bps = planned \? r!\.buyBps! : swapFeeBps\(\) \? \(await holderRate\(swapFeeBps\(\), creator\)\)\.bps : minBuyFeeBps\(\);/);
});

test("badges: every flag hides them through the shared helper, and every surface passes its flags", async () => {
  const V = await import("../lib/starknet/vetBadges.ts");
  const on = (x) => V.vetBadgesOn(true, V.vetFlagsOf(x));
  assert.equal(on({}), true);
  assert.equal(on({ lpLock: "not-effective" }), false);
  assert.equal(on({ checkFailed: true }), false);
  assert.equal(on({ lookalike: "STRK" }), false);
  assert.equal(on({ flags: ["look-alike"] }), false);
  assert.equal(on({ flags: ["not the official STRK"] }), false);
  assert.equal(on({ flags: ["low liquidity"] }), true);
  assert.equal("lookalike" in V.vetFlagsOf({}), false, "unflagged rows still get the look-alike rule run on them");
  // grid card + search row use the helper; every other surface passes the lock (and the token page its check)
  assert.match(read("components/starknet/MarketGrid.tsx"), /<VetBadges vetted=\{i\.vetted\} note=\{note\} r=\{r\} \{\.\.\.vetFlagsOf\(i\)\} \/>/);
  assert.match(read("components/TerminalSearch.tsx"), /<VetBadges vetted=\{!!h\.vetted\} r=\{r\} \{\.\.\.vetFlagsOf\(h\)\}/);
  assert.match(read("components/TerminalSearch.tsx"), /\.\.\.\(r\.lpLock \? \{ lpLock: r\.lpLock \} : \{\}\)/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /<VetBadges [^>]*lpLock=\{d\.starknetLaunch\?\.lpLock\} checkFailed=\{!snCheck\.data\}/);
  for (const f of ["components/starknet/DiscoverSections.tsx", "components/starknet/LaunchBoard.tsx", "components/starknet/TerminalBoard.tsx", "components/starknet/TokenSearch.tsx"]) {
    for (const tag of read(f).match(/<VetBadges [^>]*>/g) ?? []) assert.match(tag, /lpLock=|vetFlagsOf/, `${f}: ${tag}`);
  }
});
