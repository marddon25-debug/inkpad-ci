// The STARKPad "Locked forever" figure (slice 6, 2026-12-06): the liquidity locked in EVERY STARKPad launch, not
// only the newest 30 the board reads; unread launches are counted as unread (never $0); swept in the background
// RPC lane every 30 min; each record read from the store once per process; honest label + tooltip.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("sweep: every launch in the index, background lane, 30 min, records cached once, unread never counted as $0", () => {
  const s = read("lib/server/starknet/lockedTotal.ts");
  assert.match(s, /const idx = await launchIndex\(\);/);
  assert.match(s, /S\.running = snBackground\(sweep\)/);
  assert.match(s, /const EVERY_MS = 30 \* 60_000;/);
  assert.match(s, /let rec = S\.recs\.get\(t\);[\s\S]*if \(rec\) S\.recs\.set\(t, rec\);/);
  assert.match(s, /if \(st && Number\.isFinite\(st\.liquidityUsd\)\) \{ usd \+= st\.liquidityUsd; read\+\+; \}/);
  assert.match(s, /S\.v = \{ usd, read, of: idx\.length, at: Date\.now\(\) \};/);
  assert.match(s, /const CONCURRENCY = 3;/);
});

test("board stats carry it; the site shows no platform-wide dollar total (owner rule 2026-12-08), only the lock rule", () => {
  assert.match(read("app/api/starknet/launches/route.ts"), /locked: lockedTotal\(\), feeBps/);
  const page = read("app/(site)/starknet/page.tsx");
  // (the intro banner with its tiles left on 2026-12-09; the lock rule is stated on each launch and in the chain entries)
  assert.doesNotMatch(page, /<Stat k=/);
  assert.doesNotMatch(page, /s\.locked\.usd/);
  const chain = read("components/starknet/ChainEntries.tsx");
  assert.match(chain, /<Mini label="LP lock" value="Forever" \/>/);
  assert.doesNotMatch(chain, /stats\.locked\.usd/);
});
