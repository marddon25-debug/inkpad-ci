// Bridge source chains with no route into Starknet are not offered (owner 2026-12-17: "yes remove the dead chains").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../app/api/starknet/route/route.ts", import.meta.url), "utf8");

test("the dead LI.FI chains are left out of the bridge's chain list", () => {
  const m = src.match(/NO_STARKNET_ROUTE = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, "NO_STARKNET_ROUTE set");
  const ids = m[1].split(",").map((x) => Number(x.trim()));
  for (const id of [16661, 42170, 42793, 747, 252, 122, 5031, 1480, 88, 50]) assert.ok(ids.includes(id), `chain ${id} hidden`);
  for (const id of [42161, 1, 8453, 10, 137, 56, 43114, 324, 59144, 534352]) assert.ok(!ids.includes(id), `chain ${id} stays`);
  assert.match(src, /chains: \(await sourceChains\(\)\)\.list\.filter\(\(c\) => !\(c\.chainId && NO_STARKNET_ROUTE\.has\(c\.chainId\)\)\)/);
});
