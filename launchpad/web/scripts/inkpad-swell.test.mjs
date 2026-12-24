// What the pointer does to the headline (lib/inkpad/motion/ui.ts).
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

test("the headline's letters are measured again when the window has changed its size since the pointer moved", async (t) => {
  const frames = [], heard = new Map();
  Object.assign(globalThis, {
    matchMedia: (q) => ({ matches: /hover/.test(q) }), requestAnimationFrame: (f) => frames.push(f), cancelAnimationFrame: () => {},
    window: { addEventListener: (k, f) => heard.set(k, f), removeEventListener: (k) => heard.delete(k) },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { mountSwell } = await import("../lib/inkpad/motion/ui.ts");
  const letters = [0, 1, 2].map((n) => ({ style: {}, offsetLeft: n * 50, offsetWidth: 50, offsetTop: 0, offsetHeight: 100, offsetParent: null }));
  const off = mountSwell({ querySelectorAll: () => letters, getBoundingClientRect: () => ({ left: 0, top: 0, height: 100 }) });
  t.mock.timers.tick(2_000);
  heard.get("pointermove")({ clientX: 75, clientY: 50 });
  heard.get("resize")();
  frames.shift()();
  assert.match(letters[1].style.transform, /^translateY\(-.*scale\(/, "the letter under the pointer still swells");
  off();
  assert.equal(heard.size, 0);
});
