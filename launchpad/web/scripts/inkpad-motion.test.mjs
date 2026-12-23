// INK Launcher's moving pictures, offline: every scene is played frame by frame at several sizes and speeds, from the
// start and from the moment its still picture shows, and must only ever ask for shapes that can be drawn. (A splash that
// hit a column before the column had a speed once made it infinitely tall.)
import assert from "node:assert/strict";
import { mock, test } from "node:test";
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
  const all = [...NAMES, "story", "hero"], twice = ["fleet", "hero", "keys", "story"]; // (the large ones: AVIF for today's browsers, WebP for older ones)
  for (const n of all) light(`ink-stills/${n}.webp`, 60_000);
  for (const n of twice) light(`ink-stills/${n}.avif`, 34_000);
  const kept = readdirSync(new URL("../public/ink-stills/", import.meta.url)).filter((f) => !f.startsWith("."));
  assert.deepEqual(kept.sort(), [...twice.map((n) => `${n}.avif`), ...all.map((n) => `${n}.webp`)].sort());
});

test("every solid icon has its picture, large and small, and a program of its own; none is left over", () => {
  const names = Object.keys(I.SOLIDS);
  assert.ok(names.length >= 10);
  for (const n of names) {
    light(`ink-icons/${n}.avif`, 20_000); light(`ink-icons/${n}-s.avif`, 6_000);
    light(`ink-icons/${n}.webp`, 40_000); light(`ink-icons/${n}-s.webp`, 9_000);
    const src = I.solidSource(n), { view } = I.SOLIDS[n];
    assert.ok(src.startsWith("#version 300 es") && /void main\(\)/.test(src), `${n}: no program`);
    assert.equal((src.match(/\{/g) ?? []).length, (src.match(/\}/g) ?? []).length, `${n}: a brace is left open`);
    assert.ok(view.length === 4 && view.every(Number.isFinite) && view[3] > 0, `${n}: held at ${view}`);
  }
  assert.ok(Number.isFinite(I.SOLID_AT));
  const kept = readdirSync(new URL("../public/ink-icons/", import.meta.url)).filter((f) => /\.(avif|webp|png|svg)$/.test(f));
  assert.deepEqual(kept.sort(), [...names.flatMap((n) => [`${n}.avif`, `${n}.webp`, `${n}-s.avif`, `${n}-s.webp`]), "bar.avif", "bar.webp"].sort());
});

const css = readFileSync(new URL("../app/(inkpad)/ink/inkpad.css", import.meta.url), "utf8"), nav = readFileSync(new URL("../components/inkpad/InkNav.tsx", import.meta.url), "utf8");
/** Width and height as the WebP file itself says (a picture with transparency: VP8X). */
const webpSize = (path) => { const b = readFileSync(new URL(`../public/${path}`, import.meta.url)); assert.equal(b.toString("latin1", 12, 16), "VP8X", path); return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1]; };

test("the bottom bar: one light picture holds every layer of its icons, and each icon asks for layers that are there", () => {
  light("ink-icons/bar.avif", 24_000); light("ink-icons/bar.webp", 30_000);
  const [w, h] = webpSize("ink-icons/bar.webp"), cells = w / h;
  assert.ok(Number.isInteger(cells), `${w}x${h}`);
  assert.ok(css.includes(`calc(var(--c) * 100% / ${cells - 1}) 0 / ${cells * 100}% 100%`), `the page cuts the picture into ${cells} cells`);
  const bar = [.../const BAR: [^=]*= \{([\s\S]*?)\n\};/.exec(nav)[1].matchAll(/\["(\w+)", (\d+), (\d+)\]/g)].map((m) => ({ name: m[1], from: +m[2], n: +m[3] }));
  assert.ok(bar.length >= 5);
  const used = bar.flatMap((b) => Array.from({ length: b.n }, (_, i) => b.from + i));
  assert.deepEqual([...used].sort((a, b) => a - b), Array.from({ length: cells }, (_, i) => i), "every layer belongs to one icon");
});

test("the pictures' addresses carry the mark of the very files, so a browser may keep them for good", async () => {
  const { ART, artOf } = await import("../lib/inkpad/art.ts"), { createHash } = await import("node:crypto");
  const m = createHash("sha256"), root = fileURLToPath(new URL("../public/", import.meta.url));
  const under = (d) => readdirSync(root + d, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).flatMap((e) => (e.isDirectory() ? under(`${d}/${e.name}`) : e.name.includes(".") ? [`${d}/${e.name}`] : []));
  for (const d of ["ink-icons", "ink-stills"]) for (const f of under(d).sort()) { m.update(f); m.update(readFileSync(root + f)); }
  assert.equal(ART, m.digest("hex").slice(0, 8), "a picture changed: python3 design/pack_icons.py writes the new mark");
  assert.equal(artOf("/ink-icons/bar.avif"), `/ink-icons/bar.avif?v=${ART}`);
  // nobody names one of these pictures without it
  const src = fileURLToPath(new URL("../", import.meta.url));
  const files = ["components/inkpad", "app/(inkpad)"].flatMap(function all(d) { return readdirSync(src + d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(`${d}/${e.name}`) : /\.(tsx?|css)$/.test(e.name) ? [`${d}/${e.name}`] : [])); });
  for (const f of files) for (const l of readFileSync(src + f, "utf8").split("\n")) if (/["'`(]\/ink-(icons|stills)\//.test(l) && !/^\s*(\/\/|\*)/.test(l)) assert.match(l, /artOf\(|<Art at=/, `${f}: ${l.trim().slice(0, 120)}`);
});

test("what is pressed gives by its size: a pill flattens, a round button shrinks, a card gives a few pixels", async () => {
  const { give } = await import("../lib/inkpad/motion/press.ts");
  assert.equal(give(44, 44), "0.9");
  for (const [w, h] of [[120, 44], [343, 56], [90, 32], [70, 20]]) { const [x, y] = give(w, h).split(" ").map(Number); assert.ok(x >= 1 && (x - 1) * w <= 3.1 && y < 1 && y >= 0.91 && (1 - y) * h <= 4.1, `${w}x${h}: ${x} ${y}`); }
  for (const [w, h] of [[343, 120], [700, 500], [120, 90]]) { const s = Number(give(w, h)); assert.ok(s >= 0.96 && s < 1 && (1 - s) * Math.max(w, h) <= 6.5, `${w}x${h}: ${s}`); }
  assert.doesNotMatch(give(0, 0), /NaN|Infinity/);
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

test("what moves without end, or again with every new price and trade, is left to the graphics chip: transforms and opacity alone", () => {
  const sheets = ["inkpad.css", "ink-motion.css"].map((f) => readFileSync(new URL(`../app/(inkpad)/ink/${f}`, import.meta.url), "utf8")).join("\n");
  const named = new Set([...sheets.matchAll(/animation:\s*([\w-]+)[^;}]*\binfinite\b/g)].map((m) => m[1])), steps = (n) => { const at = sheets.indexOf(`@keyframes ${n} {`); assert.ok(at >= 0, n); let i = sheets.indexOf("{", at), deep = 0; const from = i; do { if (sheets[i] === "{") deep++; if (sheets[i] === "}") deep--; i++; } while (deep); return sheets.slice(from, i); };
  assert.ok(named.has("ink-marquee") && named.has("lq-swing"));
  for (const n of [...named, "lq-roll", "lq-fade", "lq-glow"]) {
    if (n === "lq-run") continue; // (the ink in the letters of a heading: painted, thirty times a second and only while it is in view)
    const s = steps(n);
    for (const [, p] of s.matchAll(/([a-z-]+)\s*:/g)) assert.ok(["transform", "opacity", "translate", "rotate", "scale", "animation-timing-function"].includes(p), `${n} moves ${p}`);
  }
  // (the price's flash is a second price over the first, so it has to be told what it says)
  assert.match(readFileSync(new URL("../components/inkpad/tokenParts.tsx", import.meta.url), "utf8"), /data-dir=\{last\.dir\} data-t=\{text\}/);
});

test("a movement that never ends rests while it is out of view, whenever it began, and every endless one is known", async () => {
  const R = await import("../lib/inkpad/motion/rest.ts"), sheets = ["inkpad.css", "ink-motion.css"].map((f) => readFileSync(new URL(`../app/(inkpad)/ink/${f}`, import.meta.url), "utf8")).join("\n");
  // (named in the sheets as "animation: <name> … infinite"; the wallet window is always on screen)
  const named = new Set([...sheets.matchAll(/animation:\s*([\w-]+)[^;}]*\binfinite\b/g)].map((m) => m[1]));
  assert.deepEqual([...named].filter((n) => !R.ENDLESS.has(n)).sort(), ["lq-wal-ring"]);
  assert.match(sheets, /\[data-rest\], \[data-rest\]::before, \[data-rest\]::after \{ animation-play-state: paused !important; \}/);

  class El { constructor() { this.at = new Map(); this.isConnected = true; } setAttribute(k, v) { this.at.set(k, v); } removeAttribute(k) { this.at.delete(k); } get rests() { return this.at.has("data-rest"); } }
  const watched = new Set(), heard = {}; let see = null;
  const was = { Element: globalThis.Element, IntersectionObserver: globalThis.IntersectionObserver };
  Object.assign(globalThis, { Element: El, IntersectionObserver: class { constructor(f) { see = (target, isIntersecting) => f([{ target, isIntersecting }]); } observe(e) { watched.add(e); } unobserve(e) { watched.delete(e); } disconnect() { watched.clear(); } } });
  try {
    const old = new El(), fresh = new El(), once = new El();
    mock.timers.enable({ apis: ["setTimeout"] });
    const html = new El(), page = { load: null }, awake = () => html.at.has("data-ink-awake");
    const ownerDocument = { readyState: "loading", documentElement: html, defaultView: { addEventListener: (k, f) => { page[k] = f; }, removeEventListener: (k, f) => { if (page[k] === f) page[k] = null; } } };
    let shown = null;
    const root = { ownerDocument, getAttribute: (k) => (k === "data-page" ? shown : null), addEventListener: (k, f) => { heard[k] = f; }, removeEventListener: (k) => { delete heard[k]; }, getAnimations: () => [{ animationName: "lq-run", effect: { target: old } }, { animationName: "lq-rise", effect: { target: once } }] };
    const first = R.mountRest(root);
    heard.animationstart({ animationName: "lq-bob", target: fresh }); heard.animationstart({ animationName: "lq-drop", target: once });
    assert.deepEqual([...watched], [old, fresh], "the endless ones alone");
    see(old, false); assert.equal(old.rests, true); see(old, true); assert.equal(old.rests, false);
    fresh.isConnected = false; see(fresh, false); assert.equal(watched.has(fresh), false, "one that left the page is let go");
    // while the page opens no ink runs through the letters: only once it has come, and a moment later
    // (the letters of the first heading fall into place at once: held back they are not to be seen, on a slow line for seconds)
    assert.match(sheets, /html:not\(\[data-ink-awake\]\) \.lq-wet:not\(\[data-l\]\) \{ animation-play-state: paused; \}/);
    assert.equal(sheets.match(/data-ink-awake/g).length, 1);
    assert.match(readFileSync(new URL("../components/inkpad/InkStage.tsx", import.meta.url), "utf8"), /<i key=\{i\} data-l className=\{wet \? "lq-wet" : undefined\}/);
    mock.timers.tick(R.AWAKE_MS * 2); assert.equal(awake(), false); page.load(); mock.timers.tick(R.AWAKE_MS - 1); assert.equal(awake(), false); mock.timers.tick(1); assert.equal(awake(), true);
    first(); assert.equal(watched.size, 0); assert.equal(page.load, null);
    // (when "load" never comes, all the same; and at once on a page that has come long ago)
    html.at.clear(); let off = R.mountRest(root); mock.timers.tick(R.AWAKE_MS * R.AT_LAST - 1); assert.equal(awake(), false); mock.timers.tick(1); assert.equal(awake(), true); off();
    html.at.clear(); ownerDocument.readyState = "complete"; off = R.mountRest(root); mock.timers.tick(R.AWAKE_MS); assert.equal(awake(), true);
    see(old, true);
    // letters are painted anew for every picture: a wave of ink runs through them, and then they rest
    heard.animationiteration({ animationName: "lq-bob", target: once }); assert.equal(once.rests, false, "what is only moved goes on");
    heard.animationiteration({ animationName: "lq-run", target: old }); assert.equal(old.rests, true, "after its wave"); see(old, true); assert.equal(old.rests, true, "and coming into view does not wake it");
    mock.timers.tick(R.CALM_MS + 1); assert.equal(old.rests, false, "then the next one");
    heard.animationiteration({ animationName: "lq-run", target: old }); see(old, false); mock.timers.tick(R.CALM_MS + 1); assert.equal(old.rests, true, "out of view it goes on resting"); see(old, true); assert.equal(old.rests, false);
    // the terminal stays open for hours beside other work: its heading rests four times as long
    shown = "terminal"; heard.animationiteration({ animationName: "lq-run", target: old }); mock.timers.tick(4 * R.CALM_MS - 1); assert.equal(old.rests, true); mock.timers.tick(1); assert.equal(old.rests, false);
    off(); assert.equal(heard.animationstart, undefined); assert.equal(heard.animationiteration, undefined); assert.equal(watched.size, 0);
  } finally { mock.timers.reset(); Object.assign(globalThis, was); }
});
