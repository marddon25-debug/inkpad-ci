// The MODERN look (owner 2026-11-11: "make them modern themes"): one token layer on <html data-look="modern">,
// the previous 3D look one env flag away (NEXT_PUBLIC_LOOK=3d), every site keeps its own accent.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const layout = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
const tw = readFileSync(new URL("../tailwind.config.ts", import.meta.url), "utf8");

test("the flag: modern by default, 3d restores the old look", () => {
  assert.ok(layout.includes('const LOOK = process.env.NEXT_PUBLIC_LOOK === "3d" ? "3d" : "modern";'));
  assert.ok(layout.includes("data-look={LOOK}"));
});

test("each site keeps its own surfaces and accent under the modern look", () => {
  for (const sel of ['html[data-look="modern"][data-site="unipad"][data-theme="classic"] {', 'html[data-look="modern"][data-site="unipad"][data-brand="elyspad"] {', 'html[data-look="modern"][data-snpad] {']) assert.ok(css.includes(sel), sel);
  // STARKPad's route theme sets its vars !important, so the modern surfaces must too
  assert.ok(css.includes("--surface-rgb: 16 16 42 !important;"));
  // the accent is never redefined by the modern layer (sites keep pink / blue / coral)
  const modern = css.slice(css.indexOf("── MODERN look"));
  assert.ok(!/--(acc|acc2|ui|ui2)-rgb:/.test(modern), "no accent override in the modern layer");
});

test("no heavy effects: ambient layers off, cards unblurred, motion small", () => {
  const modern = css.slice(css.indexOf("── MODERN look"));
  assert.ok(modern.includes('html[data-look="modern"] .bg-grain { display: none; }'));
  assert.ok(/\.glass \{[^}]*backdrop-filter: none;/.test(modern));
  assert.ok(!/rotate[XY]\(/.test(modern), "no tilt");
});

test("tailwind neutrals follow the site tokens, Pad values as fallbacks", () => {
  for (const t of ['mut: "rgb(var(--mut-rgb, 143 166 190) / <alpha-value>)"', 'line: "rgb(var(--line-rgb, 18 58 94) / <alpha-value>)"', 'panel2: "rgb(var(--panel2-rgb, 7 32 56) / <alpha-value>)"']) assert.ok(tw.includes(t), t);
});
