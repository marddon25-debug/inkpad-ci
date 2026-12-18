// Sui advanced orders (lib/sui/conditions.ts): Sui addresses, UniPad's own per-kind rules (shared with Arc,
// run on stand-ins), the personal-message session the wallet signs (format, real Ed25519 verification,
// expiry bounds), Sui prices (spot, USD vs testnet SUI units) and the watcher's book pass. Pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/sui/conditions.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");
const { Ed25519Keypair } = await import("@mysten/sui/keypairs/ed25519");
const { isValidPersonalMessageSignature } = await import("@mysten/sui/verify");

const MARKET = "0x00ab" + "c".repeat(60);
const base = { chain: "sui", token: MARKET, symbol: "FOO", amount: "100", slippageBps: 300 };

test("suiKey pads to 64 hex, lowercases, refuses zero / junk", () => {
  assert.equal(C.suiKey("0x2"), "0x" + "0".repeat(63) + "2");
  assert.equal(C.suiKey(MARKET.toUpperCase().replace("0X", "0x")), MARKET);
  assert.equal(C.suiKey("0x0"), "");
  assert.equal(C.suiKey("0x" + "1".repeat(65)), "");
  assert.equal(C.suiKey("hello"), "");
});

test("validateSuiCondition: Sui chains + addresses, UniPad's per-kind rules", () => {
  const maker = "0x" + "a".repeat(64);
  const b = { ...base, maker };
  assert.equal(C.validateSuiCondition({ ...b, side: "sell", kind: "stop", limitPrice: 1 }), null);
  assert.equal(C.validateSuiCondition({ ...b, chain: "sui-mainnet", side: "buy", kind: "limit", limitPrice: 1, basis: "mcap" }), null);
  assert.ok(C.validateSuiCondition({ ...b, chain: "aptos", side: "sell", kind: "stop", limitPrice: 1 }));
  assert.equal(C.validateSuiCondition({ ...b, side: "sell", kind: "bracket", tpPrice: 5, slPrice: 1 }), null);
  assert.ok(C.validateSuiCondition({ ...b, side: "sell", kind: "bracket", tpPrice: 1, slPrice: 5 }));
  assert.ok(C.validateSuiCondition({ ...b, side: "buy", kind: "trailing", trail: 10 }));
  assert.equal(C.validateSuiCondition({ ...b, side: "buy", kind: "dca", dca: { everyMs: 86_400_000, rounds: 5 } }), null);
  assert.ok(C.validateSuiCondition({ ...b, maker: "0xnope", side: "sell", kind: "stop", limitPrice: 1 }));
  assert.ok(C.validateSuiCondition({ ...b, token: "", side: "sell", kind: "stop", limitPrice: 1 }));
});

test("session message format, a real Ed25519 personal-message signature, and the header checks", async () => {
  const kp = Ed25519Keypair.generate();
  const maker = kp.toSuiAddress();
  const now = 1_800_000_000_000;
  const exp = now + C.SUI_COND_AUTH_TTL_MS;
  const msg = C.suiCondAuthMessage(maker, "sui", exp);
  assert.equal(msg.split("\n")[0], "UniPad — manage advanced orders (Sui)");
  assert.match(msg, new RegExp(`\\nWallet: ${C.suiKey(maker)}\\nNetwork: sui\\nValid until: ${new Date(exp).toISOString()}\\n`));
  assert.match(msg, /never moves funds/i);
  assert.ok(!/Pad/i.test(msg));
  const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(msg));
  const header = C.encodeSuiAuth({ maker, chain: "sui", exp, signature });
  const ok = C.checkSuiAuthHeader(header, maker, "sui", now);
  assert.equal(ok.ok, true);
  assert.equal(ok.message, msg);
  assert.equal(await isValidPersonalMessageSignature(new TextEncoder().encode(ok.message), signature, { address: maker }), true);
  // another wallet's address, or another network's message, does not verify
  const other = Ed25519Keypair.generate().toSuiAddress();
  assert.equal(await isValidPersonalMessageSignature(new TextEncoder().encode(ok.message), signature, { address: other }), false);
  assert.equal(await isValidPersonalMessageSignature(new TextEncoder().encode(C.suiCondAuthMessage(maker, "sui-mainnet", exp)), signature, { address: maker }), false);
  // header shape refusals (no signature work needed)
  assert.equal(C.checkSuiAuthHeader(header, other, "sui", now).reason, "maker");
  assert.equal(C.checkSuiAuthHeader(header, maker, "sui-mainnet", now).reason, "chain");
  assert.equal(C.checkSuiAuthHeader(header, maker, "sui", exp + 1).reason, "expired");
  const far = C.encodeSuiAuth({ maker, chain: "sui", exp: now + C.SUI_COND_AUTH_MAX_TTL_MS + 1, signature });
  assert.equal(C.checkSuiAuthHeader(far, maker, "sui", now).reason, "too-long");
  assert.equal(C.checkSuiAuthHeader("%%%", maker, "sui", now).ok, false);
  assert.equal(C.checkSuiAuthHeader(null, maker, "sui", now).reason, "missing");
  assert.ok(C.SUI_COND_AUTH_TTL_MS < C.SUI_COND_AUTH_MAX_TTL_MS);
});

test("Sui prices: spot from reserves, USD on mainnet, SUI on testnet, mcap on 1B", () => {
  // 3,000 SUI virtual (9 dec) / 1.073B tokens virtual (6 dec)
  const spot = C.suiSpot(3_000n * 10n ** 9n, 1_073_000_000n * 10n ** 6n, 9, 6);
  assert.ok(Math.abs(spot - 3000 / 1_073_000_000) < 1e-15);
  assert.equal(C.suiSpot(0n, 1n, 9, 6), 0);
  assert.deepEqual(C.suiOrderQuote(0.001, "sui", 0), { priceUsd: 0.001, mcapUsd: 1_000_000 });
  const m = C.suiOrderQuote(0.001, "sui-mainnet", 3.5);
  assert.ok(Math.abs(m.priceUsd - 0.0035) < 1e-12 && Math.abs(m.mcapUsd - 3_500_000) < 1e-3);
  assert.equal(C.suiOrderQuote(0.001, "sui-mainnet", 0), null); // no live SUI/USD -> nothing fires
  assert.equal(C.suiOrderUnit("sui"), "SUI");
});

function book(orders, priceFn) {
  const store = new Map(Object.entries(orders));
  const pruned = [];
  return {
    store, pruned,
    deps: {
      index: async () => [...store.keys()],
      load: async (e) => structuredClone(store.get(e) ?? []),
      mutate: async (e, apply) => { const cur = structuredClone(store.get(e) ?? []); const r = apply(cur); if (r.changed) store.set(e, cur); return r.result; },
      price: async (chain, token) => priceFn(chain, token),
      prune: async (e) => { pruned.push(e); store.delete(e); },
    },
  };
}

test("watcher book pass: stop-loss fires on SUI price, per network, mcap basis, expiry", async () => {
  const maker = "0x" + "b".repeat(64);
  const t0 = 1_000;
  const sl = newCondition({ ...base, maker, side: "sell", kind: "stop", limitPrice: 0.001 }, t0);
  const capBuy = newCondition({ ...base, maker, side: "buy", kind: "limit", basis: "mcap", limitPrice: 500_000 }, t0);
  const mainSl = newCondition({ ...base, chain: "sui-mainnet", maker, side: "sell", kind: "stop", limitPrice: 0.001 }, t0);
  const b = book({ [C.suiIndexEntry("sui", maker)]: [sl, capBuy], [C.suiIndexEntry("sui-mainnet", maker)]: [mainSl] },
    (chain) => (chain === "sui" ? C.suiOrderQuote(0.0004, "sui", 0) : C.suiOrderQuote(0.0004, "sui-mainnet", 3)));
  const r = await C.tickSuiBook(b.deps, () => t0 + 10);
  // testnet: 0.0004 SUI < 0.001 stop and 400k SUI mcap <= 500k limit; mainnet: $0.0012 > $0.001 stays armed
  assert.equal(r.triggered, 2);
  assert.equal(r.evaluated, 3);
  assert.equal(b.store.get(C.suiIndexEntry("sui-mainnet", maker))[0].status, "armed");
  // expiry (24 h default) -> expired, nothing active -> index pruned. The two fired orders no one executed expire at
  // the same deadline (they stayed "triggered" forever before the 2026-12-10 review: lib/live/conditionWatch.ts)
  const r2 = await C.tickSuiBook(b.deps, () => t0 + 86_400_001);
  assert.equal(r2.expired, 3);
  assert.ok(b.pruned.includes(C.suiIndexEntry("sui-mainnet", maker)));
  assert.equal(C.parseSuiIndexEntry("aptos|0x1"), null);
});

// ── the sharded watcher (lib/live/shardWatch.ts) on an in-memory KV with two "machines" ──────────────
const { ShardWatch } = await import("../lib/live/shardWatch.ts");
const { shardOf } = await import("../lib/live/orderBook.ts");
const { fakeStore } = await import("./cond-fake-store.mjs");
const K = C.SUI_WATCH_KEYS;

function machine(store, name, clock, priceFn) {
  const view = store.machine(name);
  const alerts = [], published = [];
  const w = new ShardWatch(view, {
    ...K, now: clock,
    price: async (chain, token) => priceFn(chain, token),
    alert: (o) => alerts.push(o),
    publishOrder: (o) => published.push(o),
  });
  return { w, view, alerts, published };
}
const sync = async (m) => { await m.w.tick(); await m.w.settle(); };
const pmOf = (q) => (q ? { price: q.priceUsd, mcap: q.mcapUsd } : null);

test("watcher: the old sui:cond-index is migrated into the shards (junk dropped) and its orders fire", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const m1 = "0x" + "c".repeat(64), m2 = "0x" + "d".repeat(64);
  const eA = C.suiIndexEntry("sui", m1), eB = C.suiIndexEntry("sui-mainnet", m2);
  store.set(K.walletKey(eA), [newCondition({ ...base, maker: m1, side: "sell", kind: "stop", limitPrice: 0.001 }, T)]);
  store.set(K.walletKey(eB), [newCondition({ ...base, chain: "sui-mainnet", maker: m2, side: "sell", kind: "stop", limitPrice: 0.001 }, T)]);
  store.set(K.legacyIndexKey, [eA, eB, "aptos|0x1"]);
  let px = 0.002;
  const A = machine(store, "A", clock, (chain) => pmOf(C.suiOrderQuote(px, chain, 1)));
  await sync(A);
  assert.deepEqual(store.get(K.legacyIndexKey), [], "old index emptied");
  assert.ok(store.get(`${K.prefix}:ix:${shardOf(eA)}`)[eA] > 0);
  assert.ok(store.get(`${K.prefix}:ix:${shardOf(eB)}`)[eB] > 0);
  assert.equal(A.w.book.armed, 2);
  // a fresh machine (no legacy left) finds both through the shards alone
  const B = machine(store, "B", clock, () => null);
  await sync(B);
  assert.equal(B.w.book.armed, 2);
  px = 0.0004;
  T += 250;
  const r = await A.w.tick();
  assert.equal(r.triggered, 2);
  assert.equal(A.alerts.length, 2);
  assert.equal(store.get(K.walletKey(eA))[0].status, "triggered");
});

test("watcher: a place landing between the watcher's read and its prune survives (both interleavings)", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const maker = "0x" + "e".repeat(64);
  const E = C.suiIndexEntry("sui", maker);
  const old = newCondition({ ...base, maker, side: "sell", kind: "stop", limitPrice: 0.001 }, T);
  old.status = "cancelled";
  store.set(K.walletKey(E), [old]);
  const seed = machine(store, "seed", clock, () => null);
  await seed.w.touch(E); // indexed, nothing active: the next sync prunes it
  const placeOn = async (m) => {
    const o = newCondition({ ...base, maker, side: "sell", kind: "stop", limitPrice: 0.001 }, T);
    const next = await m.view.mutate(K.walletKey(E), () => [], (cur) => { const n = [...cur, o]; return { next: n, result: n }; });
    return { o, next };
  };

  // 1) the place (wallet write AND index touch) lands after the watcher read the empty wallet, before its prune
  const A = machine(store, "A", clock, () => pmOf(C.suiOrderQuote(0.0004, "sui", 0)));
  const B = machine(store, "B", clock, () => null);
  let once = false;
  A.view.afterRead = async (key) => {
    if (key !== K.walletKey(E) || once) return;
    once = true;
    const { next } = await placeOn(B);
    await B.w.changed(E, next);
  };
  await sync(A);
  A.view.afterRead = null;
  assert.ok(once);
  assert.ok(store.get(`${K.prefix}:ix:${shardOf(E)}`)[E], "prune refused: the rev moved");
  assert.equal(A.w.stats.pruneRefused, 1);
  assert.equal(A.w.book.armed, 1, "watched at once");
  T += 250;
  assert.equal((await A.w.tick()).triggered, 1);

  // 2) the wallet write lands before the prune but its index touch after it: the touch puts it back
  const store2 = fakeStore({ now: clock });
  store2.set(K.walletKey(E), [old]);
  await machine(store2, "seed", clock, () => null).w.touch(E);
  const A2 = machine(store2, "A", clock, () => pmOf(C.suiOrderQuote(0.0004, "sui", 0)));
  const B2 = machine(store2, "B", clock, () => null);
  let pending = null;
  A2.view.afterRead = async (key) => { if (key === K.walletKey(E) && !pending) pending = await placeOn(B2); };
  await sync(A2);
  A2.view.afterRead = null;
  assert.ok(pending);
  await B2.w.changed(E, pending.next);
  assert.ok(store2.get(`${K.prefix}:ix:${shardOf(E)}`)[E], "re-indexed by the place's touch");
  T += 5_001; // past the revs poll (5 s since the 2026-12-05 KV budget)
  await sync(A2);
  T += 250;
  assert.equal(A2.w.book.armed, 1);
  assert.equal((await A2.w.tick()).triggered, 1);
});

test("before: the one-array index + 3 s cached read lost an order placed between read and prune", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const maker = "0x" + "f".repeat(64);
  const E = C.suiIndexEntry("sui", maker);
  const done = newCondition({ ...base, maker, side: "sell", kind: "stop", limitPrice: 0.001 }, T);
  done.status = "done";
  store.set(K.walletKey(E), [done]);
  store.set(K.legacyIndexKey, [E]);
  const A = store.machine("A"), B = store.machine("B");
  const addIndex = (v) => v.mutate(K.legacyIndexKey, () => [], (cur) => (cur.includes(E) ? { result: 0 } : { next: [...cur, E], result: 0 }));
  await C.tickSuiBook({
    index: () => A.load(K.legacyIndexKey, []),
    load: async (e) => {
      const v = await A.load(K.walletKey(e), []);
      // the other machine places now: wallet write, then addIndex (a no-op: still listed)
      await B.mutate(K.walletKey(E), () => [], (cur) => ({ next: [...cur, newCondition({ ...base, maker, side: "sell", kind: "stop", limitPrice: 0.001 }, T)], result: 0 }));
      await addIndex(B);
      return v;
    },
    mutate: async () => { throw new Error("unused"); },
    price: async () => null,
    prune: (e) => A.mutate(K.legacyIndexKey, () => [], (cur) => ({ next: cur.filter((x) => x !== e), result: undefined })),
  }, clock);
  assert.deepEqual(store.get(K.legacyIndexKey), [], "unlisted although an armed order is stored");
  assert.equal(store.get(K.walletKey(E)).filter((o) => o.status === "armed").length, 1);
});

test("watcher: two machines see the same crossing; exactly one fires and alerts", async () => {
  for (let round = 0; round < 25; round++) {
    let T = Date.now();
    const clock = () => T;
    const store = fakeStore({ now: clock });
    const maker = "0x" + (round + 1).toString(16).padStart(64, "0");
    const E = C.suiIndexEntry("sui", maker);
    store.set(K.walletKey(E), [
      newCondition({ ...base, maker, side: "sell", kind: "stop", limitPrice: 0.001 }, T),
      newCondition({ ...base, maker, side: "sell", kind: "bracket", tpPrice: 0.01, slPrice: 0.0005 }, T),
    ]);
    store.set(K.legacyIndexKey, [E]);
    let px = 0.002;
    const price = () => pmOf(C.suiOrderQuote(px, "sui", 0));
    const A = machine(store, "A", clock, price), B = machine(store, "B", clock, price);
    await sync(A); await sync(B);
    assert.equal(A.w.book.armed + B.w.book.armed, 4);
    px = 0.0004;
    T += 250;
    const [ra, rb] = await Promise.all([A.w.tick(), B.w.tick()]);
    assert.equal(ra.triggered + rb.triggered, 2, `round ${round}`);
    assert.equal(A.alerts.length + B.alerts.length, 2, "each order alerted once");
    assert.equal(new Set([...A.alerts, ...B.alerts].map((o) => o.id)).size, 2);
    assert.ok(store.get(K.walletKey(E)).every((o) => o.status === "triggered"));
    // both machines' mirrors (and their local streams) learn the outcome, whoever won
    assert.equal(A.w.book.armed + B.w.book.armed, 0);
    assert.equal(A.published.length, 2);
    assert.equal(B.published.length, 2);
  }
});
