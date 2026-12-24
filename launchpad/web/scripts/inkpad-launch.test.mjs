// INK Launcher's launch form, the pure part (lib/inkpad/launch.ts): what a creator types -> the problem to show, or the exact
// arguments the pad's launch calls take. Offline. The same builder launches on an Ink mainnet fork in ci/inkpad-e2e.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const L = await import("../lib/inkpad/launch.ts");
const { EVM_LOCK_SECONDS, EVM_LP_MODE } = await import("../lib/lpPolicy.ts");
const { DEFAULT_CURVE_VIRTUAL_BASE, CURVE_GRAD_MULTIPLE } = await import("../lib/curveCustom.ts");

const E = 10n ** 18n;
const ME = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const A = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const B = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const ok = { ...L.INK_DRAFT, name: "Drop", symbol: "drop", logo: LOGO, twitter: "@drop" };

test("amounts and percents: plain decimals only", () => {
  assert.equal(L.inkWei("1.5"), 15n * E / 10n);
  assert.equal(L.inkWei(".25"), E / 4n);
  for (const bad of ["", "-1", "1e18", "1.0000000000000000001", "abc", "1,5"]) assert.equal(L.inkWei(bad), null, bad);
  assert.equal(L.inkBps(""), 0);
  assert.equal(L.inkBps("1.25"), 125);
  assert.equal(L.inkBps("1.234"), null);
});

test("links: completed when bare, refused when another scheme", () => {
  assert.equal(L.inkLink("twitter", "@inkpad"), "https://x.com/inkpad");
  assert.equal(L.inkLink("telegram", "t.me/inkpadgroup"), "https://t.me/inkpadgroup");
  assert.equal(L.inkLink("website", "example.com"), "https://example.com");
  assert.equal(L.inkLink("website", "javascript:alert(1)"), null);
  assert.equal(L.inkLink("website", ""), "");
});

test("token type: a meme keeps the 2% creator tax cap, a utility token may go to the pad's 6%", () => {
  assert.equal(L.inkTaxCap({}), 200);
  assert.equal(L.inkTaxCap({ utility: true }), 600);
  assert.equal(L.inkTaxCap({ utility: true }, { ...L.INK_LIMITS, utilityTaxCapBps: 400 }), 400);
  assert.match(L.inkLaunchProblem({ ...ok, taxPct: "6" }), /at most 2% for a meme token/);
  assert.equal(L.inkLaunchProblem({ ...ok, utility: true, taxPct: "6" }), "");
  assert.match(L.inkLaunchProblem({ ...ok, utility: true, taxPct: "6.01" }), /at most 6%/);
  assert.equal(L.inkLaunchCommon(ok).common.category, 0);
  assert.equal(L.inkLaunchCommon({ ...ok, utility: true, taxPct: "6" }).common.category, 1);
  assert.equal(L.inkLaunchCommon({ ...ok, utility: true, taxPct: "6" }).common.taxBps, 600);
  assert.match(decodeURIComponent(L.inkMetadataURI({ ...ok, utility: true })), /"sector":"utility"/);
  assert.match(decodeURIComponent(L.inkMetadataURI(ok)), /"sector":"meme"/);
});

test("Ink's limits: floor 0.41 ETH, creator tax 2%, anti-snipe up to 99.9% for at most 10 minutes", () => {
  assert.equal(L.INK_LIMITS.minVirtualBase, 41n * E / 100n);
  assert.equal(L.INK_LIMITS.taxCapBps, 200);
  assert.equal(L.INK_LIMITS.launchTaxCapBps, 9990);
  assert.equal(L.INK_LIMITS.launchTaxMaxSec, 600);
  assert.match(L.inkLaunchProblem({ ...ok, startText: "0.4" }), /./);
  assert.equal(L.inkLaunchProblem({ ...ok, startText: "0.41" }), "");
  assert.match(L.inkLaunchProblem({ ...ok, taxPct: "2.01" }), /at most 2%/);
  assert.match(L.inkLaunchProblem({ ...ok, antiSnipePct: "99.91" }), /at most 99\.9%/);
  assert.match(L.inkLaunchProblem({ ...ok, antiSnipePct: "50", antiSnipeMinutes: "11" }), /1 to 10 minutes/);
  assert.equal(L.inkLaunchProblem({ ...ok, antiSnipePct: "50", antiSnipeMinutes: "10" }), "");
  // anti-snipe at or below the creator tax is off, and then its window is not checked
  const t = L.inkLaunchTerms({ ...ok, taxPct: "1", antiSnipePct: "1", antiSnipeMinutes: "999" });
  assert.equal(t.launchTaxBps, 0);
  assert.equal(t.launchTaxDuration, 0);
});

test("the four entry points: standard or custom curve, with or without opening buys", () => {
  assert.equal(L.inkLaunchCommon(ok).kind, "launch");
  assert.equal(L.inkLaunchCommon({ ...ok, startText: "1" }).kind, "launchCurve");
  assert.equal(L.inkLaunchCommon({ ...ok, buyText: "0.1" }, L.INK_LIMITS, ME).kind, "launchAndBuy");
  assert.equal(L.inkLaunchCommon({ ...ok, startText: "1", bundle: [{ wallet: A, amountText: "0.1" }] }, L.INK_LIMITS, ME).kind, "launchCurveAndBuy");
  const c = L.inkLaunchCommon(ok).common;
  assert.equal(c.symbol, "DROP");
  assert.equal(c.lpMode, EVM_LP_MODE);
  assert.equal(c.lockDuration, EVM_LOCK_SECONDS);
  assert.ok(EVM_LOCK_SECONDS >= 90 * 86400, "LP locked at least 90 days");
  assert.equal(L.inkLaunchTerms(ok).virtualBase, DEFAULT_CURVE_VIRTUAL_BASE);
});

test("bundle: the creator's leg first, then each wallet, one transaction", () => {
  const d = { ...ok, buyText: "0.05", bundle: [{ wallet: A, amountText: "0.02" }, { wallet: B, amountText: "0.03" }] };
  const t = L.inkLaunchTerms(d, L.INK_LIMITS, ME);
  assert.equal(t.totalWei, 10n * E / 100n);
  const legs = L.inkBuyLegs(t, ME);
  assert.deepEqual(legs.recipients, [ME, A, B]);
  assert.deepEqual(legs.amounts, [5n * E / 100n, 2n * E / 100n, 3n * E / 100n]);
  // a bundle with no own buy: only the bundle wallets
  const t2 = L.inkLaunchTerms({ ...ok, bundle: [{ wallet: A, amountText: "1" }] }, L.INK_LIMITS, ME);
  assert.deepEqual(L.inkBuyLegs(t2, ME).recipients, [A]);
});

test("bundle problems are named, in the creator's words", () => {
  const p = (bundle, extra = {}) => L.inkLaunchProblem({ ...ok, ...extra, bundle }, L.INK_LIMITS, ME);
  assert.match(p([{ wallet: "0x12", amountText: "1" }]), /Wallet 1 .* not a valid/);
  assert.match(p([{ wallet: "0x0000000000000000000000000000000000000000", amountText: "1" }]), /zero address/);
  assert.match(p([{ wallet: ME.toLowerCase(), amountText: "1" }]), /your own wallet/);
  assert.match(p([{ wallet: A, amountText: "1" }, { wallet: A.toLowerCase(), amountText: "1" }]), /Wallet 2 .* twice/);
  assert.match(p([{ wallet: A, amountText: "" }]), /Enter an ETH amount for wallet 1/);
  const many = Array.from({ length: L.INK_BUNDLE_MAX + 1 }, (_, i) => ({ wallet: `0x${(i + 1).toString(16).padStart(40, "0")}`, amountText: "0.001" }));
  assert.match(p(many), /at most 20 other wallets/);
  assert.equal(p(many.slice(0, L.INK_BUNDLE_MAX)), "");
  // all the opening buys together may not fill the curve (2 ETH start -> graduates at 8 ETH)
  assert.equal(CURVE_GRAD_MULTIPLE, 4n);
  assert.match(p([{ wallet: A, amountText: "4" }], { buyText: "4" }), /fill the whole curve/);
  assert.equal(p([{ wallet: A, amountText: "3.99" }], { buyText: "4" }), "");
});

test("the preview is exactly what is sent", () => {
  const d = { ...ok, buyText: "0.2", taxPct: "1", antiSnipePct: "30", antiSnipeMinutes: "3", bundle: [{ wallet: A, amountText: "0.1" }] };
  assert.deepEqual(L.inkLaunchPreview(d, L.INK_LIMITS, ME), L.inkLaunchTerms(d, L.INK_LIMITS, ME));
  assert.deepEqual(L.inkLaunchPreview({ ...d, name: "" }, L.INK_LIMITS, ME), L.inkLaunchTerms(d, L.INK_LIMITS, ME));
});

test("metadata: raw JSON the feed reads; only http(s) links; only small raster logos", () => {
  const uri = L.inkMetadataURI({ ...ok, description: "hi", twitter: "@x_y", logo: "data:image/svg+xml;base64,AAAA" });
  assert.ok(uri.startsWith("data:application/json;utf8,"));
  const j = JSON.parse(uri.slice(uri.indexOf(",") + 1));
  assert.equal(j.description, "hi");
  assert.equal(j.socials.twitter, "https://x.com/x_y");
  assert.equal(j.logo, undefined); assert.equal(j.image, undefined);
});

test("creator tax split: holders and marketing shares are bps of the tax, sent as typed", () => {
  const d = { ...ok, taxPct: "2", holdersPct: "50", marketingPct: "30", marketingWallet: A };
  const t = L.inkLaunchTerms(d, L.INK_LIMITS, ME);
  assert.equal(t.holdersBps, 5000);
  assert.equal(t.marketingBps, 3000);
  assert.equal(t.marketing, A);
  const c = L.inkLaunchCommon(d, L.INK_LIMITS, ME).common;
  assert.deepEqual([c.holdersBps, c.marketingBps, c.marketing, c.taxBps], [5000, 3000, A, 200]);
  // no split typed: nothing is sent, so the pad creates no rewards contract
  const c0 = L.inkLaunchCommon({ ...ok, taxPct: "2" }, L.INK_LIMITS, ME).common;
  assert.deepEqual([c0.holdersBps, c0.marketingBps, c0.marketing], [0, 0, ""]);
  // an empty marketing wallet means the creator's own (the pad reads the zero address that way)
  assert.equal(L.inkLaunchTerms({ ...ok, taxPct: "1", marketingPct: "100" }, L.INK_LIMITS, ME).marketing, "");
  assert.equal(L.inkSharePct("12.5"), 1250);
  assert.equal(L.inkSharePct(""), 0);
  for (const bad of ["101", "-1", "1e2", "abc", "1.234", "1000"]) assert.equal(L.inkSharePct(bad), null, bad);
});

test("creator tax split problems are named", () => {
  const p = (extra) => L.inkLaunchProblem({ ...ok, taxPct: "2", ...extra }, L.INK_LIMITS, ME);
  assert.equal(p({ holdersPct: "60", marketingPct: "40", marketingWallet: A }), "");
  assert.match(p({ holdersPct: "60", marketingPct: "41" }), /more than 100%/);
  assert.match(p({ holdersPct: "abc" }), /holders' share/);
  assert.match(p({ marketingPct: "1.234" }), /marketing share/);
  assert.match(p({ taxPct: "", holdersPct: "10" }), /no creator tax to share/);
  assert.match(p({ marketingWallet: A }), /share is 0/);
  assert.match(p({ marketingPct: "10", marketingWallet: "0x12" }), /not a valid 0x address/);
  assert.match(p({ marketingPct: "10", marketingWallet: "0x0000000000000000000000000000000000000000" }), /zero address/);
  assert.match(p({ marketingPct: "10", marketingWallet: ME.toLowerCase() }), /your own wallet/);
});

const P = await import("../lib/inkpad/pool.ts");
const USDC = { address: "0x2D270e6886d130D724215A266106e6832161EAEd", symbol: "USDC", decimals: 6, unit: 1_000_000n };

test("pool launch: pair coin, opening cap and first buy go out exactly as typed; never an anti-snipe tax", () => {
  const d = { ...ok, taxPct: "1", holdersPct: "25", marketingPct: "25", marketingWallet: A };
  const built = P.inkPoolLaunchArgs(d, { capText: "5000", buyText: "12.5" }, USDC, L.INK_LIMITS, ME);
  const a = built.args;
  assert.equal(a.quote, USDC.address);
  assert.equal(a.openMcapRaw, 5_000_000_000n);
  assert.equal(a.baseIn, 12_500_000n);
  assert.deepEqual([a.taxBps, a.launchTaxBps, a.launchTaxDuration], [100, 0, 0]);
  assert.deepEqual([a.holdersBps, a.marketingBps, a.marketing], [2500, 2500, A]);
  assert.equal(a.lpMode, EVM_LP_MODE);
  assert.equal(a.lockDuration, EVM_LOCK_SECONDS);
  assert.equal(a.symbol, "DROP");
  // no buy is a launch without one
  assert.equal(P.inkPoolLaunchArgs(d, { capText: "5000", buyText: "" }, USDC, L.INK_LIMITS, ME).args.baseIn, 0n);
  // the preview is what is sent
  assert.deepEqual(P.inkPoolPreview({ ...d, name: "" }, { capText: "5000", buyText: "1" }, USDC, L.INK_LIMITS, ME), P.inkPoolTerms(d, { capText: "5000", buyText: "1" }, USDC, L.INK_LIMITS, ME));
  // a cap that is not a whole number of the pad's units opens a hair under, and says so
  const t = P.inkPoolTerms(d, { capText: "5000.5", buyText: "" }, USDC, L.INK_LIMITS, ME);
  assert.equal(t.capRaw, 5_000_000_000n);
  assert.equal(t.capRounded, true);
});

test("pool launch problems are named", () => {
  const p = (pool, extra = {}, pair = USDC) => P.inkPoolProblem({ ...ok, ...extra }, { capText: "5000", buyText: "", ...pool }, pair, L.INK_LIMITS, ME);
  assert.equal(p({}), "");
  assert.match(p({}, {}, null), /Pick the coin/);
  assert.match(p({}, { name: "" }), /Give the token a name/);
  assert.match(p({}, { taxPct: "3" }), /at most 2%/);
  assert.match(p({}, { antiSnipePct: "30" }), /no anti-snipe tax/);
  assert.equal(p({}, { bundle: [{ wallet: A, amountText: "1" }] }), "", "other wallets are bought for in the launch's own opening buy");
  assert.match(p({}, { holdersPct: "10" }), /no creator tax to share/);
  assert.match(p({ capText: "" }), /Enter an opening market cap/);
  assert.match(p({ capText: "50" }), /Minimum is/);
  assert.match(p({ capText: "99999999999" }), /Maximum is/);
  assert.match(p({ buyText: "1.2345678" }), /not a valid USDC amount/);
  assert.match(p({ buyText: "abc" }), /not a valid USDC amount/);
  assert.match(p({ buyText: "5000" }), /as large as the whole opening market cap/);
  assert.equal(p({ buyText: "4999.999999" }), "");
  assert.equal(P.inkPairAmount("", 6), 0n);
  assert.equal(P.inkPairAmount(".5", 18), 5n * 10n ** 17n);
  for (const bad of ["-1", "1e3", "1,000", "0x10"]) assert.equal(P.inkPairAmount(bad, 6), null, bad);
});

test("every launch carries a logo and at least one link (owner 2026-12-18)", () => {
  assert.equal(L.inkBasicsProblem(ok), "");
  assert.match(L.inkBasicsProblem({ ...ok, logo: "" }), /^Add a logo/);
  assert.match(L.inkBasicsProblem({ ...ok, twitter: "" }), /^Add at least one link/);
  assert.equal(L.inkBasicsProblem({ ...ok, twitter: "", website: "drop.example" }), "");
  assert.equal(L.inkBasicsProblem({ ...ok, twitter: "", telegram: "dropchat" }), "");
  const meta = JSON.parse(L.inkMetadataURI(ok).split("utf8,")[1]);
  assert.equal(meta.logo, LOGO); assert.equal(meta.socials.twitter, "https://x.com/drop");
  // pump.fun reads the picture as `image` and the links at the top level (measured on its own records, 2026-12-23)
  assert.equal(meta.image, LOGO); assert.equal(meta.twitter, "https://x.com/drop"); assert.equal(meta.website, undefined);
  assert.deepEqual([meta.description, meta.sector], [L.INK_DRAFT.description, "meme"], "a link never takes the place of another key");
});

test("the launch button names the next thing that is missing, in the form's own order, until all four are there", () => {
  const bare = { ...ok, name: "", symbol: "", logo: "", website: "", twitter: "", telegram: "" };
  const next = (d) => L.inkNeeds(d).find((n) => !n.done);
  assert.deepEqual(L.inkNeeds(bare).map((n) => [n.k, n.done]), [["name", false], ["symbol", false], ["logo", false], ["link", false]]);
  let d = bare;
  for (const [k, ask, more] of [["name", "Name your token", { name: "Drop" }], ["symbol", "Pick a ticker", { symbol: "DROP" }], ["logo", "Add a logo", { logo: LOGO }], ["link", "Add a link", { telegram: "dropchat" }]]) {
    assert.deepEqual([next(d).k, next(d).ask], [k, ask]);
    assert.equal(L.inkBasicsProblem(d), next(d).why, `${k}: the form and the button give the same reason`);
    d = { ...d, ...more };
  }
  assert.equal(next(d), undefined);
  assert.equal(L.inkBasicsProblem(d), "");
  // blanks are not a name, and a link that cannot be used is not a link
  assert.equal(next({ ...d, name: "  " }).k, "name");
  assert.equal(next({ ...d, telegram: "", website: "javascript:alert(1)" }).k, "link");
});

test("an amount the form fills in is short, and never less than what was asked for", () => {
  const T = P.inkTidyAmount;
  assert.equal(T(105036340890998005n, 18), "0.1051");
  assert.equal(T(4_285_714_286n, 6), "4286");
  assert.equal(T(34_690_000_000_000_000n, 18), "0.03469", "four figures already: left as they are");
  assert.equal(T(99_999_000n, 6), "100");
  assert.equal(T(7n, 18), "0.000000000000000007");
  assert.equal(T(0n, 18), "0");
  for (const raw of [1n, 12_345n, 999_999n, 123_456_789_012_345_678n, 10n ** 21n + 1n]) {
    const back = L.inkWei(T(raw, 18));
    assert.ok(back >= raw && back - raw <= raw / 1000n + 1n, `${raw} became ${back}`);
  }
});

test("pool launch for other wallets: one opening buy for everyone, then each wallet's share of what was received", () => {
  const W1 = "0x" + "1".repeat(40), W2 = "0x" + "2".repeat(40);
  const d = { ...ok, bundle: [{ wallet: W1, amountText: "30" }, { wallet: W2, amountText: "10" }] };
  const t = P.inkPoolTerms(d, { capText: "5000", buyText: "60" }, USDC, L.INK_LIMITS, ME);
  assert.equal(t.ownRaw, 60_000_000n);
  assert.equal(t.buyRaw, 100_000_000n, "the launch buys with the creator's amount plus both wallets'");
  assert.equal(P.inkPoolLaunchArgs(d, { capText: "5000", buyText: "60" }, USDC, L.INK_LIMITS, ME).args.baseIn, 100_000_000n);
  const sh = P.inkPoolShares(1_000_000_000_000_000_000_001n, t.ownRaw, t.legs);
  assert.deepEqual(sh.rows, [{ wallet: W1, amount: 300_000_000_000_000_000_000n }, { wallet: W2, amount: 100_000_000_000_000_000_000n }]);
  assert.equal(sh.total + sh.kept, 1_000_000_000_000_000_000_001n, "nothing is lost: the creator keeps the rest and the rounding");
  // only other wallets, no buy of the creator's own
  const t2 = P.inkPoolTerms(d, { capText: "5000", buyText: "" }, USDC, L.INK_LIMITS, ME);
  assert.equal(t2.buyRaw, 40_000_000n);
  assert.equal(P.inkPoolShares(400n, 0n, t2.legs).kept, 0n);
  // nothing received shares nothing
  assert.deepEqual(P.inkPoolShares(0n, 1n, t.legs), { rows: [], total: 0n, kept: 0n });
  // refusals
  assert.match(P.inkPoolProblem({ ...ok, bundle: [{ wallet: ME, amountText: "1" }] }, { capText: "5000", buyText: "" }, USDC, L.INK_LIMITS, ME), /your own wallet/);
  assert.match(P.inkPoolProblem({ ...ok, bundle: [{ wallet: W1, amountText: "1" }, { wallet: W1, amountText: "1" }] }, { capText: "5000", buyText: "" }, USDC, L.INK_LIMITS, ME), /listed twice/);
  assert.match(P.inkPoolProblem({ ...ok, bundle: [{ wallet: W1, amountText: "" }] }, { capText: "5000", buyText: "" }, USDC, L.INK_LIMITS, ME), /Enter a USDC amount/);
  assert.match(P.inkPoolProblem({ ...ok, bundle: [{ wallet: W1, amountText: "4000" }] }, { capText: "5000", buyText: "1000" }, USDC, L.INK_LIMITS, ME), /as large as the whole opening market cap/);
});

test("hand-over: the shares are fixed at the launch, and can be sent for as long as the wallet holds them", async () => {
  const P = await import("../lib/inkpad/pool.ts");
  const legs = [{ wallet: "0x" + "a".repeat(40), raw: 20n }, { wallet: "0x" + "b".repeat(40), raw: 10n }];
  const sh = P.inkPoolShares(7_000n, 40n, legs);
  assert.deepEqual(sh.rows.map((r) => r.amount), [2_000n, 1_000n]);
  assert.equal(sh.kept, 4_000n);
  assert.equal(P.inkSendGuard(7_000n, sh.total), "", "balance as at launch: send");
  assert.equal(P.inkSendGuard(9_000n, sh.total), "", "the creator bought more since: still the same amounts");
  // (whether they were sent already is read off the chain, never guessed from the balance: inkpad-sendbook.test.mjs)
  assert.equal(P.inkSendGuard(3_500n, sh.total), "", "he sold some of his own: theirs are still there");
  assert.equal(P.inkSendGuard(2_999n, sh.total), P.INK_SHARES_GONE);
  assert.match(P.inkSendGuard(7_000n, 0n), /nothing to send/);
});

test("opening buy and share of supply: the two estimates agree with the pool formula and with each other", async () => {
  const P = await import("../lib/inkpad/pool.ts");
  const cap = 10_000n * 10n ** 6n; // $10,000 in a 6-decimal dollar coin
  // no fee, no platform share: 30% of supply costs cap x 0.3 / 0.7
  const plain = P.inkBuyForShare(cap, 3000, 0, 0);
  assert.ok(plain >= 4_285_714_285n && plain <= 4_285_714_287n, String(plain));
  // with the pad's 1% fee and the 0.3% platform share it costs a little more
  const real = P.inkBuyForShare(cap, 3000, 100, 30);
  assert.ok(real > plain && real < (plain * 103n) / 100n, String(real));
  const back = P.inkShareOfBuy(cap, real, 100, 30);
  assert.ok(Math.abs(back - 30) < 0.001, `round trip gives ${back}%`);
  assert.equal(P.inkBuyForShare(cap, 0, 100, 30), 0n);
  assert.equal(P.inkBuyForShare(cap, 9970, 100, 30), 0n, "the whole pool cannot be bought");
  assert.equal(P.inkBuyForShare(0n, 3000, 100, 30), 0n);
  assert.equal(P.inkShareOfBuy(cap, 0n, 100, 30), null);
  assert.ok(P.inkShareOfBuy(cap, cap * 1000n, 100, 30) < 99.7, "never more than the pool holds");
});

test("pair coins: logo and dollar reference by address; dollars to coin text", async () => {
  const C = await import("../lib/inkpad/coins.ts");
  const WETH = "0x4200000000000000000000000000000000000006";
  assert.equal(C.inkCoinUsdRef(WETH), "ETH");
  assert.equal(C.inkCoinUsdRef("0x2D270e6886d130D724215A266106e6832161EAEd"), 1, "USDC, whatever the letter case");
  assert.equal(C.inkCoinUsdRef("0xAd09Cd20e513E4d8cB78036F77Ab9AfdE8555929"), null, "kHYPE: no dollar price is assumed");
  assert.equal(C.inkCoinUsdRef("0x" + "9".repeat(40)), null, "an unknown coin borrows nothing");
  assert.equal(C.inkCoinLogo("0x" + "9".repeat(40)), undefined);
  for (const a of ["0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98", "0xfc421aD3C883Bf9E7C4f42dE845C4e4405799e73", "0xAd09Cd20e513E4d8cB78036F77Ab9AfdE8555929", WETH]) assert.ok(C.inkCoinLogo(a), `${a} has a logo`);
  assert.equal(C.inkUsdToCoinText("10000", 1, 6), "10000");
  assert.equal(C.inkUsdToCoinText("7500", 1500, 18), "5");
  assert.equal(C.inkUsdToCoinText("1", 3, 6), "0.333333");
  assert.equal(C.inkUsdToCoinText("", 1500, 18), "");
  assert.equal(C.inkUsdToCoinText("abc", 1500, 18), "");
  assert.equal(C.inkUsdToCoinText("100", 0, 18), "", "no price: nothing is converted");
});

test("wrapped ETH is shown as ETH; other coins keep their names", async () => {
  const C = await import("../lib/inkpad/coins.ts");
  assert.equal(C.inkCoinName("WETH"), "ETH");
  assert.equal(C.inkCoinName("weth"), "ETH");
  assert.equal(C.inkCoinName("USDC"), "USDC");
  assert.equal(C.inkCoinName("ETH"), "ETH");
  assert.equal(C.inkCoinName(null), "");
});

test("the dev's own launches: 30% on a pad that has the rule, only for the dev's wallet, and never taken for bought tokens", async () => {
  const D = await import("../lib/inkpad/devShare.ts");
  const { encodeAbiParameters, encodeEventTopics, parseAbi } = await import("viem");
  const LIVE = "0xD920a16306B13b6C745B0bb61bDd24f3956305F2", NEW = "0x" + "c".repeat(40), DEV = D.INK_DEV_WALLET, OTHER = "0x" + "d".repeat(40), TOKEN = "0x" + "e".repeat(40);
  assert.equal(D.inkDevShareBps(LIVE, DEV), 0, "the pad that is live now has no such rule");
  assert.equal(D.inkDevShareBps(LIVE.toLowerCase(), DEV), 0);
  assert.equal(D.inkDevShareBps(NEW, DEV), 3000);
  assert.equal(D.inkDevShareBps(NEW, DEV.toLowerCase()), 3000);
  assert.equal(D.inkDevShareBps(NEW, OTHER), 0, "nobody else");
  for (const pad of ["", undefined, null, "0x" + "0".repeat(40), "0x12"]) assert.equal(D.inkDevShareBps(pad, DEV), 0);
  assert.equal(D.inkDevShareBps(NEW, undefined), 0);
  // what a launch kept is read from the pad's own event
  const abi = parseAbi(["event DevSupplyTaken(address indexed token, address indexed to, uint256 amount)"]);
  const log = (address, token, to, amount) => ({ address, topics: encodeEventTopics({ abi, eventName: "DevSupplyTaken", args: { token, to } }), data: encodeAbiParameters([{ type: "uint256" }], [amount]), blockNumber: 1n, logIndex: 0, transactionHash: "0x", transactionIndex: 0, blockHash: "0x", removed: false });
  const kept = 300_000_000n * 10n ** 18n;
  assert.equal(D.inkDevTaken([log(NEW, TOKEN, DEV, kept)], NEW, TOKEN, DEV), kept);
  assert.equal(D.inkDevTaken([log(OTHER, TOKEN, DEV, kept)], NEW, TOKEN, DEV), 0n, "another contract's event does not count");
  assert.equal(D.inkDevTaken([log(NEW, OTHER, DEV, kept)], NEW, TOKEN, DEV), 0n, "another token's neither");
  assert.equal(D.inkDevTaken([], NEW, TOKEN, DEV), 0n);
  // the estimates with 30% + 0.3% outside the pool: 0.2 into a 2.0 opening gets 8.67% (9.01% for anybody else), as the
  // rehearsal on the Ink fork buys it (contracts/script/InkPadDevShare.s.sol). (A pool opens at the nearest step of its price
  // scale, so an estimate from the price that was typed can be a fifth of a percent off.)
  const P = await import("../lib/inkpad/pool.ts"), E = 10n ** 18n;
  assert.ok(Math.abs(P.inkShareOfBuy(2n * E, E / 5n, 100, 3030) / 8.669 - 1) < 0.002);
  assert.ok(Math.abs(P.inkShareOfBuy(2n * E, E / 5n, 100, 30) / 9.006 - 1) < 0.002);
});

test("a page that names the creator tax names both caps", () => {
  const say = (b) => (b === null ? "-" : `${b / 100}%`);
  assert.equal(L.inkTaxCapText(200, say), "2%, utility tokens 6%");
  assert.equal(L.inkTaxCapText(null, say), "-, utility tokens 6%");
  assert.equal(L.inkTaxCapText(600, say), "6%");
  assert.equal(L.inkTaxCap({ utility: true }), 600); assert.equal(L.inkTaxCap({}), 200);
});
