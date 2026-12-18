// STARKPad speed pass (2026-12-07): pins the measured layout-shift and bundle fixes so a later edit can't quietly undo them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("site layout: main is at least one screen tall (footer starts below the fold, no footer CLS)", () => {
  const s = read("app/(site)/layout.tsx");
  assert.match(s, /id="main-content"[^>]*min-h-\[100svh\]/);
});

test("STARKPad lazy tabs hold a fixed-height placeholder while their code loads", () => {
  const s = read("app/(site)/starknet/page.tsx");
  for (const c of ["SwapBox", "Tools", "Portfolio", "BridgeTab", "MirrorTab", "StocksTab"]) {
    const line = s.split("\n").find((l) => l.startsWith(`const ${c} = dynamic(`));
    assert.ok(line, `${c} is a dynamic import`);
    assert.match(line, /loading: \(\) => <TabSkeleton h="h-\[\d+px\]" \/>/, `${c} has a sized placeholder`);
  }
});

test("terminal: the EVM trade panel and creator-only panels are not in a Starknet token page's bundle", () => {
  const s = read("app/(site)/terminal/[address]/page.tsx");
  assert.doesNotMatch(s, /^import \{ TradePanel \}/m);
  assert.doesNotMatch(s, /^import \{ KycApplyPanel \}/m);
  assert.doesNotMatch(s, /^import \{ GetListedPanel \}/m);
  assert.match(s, /const TradePanel = dynamic\(\(\) => import\("@\/components\/TradePanel"\)/);
  assert.match(s, /const KycApplyPanel = dynamic\(/);
  assert.match(s, /const GetListedPanel = dynamic\(/);
});

test("live tape poll: full speed while trades arrive, stretched to at most 4.5 s on a quiet tape", async () => {
  const { register } = await import("node:module");
  register(new URL("./ts-esm-hook.mjs", import.meta.url));
  const { liveWait } = await import("../lib/client/liveTrades.ts");
  assert.equal(liveWait(1500, 0), 1500);
  assert.equal(liveWait(1500, 19), 1500);
  assert.equal(liveWait(1500, 20), 3000);
  assert.equal(liveWait(1500, 40), 4500);
  assert.equal(liveWait(1500, 500), 4500);
  assert.equal(liveWait(3000, 40), 4500); // capped
  assert.equal(liveWait(8000, 40), 8000); // never faster than asked
  const s = read("lib/client/liveTrades.ts");
  assert.match(s, /liveWait\(every, quiet\)/);
  assert.match(s, /kickRef\.current = \(fresh\) => \{\s*quiet = 0;/);
});

test("orders card: the watcher-price poll is off while the card is folded and nothing is open", () => {
  const s = read("components/starknet/orders/SnOrdersCard.tsx");
  assert.match(s, /LIVE_ORDERS_ENABLED && \(shown \|\| mine\.length > 0\) \? withBase\(`\/api\/starknet\/conditions\?quotes=/);
});
