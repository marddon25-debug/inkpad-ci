// STARKPad speed pass 2026-12-08, item 5: the shared poll store's sessionStorage copy (lib/client/poll.ts).
//  (a) the cap is 600,000 chars (the board's 377,728-char body was over the old 300,000 and never saved);
//  (b) one write per URL per 15 s (the first at once; the newest body is flushed when the tab is hidden or left);
//  (c) a full storage drops expired, then the oldest, `poll:` copies and the write is tried once more.
// The real module runs in a vm (as scripts/poll-lifecycle.test.mjs) with a fake clock, storage, fetch and React.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../lib/client/poll.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

/** sessionStorage with a quota in chars (keys + values, like a browser's), counting every call. */
function fakeStorage(quota = Infinity) {
  const m = new Map();
  const used = () => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0);
  const s = {
    sets: 0, fails: 0, removed: [],
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      s.sets++;
      const next = used() - (m.has(k) ? k.length + m.get(k).length : 0) + k.length + String(v).length;
      if (next > quota) { s.fails++; throw Object.assign(new Error("The quota has been exceeded."), { name: "QuotaExceededError" }); }
      m.set(k, String(v));
    },
    removeItem(k) { if (m.delete(k)) s.removed.push(k); },
    keys: () => [...m.keys()],
    used,
  };
  return s;
}

/** One page load: a fresh copy of the module over `storage` (shared between loads, as in one tab). */
function page(storage, clock = { now: 1_800_000_000_000 }) {
  const calls = [], timers = new Map(), doc = {}, win = {};
  let nextTimer = 0;
  const hooks = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  function mount() {
    const slots = [], effects = [];
    let cursor = 0;
    return {
      slots, effects,
      react: {
        useState(initial) { const i = cursor++; slots[i] ??= { value: typeof initial === "function" ? initial() : initial }; return [slots[i].value, (v) => { slots[i].value = v; }]; },
        useRef(initial) { const i = cursor++; slots[i] ??= { current: initial }; return slots[i]; },
        useCallback(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) slots[i] = { deps, fn }; return slots[i].fn; },
        useEffect(fn, deps) { const i = cursor++; const old = slots[i]; if (!same(old?.deps, deps)) effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
        createContext(value) { return { value }; }, useContext() { return null; }, useMemo(fn) { return fn(); }, createElement() { return null; },
      },
      reset() { cursor = 0; },
    };
  }
  let current = null;
  // (the module calls createContext when it loads, before any hook is mounted)
  const react = new Proxy({}, { get: (_, k) => (current ?? mount()).react[k] });
  const mod = { exports: {} };
  const document = { hidden: false, addEventListener(type, fn) { doc[type] = fn; } };
  vm.runInNewContext(`(function(require,module,exports){${code}\n})`, {
    window: { addEventListener(type, fn) { win[type] = fn; } }, document, AbortController, sessionStorage: storage,
    Date: { now: () => clock.now },
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
    fetch(url, init) { return new Promise((resolve) => calls.push({ url, init, resolve: (text) => resolve(new Response(text, { status: 200 })) })); },
  })((id) => { assert.equal(id, "react"); return react; }, mod, mod.exports);
  /** A mounted usePoll(url, { persist: true }); `.set(body)` = a forced refresh answering `body` (a string). */
  function poll(url, opts = { every: 1000, persist: true }) {
    const h = mount();
    hooks.push(h);
    let result;
    const render = () => { current = h; h.reset(); result = mod.exports.usePoll(url, opts); while (h.effects.length) h.effects.shift()(); return result; };
    render();
    return {
      render,
      async set(body) { render(); const before = calls.length; const p = result.refresh(); calls[before].resolve(typeof body === "string" ? body : JSON.stringify(body)); await p; return render(); },
    };
  }
  return { poll, calls, clock, document, hide() { document.hidden = true; doc.visibilitychange(); }, show() { document.hidden = false; doc.visibilitychange(); }, leave() { win.pagehide(); }, listeners: { doc, win } };
}
const big = (n, tag = "x") => JSON.stringify({ tag, pad: "y".repeat(n) });
const stored = (s, url) => { const v = s.getItem(`poll:${url}`); return v === null ? null : JSON.parse(v.slice(v.indexOf("|") + 1)); };

test("(a) a 380 K-char answer is persisted and shown on the next page load; one over 600 K is not", async () => {
  const s = fakeStorage();
  const p1 = page(s);
  const board = big(380_000, "board");
  assert.ok(board.length > 300_000 && board.length < 600_000);
  await p1.poll("/api/board").set(board);
  assert.equal(s.getItem("poll:/api/board"), `${p1.clock.now}|${board}`, "at|body, as hydrate reads it");
  await p1.poll("/api/huge").set(big(600_001));
  assert.equal(s.getItem("poll:/api/huge"), null);
  assert.match(source, /const MAX_PERSIST_BYTES = 600_000;/);
  // the same tab, a reload 20 s later: the copy is on screen before any request answers, marked stale
  const p2 = page(s, { now: p1.clock.now + 20_000 });
  const first = p2.poll("/api/board").render();
  assert.equal(first.data?.tag, "board");
  assert.equal(first.stale, true);
  // past its persistTtl (90 s) it is not shown
  const p3 = page(s, { now: p1.clock.now + 91_000 });
  assert.equal(p3.poll("/api/board").render().data, null);
});

test("(b) one write per URL per 15 s: the first at once, later bodies held, the next one past the gap written", async () => {
  const s = fakeStorage();
  const p = page(s);
  const term = p.poll("/api/terminal/0xabc");
  await term.set({ n: 1 });
  assert.equal(s.sets, 1, "the first is written at once");
  for (const [dt, n] of [[5_000, 2], [5_000, 3]]) { p.clock.now += dt; await term.set({ n }); }
  assert.equal(s.sets, 1, "5 s and 10 s later: held");
  assert.equal(stored(s, "/api/terminal/0xabc").n, 1);
  p.clock.now += 5_000;
  const shown = await term.set({ n: 4 });
  assert.equal(s.sets, 2, "15 s after the last write: written");
  assert.equal(stored(s, "/api/terminal/0xabc").n, 4);
  assert.equal(shown.data.n, 4, "what the page shows is never throttled");
  // per URL: another poll's first write is not held by this one
  await p.poll("/api/other").set({ o: 1 });
  assert.equal(s.sets, 3);
  // an unchanged body is not rewritten at all, whatever the time
  p.clock.now += 60_000;
  await term.set({ n: 4 });
  assert.equal(s.sets, 3);
  assert.match(source, /const PERSIST_EVERY_MS = 15_000;/);
  // a poll that never asked to persist writes nothing
  await p.poll("/api/plain", { every: 1000 }).set({ z: 1 });
  assert.equal(s.getItem("poll:/api/plain"), null);
});

test("(b) the held body is flushed when the tab is hidden, and when the page is left", async () => {
  const s = fakeStorage();
  const p = page(s);
  const a = p.poll("/api/a"), b = p.poll("/api/b");
  await a.set({ n: 1 }); await b.set({ n: 1 });
  p.clock.now += 4_000;
  await a.set({ n: 2 });
  assert.equal(stored(s, "/api/a").n, 1);
  p.hide();
  assert.equal(stored(s, "/api/a").n, 2, "hidden: the newest body is saved");
  assert.equal(s.sets, 3, "only the URL that had one waiting (b was already current)");
  p.hide();
  assert.equal(s.sets, 3, "nothing waiting: nothing written");
  p.show();
  p.clock.now += 4_000;
  await b.set({ n: 2 });
  assert.equal(stored(s, "/api/b").n, 1);
  p.leave();
  assert.equal(stored(s, "/api/b").n, 2, "pagehide: saved");
  assert.equal(typeof p.listeners.win.pagehide, "function");
});

test("(c) storage full: expired poll copies go first, then the oldest; other keys are never touched; one retry", async () => {
  const s = fakeStorage(2_000);
  const now = 1_800_000_000_000;
  s.setItem("unipad.alerts.seen", "[]"); // not ours
  s.setItem("poll:/old/1", `${now - 600_000}|${"a".repeat(500)}`); // expired (10 min)
  s.setItem("poll:/old/2", `${now - 91_000}|${"b".repeat(500)}`); // expired (91 s)
  s.setItem("poll:/junk", "no bar here"); // unreadable = expired
  s.setItem("poll:/live/1", `${now - 60_000}|${"c".repeat(300)}`); // live, older
  s.setItem("poll:/live/2", `${now - 5_000}|${"d".repeat(300)}`); // live, newer
  s.sets = 0;
  const p = page(s, { now });
  await p.poll("/api/new").set(big(700));
  assert.equal(s.sets, 2, "the failed write and exactly one retry");
  assert.equal(s.fails, 1);
  assert.equal(stored(s, "/api/new").pad.length, 700, "saved on the retry");
  assert.deepEqual(s.removed.sort(), ["poll:/junk", "poll:/old/1", "poll:/old/2"], "every expired copy, and no live one (room enough)");
  assert.equal(s.getItem("unipad.alerts.seen"), "[]");
  // no expired copies left and still no room: live ones go, oldest first, only as many as needed
  s.removed.length = 0; s.sets = 0; s.fails = 0;
  await p.poll("/api/new2").set(big(600));
  assert.deepEqual(s.removed, ["poll:/live/1", "poll:/live/2"].slice(0, s.removed.length));
  assert.equal(s.removed[0], "poll:/live/1", "the oldest live copy first");
  assert.ok(stored(s, "/api/new2"), "saved on the retry");
  assert.equal(s.sets, 2);
  assert.equal(s.getItem("unipad.alerts.seen"), "[]");
});

test("a big body sweeps the other URLs' expired copies before it is written (no quota error needed); small ones do not", async () => {
  const s = fakeStorage(); // no quota: nothing here is forced by a failed write
  const now = 1_800_000_000_000;
  s.setItem("unipad.alerts.seen", "[]"); // not ours
  s.setItem("poll:/api/board?r=0", `${now - 200_000}|${big(120_000, "dead")}`); // the board before the visitor's trade
  s.setItem("poll:/api/board?r=1", `${now - 91_000}|${big(120_000, "dead")}`);
  s.setItem("poll:/api/prices", `${now - 30_000}|{"live":1}`); // live: stays
  const p = page(s, { now });
  await p.poll("/api/small").set(big(500));
  assert.deepEqual(s.removed, [], "a small body sweeps nothing");
  await p.poll("/api/board?r=2").set(big(120_000, "board"));
  assert.deepEqual(s.removed.sort(), ["poll:/api/board?r=0", "poll:/api/board?r=1"], "the dead board copies go; the live copy stays");
  assert.equal(stored(s, "/api/board?r=2").tag, "board");
  assert.ok(s.getItem("poll:/api/prices")); assert.equal(s.getItem("unipad.alerts.seen"), "[]");
  assert.equal(s.fails, 0);
  assert.match(source, /const SWEEP_OVER_CHARS = 100_000;/);
});

test("(c) nothing to drop, or still no room after dropping: the write is given up quietly (no loop, no throw)", async () => {
  const s = fakeStorage(400);
  s.setItem("someone.else", "z".repeat(380)); // the storage is full of another feature's data
  s.sets = 0;
  const p = page(s);
  const shown = await p.poll("/api/x").set(big(300));
  assert.equal(shown.data.pad.length, 300, "the page still gets its data");
  assert.equal(s.sets, 1, "nothing of ours to drop: no retry");
  assert.equal(s.getItem("someone.else").length, 380);
  // ours dropped, yet the body is larger than the whole storage: tried once more, then left
  const s2 = fakeStorage(400);
  s2.setItem("poll:/old", `1|${"q".repeat(100)}`);
  s2.sets = 0;
  await page(s2).poll("/api/y").set(big(900));
  assert.equal(s2.sets, 2);
  assert.equal(s2.getItem("poll:/api/y"), null);
  // a failed write counts for the throttle too: not retried on every poll
  const p3 = page(s);
  const x = p3.poll("/api/x");
  s.sets = 0;
  await x.set(big(300, "a")); p3.clock.now += 5_000; await x.set(big(300, "b"));
  assert.equal(s.sets, 1);
});

test("storage that throws on every call (blocked, private mode) or is missing: the hook works, nothing escapes", async () => {
  const boom = () => { throw new Error("SecurityError"); };
  const blocked = { get length() { return boom(); }, key: boom, getItem: boom, setItem: boom, removeItem: boom };
  for (const storage of [blocked, undefined]) {
    const p = page(storage);
    const h = p.poll("/api/z");
    assert.equal((await h.set({ n: 1 })).data.n, 1);
    p.clock.now += 20_000;
    assert.equal((await h.set({ n: 2 })).data.n, 2);
    p.clock.now += 1_000;
    await h.set({ n: 3 });
    assert.doesNotThrow(() => { p.hide(); p.leave(); });
  }
});

test("the module's public API is unchanged", () => {
  const exported = [...source.matchAll(/^export (?:async )?(?:function|const|interface|type) (\w+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(exported, ["PollOptions", "PollSeed", "PollSeedEntry", "Polled", "bgTimeout", "prefetch", "refreshAll", "usePoll", "usePollSeed"]); // bgTimeout: owner 2026-12-13 hidden-tab alerts
  assert.doesNotMatch(source, /^import (?!\{[^}]*\} from "react";)/m, "no new imports (the store stays one self-contained client module)");
});
