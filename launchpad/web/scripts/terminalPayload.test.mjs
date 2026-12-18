// /api/terminal stops sending tick candles nobody reads (2026-12-07 perf audit: 819 KB of a 1.07 MB Starknet answer).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { terminalPayload, wantsCandles } = await import("../lib/terminalPayload.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("candles are emptied unless ?candles=1; everything else is kept", () => {
  const d = { address: "0x1", trades: [{ time: 1 }], candles: [{ time: 1 }, { time: 2 }], holders: { count: 3 } };
  const out = terminalPayload(d, new URLSearchParams("chain=starknet"));
  assert.deepEqual(out.candles, []);
  assert.equal(out.trades, d.trades);
  assert.equal(out.holders, d.holders);
  assert.equal(d.candles.length, 2, "the cached answer itself is not mutated");
  assert.equal(terminalPayload(d, new URLSearchParams("chain=starknet&candles=1")), d);
  assert.equal(wantsCandles(new URLSearchParams("candles=0")), false);
});

test("every answer path (shared store, uncached store, computed) goes through it; the live poll never does", () => {
  const r = src("app/api/terminal/[address]/route.ts");
  // shared (coalesced) store answer + uncached store answer (partial) + computed fallback (store not open)
  assert.equal((r.match(/terminalPayload\(/g) ?? []).length, 3);
  assert.match(r, /coalesced\(memoKey[\s\S]*?return terminalPayload\(d, sp\)/);
  assert.match(r, /NextResponse\.json\(terminalPayload\(data, sp\)/);
  assert.match(r, /NextResponse\.json\(terminalPayload\(await terminalFor\(/);
  // live answers (fresh, shared, and the computed fallback) are sent raw: no candles to strip
  for (const m of r.matchAll(/terminalLiveAnswer\(|terminalLive\(/g)) {
    assert.doesNotMatch(r.slice(Math.max(0, m.index - 30), m.index), /terminalPayload\($/);
  }
  assert.match(r, /NextResponse\.json\(terminalLiveAnswer\(/);
  assert.match(r, /coalesced\(`termlive:[^`]+`, 1_000, \(\) => terminalLiveAnswer\(/);
});

test("no client reads the terminal answer's candles (keep ?candles=1 for any that starts to)", () => {
  // The terminal page draws its chart from snOpen / /api/starknet/chart / GT OHLCV, never d.candles.
  const page = src("app/(site)/terminal/[address]/page.tsx");
  assert.doesNotMatch(page, /\b(d|q\.data|data)\??\.candles\b/);
  for (const p of ["components/bundle/BundleMarket.tsx", "components/bundle/BundleDashboard.tsx", "lib/client/bundle/engine.ts", "components/starknet/TerminalBoard.tsx", "components/starknet/LaunchBoard.tsx", "app/(site)/terminal/[address]/layout.tsx", "scripts/chart-trades-browser.mjs", "scripts/starknet-chart-match.mjs"]) {
    const s = src(p);
    if (!s.includes("api/terminal")) continue;
    assert.doesNotMatch(s, /\b(j|x|d|data|term)\??\.candles\b/, p);
  }
});
