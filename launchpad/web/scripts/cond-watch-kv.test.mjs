// KV commands per watcher tick at 2,000 wallets, BEFORE (one index array, every wallet blob read each tick
// through the 3 s cache, the display price persisted every 15 s) and AFTER (lib/live/shardWatch.ts: sharded
// index, revs blob, mirror). Fake in-memory store counting Upstash commands (scripts/cond-fake-store.mjs):
// kvMutate = GET (+ EVAL when it writes), kvLoad = GET outside its 3 s cache. One machine, 250 ms ticks for
// 120 s of simulated time, every order armed and NOT crossing (the steady state). Both Fly machines pay this.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/sui/conditions.ts");
const SN = await import("../lib/starknet/conditions.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");
const { tickWallet } = await import("../lib/live/conditionWatch.ts");
const { ShardWatch } = await import("../lib/live/shardWatch.ts");
const { shardOf, INDEX_SHARDS } = await import("../lib/live/orderBook.ts");
const { fakeStore } = await import("./cond-fake-store.mjs");

const WALLETS = 2_000, TOKENS = 100, TICK_MS = 250, SECONDS = 120;
const TICKS = (SECONDS * 1000) / TICK_MS;
const hex64 = (n) => "0x" + n.toString(16).padStart(64, "0");

function seed(chain, keyOf, makerOf, tokenOf, T0) {
  const store = fakeStore({ now: () => clock.T });
  const entries = [];
  for (let i = 0; i < WALLETS; i++) {
    const maker = makerOf(i), token = tokenOf(i % TOKENS);
    const e = keyOf.entry(maker);
    entries.push({ e, legacy: keyOf.legacy(maker, e) });
    store.set(keyOf.walletKey(e), [newCondition({ maker, chain, token, symbol: "T", amount: "100", slippageBps: 300, side: "sell", kind: "stop", limitPrice: 0.001 }, T0)]);
  }
  return { store, entries };
}
const clock = { T: 0 };
const PRICE = { price: 0.002, mcap: 2e6 };

function summarize(name, perTick) {
  const total = perTick.reduce((a, b) => a + b, 0);
  return { name, avgPerTick: +(total / perTick.length).toFixed(2), peakTick: Math.max(...perTick), perMinute: Math.round((total / SECONDS) * 60) };
}

async function runBefore(kind) {
  clock.T = 1_800_000_000_000;
  const sui = kind === "sui";
  const keys = sui
    ? { entry: (m) => S.suiIndexEntry("sui", m), legacy: (_m, e) => e, walletKey: S.SUI_WATCH_KEYS.walletKey, index: S.SUI_WATCH_KEYS.legacyIndexKey }
    : { entry: (m) => SN.snWatchEntry(m), legacy: (m) => SN.snKey(m), walletKey: SN.SN_WATCH_KEYS.walletKey, index: SN.SN_WATCH_KEYS.legacyIndexKey };
  const { store, entries } = seed(sui ? "sui" : "starknet", keys, (i) => (sui ? hex64(i + 1) : "0x" + (i + 1).toString(16)), (j) => (sui ? hex64(0xa0000 + j) : "0x" + (0xa0000 + j).toString(16)), clock.T);
  store.set(keys.index, entries.map((x) => x.legacy));
  const m = store.machine("A");
  const prune = (e) => m.mutate(keys.index, () => [], (cur) => (cur.includes(e) ? { next: cur.filter((x) => x !== e), result: undefined } : { result: undefined }));
  const perTick = [];
  for (let i = 0; i < TICKS; i++) {
    m.reset();
    if (sui) {
      // the real pre-change pass (lib/sui/conditions.ts tickSuiBook) wired as lib/server/sui/conditions.ts wired it
      await S.tickSuiBook({
        index: () => m.load(keys.index, []),
        load: (e) => m.load(keys.walletKey(e), []),
        mutate: (e, apply) => m.mutate(keys.walletKey(e), () => [], (cur) => { const x = apply(cur); return x.changed ? { next: cur, result: x.result } : { result: x.result }; }),
        price: async () => ({ priceUsd: PRICE.price, mcapUsd: PRICE.mcap }),
        prune,
      }, () => clock.T);
    } else {
      // the pre-change Starknet tickOnce, step for step: kvRead index, kvRead every wallet (no concurrency cap),
      // a dry tickWallet, kvMutate when it changed (the 15 s display write), prune + re-read when nothing is active
      const idx = await m.load(keys.index, []);
      await Promise.all(idx.map(async (maker) => {
        const e = SN.snWatchEntry(maker);
        const w = await m.load(keys.walletKey(e), []);
        const priceOf = () => PRICE;
        const now = clock.T;
        const dry = tickWallet(structuredClone(w), priceOf, now);
        let active = dry.active;
        if (dry.changed) active = (await m.mutate(keys.walletKey(e), () => [], (cur) => { const r = tickWallet(cur, priceOf, now); return r.changed ? { next: cur, result: r } : { result: r }; })).active;
        if (active > 0) return;
        await prune(maker);
      }));
    }
    perTick.push(m.commands());
    clock.T += TICK_MS;
  }
  return summarize(`${kind} before`, perTick);
}

async function runAfter(kind) {
  clock.T = 1_800_000_000_000;
  const sui = kind === "sui";
  const K = sui ? S.SUI_WATCH_KEYS : SN.SN_WATCH_KEYS;
  const keys = sui ? { entry: (m) => S.suiIndexEntry("sui", m), legacy: (_m, e) => e, walletKey: K.walletKey } : { entry: (m) => SN.snWatchEntry(m), legacy: (m) => SN.snKey(m), walletKey: K.walletKey };
  const { store, entries } = seed(sui ? "sui" : "starknet", keys, (i) => (sui ? hex64(i + 1) : "0x" + (i + 1).toString(16)), (j) => (sui ? hex64(0xa0000 + j) : "0x" + (0xa0000 + j).toString(16)), clock.T);
  // the index as the migration leaves it: every wallet in its shard, the revs blob current
  const shards = Array.from({ length: INDEX_SHARDS }, () => ({}));
  for (const { e } of entries) shards[shardOf(e)][e] = clock.T;
  shards.forEach((s, n) => store.set(`${K.prefix}:ix:${n}`, s));
  store.set(`${K.prefix}:revs`, Array.from({ length: INDEX_SHARDS }, () => clock.T));
  const m = store.machine("A");
  const w = new ShardWatch(m, { ...K, now: () => clock.T, price: async () => PRICE });
  // cold boot (both machines pay it once per deploy / restart)
  m.reset();
  await w.tick(); await w.settle();
  const boot = m.commands();
  assert.equal(w.book.wallets.size, WALLETS);
  const perTick = [];
  for (let i = 0; i < TICKS; i++) {
    clock.T += TICK_MS;
    m.reset();
    await w.tick(); await w.settle();
    perTick.push(m.commands());
  }
  assert.equal(w.stats.casWrites, 0, "no write when nothing fires, expires or peaks");
  return { ...summarize(`${kind} after`, perTick), coldBoot: boot };
}

test("KV commands per tick at 2,000 wallets: before vs after (Sui and Starknet)", async (t) => {
  const rows = [];
  for (const kind of ["sui", "starknet"]) {
    const b = await runBefore(kind);
    const a = await runAfter(kind);
    rows.push(b, a);
    assert.ok(a.avgPerTick * 50 < b.avgPerTick, `${kind}: ${a.avgPerTick} vs ${b.avgPerTick}`);
    assert.ok(a.peakTick < 40, `${kind}: steady peak ${a.peakTick}`);
  }
  for (const r of rows) t.diagnostic(JSON.stringify(r));
  if (process.env.COND_BENCH) console.log(JSON.stringify(rows, null, 1));
});
