// STARKPad launch from X, step 1 (docs/STARKPAD_LAUNCH_FROM_X_PLAN.md): the strict /launch grammar, hostile inputs, the
// "% of supply" -> STRK conversion against the curve maths, the compose / share links, and that with the flag OFF the
// curve form renders and sends nothing new. Offline: nothing leaves this process.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.NEXT_PUBLIC_STARKPAD_X_LAUNCH;

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const X = await import("../lib/starknet/xLaunch.ts");
const CP = await import("../lib/starknet/curvePad.ts");

const ok = (t, o) => { const r = X.parseLaunchCommand(t, o); assert.ok(r.ok, `${JSON.stringify(t)}: ${r.error}`); return r.value; };
const bad = (t, re, o) => { const r = X.parseLaunchCommand(t, o); assert.ok(!r.ok, `${JSON.stringify(t)} should be refused`); if (re) assert.match(r.error, re, JSON.stringify(t)); return r.error; };

// ── grammar: the plan's edge-case table (section 5.2) ─────────────────────────────────────────────────────────────────
test("grammar: the plan's table", () => {
  const v = ok("@STARKPad_STRK /launch Dog Coin $DOG 5%");
  assert.deepEqual([v.name, v.ticker, v.buy, v.style], ["Dog Coin", "DOG", { unit: "pct", bps: 500 }, "standard"]);
  const d = ok("/launch $DOG");
  assert.deepEqual([d.name, d.ticker, d.buy], ["DOG", "DOG", null], "name defaults to the ticker, no buy");
  bad("/launch DOG DOG", /needs a \$/);
  bad("/launch Dog $DOG 30%", /at most 25%/);
  bad("/launch Dog $DOG 5", /unit/);
  bad("/launch Dog $DOG 5% 10 STRK", /one first buy/);
  for (const t of ["/launch Dog $DOG 0%", "/launch Dog $DOG -5%", "/launch Dog $DOG 5,5%", "/launch Dog $DOG 5.123%", "/launch Dog $DOG .5%", "/launch Dog $DOG 5.%", "/launch Dog $DOG 1e1%", "/launch Dog $DOG 05%"]) bad(t);
  bad("/launch Buy $SOL $DOG", /one \$TICKER/);
  bad("/launch Dog ＄DOG", /plain letters/);
  for (const t of ["/launch $STARKPAD", "/launch $STRK", "/launch $ETH", "/launch $5TARKPAD", "/launch STARK PAD $MOON", "/launch $U5DC"]) bad(t, /reserved/);
  bad("@STARKPad_STRK /launch A $DOG @STARKPad_STRK /launch B $CAT", /one \/launch/);
  bad("gm @STARKPad_STRK /launch Dog $DOG", /Format/, undefined);
  bad("@someone @STARKPad_STRK /launch Dog $DOG", /Start with @STARKPad_STRK/);
  bad("/launch Dog $DOG", /Start with/, { requireMention: true });
  ok("@starkpad_strk /LAUNCH dog $dog", { requireMention: true });
});

test("grammar: buys, units and options", () => {
  assert.deepEqual(ok("/launch Dog $DOG 25%").buy, { unit: "pct", bps: 2500 });
  assert.deepEqual(ok("/launch Dog $DOG 0.01%").buy, { unit: "pct", bps: 1 });
  assert.deepEqual(ok("/launch Dog $DOG 12.5%").buy, { unit: "pct", bps: 1250 });
  for (const t of ["/launch Dog $DOG 10 STRK", "/launch Dog $DOG 10STRK", "/launch Dog $DOG 10 strk", "/launch Dog $DOG 10.000000 STRK"]) assert.deepEqual(ok(t).buy, { unit: "strk", raw: 10n * 10n ** 18n }, t);
  assert.deepEqual(ok("/launch Dog $DOG 0.000001 STRK").buy, { unit: "strk", raw: 10n ** 12n });
  for (const t of ["/launch Dog $DOG 0 STRK", "/launch Dog $DOG 1.0000001 STRK", "/launch Dog $DOG 10 ETH", "/launch Dog $DOG STRK", "/launch Dog $DOG 1,000 STRK", "/launch Dog $DOG 0x10 STRK"]) bad(t);
  bad("/launch Dog $DOG 100000000 STRK", /more than 25%/, undefined);
  const f = ok("/launch Dog $DOG fair snipe:strong maxbuy:0.5");
  assert.deepEqual([f.style, f.snipe, f.maxBuy, f.buy], ["fair", "hard", "half", null]);
  assert.deepEqual([ok("/launch Dog $DOG snipe:light").snipe, ok("/launch Dog $DOG snipe:off").snipe, ok("/launch Dog $DOG maxbuy:1").maxBuy, ok("/launch Dog $DOG maxbuy:off").maxBuy], ["soft", "off", "one", "off"]);
  bad("/launch Dog $DOG 5% fair", /fair launch has no first buy/);
  bad("/launch Dog $DOG tax:5%", /Pro-form/);
  bad("/launch Dog $DOG fair fair", /once/);
  for (const t of ["/launch Dog $DOG snipe:max", "/launch Dog $DOG maxbuy:2", "/launch Dog $DOG fair:yes", "/launch Dog $DOG moon", "/launch Dog $DOG @friend"]) bad(t);
});

// ── hostile inputs ────────────────────────────────────────────────────────────────────────────────────────────────────
test("hostile: HTML, links, invisible and look-alike characters, sizes, non-strings are refused", () => {
  for (const t of [
    "/launch <script>alert(1)</script> $DOG", "/launch <b>Dog</b> $DOG", "/launch Dog&amp; $DOG", "/launch \"Dog\" $DOG", "/launch Dog=1 $DOG",
    "/launch https://evil.example $DOG", "/launch evil.com $DOG", "/launch www.dog.xyz $DOG", "/launch Dog/Coin $DOG", "/launch javascript:alert(1) $DOG",
    "/launch Dog​ $DOG", "/launch Dog $D​OG", "/launch Dоg $DOG", "/launch Dog $DОG", "/launch Dog $DOG \u{1F680}", "/launch Dog Coin $DOG",
    "/launch Dog $DOG!", "/launch Dog $DOG,", "/launch Dog $", "/launch Dog $$DOG", "/launch Dog $TOOLONGTICKER1", "/launch Dog $DO-G",
    "/launch ... $DOG", "/launch " + "A".repeat(33) + " $DOG", "/launch " + "Ab ".repeat(12) + "$DOG",
    "/launch Dog $DOG " + " ".repeat(300), "x".repeat(281),
  ]) bad(t);
  for (const t of [null, undefined, 42, {}, ["/launch $DOG"], { toString: () => "/launch $DOG" }]) assert.equal(X.parseLaunchCommand(t).ok, false);
  // a 32-character name is fine, 33 is not; plain punctuation in a name is fine
  assert.equal(ok("/launch " + "A".repeat(32) + " $DOG").name.length, 32);
  assert.equal(ok("/launch Dr. Dog's Coin! $DOG").name, "Dr. Dog's Coin!");
  // whitespace between words collapses to one space (tabs and newlines in a post are just separators)
  assert.equal(ok("@STARKPad_STRK\n/launch   Dog\tCoin  $DOG   5%").name, "Dog Coin");
});

test("query prefill: strict, all or nothing; unknown keys ignored", () => {
  const p = (s) => X.prefillFromSearch(s);
  assert.deepEqual(p("?name=Dog+Coin&ticker=DOG"), { name: "Dog Coin", symbol: "DOG", devBuy: "" });
  assert.deepEqual(p("?ticker=%24dog"), { name: "DOG", symbol: "DOG", devBuy: "" });
  assert.deepEqual(p("?ticker=DOG&buy=10+STRK&utm_source=x&tab=launch"), { name: "DOG", symbol: "DOG", devBuy: "10" });
  assert.equal(p("?ticker=DOG&buy=5%25").devBuy, X.strkText(X.pctToStrkRaw(500)));
  for (const s of [
    "", "?", "?name=Dog", "?ticker=", "?ticker=DOG&ticker=CAT", "?ticker=DOG&name=A&name=B", "?ticker=DOG&buy=5", "?ticker=DOG&buy=30%25", "?ticker=DOG&buy=5%25&buy=1%25",
    "?ticker=DOG&name=%3Cimg+src%3Dx+onerror%3Dalert(1)%3E", "?ticker=DOG&name=https%3A%2F%2Fevil.example", "?ticker=DOG&name=evil.com", "?ticker=DOG&name=",
    "?ticker=DOG&name=+Dog", "?ticker=DOG&name=Dog++Coin", "?ticker=DOG&name=Dog%0ACoin", "?ticker=D%E2%80%8BOG", "?ticker=D+OG", "?ticker=%EF%BC%84DOG",
    "?ticker=STARKPAD", "?ticker=DOG&name=Stark+Pad", "?ticker=DOG&buy=1000000000+STRK", "?ticker=DOG&buy=fair", "?ticker=DOG&name=" + "a".repeat(600),
  ]) assert.equal(p(s), null, s);
  for (const s of [null, undefined, 5, {}]) assert.equal(p(s), null);
});

// ── percent -> STRK, exact against the curve maths ───────────────────────────────────────────────────────────────────
test("percent to STRK: the largest micro-STRK first buy at or under the share, on the form's exact curve maths", () => {
  const curves = [
    {},
    { vq: BigInt(CP.CURVE.virtualQuoteFloor) },
    { vq: BigInt(CP.CURVE.defaultVirtualQuote) * 4n },
    { protocolBps: 40, creatorBps: 30 },
    { supplyBps: 50 },
  ];
  for (const c of curves) {
    for (const bps of [1, 50, 100, 250, 500, 1000, 1234, 2499, 2500]) {
      const raw = X.pctToStrkRaw(bps, c);
      assert.ok(raw > 0n && raw % X.MICRO_STRK === 0n, `${bps}`);
      const target = (CP.TOTAL_SUPPLY * BigInt(bps)) / 10_000n;
      // the same call the curve form makes (CurveLaunch.tsx proj / maxDev): buyExactInBreakdown on initialCurve
      const fees = { protocolBps: c.protocolBps ?? CP.CURVE.protocolFeeBps, creatorBps: c.creatorBps ?? CP.CURVE.creatorFeeBps, premiumBps: 0 };
      const c0 = CP.initialCurve(c.vq ?? BigInt(CP.CURVE.defaultVirtualQuote), c.supplyBps ?? 0);
      const t = CP.buyExactInBreakdown(c0, raw, fees).tokens;
      const t1 = CP.buyExactInBreakdown(c0, raw + X.MICRO_STRK, fees).tokens;
      assert.ok(t <= target && t1 > target, `${bps} bps on ${JSON.stringify(c, (k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
      assert.equal(X.tokensFor(raw, c), t);
      assert.ok(X.strkBuyFits(raw, c), "inside the form's 25% cap");
      // the form's input string parses back to the same wei (CurveLaunch toRaw)
      const s = X.strkText(raw);
      const m = /^(\d*)(?:\.(\d{0,18}))?$/.exec(s);
      assert.equal(BigInt(m[1] || "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0"), raw);
    }
  }
  for (const b of [0, -1, 2501, 1.5, NaN]) assert.equal(X.pctToStrkRaw(b), 0n);
  // the STRK cap is the form's: tokens < curve, floor(tokens * 10,000 / supply) <= 2,500
  const max25 = X.pctToStrkRaw(2500);
  assert.ok(X.strkBuyFits(max25));
  let over = max25;
  while (X.strkBuyFits(over)) over += 10n ** 16n;
  const tOver = X.tokensFor(over);
  assert.ok((tOver * 10_000n) / CP.TOTAL_SUPPLY > 2500n);
  assert.equal(X.buyToStrk({ unit: "strk", raw: over }), null);
  assert.equal(CP.MAX_OPENING_PCT, 25);
});

test("buy text round-trips for every whole-bps share 0.01%..25% and for STRK amounts", () => {
  for (let bps = 1; bps <= 2500; bps++) {
    const b = X.parseBuy(X.buyText({ unit: "pct", bps }));
    assert.ok(b.ok && b.value.unit === "pct" && b.value.bps === bps, `${bps}`);
  }
  for (const raw of [10n ** 12n, 10n ** 18n, 123456789n * 10n ** 12n, 99n * 10n ** 18n]) {
    const b = X.parseBuy(X.buyText({ unit: "strk", raw }));
    assert.ok(b.ok && b.value.raw === raw);
  }
});

// ── compose + share links ────────────────────────────────────────────────────────────────────────────────────────────
test("compose intent and share link: built locally, only from fields that parse", () => {
  const cmd = X.buildCommand({ name: "Dog Coin", ticker: "dog", buy: { unit: "pct", bps: 500 } });
  assert.equal(cmd, "@STARKPad_STRK /launch Dog Coin $DOG 5%");
  assert.equal(X.buildCommand({ name: "DOG", ticker: "DOG" }), "@STARKPad_STRK /launch $DOG");
  assert.equal(X.buildCommand({ name: "", ticker: "$DOG", buy: { unit: "strk", raw: 25n * 10n ** 17n } }), "@STARKPad_STRK /launch $DOG 2.5 STRK");
  for (const p of [{ name: "<b>x</b>", ticker: "DOG" }, { name: "Dog", ticker: "STRK" }, { name: "Dog", ticker: "" }, { name: "evil.com", ticker: "DOG" }, { name: "Dog", ticker: "DOG", buy: { unit: "pct", bps: 3000 } }]) assert.equal(X.buildCommand(p), null, JSON.stringify(p));
  // the round trip: what we write is what we read
  assert.deepEqual(X.parseLaunchCommand(cmd, { requireMention: true }).value.buy, { unit: "pct", bps: 500 });
  assert.equal(X.xComposeUrl(cmd), "https://x.com/intent/tweet?text=%40STARKPad_STRK%20%2Flaunch%20Dog%20Coin%20%24DOG%205%25");
  const link = X.xShareLink("https://starkpad.fun/starknet?token=0xabc&ref=evil#board", { name: "Dog Coin", ticker: "DOG", buy: { unit: "pct", bps: 500 } });
  assert.equal(link, "https://starkpad.fun/starknet?name=Dog+Coin&ticker=DOG&buy=5%25#launch-curve");
  // the link reads back into the same prefill
  assert.deepEqual(X.prefillFromSearch(new URL(link).search), { name: "Dog Coin", symbol: "DOG", devBuy: X.strkText(X.pctToStrkRaw(500)) });
  for (const base of ["javascript:alert(1)", "data:text/html,x", "not a url", ""]) assert.equal(X.xShareLink(base, { name: "Dog", ticker: "DOG" }), null, base);
  assert.equal(X.xShareLink("https://starkpad.fun/starknet", { name: "<i>", ticker: "DOG" }), null);
});

// ── flag off: nothing new renders, reads the URL or is sent ──────────────────────────────────────────────────────────
test("flag off: X_LAUNCH_ON is false unless exactly \"1\"; the curve form's new code is all behind it; nothing auto-submits", () => {
  assert.equal(X.X_LAUNCH_ON, false);
  const src = read("lib/starknet/xLaunch.ts");
  assert.match(src, /export const X_LAUNCH_ON = process\.env\.NEXT_PUBLIC_STARKPAD_X_LAUNCH === "1";/);
  assert.equal((src.match(/process\.env/g) ?? []).length, 1, "the flag is the only env read");
  const cl = read("components/starknet/curve/CurveLaunch.tsx");
  // every use of the new pieces is gated
  const eff = cl.slice(cl.indexOf("useEffect(() => {\n    if (!X_LAUNCH_ON) return;"));
  assert.ok(eff.length < cl.length, "the prefill effect returns first when the flag is off");
  const body = eff.slice(0, eff.indexOf("}, []);"));
  assert.doesNotMatch(body, /launch\(|preview\(|confirmLaunch|executeStarknet|signCommunity|postJson|setReviewing|fetch\(/, "prefill only: no submit, no wallet, no request");
  assert.match(body, /setF\(\(x\) => \(\{ \.\.\.x, name: p\.name, symbol: p\.symbol, devBuy: p\.devBuy \}\)\);/);
  assert.match(cl, /\{X_LAUNCH_ON && xPrefilled && <p role="status" data-x-prefill [^>]*>\{X_NOTICE\}<\/p>\}/);
  assert.match(cl, /\{X_LAUNCH_ON && <XLaunchHelper /);
  assert.equal((cl.match(/<XLaunchHelper /g) ?? []).length, 1);
  assert.equal((cl.match(/X_NOTICE/g) ?? []).length, 2, "import + the one gated notice");
  assert.equal((cl.match(/prefillFromSearch/g) ?? []).length, 2, "import + the one gated call");
  // the request the form sends is untouched: preview() still builds it only from curveLaunchBody, nothing X-related
  const pv = cl.slice(cl.indexOf("async function preview()"), cl.indexOf("async function saveProfile("));
  assert.doesNotMatch(pv, /xLaunch|X_LAUNCH|xPrefilled|XLaunch/);
  const ln = cl.slice(cl.indexOf("async function launch()"), cl.indexOf("async function confirmLaunch()"));
  assert.doesNotMatch(ln, /xLaunch|X_LAUNCH|xPrefilled|XLaunch/);
  assert.equal(X.X_NOTICE, "Prefilled from a link. Check every field before you launch.");
  // the helper only builds links: no request, no wallet, no key
  const h = read("components/starknet/curve/XLaunchHelper.tsx");
  assert.doesNotMatch(h, /fetch\(|postJson|executeStarknet|signCommunity|process\.env|api\.x\.com|api\.twitter/);
  assert.doesNotMatch(src, /fetch\(|XMLHttpRequest|api\.x\.com|api\.twitter|localStorage/);
});

test("copy: brand STARKPad only, no emojis, no en/em dashes in the new files", () => {
  for (const p of ["lib/starknet/xLaunch.ts", "components/starknet/curve/XLaunchHelper.tsx"]) {
    const s = read(p);
    assert.doesNotMatch(s, /\p{Emoji_Presentation}|[–—]/u, p);
    assert.doesNotMatch(s.replace(/\/\/.*$/gm, ""), /UniPad|Launchy|Pad/, p);
  }
});

// ── the Pro (direct pool) form: the one the Launch tab mounts ────────────────────────────────────────────────────────
test("direct form prefill: STRK as written (its own cap judges it), a percent left empty with the reason, else nothing", () => {
  const d = (s) => X.directPrefillFromSearch(s);
  assert.deepEqual(d("?name=Dog+Coin&ticker=DOG"), { name: "Dog Coin", symbol: "DOG", devBuy: "", note: "" });
  assert.deepEqual(d("?ticker=DOG&buy=12.5+STRK"), { name: "DOG", symbol: "DOG", devBuy: "12.5", note: "" });
  // no curve cap on this form: its own check (live price, MAX_DEV_BUY_PCT) decides after the page opens
  assert.deepEqual(d("?ticker=DOG&buy=1000000+STRK"), { name: "DOG", symbol: "DOG", devBuy: "1000000", note: "" });
  assert.equal(X.prefillFromSearch("?ticker=DOG&buy=1000000+STRK"), null, "the curve form still refuses it");
  const pct = d("?ticker=DOG&buy=5%25");
  assert.deepEqual([pct.devBuy, pct.note], ["", "The first buy (5% of supply) was left empty: on this form its size depends on the live price. Type it yourself."]);
  for (const s of ["", "?name=Dog", "?ticker=STRK", "?ticker=DOG&buy=30%25", "?ticker=DOG&buy=5", "?ticker=DOG&name=%3Cb%3E", "?ticker=DOG&buy=1.0000001+STRK", "?ticker=DOG&ticker=CAT", null]) assert.equal(d(s), null, String(s));
  // links for the direct form open the Launch tab (#launch)
  assert.equal(X.xShareLink("https://starkpad.fun/starknet", { name: "Dog", ticker: "DOG", buy: { unit: "pct", bps: 500 } }, undefined, "direct"), "https://starkpad.fun/starknet?name=Dog&ticker=DOG&buy=5%25#launch");
  assert.equal(X.buildCommand({ name: "Dog", ticker: "DOG", buy: { unit: "strk", raw: 10n ** 24n } }, undefined, "direct"), "@STARKPad_STRK /launch Dog $DOG 1000000 STRK");
});

test("direct form wiring: flag-gated, the pinned initial state untouched, prefill only, helper on the Launch tab", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.ok(lf.includes('devBuy: "", tier: "1" as "1" | "0.3", protection: "standard" as ProtectionKey'), "the snapshot-pinned initial state");
  const eff = lf.slice(lf.indexOf("useEffect(() => {\n    if (!X_LAUNCH_ON) return;"));
  assert.ok(eff.length < lf.length, "the prefill effect returns first when the flag is off");
  const body = eff.slice(0, eff.indexOf("}, []);"));
  assert.doesNotMatch(body, /launch\(|confirmLaunch|executeStarknet|signCommunity|postJson|setReviewing|fetch\(/);
  assert.match(body, /directPrefillFromSearch\(window\.location\.search\)/);
  assert.match(lf, /\{X_LAUNCH_ON && xNote !== null && <p role="status" data-x-prefill [^>]*>\{X_NOTICE\}\{xNote \? ` \$\{xNote\}` : ""\}<\/p>\}/);
  assert.match(lf, /\{X_LAUNCH_ON && <XLaunchHelper name=\{f\.name\} symbol=\{f\.symbol\} mode="direct" \/>\}/);
  for (const [a, b] of [["async function launch()", "async function confirmLaunch()"]]) assert.doesNotMatch(lf.slice(lf.indexOf(a), lf.indexOf(b)), /xLaunch|X_LAUNCH|xNote|XLaunch/);
  // the page keeps mounting only the direct form (owner 2026-12-07)
  assert.match(read("app/(site)/starknet/page.tsx"), /\{tab === "launch" && <LaunchForm /);
});

test("fees v2 diff A: default tier from the schedule, 0.3 with NEXT_PUBLIC_STARKPAD_FEES_V2=1 and \"1\" off; applied on mount only when on", async () => {
  const { execFileSync } = await import("node:child_process");
  const tierWith = (v) => {
    const env = { ...process.env };
    if (v === undefined) delete env.NEXT_PUBLIC_STARKPAD_FEES_V2; else env.NEXT_PUBLIC_STARKPAD_FEES_V2 = v;
    const code = `import { register } from "node:module"; register(${JSON.stringify(new URL("./ts-esm-hook.mjs", import.meta.url).href)}); const S = await import(${JSON.stringify(new URL("../lib/starknet/feeSchedule.ts", import.meta.url).href)}); const C = await import(${JSON.stringify(new URL("../lib/starknet/constants.ts", import.meta.url).href)}); process.stdout.write(JSON.stringify([S.STARKPAD_FEES.defaultTier, C.DEFAULT_LAUNCH_TIER]));`;
    return JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", code], { env, encoding: "utf8" }));
  };
  assert.deepEqual(tierWith(undefined), ["1", "1"]);
  assert.deepEqual(tierWith("true"), ["1", "1"], "only exactly 1 turns it on");
  assert.deepEqual(tierWith("1"), ["0.3", "0.3"]);
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /useEffect\(\(\) => \{\n    if \(!STARKPAD_FEES_V2_ON\) return;\n    setF\(\(x\) => \(\{ \.\.\.x, tier: STARKPAD_FEES\.defaultTier \}\)\);\n  \}, \[\]\);/);
  assert.match(lf, /import \{ STARKPAD_FEES, STARKPAD_FEES_V2_ON \} from "@\/lib\/starknet\/feeSchedule";/);
  // the server planner's default follows the same schedule (diff B); "1" and "0.3" pass through as asked
  assert.match(read("lib/server/starknet/launch.ts"), /const tier: LaunchTier = r\.tier === "0\.3" \|\| r\.tier === "1" \? r\.tier : DEFAULT_LAUNCH_TIER;/);
});
