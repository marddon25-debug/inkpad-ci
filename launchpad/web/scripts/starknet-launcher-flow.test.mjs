// STARKPad launcher pass (2026-12-11, docs/STARKPAD_LAUNCHER_PLAN.md): the shared launch styles, the curve's custom
// anti-snipe premium / max buy, the review step and its warnings (lib/starknet/launcherFlow.ts), and the proof that the
// live launches send exactly what they sent before:
//   - scripts/fixtures/starknet-launcher-snapshot.json was generated from the tree BEFORE this pass (the curve form's
//     request bodies, the curve `create` call, the StarkPadToken / V7 constructor calldata, the direct form's default
//     state and request lines). Never regenerate it to make a test pass.
// Offline: nothing leaves this process.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.NEXT_PUBLIC_STARKPAD_BUYBACK;
delete process.env.STARKPAD_CURVE_V4_TEST_JSON;

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SNAP = JSON.parse(read("scripts/fixtures/starknet-launcher-snapshot.json"));
const F = await import("../lib/starknet/launcherFlow.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const V2 = await import("../lib/starknet/v2.ts");
const V7 = await import("../lib/starknet/v7.ts");
const ST = await import("../lib/starknet/snipeTax.ts");
const PF = await import("../lib/starknet/curveV4.ts");
const LP = await import("../lib/starknet/launchPresets.ts");
const FS = await import("../lib/starknet/feeSplit.ts");

const CREATOR = "0x0" + "c0".repeat(30) + "1";

// ── byte-for-byte: what the live launches send ───────────────────────────────────────────────────────────────────────
test("curve request body: the default launch (Light premium, 1% max buy) is the pre-pass body, field order included", () => {
  const b = F.curveLaunchBody({ creator: CREATOR, name: "Snap", symbol: "SNAP", virtualQuote: BigInt(CP.CURVE.defaultVirtualQuote), devBuy: "", bundle: [],
    premium: { bps: F.CURVE_SNIPE.soft.bps, secs: F.CURVE_SNIPE.soft.secs }, maxBuy: { bps: F.CURVE_MAXBUY.one.bps, secs: F.CURVE_MAXBUY.one.secs }, allowlist: [], allowMinutes: "10", platformFeePct: null });
  assert.equal(JSON.stringify(b), JSON.stringify(SNAP.curveBodies.default));
});

test("curve request body: presets that already existed (Strong, 0.5%, Off, bundle, allowlist) are the pre-pass bodies", () => {
  const hh = F.curveLaunchBody({ creator: CREATOR, name: "Snap", symbol: "SNAP", virtualQuote: BigInt(CP.CURVE.defaultVirtualQuote), devBuy: "25.5", bundle: [],
    premium: F.CURVE_SNIPE.hard, maxBuy: F.CURVE_MAXBUY.half, allowlist: [], allowMinutes: "10" });
  assert.equal(JSON.stringify(hh), JSON.stringify(SNAP.curveBodies.devBuyHardHalf));
  const ob = F.curveLaunchBody({ creator: CREATOR, name: "Snap", symbol: "SNAP", virtualQuote: BigInt(CP.CURVE.virtualQuoteFloor), devBuy: "1",
    bundle: [{ to: " 0x0" + "b1".repeat(31) + "3 ", strk: "2" }, { to: "", strk: "1" }], premium: F.CURVE_SNIPE.off, maxBuy: F.CURVE_MAXBUY.off,
    allowlist: ["0x0" + "a1".repeat(30) + "2"], allowMinutes: "15" });
  assert.equal(JSON.stringify(ob), JSON.stringify(SNAP.curveBodies.offBundleAllow));
  // and the extra keys appear only when asked (v2 pad: platformFeePct; v4 with a list: premiumFree)
  assert.ok(!("platformFeePct" in ob) && !("premiumFree" in ob));
});

test("calldata: curve `create`, StarkPadToken (v6 standard / strict), StarkPadTokenV7 (snipe off) are unchanged", () => {
  const ci = { name: "Snap", symbol: "SNAP", metadataUri: "", quote: CP.CURVE.quote, salt: "0x1234", virtualQuote: BigInt(CP.CURVE.defaultVirtualQuote), launchFeeBps: 1000, launchFeeWindow: 120, maxBuyBps: 100, maxBuyWindow: 300, allowlistWindow: 0, terms: { protocolFeeBps: 100, creatorFeeBps: 30, lpCreatorShareBps: 8000 }, allowlist: [] };
  assert.deepEqual(CP.createCall(CP.CURVE.pad, ci), SNAP.curveCreateDefault);
  assert.deepEqual(CP.createCall(CP.CURVE.pad, ci, []), SNAP.curveCreateEmptyExempt);
  const pr = V2.PROTECTION.standard;
  const o = { protectSecs: pr.secs, maxWalletBps: pr.maxWalletBps, maxTxBps: pr.maxTxBps, holdersBps: 5000, exempt: [V2.V2.platformRecipient], noRewards: [V2.V2.vault], taxBps: 0, burnBps: 0, locker: V2.V6?.locker ?? V2.V2.locker, platformFeeBps: 100 };
  assert.deepEqual(V2.tokenCtorV2("Snap", "SNAP", 10n ** 27n, CREATOR, CP.CURVE.quote, o), SNAP.tokenCtorV6Standard);
  assert.deepEqual(V2.tokenCtorV2("Snap", "SNAP", 10n ** 27n, CREATOR, CP.CURVE.quote, { ...o, protectSecs: 900, maxWalletBps: 100, maxTxBps: 50 }), SNAP.tokenCtorV6Strict);
  assert.deepEqual(V2.tokenCtorV7("Snap", "SNAP", 10n ** 27n, CREATOR, CP.CURVE.quote, { ...o, locker: "0x0" + "77".repeat(30) + "7" }), SNAP.tokenCtorV7SnipeOff);
  assert.deepEqual(ST.snipeCalldata(0, 0, []), SNAP.snipeOff);
  assert.deepEqual(JSON.parse(JSON.stringify(V2.PROTECTION)), SNAP.protection, "the protection presets the listing accepts");
  assert.deepEqual([...V2.HOLDER_SHARES], SNAP.holderShares);
});

test("direct form: its default state, allocations and plan request lines are the pre-pass lines, verbatim", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  for (const [k, line] of Object.entries(SNAP.directSource)) for (const l of line.split("\n")) assert.ok(lf.includes(l), `${k}: ${l.slice(0, 80)}`);
  const cl = read("components/starknet/curve/CurveLaunch.tsx");
  for (const [k, line] of Object.entries(SNAP.curveSource)) assert.ok(cl.includes(line), k);
  // the curve presets keep their numbers (only the names changed)
  assert.deepEqual([F.CURVE_SNIPE.off, F.CURVE_SNIPE.soft, F.CURVE_SNIPE.hard].map((x) => [x.bps, x.secs]), [[0, 0], [1000, 120], [2500, 300]]);
  assert.deepEqual([F.CURVE_MAXBUY.off, F.CURVE_MAXBUY.one, F.CURVE_MAXBUY.half].map((x) => [x.bps, x.secs]), [[0, 0], [100, 300], [50, 900]]);
});

// ── styles ────────────────────────────────────────────────────────────────────────────────────────────────────────
test("styles: Standard is each form's defaults (so it sends the default request); only supported styles are offered", () => {
  const def = LP.presetParams(LP.DEFAULT_PRESET, false, V2.HOLDER_SHARES);
  const s = F.DIRECT_STYLE.standard;
  assert.deepEqual([s.kind, s.taxPct, s.burnPct, s.protection, s.noOpeningBuy], [def.kind, def.taxPct, def.burnPct, "standard", false]);
  assert.match(SNAP.directSource.formDefaults, /protection: "standard" as ProtectionKey/);
  assert.deepEqual([F.CURVE_STYLE.standard.snipe, F.CURVE_STYLE.standard.maxBuy], ["soft", "one"]);
  assert.match(SNAP.curveSource.formDefaults, /snipe: "soft" as keyof typeof SNIPE, maxBuy: "one" as keyof typeof MAXBUY/);
  assert.deepEqual([...F.CURVE_STYLES], ["standard", "fair"], "the curve pad has no creator tax");
  assert.deepEqual([...F.directStyles(false)], [], "no StarkPadToken launch: no style row");
  assert.deepEqual([...F.directStyles(true)], ["standard", "tax", "fair"]);
  // the tax style stays inside the utility cap; fair is the strict preset
  assert.ok(F.DIRECT_STYLE.tax.taxPct * 100 <= 600 && F.DIRECT_STYLE.tax.kind === "utility");
  assert.equal(F.DIRECT_STYLE.fair.protection, "strict");
  // round trips, and anything else reads Custom
  for (const k of ["standard", "tax", "fair"]) { const d = F.DIRECT_STYLE[k]; assert.equal(F.directStyleOf({ taxPct: d.taxPct, protection: d.protection, opening: false }), k); }
  assert.equal(F.directStyleOf({ taxPct: 0, protection: "off", opening: false }), "custom");
  assert.equal(F.directStyleOf({ taxPct: 0, protection: "strict", opening: true }), "custom");
  assert.equal(F.curveStyleOf({ snipe: "soft", maxBuy: "one", opening: true }), "standard");
  assert.equal(F.curveStyleOf({ snipe: "hard", maxBuy: "half", opening: false }), "fair");
  assert.equal(F.curveStyleOf({ snipe: "hard", maxBuy: "half", opening: true }), "custom");
  assert.equal(F.curveStyleOf({ snipe: "soft", maxBuy: "one", opening: false, custom: true }), "custom");
});

// ── validation mirrors the contracts ───────────────────────────────────────────────────────────────────────────────
test("custom curve premium: the pad's bounds (v1: <= 30%, <= 60 min; v4: <= 5 min), whole bps, never through a float", () => {
  assert.deepEqual(F.checkCurvePremium("30", "60").value, { bps: 3000, secs: 3600 });
  assert.deepEqual(F.checkCurvePremium("0.01", "1").value, { bps: 1, secs: 60 });
  assert.deepEqual(F.checkCurvePremium("12.5", "2").value, { bps: 1250, secs: 120 });
  for (const [p, m] of [["30.01", "1"], ["0", "1"], ["", "1"], ["1.234", "1"], ["10", "0"], ["10", "61"], ["10", "1.5"], ["abc", "2"], ["-1", "2"]]) assert.ok(F.checkCurvePremium(p, m).error, `${p} / ${m}`);
  const v4 = { maxBps: 3000, maxSecs: 300 };
  assert.deepEqual(F.checkCurvePremium("25", "5", v4).value, { bps: 2500, secs: 300 });
  assert.ok(F.checkCurvePremium("25", "6", v4).error);
  // every accepted value is one the server (and the pad) accept: 1..3000 bps, 60..3600 s, both set
  for (let i = 0; i < 400; i++) {
    const p = (Math.random() * 40).toFixed(Math.floor(Math.random() * 3)), m = String(Math.floor(Math.random() * 70));
    const r = F.checkCurvePremium(p, m);
    if (r.value) assert.ok(r.value.bps >= 1 && r.value.bps <= CP.MAX_LAUNCH_FEE_BPS && r.value.secs >= 60 && r.value.secs <= CP.MAX_WINDOW_SECS, `${p}/${m}`);
  }
});

test("custom curve max buy: 0.1%-100% (MIN_MAX_BUY_BPS 10), 1-60 min (MAX_MAX_BUY_WINDOW 3600 s)", () => {
  assert.deepEqual(F.checkCurveMaxBuy("0.1", "1").value, { bps: 10, secs: 60 });
  assert.deepEqual(F.checkCurveMaxBuy("100", "60").value, { bps: 10000, secs: 3600 });
  for (const [p, m] of [["0.09", "5"], ["100.01", "5"], ["1", "0"], ["1", "61"], ["", ""]]) assert.ok(F.checkCurveMaxBuy(p, m).error, `${p} / ${m}`);
  assert.equal(CP.MIN_MAX_BUY_BPS, 10);
});

test("token limits (max wallet / max transaction / duration): token.cairo's bounds plus the proposed listing floor", () => {
  const src = read("cairo/starkpad/src/token.cairo");
  assert.match(src, /const MAX_PROTECT_SECS: u64 = 3600;/);
  assert.match(src, /assert\(max_wallet_bps >= 1 && max_wallet_bps <= 10000, Errors::BAD_PROTECTION\);/);
  assert.match(src, /assert\(max_tx_bps >= 1 && max_tx_bps <= max_wallet_bps, Errors::BAD_PROTECTION\);/);
  assert.deepEqual(F.checkTokenLimits("2", "1", "5").value, { secs: 300, maxWalletBps: 200, maxTxBps: 100 });
  for (const [w, t, m] of [["2", "3", "5"], ["0.49", "0.25", "5"], ["1", "0.2", "5"], ["1", "1", "61"], ["1", "1", "0"], ["100.01", "1", "5"]]) assert.ok(F.checkTokenLimits(w, t, m).error, `${w}/${t}/${m}`);
  // the live presets are inside the bounds and read in plain words
  for (const k of ["standard", "strict"]) { const p = V2.PROTECTION[k]; assert.ok(p.secs <= 3600 && p.maxTxBps <= p.maxWalletBps && p.maxTxBps >= 1); }
  assert.equal(F.limitsLine({ secs: 300, maxWalletBps: 200, maxTxBps: 100 }), "Max wallet 2%, max transaction 1%, for 5 min");
  assert.equal(F.limitsLine({ secs: 0, maxWalletBps: 0, maxTxBps: 0 }), "Off");
  assert.equal(F.limitsLine(null), "-");
});

test("whitelists: pasted lists are validated, deduplicated (v7) or refused on duplicates (curve v4), counted against 50", () => {
  const a = (i) => "0x" + (0x1000 + i).toString(16);
  const text = [a(1), a(1).toUpperCase().replace("0X", "0x"), a(2), "nope", "0x0"].join("\n");
  const w = ST.parseSnipeWhitelist(text, CREATOR);
  assert.equal(w.list.length, 2); assert.equal(w.dupes, 1); assert.deepEqual(w.invalid, ["nope"]); assert.equal(w.zero, true);
  const big = Array.from({ length: 51 }, (_, i) => a(i)).join(",");
  assert.equal(ST.parseSnipeWhitelist(big).over, true);
  assert.equal(ST.parseSnipeWhitelist(Array.from({ length: 50 }, (_, i) => a(i)).join(" ")).over, false);
  assert.ok(PF.premiumFreeFormOut(`${a(1)}\n${a(1)}`, CREATOR, true).error, "the v4 pad refuses duplicates");
  assert.ok(PF.premiumFreeFormOut(CREATOR, CREATOR, true).error, "the creator can't be listed");
  assert.equal(ST.MAX_SNIPE_WHITELIST, 50); assert.equal(PF.PREMIUM_FREE_MAX, 50); assert.equal(CP.MAX_ALLOWLIST, 200);
});

test("split maths: any slider move sums to exactly 100%; collected amounts split with no wei lost", () => {
  let s = LP.splitFromPreset("balanced");
  const keys = ["holdersBps", "buybackBps", "marketingBps", "creatorBps"];
  for (let i = 0; i < 500; i++) {
    s = LP.setSplitBucket(s, keys[i % 4], Math.floor(Math.random() * 12000) - 1000);
    assert.equal(keys.reduce((t, k) => t + s[k], 0), 10000);
    const amt = BigInt(Math.floor(Math.random() * 1e12)) * 10n ** 6n + 7n;
    const x = FS.splitAmount(amt, s);
    assert.equal(x.holders + x.marketing + x.creator + x.buyback, amt);
  }
  assert.ok(FS.validateSplit({ holdersBps: 2000, buybackBps: 1000, marketingBps: 3500, creatorBps: 3500, marketingWallet: CREATOR }).ok === true, "creator + marketing = 70% is allowed");
  assert.ok(FS.validateSplit({ holdersBps: 2000, buybackBps: 900, marketingBps: 3600, creatorBps: 3500, marketingWallet: CREATOR }).ok === false, "creator + marketing over 70% is refused");
});

// ── review + warnings ────────────────────────────────────────────────────────────────────────────────────────────────
test("warnings: hostile-looking settings are named in plain words; the defaults raise none", () => {
  assert.deepEqual(F.launchWarnings({ taxBps: 0, limits: { secs: 300, maxWalletBps: 200, maxTxBps: 100 }, openingPct: 2, outsidePoolPct: 0 }), []);
  assert.deepEqual(F.launchWarnings({ premium: { bps: 1000, secs: 120 }, maxBuyBps: 100, openingPct: 0 }), []);
  const w = F.launchWarnings({ taxBps: 600, snipeTax: { bps: 9000, secs: 300 }, premium: { bps: 3000, secs: 3600 }, maxBuyBps: 10, limits: { secs: 600, maxWalletBps: 50, maxTxBps: 25 }, openingPct: 24, outsidePoolPct: 30, creatorSideBps: 7000, allowlistCount: 3, allowlistSecs: 3600, platformBps: 600, platformMinBps: 100 });
  assert.equal(w.length, 10);
  for (const x of w) assert.doesNotMatch(x, /[–—]|\p{Emoji_Presentation}|UniPad|Launchy|undefined|NaN/u);
});

test("review: every fee and who gets it, bot protection with its window, costs; v7/v4-only rows only when on", () => {
  const base = { name: "Snap", symbol: "snap", quote: "STRK", opensAt: "$5,000", supply: "1,000,000,000", poolPct: 100, tier: "1", firstBuy: "", youGet: "No first buy", toLaunch: "Network fee only, about 0.020 STRK", supplyShare: "", tradeLine: "2% trading fee: 1% STARKPad, 0.5% you, 0.5% holders", v2: true, protection: { secs: 300, maxWalletBps: 200, maxTxBps: 100 }, kind: "meme", taxPct: 0, burnPct: 0, holders: "50% of the 1% base fee, paid in STRK", split: "", feeWallet: "", platformFee: "1% of every trade, on chain", snipe: null, wallets: 0, walletsPct: 0, takeover: false, appFee: "", warn: {} };
  const r = F.directReview(base);
  const rows = Object.fromEntries(r.sections.flatMap((s) => s.rows));
  assert.equal(rows.Token, "Snap ($SNAP)");
  assert.equal(rows["Launch limits"], "Max wallet 2%, max transaction 1%, for 5 min");
  assert.equal(rows["Your first buy"], "None");
  assert.ok(!("Anti-snipe tax" in rows) && !("Fee split" in rows), "v7 rows absent while v7 is off");
  assert.equal(r.timeline, null);
  const r7 = F.directReview({ ...base, split: "Of every trade fee: 30% to holders", snipe: { bps: 2500, secs: 120, whitelist: 3 } });
  const rows7 = Object.fromEntries(r7.sections.flatMap((s) => s.rows));
  assert.equal(rows7["Tax-free wallets"], "3 of 50");
  assert.deepEqual(r7.timeline, { bps: 2500, secs: 120 });
  const c = F.curveReview({ name: "Snap", symbol: "SNAP", opensAt: "$4,300", graduatesAt: "$59K", firstBuy: "", bundleWallets: 0, bundleStrk: "0", openingPct: 0, toLaunch: "-", tradeLine: "1.3% trading fee", afterGrad: "-", supplyShare: "", premium: { bps: 1000, secs: 120 }, maxBuy: { bps: 100, secs: 300 }, allowlist: 0, allowlistSecs: 0, premiumFree: null, appFee: "", warn: {} });
  const crow = Object.fromEntries(c.sections.flatMap((s) => s.rows));
  assert.equal(crow["Anti-snipe premium"], "Up to 10% extra on buys at the open, falling to 0 over 2 min");
  assert.equal(crow["Max buy per wallet"], "1% of the supply for 5 min");
  assert.ok(!("Premium-free wallets" in crow), "v4-only row absent off v4");
  assert.match(c.warnings.at(-1), /STARKPad can move this token's creator fees/);
  // the timeline follows the contracts' formula: full rate at the open, 0 at the end, never rising
  const pts = F.timelinePoints({ bps: 2500, secs: 300 });
  assert.equal(pts[0].bps, 2500); assert.equal(pts.at(-1).bps, 0);
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i].bps <= pts[i - 1].bps);
  for (const p of pts) assert.equal(p.bps, CP.premiumBps(2500, 300, 1000, 1000 + p.t));
});

// ── flags off + wiring ───────────────────────────────────────────────────────────────────────────────────────────────
test("flags off: v7 (buyback locker) and curve v4 stay dark in this checkout; their options never render", () => {
  assert.equal(V7.V7, null);
  assert.equal(CP.CURVE_V4, null);
  const lf = read("components/starknet/LaunchForm.tsx"), cl = read("components/starknet/curve/CurveLaunch.tsx");
  assert.match(lf, /\{v7ui \? \(\s*<div role="group" aria-label="Your fee share" data-fee-split>\s*<FeeSplitPicker /);
  assert.match(lf, /\{v7ui && <SnipeTaxControls /);
  assert.match(cl, /\{cfg\?\.v4 && premium\.bps > 0 && <PremiumFreeBox /);
});

test("review step wiring: Launch only checks and opens the review; the wallet opens only from Confirm; success after the receipt", () => {
  for (const [n, p] of [["direct", "components/starknet/LaunchForm.tsx"], ["curve", "components/starknet/curve/CurveLaunch.tsx"]]) {
    const src = read(p);
    const a = src.indexOf("async function launch()"), b = src.indexOf("async function confirmLaunch()");
    assert.ok(a > 0 && b > a, n);
    const launchBody = src.slice(a, b);
    assert.doesNotMatch(launchBody, /executeStarknet|signCommunity/, `${n}: nothing is signed before the review`);
    assert.match(launchBody, /setReviewing\(true\);/, n);
    const confirm = src.slice(b, src.indexOf("\n  }\n", b));
    assert.match(confirm, /tx = await executeStarknet\(conn, p\.calls\);/, n);
    assert.ok(confirm.indexOf("const r = await waitStarknetTx(tx);") < confirm.indexOf("setDone({ token: p.token"), `${n}: success only after the receipt`);
    assert.match(src, /<LaunchReview model=\{reviewModel\} onBack=\{\(\) => setReviewing\(false\)\} onConfirm=\{confirmLaunch\}/, n);
    assert.equal((src.match(/onClick=\{launch\}/g) ?? []).length, 1, n);
    // (owner 2026-12-13: on the direct form the style follows the tax and fee choices; the curve keeps its picker)
    if (n === "curve") assert.match(src, /<LaunchStylePicker /, n);
    else assert.doesNotMatch(src, /<LaunchStylePicker /, n);
  }
  const ls = read("components/starknet/LaunchSuccess.tsx");
  assert.match(ls, /data-creator-tools>/);
  assert.match(ls, /data-launch-bundle/);
});

test("copy: brand STARKPad only, no emojis, no en/em dashes in the new files", () => {
  for (const p of ["lib/starknet/launcherFlow.ts", "components/starknet/LaunchReview.tsx", "components/starknet/LaunchForm.tsx", "components/starknet/curve/CurveLaunch.tsx", "components/starknet/LaunchSuccess.tsx"]) {
    const s = read(p);
    assert.doesNotMatch(s, /\p{Emoji_Presentation}|[–—]/u, p);
    assert.doesNotMatch(s.replace(/\/\/.*$/gm, ""), /UniPad|Launchy/, p);
  }
});

// ── $STARKPAD pair (OPEN since 2026-12-14, no migration) + free-for-paired (waiver OFF) ─────────────────────────────────
test("$STARKPAD pair: the current token, open by default (=0 closes it); the fee waiver stays off", async () => {
  delete process.env.NEXT_PUBLIC_STARKPAD_PAIR; delete process.env.NEXT_PUBLIC_STARKPAD_PAIR_FREE;
  const P = await import("../lib/starknet/starkpadPair.ts");
  const J = JSON.parse(read("lib/starknet/starkpadPair.json"));
  const CUR = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
  assert.equal(BigInt(J.token), BigInt(CUR), "owner 2026-12-14: no migration, the current token is the pair");
  assert.ok(!("previousToken" in J), "no migration: no previous token to refuse");
  assert.equal(P.PAIR_ON, true); assert.equal(P.PAIR_FREE_ON, false); assert.equal(BigInt(P.STARKPAD_PAIR), BigInt(CUR));
  assert.match(read("lib/starknet/starkpadPair.ts"), /export const PAIR_ON = process\.env\.NEXT_PUBLIC_STARKPAD_PAIR !== "0";/);
  assert.equal(P.pairTokenOf(J, false), null, "closed by the flag");
  assert.equal(P.pairTokenOf({ ...J, token: "STARKPAD" }, true), null, "a name is not an address");
  assert.equal(P.pairTokenOf({ ...J, token: "" }, true), null);
  const pair = P.pairTokenOf(J, true);
  assert.equal(BigInt(pair), BigInt(CUR));
  // the waiver keys on the exact address (any padding / case), never on a symbol
  assert.ok(P.isPairToken(CUR.toUpperCase().replace("0X", "0x"), pair));
  assert.ok(P.isPairToken("0x" + BigInt(CUR).toString(16), pair));
  assert.ok(!P.isPairToken("STARKPAD", pair) && !P.isPairToken(null, pair));
  assert.equal(P.pairFeeWaiver(CUR, { pair, free: false }), null, "free flag off: normal fees");
  assert.deepEqual(P.pairFeeWaiver(CUR, { pair, free: true }), { supplyShareBps: 0, platformFeeBps: 0, appSwapBps: 0, bundleFeeBps: 0, toolFeeBps: 0 });
  assert.equal(P.pairFeeWaiver("0x" + "4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", { pair, free: true }), null, "STRK pairs keep every fee");
  assert.equal(P.feeAfterWaiver("appSwapBps", 100, CUR, { pair, free: false }), 100);
  assert.equal(P.feeAfterWaiver("appSwapBps", 100, CUR), 100, "defaults: the free flag is off");
  // the waiver is not wired into any live fee path (section 6.3 of the plan)
  for (const f of ["lib/starknet/constants.ts", "lib/server/starknet/launch.ts", "lib/server/starknet/fees.ts"]) assert.doesNotMatch(read(f), /starkpadPair|feeAfterWaiver|pairFeeWaiver/, f);
});
