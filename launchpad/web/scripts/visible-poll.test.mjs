// lib/client/visibleInterval.ts: a poll pauses while the tab is hidden and catches up at once when it
// is shown again (10k-user audit, 2026-10-31: StockTrade's and BundleMarket's 30 s polls, among others,
// kept hitting /api/* from background tabs).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("../lib/client/visibleInterval.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function harness() {
  const intervals = new Map();
  const listeners = new Set();
  let next = 0;
  const document = {
    hidden: false,
    addEventListener(type, fn) { assert.equal(type, "visibilitychange"); listeners.add(fn); },
    removeEventListener(type, fn) { listeners.delete(fn); },
  };
  const mod = { exports: {} };
  vm.runInNewContext(`(function(module,exports){${code}\n})`, {
    document,
    setInterval(fn) { const id = ++next; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
  })(mod, mod.exports);
  return {
    mod: mod.exports, intervals, listeners,
    tick() { for (const fn of intervals.values()) fn(); },
    setHidden(h) { document.hidden = h; for (const fn of [...listeners]) fn(); },
  };
}

test("visiblePoll skips hidden ticks, refreshes once on return, and stops cleanly", () => {
  const h = harness();
  let n = 0;
  const stop = h.mod.visiblePoll(() => n++, 30_000);
  h.tick();
  assert.equal(n, 1, "a visible tick reads");
  h.setHidden(true);
  h.tick(); h.tick();
  assert.equal(n, 1, "hidden ticks do not read");
  h.setHidden(false);
  assert.equal(n, 2, "coming back after a missed tick reads at once, once");
  h.setHidden(true); h.setHidden(false);
  assert.equal(n, 2, "a quick tab switch with no missed tick does not read");
  stop();
  assert.equal(h.intervals.size, 0, "the interval is cleared");
  assert.equal(h.listeners.size, 0, "the visibility listener is removed");
});

test("visibleInterval keeps its old contract: hidden ticks skipped, an interval id returned", () => {
  const h = harness();
  let n = 0;
  const id = h.mod.visibleInterval(() => n++, 15_000);
  assert.equal(typeof id, "number");
  h.setHidden(true); h.tick();
  assert.equal(n, 0);
  h.setHidden(false); h.tick();
  assert.equal(n, 1);
  assert.equal(h.listeners.size, 0, "visibleInterval adds no listener");
});
