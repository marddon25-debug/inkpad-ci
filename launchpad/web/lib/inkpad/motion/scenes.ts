// The liquid pictures, each a short script for the shapes engine (goo.ts), in the language of the mark: drops, and rounded
// columns rising out of ink. What they are given (a wallet's holdings, the fees of a trade) is drawn to scale; the rest is
// illustration. The tools' own icons are solid.ts.
import type { Scene, Shape, Stage } from "./goo";

const c01 = (x: number) => Math.max(0, Math.min(1, x));
const ease = (x: number) => { const t = c01(x); return t * t * (3 - 2 * t); };
const out = (x: number) => 1 - Math.pow(1 - c01(x), 3);
const back = (x: number) => { const t = c01(x) - 1; return 1 + 2.4 * t * t * t + 1.4 * t * t; };
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** A bar of the mark: straight sides, a flat top with soft corners. `half` is half its width, `y0`/`y1` its top and foot. */
const bar = (x: number, y0: number, y1: number, half: number, tint: number, k: number): Shape => { const r = half * 0.42; return { x, y: (y0 + y1) / 2, r, hx: half - r, hy: Math.max(0, (y1 - y0) / 2 - r), tint, k }; };
/** The most shapes one picture may ask for (goo.ts draws no more). */
const MAXS = 40;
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

/** Radii (as a part of the picture's height) for a list of weights: each drop's AREA is its share, so a wallet with twice
 *  as much is twice as big, not four times. A very small one is kept big enough to see. */
export function dropRadii(weights: readonly number[], max = 12): number[] {
  const w = weights.filter((v) => Number.isFinite(v) && v > 0).slice(0, max), sum = w.reduce((a, b) => a + b, 0);
  return sum > 0 ? w.map((v) => Math.max(0.055, 0.40 * Math.sqrt(v / sum))) : [];
}

/** Holdings, or a token's largest wallets: drops jostling, each as large as its share. `parts()` gives the weights as
 *  they are read. The pointer pushes them about, and an element marked data-pin="h0", "h1"... rides on its drop. */
export const holdScene = (parts: () => readonly number[]): Scene => {
  const b: { x: number; y: number; vx: number; vy: number; s: number }[] = [];
  return withPins(({ w, h, t, dt, ptr }, pin) => {
    const size = dropRadii(parts());
    while (b.length < size.length) { const i = b.length; b.push({ x: 0.5 + Math.cos(i * 2.4) * 0.22, y: 0.5 + Math.sin(i * 2.4) * 0.2, vx: 0, vy: 0, s: 0.02 }); }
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

/** The Bundler: one drop parts into many, each of them buys, the columns rise with every buy, and they all run back into
 *  the one they came from. */
export const fleetScene = (): Scene => {
  const N = 12, ROUND = 9.5, tall = [0.34, 0.50, 0.44, 0.66, 0.92], off = Array.from({ length: N }, () => [0, 0]);
  return ({ w, h, t, dt, ptr }) => {
    const p = (t % ROUND) / ROUND, u = Math.min(h, w * 0.42), L = h - u * 0.075, mid = h * 0.43, shapes: Shape[] = [], mx = w * 0.5 - u * 0.86, my = mid + Math.sin(t * 1.3) * u * 0.012;
    const away = (i: number) => ease(span(p, 0.03 + i * 0.010, 0.17 + i * 0.010)) * (1 - ease(span(p, 0.73 + i * 0.007, 0.87 + i * 0.007)));
    let gone = 0, bought = 0;
    for (let i = 0; i < N; i++) { gone += away(i) / N; bought += ease(span(p, 0.365 + i * 0.024, 0.395 + i * 0.024)) / N; }
    // the columns, each a little later than the one before it
    const up = bought * (1 - ease(span(p, 0.86, 0.985)));
    tall.forEach((a, j) => { const q = back(span(up, j * 0.10, 0.60 + j * 0.10)) * a * u * 0.66 + Math.sin(t * 1.5 + j * 1.2) * 2.5; if (up > 0.01 && q > 1) shapes.push(bar(mx + u * (1.36 + j * 0.135), L - q, h + 40, u * 0.046, j % 2 ? 1 : 0.1, 15)); });
    // the one they come from
    const full = 1 + 0.10 * Math.sin(span(p, 0.86, 0.99) * 3.1416);
    shapes.push({ x: mx, y: my, r: u * mix(0.225, 0.125, gone) * full * (1 + 0.012 * Math.sin(t * 2.2)), k: u * 0.13 });
    for (let i = 0; i < N; i++) {
      const s = away(i), col = i % 4, row = (i - col) / 4, o = off[i];
      const tx = mx + u * (0.46 + col * 0.185 + (row % 2) * 0.092), ty = mid + u * (row - 1) * 0.225 + Math.sin(t * 1.1 + i * 1.9) * u * 0.012;
      const wx = ptr.on ? tx - ptr.x : 0, wy = ptr.on ? ty - ptr.y : 0, d = Math.hypot(wx, wy) + 1, away2 = ptr.on ? Math.max(0, 1 - d / (u * 0.34)) * u * 0.10 : 0;
      o[0] += ((wx / d) * away2 - o[0]) * Math.min(1, dt * 9); o[1] += ((wy / d) * away2 - o[1]) * Math.min(1, dt * 9);
      if (s < 0.02) continue;
      const press = Math.sin(span(p, 0.300 + i * 0.024, 0.360 + i * 0.024) * 3.1416);
      const x = mix(mx, tx + o[0], s), y = mix(my, ty + o[1], s) - Math.sin(s * 3.1416) * u * 0.055 * ((i % 3) - 1);
      shapes.push({ x, y, r: u * 0.058 * (0.4 + 0.6 * s) * (1 + 0.32 * press), k: mix(u * 0.12, u * 0.035, s), tint: s * Math.max(press, i % 3 === 1 ? 0.9 : 0.12) });
      // its buy, on the way to the columns
      const f = span(p, 0.325 + i * 0.024, 0.385 + i * 0.024);
      if (f > 0 && f < 1) shapes.push({ x: mix(x, mx + u * (1.36 + (i % 5) * 0.135), ease(f)), y: mix(y, L - u * 0.10, f * f) - Math.sin(f * 3.1416) * u * 0.20, r: u * 0.024 * (0.6 + 0.4 * Math.sin(f * 3.1416)), k: u * 0.05, tint: 1 });
    }
    return { shapes: shapes.slice(0, MAXS), level: L, wave: 2.6 + 2 * up, bevel: Math.max(12, u * 0.07), glow: 0.32 };
  };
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
      y[i] ??= idle; v[i] ??= 0; v[i] += ((idle + near - y[i]) * 90 - v[i] * 9) * dt; y[i] += v[i] * dt;
      const q = Math.max(4, y[i]); shapes.push(bar(X(i), h - q, h + 40, gap * 0.32, i % 4 === 1 ? 1 : i % 7 === 3 ? 0.5 : 0, 10));
    }
    for (const f of [...fly]) { f.vy += h * 2.1 * dt; f.y += f.vy * dt; f.x += f.vx * dt; if (f.y > h) { fly.splice(fly.indexOf(f), 1); continue; } shapes.push({ x: f.x, y: f.y, r: gap * 0.17, k: 26, tint: 1 }); }
    return { shapes: shapes.slice(-MAXS), bevel: gap * 0.30, glow: 0.3 };
  };
};

/** The pictures a page can name, and the moment each one's still shows (public/ink-stills): the live picture starts there,
 *  so it takes over from the still without a jump. */
export const SCENES = { keys: keysScene, fleet: fleetScene };
export type SceneName = keyof typeof SCENES;
export const STILL_AT: Record<SceneName, number> = { keys: 1.6, fleet: 6.4 };
