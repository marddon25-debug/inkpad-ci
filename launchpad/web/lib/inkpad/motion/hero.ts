// The home's living picture, drawn live: ink that really flows (a small fluid simulation on the graphics chip), INK
// Launcher's own mark as a glass disc floating in a pool of it, and the mark's three columns throwing drops into the air.
// The pointer stirs the ink and turns the disc; a click drops ink where it lands. Decoration only: nothing here is data.
import { finish, drop, pair, floatBuf, programs, screen, softwareGl, type Buf, type Gl, type Pair, type Prog } from "./gl";

const HEAD = `#version 300 es
precision highp float; precision highp sampler2D;
in vec2 uv; out vec4 o;
`;

// ── the fluid: move, spin, squeeze out what piles up ──
const ADVECT = `${HEAD}uniform sampler2D uV, uS; uniform vec2 uPx; uniform float uDt, uFade, uCut;
void main(){ vec2 c = uv - uDt * texture(uV, uv).xy * uPx; vec4 s = texture(uS, c) / (1. + uFade * uDt); o = uCut > 0. ? max(s - uCut*uDt, 0.) : s; }`;
const CURL = `${HEAD}uniform sampler2D uV; uniform vec2 uPx;
void main(){ float l = texture(uV, uv-vec2(uPx.x,0.)).y, r = texture(uV, uv+vec2(uPx.x,0.)).y, b = texture(uV, uv-vec2(0.,uPx.y)).x, t = texture(uV, uv+vec2(0.,uPx.y)).x; o = vec4(.5*(r-l-t+b),0.,0.,1.); }`;
const SPIN = `${HEAD}uniform sampler2D uV, uC; uniform vec2 uPx; uniform float uDt, uK;
void main(){ float l = texture(uC, uv-vec2(uPx.x,0.)).x, r = texture(uC, uv+vec2(uPx.x,0.)).x, b = texture(uC, uv-vec2(0.,uPx.y)).x, t = texture(uC, uv+vec2(0.,uPx.y)).x, c = texture(uC, uv).x;
vec2 f = .5*vec2(abs(t)-abs(b), abs(r)-abs(l)); f /= length(f)+1e-4; f *= uK*c; f.y *= -1.; o = vec4(clamp(texture(uV, uv).xy + f*uDt, -900., 900.),0.,1.); }`;
const DIV = `${HEAD}uniform sampler2D uV; uniform vec2 uPx;
void main(){ float l = texture(uV, uv-vec2(uPx.x,0.)).x, r = texture(uV, uv+vec2(uPx.x,0.)).x, b = texture(uV, uv-vec2(0.,uPx.y)).y, t = texture(uV, uv+vec2(0.,uPx.y)).y; o = vec4(.5*(r-l+t-b),0.,0.,1.); }`;
const PRESS = `${HEAD}uniform sampler2D uP, uD; uniform vec2 uPx;
void main(){ float l = texture(uP, uv-vec2(uPx.x,0.)).x, r = texture(uP, uv+vec2(uPx.x,0.)).x, b = texture(uP, uv-vec2(0.,uPx.y)).x, t = texture(uP, uv+vec2(0.,uPx.y)).x; o = vec4((l+r+b+t-texture(uD, uv).x)*.25,0.,0.,1.); }`;
const GRAD = `${HEAD}uniform sampler2D uP, uV; uniform vec2 uPx;
void main(){ float l = texture(uP, uv-vec2(uPx.x,0.)).x, r = texture(uP, uv+vec2(uPx.x,0.)).x, b = texture(uP, uv-vec2(0.,uPx.y)).x, t = texture(uP, uv+vec2(0.,uPx.y)).x; o = vec4(texture(uV, uv).xy - vec2(r-l, t-b),0.,1.); }`;
/** Pours into the fluid at up to ten places at once: push (velocity) or ink (colour). */
const MAX = 10;
const POUR = `${HEAD}uniform vec4 uE[${MAX}]; uniform vec4 uC[${MAX}]; uniform int uN; uniform float uAsp;
void main(){ vec4 s = vec4(0.); for(int i=0;i<${MAX};i++){ if(i>=uN) break; vec2 d = uv - uE[i].xy; d.x *= uAsp; s += uC[i]*exp(-dot(d,d)/(uE[i].z*uE[i].z)); } o = s; }`;

// ── the picture: the ink in the air, the pool, and the mark in glass ──
const SCENE = `${HEAD}
uniform sampler2D uD; uniform vec2 uRes, uPx; uniform vec3 uM, uTop, uLit; uniform vec4 uDrop[4], uRip[4], uQ; uniform vec3 uSpray[12]; uniform mat3 uRot; uniform float uT, uBob, uPool;
const vec3 RO = vec3(0.,.46,5.2), VIO = vec3(.443,.196,.961), LIL = vec3(.682,.525,1.), KEY = normalize(vec3(-.55,.66,.52));
const float PL = -.40, BACK = 1.1;
float fall(float a, float b, float x){ return 1.-smoothstep(a,b,x); }
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233)))*43758.5453); }

vec4 inkAt(vec2 q){
  vec2 d = texture(uD, q).rg;
  float l = texture(uD, q-vec2(uPx.x,0.)).r, r = texture(uD, q+vec2(uPx.x,0.)).r, b = texture(uD, q-vec2(0.,uPx.y)).r, t = texture(uD, q+vec2(0.,uPx.y)).r;
  vec3 n = normalize(vec3(l-r, b-t, .10+.16*d.r));
  float thin = d.r*d.r/(d.r+.16), a = 1.-exp(-3.6*thin);
  vec3 c = mix(vec3(.56,.34,1.), vec3(.25,.07,.86), smoothstep(.03,.60,d.r));
  c *= .74+.62*clamp(.35+.75*dot(n, KEY),0.,1.);
  c = mix(c, vec3(.80,.66,1.), smoothstep(.05,.62,d.g)*.94);
  c += vec3(1.,.96,1.)*smoothstep(.36,1.3,d.g)*.70;
  c += vec3(.78,.64,1.)*pow(max(dot(n, normalize(KEY+vec3(0.,0.,1.))),0.), 16.)*a*.46;
  return vec4(min(c,1.)*a, a);
}
vec2 toUv(vec2 s){ return (s*uM.z+uM.xy)/uRes; }
/** The ink behind the scene that a bent or mirrored ray meets. */
vec4 behind(vec3 p, vec3 d){
  float k = (-BACK-p.z)/min(d.z,-.06); vec2 q = (p+d*k).xy;
  return inkAt(clamp(toUv(RO.xy+(q-RO.xy)*(RO.z/(RO.z+BACK))), .002, .998));
}
float smin(float a, float b, float k){ float h = max(k-abs(a-b),0.)/k; return min(a,b)-h*h*k*.25; }
float bar(vec3 p, float x, float top){
  vec2 b = vec2(abs(p.x-x)-.090, p.y-top+.066); float d = length(max(b,0.))+min(max(b.x,b.y),0.)-.066;   // straight sides, a flat top with soft corners
  d = max(d, length(p.xy)-.955);
  vec2 w = vec2(d+.055, abs(p.z)-.235+.055);
  return min(max(w.x,w.y),0.)+length(max(w,0.))-.055;
}
float bars(vec3 p){
  float d = min(bar(p,-.39,uTop.x), min(bar(p,0.,uTop.y), bar(p,.39,uTop.z)));
  for(int i=0;i<4;i++){ vec4 s = uDrop[i]; if(s.w>.001){ vec3 q = p-vec3(s.xy,0.); q.y /= s.z; d = smin(d, (length(q)-s.w)*.85, .17); } }
  return d;
}
float disc(vec3 p){
  float r = length(p.xy), h = .065+.12*sqrt(max(0.,1.-r*r*.93));
  vec2 w = vec2(r-1.+.065, abs(p.z)-h+.065);
  return min(max(w.x,w.y),0.)+length(max(w,0.))-.065;
}
vec3 loc(vec3 p){ return uRot*(p-vec3(0.,uBob,0.)); }
float map(vec3 p){ vec3 q = loc(p); return min(disc(q), bars(q)); }
vec3 nrm(vec3 p){ vec2 e = vec2(.0025,-.0025); return normalize(e.xyy*map(p+e.xyy)+e.yyx*map(p+e.yyx)+e.yxy*map(p+e.yxy)+e.xxx*map(p+e.xxx)); }
vec3 env(vec3 r){
  float key = smoothstep(.80,.93,dot(r,KEY)), low = fall(-.85,.15,r.y);
  float strip = fall(.03,.13,abs(r.x-.70))*smoothstep(-.4,.05,r.y)*fall(.55,.98,r.y)*step(0.,r.z);
  float strip2 = fall(.02,.09,abs(r.x+.86))*smoothstep(-.5,.1,r.y)*step(-.2,r.z);
  return vec3(1.)*key*1.7+vec3(.80,.68,1.)*strip*1.5+vec3(.88,.82,1.)*strip2*.95+vec3(.84,.76,1.)*smoothstep(.45,1.,r.y)*.42+vec3(.52,.28,1.)*low*.7;
}
vec3 shade(vec3 p, vec3 rd, bool full){
  vec3 n = nrm(p), q = loc(p), r = reflect(rd,n); float dc = bars(q), dd = disc(q), nv = max(dot(n,-rd),0.), F = pow(1.-nv,5.);
  if(dc < dd){
    float lit = q.x < -.195 ? uLit.x : (q.x < .195 ? uLit.y : uLit.z), h = smoothstep(-.75,.55,q.y);
    float wrap = clamp(.50+.58*dot(n,KEY),0.,1.);
    vec3 pale = mix(vec3(.66,.50,1.), vec3(1.), smoothstep(.12,.72,wrap)), foot = mix(vec3(.24,.08,.66), vec3(.52,.30,1.), wrap);
    float wet = 0.; for(int i=0;i<4;i++){ vec4 k = uDrop[i]; if(k.w>.001){ vec3 v = q-vec3(k.xy,0.); v.y /= k.z; wet = max(wet, 1.-smoothstep(.01,.13,length(v)-k.w)); } }
    vec3 c = mix(mix(foot, pale, h), mix(vec3(.20,.05,.66), vec3(.60,.42,1.), smoothstep(.25,.95,wrap)), wet);   // a thrown drop is ink, not bar
    c += LIL*lit*.30+env(r)*(.07+.9*F)+vec3(1.)*pow(max(dot(r,KEY),0.),70.)*.9;
    return c+LIL*pow(1.-nv,2.5)*.25;
  }
  vec3 body = mix(vec3(.19,.05,.64), vec3(.58,.35,1.), clamp(.46+.62*dot(n,normalize(vec3(-.62,.62,.42))),0.,1.));
  body *= .75+.45*smoothstep(-1.,.9,q.y);
  vec3 c = body*.74;
  if(full){ vec4 k = behind(p, refract(rd,n,1./1.32)); vec3 seen = k.rgb*1.30+vec3(.38,.17,.93)*(1.-k.a)*.92; c = mix(c, body*.26+seen*.82, .46+.48*k.a); }
  c += LIL*exp(-7.5*max(dc,0.))*(.34+.30*(uLit.x+uLit.y+uLit.z));
  c += env(r)*(.075+1.1*F);
  c += vec3(.76,.62,1.)*pow(1.-nv,2.4)*.95;
  return c;
}
float march(vec3 ro, vec3 rd, float t, float end, int n, out float near){
  near = 9.;
  for(int i=0;i<n;i++){ float d = map(ro+rd*t); near = min(near,d); if(d<.0022) return t; t += d*.88; if(t>end) break; }
  return -1.;
}
float wave(vec2 p){
  float h = .0085*sin(p.x*2.9+uT*1.05)*sin(p.y*2.2-uT*.8)+.0045*sin(p.x*6.1-p.y*4.3+uT*1.7);
  for(int i=0;i<4;i++){ vec4 r = uRip[i]; if(r.w>0.){ float x = length(p-r.xy)-r.z*1.05; h += r.w*sin(x*15.)*exp(-x*x*8.)*exp(-r.z*1.15); } }
  return h;
}
void main(){
  vec2 f = uv*uRes, s = (f-uM.xy)/uM.z; vec3 rd = normalize(vec3(s,0.)-RO);
  vec4 c = inkAt(uv);
  vec2 qd = max(abs(f-uQ.xy)-uQ.zw,0.)/(uRes.y*.10); float hush = 1.-smoothstep(0.,1.,length(qd)); c *= 1.-.60*hush;
  float ds = length(s-vec2(0.,uBob));
  { float gl = .34*exp(-1.7*max(ds-.86,0.)); c += vec4(vec3(.70,.53,1.)*gl, gl*.8)*(1.-c.a); }   // light around the glass
  float tp = rd.y < -.002 ? (PL-RO.y)/rd.y : 99.;
  bool close = ds < 1.16; for(int i=0;i<4;i++) if(uDrop[i].w>.001 && length(s-uDrop[i].xy) < uDrop[i].w*uDrop[i].z*1.5+.12) close = true;
  float tm = -1., near = 9.;
  if(close) tm = march(RO, rd, 3.6, min(tp,6.8), 54, near);
  if(tm > 0.){ c = vec4(shade(RO+rd*tm, rd, true), 1.); }
  else {
    if(tp < 8.5){
      vec3 p = RO+rd*tp; float e = .018, h = wave(p.xz); vec2 g = vec2(wave(p.xz+vec2(e,0.))-h, wave(p.xz+vec2(0.,e))-h)/e;
      vec3 n = normalize(vec3(-g.x,1.,-g.y)), r = reflect(rd,n); if(r.y<.02) r = normalize(vec3(r.x,.02,r.z));
      float F = .10+.90*pow(1.-max(dot(n,-rd),0.),3.2), nn; vec3 m = vec3(.115,.020,.400);
      vec4 k = behind(p, r); vec3 sky = k.rgb*1.1+vec3(.46,.22,.98)*(1.-k.a)*.85;
      vec3 b = p-vec3(0.,.05,0.); float bb = dot(b,r), dsc = bb*bb-dot(b,b)+1.35;
      if(dsc > 0. && -bb+sqrt(dsc) > 0.){ float th = march(p, r, .03, 4.2, 26, nn); if(th > 0.) sky = shade(p+r*th, r, false)*.92; else sky += LIL*.10*exp(-9.*nn); }
      m += sky*F;
      m += vec3(1.)*pow(max(dot(r,KEY),0.),90.)*.55;
      float dm = map(p); m += vec3(.62,.42,1.)*(.55*exp(-8.*max(dm,0.)))+vec3(.95,.88,1.)*fall(.0,.030,abs(dm-.012))*.42;
      float a = exp(-max(-p.z-.2,0.)*.95)*fall(5.5,8.5,tp); a *= fall(1.8,5.2,abs(p.x)); a *= smoothstep(0.,uPool,uv.y);
      c = vec4(m*a+c.rgb*(1.-a), a+c.a*(1.-a));
    }
    if(near < .02){ float a = 1.-smoothstep(0.,2.2/uM.z*1.6,near); c = mix(c, vec4(vec3(.72,.56,1.),1.), a*.85); }
  }
  for(int i=0;i<12;i++){ vec3 k = uSpray[i]; if(k.z <= 0.) continue; vec2 v = (s-k.xy)/k.z; float d = length(v), a = fall(.86,1.,d); if(a <= 0.) continue;
    vec3 n = vec3(v, sqrt(max(0.,1.-d*d))); vec3 q = mix(vec3(.24,.06,.78), vec3(.86,.77,1.), clamp(.45+.75*dot(n,KEY),0.,1.))+vec3(1.)*pow(max(dot(reflect(vec3(0.,0.,-1.),n),KEY),0.),30.); c = mix(c, vec4(min(q,1.),1.), a); }
  c *= 1.-smoothstep(.84,1.,uv.y);   // ink that climbs to the top thins out before the picture's edge
  c.rgb += (hash(f+fract(uT))-.5)/200.;
  c = clamp(c,0.,1.); c.a = max(c.a, max(c.r, max(c.g, c.b))); o = c;   // light needs its own cover: a page clips colour brighter than its alpha
}`;

export interface HeroSpot { x: number; y: number; r: number }
export interface HeroBox { x: number; y: number; w: number; h: number }
export interface HeroOpts {
  /** where the mark floats: its centre and radius, in CSS px from the canvas's top left */
  mark: () => HeroSpot;
  /** the words: the ink is dimmed behind them so they stay easy to read */
  quiet: () => HeroBox | null;
  /** draw even without a graphics chip (tests) */
  force?: boolean;
  onLive?: () => void;
  onStill?: (why: string) => void;
}

interface Emit { x: number; y: number; r: number; vx: number; vy: number; ink: number; light: number }
interface Bead { x: number; y: number; vx: number; vy: number; w: number }
interface Fly { x: number; y: number; vy: number; w: number; life: number; bar: number }

/** the pool's level in the mark's own units (PL in the picture's program) */
const POOL = -0.4;
const REST = [0.031, 0.625, 0.297];
const BAR_X = [-0.39, 0, 0.39];
/** What each step of quality costs: canvas sharpness, ink detail, fluid detail, pressure passes. */
const LEVELS = [[1.5, 640, 144, 18], [1.15, 480, 128, 14], [0.9, 360, 104, 12], [0.7, 256, 80, 10]] as const;
/** The lightest a real graphics chip goes down to (the one below is for tests on a processor: too coarse to look at), and
 *  what that takes of each step's work. */
const LIGHTEST = 2, SHARE = [0.34, 0.58, 1, 1] as const;
/** One step of time in the picture; a slow screen takes several per frame, so the mark always rises at the same speed. */
const STEP = 1 / 30;
/** The ink runs unseen for this long (seconds, in even steps, two a frame), so that it is already in the air when the
 *  picture shows itself, at the very moment its still was taken (public/ink-stills/hero.avif). */
const OPEN = 1.8;

/** Starts the picture on `canvas` and returns a function that stops it and gives everything back. */
export function mountInkHero(canvas: HTMLCanvasElement, opts: HeroOpts): () => void {
  const still = (why: string) => { opts.onStill?.(why); return () => {}; };
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" }) as Gl | null;
  if (!gl) return still("no webgl2");
  if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) return still("no float buffers");
  if (softwareGl(gl) && !opts.force) return still("software");
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  let level = softwareGl(gl) ? LEVELS.length - 1 : coarse ? 1 : 0; // (drawn on the processor only when a test asks for it)
  let P: Prog[] = [];
  let vel: Pair | null = null, dye: Pair | null = null, prs: Pair | null = null, crl: Buf | null = null, dvg: Buf | null = null;
  let W = 1, H = 1, dpr = 1, raf = 0, last = 0, t = 0, dead = false, seen = true, awake = true, ready = false, shown = false;
  const tri = screen(gl);
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);
  const top = [...REST], tv = [0, 0, 0], lit = [0, 0, 0];
  const flies: Fly[] = [];
  const beads: Bead[] = [];
  const spray = (x: number, y: number, n: number, up: number, wide: number) => { for (let i = 0; i < n && beads.length < 12; i++) beads.push({ x: x + rnd(-0.05, 0.05), y, vx: rnd(-wide, wide), vy: rnd(up * 0.45, up), w: rnd(0.014, 0.036) }); };
  const ring = (x: number, z: number, amp: number) => { rips.unshift({ x, z, age: 0, amp }); if (rips.length > 4) rips.length = 4; };
  const rips: { x: number; z: number; age: number; amp: number }[] = [];
  let jump: { bar: number; at: number } | null = null, nextJump = 0.36, lastBar = -1;
  const ptr = { x: 0.5, y: 0.5, px: 0.5, py: 0.5, dx: 0, dy: 0, on: false, yaw: 0, pitch: 0 };
  const extra: Emit[] = [];

  const sizeTo = () => {
    const w = Math.max(1, canvas.clientWidth), h = Math.max(1, canvas.clientHeight);
    const [sharp, ink, flow] = LEVELS[level];
    // drawn a little finer than an ordinary screen shows, which smooths every edge; a phone's small, dense screen gets more
    dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1.3), coarse ? sharp * 1.35 : sharp);
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const asp = w / h, fit = (n: number): [number, number] => (asp >= 1 ? [Math.round(n * asp), n] : [n, Math.round(n / asp)]);
    const [fw, fh] = fit(flow), [iw, ih] = fit(ink);
    if (!vel || Math.abs(vel.a.w / vel.a.h - fw / fh) > 0.04 || vel.a.h !== fh) {
      drop(gl, vel, dye, prs, crl, dvg);
      vel = pair(gl, fw, fh, 2); dye = pair(gl, iw, ih, 2); prs = pair(gl, fw, fh, 1); crl = floatBuf(gl, fw, fh, 1); dvg = floatBuf(gl, fw, fh, 1);
      if (!vel || !dye || !prs || !crl || !dvg) { stop(); opts.onStill?.("no buffers"); return false; }
    }
    W = w; H = h;
    return true;
  };

  const tex = (unit: number, b: Buf, loc: WebGLUniformLocation | null) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, b.t); gl.uniform1i(loc, unit); };
  const into = (b: Buf | null) => { gl.bindFramebuffer(gl.FRAMEBUFFER, b ? b.f : null); gl.viewport(0, 0, b ? b.w : canvas.width, b ? b.h : canvas.height); };
  const use = (i: number) => { gl.useProgram(P[i].p); return P[i].u; };

  const eBuf = new Float32Array(MAX * 4), cBuf = new Float32Array(MAX * 4);
  const pour = (target: Buf, list: Emit[], what: "push" | "ink", dt: number) => {
    const n = Math.min(MAX, list.length);
    if (!n) return;
    for (let i = 0; i < n; i++) {
      const e = list[i];
      eBuf[i * 4] = e.x; eBuf[i * 4 + 1] = e.y; eBuf[i * 4 + 2] = what === "push" ? e.r * 1.35 : e.r; eBuf[i * 4 + 3] = 0;
      cBuf[i * 4] = (what === "push" ? e.vx : e.ink) * dt; cBuf[i * 4 + 1] = (what === "push" ? e.vy : e.light) * dt; cBuf[i * 4 + 2] = 0; cBuf[i * 4 + 3] = 0;
    }
    const u = use(6);
    into(target);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    gl.uniform4fv(u.uE, eBuf); gl.uniform4fv(u.uC, cBuf); gl.uniform1i(u.uN, n); gl.uniform1f(u.uAsp, W / H);
    tri();
    gl.disable(gl.BLEND);
  };

  const flow = (dt: number, list: Emit[]) => {
    if (!vel || !dye || !prs || !crl || !dvg) return;
    const px = 1 / vel.a.w, py = 1 / vel.a.h;
    pour(vel.a, list, "push", dt);
    pour(dye.a, list, "ink", dt);
    let u = use(1); into(crl); gl.uniform2f(u.uPx, px, py); tex(0, vel.a, u.uV); tri();
    u = use(2); into(vel.b); gl.uniform2f(u.uPx, px, py); gl.uniform1f(u.uDt, dt); gl.uniform1f(u.uK, 30); tex(0, vel.a, u.uV); tex(1, crl, u.uC); tri(); vel.swap();
    u = use(3); into(dvg); gl.uniform2f(u.uPx, px, py); tex(0, vel.a, u.uV); tri();
    u = use(4); gl.uniform2f(u.uPx, px, py); tex(1, dvg, u.uD);
    for (let i = 0; i < LEVELS[level][3]; i++) { into(prs.b); tex(0, prs.a, u.uP); tri(); prs.swap(); }
    u = use(5); into(vel.b); gl.uniform2f(u.uPx, px, py); tex(0, prs.a, u.uP); tex(1, vel.a, u.uV); tri(); vel.swap();
    u = use(0); gl.uniform2f(u.uPx, px, py); gl.uniform1f(u.uDt, dt);
    into(vel.b); gl.uniform1f(u.uFade, 0.34); gl.uniform1f(u.uCut, 0); tex(0, vel.a, u.uV); tex(1, vel.a, u.uS); tri(); vel.swap();
    into(dye.b); gl.uniform1f(u.uFade, 0.26); gl.uniform1f(u.uCut, 0.055); tex(0, vel.a, u.uV); tex(1, dye.a, u.uS); tri(); dye.swap();
  };

  /** One turn of the mark's life: columns breathe, one crouches and throws a drop, drops fly and burst. */
  const live = (dt: number, m: HeroSpot): Emit[] => {
    const list: Emit[] = [];
    const X = (x: number) => (m.x + x * m.r) / W, Y = (y: number) => 1 - (m.y - y * m.r) / H, k = m.r / H;
    if (!jump && t > nextJump) { let b = t < OPEN ? 1 : Math.floor(rnd(0, 3)); if (b === lastBar) b = (b + 1) % 3; lastBar = b; jump = { bar: b, at: t }; }
    for (let i = 0; i < 3; i++) {
      let goal = REST[i] + 0.045 * Math.sin(t * (0.9 + i * 0.17) + i * 2.1);
      if (jump && jump.bar === i) goal -= 0.17;
      tv[i] += ((goal - top[i]) * 95 - tv[i] * 8.5) * dt; top[i] += tv[i] * dt;
      top[i] = Math.min(top[i], 0.93);
      lit[i] = Math.max(0, lit[i] - dt * 1.5);
      list.push({ x: X(BAR_X[i]), y: Y(top[i] + 0.10 + ptr.pitch * 0.1), r: 0.07 * k * 1.9, vx: Math.sin(t * 0.9 + i * 2) * 150 + (i - 1) * 70, vy: 420 + 220 * Math.sin(t * 1.1 + i * 1.7), ink: 2.6 + 1.3 * Math.sin(t * 1.9 + i * 2.3), light: i === 1 ? 1.7 : 0.7 });
    }
    if (jump && t - jump.at > 0.24) {
      const b = jump.bar; tv[b] += 6.4; lit[b] = 1; flies.push({ x: BAR_X[b], y: top[b], vy: 2.55, w: 0.115, life: 0, bar: b });
      if (flies.length > 4) flies.shift();
      jump = null; nextJump = t + rnd(1.7, 3.1);
      ring(BAR_X[b], 0.24, 0.028); spray(BAR_X[b], top[b] + 0.1, 4, 2.2, 0.8);
    }
    for (const f of [...flies]) {
      f.life += dt; f.y += f.vy * dt; f.vy = Math.max(1.25, f.vy - dt * 0.95); f.w = 0.115 * Math.max(0, 1 - Math.max(0, f.life - 0.55) * 1.15);
      const x = X(f.x), y = Y(f.y);
      if (y > 0.97 || f.w < 0.022) {
        for (let j = 0; j < 3; j++) { const a = rnd(0, 6.283); extra.push({ x: x + Math.cos(a) * 0.01, y, r: 0.1 * k * 2.2, vx: Math.cos(a) * 1500, vy: Math.sin(a) * 1100 + 500, ink: 16, light: 13 }); }
        flies.splice(flies.indexOf(f), 1); continue;
      }
      list.push({ x, y: y - f.w * k * 0.5, r: 0.062 * k * 1.9, vx: Math.sin(f.life * 9 + f.bar) * 120, vy: 460, ink: 5.5, light: 5 });
    }
    for (let i = beads.length - 1; i >= 0; i--) {
      const b = beads[i]; b.vy -= 3.4 * dt; b.x += b.vx * dt; b.y += b.vy * dt;
      if (b.y < POOL) { ring(b.x, 0.05, 0.010 + b.w * 0.3); beads.splice(i, 1); }
    }
    for (const r of rips) r.age += dt;
    while (rips.length && rips[rips.length - 1].age > 4) rips.pop();
    if (ptr.on && (Math.abs(ptr.dx) > 1e-4 || Math.abs(ptr.dy) > 1e-4)) list.push({ x: ptr.x, y: ptr.y, r: 0.055, vx: ptr.dx * 52000, vy: ptr.dy * 52000, ink: 2.4, light: 2.6 });
    return list;
  };

  const rot = new Float32Array(9), dropU = new Float32Array(16), ripU = new Float32Array(16), sprayU = new Float32Array(36);
  const draw = (m: HeroSpot) => {
    if (!dye) return;
    const u = use(7), s = canvas.width / W;
    into(null);
    tex(0, dye.a, u.uD);
    gl.uniform2f(u.uRes, canvas.width, canvas.height); gl.uniform2f(u.uPx, 1.5 / dye.a.w, 1.5 / dye.a.h);
    gl.uniform3f(u.uM, m.x * s, (H - m.y) * s, m.r * s);
    gl.uniform3f(u.uTop, top[0], top[1], top[2]); gl.uniform3f(u.uLit, lit[0], lit[1], lit[2]);
    const yaw = ptr.yaw + 0.20 * Math.sin(t * 0.55), pitch = ptr.pitch + 0.05 * Math.sin(t * 0.8 + 1), roll = 0.035 * Math.sin(t * 0.7);
    const [cy, sy, cp, sp, cr, sr] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch), Math.cos(roll), Math.sin(roll)];
    rot.set([cr * cy + sr * sp * sy, -sr * cy + cr * sp * sy, cp * sy, sr * cp, cr * cp, -sp, -cr * sy + sr * sp * cy, sr * sy + cr * sp * cy, cp * cy]);
    gl.uniformMatrix3fv(u.uRot, false, rot);
    dropU.fill(0); flies.slice(-4).forEach((f, i) => dropU.set([f.x, f.y, 1 + Math.min(0.5, f.vy * 0.14), f.w], i * 4)); gl.uniform4fv(u.uDrop, dropU);
    ripU.fill(0); rips.slice(0, 4).forEach((r, i) => ripU.set([r.x, r.z, r.age, r.amp], i * 4)); gl.uniform4fv(u.uRip, ripU);
    sprayU.fill(0); beads.forEach((b, i) => sprayU.set([b.x, b.y, b.w], i * 3)); gl.uniform3fv(u.uSpray, sprayU);
    const q = opts.quiet();
    gl.uniform4f(u.uQ, q ? (q.x + q.w / 2) * s : -9999, q ? (H - q.y - q.h / 2) * s : -9999, q ? (q.w / 2) * s : 0, q ? (q.h / 2) * s : 0);
    gl.uniform1f(u.uT, t % 1000); gl.uniform1f(u.uBob, 0.028 * Math.sin(t * 1.1)); gl.uniform1f(u.uPool, Math.min(0.3, 90 / H));
    tri();
  };

  let slow = 0, wall = 0, calm = 0, over = 0, probe = false; const gaps: number[] = [];
  const frame = (now: number) => {
    raf = 0;
    if (dead || !seen || !awake || !ready) return;
    raf = requestAnimationFrame(frame);
    if (last && now - last < 11) return; // 60 a second is enough on a 120 Hz screen
    const gap = last ? (now - last) / 1000 : 1 / 60; last = now;
    const m = opts.mark();
    if (t < OPEN) {
      for (let i = 0; i < 2; i++) { t += STEP; const list = live(STEP, m); ptr.dx *= 0.35; ptr.dy *= 0.35; list.push(...extra.splice(0, Math.max(0, MAX - list.length))); flow(STEP, list); }
      return;
    }
    const dt = Math.min(gap, STEP), turns = Math.max(1, Math.min(5, Math.round(gap / STEP)));
    let list: Emit[] = [];
    for (let i = 0; i < turns; i++) { t += dt; list = live(dt, m); }
    ptr.dx *= 0.35; ptr.dy *= 0.35;
    list.push(...extra.splice(0, Math.max(0, MAX - list.length)));
    const turn = Math.min(1, dt * turns * 4);
    ptr.yaw += ((ptr.on ? (ptr.px - 0.5) * 0.95 : 0) - ptr.yaw) * turn;
    ptr.pitch += ((ptr.on ? (0.5 - ptr.py) * -0.42 : 0) - ptr.pitch) * turn;
    const from = probe ? finish(gl) : 0;
    flow(dt, list);
    draw(m);
    if (!shown) { shown = true; opts.onLive?.(); }
    // a machine that cannot keep up gets a lighter picture, and one that still cannot, the still one. When pictures come
    // slowly, the next one is timed: only if drawing it is what takes long does anything change
    if (probe) {
      const ms = finish(gl) - from; gaps.length = 0; wall = 0;
      // (as with the icons, goo.ts: straight to the still for a machine the lightest version would be too much for, timed three times)
      over = !opts.force && ms * SHARE[level] > 45 ? over + 1 : 0;
      if (over >= 3) { stop(); opts.onStill?.("slow"); return; }
      probe = over > 0;
      if (probe) { /* the next picture is timed too */ } else if (ms < 12) calm = now + 10_000; else if (level < LIGHTEST) { level++; sizeTo(); }
      return;
    }
    gaps.push(gap); wall += gap;
    const early = t < OPEN + 2.5, crawl = gaps.length >= 3 && wall > 1.5 && gaps.length < 16; // (a few pictures in two seconds: no need to wait for more)
    if (crawl || gaps.length >= (early ? 16 : 45)) {
      const ms = gaps.sort((a, b) => a - b)[gaps.length >> 1] * 1000; gaps.length = 0; wall = 0; // (the usual one, not the worst: a page that is still loading stutters)
      slow = ms > 24 ? slow + (crawl ? 2 : 1) : 0;
      if (slow >= (early ? 1 : 2)) { slow = 0; probe = now > calm; }
    }
  };
  const wake = () => { if (!raf && !dead && seen && awake && ready) { last = 0; raf = requestAnimationFrame(frame); } };

  const at = (e: PointerEvent) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) / Math.max(1, r.width), 1 - (e.clientY - r.top) / Math.max(1, r.height)] as const; };
  const move = (e: PointerEvent) => {
    const [x, y] = at(e);
    if (y < 0 || y > 1) { ptr.on = false; return; }
    if (ptr.on) { ptr.dx += Math.max(-0.05, Math.min(0.05, x - ptr.x)) * (W / H); ptr.dy += Math.max(-0.05, Math.min(0.05, y - ptr.y)); }
    ptr.x = x; ptr.y = y; ptr.px = x; ptr.py = y; ptr.on = true;
  };
  const tap = (e: PointerEvent) => {
    const [x, y] = at(e);
    if (y < 0 || y > 1 || x < 0 || x > 1) return;
    for (let j = 0; j < 4; j++) { const a = j * 1.571 + 0.4; extra.push({ x: x + Math.cos(a) * 0.006, y: y + Math.sin(a) * 0.006, r: 0.06, vx: Math.cos(a) * 2100, vy: Math.sin(a) * 2100, ink: 15, light: 11 }); }
    for (let i = 0; i < 3; i++) tv[i] += 1.6 + Math.random() * 1.6;
    const m = opts.mark(); spray((x * W - m.x) / m.r, (m.y - (1 - y) * H) / m.r, 6, 1.9, 1.3);
  };
  const leave = () => { ptr.on = false; };
  const vis = () => { awake = !document.hidden; wake(); };
  const io = new IntersectionObserver((x) => { seen = x.some((e) => e.isIntersecting); wake(); }, { rootMargin: "40px" });
  const ro = new ResizeObserver(() => { if (ready && !dead) sizeTo(); });
  const lost = (e: Event) => { e.preventDefault(); stop(); opts.onStill?.("lost"); };

  const unload = programs(gl, [ADVECT, CURL, SPIN, DIV, PRESS, GRAD, POUR, SCENE], (list) => {
    if (dead) return;
    P = list; ready = true;
    if (!sizeTo()) return;
    wake();
  }, (why) => { stop(); opts.onStill?.(why); });
  io.observe(canvas); ro.observe(canvas);
  window.addEventListener("pointermove", move, { passive: true });
  window.addEventListener("pointerdown", tap, { passive: true });
  document.documentElement.addEventListener("pointerleave", leave);
  document.addEventListener("visibilitychange", vis);
  canvas.addEventListener("webglcontextlost", lost);

  function stop() {
    if (dead) return;
    dead = true; cancelAnimationFrame(raf); unload(); io.disconnect(); ro.disconnect();
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerdown", tap);
    document.documentElement.removeEventListener("pointerleave", leave); document.removeEventListener("visibilitychange", vis);
    canvas.removeEventListener("webglcontextlost", lost);
    if (!gl!.isContextLost()) { drop(gl!, vel, dye, prs, crl, dvg); for (const p of P) gl!.deleteProgram(p.p); }
  }
  return () => { const was = dead; stop(); if (!was) gl.getExtension("WEBGL_lose_context")?.loseContext(); };
}
