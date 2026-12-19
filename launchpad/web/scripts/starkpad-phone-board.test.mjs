// STARKPad's phone token list (Discover under 768 px): chips, Heating up, the row's source and 24 h line, and the wiring.
// Run: node --experimental-strip-types --test scripts/starkpad-phone-board.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const P = await import("../lib/starknet/phoneBoard.ts");
const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");

test("chips: the owner's three plus the board's own lists; each spells one filter set", () => {
  const labels = P.PHONE_CHIPS.map((c) => c.label);
  for (const l of ["Top pairs", "Heating up", "New launches"]) assert.ok(labels.includes(l), l);
  for (const c of P.PHONE_CHIPS) assert.equal(P.phoneChipOf(c.status, c.sort, c.section, !!c.heat), c.k, c.k);
  assert.equal(P.phoneChipOf("pool", "vol", "all", false), null, "a mix from the filter panel names no chip");
  assert.equal(P.phoneChipOf("all", "trending", "all", true), "heating");
  assert.equal(P.PHONE_SEARCH_PLACEHOLDER, "Search token, ticker or address");
});

test("heating up: gainers with real volume only, 1h first (24h when the hour is unknown), never an unlocked pool", () => {
  const it = (token, ch24h, volUsd, lpLock) => ({ token, ch24h, volUsd, lpLock });
  const h1 = { a: 5, b: null, c: 40, e: 90 };
  const out = P.heatingUp([it("a", -3, 900), it("b", 12, 2000), it("c", 1, 100), it("d", 30, null), it("e", 50, 5000, "not-effective"), it("f", -1, 9000)], (t) => h1[t]);
  assert.deepEqual(out.map((x) => x.token), ["b", "a"]);
});

test("source: STARKPad, Qubyt, else Ekubo pools (never another pad's name)", () => {
  assert.equal(P.sourceLabel({ starkpad: true, source: "starkpad" }), "STARKPad");
  assert.equal(P.sourceLabel({ starkpad: false, source: "curve" }), "STARKPad");
  assert.equal(P.sourceLabel({ starkpad: false, source: "qubyt" }), "Qubyt");
  assert.equal(P.sourceLabel({ starkpad: false, source: "featured" }), "Ekubo");
});

test("24h line: recorded points in the window, led by the price at its start; under two points = none", () => {
  const now = 1_765_000_000;
  assert.deepEqual(P.spark24h([[now - 90_000, 1], [now - 3600, 2], [now - 60, 3]], now), [[now - 86_400, 1], [now - 3600, 2], [now - 60, 3]]);
  assert.equal(P.spark24h([[now - 90_000, 1]], now), null, "no trade in the last day: no line, not a flat guess");
  assert.equal(P.spark24h([[now - 60, 2]], now), null);
  assert.equal(P.spark24h(null, now), null);
  assert.deepEqual(P.spark24h([[(now - 60) * 1000, 2], [(now - 7200) * 1000, 1]], now), [[now - 7200, 1], [now - 60, 2]], "ms times read as ms, sorted");
  assert.equal(P.changeTone(null), "flat");
  assert.equal(P.changeTone(-2), "down");
  assert.equal(P.changeTone(0.01), "flat");
});

test("wiring: phone list under md only, desktop grid kept, featured pinned without a rank, bottom bar on real pages", () => {
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /<PhoneBoard className="md:hidden"/);
  assert.match(grid, /phone !== true && <div className=\{clsx\(SP_SECTIONS, "max-md:hidden"\)\} data-market-desktop>/);
  const ui = read("components/starknet/PhoneBoard.tsx");
  // owner 2026-12-19: the featured tokens sit side by side on every device, so the phone shows the same lit strip
  // (PinnedFeatured: one row, up to three cards, no rank number) instead of full-width rows.
  assert.match(ui, /data-phone-pins>[\s\S]{0,200}<PinnedFeatured items=\{pins\}/, "the phone shows the featured strip");
  const strip = read("components/starknet/PinnedFeatured.tsx");
  assert.match(strip, /gridTemplateColumns: `repeat\(\$\{shown\.length\}, minmax\(0, 1fr\)\)`/, "one row at every width");
  assert.match(strip, /PINNED_COLS_MAX = 3/);
  assert.doesNotMatch(strip, /grid-cols-1|sm:grid-cols-2/, "never wraps to a second line");
  assert.doesNotMatch(strip, /data-side-rank|\{rank\}/, "a promotion takes no rank");
  assert.match(ui, /\{FEATURED_TAG\}/);
  assert.match(ui, /fmtPrice\(price\)/, "the site's small-number format");
  assert.match(ui, /PHONE_PAGE/);
  assert.doesNotMatch(ui, /fetch\(/, "no request of its own: the board MarketGrid polls");
  const nav = read("components/starknet/PhoneNav.tsx");
  assert.ok(nav.includes(`href="/starknet/rewards"`), "earn"); assert.ok(!nav.includes("/starknet/bundle"), "bundle stays in Tools"); for (const l of ["Discover", "Swap", "Launch", "Bridge", "Earn"]) assert.ok(nav.includes(l), l);
  for (const p of ["bundle", "rewards"]) assert.ok(readFileSync(fileURLToPath(new URL(`../app/(site)/starknet/${p}/page.tsx`, import.meta.url))), p);
  assert.match(nav, /safe-area-inset-bottom/);
  assert.match(nav, /md:hidden/);
  assert.match(read("app/globals.css"), /body:has\(#sp-phonenav\) \{ padding-bottom: calc\(68px \+ env\(safe-area-inset-bottom\)\); \}/);
  for (const s of [ui, nav, read("lib/starknet/phoneBoard.ts")]) {
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(s, /UniPad|Pad|Launchy/i);
    assert.doesNotMatch(s, /text-\[(?:[0-9]|10)(?:\.\d+)?px\]/, "no text under 11 px");
  }
});

test("Bundle sits in Tools only: a card in the Tools tab, not in the More menu or the phone bar (owner 2026-12-12)", () => {
  const page = readFileSync(fileURLToPath(new URL("../app/(site)/starknet/page.tsx", import.meta.url)), "utf8");
  assert.match(page, /tab === "tools" && <><Link prefetch=\{false\} href="\/starknet\/bundle"[^\n]*data-tools-bundle/);
  assert.equal((page.match(/href="\/starknet\/bundle"/g) || []).length, 1);
  assert.match(page, /Earn: rewards and referrals/);
});
