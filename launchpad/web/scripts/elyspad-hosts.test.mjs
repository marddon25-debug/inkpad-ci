import assert from "node:assert/strict";
import { test } from "node:test";
import { isElyspadHost, isStarkpadHost, isUnipadHost, UNIPAD_PREPAINT } from "../lib/site.ts";

test("ElysPad: elyspad.unipad.club (its domain) and the elyspad.fun alias; never a plain UniPad host", () => {
  for (const h of ["elyspad.unipad.club", "elyspad.fun", "www.elyspad.fun", "elyspad.club", "ELYSPAD.UNIPAD.CLUB", "elyspad.unipad.club:443"]) {
    assert.equal(isElyspadHost(h), true, h);
    assert.equal(isUnipadHost(h), false, h);
  }
  for (const h of ["x.elyspad.unipad.club", "elyspad.unipad.club.evil.com", "notelyspad.fun", "unipad.club"]) assert.equal(isElyspadHost(h), false, h);
});

test("STARKPad: starkpad.fun and starkpad.unipad.club; never a plain UniPad host", () => {
  for (const h of ["starkpad.fun", "www.starkpad.fun", "starkpad.unipad.club"]) {
    assert.equal(isStarkpadHost(h), true, h);
    assert.equal(isUnipadHost(h), false, h);
  }
  for (const h of ["evilstarkpad.fun", "starkpad.unipad.club.evil.com", "unipad.club"]) assert.equal(isStarkpadHost(h), false, h);
});

test("the prepaint brands ElysPad's hosts and only those", () => {
  const run = (hostname) => {
    const attrs = {};
    new Function("location", "document", UNIPAD_PREPAINT)({ hostname }, { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } });
    return attrs;
  };
  assert.deepEqual(run("elyspad.unipad.club"), { "data-site": "unipad", "data-brand": "elyspad" });
  assert.deepEqual(run("elyspad.fun"), { "data-site": "unipad", "data-brand": "elyspad" });
  assert.deepEqual(run("unipad.club"), { "data-site": "unipad" });
  assert.deepEqual(run("starkpad.unipad.club"), {});
});

test("Elysium token pages carry the bundle as Arc's do (Dashboard link + the deployer's panel): Elysium's own desk, never Arc's", async () => {
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  // (owner rule 2026-10-29, scripts/bundle-separate.test.mjs: no spotlight card for anyone; the deployer's panel instead)
  assert.ok(!/<BundleSpotlight /.test(page));
  assert.match(page, /`\/bundle\?chain=elysium-mainnet&token=\$\{token\.address\}`/);
  const panel = readFileSync(new URL("../components/bundle/DeployerBundlePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /chain === "arc-mainnet" \? `\/bundle\?token=\$\{token\}` : `\/bundle\?chain=\$\{chain\}&token=\$\{token\}`/);
  const spot = readFileSync(new URL("../components/arc/TokenHubStrip.tsx", import.meta.url), "utf8");
  assert.match(spot, /`\/bundle\?chain=\$\{chain\}&token=\$\{getAddress\(token\)\}`/);
  // the desk itself takes ?chain=elysium-mainnet under the Arc-only launcher
  const desk = readFileSync(new URL("../app/(site)/bundle/page.tsx", import.meta.url), "utf8");
  assert.match(desk, /asked === ELYSIUM_KEY \|\| \(!asked && home === ELYSIUM_KEY\) \? ELYSIUM_KEY/);
  // ElysPad's own domain opens on Elysium with no ?chain (it opened "Bundle any Arc token", 2026-11-05)
  assert.match(desk, /isElyspadHost\(here\) \? ELYSIUM_KEY : "arc-mainnet"/);
});

test("ElysPad's nav hides Arc-only products and opens the Elysium versions of the shared ones", async () => {
  const { readFileSync } = await import("node:fs");
  const nav = readFileSync(new URL("../components/Nav.tsx", import.meta.url), "utf8");
  for (const h of ["/dev", "/unipool", "/otc", "/stocks", "/copytrade", "/board", "/dao", "/governance", "/dividends"]) assert.match(nav, new RegExp(`"${h.replace(/[/?]/g, (c) => "\\" + c)}"`), h);
  assert.match(nav, /const ELYSPAD_HREF: Record<string, string> = \{ "\/bundle": "\/bundle\?chain=elysium-mainnet", "\/swap": "\/swap\/elysium" \};/);
  assert.match(nav, /!\(elyspad && ELYSPAD_HIDDEN\.has\(l\.href\)\)/);
  // a link with a query still marks its page's tab active
  assert.match(nav, /const h = l\.href\.split\("\?"\)\[0\];/);
  const bar = readFileSync(new URL("../components/TrendingBar.tsx", import.meta.url), "utf8");
  // the Elysium site shows the bar too (owner 2026-11-03), on Elysium's own launches
  assert.doesNotMatch(bar, /const hidden = !browsing \|\| starkRoute \|\| elyspad/);
  assert.match(bar, /if \(isElyspadHost\(window\.location\.hostname\)\) setChain\("elysium-mainnet"\)/);
});

test("ElysPad's tab titles: the brand, and pages written for Arc read Elysium", () => {
  const fix = (t) => t.replace(/ \| UniPad$/, " | ElysPad").replace(/^UniPad(?= - )/, "ElysPad").replace(/\bArc(?= \| ElysPad$)/, "Elysium");
  assert.equal(fix("Launch a token on Arc | UniPad"), "Launch a token on Elysium | ElysPad");
  assert.equal(fix("Bridge - any chain and token to and from Arc | UniPad"), "Bridge - any chain and token to and from Elysium | ElysPad");
  assert.equal(fix("UniPad - fair-launch token launchpad"), "ElysPad - fair-launch token launchpad");
  assert.equal(fix("Arcade Token | UniPad"), "Arcade Token | ElysPad"); // a word that only starts with Arc stays
});

test("elysium.unipad.club is the Elysium site (canonical), elyspad.unipad.club an alias", async () => {
  const { isElyspadHost, ELYSPAD, UNIPAD_PREPAINT } = await import("../lib/site.ts");
  assert.equal(isElyspadHost("elysium.unipad.club"), true);
  assert.equal(isElyspadHost("elyspad.unipad.club"), true);
  assert.equal(isElyspadHost("elysium.unipad.club.evil.com"), false);
  assert.equal(isElyspadHost("xelysium.unipad.club"), false);
  assert.equal(ELYSPAD.origin, "https://elysium.unipad.club");
  assert.ok(UNIPAD_PREPAINT.includes("(?:elysium|elyspad)"), "the prepaint knows the elysium host");
});

test("picking Elysium on UniPad opens elysium.unipad.club on the same path; Arc there opens unipad.club", async () => {
  const { crossSiteUrl } = await import("../lib/site.ts");
  // two brands, one backend: Elysium on unipad.club stays there (UniPad-branded)
  assert.equal(crossSiteUrl("elysium-mainnet", "unipad.club", "/launchpad/create", "?x=1"), null);
  assert.equal(crossSiteUrl("arc-mainnet", "elysium.unipad.club", "/launchpad/bundle"), "https://unipad.club/launchpad/bundle?chain=arc-mainnet");
  // staying on the right site, or a chain neither site owns, never jumps; nor does local dev
  assert.equal(crossSiteUrl("arc-mainnet", "unipad.club", "/launchpad"), null);
  assert.equal(crossSiteUrl("elysium-mainnet", "elysium.unipad.club", "/launchpad"), null);
  assert.equal(crossSiteUrl("base-mainnet", "unipad.club", "/launchpad"), null);
  assert.equal(crossSiteUrl("elysium-mainnet", "localhost", "/launchpad"), null);
  assert.equal(crossSiteUrl("arc-mainnet", "elysium.localhost", "/launchpad"), null);
});

test("the pre-paint script gives ElysPad hosts an ElysPad tab title before hydration (UniPad hosts untouched)", async () => {
  const { UNIPAD_PREPAINT } = await import("../lib/site.ts");
  const run = (hostname, title) => {
    const attrs = {};
    globalThis.location = { hostname };
    globalThis.document = { title, documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } };
    new Function(UNIPAD_PREPAINT)();
    return { title: globalThis.document.title, brand: attrs["data-brand"] };
  };
  assert.deepEqual(run("elysium.unipad.club", "Token bundler | UniPad"), { title: "Token bundler | ElysPad", brand: "elyspad" });
  assert.equal(run("elysium.unipad.club", "Launch a token on Arc | UniPad").title, "Launch a token on Elysium | ElysPad");
  assert.equal(run("unipad.club", "Token bundler | UniPad").title, "Token bundler | UniPad");
  delete globalThis.location; delete globalThis.document;
});
