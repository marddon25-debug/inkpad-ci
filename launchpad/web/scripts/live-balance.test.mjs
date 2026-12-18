// The shared live-balance store (lib/client/balanceStore.ts): dedupe, union reads, pause while
// hidden, refresh after a transaction, keep-last-on-error with backoff.
import assert from "node:assert/strict";
import test from "node:test";
import { createBalanceStore, AFTER_TX_FOLLOWUPS_MS, WAKE_GAP_MS } from "../lib/client/balanceStore.ts";

function clock() {
  let now = 1_000_000, next = 0, hidden = false;
  const timers = new Map();
  const env = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++next; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    hidden: () => hidden,
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    env, timers,
    get now() { return now; },
    setHidden(v) { hidden = v; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await flush();
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = Math.max(now, due[1].at);
        timers.delete(due[0]);
        due[1].fn();
      }
      now = end;
      await flush(); await flush();
    },
  };
}

/** A reader whose calls resolve when the test says so (or at once with `auto`). */
function reader(values, { auto = true } = {}) {
  const calls = [];
  let i = 0;
  const read = (want) => {
    calls.push(want);
    const v = values[Math.min(i++, values.length - 1)];
    if (!auto) return new Promise((res, rej) => { calls[calls.length - 1] = { want, res: () => (v instanceof Error ? rej(v) : res(v)) }; });
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  };
  return { read, calls };
}

test("two panels on one balance share ONE read; a refresh during a flight is one follow-up, not one per call", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const r = reader([{ raw: "1" }, { raw: "2" }], { auto: false });
  const n = [0, 0];
  s.subscribe("sn:0xabc", { read: r.read, every: 10_000 }, () => n[0]++);
  s.subscribe("sn:0xabc", { read: r.read, every: 10_000 }, () => n[1]++);
  await c.advance(0);
  assert.equal(r.calls.length, 1, "one flight for both subscribers");
  const p1 = s.refresh("sn:0xabc"), p2 = s.refresh("0xabc"), p3 = s.refresh();
  r.calls[0].res();
  await c.advance(0);
  assert.equal(r.calls.length, 2, "three refreshes during the flight = one follow-up read");
  r.calls[1].res();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(s.get("sn:0xabc").value, { raw: "2" }, "the forced refresh resolves with the read made AFTER it was asked for");
  assert.ok(n[0] > 0 && n[1] > 0 && n[0] - n[1] <= 1, "both subscribers notified (the first also saw 'updating' before the second joined)");
});

test("a panel needing another token reads the union at once (Starknet extras)", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const r = reader([{ holdings: [] }]);
  s.subscribe("sn:0x1", { read: r.read, every: 10_000, want: ["0xb"] }, () => {});
  await c.advance(0);
  s.subscribe("sn:0x1", { read: r.read, every: 10_000, want: ["0xa", "0xb"] }, () => {});
  await c.advance(0);
  assert.deepEqual(r.calls, [["0xb"], ["0xa", "0xb"]]);
  // Already covered: no extra read.
  s.subscribe("sn:0x1", { read: r.read, every: 10_000, want: ["0xa"] }, () => {});
  await c.advance(0);
  assert.equal(r.calls.length, 2);
});

test("polls every period while visible, stops while hidden, reads at once when visible again", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const r = reader([{ raw: "1" }]);
  s.subscribe("src:a", { read: r.read, every: 10_000 }, () => {});
  await c.advance(0);
  assert.equal(r.calls.length, 1);
  await c.advance(10_000);
  assert.equal(r.calls.length, 2, "one read per interval");
  await c.advance(10_000);
  assert.equal(r.calls.length, 3);
  c.setHidden(true);
  s.wake(); // visibilitychange -> hidden
  await c.advance(120_000);
  assert.equal(r.calls.length, 3, "nothing while the tab is hidden");
  assert.equal(c.timers.size, 0, "no timer left armed in a hidden tab");
  c.setHidden(false);
  s.wake(); // visible again
  await c.advance(0);
  assert.equal(r.calls.length, 4, "visible again = read immediately");
  await c.advance(10_000);
  assert.equal(r.calls.length, 5, "and polling resumes");
});

test("focus right after a read is throttled; after the gap it reads", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const r = reader([{ raw: "1" }]);
  s.subscribe("src:a", { read: r.read, every: 10_000 }, () => {});
  await c.advance(0);
  s.wake();
  await c.advance(0);
  assert.equal(r.calls.length, 1, "a focus event within the gap does not re-read");
  await c.advance(WAKE_GAP_MS);
  s.wake();
  await c.advance(0);
  assert.equal(r.calls.length, 2);
});

test("after a transaction: read now, on confirmation, then the follow-ups; the new balance shows", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  let bal = 100n;
  const calls = [];
  s.subscribe("src:BASE:0xusdc:0xme", { read: async () => { calls.push(c.now); return { raw: String(bal) }; }, every: 60_000, tags: ["evm", "0xme"] }, () => {});
  await c.advance(0);
  assert.equal(calls.length, 1);
  let confirm;
  const confirmed = new Promise((res) => { confirm = res; });
  s.afterTx("0xme", confirmed);
  await c.advance(0);
  assert.equal(calls.length, 2, "read at once when the tx is sent");
  bal = 40n;
  await c.advance(2_000);
  confirm();
  await c.advance(0);
  assert.equal(calls.length, 3, "read again once it confirmed");
  assert.equal(s.get("src:BASE:0xusdc:0xme").value.raw, "40");
  await c.advance(Math.max(...AFTER_TX_FOLLOWUPS_MS));
  assert.equal(calls.length, 3 + AFTER_TX_FOLLOWUPS_MS.length, "plus the follow-ups for lagging nodes");
  // A tag that matches nothing reads nothing.
  s.afterTx("0xsomeoneelse");
  await c.advance(20_000);
  assert.equal(calls.length, 3 + AFTER_TX_FOLLOWUPS_MS.length);
});

test("a failed read keeps the last value (never 0), marks it stale, backs off, then recovers", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const boom = new Error("HTTP 429");
  const r = reader([{ raw: "500" }, boom, boom, boom, { raw: "480" }]);
  const states = [];
  s.subscribe("sn:0x9", { read: r.read, every: 10_000 }, () => states.push({ ...s.get("sn:0x9") }));
  await c.advance(0);
  assert.equal(s.get("sn:0x9").value.raw, "500");
  await c.advance(10_000);
  let snap = s.get("sn:0x9");
  assert.equal(snap.value.raw, "500", "the last good value survives a failure");
  assert.equal(snap.stale, true);
  assert.match(snap.error, /429/);
  assert.ok(states.every((x) => x.value === null || x.value.raw !== "0"), "never dropped to 0");
  // Backoff: the next attempt is 2x the period away, then 4x.
  const t1 = r.calls.length;
  await c.advance(19_000);
  assert.equal(r.calls.length, t1, "no retry before 2x the period");
  await c.advance(1_000);
  assert.equal(r.calls.length, t1 + 1);
  await c.advance(39_000);
  assert.equal(r.calls.length, t1 + 1, "then 4x");
  await c.advance(1_000);
  assert.equal(r.calls.length, t1 + 2);
  await c.advance(60_000);
  snap = s.get("sn:0x9");
  assert.equal(snap.value.raw, "480");
  assert.equal(snap.stale, false);
  assert.equal(snap.error, "");
});

test("shows 'updating' while a read is in flight, keeping the value", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const r = reader([{ raw: "7" }, { raw: "8" }], { auto: false });
  s.subscribe("k", { read: r.read, every: 10_000 }, () => {});
  await c.advance(0);
  assert.equal(s.get("k").refreshing, true);
  assert.equal(s.get("k").value, null);
  r.calls[0].res();
  await c.advance(0);
  assert.equal(s.get("k").refreshing, false);
  void s.refresh("k");
  await c.advance(0);
  assert.equal(s.get("k").refreshing, true);
  assert.equal(s.get("k").value.raw, "7", "previous value stays on screen while updating");
  r.calls[1].res();
  await c.advance(0);
  assert.deepEqual([s.get("k").refreshing, s.get("k").value.raw], [false, "8"]);
});

test("an identical answer keeps the same object (no re-render), and unsubscribing stops polling", async () => {
  const c = clock();
  const s = createBalanceStore(c.env);
  const r = reader([{ raw: "1" }, { raw: "1" }]);
  let n = 0;
  const off = s.subscribe("k", { read: r.read, every: 10_000 }, () => n++);
  await c.advance(0);
  const v1 = s.get("k").value;
  await c.advance(10_000);
  assert.equal(s.get("k").value, v1);
  off();
  const calls = r.calls.length;
  await c.advance(60_000);
  assert.equal(r.calls.length, calls, "no reads without subscribers");
  assert.ok(n >= 1);
});
