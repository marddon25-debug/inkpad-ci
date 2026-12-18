// The Arc order watcher's time sweep (lib/server/live/watcher.ts pass()). Time-based work is a cheap scan of the
// in-memory mirror every tick: expiries, and DCA rounds / TWAP slices that came due. The expiry scan used to look at
// ARMED orders only, but a fired order the user never executed ("triggered") also ends at its deadline
// (lib/live/conditionWatch.ts tickWallet). Price events only reach wallets holding an armed order on the priced
// token, so a wallet whose only open order had fired was never swept: it stayed "triggered" forever, the page kept
// offering "Execute now" on a stale trigger, the wallet never left the index and the boot loop stayed on its
// 250 ms armed cadence. Lib/live/shardWatch.ts (Sui / Starknet) already swept both; this pins the Arc watcher to it.
//
// The real watcher.ts runs here. Only its I/O is stubbed: the KV store (an in-memory compare-and-set with an
// optional gate to hold writes in flight), the price read, web push, the Arc swap feed and the stream bus. The
// sharded index (condIndex.ts), the mirror (orderBook.ts) and the order rules are the real modules.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WATCHER = "/lib/server/live/watcher.ts";
const T = () => globalThis.__arcSweep;
const STUBS = {
  "server-only": "export{}",
  "@/lib/server/kv": `
    const T = () => globalThis.__arcSweep;
    const wallet = (k) => k.startsWith("live:cond:");
    export async function kvMutate(key, empty, apply) {
      if (wallet(key) && T().gate) await T().gate;
      const s = T().store;
      const cur = structuredClone(s.has(key) ? s.get(key) : empty());
      const r = apply(cur);
      if (r && r.next !== undefined) { s.set(key, structuredClone(r.next)); if (wallet(key)) T().writes.push(key); }
      return r.result;
    }
    export async function kvLoad(key, fallback) { const s = T().store; return structuredClone(s.has(key) ? s.get(key) : fallback); }`,
  "@/lib/server/account/livePrice": `
    export async function freshQuote(chain, token) { return globalThis.__arcSweep.price(chain, token); }
    export function primeFreshQuote() {}`,
  "@/lib/server/push/push": `export async function sendPush(maker, msg) { globalThis.__arcSweep.pushes.push({ maker, ...msg }); return 1; }`,
  "./arcFeed": `
    export const arcFeedHealthy = () => false;
    export const arcFeedSubscribe = () => () => {};
    export const arcFeedWatch = async () => false;
    export const arcFeedStats = () => ({});`,
  "./bus": `
    export function busOrder(o) { globalThis.__arcSweep.bus.push(structuredClone(o)); }
    export function busPrice() {}
    export const busTokens = () => [];`,
};
registerHooks({
  resolve(spec, ctx, next) {
    const stub = STUBS[spec];
    if (stub && (!spec.startsWith("./") || ctx.parentURL?.endsWith(WATCHER))) return { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true };
    let s = spec;
    if (s.startsWith("@/")) s = pathToFileURL(path.join(ROOT, s.slice(2))).href;
    if (s.startsWith("./") || s.startsWith("../") || s.startsWith("file://")) {
      const base = s.startsWith("file://") ? s : new URL(s, ctx.parentURL).href;
      const p = fileURLToPath(base);
      if (p.endsWith(".ts") && existsSync(p)) return { url: base, shortCircuit: true, format: "module-typescript" };
      for (const ext of [".ts", ".tsx", "/index.ts"]) if (existsSync(p + ext)) return { url: pathToFileURL(p + ext).href, shortCircuit: true, format: "module-typescript" };
      return next(base, ctx);
    }
    return next(spec, ctx);
  },
});

globalThis.__arcSweep = { store: new Map(), writes: [], pushes: [], bus: [], gate: null, price: async () => null };
const { watcherTick, watcherStats, walletKey } = await import("../lib/server/live/watcher.ts");
const { shardOf, INDEX_SHARDS } = await import("../lib/live/orderBook.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");

const CHAIN = "arc-mainnet";
const HOUR = 3_600_000;
const hex = (n) => "0x" + n.toString(16).padStart(40, "0");
const TOKEN = hex(0xbeef);
const tick = () => new Promise((r) => setImmediate(r));

/** Wait until the background sync and every write / slice upkeep the tick started have finished. */
async function settle() {
  for (let i = 0; i < 200; i++) {
    await tick();
    const w = globalThis.__unipadWatch;
    if (!w || (!w.syncing && !w.ticking && w.writing.size === 0)) { await tick(); await tick(); return; }
  }
  throw new Error("the watcher never settled");
}

/** A fresh store holding these wallets, indexed the way placements leave them; a fresh watcher that has loaded them. */
async function boot(wallets) {
  const t = T();
  t.store = new Map(); t.writes = []; t.pushes = []; t.bus = []; t.gate = null; t.price = async () => null;
  const revs = Array.from({ length: INDEX_SHARDS }, () => 0);
  const rev = Date.now() - 60_000;
  for (const [maker, orders] of Object.entries(wallets)) {
    const entry = `${CHAIN}|${maker}`;
    const n = shardOf(entry);
    t.store.set(walletKey(CHAIN, maker), orders);
    t.store.set(`live:cond2:ix:${n}`, { ...(t.store.get(`live:cond2:ix:${n}`) ?? {}), [entry]: rev });
    revs[n] = rev;
  }
  t.store.set("live:cond2:revs", revs);
  delete globalThis.__unipadWatch;
  await watcherTick(); // starts the sync that loads the mirror
  await settle();
  assert.equal(globalThis.__unipadWatch.book.wallets.size, Object.keys(wallets).length, "the sync loaded every wallet");
  t.writes = []; t.pushes = []; t.bus = [];
}

const stored = (maker, id) => T().store.get(walletKey(CHAIN, maker)).find((o) => o.id === id);
const busFor = (id) => T().bus.filter((o) => o.id === id);

/** A stop-loss placed `agoMs` ago with a 1-hour expiry (sell, fires at or below `limit`). */
function stop(maker, agoMs, limit = 1) {
  return newCondition({ maker, chain: CHAIN, token: TOKEN, symbol: "FOO", side: "sell", kind: "stop", amount: "100", slippageBps: 300, limitPrice: limit, durationMs: HOUR }, Date.now() - agoMs);
}
/** The same stop after it fired `firedAgoMs` ago, never executed. */
function fired(maker, agoMs, firedAgoMs) {
  const o = stop(maker, agoMs);
  const at = Date.now() - firedAgoMs;
  return { ...o, status: "triggered", triggeredAt: at, updatedAt: at, reason: "Stop-loss hit.", lastPriceUsd: 0.9 };
}
/** A TWAP buy placed `agoMs` ago: `rounds` slices every `everyMs`, the first slice due at placement. */
function twap(maker, agoMs, everyMs = 60_000, rounds = 5) {
  return newCondition({ maker, chain: CHAIN, token: TOKEN, symbol: "FOO", side: "buy", kind: "dca", amount: "10", slippageBps: 300, dca: { everyMs, rounds, twap: true } }, Date.now() - agoMs, 0.5);
}

test("repro: a fired order nobody executed expires at its deadline, though its wallet holds no armed order", async () => {
  const maker = hex(1);
  // placed 2 h ago with a 1 h expiry, fired 10 minutes in, never executed: its deadline passed an hour ago
  const o = fired(maker, 2 * HOUR, 110 * 60_000);
  await boot({ [maker]: [o] });
  const expiredBefore = watcherStats().expired;
  await watcherTick();
  await settle();
  assert.equal(stored(maker, o.id).status, "expired", "still 'triggered' (offered for execution) an hour past its deadline");
  assert.deepEqual(busFor(o.id).map((x) => x.status), ["expired"], "the open pages are told it expired");
  assert.equal(watcherStats().expired - expiredBefore, 1);
  assert.equal(T().pushes.length, 0, "an expiry is never pushed as a trigger");
  const r = await watcherTick();
  assert.equal(r.wallets, 0, "nothing active is left, so the boot loop drops to its idle cadence");
});

test("an order still inside its deadline is left alone (fired or armed): no write, no event, no push", async () => {
  const maker = hex(2);
  const a = fired(maker, 30 * 60_000, 20 * 60_000); // 30 minutes of a 1 h expiry left
  const b = stop(maker, 30 * 60_000, 0.1);
  await boot({ [maker]: [a, b] });
  for (let i = 0; i < 3; i++) { await watcherTick(); await settle(); }
  assert.equal(stored(maker, a.id).status, "triggered");
  assert.equal(stored(maker, b.id).status, "armed");
  assert.equal(T().writes.length, 0);
  assert.equal(T().bus.length, 0);
  assert.equal(T().pushes.length, 0);
});

test("the sweep never fires: past their deadline, an armed order at a crossing price and a fired one both only expire, once", async () => {
  const maker = hex(3);
  const lateArmed = stop(maker, 2 * HOUR, 1); // past its deadline; the price below crosses it
  const lateFired = fired(maker, 2 * HOUR, 100 * 60_000); // past its deadline; the price still crosses it
  const live = stop(maker, 10 * 60_000, 0.1); // inside its deadline; not crossed
  await boot({ [maker]: [lateArmed, lateFired, live] });
  const before = { ...watcherStats() };
  T().price = async (chain, token) => (token === TOKEN ? { priceUsd: 0.5, mcapUsd: 0.5e9 } : null);
  for (let i = 0; i < 4; i++) { await watcherTick(); await settle(); }
  assert.equal(stored(maker, lateArmed.id).status, "expired");
  assert.equal(stored(maker, lateArmed.id).triggeredAt, undefined, "an expired order was never fired");
  assert.equal(stored(maker, lateFired.id).status, "expired");
  assert.equal(stored(maker, lateFired.id).triggeredAt, lateFired.triggeredAt, "the fired order keeps its one fire");
  assert.equal(stored(maker, live.id).status, "armed");
  assert.equal(T().pushes.length, 0, "no trigger push from the sweep or the price");
  assert.equal(watcherStats().triggered - before.triggered, 0);
  assert.deepEqual(busFor(lateArmed.id).map((x) => x.status), ["expired"], "one event, not one per tick");
  assert.deepEqual(busFor(lateFired.id).map((x) => x.status), ["expired"]);
  assert.equal(busFor(live.id).length, 0);
});

test("single flight: ticks that run while the expiry write is in flight never write it a second time", async () => {
  const maker = hex(4);
  const o = fired(maker, 2 * HOUR, 110 * 60_000);
  await boot({ [maker]: [o] });
  let release;
  T().gate = new Promise((r) => { release = r; });
  for (let i = 0; i < 3; i++) { await watcherTick(); await tick(); }
  assert.equal(stored(maker, o.id).status, "triggered", "held at the gate");
  assert.equal(globalThis.__unipadWatch.writing.size, 1, "one write in flight for the wallet");
  T().gate = null;
  release();
  await settle();
  for (let i = 0; i < 2; i++) { await watcherTick(); await settle(); }
  assert.equal(stored(maker, o.id).status, "expired");
  assert.equal(T().writes.length, 1, "exactly one store write");
  assert.deepEqual(busFor(o.id).map((x) => x.status), ["expired"]);
});

test("a cancelled order is never acted on: the sweep's write reads the store, so a cancel the mirror hasn't seen wins", async () => {
  const a = hex(5), b = hex(6);
  const late = fired(a, 2 * HOUR, 110 * 60_000);
  const cancelledLate = { ...stop(b, 3 * HOUR), status: "cancelled", updatedAt: Date.now() - 2 * HOUR };
  const armed = stop(b, 10 * 60_000, 0.1);
  await boot({ [a]: [late], [b]: [cancelledLate, armed] });
  // the user cancels on the OTHER machine: the store has it, this machine's mirror (index rev not re-read yet) doesn't
  const key = walletKey(CHAIN, a);
  T().store.set(key, T().store.get(key).map((o) => (o.id === late.id ? { ...o, status: "cancelled", updatedAt: Date.now() } : o)));
  for (let i = 0; i < 3; i++) { await watcherTick(); await settle(); }
  assert.equal(stored(a, late.id).status, "cancelled", "a cancel is never overwritten by an expiry");
  assert.equal(stored(b, cancelledLate.id).status, "cancelled");
  assert.equal(stored(b, armed.id).status, "armed");
  assert.equal(T().writes.length, 0, "nothing to write: a cancelled order past its deadline is not swept");
  assert.equal(T().bus.length, 0);
  assert.equal(T().pushes.length, 0);
  assert.equal(globalThis.__unipadWatch.book.wallets.get(`${CHAIN}|${a}`).orders[0].status, "cancelled", "the mirror took the store's state");
});

test("no trade before its receipt: the sweep closes a fired order as expired (never done), a due TWAP slice is only alerted", async () => {
  const a = hex(7), b = hex(8), c = hex(9);
  const late = fired(a, 2 * HOUR, 110 * 60_000);
  const due = twap(b, 30_000); // first slice due 30 s ago, inside its late window
  const lateTwap = twap(c, 4 * HOUR, 60_000, 2); // its whole schedule and the hour after it are over, nothing filled
  await boot({ [a]: [late], [b]: [due], [c]: [lateTwap] });
  for (let i = 0; i < 3; i++) { await watcherTick(); await settle(); }
  const x = stored(a, late.id);
  assert.equal(x.status, "expired", "not 'done': only the user's signed execute closes it as done");
  const d = stored(b, due.id);
  assert.equal(d.status, "armed");
  assert.equal(d.dca.done, 0, "a due slice is not a filled slice");
  assert.deepEqual(d.dca.fills, [], "a fill is recorded only from its success receipt (fillSlice)");
  assert.equal(d.dca.alertedRound, 0);
  const pushes = T().pushes.filter((p) => p.tag?.startsWith(due.id));
  assert.equal(pushes.length, 1, "one 'slice due' push for the round, not one per tick");
  assert.match(pushes[0].title, /slice 1\/5 due/);
  const l = stored(c, lateTwap.id);
  assert.equal(l.status, "expired");
  assert.deepEqual(l.dca.fills, []);
  assert.equal(T().pushes.filter((p) => p.tag?.startsWith(lateTwap.id) || p.tag === late.id).length, 0, "nothing past its deadline is pushed");
});
