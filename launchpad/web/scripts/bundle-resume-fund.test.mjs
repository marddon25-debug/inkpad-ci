import assert from "node:assert/strict";
import { test } from "node:test";
import { planResume } from "../lib/bundle/resumeFund.ts";

const E18 = 10n ** 18n, GAS = 10n ** 15n;
const w = (i, bal = 0n) => ({ address: `0x${String(i).padStart(40, "0")}`, balance: bal });

test("the user's stranded fund: 2.199 HYPE in W1, 99 empty wallets -> one equal share each, the hub keeps one + gas", () => {
  const wallets = Array.from({ length: 99 }, (_, i) => w(i + 2));
  const p = planResume({ hubBalance: 2_199_000_000_000_000_000n, wallets, minEach: GAS, gasPerRecipient: 40_000n, gasBase: 80_000n, maxFeePerGas: 100_000_000n });
  assert.equal(p.pays.length, 99);
  assert.ok(p.each > 21n * 10n ** 15n && p.each < 22n * 10n ** 15n, `each ${p.each}`); // ~0.0219 HYPE
  assert.ok(p.each * 100n + p.gasReserve <= 2_199_000_000_000_000_000n, "never pays out more than the hub holds");
});

test("idempotent: funded wallets are skipped; nothing left to fund says so", () => {
  const p = planResume({ hubBalance: E18, wallets: [w(1, 5n * GAS), w(2)], minEach: GAS, gasPerRecipient: 40_000n, gasBase: 80_000n, maxFeePerGas: 1n });
  assert.deepEqual(p.pays.map((x) => x.to), [w(2).address]);
  const none = planResume({ hubBalance: E18, wallets: [w(1, GAS)], minEach: GAS, gasPerRecipient: 1n, gasBase: 1n, maxFeePerGas: 1n });
  assert.equal(none.pays.length, 0);
  assert.match(none.reason, /already funded/);
});

test("a hub too poor to give each wallet its minimum refuses instead of sending dust", () => {
  const p = planResume({ hubBalance: GAS * 3n, wallets: [w(1), w(2), w(3), w(4)], minEach: GAS, gasPerRecipient: 1n, gasBase: 1n, maxFeePerGas: 1n });
  assert.equal(p.pays.length, 0);
  assert.match(p.reason, /enough/);
});
