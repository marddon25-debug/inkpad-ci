// The Stellar history path, offline: event decoding of sdk-17 plain-object XDR (real testnet
// rows in fixtures/stellar), merge/dedupe, cursor gaps, and the indexer end to end against a fake
// RPC and an in-memory store, with the replayed holder balances checked against the ledger's.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const codec = await import("../lib/stellar/codec.ts");
const h = await import("../lib/stellar/history.ts");
const ix = await import("../lib/stellar/indexer.ts");
const fx = JSON.parse(readFileSync(new URL("./fixtures/stellar/testnet-graduated-market.json", import.meta.url), "utf8"));
const cfg = { key: "stellar-testnet", padId: fx.pad };

test("getEvents rows decode into pad and token events", () => {
  const pad = fx.padEvents.map(codec.decodeRawEvent).map((d) => codec.decodePadEvent(d.topics, d.data));
  assert.deepEqual(pad.map((p) => p.kind), ["launched", "trade", "trade", "trade", "fees_claimed", "trade", "graduated"]);
  const launched = pad[0];
  assert.equal(launched.token, fx.token);
  assert.equal(launched.pair, fx.pair);
  const grad = pad.at(-1);
  assert.equal(grad.lp.toString(), fx.market.market.lp);
  assert.equal(grad.burned.toString(), fx.market.market.burned);
  const lastTrade = pad.filter((p) => p.kind === "trade").at(-1);
  assert.equal(lastTrade.graduated, true);
  assert.equal(lastTrade.realTokens, 0n);
  const tok = fx.tokenEvents.map(codec.decodeRawEvent).map((d) => codec.decodeTokenEvent(d.topics, d.data));
  assert.equal(tok[0].kind, "mint");
  assert.equal(tok[0].to, fx.pad);
  assert.equal(tok[0].amount, 10n ** 16n);
  assert.ok(tok.some((t) => t.kind === "burn" && t.from === fx.pad), "burn decodes from a bare i128");
});

test("getTransaction XDR (plain objects in sdk 17): events and the create's return value", () => {
  const evs = fx.createTx.events.contractEventsXdr.flat().map(codec.decodeContractEventXdr);
  assert.ok(evs.some((e) => e.contract === fx.pad && e.topics[0] === "launched"));
  assert.ok(evs.some((e) => e.contract === fx.token && e.topics[0] === "mint"));
  const rv = codec.returnValueFromMeta(fx.createTx.resultMetaXdr);
  assert.equal(rv[1], fx.token);
  assert.equal(typeof rv[2], "bigint");
});

test("decodeTokenEvent accepts the CAP-67 map and the bare i128", () => {
  assert.deepEqual(codec.decodeTokenEvent(["transfer", "GA", "GB"], { amount: 5n, to_muxed_id: 7n }), { kind: "transfer", from: "GA", to: "GB", amount: 5n });
  assert.deepEqual(codec.decodeTokenEvent(["burn", "GA"], 9n), { kind: "burn", from: "GA", amount: 9n });
  assert.equal(codec.decodeTokenEvent(["approve", "GA", "GB"], [1n, 2]), null);
});

test("ids and cursors map to ledgers; planResume records gaps", () => {
  const id = fx.padEvents[0].id;
  assert.equal(h.ledgerOfId(id), fx.padEvents[0].ledger);
  const s = { ...h.emptyStream(), cursor: id };
  assert.deepEqual(h.planResume(s, fx.padEvents[0].ledger - 5, fx.padEvents[0].ledger + 100, null), { cursor: id });
  const old = h.planResume(s, fx.padEvents[0].ledger + 50, fx.padEvents[0].ledger + 100, null);
  assert.equal(old.startLedger, fx.padEvents[0].ledger + 50);
  assert.deepEqual([old.gap.from, old.gap.to], [fx.padEvents[0].ledger + 1, fx.padEvents[0].ledger + 49]);
  const fresh = h.planResume(h.emptyStream(), 1000, 2000, 500);
  assert.deepEqual([fresh.startLedger, fresh.gap.from, fresh.gap.to], [1000, 500, 999]);
  assert.deepEqual(h.planResume(h.emptyStream(), 1000, 2000, 1500), { startLedger: 1500 });
});

function padItems() {
  return fx.padEvents.map(codec.decodeRawEvent).flatMap((d) => {
    const ev = codec.decodePadEvent(d.topics, d.data);
    if (ev.kind === "trade") return [{ id: d.id, ledger: d.ledger, ts: d.ts, tx: d.tx, kind: "trade", trade: ev }];
    if (ev.kind === "launched") return [{ id: d.id, ledger: d.ledger, ts: d.ts, tx: d.tx, kind: "launched" }];
    return [];
  });
}

test("mergeTrades dedupes replays and overlaps by id, and records the launch", () => {
  const items = padItems();
  const a = h.mergeTrades(h.emptyTrades(fx.token), items.slice(0, 3));
  const b = h.mergeTrades(a.next, items); // overlap: the first 3 again
  const c = h.mergeTrades(b.next, items); // a full replay
  assert.equal(b.next.trades.length, 4);
  assert.equal(c.added, 0);
  assert.equal(c.next, b.next);
  assert.equal(b.next.launchLedger, fx.createLedger);
  assert.ok(h.tradesComplete(b.next, []));
  assert.equal(h.tradesComplete(b.next, [{ from: 1, to: fx.createLedger + 1, note: "" }]), false);
  // buy: paid = net + fee; sell: received = gross - fee
  const first = b.next.trades[0];
  const ev = items.find((i) => i.kind === "trade").trade;
  assert.equal(BigInt(first.xlm), ev.xlm + ev.fee);
  const sell = b.next.trades.find((t) => !t.isBuy);
  const sev = items.find((i) => i.kind === "trade" && !i.trade.isBuy).trade;
  assert.equal(BigInt(sell.xlm), sev.xlm - sev.fee);
  const capped = h.mergeTrades(h.emptyTrades(fx.token), items, 2);
  assert.equal(capped.next.trades.length, 2);
  assert.equal(capped.next.dropped, 2);
  assert.equal(h.tradesComplete(capped.next, []), false);
});

function moves() {
  return fx.tokenEvents.map(codec.decodeRawEvent).map((d) => ({ id: d.id, move: codec.decodeTokenEvent(d.topics, d.data) }));
}

test("holder replay from the mint equals the ledger's balances; partial without it", () => {
  const all = moves();
  const r = h.applyMoves(h.emptyHolders(fx.token), all);
  assert.equal(r.fromMint, true);
  assert.equal(r.inconsistent, false);
  for (const [addr, bal] of Object.entries(fx.balances)) assert.equal(r.balances[addr] ?? "0", bal, addr);
  // replaying the same events again changes nothing
  const again = h.applyMoves({ ...h.emptyHolders(fx.token), balances: r.balances, fromMint: true, stream: { ...h.emptyStream(), lastId: r.lastId } }, all);
  assert.equal(again.applied, 0);
  assert.deepEqual(again.balances, r.balances);
  // starting after the mint: not from genesis, and a negative replay is flagged
  const late = h.applyMoves(h.emptyHolders(fx.token), all.slice(1));
  assert.equal(late.fromMint, false);
  assert.equal(late.inconsistent, true);
  assert.ok(h.holdersPartial({ ...h.emptyHolders(fx.token), ...late }));
  const top = h.topHolders(r.balances, 2);
  assert.equal(top.length, 2);
  assert.ok(top[0].balance >= top[1].balance);
});

// ── the indexer against a fake RPC ────────────────────────────────────────────────────────────
function memStore() {
  const m = new Map();
  return {
    m,
    read: async (k, empty) => ({ v: m.has(k) ? structuredClone(m.get(k)) : empty, read: true }),
    mutate: async (k, empty, apply) => {
      const cur = m.has(k) ? structuredClone(m.get(k)) : empty();
      const { next, result } = apply(cur);
      if (next !== undefined) m.set(k, structuredClone(next));
      return result;
    },
  };
}

/** A getEvents server over `rows` that scans `window` ledgers per call (like the real RPC). */
function fakeRpc(rows, { oldest, latest, window = 30, failCursorBelow = null }) {
  const calls = [];
  const cursorOf = (ledger) => `${((BigInt(ledger) << 32n) | 0xffffffffn).toString().padStart(19, "0")}-4294967295`;
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "getHealth") return { status: "healthy", oldestLedger: oldest, latestLedger: latest };
      if (method !== "getEvents") throw new Error(`unexpected ${method}`);
      const ids = params.filters[0].contractIds;
      let from;
      let afterId = "";
      if (params.pagination.cursor) {
        const at = h.ledgerOfId(params.pagination.cursor);
        if (failCursorBelow !== null && at < failCursorBelow) throw Object.assign(new Error("getEvents: cursor must be between the oldest ledger and the latest"), { retryable: false });
        afterId = params.pagination.cursor;
        from = at;
      } else {
        from = params.startLedger;
        if (from < oldest) throw new Error("getEvents: startLedger must be between the oldest ledger: 1 and the latest ledger: 2");
      }
      const to = Math.min(latest, from + window);
      const limit = params.pagination.limit;
      const hits = rows.filter((r) => ids.includes(r.contractId) && r.ledger >= from && r.ledger <= to && r.id > afterId);
      const page = hits.slice(0, limit);
      const cursor = page.length === limit ? page.at(-1).id : cursorOf(to);
      return { events: page, cursor, latestLedger: latest, oldestLedger: oldest };
    },
  };
}

test("syncPad pages through bounded scans, writes trades, and is idempotent", async () => {
  const store = memStore();
  const L = fx.createLedger;
  const rpc = fakeRpc(fx.padEvents, { oldest: L - 100, latest: L + 400, window: 7 });
  const r1 = await ix.syncPad({ rpc, store }, cfg, { maxPages: 200 });
  assert.equal(r1.caughtUp, true);
  assert.deepEqual(r1.tokens, [fx.token]);
  const blob = store.m.get(ix.tradesKey(cfg, fx.token));
  assert.equal(blob.trades.length, 4);
  assert.equal(blob.launchLedger, L);
  assert.equal(r1.stream.ledger, L + 400);
  assert.deepEqual(r1.stream.gaps, []);
  const r2 = await ix.syncPad({ rpc, store }, cfg, { maxPages: 200 });
  assert.equal(store.m.get(ix.tradesKey(cfg, fx.token)).trades.length, 4);
  assert.equal(r2.stream.lastId, r1.stream.lastId);
});

test("a page limit smaller than a ledger's events still loses nothing", async () => {
  const store = memStore();
  const L = fx.createLedger;
  const rpc = { ...fakeRpc(fx.padEvents, { oldest: L - 10, latest: L + 50, window: 1000 }) };
  const inner = rpc.call;
  rpc.call = (m, p) => inner(m, m === "getEvents" ? { ...p, pagination: { ...p.pagination, limit: 2 } } : p);
  const scan = await ix.scanEvents(rpc, [fx.pad], { startLedger: L }, { limit: 2, maxPages: 50 });
  assert.equal(scan.events.length, fx.padEvents.length);
  assert.equal(new Set(scan.events.map((e) => e.id)).size, fx.padEvents.length);
});

test("a cursor that fell out of the RPC window resumes at the oldest ledger and records the gap", async () => {
  const store = memStore();
  const L = fx.createLedger;
  // first run sees only the launch ledger
  await ix.syncPad({ rpc: fakeRpc(fx.padEvents.filter((e) => e.ledger === L), { oldest: L - 10, latest: L, window: 50 }), store }, cfg);
  // a week later the RPC no longer has L+1..L+5: the stream resumes at L+6 and says so
  const res = await ix.syncPad({ rpc: fakeRpc(fx.padEvents, { oldest: L + 6, latest: L + 300, window: 50 }), store }, cfg, { maxPages: 50 });
  assert.equal(res.stream.gaps.length, 1);
  assert.deepEqual([res.stream.gaps[0].from, res.stream.gaps[0].to], [L + 1, L + 5]);
  const blob = store.m.get(ix.tradesKey(cfg, fx.token));
  assert.equal(h.tradesComplete(blob, res.stream.gaps), false);
  // the same when the RPC itself refuses the stale cursor
  const store2 = memStore();
  await ix.syncPad({ rpc: fakeRpc(fx.padEvents.filter((e) => e.ledger === L), { oldest: L - 10, latest: L, window: 50 }), store: store2 }, cfg);
  const rpc2 = fakeRpc(fx.padEvents, { oldest: L - 10, latest: L + 300, window: 50, failCursorBelow: L + 6 });
  rpc2.call = ((orig) => async (m, p) => (m === "getHealth" && rpc2.calls.filter((c) => c.method === "getHealth").length >= 1 ? { oldestLedger: L + 6, latestLedger: L + 300 } : orig(m, p)))(rpc2.call);
  const res2 = await ix.syncPad({ rpc: rpc2, store: store2 }, cfg, { maxPages: 50 });
  assert.equal(res2.stream.gaps.length, 1);
});

test("syncToken replays holders from the launch ledger; an unknown launch is partial", async () => {
  const L = fx.createLedger;
  const store = memStore();
  const r = await ix.syncToken({ rpc: fakeRpc(fx.tokenEvents, { oldest: L - 100, latest: L + 300, window: 40 }), store }, cfg, fx.token, L, { maxPages: 50 });
  assert.equal(r.blob.fromMint, true);
  assert.equal(h.holdersPartial(r.blob), false);
  for (const [addr, bal] of Object.entries(fx.balances)) assert.equal(r.blob.balances[addr] ?? "0", bal, addr);
  // launch older than the window: starts at oldest, gap recorded, partial
  const store2 = memStore();
  const r2 = await ix.syncToken({ rpc: fakeRpc(fx.tokenEvents, { oldest: L + 1, latest: L + 300, window: 40 }), store: store2 }, cfg, fx.token, L, { maxPages: 50 });
  assert.equal(r2.blob.stream.gaps.length, 1);
  assert.ok(h.holdersPartial(r2.blob));
});

test("an unreadable store is an error, never an empty history", async () => {
  const store = { read: async (_k, empty) => ({ v: empty, read: false }), mutate: async () => { throw new Error("no"); } };
  await assert.rejects(ix.syncPad({ rpc: fakeRpc([], { oldest: 1, latest: 2 }), store }, { ...cfg, key: "x" }), /could not be read/);
});
