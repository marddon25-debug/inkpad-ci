// loop.js: the moving part of the wide header for $INKLAUNCH. One calm round of LOOP seconds that ends exactly where it starts:
// the mark hovers over the sea of ink, a drop gathers under it, falls, rings run out, and the mark's three columns answer.
// Drawn with the film's own engine (design/film/core.js, as patched by cloud.sh: the sea's small waves and the smoke repeat too).
import { H, clamp, lerp, seg, ease, place, letters } from "./core.js";
const Q = new URLSearchParams(location.search), WORD = Q.get("word") === "1";
export const TOTAL = 4; const LOOP = 4, S = {}, TAU = Math.PI * 2, G = 5.2, R = 0.95, X = -3.52, TOP = [0.031, 0.625, 0.297];
const MARK = `float cols(vec2 p, vec3 top){ float d = 1e3; for(int i=0;i<3;i++){ float t = top[i]; d = min(d, bx2(p-vec2(-.39+.39*float(i),(t-1.3)*.5), vec2(.157,(t+1.3)*.5), .155)); } return smax(d, length(p)-.985, .02); }
/** the mark, its disc running together with whatever ink (g, in the mark's own measure) hangs on it */
vec2 mark(vec3 p, vec3 top, float g){ float r = length(p.xy), disc = flat2(r-1., p.z, .13+.10*sqrt(max(0.,1.-r*r*.9)), .10); return U(vec2(smin(disc, g, .17), 2.), vec2(flat2(cols(p.xy,top), p.z-.150, .135, .055), 0.)); }`;
const rnd = (i, k = 0) => { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x); }, round = (t) => ((t % LOOP) + LOOP) % LOOP, bell = (q, d, f) => (q < 0 ? 0 : Math.exp(-q * d) * Math.sin(q * f));
// the drop: gathers from A, lets go at OFF, meets the sea at HIT
const A = 0.10, FULL = 1.05, PULL = 0.88, OFF = 1.30, RAD = 0.185, BASE = 0.13, ACC = 2.0, HANG = (m) => 1.95 + 0.040 * Math.sin((TAU * m) / LOOP - 0.6), rim = (m) => HANG(m) - R;
const ext = (m) => lerp(-0.12, BASE, ease.io(seg(m, A, FULL))) + 0.5 * ACC * Math.max(0, m - PULL) ** 2, Y0 = rim(OFF) - ext(OFF), V0 = ACC * (OFF - PULL), HIT = OFF + (-V0 + Math.sqrt(V0 * V0 + 2 * G * (Y0 - RAD * 0.7))) / G;
const beads = Array.from({ length: 8 }, (_, i) => { const a = (i / 8) * TAU + rnd(i, 3) * 0.6, out = 0.85 + 0.45 * rnd(i, 4), up = 1.20 + 0.85 * rnd(i, 5), s = 0.024 + 0.034 * rnd(i, 6); return (m) => { const q = m - HIT - 0.04; if (q < 0) return null; const y = up * q - 0.5 * G * q * q; return y < -s ? null : [X + Math.cos(a) * (0.16 + out * q), y, Math.sin(a) * (0.16 + out * q), s]; }; });
export const film = {
  words() {},
  async init() {
    const txt = WORD ? letters("$INKLAUNCH") : null, K = WORD ? 6.30 / (txt.aspect - 0.7) : 1;
    S.loop = { txt, from: 0, to: 99, P: place({ name: "loop", more: MARK, world: `vec2 d = vec2(1e3,2.);
        { vec3 q = p-vec3(${X.toFixed(3)},uK[0].x,0.); vec3 u = q; u.xz = rot(uK[0].y)*u.xz; u.yz = rot(uK[0].z)*u.yz; float f = max(length(q.xy)-${(R + 0.55).toFixed(3)}, abs(q.z)-.55);
          if(f > .6) d = vec2(f,2.); else { float g = 1e3; if(uK[1].x > .001) g = drop(p-vec3(${X.toFixed(3)},uK[1].y,0.), uK[1].x, uK[1].z, uK[1].w)/${R.toFixed(3)}; vec2 m = mark(u/${R.toFixed(3)}, uK[2].xyz, g); d = vec2(m.x*${R.toFixed(3)}*.92, m.y); } }
        if(uK[3].x > .001) d = U(d, vec2(drop(p-vec3(${X.toFixed(3)},uK[3].y,0.), uK[3].x, uK[3].z, uK[3].w)*.95, uK[6].x));
        if(uK[4].x > .004){ vec3 q = p-vec3(${X.toFixed(3)},0.,0.); float j = smin(cap(q, vec3(0.,-.2,0.), vec3(0.,uK[4].x,0.), .040), length(q-vec3(0.,uK[4].x,0.))-uK[4].y, .07); j = smin(j, egg(q+vec3(0.,.035,0.), vec3(.30,.075,.30)*uK[4].z), .16); d = U(d, vec2(j*.85, uK[6].y)); }
        ${WORD ? `{ vec3 q = (p-vec3(1.53,uK[5].x,.10))/${K.toFixed(4)}; float f = max(abs(q.y)-.55,abs(q.z)-.2); float l = f > .3 ? f : fat(line2(q.xy), q.z, .080, .050, .034); d = U(d, vec2(l*${(K * 0.86).toFixed(4)}, 0.)); }` : ""}
        return d;` }),
      cam: () => ({ ro: [0, 1.42, 15.5], to: [0, 1.375, 0], fov: 12.78, foc: 15.5, ap: 0.045 }),
      set: (t) => { const m = round(t), y = HANG(m) + 0.030 * bell(m - OFF, 3.2, 9), top = TOP.map((v, i) => v + 0.30 * bell(m - HIT - 0.10 - i * 0.17, 3.0, 6.5));
        const on = m >= A && m < OFF, r = lerp(0.05, RAD, ease.io(seg(m, A, FULL))), e = ext(m), back = m >= OFF && m < OFF + 0.35 ? 1 - ease.out(seg(m, OFF, OFF + 0.35)) : 0, q = m - OFF, fall = q >= 0 && m < HIT + 0.35;
        const hang = on ? [r, y - R - e, lerp(0.12, 0.018, ease.io(seg(m, PULL, OFF))), Math.max(0.05, e + 0.20)] : back > 0 ? [0.07, y - R + 0.10 - 0.13 * back, 0.03, 0.05] : [0, 0, 0, 0];
        const jet = Math.max(0, Math.sin(Math.PI * seg(m, HIT + 0.20, HIT + 0.95))) ** 0.8 * 0.40, ring = [[HIT, 0.060], [HIT + 0.30, 0.034], [HIT + 0.92, 0.040]].flatMap(([a, k]) => [m - a, m - a + LOOP].filter((v) => v > 0 && v < 5.2).map((v) => [X, 0, v, k * (v < 0.12 ? v / 0.12 : 1)])), b = beads.map((f) => f(m)).filter(Boolean);
        return { uT: (TAU * m) / LOOP, uK: [[y, 0.225 + 0.22 * Math.sin((TAU * m) / LOOP + 0.5), -0.03, 0], hang, [...top, 0], fall ? [RAD, Y0 - V0 * q - 0.5 * G * q * q, 0.012, lerp(0.42, 0.30, ease.out(seg(q, 0, 0.18)))] : [0, 0, 0, 0], [jet, 0.055 + 0.012 * Math.sin(m * 9), Math.min(1, jet / 0.2), 0], [1.56, 0, 0, 0], [lerp(2, 1.62, ease.io(seg(q, 0, 0.16))), 1.66, 0, 0]], uRip: ring, uBall: b, uBallM: b.map((_, i) => [2.0, 1.2, 1.7][i % 3]), uSmoke: 1, uDim: 1.05 }; } };
  },
  find: (t) => ({ on: [{ sc: S.loop, t }], fade: 1, bloom: 0.50, vig: 0.42 }),
};
