// The Starknet bundle desk's chart (owner 2026-12-12: "include chart in the bundle"): the terminal's PriceChart, from the
// terminal's own reads, loaded lazily above the run controls; the desk's wallets marked from addresses held in the tab.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const desk = read("components/bundle/StarknetDesk.tsx");
const chart = read("components/bundle/DeskChart.tsx");
const term = read("app/(site)/terminal/[address]/page.tsx");
const pc = read("components/PriceChart.tsx");

test("the desk loads the chart lazily, once a token is loaded, above the run controls, with addresses only", () => {
  assert.match(desk, /const DeskChart = dynamic\(\(\) => import\("@\/components\/bundle\/DeskChart"\)/);
  assert.doesNotMatch(desk, /^import .*DeskChart/m);
  // (movable sections 2026-12-12) one grid draws every section wherever the user put it (components/bundle/DeskGrid.tsx):
  // DeskChart holds the market reads and hands the grid a function that draws a market section; addresses only
  assert.match(desk, /\{token && \(\n\s+<DeskChart token=\{token\.address\} symbol=\{token\.symbol\} wallets=\{wallets\.map\(\(w\) => w\.address\)\}>/);
  assert.match(desk, /\{\(market\) => <DeskGrid wide render=\{\(id\) => walletSection\(id\) \?\? market\(id\)\} head=\{/);
  assert.ok(desk.indexOf("data-desk-summary") > desk.indexOf("<DeskGrid "), "the summary heads the left column");
});

test("the chart reuses the terminal's data path (no second one, never the trade index)", () => {
  for (const s of [term, chart]) {
    assert.match(s, /\/api\/terminal\/\$\{\w+\}\?chain=starknet/);
    assert.match(s, /\/api\/starknet\/chart\?token=\$\{\w+\}&tf=\$\{\w+\}/);
    assert.match(s, /useLiveTrades<TerminalTrade>/);
    assert.match(s, /useSnLivePrices\(/);
    assert.match(s, /useDevSet\(/);
    assert.match(s, /chartFills\(/);
  }
  assert.doesNotMatch(chart, /trade-index/);
  assert.match(chart, /dynamic\(\(\) => import\("@\/components\/PriceChart"\)/);
  assert.match(chart, /<PriceChart slim [\s\S]*?dev=\{devs\} mine=\{mine\}/);
});

test("collapsible: open on desktop, closed on a phone, nothing mounted while closed; switches with the token", () => {
  // closed on a phone by default (lib/client/deskLayout.ts reads the width once, lib/starknet/deskLayout.ts closes them)
  assert.match(read("lib/client/deskLayout.ts"), /matchMedia\("\(min-width: 768px\)"\)/);
  assert.match(read("lib/starknet/deskLayout.ts"), /closed: narrow \? \["chart", "strk", "alerts", "holders", "trades"\] : \[\]/);
  // every card closed (chart, holders, trade history) and no alert rule on: no reads at all; else one DeskMarket per token (keyed)
  assert.match(chart, /if \(!o\.chart && !o\.holders && !o\.trades && !o\.alerts\) \{/);
  assert.match(chart, /return <DeskMarket key=\{token\} /);
  // a section's body mounts only while it is open
  assert.match(read("components/bundle/DeskSection.tsx"), /\{open && \(\n\s+<div id=\{`\$\{hid\}-body`\}/);
});

test("own-wallet markers are subtle and never replace DEV / linked ones", () => {
  assert.match(pc, /color: g\.dev \? \(buy \? DEV_BUY : DEV_SELL\) : mine\?\.size && .* \? MINE : buy \? UP : DOWN/);
});
