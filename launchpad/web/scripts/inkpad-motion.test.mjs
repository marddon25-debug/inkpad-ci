// INK Launcher's moving pictures, offline: every scene is played frame by frame at several sizes and speeds, from the
// start and from the moment its still picture shows, and must only ever ask for shapes that can be drawn. (A splash that
// hit a column before the column had a speed once made it infinitely tall.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const S = await import("../lib/inkpad/motion/scenes.ts");
const I = await import("../lib/inkpad/motion/solid.ts");
const NAMES = Object.keys(S.SCENES);
const SIZES = [[1440, 640], [520, 260], [340, 190], [360, 110], [90, 60]];
const STEPS = [1 / 120, 1 / 60, 0.05];

/** A stand-in for the picture's element: it keeps every pin's last place, so those are checked too. */
function host() {
  const pins = new Map(), heard = {};
  return {
    pins, heard,
    querySelector: (q) => { const n = q.match(/data-pin="([^"]+)"/)[1]; if (!pins.has(n)) pins.set(n, { style: {} }); return pins.get(n); },
    addEventListener: (k, f) => { heard[k] = f; }, removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  };
}
function play(name, scene, { w, h, dt, from, secs = 24, poke = false }) {
  const el = host(), st = { w, h, t: from, dt, ptr: { x: 0, y: 0, on: false }, host: el };
  let most = 0, tallest = 0;
  for (let i = 0; i * dt < secs; i++) {
    st.t += dt;
    if (poke) { st.ptr = { x: (i * 7) % w, y: h * 0.6, on: i % 400 < 300 }; if (i % 45 === 0) el.heard.pointerdown?.({ clientX: (i * 13) % w }); }
    const shot = scene(st);
    most = Math.max(most, shot.shapes.length);
    for (const s of shot.shapes) {
      for (const k of ["x", "y", "r", "hx", "hy", "k", "tint"]) assert.ok(s[k] === undefined || Number.isFinite(s[k]), `${name} ${w}x${h} at ${st.t.toFixed(2)} s: ${k} = ${s[k]}`);
      assert.ok(s.r > 0 && s.r < Math.max(w, h), `${name} ${w}x${h}: a shape ${s.r} wide`);
      assert.ok((s.hx ?? 0) >= 0 && (s.hy ?? 0) >= 0, `${name}: a shape turned inside out`);
      tallest = Math.max(tallest, ((s.hy ?? 0) + s.r) * 2);
    }
    for (const k of ["level", "wave", "bevel", "glow", "tint"]) assert.ok(shot[k] === undefined || Number.isFinite(shot[k]), `${name}: ${k} = ${shot[k]}`);
  }
  for (const [n, p] of el.pins) assert.ok(!/NaN|Infinity|undefined/.test(`${p.style.transform} ${p.style.opacity}`), `${name}: pin ${n} at ${p.style.transform}`);
  return { most, tallest };
}

for (const name of NAMES) test(`${name}: every frame can be drawn, from the start and from its still`, () => {
  // (every size, both starts, touched and untouched; the frame rate changes from one run to the next)
  let k = 0;
  for (const [w, h] of SIZES) for (const from of [0, S.STILL_AT[name]]) for (const poke of [false, true]) {
    const { most } = play(name, S.SCENES[name](), { w, h, dt: STEPS[k++ % STEPS.length], from, poke, secs: 16 });
    assert.ok(most > 0 && most <= 40, `${name} ${w}x${h}: ${most} shapes`);
  }
});

test("the closing band: no column reaches the headline, however often it is pressed", () => {
  for (const from of [0, S.STILL_AT.keys]) for (const dt of STEPS) {
    const { tallest } = play("keys", S.SCENES.keys(), { w: 1440, h: 640, dt, from, poke: true, secs: 24 });
    assert.ok(tallest < 640 * 0.95, `a column of ${tallest.toFixed(0)} px in a band of 640`);
  }
});

test("the launch story: every point of the scroll can be drawn, forwards, backwards and jumped to", () => {
  for (const [w, h] of SIZES) {
    let at = 0;
    const scene = S.storyScene(() => at), el = host(), st = { w, h, t: 0, dt: 1 / 60, ptr: { x: 0, y: 0, on: false }, host: el };
    for (const to of [...Array.from({ length: 200 }, (_, i) => i / 199), 0.2, 1, 0, 0.5, 0.05]) {
      at = to;
      for (let i = 0; i < 6; i++) { st.t += st.dt; const shot = scene(st); assert.ok(shot.shapes.length <= 40); for (const s of shot.shapes) assert.ok([s.x, s.y, s.r, s.hx ?? 0, s.hy ?? 0].every(Number.isFinite) && s.r > 0, `story ${w}x${h} at ${to}`); }
    }
    for (const n of ["name", "ticker", "logo", "supply", "coin", "you"]) assert.ok(!/NaN/.test(el.pins.get(n)?.style.transform ?? "NaN"), `story: ${n} is not placed`);
  }
});

test("fees and holdings: real weights, none, and one that has not been read", () => {
  for (const parts of [[0.5, 0.9, 0.1, 0, 0.15], [0, 0, 0, 0, 0], [1, 1, 1, 1, 1]]) play("fees", S.feeScene(() => parts), { w: 520, h: 260, dt: 1 / 60, from: 0, poke: true });
  for (const w of [[1], [900, 50, 50], [Number.NaN, 5, 5], Array.from({ length: 40 }, (_, i) => i + 1)]) play("hold", S.holdScene(() => w), { w: 420, h: 240, dt: 1 / 60, from: 0, poke: true });
  const r = S.dropRadii([4, 1]);
  assert.ok(Math.abs((r[0] / r[1]) ** 2 - 4) < 1e-9, "a drop's area is its share: four times as much is four times the area");
});

const light = (path, most) => {
  const f = fileURLToPath(new URL(`../public/${path}`, import.meta.url));
  assert.ok(existsSync(f), `no still ${path}`);
  assert.ok(statSync(f).size < most, `${path} is ${statSync(f).size} bytes`);
};
test("every liquid picture has its still, none is heavy, and no still is left over", () => {
  const all = [...NAMES, "story", "hero"];
  for (const n of all) light(`ink-stills/${n}.webp`, 60_000);
  light("ink-stills/hero.avif", 30_000); // the page's first picture: today's browsers get this one, older ones the webp
  const kept = readdirSync(new URL("../public/ink-stills/", import.meta.url)).filter((f) => !f.startsWith("."));
  assert.deepEqual(kept.sort(), ["hero.avif", ...all.map((n) => `${n}.webp`)].sort());
});

test("every solid icon has its still, large and small, and a program of its own", () => {
  const names = Object.keys(I.SOLIDS);
  assert.ok(names.length >= 10);
  for (const n of names) {
    light(`ink-icons/${n}.webp`, 40_000);
    light(`ink-icons/${n}-s.webp`, 9_000);
    const src = I.solidSource(n), { view } = I.SOLIDS[n];
    assert.ok(src.startsWith("#version 300 es") && /void main\(\)/.test(src), `${n}: no program`);
    assert.equal((src.match(/\{/g) ?? []).length, (src.match(/\}/g) ?? []).length, `${n}: a brace is left open`);
    assert.ok(view.length === 4 && view.every(Number.isFinite) && view[3] > 0, `${n}: held at ${view}`);
  }
  assert.ok(Number.isFinite(I.SOLID_AT));
});

test("a slow screen gets fewer pixels, but never fewer than the page itself has", async () => {
  const { lightest } = await import("../lib/inkpad/motion/goo.ts");
  assert.equal(lightest(1, 1), 1); assert.equal(lightest(1, 1.5), 0.75);
  for (const dpr of [2, 2.6, 3]) assert.equal(lightest(1, dpr), 0.5625);
  for (const dpr of [0.8, 1, 1.25, 1.5, 2, 3]) { const low = lightest(1, dpr); assert.ok(low * Math.min(dpr, 2) >= Math.min(0.95, dpr), `${low} at ${dpr}`); assert.equal(lightest(low, dpr), low); }
});

test("every wallet the wallet window can name has its logo, and no logo is left over", async () => {
  const C = await import("../lib/client/wallets/core.ts"), F = await import("../lib/client/wallets/connectFlow.ts");
  const sheet = readFileSync(new URL("../components/inkpad/InkWalletSheet.tsx", import.meta.url), "utf8");
  const list = (name) => [...new RegExp(`const ${name} = (?:new Set\\()?\\[([^\\]]*)\\]`).exec(sheet)[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  const logos = list("LOGOS"), asked = new Set([...list("GET"), ...F.handoffsFor("evm").map((w) => C.walletBrand(w.name)).filter((id) => C.evmCovers(id, 57073))]);
  assert.ok(asked.size >= 6);
  for (const id of asked) assert.ok(logos.includes(id), `no logo for ${id}`);
  for (const id of logos) { assert.ok(C.CATALOG.some((c) => c.id === id), id); light(`ink-icons/wallets/${id}.webp`, 4_000); }
  assert.deepEqual(readdirSync(new URL("../public/ink-icons/wallets/", import.meta.url)).filter((f) => f.endsWith(".webp")).sort(), logos.map((n) => `${n}.webp`).sort());
});
