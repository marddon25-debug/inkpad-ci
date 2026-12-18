// Pair launches (ArcV4LauncherPair) earn quote-side fees in a Uni stock (18 dp), not USDC (6 dp). Reading them as USDC
// showed 981,940,639.15 "USDC" lifetime on test9 for 0.000982 UniTSLA (raw 981940639146064; 2026-11-02 bug).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { quoteMeta, quoteAmount, feeSideUsd } = await import("@/lib/arcQuoteFees");

test("USDC quote: 6 dp, labelled USDC", () => {
  const m = quoteMeta("0x3600000000000000000000000000000000000000");
  assert.deepEqual([m.symbol, m.decimals, m.isUsdc], ["USDC", 6, true]);
  assert.equal(quoteAmount(1_500_000n, 6), 1.5);
});

test("Uni-stock quote: 18 dp, labelled with the stock, never read as USDC", () => {
  const m = quoteMeta("0x19927097ae160a8689604d847f8316fA5778Cd5D");
  assert.equal(m.symbol, "UniTSLA");
  assert.equal(m.decimals, 18);
  assert.equal(m.isUsdc, false);
  // the bug's raw number: read as 6-dp USDC it was 981,940,639.15; it is 0.000981940639146064 UniTSLA (~$0.39)
  assert.ok(Math.abs(quoteAmount(981_940_639_146_064n, 18) - 0.000981940639146) < 1e-12);
  assert.ok(Math.abs(feeSideUsd(981_940_639_146_064n, 18, 400, 0n, 0) - 0.392776) < 1e-4);
  assert.ok(Math.abs(quoteAmount(981_940_639_150_000_000n, 18) - 0.98194063915) < 1e-9);
});

test("Arc launcher LP is never shown as burned, and its platform lock is not shown at all (owner, 2026-11-02)", async () => {
  const { lpStateText } = await import("@/lib/fees");
  assert.equal(lpStateText("platform-lock"), "");
  const fs = await import("node:fs");
  const read = fs.readFileSync(new URL("../lib/server/arcLauncherRead.ts", import.meta.url), "utf8");
  assert.match(read, /lpMode: unlockAt > 0 \? "lock" : "burn", lpToPlatform: unlockAt > 0/);
  const fees = fs.readFileSync(new URL("../lib/server/fees.ts", import.meta.url), "utf8");
  assert.ok(fees.indexOf("t.lpToPlatform") < fees.indexOf('t.lpMode === "burn"'), "the platform lock is matched before the burned branch");
});
