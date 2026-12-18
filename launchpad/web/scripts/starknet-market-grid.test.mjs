// STARKPad's market grid (owner 2026-12-07: coins in squares, 3 big slots for STARKPad launches): featured selection,
// filters and sorts, and an ATH that reads "-" when no history was recorded. lib/starknet/marketGrid.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const G = await import("../lib/starknet/marketGrid.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NOW = 1_900_000_000_000;
const row = (token, o = {}) => ({ token, symbol: token.toUpperCase(), name: `Name ${token}`, quoteSymbol: "STRK", source: "launchy", priceUsd: 1, ch5m: null, ch1h: null, ch6h: null, ch24h: null, volUsd: null, liqUsd: null, mcapUsd: null, txns: null, holders: null, createdAt: NOW - 86_400_000, lastTradeAt: null, ...o });
const items = (rows, extra = {}) => G.marketItems({ rows, ...extra });

const SP = G.STARKPAD_TOKEN_ADDR;
const tail = (f) => f.slice(1).map((i) => i.token);

test("featured slot 1 is always $STARKPAD (from the board, else its stub); then STARKPad launches, at most 3, fewer when fewer exist", () => {
  const rows = [
    row("0xa1", { volUsd: 99_999, mcapUsd: 5 }), // another pad: never featured
    row("0xb1", { source: "starkpad", volUsd: 50, mcapUsd: 900 }),
    row("0xb2", { source: "starkpad", volUsd: 5_000, mcapUsd: 900 }),
    row("0xb3", { source: "starkpad", volUsd: null }),
    row("0xb4", { source: "starkpad", volUsd: 10, mcapUsd: 900 }),
    row("0xb5", { source: "starkpad", volUsd: 1e6, mcapUsd: 9e6, lpLock: "not-effective" }), // flagged: never featured
    row(SP, { source: "featured", volUsd: 1e7, mcapUsd: 2e6 }),
  ];
  const vetted = new Set(["0xb4"]);
  assert.equal(G.FEATURED_MAX, 1, "owner: Featured is $STARKPAD only");
  assert.deepEqual(G.pickFeatured(items(rows, { isVetted: (t) => vetted.has(t) })).map((i) => i.token), [SP]);
  const f = G.pickFeatured(items(rows, { isVetted: (t) => vetted.has(t) }), { max: 3 });
  assert.equal(f.length, 3);
  assert.equal(f[0].token, SP);
  assert.equal(f[0].mcapUsd, 2e6, "the board's own $STARKPAD row, with its numbers");
  assert.deepEqual(tail(f), ["0xb4", "0xb2"], "with data, then vetted, then 24h volume");
  // $STARKPAD not on the board: its stub (every figure "-", filled from its terminal answer), still slot 1
  const g = G.pickFeatured(items(rows.slice(0, 6)));
  assert.equal(g[0].token, SP);
  assert.equal(g[0].mcapUsd, null);
  assert.equal(G.pickFeatured(items([row("0xa2")])).length, 1, "no launches: $STARKPAD alone, no placeholders");
  assert.deepEqual(tail(G.pickFeatured(items([row("0xc1", { source: "starkpad" })]), { max: 3 })), ["0xc1"]);
  // flagged (look-alike / failed token check) never featured
  assert.ok(!tail(G.pickFeatured(items(rows), { max: 3, flagged: (i) => i.token === "0xb2" })).includes("0xb2"));
  // curve launches are STARKPad launches too
  const c = G.pickFeatured(items([], { curve: [{ token: "0xd1", name: "C", symbol: "C", createdAt: 1_800_000_000, progress: 0.4, mcapUsd: 9000, migrated: false }], curveStrkUsd: 0.1 }), { max: 3 });
  assert.equal(c[1].token, "0xd1");
  assert.equal(c[1].curvePct, 40);
});

test("featured prefers launches with data: an all-'-' launch never beats one with market cap and volume, even vetted", () => {
  const rows = [
    row("0xe1", { source: "starkpad" }), // all "-", vetted
    row("0xe2", { source: "starkpad", mcapUsd: 1200, volUsd: 3 }),
    row("0xe3", { source: "starkpad", mcapUsd: 800, volUsd: 0 }),
  ];
  const f = G.pickFeatured(items(rows, { isVetted: (t) => t === "0xe1" }), { max: 3 });
  assert.deepEqual(tail(f), ["0xe2", "0xe3"]);
  // the terminal answer fills what the board left unknown, then it ranks with data
  const [e1] = items(rows.slice(0, 1));
  const term = { stats: { mcapUsd: 50_000, change: { h24: 12.5 }, vol: { h24: 900 }, buys: { h24: 4 }, sells: { h24: 1 } }, holders: { status: "ok", count: 77 }, trades: [{ time: 1, priceUsd: 2 }, { time: 2, priceUsd: 4 }, { time: 3, priceUsd: 1 }] };
  const x = G.enrichItem(e1, term);
  assert.deepEqual([x.mcapUsd, x.ch24h, x.volUsd, x.txns, x.holders, x.athPct, x.athMcapUsd], [50_000, 12.5, 900, 5, 77, 25, 200_000]);
  assert.ok(G.hasData(x));
  assert.equal(G.enrichItem(e1, { partial: true, stats: term.stats }), e1, "a partial answer changes nothing");
  assert.equal(G.enrichItem(e1, { holders: { status: "unavailable", count: 0 } }).holders, null, "unread holders stay -");
  const kept = G.enrichItem({ ...e1, mcapUsd: 10 }, term);
  assert.equal(kept.mcapUsd, 10, "a known board figure is kept");
  assert.deepEqual(G.featuredCandidates(items(rows), 5).slice(0, 2), [SP, "0xe2"]);
});

test("trending strip: the top 10 by the trending sort, flagged and not-effectively-locked left out", () => {
  const rows = Array.from({ length: 14 }, (_, n) => row("0x" + (0x100 + n).toString(16), { volUsd: 1000 * (n + 1), txns: n, lastTradeAt: NOW / 1000 - 60 }));
  rows.push(row("0x999", { source: "starkpad", volUsd: 1e9, txns: 999, lastTradeAt: NOW / 1000, lpLock: "not-effective" }));
  const t = G.trendingTop(items(rows), G.TRENDING_TOP, (i) => i.token === "0x10d", NOW);
  assert.equal(G.TRENDING_TOP, 10);
  assert.equal(t.length, 10);
  assert.equal(t[0].token, "0x10c", "busiest first (0x10d is flagged)");
  assert.ok(!t.some((i) => i.token === "0x999" || i.token === "0x10d"));
  assert.equal(G.trendingTop(items(rows.slice(0, 3)), 10, undefined, NOW).length, 3);
});

test("TEK gate: unlocked only by the server's signed holder answer (full); the public teaser never; the callout reads the bar", () => {
  assert.equal(G.tekUnlocked(null), false);
  assert.equal(G.tekUnlocked({ access: "none" }), false, "public teaser");
  assert.equal(G.tekUnlocked({ access: "below" }), false);
  assert.equal(G.tekUnlocked({ access: "holder", full: { vetted: [], soon: [] } }), true);
  // the whitelist callout's numbers (owner 2026-12-10: "a highlight on the 0.25% of supply to get the whitelist"): scripts/starknet-tek.test.mjs
  assert.equal(G.tekWhitelist({ minBps: 25, thresholdTokens: "2,500,000" }).text, "Hold 0.25% of the $STARKPAD supply (2,500,000) to get the TEK whitelist");
  const ui = read("components/starknet/TekVettedSection.tsx");
  const panel = read("components/starknet/TekSoonPanel.tsx");
  // the same gate as TekSoonPanel: the public poll, then the signed, address-bound read
  for (const re of [/usePoll<Answer>\(withBase\("\/api\/starknet\/tek"\), \{ every: 300_000 \}\)/, /fetch\(withBase\(`\/api\/starknet\/tek\?address=\$\{address\}`\), \{ cache: "no-store", headers: \{ "x-sn-cond-auth": header \} \}\)/, /const header = await ensureSnAuth\(conn, address\);/]) {
    assert.match(ui, re); assert.match(panel, re);
  }
  assert.match(ui, /const full = tekUnlocked\(mine\) \? mine!\.full! : null;/, "only the signed answer, never the public one");
  assert.match(ui, /const wl = tekWhitelist\(teaser\);/);
  assert.match(ui, /data-tek-pct>\{wl\.pct\}<\/strong> of the \$STARKPAD supply \(<span className="num" data-tek-bar>\{wl\.tokens\}<\/span>\) to get the TEK whitelist/);
  assert.match(ui, /data-tek-buy>Buy \$STARKPAD<\/Link>/);
  assert.match(ui, /data-upcoming>Upcoming<\/span>[\s\S]*dash\(s\.expected\)/);
  assert.match(ui, /<VetBadges vetted r=/);
  // owner 2026-12-08: TEK is one slot of the featured row (after the launches block), blurred while locked, with its title on it
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /<FeaturedSide rows=\{rows\} curve=\{curve\}[^\n]*\n\s*<TekVettedSection \/>\n\s*<\/div>\n\s*<\/section>/, "the featured row's last slot");
  assert.equal((grid.match(/<TekVettedSection \/>/g) ?? []).length, 1, "one TEK surface on Discover's top");
  assert.ok(grid.indexOf("{view === \"grid\" && featuredBlock}") < grid.indexOf("data-market-toolbar"));
  assert.match(ui, />STARKs Ecosystem<\/h3>/, "the title the owner asked for (2026-12-11)");
  assert.match(ui, /<h3 id="mk-tek" title="Projects reviewed by the STARKPad team, including upcoming ones"/);
  assert.match(ui, /\{!full && <TekBackdrop \/>\}/, "the backdrop only while locked");
  const blur = ui.slice(ui.indexOf("function TekBackdrop()"), ui.indexOf("/** A project's own links"));
  assert.match(blur, /<div aria-hidden className="pointer-events-none absolute inset-0 select-none" data-tek-backdrop>/, "decorative: hidden from assistive tech, never clickable");
  assert.match(blur, /s\.dots/);
  assert.doesNotMatch(blur, /full\.|\{full|teaser|\.name|\.symbol|\.logo|TokenAvatar|\{dash\(/, "a dot grid and glows only: no project data is rendered");
  // owner 2026-12-08: "make starkperps blury in main page with Vetted and SAFU symbols .. make something creative there";
  // owner 2026-12-10: STARKPerps listed for everyone, sharp, with its site, X and presentation (scripts/starknet-tek.test.mjs)
  const show = ui.slice(ui.indexOf("/** STARKPerps, the vetted project"), ui.indexOf("/** The locked slot's backdrop"));
  assert.ok(show.length > 1000, "STARKPerps' entry is there");
  assert.match(ui, /<UpcomingBanner \/>\s*<div className="mt-auto [^\n]*data-tek-locked>/, "locked: the upcoming-listing banner sits above the gate (owner 2026-12-13, in STARKPerps' place)");
  assert.match(ui, /<UpcomingBanner \/><div className="-mx-1 px-1 lg:h-\[168px\] lg:overflow-y-auto" data-tek-list><TekCards full=\{full\} \/><\/div>/, "a signed holder sees the upcoming banner above the list");
  // (the film carries STARKPerps' own lockup: no second one is laid over it)
  assert.match(show, /aria-label=\{`Watch the STARKPerps presentation /);
  assert.doesNotMatch(show, /blur-\[/, "nothing blurred any more");
    assert.match(show, /\{ k: "vetted", label: "Vetted", [^\n]*Icon: ShieldCheck/); assert.match(show, /\{ k: "safu", label: "SAFU", [^\n]*Icon: ShieldLock/);
  assert.match(show, /data-tek-seal=\{k\}/);
  assert.match(show, /data-tek-showcase="open"/); assert.match(show, /site: "https:\/\/starkperps\.xyz",/);
  // owner 2026-12-10: the presentation as a film banner (its loop and still sit in /starkpad/, which starkpad.fun serves)
  assert.match(show, /data-tek-banner/); assert.match(show, /preview: "\/starkpad\/starkperps-presentation-banner-full\.mp4",/); assert.match(show, /previewPoster: "\/starkpad\/starkperps-presentation-banner-full-poster\.webp",/);
  for (const f of ["starkperps-presentation-banner-full.mp4", "starkperps-presentation-banner-full-poster.webp"]) assert.ok(existsSync(new URL(`../public/starkpad/${f}`, import.meta.url)), f);
  assert.equal((show.match(/href=\{PERPS\.site\}/g) ?? []).length, 2, "its site: in the entry and under the video");
  // (the banner film's file name has "full." in it: the file, not the signed answer)
  assert.doesNotMatch(show.replace(/starkperps-presentation-banner-full[^"]*/g, ""), /full\.|\{full|teaser|TokenAvatar|\{dash\(|dangerouslySetInnerHTML/, "a static brand file, never gated data");
  const lockup = read("public/starkpad/starkperps-lockup.svg");
  assert.match(lockup, /^<svg /); assert.doesNotMatch(lockup, /<script|onload=|href=|<foreignObject|<image/i, "an inert drawing");
  const css = read("app/globals.css");
  assert.match(css, /\.sp-tek-sheen \{[^}]*animation: sp-tek-sheen 6\.5s ease-in-out infinite; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.sp-tek-sheen \{ display: none; animation: none; \} \}/);
  assert.match(read("components/icons.tsx"), /export const ShieldLock = /);
  assert.match(ui, /lg:min-h-\[392px\] lg:\[@media\(pointer:coarse\)\]:min-h-\[404px\] p-5 sm:p-6 lg:p-5 xl:p-6" data-market-tek>/, "from lg up the slot is as tall as its film banner (the old height is its floor; 20 px padding on narrow desktops)");
  assert.match(ui, /md:col-span-2 lg:col-span-1/, "a full row on tablets, the third slot on desktop");
});

test("flashes: only changes after mount; buys, big buys (>= $500 of new volume) and sells; capped at 6", () => {
  const base = Array.from({ length: 10 }, (_, n) => row("0x" + (0x300 + n).toString(16), { volUsd: 100, txns: 1, lastTradeAt: 1000, mcapUsd: 1000 }));
  const before = items(base);
  assert.equal(G.flashDiff(null, before).size, 0, "first render: nothing flashes");
  const prev = new Map(before.map((i) => [G.tokenKey(i.token), G.flashSnap(i)]));
  assert.equal(G.flashDiff(prev, before).size, 0, "no change: nothing");
  const next = items(base.map((r, n) => n === 0 ? { ...r, volUsd: 900, txns: 2, mcapUsd: 1100 } // big buy
    : n === 1 ? { ...r, txns: 2, lastTradeAt: 1001, mcapUsd: 1010 } // buy
    : n === 2 ? { ...r, txns: 2, mcapUsd: 900 } // sell
    : n === 3 ? { ...r, mcapUsd: 1200 } // price up from a buy
    : r));
  const d = G.flashDiff(prev, [...next, row("0xnew", { volUsd: 5e6 })].map((x) => x.token ? x : x));
  assert.equal(d.get(G.tokenKey("0x300")), "big");
  assert.equal(d.get(G.tokenKey("0x301")), "buy");
  assert.equal(d.get(G.tokenKey("0x302")), "sell");
  assert.equal(d.get(G.tokenKey("0x303")), "buy");
  assert.equal(d.size, 4, "untouched and never-seen tokens don't flash");
  // cap: 9 changed, 6 flash, big buys first, then buys, sells last
  // (a buy needs its price rise since the 2026-12-10 review: new activity on an unchanged market cap flashes nothing)
  const many = items(base.map((r, n) => n === 9 ? r : n < 2 ? { ...r, txns: 2, mcapUsd: 900 } : n === 8 ? { ...r, volUsd: 5000, mcapUsd: 1300 } : { ...r, txns: 5, mcapUsd: 1100 }));
  const c = G.flashDiff(prev, many);
  assert.equal(G.FLASH_MAX, 6);
  assert.equal(c.size, 6);
  assert.equal(c.get(G.tokenKey("0x308")), "big");
  assert.ok(![...c.values()].includes("sell"), "sells give way first");
  assert.deepEqual(G.FLASH_MS, { buy: 1000, big: 3000, sell: 1000 });
  const css = read("app/globals.css");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-sp-flash\] \{ animation: none !important; \}/);
  assert.doesNotMatch(css.slice(css.indexOf("[data-sp-flash]"), css.indexOf("sp-flash-shake {")), /\b(width|height|margin|padding|top|left):/, "transform and opacity only");
});

test("wide screens: /starknet containers ~1760 px at 1920 and 2200 at 2560 (no change under 1440); 6 / 7 cards a row", () => {
  const css = read("app/globals.css");
  assert.match(css, /@media \(min-width: 1440px\) \{\s*body:has\(\[data-sp-wide\]\) \.max-w-7xl \{ max-width: min\(2200px, calc\(100vw - 160px\)\); \}/);
  const w = (vw) => vw < 1440 ? 1280 : Math.min(2200, vw - 160);
  assert.deepEqual([w(1920), w(2560), w(1024)], [1760, 2200, 1280]);
  assert.match(read("app/(site)/starknet/layout.tsx"), /<span hidden data-sp-wide \/>/);
  assert.match(read("app/(site)/starknet/page.tsx"), /max-w-\[1080px\] min-\[1440px\]:max-w-none/);
  assert.match(read("components/starknet/MarketGrid.tsx"), /xl:grid-cols-4 min-\[1440px\]:grid-cols-5 min-\[1920px\]:grid-cols-6 min-\[2560px\]:grid-cols-7/);
});

test("grid: featured left out, quote / status / section filters, search by name, ticker or address", () => {
  const rows = [
    row("0x0a1", { volUsd: 10 }), row("0x0a2", { quoteSymbol: "ETH" }), row("0x0a3", { quoteSymbol: "USDC" }),
    row("0x0b1", { source: "starkpad" }), row("0x0b2", { source: "starkpad" }),
  ];
  const all = items(rows, { isVetted: (t) => t === "0x0b1", utility: new Set(["0xb2"]), curve: [{ token: "0x0c1", name: "Curvy", symbol: "CRV", createdAt: 1, progress: 0.2, mcapUsd: 100, migrated: false }] });
  assert.deepEqual(G.quoteChips(all), ["all", "STRK", "ETH", "USDC"]);
  const ids = (o) => G.gridView(all, o, NOW).map((i) => i.token).sort();
  assert.deepEqual(ids({ exclude: new Set(["0xb1"]) }).includes("0x0b1"), false, "featured not repeated (any felt spelling)");
  assert.deepEqual(ids({ quote: "eth" }), ["0x0a2"]);
  assert.deepEqual(ids({ status: "curve" }), ["0x0c1"]);
  assert.deepEqual(ids({ status: "vetted" }), ["0x0b1"]);
  assert.ok(!ids({ status: "pool" }).includes("0x0c1"));
  assert.deepEqual(ids({ section: "utility" }), ["0x0b1", "0x0b2"], "vetted or utility-kind STARKPad launches");
  assert.ok(!ids({ section: "memes" }).includes("0x0b1") && ids({ section: "memes" }).includes("0x0a1"));
  assert.deepEqual(ids({ section: "starkpad" }), ["0x0b1", "0x0b2", "0x0c1"]);
  assert.deepEqual(ids({ section: "watchlist", watch: new Set(["0xa3"]) }), ["0x0a3"]);
  assert.deepEqual(ids({ q: "$curv" }), ["0x0c1"]);
  assert.deepEqual(ids({ q: "0x00a2" }), ["0x0a2"], "address search, any leading zeros");
});

test("sorts: unknown last either way; trending = on-chain activity (lib/starknet/trendingScore.ts), NO featured boost (owner 2026-12-12: pinned, not ranked) and a not-effectively-locked launch last", () => {
  const rows = [
    row("0x1", { mcapUsd: 500, ch24h: -3, volUsd: 10, createdAt: NOW - 3_000 }),
    row("0x2", { mcapUsd: null, ch24h: null, volUsd: null, createdAt: 0 }),
    row("0x3", { mcapUsd: 9000, ch24h: 40, volUsd: 50_000, txns: 30, lastTradeAt: NOW / 1000 - 60, createdAt: NOW - 9_000 }),
    row("0x4", { source: "featured", volUsd: 1 }),
    row("0x5", { source: "starkpad", volUsd: 1e9, txns: 999, lastTradeAt: NOW / 1000, lpLock: "not-effective" }),
  ];
  const all = items(rows);
  const by = (sort) => G.gridView(all, { sort }, NOW).map((i) => i.token);
  assert.deepEqual(by("mcap").slice(0, 2), ["0x3", "0x1"]);
  assert.equal(by("mcap").indexOf("0x2") > by("mcap").indexOf("0x1"), true);
  assert.deepEqual(by("ch24h").slice(0, 2), ["0x3", "0x1"]);
  assert.equal(by("new")[0], "0x1");
  assert.equal(by("new").at(-1), "0x2", "unknown age last");
  assert.equal(by("vol")[0], "0x5");
  const t = by("trending");
  assert.equal(t[0], "0x3", "the busiest token first; the featured token is not boosted");
  assert.ok(t.indexOf("0x4") > 0, "the featured token ranks on its own activity");
  assert.equal(t.at(-1), "0x5");
});

test("ATH: from the recorded history only; unknown (no or one-point history, STARKPad launch, curve) is null and the bar reads -", () => {
  assert.equal(G.recordedAth(null), null);
  assert.equal(G.recordedAth([[1, 2]]), null, "a cut spark is not a history");
  assert.equal(G.recordedAth([[1, 0], [2, 0]]), null);
  const a = G.recordedAth([[1, 1], [2, 4], [3, 2]], 1000);
  assert.equal(a.pct, 50);
  assert.equal(a.athMcapUsd, 2000);
  assert.equal(G.recordedAth([[1, 1], [2, 3]]).pct, 100);
  const sparks = { "0xe1": [[1, 1], [2, 4], [3, 1]], "0xe2": [[3, 1]] };
  const all = items([row("0xe1", { mcapUsd: 10 }), row("0xe2"), row("0xe3", { source: "starkpad", mcapUsd: 99 })], { sparkOf: (t) => sparks[t] });
  const [e1, e2, e3] = all;
  assert.deepEqual(G.cardBar(e1), { kind: "ath", pct: 25, label: "25% of ATH" });
  assert.equal(e1.athMcapUsd, 40);
  for (const x of [e2, e3]) {
    assert.equal(x.athPct, null);
    assert.equal(x.athMcapUsd, null);
    assert.deepEqual(G.cardBar(x), { kind: "ath", pct: null, label: "-" });
  }
  const cv = items([], { curve: [{ token: "0xf9", name: "C", symbol: "C", createdAt: 1, progress: 0.123, mcapUsd: 0, migrated: false }] })[0];
  assert.equal(cv.mcapUsd, null, "no STRK price: no curve market cap");
  const cb = G.cardBar(cv);
  assert.equal(cb.kind, "curve");
  assert.ok(Math.abs(cb.pct - 12.3) < 1e-9);
  assert.equal(cb.label, "12% to graduation");
});

test("UI: featured above a responsive 5-wide grid, toolbar, grid/list remembered, paged, flags kept, no competitor or emoji", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  assert.match(ui, /grid-cols-1 gap-4 lg:gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 min-\[1440px\]:grid-cols-5/);
  assert.match(ui, /localStorage\.setItem\(VIEW_KEY, v\)/);
  assert.match(ui, /import \{ useWatchlist \} from "@\/lib\/client\/watchlist"/); // the one watchlist store (board + token pages)
  assert.match(read("lib/client/watchlist.ts"), /localStorage\.setItem\(WATCH_KEY/);
  assert.match(ui, /list\.slice\(0, preview \?\? shown\)/);
  assert.match(ui, /\{qExt === undefined && <TokenSearch rows=\{rows\}/, "its own box only where the page has no search bar");
  assert.match(ui, /<LookalikePill r=\{r\} \/>\s*<EcosystemPill token=\{i\.token\} \/>\s*<LockPill lock=\{i\.lpLock\} \/>\s*<VetBadges /);
  assert.match(ui, /\{ k: "tek", label: "STARKs Ecosystem", icon: <Lock size=\{14\} \/> \}/);
  assert.match(ui, /h-\[392px\]/); assert.match(ui, /h-\[340px\]/); // reserved heights: nothing jumps while loading
  assert.match(read("app/(site)/starknet/page.tsx"), /<MarketGrid data=\{board\.data \?\? null\} preview=\{10\}/);
  for (const s of [ui, read("lib/starknet/marketGrid.ts")]) {
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(s, /Pad/);
  }
});

test("roomy cards (owner: bigger, polished): big logo, name + $TICKER / quote, star; big mcap + 24h; Recorded ATH bar; Vol 24h / Holders; address + age", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  const body = ui.slice(ui.indexOf("function CardBody("), ui.indexOf("function GridCard("));
  assert.match(body, /const logo = big \? 56 : 44;/);
  assert.match(body, /<\/span>\n    <span className="mt-3 flex max-h-\[44px\] min-h-\[20px\] min-w-0 shrink-0 flex-wrap items-center gap-1\.5 overflow-hidden" data-card-flags><Flags /, "badges on their own full-width row (they wrap, never clip beside the logo)");
  assert.match(body, /\$\{i\.symbol \|\| "-"\}<\/bdi>\{i\.quoteSymbol \?/);
  assert.match(body, /<Stat k="Vol 24h" v=\{usd\(i\.volUsd\)\}[\s\S]*<Stat k="Holders" v=\{i\.holders === null \? "-"/);
  assert.match(body, /border-t border-white\/\[0\.07\]/, "divider above the two columns");
  assert.match(ui, /"Recorded ATH"/);
  const card = ui.slice(ui.indexOf("function GridCard("));
  assert.match(card, /h-\[340px\]/);
  assert.match(card, /\[@media\(pointer:coarse\)\]:h-11 \[@media\(pointer:coarse\)\]:w-11/, "the star keeps a 44 px target on touch");
  assert.match(card, /shortAddr\(i\.token\)[\s\S]*ageOf\(i\.createdAt\)/);
  assert.match(ui, /const CARD_SHELL = "[^"]*hover:-translate-y-0\.5[^"]*hover:shadow-/, "hover lift + shadow");
  // calm pass (owner 2026-12-08 "easy on eyes"): neutral surface, no coral gradient or glow on the shell; a price line; a thin bar
  assert.doesNotMatch(ui.match(/const CARD_SHELL = "[^"]*"/)[0], /EC796B|gradient/);
  assert.match(body, /<SparkArea pts=\{spark\} tone=\{sparkTone\(i\.ch24h\)\}/, "the line's colour follows the 24 h change beside it");
  assert.match(ui, /big \? "h-1\.5" : "h-1"/, "a thin ATH bar");
  assert.match(ui, /const sparkFor = \(t: string\)[^\n]*sparks\.get\(k\)[^\n]*sparkStore\.get\(k\)/, "recorded history only");
  assert.match(ui, /<FeaturedCard [^\n]*spark=\{featuredSpark\(i\.token\)\} \/>/);
  assert.match(ui, /<GridCard [^\n]*spark=\{sparkOf\(i\.token\)\} \/>/);
  // the featured card lives in its own file since the live pass (owner 2026-12-10; scripts/starkpad-featured-live.test.mjs)
  const feat = read("components/starknet/FeaturedCard.tsx");
  assert.match(feat, /h-\[392px\]/);
  assert.match(feat, /<HeroSpark pts=\{spark\} tone=\{sparkTone\(i\.ch24h\)\}/);
  assert.match(feat, />Buy<ArrowRight [^\n]*<\/Link>/);
  for (const s of [ui, feat]) assert.match(s, /data-sp-flash=\{flash === "big" \? flash : undefined\} data-sp-trade=\{trade\}/, "every trade flashes (data-sp-trade); the big-buy pulse stays");
});

test("trending bar: one site-wide ticker at the very top of STARKPad pages (top 10), none inside Discover", () => {
  const lay = read("app/(site)/layout.tsx");
  assert.ok(lay.indexOf("<StarkpadTrendingBar />") > 0 && lay.indexOf("<StarkpadTrendingBar />") < lay.indexOf("<Nav />"), "above the nav (owner: moving, in the top)");
  const bar = read("components/starknet/StarkpadTrendingBar.tsx");
  assert.match(bar, /const on = useStarkpadActive\(\);/);
  assert.match(bar, /trendingTop\(items, TRENDING_TOP, flagged\)/);
  assert.doesNotMatch(bar, /requestAnimationFrame|scrollLeft|setInterval/, "moved by CSS only (scripts/sn-trending-ticker.test.mjs)");
  // Discover: the page's own polled board (one shared store, never a second request). Every other STARKPad page (token,
  // docs, terms): the bar's small cut of the same answer (2026-12-08 speed pass; scripts/starkpad-speed-bar.test.mjs).
  assert.match(bar, /export const TRENDING_BOARD_URL = "\/api\/starknet\/launches\?live=1&r=0";/);
  assert.match(read("components/starknet/useBoard.ts"), /withBase\(`\/api\/starknet\/launches\?live=1&r=\$\{refreshKey\}`\), \{ every: 30_000, persist: true \}/, "the same polled store as the page");
  assert.match(bar, /export const TRENDING_BAR_URL = "\/api\/starknet\/launches\?live=1&bar=1";/);
  assert.match(bar, /const isDiscoverPath = \(path: string\) => \/\^\\\/starknet\\\/\?\$\/\.test\(path\);/, "Discover by its path, as its EarlyFetch");
  assert.match(bar, /usePoll<BarBoard>\(on \? withBase\(discover \? TRENDING_BOARD_URL : TRENDING_BAR_URL\) : null, \{ every: 30_000, persist: true, enabled: on \}\)/, "one request per page: the shared board on Discover, the cut elsewhere");
  assert.match(bar, /\{p !== null && p > 0 \? `\$\$\{fmtPrice\(p\)\}` : "-"\}/, "price; unknown \"-\"");
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.doesNotMatch(grid, /TrendingStrip|trendingTop|data-market-trending/);
});

test("one search on Discover: the page's top bar drives the grid (and the list views); no second box", () => {
  const page = read("app/(site)/starknet/page.tsx");
  assert.equal((page.match(/<TerminalSearch /g) ?? []).length, 1);
  assert.match(page, /<TerminalSearch prefer="starknet" size="lg" className="mb-6 w-full md:mb-8" local=\{searchLocal\} onQuery=\{setSearchQ\} placeholder=\{phone \? PHONE_SEARCH_PLACEHOLDER : undefined\} \/>/);
  assert.match(page, /tab === "board" && <><MarketGrid data=\{board\.data \?\? null\} error=\{!!board\.error\} q=\{searchQ\} \/>/);
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /\{qExt === undefined && <TokenSearch /);
  assert.match(grid, /<TerminalBoard data=\{data\} error=\{error\} q=\{qExt\} \/>/);
  const tb = read("components/starknet/TerminalBoard.tsx");
  assert.match(tb, /\{qExt === undefined && <TokenSearch /);
  assert.match(tb, /<LaunchBoard data=\{data\} error=\{error\} q=\{qExt\} \/>/);
  assert.match(read("components/starknet/LaunchBoard.tsx"), /\{qExt === undefined && <TokenSearch /);
});

test("touch: Buy, quote chips, sections, Grid/List and the selects reach 44 px on touch screens only; the toolbar wraps", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  assert.ok((ui.match(/\[@media\(pointer:coarse\)\]:min-h-\[44px\]/g) ?? []).length >= 5);
  assert.match(read("components/SpSelect.tsx"), /min-h-\[36px\] px-3 text-xs \[@media\(pointer:coarse\)\]:min-h-\[44px\]/, "the Status / Sort dropdowns");
  const feat = read("components/starknet/FeaturedCard.tsx");
  assert.match(feat, />Buy<ArrowRight [^\n]*\[@media\(pointer:coarse\)\]:min-h-\[44px\]|\[@media\(pointer:coarse\)\]:min-h-\[44px\][^\n]*>Buy<ArrowRight /);
  for (const s of [ui, feat]) assert.match(s, /\[@media\(pointer:coarse\)\]:h-\[404px\]/, "the featured card (and its skeleton) grow with the 44 px Buy");
  assert.match(read("components/starknet/spScale.ts"), /export const SP_TOOLBAR = "flex flex-wrap items-center /);
  assert.match(ui, /<div className=\{SP_TOOLBAR\}>/);
});

test("TEK pair copy: one line in both TEK surfaces (locked or not) and a chip on TEK cards; no price or return promise", () => {
  assert.equal(G.TEK_PAIR_NOTE, "TEK listings launch with a $STARKPAD liquidity pair: every TEK trade routes through $STARKPAD.");
  assert.equal(G.TEK_PAIR_SHORT, "TEK listings launch paired with $STARKPAD.", "the fixed-height slot's short line");
  for (const t of [G.TEK_PAIR_NOTE, G.TEK_PAIR_SHORT]) assert.doesNotMatch(t, /pump|price|return|profit|moon|up\b/i);
  assert.match(read("components/starknet/TekSoonPanel.tsx"), /<\/header>\s*<p [^>]*data-tek-pair>\{TEK_PAIR_NOTE\}<\/p>/, "TekSoonPanel: right under the header, before the gate");
  assert.match(read("components/starknet/TekVettedSection.tsx"), /<\/header>\s*<p [^>]*title=\{TEK_PAIR_NOTE\} data-tek-pair>\{TEK_PAIR_SHORT\}<\/p>/, "TEK slot: the short line, the full one as its tooltip");
  assert.equal((read("components/starknet/TekVettedSection.tsx").match(/<PairChip \/>/g) ?? []).length, 3, "the two TEK card kinds and the upcoming banner");
});

test("breathing room (owner: things look really tight): one spacing scale on Discover, featured, TEK and the trending strip", () => {
  const sc = read("components/starknet/spScale.ts");
  assert.match(sc, /export const SP_SECTIONS = "space-y-6 md:space-y-10";/, "24 px on phones, 40 px on desktop");
  assert.match(sc, /export const SP_GRID_GAP = "gap-4 lg:gap-5";/, "16 / 20 px grid gaps");
  assert.match(sc, /export const SP_TITLE = "mb-4 font-display text-\[18px\]/);
  const ui = read("components/starknet/MarketGrid.tsx");
  assert.match(ui, /<div className=\{SP_SECTIONS\} data-market-grid>/);
  assert.match(ui, /<h3 className=\{SP_TITLE\}>Featured<\/h3>/);
  assert.match(ui, /className=\{clsx\(CARD_SHELL, "p-5"\)\}/, "grid cards: 20 px padding");
  assert.match(read("components/starknet/FeaturedCard.tsx"), /absolute inset-px flex flex-col overflow-hidden rounded-\[15px\] bg-\[#111130\] p-5 sm:p-6"/, "featured: 20 / 24 px");
  assert.match(read("components/starknet/StarkpadTrendingBar.tsx"), /mx-auto flex h-12 max-w-7xl items-center gap-3/, "a 48 px strip");
  assert.match(read("components/starknet/TekVettedSection.tsx"), /p-5 sm:p-6 lg:p-5 xl:p-6" data-market-tek/);
});

test("no overtext: counts and short titles only, explanations in tooltips", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  assert.doesNotMatch(ui, /" · ranked by on-chain activity only/);
  assert.match(ui, /data-market-count><span>\{list \? `\$\{list\.length\} tokens` : "-"\}<\/span>\{sort === "trending" && <TrendingHow text=\{TRENDING_HOW\} \/>\}/);
  const tek = read("components/starknet/TekVettedSection.tsx");
  assert.doesNotMatch(tek, /<span[^>]*>Projects reviewed by the STARKPad team, including upcoming ones<\/span>/);
  assert.doesNotMatch(tek, /line-clamp-2/, "TEK cards: no description sentences (they are tooltips)");
  const page = read("app/(site)/starknet/page.tsx");
  assert.doesNotMatch(page, /data-tagline|One transaction, liquidity locked forever\. Bridge in from \{chainsLabel\} chains\.<\/p>/);
});

test("price line: recorded points only, in time order, thinned; fewer than two is no line; tone from the 24 h change", async () => {
  const S = await import("../lib/starknet/sparkPath.ts");
  assert.equal(S.sparkPoints(null), null); assert.equal(S.sparkPoints([]), null); assert.equal(S.sparkPoints([[1, 5]]), null);
  assert.equal(S.sparkPoints([[1, 0], [2, NaN], [3, 7]]), null, "zero and NaN prices are not points");
  assert.deepEqual(S.sparkPoints([[3, 2], [1, 1], [2, 4]]), [[1, 1], [2, 4], [3, 2]], "time order");
  const long = Array.from({ length: 500 }, (_, k) => [k, 1 + (k % 7)]);
  const thin = S.sparkPoints(long);
  assert.equal(thin.length, S.SPARK_MAX_PTS); assert.deepEqual(thin[0], long[0]); assert.deepEqual(thin.at(-1), long.at(-1), "first and last kept");
  const p = S.sparkPath([[0, 1], [5, 3], [10, 2]]);
  assert.equal(p.line, "M0.0,30.0L50.0,2.0L100.0,16.0", "lowest at the bottom, highest at the top, x by time");
  assert.ok(p.area.startsWith(p.line) && p.area.endsWith("L100,32L0,32Z"));
  assert.equal(S.sparkPath([[0, 4], [1, 4]]).line, "M0.0,16.0L100.0,16.0", "a flat history is a level line");
  assert.equal(S.sparkPath([[7, 1], [7, 2], [7, 3]]).line, "M0.0,30.0L50.0,16.0L100.0,2.0", "equal times: spread by index");
  assert.equal(S.sparkTone(null), "flat"); assert.equal(S.sparkTone(0.04), "flat"); assert.equal(S.sparkTone(3), "up"); assert.equal(S.sparkTone(-3), "down");
  const ui = read("components/starknet/SparkArea.tsx");
  assert.match(ui, /data-spark="none"/, "unknown: a dashed hairline, never a made-up shape");
  assert.match(ui, /aria-hidden/); assert.doesNotMatch(ui, /animate|requestAnimationFrame|useEffect/);
});

test("filters in two rows (owner: easy on eyes): presets + Status + Sort + view, then sections with the pair chips; cards by default", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  const bar = ui.slice(ui.indexOf("data-market-toolbar"), ui.indexOf("data-market-body"));
  assert.ok(bar.indexOf("data-market-presets") > 0 && bar.indexOf("data-market-presets") < bar.indexOf('label="Status"') && bar.indexOf('label="Status"') < bar.indexOf('aria-label="View"'), "one toolbar row");
  assert.doesNotMatch(bar, /data-quote-chip/, "the pair chips moved beside the sections");
  const body = ui.slice(ui.indexOf("data-market-body"));
  assert.ok(body.indexOf('aria-label="Sections"') < body.indexOf("data-market-quotes") && body.indexOf("data-market-quotes") < body.indexOf("data-market-count"));
  assert.match(ui, /const \[dense, setDense\] = useState\(false\);/, "cards by default");
  assert.match(ui, /const LAYOUT_KEY = "starkpad\.markets-layout\.v2";/, "the old key held the old default");
  assert.match(ui, /if \(localStorage\.getItem\(LAYOUT_KEY\) === "rows"\) setDense\(true\);/, "a chosen List is remembered");
  assert.ok(ui.indexOf('data-view-btn="cards"') < ui.indexOf('data-view-btn="rows"') && ui.indexOf('data-view-btn="rows"') < ui.indexOf('data-view-btn="table"'), "Grid first");
  assert.match(ui, /const VIEW_BTN = "[^"]*\[@media\(pointer:coarse\)\]:min-h-\[44px\]"/);
  assert.equal((ui.match(/className=\{clsx\(VIEW_BTN, /g) ?? []).length, 3);
});

test("STARKPerps then STARKPad pinned on top of the grid unless the visitor searched (owner 2026-12-12)", async () => {
  const M = await import("../lib/starknet/marketGrid.ts");
  const mk = (token, symbol, volUsd) => ({ token, symbol, name: symbol, quoteSymbol: "STRK", starkpad: true, source: "board", mcapUsd: 1000, ch24h: 0, volUsd, txns: 5, holders: 10, createdAt: 1, lastTradeAt: 1, status: "pool", curvePct: null, athPct: null, athMcapUsd: null, vetted: false, kind: null });
  const items = [mk("0x0aa", "CUIT", 40000), mk(M.STARKPERPS_TOKEN_ADDR, "STARKPerps", 5000), mk("0x0bb", "SWOLF", 3000), mk(M.STARKPAD_TOKEN_ADDR, "STARKPAD", 2000)];
  for (const sort of ["trending", "vol", "mcap", "new"]) {
    const v = M.gridView(items, { sort, pinTop: M.GRID_PIN_TOP });
    assert.deepEqual(v.slice(0, 2).map((i) => i.symbol), ["STARKPerps", "STARKPAD"], sort);
    assert.equal(v.length, 4);
  }
  assert.equal(M.gridView(items, { q: "swolf", pinTop: M.GRID_PIN_TOP })[0].symbol, "SWOLF", "a search shows only what matches");
  assert.equal(M.gridView(items, { section: "watchlist", watch: new Set(), pinTop: M.GRID_PIN_TOP }).length, 0, "pins never bypass a filter");
});

test("Watchlist: a starred token the board does not list is shown too, from its own terminal answer (owner 2026-12-15)", () => {
  const board = items([row("0xa1"), row("0xa2")]);
  const watch = new Set(["0xa1", "0xe333", "not-an-address", "0xbeef"]);
  assert.deepEqual(G.watchOffBoard(board, watch), ["0xbeef", "0xe333"], "only valid addresses the board lacks, newest star first");
  assert.deepEqual(G.watchOffBoard(board, watch, 1), ["0xbeef"], "capped");
  assert.deepEqual(G.watchOffBoard(board, new Set(["0xA1".toLowerCase()])), [], "a listed token is the board's own row");
  const blank = G.watchStub("0xe333", null);
  assert.equal(blank.symbol, "-"); assert.equal(blank.name, "-"); assert.equal(blank.mcapUsd, null, "unknown reads - until the answer lands");
  assert.equal(blank.starkpad, false); assert.equal(blank.official, false, "never badged as STARKPad's or official");
  const t = { info: { symbol: "8", name: "ONLY EIGHT USERS", logo: "https://x/l.png" }, stats: { mcapUsd: 30_000, vol: { h24: 3_700 }, change: { h24: 37 }, buys: { h24: 18 }, sells: { h24: 7 } } };
  const full = G.enrichItem(G.watchStub("0xe333", t), t);
  assert.equal(full.symbol, "8"); assert.equal(full.mcapUsd, 30_000); assert.equal(full.txns, 25);
  assert.equal(G.watchStub("0xe333", { partial: true, info: { symbol: "X" } }).symbol, "-", "a partial answer names nothing");
  const all = [...board, full];
  assert.deepEqual(G.gridView(all, { section: "watchlist", watch }, NOW).map((i) => i.token).sort(), ["0xa1", "0xe333"]);
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /section === "watchlist" \? watchOffBoard\(items, watch\) : \[\]/, "read only while the Watchlist is open");
  assert.match(read("components/starknet/Portfolio.tsx"), /useWatchlist\(\)/, "the portfolio reads starred tokens too");
  assert.match(read("components/starknet/SwapBox.tsx"), /BigInt\(pageHeldRaw\) > 0n\) rememberStarknetToken/, "a held page token joins the portfolio list");
});
