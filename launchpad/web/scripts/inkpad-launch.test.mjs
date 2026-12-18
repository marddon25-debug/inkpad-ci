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
  assert.equal(j.logo, undefined);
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
