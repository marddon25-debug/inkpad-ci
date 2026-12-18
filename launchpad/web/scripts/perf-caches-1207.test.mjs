// 2026-12-07 perf audit: bounded caches, and account value's real deadline.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const CAPPED = {
  "lib/server/starknet/market.ts": ["cache", "indexCache", "firstBlockCache"],
  "lib/server/starknet/gtHistory.ts": ["mem", "poolMem"],
  "lib/server/starknet/chart.ts": ["decMemo", "quoteMemo", "poolMemo", "storedAt", "warmedAt"],
  "lib/server/starknet/tape.ts": ["cache", "statusCache"],
  "lib/server/starknet/curve.ts": ["cardMemo", "notCurve"],
  "lib/server/starknet/conditions.ts": ["notCurve"],
  "lib/server/starknet/ekuboPools.ts": ["poolCache"],
  "lib/server/starknet/vault.ts": ["posCache"],
  "lib/server/terminal.ts": ["holderCache", "quoteDecs"],
  "app/api/starknet/holders/route.ts": ["cache"],
};

test("every token-keyed cache found by the audit is an LruMap with a bound", () => {
  for (const [p, names] of Object.entries(CAPPED)) {
    const s = src(p);
    assert.match(s, /import \{ LruMap \} from "@\/lib\/lruMap";/, p);
    for (const n of names) assert.match(s, new RegExp(`const ${n} = new LruMap<.*>\\(\\d+\\);`), `${p} ${n}`);
  }
});

test("account value reads Starknet through balancesCached with a deadline, memoised briefly", () => {
  const s = src("lib/server/accountValue.ts");
  assert.doesNotMatch(s, /\bbalancesOf\(/);
  assert.match(s, /balancesCached\(addr, \[\], STARKNET_VALUE_MS\)/);
  assert.match(s, /STARKNET_VALUE_MS = 6_000/);
  assert.match(s, /STARKNET_VALUE_TTL_MS = 30_000/);
  assert.match(s, /if \(!b\.partial && !b\.stale\) snValueMemo\.set/);
});

test("until() never arms setTimeout(Infinity) (Node fires it after 1 ms)", () => {
  const s = src("lib/server/starknet/tokens.ts");
  const at = s.indexOf("export function until<T>");
  const body = s.slice(at, s.indexOf("\n}\n", at));
  const guard = body.indexOf("if (!Number.isFinite(ms) || ms > 2_147_483_647) return p.catch(() => fallback);");
  assert.ok(guard > 0 && guard < body.indexOf("t = setTimeout("), "the guard comes before the timer");
});
