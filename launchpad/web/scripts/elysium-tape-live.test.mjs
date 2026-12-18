// The Elysium trade tape never freezes silently (owner 2026-11-09: "trades history is not working, stoping time to time..
// solve it at the core"). Root causes found: Conduit's public RPC answered "Rate Limit Exceeded" INSIDE 200s, ElysPad's
// indexer retried the same node for minutes (fixed in pushapp/elysium lib/rpc.mjs: fail over at once); every boot read
// all ~88k pools before following blocks (fixed: loop first); and a hung live read kept the page's poller busy forever.
//   node --test scripts/elysium-tape-live.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("a live read gives up after 8 s (the next poll goes ahead) and the feed's `stale` reaches the page", () => {
  const lt = read("lib/client/liveTrades.ts");
  assert.match(lt, /const READ_TIMEOUT_MS = 8_000;/);
  assert.match(lt, /setTimeout\(\(\) => ctrl\?\.abort\(\), READ_TIMEOUT_MS\)/);
  assert.match(lt, /setStale\(!!\(j as \{ stale\?: boolean \} \| null\)\?\.stale\)/);
  assert.match(lt, /return \{ trades, kick, liveAt, pending, stale \};/);
});

test("the Elysium token panel says updating… when the feed is behind or quiet for 6 s, live otherwise", () => {
  const m = read("components/elysium/ElysiumMarket.tsx");
  assert.match(m, /const tapeBehind = live\.stale \|\| \(live\.liveAt > 0 && nowTick - live\.liveAt > 6_000\);/);
  assert.match(m, /updating…/); assert.match(m, /● live/);
  assert.doesNotMatch(m.slice(m.indexOf("const tapeBehind")), /[–—]/, "no em/en dashes in the new copy");
});

test("own swaps confirm through the relay (landing push + its receipts), not a lagging read node's poll", () => {
  const c = read("lib/client/elysiumConfirm.ts");
  assert.match(c, /waitReceipt\(elysiumClient\(RELAY_RPC\), hash, \{ timeoutMs, pollMs: 1_500, pushed: landed\(hash\) \}\)/);
  for (const f of ["components/elysium/ElysiumSwapCard.tsx", "components/elysium/ElysiumMarket.tsx", "components/elysium/CreatorFeesCard.tsx", "components/elysium/VoltaClaims.tsx"]) {
    const src = read(f);
    assert.match(src, /waitElysiumLanded\(hash\)/, `${f} waits through the relay`);
    assert.doesNotMatch(src, /waitForTransactionReceipt\(wagmiConfig, \{ chainId: (CID|ELYSIUM_ID)/, `${f}: no slow wagmi poll left`);
  }
  assert.match(read("components/elysium/ElysiumSwapCard.tsx"), /prepareElysiumConfirm\(\);\s*\n\s*const hash = await sendTransaction/, "the landing stream opens before the wallet sends");
  assert.match(read("lib/elysium/rpcProxy.ts"), /export const ELYSIUM_PUBLIC_RPC = "https:\/\/rpc-elysium-mainnet\.t\.conduit\.xyz";/, "the site's read door defaults to Conduit, not a syncing node");
});

test("the tape shows each trade's $ value; chart markers only from the token's price pool (no 17x-off spikes)", () => {
  const m = read("components/elysium/ElysiumMarket.tsx");
  assert.match(m, /<th className="px-3 py-1\.5 text-right">Value<\/th>/);
  assert.match(m, /const v = usdOfRow\(r\); return v != null && v > 0 \? fmtUsd\(v\) : DASH;/, "unknown price: -");
  assert.match(m, /allTape\.filter\(\(r\) => !pricePool \|\| !r\.pool \|\| r\.pool\.toLowerCase\(\) === pricePool\)/);
  assert.match(read("lib/elysium/tape.ts"), /pool: r\[7\] \|\| undefined/);
});
