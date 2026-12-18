// Starknet advanced orders (lib/starknet/conditions.ts): Starknet addresses, UniPad's own per-kind rules
// (shared with Arc, run on stand-ins), the SNIP-12 session the wallet signs, and the watcher's tick rule on
// Starknet-shaped orders. Pure logic.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { validateSnCondition, snKey, snCondAuthTypedData, SN_COND_AUTH_TTL_MS, SN_COND_AUTH_MAX_TTL_MS } = await import("../lib/starknet/conditions.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");
const { tickWallet } = await import("../lib/live/conditionWatch.ts");
const { typedData } = await import("starknet");

const MAKER = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
const TOKEN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const base = { maker: MAKER, chain: "starknet", token: TOKEN, symbol: "FOO", amount: "100", slippageBps: 300 };

test("snKey canonicalizes Starknet addresses (case, leading zeros) and refuses the rest", () => {
  assert.equal(snKey(MAKER), "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5");
  assert.equal(snKey(MAKER.toUpperCase().replace("0X", "0x")), snKey(MAKER));
  assert.equal(snKey("0x0"), "");
  assert.equal(snKey("hello"), "");
  assert.equal(snKey(undefined), "");
});

test("validateSnCondition takes Starknet addresses and UniPad's per-kind rules", () => {
  assert.equal(validateSnCondition({ ...base, side: "sell", kind: "stop", limitPrice: 1 }), null);
  assert.equal(validateSnCondition({ ...base, side: "buy", kind: "limit", limitPrice: 1, basis: "mcap" }), null);
  assert.equal(validateSnCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 5, slPrice: 1 }), null);
  assert.ok(validateSnCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 1, slPrice: 5 }));
  assert.ok(validateSnCondition({ ...base, side: "buy", kind: "trailing", trail: 10 })); // exit only
  assert.equal(validateSnCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 86_400_000, rounds: 5 } }), null);
  assert.ok(validateSnCondition({ ...base, maker: "0xnope", side: "sell", kind: "stop", limitPrice: 1 }));
  assert.ok(validateSnCondition({ ...base, token: "", side: "sell", kind: "stop", limitPrice: 1 }));
  assert.ok(validateSnCondition({ ...base, amount: "0", side: "sell", kind: "stop", limitPrice: 1 }));
});

test("the session typed data hashes per wallet and expiry (SNIP-12), within the server's bound", () => {
  const exp = 1_800_000_000_000;
  const a = typedData.getMessageHash(snCondAuthTypedData(MAKER, exp), MAKER);
  assert.match(a, /^0x[0-9a-f]+$/);
  assert.notEqual(a, typedData.getMessageHash(snCondAuthTypedData(MAKER, exp + 1), MAKER));
  assert.notEqual(a, typedData.getMessageHash(snCondAuthTypedData(TOKEN, exp), TOKEN));
  assert.ok(SN_COND_AUTH_TTL_MS < SN_COND_AUTH_MAX_TTL_MS);
});

test("a Starknet stop-loss fires through the watcher's tick on the canonical token key", () => {
  const o = newCondition({ ...base, maker: snKey(MAKER), token: snKey(TOKEN), side: "sell", kind: "stop", limitPrice: 1 }, 1_000);
  const prices = new Map([[snKey(TOKEN), { price: 0.9, mcap: 9e8 }]]);
  const r = tickWallet([o], (t) => prices.get(snKey(t)), 2_000);
  assert.equal(r.fired.length, 1);
  assert.equal(o.status, "triggered");
  const o2 = newCondition({ ...base, maker: snKey(MAKER), token: snKey(TOKEN), side: "sell", kind: "stop", limitPrice: 1 }, 1_000);
  assert.equal(tickWallet([o2], () => ({ price: 1.2, mcap: 1.2e9 }), 2_000).fired.length, 0);
});

test("an order's amount must be one the trade planners accept (so an armed order can always execute)", () => {
  for (const a of ["0x10", "1e3", " 5", "1e-7", "1".repeat(25), "1.1234567890123456789", "-1", "0"]) {
    assert.ok(validateSnCondition({ ...base, amount: a, side: "sell", kind: "stop", limitPrice: 1 }), `accepted ${JSON.stringify(a)}`);
  }
  for (const a of ["5", "0.5", "1000000.123456789012345678"]) {
    assert.equal(validateSnCondition({ ...base, amount: a, side: "sell", kind: "stop", limitPrice: 1 }), null, a);
  }
});

// ── the sharded watcher (lib/live/shardWatch.ts) on an in-memory KV with two "machines" ──────────────
const { SN_WATCH_KEYS: K, snWatchEntry } = await import("../lib/starknet/conditions.ts");
const { ShardWatch, effectivePm } = await import("../lib/live/shardWatch.ts");
const { shardOf } = await import("../lib/live/orderBook.ts");
const { fakeStore } = await import("./cond-fake-store.mjs");

function machine(store, name, clock, priceFn) {
  const view = store.machine(name);
  const alerts = [], published = [];
  const w = new ShardWatch(view, { ...K, now: clock, price: async (_c, t) => priceFn(t), alert: (o) => alerts.push(o), publishOrder: (o) => published.push(o) });
  return { w, view, alerts, published };
}
const sync = async (m) => { await m.w.tick(); await m.w.settle(); };
const order = (maker, extra, at) => newCondition({ ...base, maker: snKey(maker), token: snKey(TOKEN), ...extra }, at);
const M2 = "0x" + "5".repeat(63);

test("watcher: the old sn:cond-index (bare makers) migrates to starknet|maker shard entries; wallet blobs keep their keys", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  store.set(`sn:cond:${snKey(MAKER)}`, [order(MAKER, { side: "sell", kind: "stop", limitPrice: 1 }, T)]);
  store.set(`sn:cond:${snKey(M2)}`, [order(M2, { side: "sell", kind: "stop", limitPrice: 1 }, T)]);
  store.set(K.legacyIndexKey, [snKey(MAKER), snKey(M2), "nope"]);
  let px = 1.5;
  const A = machine(store, "A", clock, () => ({ price: px, mcap: px * 1e9 }));
  await sync(A);
  assert.deepEqual(store.get(K.legacyIndexKey), []);
  const e1 = snWatchEntry(MAKER);
  assert.equal(e1, `starknet|${snKey(MAKER)}`);
  assert.equal(K.walletKey(e1), `sn:cond:${snKey(MAKER)}`, "same wallet blob as before");
  assert.ok(store.get(`${K.prefix}:ix:${shardOf(e1)}`)[e1] > 0);
  assert.equal(A.w.book.armed, 2);
  px = 0.9;
  T += 250;
  assert.equal((await A.w.tick()).triggered, 2);
  assert.equal(store.get(`sn:cond:${snKey(MAKER)}`)[0].status, "triggered");
});

test("watcher: a market-cap order waits while no market cap is read (never price x 1e9)", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const E = snWatchEntry(MAKER);
  const capBuy = order(MAKER, { side: "buy", kind: "limit", basis: "mcap", limitPrice: 5e8 }, T);
  store.set(K.walletKey(E), [capBuy]);
  store.set(K.legacyIndexKey, [snKey(MAKER)]);
  let q = { price: 0.1, mcap: 0 }; // 0.1 x 1e9 = 1e8 would cross a 5e8 buy limit
  const A = machine(store, "A", clock, () => q);
  await sync(A);
  T += 250;
  assert.equal((await A.w.tick()).triggered, 0);
  assert.deepEqual(effectivePm([capBuy], snKey(TOKEN), q), { price: 0, mcap: 0 });
  q = { price: 0.1, mcap: 4e8 };
  T += 250;
  assert.equal((await A.w.tick()).triggered, 1);
});

test("watcher: a Starknet place landing between read and prune survives; the index has no wallet cap", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const E = snWatchEntry(MAKER);
  const old = order(MAKER, { side: "sell", kind: "stop", limitPrice: 1 }, T);
  old.status = "done";
  store.set(K.walletKey(E), [old]);
  // 25,000 indexed wallets with live orders (past the old 20k cap) plus ours
  const shards = new Map();
  const live = JSON.stringify([order(M2, { side: "sell", kind: "stop", limitPrice: 0.01 }, T)]);
  for (let i = 1; i <= 25_000; i++) {
    const e = `starknet|0x${i.toString(16)}`;
    const k = `${K.prefix}:ix:${shardOf(e)}`;
    (shards.get(k) ?? shards.set(k, {}).get(k))[e] = 1;
    store.data.set(K.walletKey(e), live);
  }
  for (const [k, v] of shards) store.set(k, v);
  const B = machine(store, "B", clock, () => null);
  await B.w.touch(E);
  const A = machine(store, "A", clock, () => ({ price: 0.9, mcap: 9e8 }));
  let once = false;
  A.view.afterRead = async (key) => {
    if (key !== K.walletKey(E) || once) return;
    once = true;
    const next = await B.view.mutate(K.walletKey(E), () => [], (cur) => { const n = [...cur, order(MAKER, { side: "sell", kind: "stop", limitPrice: 1 }, T)]; return { next: n, result: n }; });
    await B.w.changed(E, next);
  };
  await A.w.kickSync(); // the cold-boot sync, straight (25k + 1 wallets read)
  A.view.afterRead = null;
  assert.ok(once);
  assert.equal(A.w.book.wallets.size, 25_001, "every wallet watched: no cap, nothing evicted");
  assert.ok(store.get(`${K.prefix}:ix:${shardOf(E)}`)[E], "still indexed");
  T += 250;
  assert.equal((await A.w.tick()).triggered, 1);
});

test("watcher: exactly one of two Starknet machines fires a crossing (trailing + stop on one token)", async () => {
  for (let round = 0; round < 20; round++) {
    let T = Date.now();
    const clock = () => T;
    const store = fakeStore({ now: clock });
    const E = snWatchEntry(MAKER);
    store.set(K.walletKey(E), [
      order(MAKER, { side: "sell", kind: "stop", limitPrice: 1 }, T),
      order(MAKER, { side: "sell", kind: "trailing", trail: 10 }, T),
    ]);
    store.set(K.legacyIndexKey, [snKey(MAKER)]);
    let px = 2;
    const price = () => ({ price: px, mcap: px * 1e9 });
    const A = machine(store, "A", clock, price), B = machine(store, "B", clock, price);
    await sync(A); await sync(B);
    T += 250;
    await Promise.all([A.w.tick(), B.w.tick()]); // sets the trailing peak at 2 (one CAS wins, the other refreshes)
    px = 0.9;
    T += 250;
    const [ra, rb] = await Promise.all([A.w.tick(), B.w.tick()]);
    assert.equal(ra.triggered + rb.triggered, 2, `round ${round}`);
    assert.equal(A.alerts.length + B.alerts.length, 2);
    assert.equal(new Set([...A.alerts, ...B.alerts].map((o) => o.id)).size, 2);
    assert.ok(store.get(K.walletKey(E)).every((o) => o.status === "triggered"));
  }
});
