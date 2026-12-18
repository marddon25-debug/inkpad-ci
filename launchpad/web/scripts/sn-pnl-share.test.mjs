// Owner 2026-12-14: the position's P&L "cannot be shared": a picture with the logo and the wallet's referral link,
// and above the card that referrals earn 20% of fees. lib/starknet/pnlCard.ts + components/starknet/PnlShareSheet.tsx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/starknet/pnlCard.ts");
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const REF = "0x" + "0".repeat(3) + "a".repeat(61), TOK = "0x00e33356072418951fdf3312e3e2eef99abf6d7e12df6ff956082d3e178dde2a";

test("the link is the token's page with the sharer's full referral code; no code, no ref", () => {
  assert.equal(C.pnlShareLink("https://starkpad.fun/", "/launchpad", TOK, REF), `https://starkpad.fun/launchpad/terminal/${TOK}?chain=starknet&ref=${REF}`);
  assert.equal(C.pnlShareLink("https://starkpad.fun", "/launchpad", TOK, ""), `https://starkpad.fun/launchpad/terminal/${TOK}?chain=starknet`);
  assert.equal(C.pnlShareLink("https://starkpad.fun", "", TOK, "0x1234"), `https://starkpad.fun/terminal/${TOK}?chain=starknet`, "a short code would be read as an EVM one");
  assert.equal(C.pnlLinkLabel(C.pnlShareLink("https://starkpad.fun", "/launchpad", TOK, REF)), "starkpad.fun  ·  ref 0x000a…aaaa");
  assert.equal(C.pnlLinkLabel("https://starkpad.fun/launchpad/terminal/0x1?chain=starknet"), "starkpad.fun");
});
test("the line above the card states the 20% from the one referral constant", () => {
  assert.equal(C.PNL_REFERRAL_LINE, "Earn 20% of the trading fees your referrals pay. Your link is on the card.");
  assert.match(read("lib/starknet/pnlCard.ts"), /Earn \$\{SN_REFERRAL_PCT\}%/);
});
test("the card: gain, loss, sold-out, and unknown values as '-' (never 0)", () => {
  const up = C.pnlCardModel({ symbol: "CAT", held: true, pnlUsd: 20, pnlPct: 50, valueUsd: 60, avgCostUsd: 0.2, priceUsd: 0.3, realizedUsd: 0 });
  assert.deepEqual([up.title, up.label, up.pct, up.usd, up.tone], ["$CAT", "Unrealized PnL", "+50.0%", "+$20.00", "up"]);
  assert.deepEqual(up.stats, [{ k: "Avg cost", v: "$0.200" }, { k: "Price now", v: "$0.300" }, { k: "Position", v: "$60.00" }]);
  const down = C.pnlCardModel({ symbol: "$CAT", held: false, pnlUsd: -12345.6, pnlPct: -61.72, valueUsd: null, avgCostUsd: null, priceUsd: 0.000000123456, realizedUsd: -12345.6 });
  assert.deepEqual([down.title, down.label, down.pct, down.usd, down.tone], ["$CAT", "Total PnL", "-61.7%", "-$12.3K", "down"]);
  assert.deepEqual(down.stats.map((s) => s.v), ["-", "$0.000000123", "-$12.3K"]);
  const none = C.pnlCardModel({ symbol: "CAT", held: true, pnlUsd: null, pnlPct: null, valueUsd: null, avgCostUsd: null, priceUsd: null, realizedUsd: null });
  assert.deepEqual([none.pct, none.usd, none.tone], ["-", "-", "flat"]);
  assert.equal(C.pnlCardModel({ symbol: "CAT", held: true, pnlUsd: 5e6, pnlPct: 123456, valueUsd: 1, avgCostUsd: 1, priceUsd: 1, realizedUsd: 0 }).pct, "+123,456%");
  assert.equal(C.pnlShareText(up), "$CAT on STARKPad: +50.0% Unrealized PnL");
});
test("wiring: Share on the position row, the earn line above the canvas, same-origin logo, share with a fallback", () => {
  const row = read("components/starknet/MyPositionRow.tsx"), sheet = read("components/starknet/PnlShareSheet.tsx");
  assert.match(row, /data-my-position-share/);
  assert.match(row, /!waiting && pnl !== null &&/, "no Share before there is a P&L");
  assert.match(row, /\[@media\(pointer:coarse\)\]:min-h-11/);
  assert.match(row, /dynamic\(\(\) => import\("\.\/PnlShareSheet"\)/, "loaded on tap only");
  assert.ok(sheet.indexOf("{PNL_REFERRAL_LINE}") > 0 && sheet.indexOf("{PNL_REFERRAL_LINE}") < sheet.indexOf("<canvas"), "the earn line is above the card");
  assert.match(sheet, /withBase\("\/starkpad-512\.png"\)/);
  assert.match(sheet, /navigator\.canShare\?\.\(\{ files: \[file\] \}\)/);
  assert.match(sheet, /await save\(\); await copy\(\);/, "no share sheet: saved and copied");
  assert.doesNotMatch(sheet, /fetch\(/, "no request of its own");
  assert.doesNotMatch(sheet + row, /\u2014|Launchy|UniPad/);
});
