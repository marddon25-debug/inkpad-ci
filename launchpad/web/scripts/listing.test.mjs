import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

// lib/*.ts uses extensionless relative imports (Next/tsc style): resolve them to .ts here.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));
const { referralShareUsd, addonMarginUsd, addonPriceUsd, canSetSiteState, confirmMessage, opFeeUsd, applicationsUsd, orderTotalUsd, refundDueUsd, OP_FEE_USD_DEFAULT } = await import("../lib/listing/order.ts");
const { linksIn, parseAffiliates, buildAll, buildPackage, cleanDetails, merge, packageCanonical, packageText, siteSupports } = await import("../lib/listing/package.ts");
const { ADDONS, SITES, chainIdOn, siteById } = await import("../lib/listing/sites.ts");

const DATA = {
  chain: "arc", chainName: "Arc", mainnet: true, address: "0x1111111111111111111111111111111111111111", name: "Test", symbol: "TST", decimals: 18,
  totalSupply: "1000000000", creator: "0x2222222222222222222222222222222222222222", logoUrl: "", bannerUrl: "", description: "", website: "", twitter: "",
  telegram: "", discord: "", contactEmail: "", contactTelegram: "", explorerUrl: "https://explorer.arc.io/token/0x1111111111111111111111111111111111111111",
  poolAddress: "0x3333333333333333333333333333333333333333", dexName: "Uniswap v4", contractVerified: true, launchedAt: 1_800_000_000,
  pageUrl: "https://unipad.club/launchpad/token/0x1111", liquidityUsd: 5000, volume24hUsd: 100, holders: 120,
};

test("fee: 20 USDC per agent task by default, configurable within bounds", () => {
  assert.equal(OP_FEE_USD_DEFAULT, 20);
  assert.equal(opFeeUsd(undefined), 20);
  assert.equal(opFeeUsd("25"), 25);
  assert.equal(opFeeUsd("1"), 20);
  assert.equal(opFeeUsd("abc"), 20);
  assert.equal(applicationsUsd(3), 60);
});

test("add-ons: site price + one agent task, shown separately", () => {
  assert.equal(addonMarginUsd(299), 20);
  assert.equal(addonPriceUsd(299), 319);
  assert.equal(addonPriceUsd(99, 25), 124);
  assert.equal(orderTotalUsd(57, [{ priceUsd: 318 }, { priceUsd: 118 }]), 493);
  for (const a of ADDONS) assert.ok(siteById(a.site), a.id);
});

test("catalog: every site is well-formed and the network ids resolve", () => {
  const ids = new Set();
  for (const s of SITES) {
    assert.ok(!ids.has(s.id), `duplicate ${s.id}`); ids.add(s.id);
    assert.ok(s.needs.includes("address"), s.id);
    assert.ok(s.steps.length > 0 && s.review && s.referral, s.id);
    assert.match(s.submitUrl, /^(https:|mailto:)/, s.id);
  }
  assert.equal(chainIdOn("geckoterminal", "starknet"), "starknet-alpha");
  assert.equal(chainIdOn("coingecko", "arc"), "arc");
  assert.equal(chainIdOn("dexscreener", "nowhere"), null);
});

test("details: validated, links must be https and on the right host", () => {
  assert.deepEqual(cleanDetails({ twitter: " https://x.com/abc ", contactTelegram: "abcdef" }), { twitter: "https://x.com/abc", contactTelegram: "@abcdef" });
  assert.throws(() => cleanDetails({ twitter: "https://evil.com/x" }), /x\.com/);
  assert.throws(() => cleanDetails({ website: "http://a.com" }), /https/);
  assert.throws(() => cleanDetails({ description: "short" }), /40/);
  assert.throws(() => cleanDetails({ description: "<script>alert(1)</script> and a lot more text to pass the length" }), /HTML/);
  assert.throws(() => cleanDetails({ contactEmail: "nope" }), /email/);
});

test("merge: the creator fills only creator fields; chain facts stay", () => {
  const m = merge(DATA, { description: "x".repeat(50), address: "0xdead" });
  assert.equal(m.description.length, 50);
  assert.equal(m.address, DATA.address);
});

test("packages: missing fields are named, nothing is invented", () => {
  const cg = buildPackage(siteById("coingecko"), DATA);
  assert.equal(cg.supported, true);
  for (const f of ["Logo", "Description", "Website", "X / Twitter", "Contact email"]) assert.ok(cg.missing.includes(f), f);
  const full = buildPackage(siteById("coingecko"), merge(DATA, { logoUrl: "https://a.com/l.png", description: "y".repeat(60), website: "https://a.com", twitter: "https://x.com/a", contactEmail: "t@a.com" }));
  assert.deepEqual(full.missing, []);
  assert.match(packageText(full), /Contract address: 0x1111/);
});

test("packages: testnets and uncovered networks are refused with a reason", () => {
  assert.equal(siteSupports(siteById("dexscreener"), "arc", false).ok, false);
  assert.match(siteSupports(siteById("jupiter"), "arc", true).reason, /does not cover/);
  const all = buildAll(DATA);
  assert.equal(all.find((p) => p.site === "jupiter").supported, false);
  assert.equal(all.find((p) => p.site === "blockscout").supported, true);
});

test("packages: published minimums and unverified source show as warnings", () => {
  const a = buildPackage(siteById("avnu"), { ...DATA, chain: "starknet", liquidityUsd: 1000, volume24hUsd: 10 });
  assert.equal(a.warnings.length, 2);
  const b = buildPackage(siteById("blockscout"), { ...DATA, contractVerified: false });
  assert.match(b.warnings.join(" "), /not verified/);
});

test("promo: tiers share a group, nothing sells votes or trending slots", () => {
  const ds = ADDONS.filter((a) => a.group === "ds-boost");
  assert.deepEqual(ds.map((a) => a.costUsd), [99, 249, 399, 899, 3999]);
  for (const a of ADDONS) {
    assert.ok(a.kind === "info" || a.kind === "promo", a.id);
    assert.doesNotMatch(a.label + a.note, /vote|guaranteed trending|volume/i, a.id);
  }
});

test("referrals: 20% of UniPad's take only, never of the sites' prices", () => {
  assert.equal(referralShareUsd(20, []), 4);
  assert.equal(referralShareUsd(38, [{ marginUsd: 19 }]), 11.4);
});

test("affiliates: one config, site host only, disclosed on the package", () => {
  const aff = parseAffiliates(JSON.stringify({ dexscreener: "https://marketplace.dexscreener.com/product/token-info?ref=unipad", ave: "mailto:x@y.z", gmgn: "https://evil.example/gmgn", nope: "https://x.com" }));
  assert.deepEqual(Object.keys(aff), ["dexscreener"]);
  const p = buildPackage(siteById("dexscreener"), DATA, aff);
  assert.equal(p.affiliate, true);
  assert.match(p.url, /ref=unipad/);
  assert.equal(buildPackage(siteById("gmgn"), DATA, aff).affiliate, undefined);
  assert.deepEqual(parseAffiliates("not json"), {});
  // A referral link never changes what the creator confirmed.
  assert.equal(packageCanonical(buildAll(DATA, undefined, aff)), packageCanonical(buildAll(DATA)));
});

test("agent texts: validated, carried in the package and the confirmed digest", () => {
  const d = cleanDetails({ texts: { coingecko: "  Test token on Arc. https://x.com/test  ", nope: "x" } });
  assert.deepEqual(Object.keys(d.texts), ["coingecko"]);
  assert.throws(() => cleanDetails({ texts: { coingecko: "<b>hi</b>" } }), /HTML/);
  assert.throws(() => cleanDetails({ texts: { coingecko: "x".repeat(2001) } }), /2000/);
  const m = merge(DATA, d);
  const p = buildPackage(siteById("coingecko"), m);
  assert.equal(p.fields.find((f) => f.id === "appText").value, "Test token on Arc. https://x.com/test");
  assert.notEqual(packageCanonical(buildAll(m)), packageCanonical(buildAll(DATA)), "editing a text changes what is confirmed");
  assert.deepEqual(linksIn("see https://a.com/x, and http://b.io."), ["https://a.com/x", "http://b.io"]);
});

test("trust wallet: the holder minimum is a warning, never hidden", () => {
  const t = buildPackage(siteById("trustwallet"), { ...DATA, chain: "bsc" });
  assert.match(t.warnings.join(" "), /10,000/);
});

test("digest input changes with any field the creator confirms", () => {
  const a = packageCanonical(buildAll(DATA));
  const b = packageCanonical(buildAll(merge(DATA, { website: "https://b.com" })));
  assert.notEqual(a, b);
  assert.match(confirmMessage("id1", "0xabc"), /order: id1\npackage: 0xabc/);
});

test("refunds: our failures and late delivery refund, site decisions do not", () => {
  const sites = [{ site: "coingecko", state: "rejected", applied: true }, { site: "coinmarketcap", state: "submitted", applied: true }];
  const addon = { id: "x", site: "dexscreener", label: "ETI", costUsd: 299, marginUsd: 19, priceUsd: 318 };
  assert.equal(refundDueUsd({ baseUsd: 20, addons: [], sites, nowSec: 10 }).usd, 0, "a rejection is the site's call");
  assert.equal(refundDueUsd({ baseUsd: 20, addons: [{ ...addon, purchased: false }], sites, nowSec: 10 }).usd, 318);
  assert.equal(refundDueUsd({ baseUsd: 20, addons: [{ ...addon, purchased: true }], sites, nowSec: 10 }).usd, 0);
  assert.equal(refundDueUsd({ baseUsd: 20, addons: [], sites, confirmedAt: 0, nowSec: 73 * 3600 }).usd, 20, "late delivery");
  assert.equal(refundDueUsd({ baseUsd: 20, addons: [], sites, confirmedAt: 0, deliveredAt: 100, nowSec: 73 * 3600 }).usd, 0);
  assert.equal(refundDueUsd({ baseUsd: 38, addons: [], sites: [{ site: "coingecko", state: "failed_ours", applied: true }, sites[1]], nowSec: 10 }).usd, 19, "one failed application = its own fee");
  assert.equal(refundDueUsd({ baseUsd: 38, addons: [], sites: [{ site: "dexscreener", state: "failed_ours", applied: false }, ...sites], nowSec: 10 }).usd, 0, "a free tracked site is not an application");
  assert.equal(refundDueUsd({ baseUsd: 20, addons: [], sites: sites.map((s) => ({ ...s, state: "failed_ours" })), nowSec: 10 }).usd, 20);
});

test("operator transitions: a live listing only flips on our error", () => {
  assert.equal(canSetSiteState("listed", "rejected"), false);
  assert.equal(canSetSiteState("listed", "failed_ours"), true);
  assert.equal(canSetSiteState("needs_creator", "submitted"), true);
  assert.equal(canSetSiteState("submitted", "pending"), false);
});
