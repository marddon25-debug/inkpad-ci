import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import fs from "node:fs";

// lib/arcTaxSplit.ts uses extensionless relative imports (Next/tsc style): resolve them to .ts here.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));
delete process.env.NEXT_PUBLIC_ARC_TAX_SPLIT;
const m = await import("../lib/arcTaxSplit.ts");

test("the Arc tax split is OFF unless NEXT_PUBLIC_ARC_TAX_SPLIT=1", () => {
  assert.equal(m.ARC_TAX_SPLIT_ON, false);
});

test("split validation mirrors ArcV4LauncherSplit", () => {
  const W = "0x00000000000000000000000000000000000a11ce";
  assert.equal(m.arcTaxSplitError({ holdersPct: 50, creatorPct: 30, marketingPct: 20, marketing: W }), null);
  assert.match(m.arcTaxSplitError({ holdersPct: 50, creatorPct: 30, marketingPct: 10, marketing: W }), /add up to 100/);
  assert.match(m.arcTaxSplitError({ holdersPct: 50, creatorPct: 30, marketingPct: 20, marketing: "" }), /marketing wallet/);
  assert.match(m.arcTaxSplitError({ holdersPct: 50, creatorPct: 30, marketingPct: 20, marketing: "0x000000000000000000000000000000000000dEaD" }), /ordinary/);
  assert.match(m.arcTaxSplitError({ holdersPct: 50, creatorPct: 30, marketingPct: 20, marketing: W }, [W]), /ordinary/);
  assert.match(m.arcTaxSplitError({ holdersPct: 33.333, creatorPct: 66.667, marketingPct: 0, marketing: "" }), /2 decimals/);
  assert.deepEqual(m.arcTaxSplitBps({ holdersPct: 33.33, creatorPct: 66.67, marketingPct: 0, marketing: "" }),
    { holdersBps: 3333, creatorBps: 6667, marketingBps: 0, marketing: "0x0000000000000000000000000000000000000000" });
});

test("flag-off paths are untouched: every new UI/route branch is gated", () => {
  const page = fs.readFileSync(new URL("../app/(site)/create/page.tsx", import.meta.url), "utf8");
  assert.match(page, /const arcSplit = ARC_TAX_SPLIT_ON && arcV4;/);
  assert.equal((page.match(/launchArcV4SplitClient\(/g) ?? []).length, 1);
  assert.match(page, /\? arcSplit\n\s+\? await launchArcV4SplitClient/);
  const tokenPage = fs.readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  assert.match(tokenPage, /ARC_TAX_SPLIT_ON \? <><ArcVenueTrade[^]*?<\/> : <ArcVenueTrade token=\{token\.address\} symbol=\{token\.symbol\} taxBps=\{token\.taxBps\} onDone=\{refreshSoon\}(?: quick=\{false\})? \/>\)/); // quick={false}: 2026-11-02, no one-tap row on the token page
  const route = fs.readFileSync(new URL("../app/api/arc/split/route.ts", import.meta.url), "utf8");
  assert.match(route, /if \(!ARC_TAX_SPLIT_ON\) return Response\.json\(\{ error: "not enabled" \}, \{ status: 404/);
});
