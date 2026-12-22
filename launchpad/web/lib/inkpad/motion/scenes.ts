// The moving pictures, each a short script for the liquid shapes engine (goo.ts). They show what a tool does, in the
// language of the mark: drops, and rounded columns rising out of ink. Illustrations only: no figure in them is data.
import type { Scene, Shape, Stage } from "./goo";

const c01 = (x: number) => Math.max(0, Math.min(1, x));
const ease = (x: number) => { const t = c01(x); return t * t * (3 - 2 * t); };
const out = (x: number) => 1 - Math.pow(1 - c01(x), 3);
const back = (x: number) => { const t = c01(x) - 1; return 1 + 2.4 * t * t * t + 1.4 * t * t; };
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** A bar of the mark: straight sides, a flat top with soft corners. `half` is half its width, `y0`/`y1` its top and foot. */
const bar = (x: number, y0: number, y1: number, half: number, tint: number, k: number): Shape => { const r = half * 0.42; return { x, y: (y0 + y1) / 2, r, hx: half - r, hy: Math.max(0, (y1 - y0) / 2 - r), tint, k }; };
/** 0..1 inside [a, b], held outside */
const span = (x: number, a: number, b: number) => c01((x - a) / (b - a));

/** Moves the element marked data-pin="name" to a point of the picture (a logo or a label riding on a shape). */
function pins(host: HTMLElement) {
  const seen = new Map<string, HTMLElement>();
  return (name: string, x: number, y: number, show = 1, size = 1, turn = 0) => {
    let el: HTMLElement | null | undefined = seen.get(name);
    if (!el || el.isConnected === false) { el = host.querySelector<HTMLElement>(`[data-pin="${name}"]`); if (el) seen.set(name, el); }
    if (!el) return; // (it may arrive later: a wallet's tokens are read after the picture starts)
    el.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) translate(-50%,-50%) scale(${Math.max(0.001, size).toFixed(3)}) rotate(${turn.toFixed(2)}deg)`;
    el.style.opacity = String(c01(show));
  };
}
const withPins = (f: (s: Stage, pin: ReturnType<typeof pins>) => ReturnType<Scene>): Scene => { let p: ReturnType<typeof pins> | null = null; return (s) => f(s, (p ??= pins(s.host))); };

/** Launch: a drop gathers, falls into the pool, and comes back up as a coin. */
export const launchScene = (): Scene => withPins(({ w, h, t }, pin) => {
  const T = 7.2, p = t % T, L = h * 0.60, X = w * 0.5, R = Math.min(h * 0.175, w * 0.16);
  const shapes: Shape[] = [];
  const fallAt = 1.7, hit = 2.15, up = ease(span(p, hit + 0.15, hit + 1.25)), down = ease(span(p, 6.2, 7.05));
  if (p < hit) {
    const g = out(p / 1.6), f = span(p, fallAt, hit), y = mix(4 + 26 * g, L + 10, f * f), r = 5 + 15 * g;
    shapes.push({ x: X, y: -14, r: 12, hx: 26 * g + 6, hy: 4, k: 34 }, { x: X, y, r, k: mix(34, 6, f) });
  } else {
    const s = p - hit;
    for (let i = 0; i < 6; i++) { const a = -1.571 + (i - 2.5) * 0.34, v = 190 + 46 * ((i * 7) % 3), y = L + Math.sin(a) * v * s + 430 * s * s; if (y < L + 12) shapes.push({ x: X + Math.cos(a) * v * s * 1.5, y, r: 5.2 - (i % 3), k: 10, tint: 0.35 }); }
    if (up > 0 && down < 1) {
      const lift = back(up) * (1 - down), y = mix(L + R * 1.4, h * 0.315 + Math.sin(t * 1.7) * 3, lift);
      shapes.push({ x: X, y, r: R, k: 44, tint: 0 }, { x: X, y, r: R * 0.78 * up * (1 - down * 0.6), k: 3, tint: 1 });
      pin("coin", X, y, span(up, 0.55, 0.9) * (1 - span(down, 0, 0.4)), 1, Math.sin(t * 1.3) * 5);
    } else pin("coin", X, L, 0);
  }
  if (p < hit) pin("coin", X, L, 0);
  const splash = p > hit ? Math.exp(-(p - hit) * 1.6) : 0;
  return { shapes, level: L, wave: 2.6 + 8 * splash, bevel: 20, glow: 0.34 };
});

/** Terminal: candles printed one after another, the newest still moving. */
export const candleScene = (): Scene => {
  const c: { o: number; c: number; h: number; l: number }[] = [];
  let age = 0, last = 0.5, goal = 0.5;
  const next = () => { const o = last; goal = Math.max(0.06, Math.min(0.94, 0.52 + (o - 0.5) * 0.80 + (Math.random() - 0.47) * 0.78)); return { o, c: o, h: o, l: o }; };
  return withPins(({ w, h, t, dt }, pin) => {
    const gap = Math.max(22, Math.min(36, w / 13)), n = Math.min(18, Math.ceil((w * 0.90) / gap) + 1);
    while (c.length < n) { const k = next(); k.c = goal; k.h = Math.max(k.o, k.c) + 0.03 + Math.random() * 0.09; k.l = Math.min(k.o, k.c) - 0.03 - Math.random() * 0.09; last = k.c; c.push(k); }
    const T = 1.25; age += dt;
    if (age >= T) { age -= T; last = c[c.length - 1].c; c.push(next()); while (c.length > n) c.shift(); }
    const live = c[c.length - 1], k = age / T;
    live.c += (mix(live.o, goal, ease(k * 1.15)) + Math.sin(t * 9) * 0.018 * (1 - k) - live.c) * Math.min(1, dt * 12);
    live.h = Math.max(live.h, live.c, live.o); live.l = Math.min(live.l, live.c, live.o);
    const Y = (v: number) => mix(h * 0.86, h * 0.16, v), X = (i: number) => w * 0.90 - (c.length - 1 - i) * gap, slide = (1 - out(k * 3)) * gap;
    const shapes: Shape[] = [];
    c.forEach((x, i) => {
      const cx = X(i) + slide, a = Y(Math.max(x.o, x.c)), b = Y(Math.min(x.o, x.c)), up = x.c >= x.o ? 1 : 0, W = gap * 0.33;
      if (cx < -10) return;
      shapes.push({ x: cx, y: (a + b) / 2, r: 5, hx: Math.max(0.5, W - 5), hy: Math.max(0.5, (b - a) / 2 - 4), tint: up, k: 5 });
      shapes.push({ x: cx, y: (Y(x.h) + Y(x.l)) / 2, r: 1.7, hx: 0, hy: Math.max(0, (Y(x.l) - Y(x.h)) / 2), tint: up, k: 3 });
    });
    pin("price", w * 0.90 + slide, Y(live.c), 1);
    return { shapes: shapes.slice(-MAXS), bevel: 11, glow: 0.24 };
  });
};
const MAXS = 40;

/** Bundler: one wallet fills many, then all of them fire at once. The wallets stand in two staggered columns, far enough
 *  apart to stay round drops at every size; a narrow space (a phone's page title) gets fewer of them. */
export const bundleScene = (rows = 4): Scene => withPins(({ w, h, t }, pin) => {
  const z = c01((w - 90) / 190), S = mix(0.5, 1, z), m = w < 200 ? Math.min(3, rows) : rows, n = m * 2;
  const T = 4.6, p = t % T, hx = w * mix(0.25, 0.13, z), hy = h * 0.5, px = w * mix(0.87, 0.90, z), shapes: Shape[] = [];
  const step = Math.min(h * 0.80 / (m - 0.25), 46), side = step * 0.46, big = step * 0.31, small = big * 0.56, mid = w * 0.51;
  const at = (i: number) => { const c = i % 2, r = (i - c) / 2; return { x: mid + (c ? side : -side) + Math.sin(t * 1.1 + i * 1.9) * 1.2 * S, y: hy + (r - (m - 1) / 2) * step + (c ? 0.25 : -0.25) * step + Math.sin(t * 1.4 + i) * 1.4 * S }; };
  let hub = 0, got = 0;
  for (let i = 0; i < n; i++) {
    const a = at(i), f = ease(span(p, 0.15 + i * 0.09, 0.95 + i * 0.09)), g = ease(span(p, 2.75 + (i % 2 ? 0 : 0.08), 3.45)), full = f * (1 - ease(span(p, 2.7, 3.0)));
    if (f > 0 && f < 1) { shapes.push({ x: mix(hx, a.x, f), y: mix(hy, a.y, f) - Math.sin(f * 3.1416) * 8 * S, r: small * 0.7, k: 12 * S, tint: 1 }); hub = Math.max(hub, 1 - f); }
    shapes.push({ x: a.x, y: a.y, r: mix(small, big, full), k: 3, tint: full });
    if (g > 0 && g < 1) shapes.push({ x: mix(a.x, px, g * g), y: mix(a.y, hy, ease(g) * 0.8), r: small * 0.9, k: 8 * S, tint: 1 });
    got = Math.max(got, span(p, 3.2, 3.5) * (1 - ease(span(p, 3.5, 4.4))));
  }
  const R = Math.min(38, h * 0.18);
  shapes.push({ x: hx, y: hy, r: (R * 0.82 + hub * 3) * mix(0.62, 1, z), k: 16 * S });
  shapes.push({ x: px, y: hy, r: 20 * S, hx: (5 + got * 3) * S, hy: (h * 0.18 + got * 9) * mix(0.8, 1, z), k: 14 * S, tint: got * 0.45 });
  pin("hub", hx, hy); pin("pool", px, hy);
  return { shapes, bevel: mix(9, 14, z), glow: 0.28 };
});

/** Bridge: drops cross from one shore to the other. */
export const bridgeScene = (): Scene => withPins(({ w, h, t }, pin) => {
  const a = { x: w * 0.15, y: h * 0.60 }, b = { x: w * 0.85, y: h * 0.60 }, R = Math.min(34, h * 0.21), shapes: Shape[] = [];
  let inb = 0;
  for (let i = 0; i < 4; i++) {
    const p = (t * 0.30 + i / 4) % 1, e = p < 0.5 ? 2 * p * p : 1 - 2 * (1 - p) * (1 - p), x = mix(a.x, b.x, e), y = mix(a.y, b.y, e) - Math.sin(e * 3.1416) * h * 0.42;
    shapes.push({ x, y, r: 4 + 7 * Math.sin(p * 3.1416), k: 26, tint: 0.2 + 0.8 * e });
    inb += Math.exp(-Math.pow((p - 0.97) * 14, 2));
  }
  shapes.push({ x: a.x, y: a.y, r: R * 0.92, k: 30, tint: 0 }, { x: b.x, y: b.y, r: R + inb * 3.5, k: 30, tint: 0 });
  pin("from", a.x, a.y); pin("to", b.x, b.y, 1, 1 + inb * 0.06);
  return { shapes, bevel: 18, glow: 0.3 };
});

/** Radii (as a part of the picture's height) for a list of weights: each drop's AREA is its share, so a wallet with twice
 *  as much is twice as big, not four times. A very small one is kept big enough to see. */
export function dropRadii(weights: readonly number[], max = 12): number[] {
  const w = weights.filter((v) => Number.isFinite(v) && v > 0).slice(0, max), sum = w.reduce((a, b) => a + b, 0);
  return sum > 0 ? w.map((v) => Math.max(0.055, 0.40 * Math.sqrt(v / sum))) : [];
}
const HANDFUL = [0.25, 0.19, 0.155, 0.125, 0.10, 0.08, 0.06, 0.05];

/** Holdings, or a token's largest wallets: drops jostling, each as large as its share. `parts()` gives the weights as
 *  they are read; with none there is a plain handful (decoration only). The pointer pushes them about, and an element
 *  marked data-pin="h0", "h1"... rides on its drop. */
export const holdScene = (parts?: () => readonly number[]): Scene => {
  const b: { x: number; y: number; vx: number; vy: number; s: number }[] = [];
  return withPins(({ w, h, t, dt, ptr }, pin) => {
    const size = parts ? dropRadii(parts()) : HANDFUL;
    while (b.length < size.length) { const i = b.length; b.push({ x: 0.5 + Math.cos(i * 2.4) * 0.22, y: 0.5 + Math.sin(i * 2.4) * 0.2, vx: 0, vy: 0, s: parts ? 0.02 : size[i] }); }
    if (b.length > size.length) b.length = size.length;
    const u = Math.min(h, w * 0.7), cx = w / 2, cy = h / 2, wide = Math.min(1.9, Math.max(1.25, w / h * 0.62));
    b.forEach((p, i) => { p.s += (size[i] - p.s) * Math.min(1, dt * 4); });
    for (const p of b) {
      p.vx += ((0.5 - p.x) * 5 + Math.sin(t * 0.7 + p.s * 40) * 0.35) * dt; p.vy += ((0.5 - p.y) * 7 + Math.cos(t * 0.6 + p.s * 50) * 0.35) * dt;
      if (ptr.on) { const dx = p.x - (0.5 + (ptr.x - cx) / u / wide), dy = p.y - (0.5 + (ptr.y - cy) / u), d = Math.hypot(dx, dy) + 0.02; if (d < 0.4) { p.vx += (dx / d) * (0.4 - d) * 16 * dt; p.vy += (dy / d) * (0.4 - d) * 16 * dt; } }
    }
    for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) {
      const p = b[i], q = b[j], dx = (q.x - p.x) * wide, dy = q.y - p.y, d = Math.hypot(dx, dy) + 1e-4, want = (p.s + q.s) * 0.94;
      if (d < want) { const f = ((want - d) / d) * 0.5, mp = q.s / (p.s + q.s); p.x -= (dx * f * mp) / wide; p.y -= dy * f * mp; q.x += (dx * f * (1 - mp)) / wide; q.y += dy * f * (1 - mp); }
    }
    for (const p of b) { p.vx *= 1 - 2.6 * dt; p.vy *= 1 - 2.6 * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.y = Math.max(p.s, Math.min(1 - p.s, p.y)); }
    return { shapes: b.map((p, i) => { const x = cx + (p.x - 0.5) * u * wide, y = cy + (p.y - 0.5) * u, r = p.s * u * 0.92; pin(`h${i}`, x, y, span(r, 9, 13), (r * 1.18) / 40); return { x, y, r, k: 9, tint: [0, 1, 0, 0.55, 1, 0, 1, 0.3][i % 8] }; }), bevel: 20, glow: 0.3 };
  });
};

/** Multisender: one drop feeds many wallets, the same measure to each. They stand apart in staggered columns, so they stay
 *  round drops at every size; a narrow space gets fewer of them. */
export const splitScene = (): Scene => ({ w, h, t }) => {
  const z = c01((w - 90) / 190), S = mix(0.5, 1, z), cols = w < 200 ? 2 : 3, m = w < 200 ? 3 : 4, n = cols * m;
  const T = 4.6, p = t % T, hx = w * mix(0.24, 0.15, z), hy = h * 0.5, cx = w * mix(0.74, 0.69, z), shapes: Shape[] = [];
  const step = Math.min(h * 0.80 / (m - 0.25), 46), gap = step * 0.98, big = step * 0.31, small = big * 0.5;
  let hub = 0;
  for (let i = 0; i < n; i++) {
    const s = (i * 5) % n, c = s % cols, r = (s - c) / cols, f = span(p, 0.15 + i * 0.1, 0.85 + i * 0.1), e = ease(f);
    const x = cx + (c - (cols - 1) / 2) * gap + Math.sin(t * 1.1 + s * 1.9) * 1.2 * S, y = hy + (r - (m - 1) / 2) * step + (c % 2 ? 0.25 : -0.25) * step + Math.sin(t * 1.4 + s) * 1.4 * S;
    const full = back(span(p, 0.8 + i * 0.1, 1.25 + i * 0.1)) * (1 - ease(span(p, 3.6, 4.1)));
    if (f > 0 && f < 1) { shapes.push({ x: mix(hx, x, e), y: mix(hy, y, e) - Math.sin(e * 3.1416) * h * 0.13, r: small * 1.1, k: 12 * S, tint: 1 }); hub = Math.max(hub, 1 - f); }
    shapes.push({ x, y, r: mix(small, big, full), k: 3, tint: c01(full) });
  }
  shapes.push({ x: hx, y: hy, r: (Math.min(38, h * 0.18) + hub * 3) * mix(0.62, 1, z), k: 16 * S });
  return { shapes, bevel: mix(9, 14, z), glow: 0.28 };
};

/** The launch, told by scrolling: `at()` is how far the reader has scrolled through it, 0 to 1. */
export const storyScene = (at: () => number): Scene => {
  let s = 0;
  const bars = [0.30, 0.44, 0.36, 0.56, 0.48, 0.70, 0.92];
  return withPins(({ w, h, t, dt }, pin) => {
    s += (at() - s) * Math.min(1, dt * 7);
    const L = h * 0.78, X = w * 0.5, u = Math.min(w, h), shapes: Shape[] = [];
    // 1. a drop takes in the name, the ticker and the picture
    const g = ease(span(s, 0.0, 0.20)), f = span(s, 0.25, 0.36), hang = 1 - ease(span(s, 0.24, 0.29));
    ["name", "ticker", "logo"].forEach((n, i) => { const k = ease(span(s, 0.02 + i * 0.055, 0.12 + i * 0.055)), a = -2.35 + i * 0.82; pin(n, mix(X + Math.cos(a) * -u * 0.40, X, k), mix(h * 0.44 - Math.sin(a) * u * 0.13 + Math.sin(t * 1.2 + i) * 5, h * 0.20, k), (1 - span(k, 0.72, 1)) * (1 - span(s, 0.24, 0.26)), mix(1, 0.35, k)); });
    if (f < 1) {
      const r = u * mix(0.045, 0.115, g) * (1 + 0.03 * Math.sin(t * 3)), y = mix(h * (0.05 + 0.13 * g), L + r * 0.4, f * f);
      shapes.push({ x: X, y: -h * 0.03, r: 14, hx: u * 0.16 * hang, hy: 6, k: u * 0.16 * hang + 2 }, { x: X, y, r, k: u * 0.17 * hang + 8 });
    }
    // 2. it lands, and comes up as a coin
    const hit = span(s, 0.36, 0.46), rise = back(span(s, 0.38, 0.52)), sit = ease(span(s, 0.54, 0.70));
    if (hit > 0 && hit < 1) for (let i = 0; i < 9; i++) { const a = -1.571 + (i - 4) * 0.24, v = u * (0.62 + 0.12 * ((i * 5) % 3)), q = hit * 0.9; const y = L + Math.sin(a) * v * q + u * 0.95 * q * q; if (y < L + 14) shapes.push({ x: X + Math.cos(a) * v * q * 1.3, y, r: u * 0.017 * (1 - hit * 0.5), k: 12, tint: 0.4 }); }
    const R = u * mix(0.155, 0.088, sit), last = bars.length - 1, bx = (i: number) => X + (i - last / 2) * u * 0.115;
    const top = (i: number) => { const k = out(span(s, 0.52 + i * 0.022, 0.66 + i * 0.022)); return (bars[i] * u * 0.50 + Math.sin(t * 1.6 + i * 1.3) * 4) * k; };
    if (s > 0.38) {
      const y1 = mix(L + R * 1.5, h * 0.40 + Math.sin(t * 1.5) * 5, rise), x = mix(X, bx(last), sit), y = mix(y1, L - top(last) - R * 1.42, sit);
      shapes.push({ x, y, r: R, k: mix(52, 12, sit) }, { x, y, r: R * 0.78, k: 3, tint: 1 });
      pin("coin", x, y, span(s, 0.43, 0.48), R / (u * 0.155), Math.sin(t * 1.2) * 5);
    } else pin("coin", X, L, 0);
    pin("supply", X + u * 0.30, h * 0.30, ease(span(s, 0.44, 0.50)) * (1 - span(s, 0.54, 0.58)));
    // 3. the market: columns grow out of the pool
    if (s > 0.51) bars.forEach((_, i) => { const q = top(i); if (q > 1) shapes.push(bar(bx(i), L - q, L + u * 0.10, u * 0.038, i % 3 === 1 ? 1 : i === last ? 0.75 : 0, 14)); });
    // 4. every trade sends a drop to its maker
    const pay = ease(span(s, 0.76, 0.84)), mx = w * 0.5 - u * 0.30, my = h * 0.17;
    if (pay > 0) {
      let got = 0;
      for (let i = 0; i < 5; i++) { const p = (t * 0.42 + i / 5) % 1, j = i % last, x = mix(bx(j), mx, ease(p)), y = mix(L - top(j) - u * 0.03, my, p) - Math.sin(p * 3.1416) * u * 0.05; shapes.push({ x, y, r: u * 0.017 * pay * (0.5 + Math.sin(p * 3.1416)), k: 22, tint: 1 }); got += Math.exp(-Math.pow((p - 0.97) * 12, 2)); }
      shapes.push({ x: mx, y: my, r: (u * mix(0.055, 0.105, span(s, 0.80, 1)) + got * 3) * pay, k: 26, tint: 0 });
    }
    pin("you", mx, my, pay, 0.8 + 0.2 * pay);
    const calm = Math.exp(-Math.pow((s - 0.37) * 30, 2));
    return { shapes: shapes.slice(0, MAXS), level: L, wave: 3 + 13 * calm, bevel: Math.max(15, u * 0.052), glow: 0.34 };
  });
};

/** Fees: one column of ink per fee, as tall as its share (`parts()` 0 to 1 each). */
export const feeScene = (parts: () => number[]): Scene => {
  const at: number[] = [], v: number[] = [];
  return withPins(({ w, h, t, dt, ptr }, pin) => {
    const p = parts(), n = p.length, L = h - 26, gap = w / n, W = Math.min(24, gap * 0.26), shapes: Shape[] = [];
    for (let i = 0; i < n; i++) {
      at[i] ??= 0; v[i] ??= 0; v[i] += ((p[i] - at[i]) * 120 - v[i] * 11) * dt; at[i] += v[i] * dt;
      const x = gap * (i + 0.5), near = ptr.on ? Math.exp(-Math.pow((ptr.x - x) / (gap * 0.5), 2)) * 7 : 0, q = Math.max(0, at[i]) * (h * 0.66) + near + 2.5 * Math.sin(t * 1.7 + i * 1.4) * Math.min(1, at[i] * 8);
      if (p[i] > 0 || at[i] > 0.004) shapes.push(bar(x, L - q - W * 0.4, L + 24, W + 1, [0, 1, 0.45, 0.12, 0.8][i % 5], 20));
      pin(`fee${i}`, x, L - q - W * 0.6 - 18);
    }
    return { shapes, level: L, wave: 2.4, bevel: 18, glow: 0.3 };
  });
};

/** The closing band: a row of columns that rise under the pointer like keys, and throw a drop when pressed. */
export const keysScene = (): Scene => {
  const y: number[] = [], v: number[] = [], fly: { x: number; y: number; vy: number; vx: number }[] = [];
  let next = -1, wired = false, tap = -1;
  return ({ w, h, t, dt, ptr, host }) => {
    if (!wired) { wired = true; host.addEventListener("pointerdown", (e) => { const r = host.getBoundingClientRect(); tap = e.clientX - r.left; }, { passive: true }); }
    const n = Math.max(7, Math.min(26, Math.round(w / 50))), gap = w / n, shapes: Shape[] = [], X = (i: number) => gap * (i + 0.5);
    if (next < 0) next = t + 0.8; // (the live picture starts at its still's moment, not at 0)
    const throwAt = (i: number) => { v[i] = (v[i] ?? 0) + 520; fly.push({ x: X(i), y: h - (y[i] ?? 0) - 14, vy: -(h * 1.35 + Math.random() * h * 0.5), vx: (Math.random() - 0.5) * 60 }); if (fly.length > 8) fly.shift(); };
    if (tap >= 0) { throwAt(Math.max(0, Math.min(n - 1, Math.floor(tap / gap)))); tap = -1; }
    if (t > next) { next = t + 0.7 + Math.random() * 1.2; throwAt(Math.floor(Math.random() * n)); }
    for (let i = 0; i < n; i++) {
      const e = Math.abs(i / (n - 1) - 0.5) * 2, idle = h * (0.10 + 0.20 * e * e) + h * 0.055 * (Math.sin(t * 1.1 + i * 0.62) + Math.sin(t * 0.7 - i * 0.35));
      const near = ptr.on ? Math.exp(-Math.pow((ptr.x - X(i)) / (gap * 2.1), 2)) * h * 0.24 : 0;
      y[i] ??= 0; v[i] ??= 0; v[i] += ((idle + near - y[i]) * 90 - v[i] * 9) * dt; y[i] += v[i] * dt;
      const q = Math.max(4, y[i]); shapes.push(bar(X(i), h - q, h + 40, gap * 0.32, i % 4 === 1 ? 1 : i % 7 === 3 ? 0.5 : 0, 10));
    }
    for (const f of [...fly]) { f.vy += h * 2.1 * dt; f.y += f.vy * dt; f.x += f.vx * dt; if (f.y > h) { fly.splice(fly.indexOf(f), 1); continue; } shapes.push({ x: f.x, y: f.y, r: gap * 0.17, k: 26, tint: 1 }); }
    return { shapes: shapes.slice(-MAXS), bevel: gap * 0.30, glow: 0.3 };
  };
};

/** Referrals: people around one drop, each sending it a little. */
export const gatherScene = (n = 6): Scene => ({ w, h, t }) => {
  const cx = w * 0.5, cy = h * 0.5, R = Math.min(40, h * 0.2), shapes: Shape[] = [];
  let got = 0;
  for (let i = 0; i < n; i++) {
    const a = t * 0.22 + (i / n) * 6.2832, x = cx + Math.cos(a) * Math.min(w * 0.36, h * 0.9), y = cy + Math.sin(a) * h * 0.34, p = (t * 0.36 + i / n) % 1, e = ease(p);
    shapes.push({ x, y, r: 9 + 1.5 * Math.sin(t * 2 + i), k: 16, tint: i % 2 ? 1 : 0.35 }, { x: mix(x, cx, e), y: mix(y, cy, e), r: 2.5 + 4.5 * Math.sin(p * 3.1416), k: 24, tint: 1 });
    got += Math.exp(-Math.pow((p - 0.96) * 14, 2));
  }
  shapes.push({ x: cx, y: cy, r: R + got * 3.5, k: 26, tint: 0 });
  return { shapes, bevel: 18, glow: 0.3 };
};

/** Buyback and burn: coins fall into the ink one after another and are gone. */
export const burnScene = (): Scene => ({ w, h, t }) => {
  const L = h * 0.66, n = 3, T = 2.7, r = Math.min(20, h * 0.1), shapes: Shape[] = [];
  let splash = 0;
  for (let i = 0; i < n; i++) {
    const q = t / T + i / n, p = q % 1, x = w * (0.26 + 0.24 * (((Math.floor(q) + i) * 7) % 3)), f = span(p, 0.12, 0.42), gone = span(p, 0.42, 0.62), grow = back(span(p, 0, 0.12));
    if (gone < 1) shapes.push({ x, y: f < 1 ? mix(h * 0.16, L, f * f) : mix(L, L + r * 1.6, gone), r: Math.max(0.5, r * grow * (1 - gone * 0.7)), k: 22, tint: 1 });
    if (p <= 0.42) continue;
    const s = (p - 0.42) * T;
    splash = Math.max(splash, Math.exp(-s * 2.4));
    for (let j = 0; j < 4; j++) { const a = -1.571 + (j - 1.5) * 0.42, v = 120 + 26 * ((j * 5) % 3), y = L + Math.sin(a) * v * s + 330 * s * s; if (y < L + 8) shapes.push({ x: x + Math.cos(a) * v * s * 1.4, y, r: 3.6 - (j % 2), k: 10, tint: 0.5 }); }
  }
  return { shapes, level: L, wave: 2.4 + 6 * splash, bevel: 16, glow: 0.32 };
};

/** The pictures a page can name, and the moment each one's still shows (public/ink-stills): the live picture starts there,
 *  so it takes over from the still without a jump. */
export const SCENES = { launch: launchScene, candles: candleScene, bundle: () => bundleScene(), bridge: bridgeScene, hold: () => holdScene(), split: () => splitScene(), keys: keysScene, gather: () => gatherScene(), burn: burnScene, docs: () => feeScene(() => [0.42, 0.86, 0.3, 0.62, 0.18]) } as const;
export type SceneName = keyof typeof SCENES;
export const STILL_AT: Record<SceneName, number> = { launch: 4.4, candles: 0.9, bundle: 1.05, bridge: 2.1, hold: 3, split: 1.6, keys: 1.6, gather: 2, burn: 1.35, docs: 3 };
