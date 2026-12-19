// node --experimental-strip-types --test scripts/stock-mint-first-keeper.test.mjs
// STARKStock instant buy, the keeper's steps (lib/server/starknet/stockMintFirstKeeper.ts) on in-memory deps: mint only
// after a matching payment, owe when the vault or lane says no, mint late once backed, record income/shortfall,
// convert only when the vault holds the backing, never twice.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
const K = await import("../lib/server/starknet/stockMintFirstKeeper.ts");

const E18 = 10n ** 18n, H = "0x" + "ab".repeat(32);
const view = (o = {}) => ({ paused: false, minter: "0x5", perOrderCap: E18 * 2n, totalCap: 11n * E18, hardMaxOrder: 0n, hardMaxTotal: 0n, supply: 0n, held: 0n, unbacked: 0n, room: 2n * E18, unbackedSince: 0, ...o });
function world(o = {}) {
  const db = new Map(), sent = [], alarms = [];
  let t = 1_000;
  const d = {
    now: () => t, load: async (h) => structuredClone(db.get(h) ?? null), save: async (x) => void db.set(x.hash, structuredClone(x)),
    paymentOk: async () => true, view: async () => view(), gate: async () => null,
    sendMinter: async (calls) => { sent.push(calls); return `0xtx${sent.length}`; }, alarm: async (a) => void alarms.push(a), ...o,
  };
  const order = K.newOrder({ hash: H, ticker: "NVDA", vault: "0x123", decimals: 18, buyer: "0xb0b", usdcIn6: 100_000_000n, shares: E18 / 2n, firmPx6: 185_400_000n, livePx6: 180_000_000n, now: t, payCalls: [{ contractAddress: "0x1", entrypoint: "transfer", calldata: [] }] });
  db.set(H, order);
  return { d, db, sent, alarms, tick: (ms) => (t += ms) };
}

test("mints early after a matching payment, once", async () => {
  const w = world();
  const o = await K.onPaid(w.d, H, "0xpay");
  assert.equal(o.state, "minted");
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0][0].entrypoint, "mint_early");
  assert.deepEqual(w.sent[0][0].calldata.slice(1), ["0xb0b", `0x${(E18 / 2n).toString(16)}`, "0x0"]);
  await K.onPaid(w.d, H, "0xpay");
  assert.equal(w.sent.length, 1, "never minted twice");
});
test("payment not yet known: waits; mismatch: pages and never mints", async () => {
  const w = world({ paymentOk: async () => null });
  assert.equal((await K.onPaid(w.d, H, "0xpay")).state, "quoted");
  const m = world({ paymentOk: async () => false });
  assert.equal((await K.onPaid(m.d, H, "0xpay")).state, "pay_mismatch");
  assert.equal(m.sent.length, 0);
  assert.equal(m.alarms[0].level, "page");
  assert.equal((await K.onDelivered(m.d, H, E18, 180_000_000n)).state, "pay_mismatch");
  assert.equal(m.sent.length, 0);
});
test("validators behind, vault paused or full: owed, minted late when the backing lands", async () => {
  for (const o of [{ gate: async () => "validators behind" }, { view: async () => view({ paused: true }) }, { view: async () => view({ room: 0n }) }]) {
    const w = world(o);
    assert.equal((await K.onPaid(w.d, H, "0xpay")).state, "owed");
    assert.equal(w.sent.length, 0);
  }
  const w = world({ gate: async () => "validators behind" });
  await K.onPaid(w.d, H, "0xpay");
  w.d.view = async () => view({ held: E18 / 2n, supply: 0n }); // backing landed; the lane rule no longer blocks a late mint
  const o = await K.onDelivered(w.d, H, E18 / 2n, 180_000_000n);
  assert.equal(o.state, "converted");
  assert.deepEqual(w.sent.map((c) => c[0].entrypoint), ["mint_early", "convert"]);
});
test("a reverted mint is owed, not retried blind", async () => {
  const w = world({ sendMinter: async () => { throw new Error("MF: over total cap"); } });
  const o = await K.onPaid(w.d, H, "0xpay");
  assert.equal(o.state, "owed");
  assert.match(o.note, /over total cap/);
});
test("delivery: records income, converts when the vault holds it", async () => {
  const w = world();
  await K.onPaid(w.d, H, "0xpay");
  await K.linkBacking(w.d, H, "0xB0X", "0xmsg");
  w.d.view = async () => view({ held: E18, supply: E18 / 2n });
  const o = await K.onDelivered(w.d, H, E18 / 2n + E18 / 100n, 180_000_000n);
  assert.equal(o.state, "converted");
  assert.equal(o.incomeShares, String(E18 / 100n));
  assert.equal(o.incomeUsd6, "1800000");
  assert.equal(o.box, "0xB0X");
  assert.equal(w.alarms.length, 0);
});
test("shortfall: warns; convert waits while the vault is short", async () => {
  const w = world();
  await K.onPaid(w.d, H, "0xpay");
  w.d.view = async () => view({ held: E18 / 4n });
  const o = await K.onDelivered(w.d, H, E18 / 4n, 180_000_000n);
  assert.equal(o.state, "backed");
  assert.equal(o.incomeUsd6, "-45000000");
  assert.match(w.alarms[0].text, /short/);
  w.d.view = async () => view({ held: E18 / 2n }); // owner topped up
  assert.equal((await K.convertOrder(w.d, await w.d.load(H))).state, "converted");
  // a second delivery report changes nothing
  assert.equal((await K.onDelivered(w.d, H, E18, 180_000_000n)).incomeShares, String(-E18 / 4n));
});
test("a second, different box for one order pages", async () => {
  const w = world();
  await K.linkBacking(w.d, H, "0xB0X");
  await K.linkBacking(w.d, H, "0xB0Y");
  assert.equal((await w.d.load(H)).box, "0xB0X");
  assert.equal(w.alarms[0].level, "page");
});
