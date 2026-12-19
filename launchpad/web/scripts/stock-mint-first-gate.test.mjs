// node --experimental-strip-types --test scripts/stock-mint-first-gate.test.mjs
// STARKStock instant buy, the eligibility gate (lib/server/starknet/stockMintFirstGate.ts) on in-memory deps: every
// refusal falls back to the standard lane, and anything unread is a refusal.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
const { instantGate } = await import("../lib/server/starknet/stockMintFirstGate.ts");

const E18 = 10n ** 18n, NOW = 1_800_000_000_000;
const V = { ticker: "NVDA", vault: "0x123", sToken: "0x456", decimals: 18 };
const view = (o = {}) => ({ paused: false, minter: "0x5", perOrderCap: 11n * E18 / 10n, totalCap: 11n * E18, hardMaxOrder: 5n * E18, hardMaxTotal: 50n * E18, supply: 0n, held: 0n, unbacked: 0n, room: 11n * E18 / 10n, unbackedSince: 0, ...o });
function deps(o = {}) {
  return {
    now: () => NOW, flagOn: () => true, vaultFor: (t) => (t === "NVDA" ? V : null), gate: async () => null, marketProblem: () => null,
    price: async () => ({ px6: 180_000_000n, at: NOW - 1000 }), view: async () => view(), minter: () => "0x05",
    totalUnbackedUsd6: async () => 0n, oldestOpenMs: async () => 0, canMint: () => true, ...o,
  };
}
const REQ = { ticker: "NVDA", usdcIn6: 100_000_000n, feeBps: 50 };
const refused = async (d, why, req = REQ) => { const r = await instantGate(d, req); assert.equal(r.ok, false); assert.equal(r.lane, "standard"); if (why) assert.match(r.reason, why); };

test("open: firm quote at live + 3%", async () => {
  const r = await instantGate(deps(), REQ);
  assert.equal(r.ok, true);
  assert.equal(r.quote.firmPx6, 185_400_000n);
  assert.equal(r.quote.vault, "0x123");
  assert.equal(r.quote.expiresAt, NOW + 30_000);
});
test("flag off, no vault, no minter", async () => {
  await refused(deps({ flagOn: () => false }), /off/);
  await refused(deps(), /no instant vault/, { ...REQ, ticker: "AAPL" });
  await refused(deps({ canMint: () => false }), /minter/);
});
test("dollar limits: $5 to $200", async () => {
  await refused(deps(), /minimum/, { ...REQ, usdcIn6: 4_999_999n });
  await refused(deps(), /limit/, { ...REQ, usdcIn6: 200_000_001n });
  assert.equal((await instantGate(deps({ view: async () => view({ room: 2n * E18 }) }), { ...REQ, usdcIn6: 200_000_000n })).ok, true);
});
test("route B's own new-order rule is obeyed as is (validators behind, hold)", async () => {
  await refused(deps({ gate: async () => "Stock buys are paused: the validators ..." }), /validators/);
  await refused(deps({ gate: async () => { throw new Error("x"); } }), /unread/);
});
test("market closed, stale or missing price", async () => {
  await refused(deps({ marketProblem: () => "market_closed" }), /market_closed/);
  await refused(deps({ price: async () => null }), /price/);
  await refused(deps({ price: async () => ({ px6: 180_000_000n, at: NOW - 61_000 }) }), /price/);
  await refused(deps({ price: async () => { throw new Error("429"); } }), /price/);
});
test("vault: unread, paused, foreign minter, no room", async () => {
  await refused(deps({ view: async () => null }), /unread/);
  await refused(deps({ view: async () => view({ paused: true }) }), /paused/);
  await refused(deps({ view: async () => view({ minter: "0x6" }) }), /minter/);
  await refused(deps({ view: async () => view({ room: E18 / 10n }) }), /room/);
});
test("age: on-chain unbacked near 10 minutes, or the ledger's oldest early mint over 10 minutes", async () => {
  await refused(deps({ view: async () => view({ unbacked: E18, unbackedSince: NOW / 1000 - 541 }) }), /late/);
  assert.equal((await instantGate(deps({ view: async () => view({ unbacked: E18, unbackedSince: NOW / 1000 - 500 }) }), REQ)).ok, true);
  await refused(deps({ oldestOpenMs: async () => 600_001 }), /late/);
  await refused(deps({ oldestOpenMs: async () => null }), /unread/);
});
test("global $2,000 unbacked across all vaults", async () => {
  await refused(deps({ totalUnbackedUsd6: async () => 1_950_000_000n }), /room/);
  assert.equal((await instantGate(deps({ totalUnbackedUsd6: async () => 1_900_000_000n }), REQ)).ok, true);
  await refused(deps({ totalUnbackedUsd6: async () => null }), /unread/);
});
