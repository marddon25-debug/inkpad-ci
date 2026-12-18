// STARKPad stocks fast lane: the dry-run simulator as a test. Every row of scripts/stock-fast-sim.mjs must pass.
import assert from "node:assert/strict";
import test from "node:test";
const { runSim } = await import("./stock-fast-sim.mjs");

test("the dry-run simulator: every scenario passes", async () => {
  const rows = await runSim();
  const bad = rows.filter((r) => !r.ok);
  assert.ok(rows.length >= 150, `only ${rows.length} checks ran`);
  assert.deepEqual(bad.map((r) => `${r.scenario}: ${r.check}`), []);
  for (const need of ["buy, small", "sell (paid first", "decline", "timeout refund", "crash before buyAndLock", "crash after fill_buy", "crash before fill_sell", "crash after settle", "validator-stale", "float-empty", "two instances, working leases", "two instances, BROKEN leases"])
    assert.ok(rows.some((r) => r.scenario.startsWith(need)), `scenario missing: ${need}`);
});
