import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("../lib/client/poll.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function harness() {
  const slots = [], effects = [], calls = [], timers = new Map();
  let cursor = 0, nextTimer = 0, result;
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) { const i = cursor++; slots[i] ??= { value: typeof initial === "function" ? initial() : initial }; return [slots[i].value, value => { slots[i].value = value; }]; },
    // the server-seed context (lib/client/poll.ts PollSeed): no seed in these tests
    createContext(value) { return { value }; }, useContext() { return null; }, useMemo(fn) { return fn(); }, createElement() { return null; },
    useRef(initial) { const i = cursor++; slots[i] ??= { current: initial }; return slots[i]; },
    useCallback(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) slots[i] = { deps, fn }; return slots[i].fn; },
    useEffect(fn, deps) { const i = cursor++; const old = slots[i]; if (!same(old?.deps, deps)) effects.push(() => {
      old?.cleanup?.(); slots[i] = { deps, cleanup: fn() };
    }); },
  };
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${code}\n})`, {
    window: { addEventListener() {} }, document: { hidden: false, addEventListener() {} }, AbortController,
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
    fetch(url, init) { return new Promise(resolve => calls.push({ url, init, resolve: body => resolve(Response.json(body)) })); },
  })(id => { assert.equal(id, "react"); return react; }, mod, mod.exports);
  return {
    calls, timers,
    render(stamp, url = "/api/fixture") { cursor = 0; result = mod.exports.usePoll(url, { every: 1000, stamp }); while (effects.length) effects.shift()(); return result; },
    get result() { return result; },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

test("new inline freshness callbacks do not cancel an in-flight request or restart its subscription", async () => {
  const h = harness();
  h.render(data => data.at);
  const firstTimer = [...h.timers.keys()][0];
  const pending = h.result.refresh();
  h.render(data => data.at);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].init.signal.aborted, false);
  assert.ok(h.timers.has(firstTimer));
  h.calls[0].resolve({ at: 10 }); await pending;
  assert.equal(h.render(data => data.at).data.at, 10);
  h.unmount();
});

test("a changed freshness selector is used without accepting an older response", async () => {
  const h = harness();
  h.render(data => data.at);
  let pending = h.result.refresh(); h.calls[0].resolve({ at: 10, revision: 100 }); await pending;
  h.render(data => data.revision);
  pending = h.result.refresh(); h.calls[1].resolve({ at: 20, revision: 90 }); await pending;
  const shown = h.render(data => data.revision).data;
  assert.equal(shown.at, 10);
  assert.equal(shown.revision, 100);
  h.unmount();
});

test("unmount still aborts the last subscriber and removes its timers", async () => {
  const h = harness(); h.render(data => data.at);
  const pending = h.result.refresh();
  h.unmount();
  assert.equal(h.calls[0].init.signal.aborted, true);
  assert.equal(h.timers.size, 0);
  h.calls[0].resolve({ at: 10 }); await pending;
});
