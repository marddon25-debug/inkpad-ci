// STARKPad's trending ticker (owner 2026-12-07: "let the trending bar moving, in the top"): a seamless CSS marquee at the
// very top of STARKPad pages. lib/starknet/marquee.ts (speed), components/starknet/StarkpadTrendingBar.tsx, globals.css.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const M = await import("../lib/starknet/marquee.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("speed: one copy's width at ~50 px/s (40-60 asked), a short list never races, nothing to move = 0", () => {
  assert.ok(M.MARQUEE_PX_PER_S >= 40 && M.MARQUEE_PX_PER_S <= 60);
  assert.equal(M.marqueeSeconds(2_000), 40);
  assert.equal(M.marqueeSeconds(3_015), 60.3);
  assert.equal(M.marqueeSeconds(100), 8, "floor");
  assert.equal(M.marqueeSeconds(0), 0);
  assert.equal(M.marqueeSeconds(NaN), 0);
});

test("seamless: two copies in one track moved half its width by a transform only; paused on hover, focus and touch", () => {
  const css = read("app/globals.css");
  const t = css.slice(css.indexOf(".sp-marquee-track {"), css.indexOf(".sp-marquee li {"));
  assert.match(t, /\.sp-marquee-track \{ animation: sp-marquee var\(--sp-marquee-s, 30s\) linear infinite; will-change: transform; \}/);
  assert.match(t, /@keyframes sp-marquee \{ from \{ transform: translateX\(0\); \} to \{ transform: translateX\(-50%\); \} \}/);
  assert.match(t, /\.sp-marquee:hover \.sp-marquee-track, \.sp-marquee:focus-within \.sp-marquee-track, \.sp-marquee\[data-paused\] \.sp-marquee-track \{ animation-play-state: paused; \}/);
  assert.doesNotMatch(t.slice(0, t.indexOf("@media")), /[^-](left|margin-left|width):/, "transform only, no reflow");
  assert.match(t, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\.sp-marquee \{ overflow-x: auto;[\s\S]*\.sp-marquee-track \{ animation: none; \}[\s\S]*\.sp-marquee-copy \{ display: none; \}/, "reduced motion: still and scrollable");
  const bar = read("components/starknet/StarkpadTrendingBar.tsx");
  assert.match(bar, /<ol className="sp-marquee-copy flex items-center gap-2 pr-2" aria-hidden>\{list\.map\(\(i\) => chip\(i, true\)\)\}<\/ol>/, "the copy: hidden from screen readers");
  assert.match(bar, /tabIndex=\{copy \? -1 : undefined\}/, "and from the tab order");
  assert.match(bar, /onTouchStart=\{\(\) => touch\(true\)\} onTouchEnd=\{\(\) => touch\(false\)\}/);
  assert.match(bar, /className="sp-marquee relative h-full min-w-0 flex-1 overflow-hidden"/, "clipped: never a sideways page scroll");
  assert.match(bar, /mx-auto flex h-12 max-w-7xl/, "a fixed 48 px strip: no layout shift");
});

test("chips: link, logo, ticker, live price, 24h green / red, a flash on every trade", () => {
  const bar = read("components/starknet/StarkpadTrendingBar.tsx");
  assert.match(bar, /href=\{`\/terminal\/\$\{i\.token\}\?chain=starknet`\}/);
  assert.match(bar, /<TokenAvatar src=\{i\.logo\}/);
  assert.match(bar, /const priceOf = \(t: string\) => live\(t\)\?\.p \?\? polledPrice\.get\(tokenKey\(t\)\) \?\? null;/, "the pushed price, else the polled one");
  assert.match(bar, /i\.ch24h > 0 \? "text-up" : "text-down"/);
  assert.match(bar, /data-sp-trade=\{trade\(i\.token\)\}/);
  const lay = read("app/(site)/layout.tsx");
  assert.ok(lay.indexOf("<StarkpadTrendingBar />") < lay.indexOf("<Nav />"), "at the very top");
});

test("owner 2026-12-19: the pinned group never pushes the page wider than the screen (three pins made tablets and laptops scroll sideways)", async () => {
  const { readFileSync } = await import("node:fs");
  const bar = readFileSync(new URL("../components/starknet/StarkpadTrendingBar.tsx", import.meta.url), "utf8");
  assert.match(bar, /overflow-x-auto \[scrollbar-width:none\] max-w-\[60%\] lg:max-w-\[72%\]/, "capped at every width, scrolls inside itself");
  assert.doesNotMatch(bar, /max-sm:max-w-\[60%\]/);
});
