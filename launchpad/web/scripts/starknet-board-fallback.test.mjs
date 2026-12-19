// STARKPad board with the store down (2026-12-05: the whole Upstash database rate-limited): our own launch list comes
// from the chain (lockers' Registered events), the board's parts are independent, nothing unread shows as "0".
// (The fallback itself was run against mainnet with the store pointed at a dead host: 2 launches, 1.9 s cold.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("an unread store falls back to the chain list, and only no answer at all is a 503", () => {
  const l = read("lib/server/starknet/launches.ts");
  const idx = l.slice(l.indexOf("export async function launchIndex"), l.indexOf("export let indexSource"));
  assert.match(idx, /if \(!got\.read\) \{[\s\S]*chainLaunches\(\)[\s\S]*if \(!chain\) throw unread\(\);/);
  // Registered (lockers v2-v5) OR Launched (the fee locker, which never emits Registered: audit 2026-12-07 H1)
  assert.match(l, /const LAUNCH_KEYS = \[\["0x" \+ REGISTERED\.toString\(16\), "0x" \+ BigInt\(FEE_LOCKER_LAUNCHED\)\.toString\(16\)\]\];/);
  assert.match(l, /keys: LAUNCH_KEYS/);
  assert.match(l, /verifyLaunchEvents\(rc\.events\.map/, "each chain launch passes the listing's own checks");
  assert.match(l, /const c = chainRecs\.get\(token\);\n\s+if \(c\) return c;/, "records too, for the token page");
  assert.match(l, /SEED_TXS = \[/);
});

test("the board's parts are independent and an unread own list is flagged, never counted as 0", () => {
  const r = read("app/api/starknet/launches/route.ts");
  // (+ the vetted list, 2026-12-07: settled with the rest, so it can't take the board down either)
  // (+ each part under its own deadline, 2026-12-07 board hang: scripts/starknet-board-stages.test.mjs)
  assert.match(r, /Promise\.allSettled\(\[launchIndex\(\), listLaunches\((30|SN_OURS_MAX)\), externalTokens\(\)(, vettedMap\(\))?\](\)|\.map\(\(p, i\) => sg\.part\()/);
  assert.match(r, /count: ownUnread \? null : index\.length/);
  assert.match(r, /ownUnread,\n/);
  assert.match(read("components/starknet/LaunchBoard.tsx"), /if \(data\?\.ownUnread\) return <p role="status"/);
});

test("the old $STARKPAD is back (owner 2026-12-05): featured, hidden nowhere; Launchy paged on its canonical query", () => {
  const e = read("lib/server/starknet/external.ts");
  assert.match(e, /FEATURED_TOKENS: string\[\] = \[STARKPAD_TOKEN\]/);
  assert.match(read("lib/starknet/featuredScrub.ts"), /STARKPAD_TOKEN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"/);
  // hidden: only STARKStock (owner 2026-12-19, "hide starstock from all pages"), never the old $STARKPAD
  const hiddenList = /HIDDEN_TOKENS: string\[\] = \[([\s\S]*?)\];/.exec(e)?.[1] ?? "";
  assert.deepEqual([...hiddenList.matchAll(/"(0x[0-9a-f]+)"/g)].map((m) => m[1]), ["0x005aced0bff85802a406af54c6fff4135ee06cc1c7bf793bdaa30fc59d9eb39b"]);
  assert.doesNotMatch(hiddenList, /039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779/);
  assert.match(e, /api\/ui\/tokens\?sort=trending&status=all&pair=all/);
});

test("a failed store read logs the store's words (never the value)", () => {
  const kv = read("lib/server/kv.ts");
  assert.match(kv, /warnReadFail\(key, e\)/);
  assert.match(kv, /console\.warn\("\[kv\] read failed", JSON\.stringify\(\{ key: key\.slice\(0, 80\), error:/);
});

test("the chain list is synced INTO a readable store (2026-12-06 self-hosted), never awaited by a reader", () => {
  const l = read("lib/server/starknet/launches.ts");
  const idx = l.slice(l.indexOf("export async function launchIndex"), l.indexOf("export let indexSource"));
  assert.match(idx, /void syncChainLaunches\(\)\.catch/, "kicked, not awaited: first paint never waits on a scan");
  const sync = l.slice(l.indexOf("export function syncChainLaunches"), l.indexOf("/** A launch record."));
  assert.match(sync, /const SCAN_KEY|SCAN_KEY/);
  assert.match(sync, /if \(!got0\.read\) return 0;/, "an unread store is the read-side fallback's job");
  assert.match(sync, /\(cur\) => \(cur \? \{ result: false \} : \{ next: l, result: true \}\)/, "a stored record (logo, profile) is never replaced");
  assert.match(sync, /status === 400\) seen\.add\(txHash\); else gaveUp = true;/, "a failed read is retried, a refusal is final");
  assert.match(sync, /block: gaveUp \? from - 1 : head/);
  assert.match(read("lib/server/warmBoot.ts"), /void get\("\/api\/starknet\/launches\?live=1"\)/, "warmed at boot and every pass");
});
