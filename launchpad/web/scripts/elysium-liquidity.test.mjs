// 2026-11-11 audit (r6-nonevm-4/5/6). Elysium liquidity is elyspad-api's real-reserve figure (every HYPE pool's positions,
// both sides at the pool price, counted up to twice the HYPE side): the token page, the market list and the chain-page card
// show that one number (the card read the virtual HYPE side, $842, the page twice it, $1.7K, for a pool holding ~0 HYPE).
// A real $0 reads "$0" (it read "-", which means unknown). A quiet token's tape can page back with nothing shown yet.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { liquidityFromList } from "../lib/elysium/liquidity.ts";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const A = "0xe401c318F6DbbD4Ed9102995f33D8Aa1c09F5E5d";

test("the card's figure: the token's row from elyspad-api's list, its liquidityHype; nothing when the indexer has no real-reserve figure yet", () => {
  const row = (o) => ({ address: A.toLowerCase(), symbol: "A", liqUsd: 0.14, liquidityHype: 0.002, reserves: { hype: 0.001, tokens: 9.9e8 }, ...o });
  assert.equal(liquidityFromList({ tokens: [{ address: "0x1", liquidityHype: 9, reserves: {} }, row({})] }, A), 0.002, "found by address, any case");
  assert.equal(liquidityFromList({ tokens: [row({ reserves: null })] }, A), null, "positions still backfilling: the old estimate is not the page's figure");
  assert.equal(liquidityFromList({ tokens: [] }, A), null);
  assert.equal(liquidityFromList({ error: "x" }, A), null);
  assert.equal(liquidityFromList({ tokens: [row({ liquidityHype: Number.NaN })] }, A), null);
  assert.equal(liquidityFromList({ tokens: [row({ liquidityHype: 0 })] }, A), 0, "a real zero is a figure");
});

test("wiring: the Elysium card takes the page's figure; the page and the list show a real $0; the tape pages back from now when it shows nothing", () => {
  const ts = read("lib/server/tokenStats.ts");
  assert.ok(ts.includes('chainKey === "elysium-mainnet" ? within(elysiumLiquidityHype(t.address), 6_000)'));
  assert.ok(/if \(typeof elysLiq === "number"\) \{\s*s\.liquidityBase = elysLiq;/.test(ts));
  const m = read("components/elysium/ElysiumMarket.tsx");
  assert.ok(!m.includes("t.liqUsd > 0 ?"), "no liquidity shown as '-' (unknown) for a real 0");
  assert.equal(m.match(/fmtUsdCompact\(t\.liqUsd\)/g)?.length, 3, "token page, mini card and list row");
  assert.ok(m.includes("Liquidity counts both sides at the pool price, up to twice the HYPE side"));
  const h = read("lib/elysium/useOlderTrades.ts");
  assert.ok(h.includes("const before = Number.isFinite(oldest) ? oldest : Math.floor(Date.now() / 1000) + 1;"));
  assert.ok(!h.includes("if (!Number.isFinite(before)) return;"), "an empty tape no longer stops 'Load older trades'");
});
