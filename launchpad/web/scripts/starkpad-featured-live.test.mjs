// STARKPad Discover's Featured row, live pass (owner 2026-12-10: "this section needs to be attractive, not sleepy"):
// the hero $STARKPAD card (components/starknet/FeaturedCard.tsx), the Trending block (FeaturedSide.tsx) and the TEK slot
// (TekVettedSection.tsx). Rules: lib/starknet/featuredLive.ts. A flash is a figure that really moved between two reads,
// never a timer; unknown reads "-"; prefers-reduced-motion gets still tints, no motion; the keyframes live in the
// components' CSS module, never in app/globals.css; no request of their own.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const L = await import("../lib/starknet/featuredLive.ts");

test("change direction: only a real move between two known reads", () => {
  assert.equal(L.tickDir(10, 12), "up");
  assert.equal(L.tickDir(12, 10), "down");
  assert.equal(L.tickDir(10, 10), null, "nothing changed");
  for (const [a, b] of [[null, 10], [10, null], [undefined, 5], [NaN, 5], [5, Infinity], [null, null]]) assert.equal(L.tickDir(a, b), null, `${a} -> ${b}`);
});

test("rows: a changed market cap (else 24h change) flashes; never on the first read, never a new token", () => {
  const a = [{ token: "0x01", mcapUsd: 100, ch24h: 5 }, { token: "0x2", mcapUsd: 50, ch24h: -1 }, { token: "0x3", mcapUsd: null, ch24h: 2 }];
  assert.equal(L.rowChanges(null, a).size, 0, "first read: nothing");
  const prev = L.rowSnaps(a);
  const b = [{ token: "0x0001", mcapUsd: 120, ch24h: 4 }, { token: "0x2", mcapUsd: 50, ch24h: -3 }, { token: "0x3", mcapUsd: null, ch24h: 2 }, { token: "0x4", mcapUsd: 9, ch24h: 1 }];
  const d = L.rowChanges(prev, b);
  assert.deepEqual([...d.entries()], [["0x1", "up"], ["0x2", "down"]], "leading zeros are the same token; mcap first, then the 24h change; 0x3 unchanged, 0x4 new");
  assert.equal(L.rowChanges(L.rowSnaps(b), b).size, 0, "the same read twice: nothing");
  assert.equal(L.rowKey("0x00ABC"), "0xabc");
});

test("reduced motion: the class switch (moving A/B alternates, still tint under reduced motion, idle empty)", () => {
  assert.equal(L.fxClass(null, 3, false), "");
  assert.equal(L.fxClass(undefined, 3, true), "");
  assert.equal(L.fxClass("up", 1, false), "upB");
  assert.equal(L.fxClass("up", 2, false), "upA", "a back-to-back move flips the keyframes, so it restarts");
  assert.equal(L.fxClass("down", 4, false), "downA");
  assert.equal(L.fxClass("up", 1, true), "upStill", "reduced motion: a still tint, no animation");
  assert.equal(L.fxClass("down", 9, true), "downStill");
  assert.equal(L.fxClass("up", 1, false, "row"), "rowUpB");
  assert.equal(L.fxClass("down", 2, true, "row"), "rowDownStill");
  // every class the switch can return exists in the CSS module, and the moving ones stop under reduced motion
  const css = read("components/starknet/featured.module.css");
  for (const dir of ["up", "down"]) for (const kind of ["figure", "row"]) for (const [n, rm] of [[0, false], [1, false], [0, true]]) {
    const c = L.fxClass(dir, n, rm, kind);
    assert.match(css, new RegExp(`\\.${c} \\{`), c);
  }
  const rm = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.ok(rm.length > 50);
  for (const c of ["beam", "upA", "upB", "downA", "downB", "rowUpA", "rowUpB", "rowDownA", "rowDownB", "draw", "dotIn", "ping"]) assert.ok(rm.includes(`.${c}`), `${c} stops under reduced motion`);
  assert.match(rm, /\.beam \{ display: none; animation: none; \}/);
  for (const k of css.match(/@keyframes [^{]+\{[^}]*(\{[^}]*\}[^}]*)*\}/g) ?? []) assert.doesNotMatch(k, /\b(width|height|margin|padding|top|left|right|bottom)\s*:/, k.slice(0, 40));
});

test("formatting: unknown reads '-'; time since a landed trade; fresh dot; depth bars", () => {
  assert.equal(L.pctLabel(null), "-"); assert.equal(L.pctLabel(NaN), "-"); assert.equal(L.pctLabel(87.4), "87%"); assert.equal(L.pctLabel(4.56), "4.6%");
  const now = 1_800_000_000_000;
  const at = now / 1000;
  assert.equal(L.sinceLabel(null, now), "-"); assert.equal(L.sinceLabel(0, now), "-"); assert.equal(L.sinceLabel(NaN, now), "-");
  assert.equal(L.sinceLabel(at + 3600, now), "-", "a time in the future is a wrong clock, not a trade");
  assert.equal(L.sinceLabel(at - 2, now), "just now");
  assert.equal(L.sinceLabel(at + 20, now), "just now", "a few seconds of clock skew");
  assert.equal(L.sinceLabel(at - 42, now), "42s ago");
  assert.equal(L.sinceLabel(at - 4 * 60 - 5, now), "4m ago");
  assert.equal(L.sinceLabel(at - 3 * 3600, now), "3h ago");
  assert.equal(L.sinceLabel(at - 2 * 86400 - 10, now), "2d ago");
  assert.equal(L.freshTrade(at - 60, now), true); assert.equal(L.freshTrade(at - L.FRESH_TRADE_S - 1, now), false); assert.equal(L.freshTrade(null, now), false);
  assert.deepEqual(L.volShares([100, 50, null, 0, -5, 25]), [100, 50, null, null, null, 25]);
  assert.deepEqual(L.volShares([null, 0]), [null, null], "no volume anywhere: no bars");
  assert.deepEqual(L.volShares([]), []);
});

test("the live dot sits on the line's last point; quick buys open the swap box with STRK filled in", async () => {
  const S = await import("../lib/starknet/sparkPath.ts");
  const { line } = S.sparkPath([[0, 1], [5, 3], [10, 2]]);
  assert.deepEqual(L.sparkEnd(line), { x: 100, y: 50 });
  assert.equal(L.sparkEnd(""), null); assert.equal(L.sparkEnd(undefined), null);
  assert.deepEqual([...L.QUICK_BUY_STRK], [10, 50, 100]);
  const presets = read("components/starknet/TerminalBoard.tsx").match(/const PRESETS = \[([^\]]+)\]/)[1].split(",").map(Number);
  for (const a of L.QUICK_BUY_STRK) assert.ok(presets.includes(a), `${a} STRK is one of the board's quick-buy presets`);
  assert.equal(L.quickBuyHref("0xabc", 50), "/terminal/0xabc?chain=starknet&buy=50");
  const page = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(page, /const buyParam = \(\(\) => \{ const v = searchParams\?\.get\("buy"\)/, "the token page reads ?buy= (fills the swap box; the wallet still confirms)");
});

test("hero card: moved out of MarketGrid, keeps the flashes, real numbers only, reduced motion respected", () => {
  const f = read("components/starknet/FeaturedCard.tsx");
  // owner 2026-12-12: the same card also shows the promoted tokens (lib/starknet/featuredTokens.ts), tagged "Featured"
  assert.match(f, /export function FeaturedCard\(\{ i, note, flash[^}]*spark, tag, className \}: \{ i: MarketItem; note\?: string; flash\?: FlashKind; spark\?: readonly SparkPt\[\] \| null;/);
  assert.match(f, /data-featured-card data-sp-flash=\{flash === "big" \? flash : undefined\} data-sp-trade=\{trade\}/, "trade flash + big-buy pulse");
  assert.match(f, /<BigBuyChip on=\{flash === "big"\} \/>/); assert.match(f, /<BuyTag token=\{i\.token\} n=\{trade\} \/>/);
  assert.match(f, /h-\[392px\][^"]*\[@media\(pointer:coarse\)\]:h-\[404px\]/, "the skeleton's height: nothing jumps");
  assert.match(f, /s\[fxClass\(mcap\.dir, mcap\.n, reduced\)\]/, "the market cap flashes only when a tick moves it; still under reduced motion");
  assert.match(f, /const mcap = useTick\(i\.mcapUsd\);/);
  assert.match(f, /\{!reduced && <span className=\{s\.beam\} \/>\}/, "no beam under reduced motion");
  assert.match(f, /!reduced && s\.draw/); assert.match(f, /ring > 0 && !reduced && <span key=\{ring\}/, "one ring per landed trade, none under reduced motion");
  assert.match(f, /const ring = useTradeCount\(trade\);/, "rings count landed trades from the tab's one stream");
  assert.match(f, /<HeroSpark pts=\{spark\} tone=\{sparkTone\(i\.ch24h\)\}/, "recorded points; colour follows the 24 h change");
  assert.match(f, /data-hero-spark="none"/, "fewer than two points: a dashed hairline");
  assert.match(f, /const usd = \(n: number \| null\) => \(n === null \? "-" : fmtUsdCompact\(n\)\);/);
  assert.match(f, /const count = \(n: number \| null\) => \(n === null \? "-" : fmtCompact\(n\)\);/);
  assert.match(f, /<Stat k="Vol 24h" v=\{usd\(i\.volUsd\)\}[\s\S]*<Stat k="Txns 24h" v=\{count\(i\.txns\)\}[\s\S]*<Stat k="Holders" v=\{count\(i\.holders\)\}[\s\S]*<AthStat i=\{i\} \/>/);
  assert.match(f, /Last trade \{sinceLabel\(at, now\)\}/);
  assert.match(f, /QUICK_BUY_STRK\.map\(\(a\) => \([\s\S]*?href=\{quickBuyHref\(i\.token, a\)\}[\s\S]*?aria-label=\{`Buy \$\$\{sym\} with \$\{a\} STRK`\}/, "quick buys are links with names");
  assert.match(f, /aria-label=\{`Buy \$\$\{sym\}`\}[^>]*>Buy<ArrowRight/, "Buy is a link");
  assert.ok((f.match(/\[@media\(pointer:coarse\)\]:min-h-\[44px\]/g) ?? []).length >= 2, "quick buys and Buy reach 44 px on touch");
  assert.doesNotMatch(f, /\bfetch\(|usePoll|useSnTrades|setInterval|Math\.random/, "no request of its own, no invented trades, no timers that move numbers");
  assert.doesNotMatch(f, /prewarmSnBuy|SwapBox/, "hovering a quick buy warms nothing the card did not already warm");
  const fx = read("components/starknet/featuredFx.ts");
  assert.match(fx, /useSyncExternalStore\(onRM, \(\) => hasMM\(\) && window\.matchMedia\(RM\)\.matches, \(\) => false\)/, "reduced motion read live; the CSS covers the first paint");
  assert.match(fx, /const RM = "\(prefers-reduced-motion: reduce\)";/);
  assert.doesNotMatch(fx, /fetch\(|usePoll/);
});

test("Trending block: tabs, ranks, depth bars from real volume, a row flash only on a changed read; one request: none", () => {
  const s = read("components/starknet/FeaturedSide.tsx");
  assert.doesNotMatch(s, /SpSelect/, "tabs instead of the dropdown");
  assert.match(s, /LAUNCH_MODES\.map\(\(m\) => \([\s\S]*?aria-pressed=\{mode === m\.k\}[\s\S]*?onClick=\{\(\) => setMode\(m\.k\)\}/);
  assert.match(s, /<button key=\{m\.k\} type="button"/, "tabs are buttons");
  assert.match(s, /rank=\{n \+ 1\}/);
  assert.match(s, /const shares = useMemo\(\(\) => volShares\(/, "depth bars: the board's 24h volume");
  assert.match(s, /bar=\{f\.kind === "curve" \? Math\.max\(0, Math\.min\(100, f\.pct\)\) : shares\[n\] \?\? null\}/);
  assert.match(s, /const flashes = useRowFlashes\(list, mode\);/, "switching tabs never flashes");
  assert.match(s, /s\[fxClass\(t\.dir, t\.n, reduced, "row"\)\]/);
  assert.match(s, /hover:-translate-y-px hover:bg-white\/\[0\.05\] motion-reduce:hover:translate-y-0/, "row lift; none under reduced motion");
  assert.doesNotMatch(s, /fetch\(|usePoll|useEffect|useSnLivePrices/, "reads the board the page already polls; never widens the price stream");
  // the lazy load stays
  assert.match(read("components/starknet/MarketGrid.tsx"), /const FeaturedSide = dynamic\(\(\) => import\("\.\/FeaturedSide"\)\.then\(\(m\) => m\.FeaturedSide\), \{ ssr: false/);
});

test("TEK slot: STARKPerps listed for everyone (sharp seals, beta line, Watch, Website, X), the whitelist callout, Buy + Sign to enter; no '0 listed'", () => {
  const t = read("components/starknet/TekVettedSection.tsx");
  // owner 2026-12-10: the two perk lines made way for STARKPerps' entry and the callout (the seals say the same)
  assert.doesNotMatch(t, /TEK_PERKS|data-tek-perks/);
  assert.match(t, /note: "Open beta",/);
  assert.match(t, /const listed = teaser && typeof teaser\.count === "number" && teaser\.count > 0 \? teaser\.count : null;/, "the count only once there is one");
  assert.match(t, /\{listed !== null && <span [^\n]*data-tek-count>\{dash\(listed\)\} listed<\/span>\}/);
  const band = t.slice(t.indexOf("function PerpsShowcase()"), t.indexOf("/** The locked slot's backdrop"));
  assert.match(t, /<UpcomingBanner \/>\s*<div className="mt-auto/, "locked: the upcoming-listing banner, for everyone, above the gate (owner 2026-12-13)");
  assert.match(band, /<Seals \/>/); assert.match(band, /aria-label=\{`Watch the STARKPerps presentation \(\$\{PERPS\.seconds\} seconds, no sound\)`\}/);
  // owner 2026-12-10: the presentation "as a banner", not a small Watch button: a film banner that is one button
  assert.match(band, /data-tek-perps data-tek-banner/); assert.match(band, /data-tek-poster/); assert.match(band, /data-tek-film/); assert.match(band, /data-tek-bar/);
  assert.match(t, /preview: "\/starkpad\/starkperps-presentation-banner-full\.mp4",/, "the whole 34 s film, the whole frame, plays in the banner (owner 2026-12-10)");
  // the row from lg up: as tall as the TEK slot; the hero and the launches block stretch to it, the skeletons reserve it
  assert.match(read("components/starknet/FeaturedCard.tsx"), /lg:h-auto lg:min-h-\[392px\]/); assert.match(read("components/starknet/FeaturedSide.tsx"), /<li className="lg:flex lg:max-h-\[66px\] lg:flex-1 lg:flex-col">/);
  assert.match(read("components/starknet/MarketGrid.tsx"), /lg:h-\[474px\] lg:\[@media\(pointer:coarse\)\]:h-\[498px\] xl:h-\[530px\] xl:\[@media\(pointer:coarse\)\]:h-\[554px\]/);
  assert.match(band, /<button ref=\{watch\} type="button" onClick=\{\(\) => setWatching\(true\)\} aria-haspopup="dialog"[^>]*data-tek-watch\n\s+className="absolute inset-0 z-10 /);
  assert.match(t, /function usePerpsPreview\(/); assert.match(t, /new IntersectionObserver\(/); assert.match(t, /prefers-reduced-motion: reduce/); assert.match(t, /saveData === true/);
  assert.doesNotMatch(t, /autoPlay|autoplay/); assert.doesNotMatch(t, /launchy|unipad/i);
  assert.match(band, /aria-label="STARKPerps website \(opens starkperps\.xyz in a new tab\)"/);
  assert.match(band, /aria-label="STARKPerps on X \(opens x\.com\/STARKPerps in a new tab\)"/);
  assert.doesNotMatch(band, /blur|full\.|teaser|TokenAvatar|dash\(/, "crisp, no gated data");
  assert.doesNotMatch(t, /SealedListing/, "the anonymous drawing is gone");
  assert.match(t, /data-tek-callout>/, "the bar is a highlighted callout");
  assert.match(t, /data-tek-buy>Buy \$STARKPAD<\/Link>/);
  assert.match(t, /bg-\[#EC796B\] px-3\.5 py-1\.5 text-\[12\.5px\] font-bold text-\[#1a0b08\]/, "Buy $STARKPAD leads (solid)");
  assert.match(t, /\{busy \? "Checking…" : "Sign to enter"\}<\/button>/, "Sign to enter stays a button");
  assert.match(t, /className=\{clsx\("absolute inset-0", s\.dots\)\}/, "the dot-grid backdrop comes from the CSS module");
});

test("house rules: keyframes in the CSS module (not globals.css), no emoji, STARKPad brand only", () => {
  const g = read("app/globals.css");
  assert.doesNotMatch(g, /sp-feat-|featured\.module/, "nothing of this pass in globals.css");
  const files = ["components/starknet/FeaturedCard.tsx", "components/starknet/FeaturedSide.tsx", "components/starknet/TekVettedSection.tsx", "components/starknet/featuredFx.ts", "lib/starknet/featuredLive.ts", "components/starknet/featured.module.css"];
  for (const f of files) {
    assert.ok(existsSync(new URL(`../${f}`, import.meta.url)), f);
    const src = read(f);
    assert.doesNotMatch(src, /\p{Extended_Pictographic}/u, `${f}: no emoji`);
    assert.doesNotMatch(src, /UniPad|Pad/, `${f}: STARKPad brand only`);
    assert.doesNotMatch(src, /[–—]/, `${f}: no en / em dashes`);
  }
  for (const f of files.filter((x) => x.endsWith(".tsx"))) assert.match(read(f), /import s from "\.\/featured\.module\.css";/, f);
});

test("MarketGrid: the card is imported, not defined there; the row is assembled as before", () => {
  const g = read("components/starknet/MarketGrid.tsx");
  assert.match(g, /import \{ FeaturedCard \} from "\.\/FeaturedCard";/);
  assert.doesNotMatch(g, /function FeaturedCard\(/);
  assert.match(g, /<FeaturedCard key=\{i\.token\} i=\{i\} [^\n]*spark=\{featuredSpark\(i\.token\)\} \/>/);
});
