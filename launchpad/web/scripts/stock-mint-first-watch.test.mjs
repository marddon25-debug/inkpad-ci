// node --experimental-strip-types --test scripts/stock-mint-first-watch.test.mjs
// STARKStock instant buy, the watchdog check (lib/server/starknet/stockMintFirstWatch.ts): near cap, late backing,
// owed buyers, unexplained unbacked (a mint we did not make), foreign minter, unread vaults, income totals.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
const { mintFirstWatch, explainedUnbacked } = await import("../lib/server/starknet/stockMintFirstWatch.ts");

const E18 = 10n ** 18n, NOW = 1_800_000_000_000, PX = 180_000_000n;
const V = { ticker: "NVDA", vault: "0x123", sToken: "0x456", decimals: 18 };
const view = (o = {}) => ({ paused: false, minter: "0x5", perOrderCap: E18, totalCap: 11n * E18, hardMaxOrder: 0n, hardMaxTotal: 0n, supply: 0n, held: 0n, unbacked: 0n, room: E18, unbackedSince: 0, ...o });
const order = (o = {}) => ({ hash: "0x" + "11".repeat(32), orderId: "0x1", ticker: "NVDA", vault: "0x123", decimals: 18, buyer: "0xb", usdcIn6: "1", shares: String(E18), firmPx6: "1", livePx6: "1", quotedAt: NOW, state: "minted", mintTx: "0xm", mintedAt: NOW - 60_000, ...o });
const run = (o = {}) => mintFirstWatch({ now: NOW, minter: "0x5", vaults: [{ v: V, view: view(), px6: PX }], orders: [], ...o });
const keys = (r) => r.alarms.map((a) => `${a.level}:${a.key.split(":").slice(0, 2).join(":")}`);

test("quiet when everything is backed", () => {
  const r = run();
  assert.deepEqual(r.alarms, []);
  assert.equal(r.unbackedUsd6, 0n);
});
test("one open order, explained: no page", () => {
  const r = run({ vaults: [{ v: V, view: view({ unbacked: E18, unbackedSince: NOW / 1000 - 60 }), px6: PX }], orders: [order()] });
  assert.deepEqual(r.alarms, []);
  assert.equal(r.unbackedUsd6, 180_000_000n);
});
test("unbacked more than our orders explain pages (minter key)", () => {
  const r = run({ vaults: [{ v: V, view: view({ unbacked: 2n * E18 }), px6: PX }], orders: [order()] });
  assert.ok(keys(r).includes("page:mf:unexplained"));
});
test("foreign minter, unread vault, unread price", () => {
  assert.ok(keys(run({ vaults: [{ v: V, view: view({ minter: "0x6" }), px6: PX }] })).includes("page:mf:minter"));
  const u = run({ vaults: [{ v: V, view: null, px6: PX }] });
  assert.ok(keys(u).includes("page:mf:unread"));
  assert.equal(u.unbackedUsd6, null);
  assert.ok(keys(run({ vaults: [{ v: V, view: view(), px6: null }] })).includes("page:mf:total"));
});
test("near and at the $2,000 total; near a vault's share cap", () => {
  const near = run({ vaults: [{ v: V, view: view({ unbacked: 9n * E18 }), px6: PX }], orders: [order({ shares: String(9n * E18) })] }); // $1,620
  assert.ok(keys(near).includes("warn:mf:total"));
  assert.ok(keys(near).includes("warn:mf:nearcap"));
  const at = run({ vaults: [{ v: V, view: view({ unbacked: 12n * E18, totalCap: 20n * E18 }), px6: PX }], orders: [order({ shares: String(12n * E18) })] }); // $2,160
  assert.ok(keys(at).includes("page:mf:total"));
});
test("early mint older than 10 minutes, on-chain age stop, owed buyer, payment mismatch", () => {
  assert.ok(keys(run({ orders: [order({ mintedAt: NOW - 600_001 })] })).includes("page:mf:late"));
  assert.ok(!keys(run({ orders: [order({ mintedAt: NOW - 599_000 })] })).includes("page:mf:late"));
  assert.ok(keys(run({ vaults: [{ v: V, view: view({ unbacked: E18, unbackedSince: NOW / 1000 - 601 }), px6: PX }], orders: [order()] })).includes("page:mf:agestop"));
  assert.ok(keys(run({ orders: [order({ state: "owed", mintTx: undefined, paidAt: NOW - 121_000 })] })).includes("page:mf:owedlate"));
  assert.ok(keys(run({ orders: [order({ state: "pay_mismatch", mintTx: undefined })] })).includes("page:mf:paymismatch"));
});
test("explained unbacked and the income figure", () => {
  const os = [order({ state: "converted", delivered: String(E18 + 10n), incomeShares: "10", incomeUsd6: "2" }), order({ hash: "0x2", state: "backed", delivered: String(E18 - 5n), incomeShares: "-5", incomeUsd6: "-1" }), order({ hash: "0x3" })];
  assert.equal(explainedUnbacked(os, "NVDA"), E18 - 5n);
  assert.equal(explainedUnbacked(os, "NVDA", E18), 0n);
  const r = run({ orders: os });
  assert.equal(r.income.length, 2);
  assert.equal(r.incomeUsd6, 1n);
});
