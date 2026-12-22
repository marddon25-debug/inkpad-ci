// Liquid shapes: drops and rounded columns that melt into each other, lit like wet ink. The launch steps, the fee columns
// and the closing band are lists of these shapes per frame. The solid icons (solid.ts) are drawn by the same loop.
// One graphics context draws them all and copies each result to its own canvas, so a page can hold as many as it likes.
import { finish, programs, screen, softwareGl, type Gl, type Prog } from "./gl";

/** A drop (r only) or a rounded box (half sizes hx, hy plus the radius r). tint: 0 violet ink, 1 white ink. */
export interface Shape { x: number; y: number; r: number; hx?: number; hy?: number; tint?: number; k?: number }
export interface Shot { shapes: Shape[]; /** a liquid surface across the picture, px from the top */ level?: number; wave?: number; bevel?: number; glow?: number; tint?: number }
export interface Stage { w: number; h: number; t: number; dt: number; ptr: { x: number; y: number; on: boolean }; host: HTMLElement }
export type Scene = (s: Stage) => Shot;

const MAX = 40;
const FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o;
uniform vec4 uA[${MAX}], uB[${MAX}]; uniform int uN; uniform vec2 uRes; uniform float uT, uBev, uGlow; uniform vec4 uW;
const vec3 VIO = vec3(.443,.196,.961), LIL = vec3(.682,.525,1.), KEY = normalize(vec3(-.5,-.68,.54));
float tint, sea, join;
float field(vec2 p){
  float d = 1e4, ws = 1e-4, ts = 0.; sea = 0.;
  for(int i=0;i<${MAX};i++){ if(i>=uN) break; vec4 a = uA[i], b = uB[i];
    vec2 q = abs(p-a.xy)-a.zw; float e = length(max(q,0.))+min(max(q.x,q.y),0.)-b.x, k = b.z, h = max(k-abs(d-e),0.)/k;
    d = min(d,e)-h*h*k*.25; float w = exp(-max(e,0.)*.09); ws += w; ts += b.y*w; }
  if(uW.z > 0.){ float e = uW.x-p.y+uW.y*(sin(p.x*.021+uT*1.5)+.6*sin(p.x*.047-uT*2.1)+.35*sin(p.x*.09+uT*3.3)), k = uW.z, h = max(k-abs(d-e),0.)/k;
    d = min(d,e)-h*h*k*.25; float w = exp(-max(e,0.)*.09); ws += w; ts += uW.w*w; sea = w; }
  tint = ts/ws; sea /= ws; return d;
}
// how far the surface leans at p, and which way: 0 on a flat top, 1 at an edge. A shape is round over its whole width when
// it is narrower than the bevel (a drop is a ball, a column a tube), so no fold shows where two sides meet. Worked out in one
// pass over the shapes; asked for only inside a shape. join: 1 where two shapes melt together (no lamp shines in there)
vec2 lean(vec2 p){
  float d = 1e4; vec2 s = vec2(0.); join = 0.;
  for(int i=0;i<${MAX};i++){ if(i>=uN) break; vec4 a = uA[i], b = uB[i];
    vec2 v = p-a.xy, q = abs(v)-a.zw; float e = length(max(q,0.))+min(max(q.x,q.y),0.)-b.x, k = b.z, h = max(k-abs(d-e),0.)/k;
    float w = max(min(uBev,min(a.z,a.w)+b.x),.5), c = max(w-b.x,0.); vec2 m = max(q+c,0.); float l = length(m);
    vec2 g = sign(v)*m/max(l,1e-3)*clamp(1.+(l-b.x-c)/w,0.,1.); s = d<e ? mix(s,g,h*.5) : mix(g,s,h*.5); d = min(d,e)-h*h*k*.25; join = max(join,h); }
  if(uW.z > 0.){ vec3 f = vec3(.021,.047,.09), w = f*p.x+uT*vec3(1.5,-2.1,3.3), c = vec3(1.,.6,.35);
    float e = uW.x-p.y+uW.y*dot(c,sin(w)), k = uW.z, h = max(k-abs(d-e),0.)/k; vec2 g = vec2(uW.y*dot(c*f,cos(w)),-1.)*clamp(1.+e/uBev,0.,1.);
    s = d<e ? mix(s,g,h*.5) : mix(g,s,h*.5); join = max(join,h); }
  return s;
}
void main(){
  vec2 p = vec2(uv.x,1.-uv.y)*uRes; float d = field(p), tn = clamp(tint,0.,1.);
  vec3 c = vec3(0.); float a = 0.;
  if(d < 1.){
    vec2 g = lean(p); float z = sqrt(max(0.,1.-dot(g,g)));
    vec3 n = normalize(vec3(g*1.12, z+.06)), r = reflect(vec3(0.,0.,-1.), n);
    float wrap = clamp(.46+.62*dot(n,KEY),0.,1.), rim = pow(1.-n.z,2.2);
    vec3 ink = mix(vec3(.15,.03,.50), vec3(.56,.34,1.), smoothstep(.10,.74,wrap)); ink += (vec3(.80,.68,1.)-ink)*smoothstep(.70,1.,wrap)*.62;
    vec3 milk = mix(vec3(.62,.45,1.), vec3(1.), smoothstep(.10,.62,wrap));
    c = mix(ink, milk, tn);
    c *= mix(1., mix(.52,1.,exp(-max(-d-uBev*.6,0.)/(uBev*2.6))), 1.-tn);              // deep ink is darker ink
    c += LIL*rim*mix(.55,.15,tn);
    c += LIL*.45*smoothstep(.35,.75,n.y)*(1.-smoothstep(.75,.95,n.y))*(1.-tn);        // light coming up through the ink
    c += vec3(1.)*(smoothstep(.90,.97,dot(r,KEY))*.75+pow(max(dot(r,KEY),0.),14.)*.18)*mix(1.,.30,smoothstep(.3,.9,sea))*(1.-.96*max(smoothstep(.3,.85,join), smoothstep(.12,.45,4.*sea*(1.-sea)))); // the lamp
    a = clamp(.5-d,0.,1.); c *= a;
  }
  // the light around a shape ends on its own, and before the picture does, so no picture shows as a box of haze
  float ed = min(min(p.x,uRes.x-p.x),min(p.y,uRes.y-p.y));
  float gl = uGlow*exp(-max(d,0.)/22.)*(1.-smoothstep(24.,84.,d))*smoothstep(0.,30.,ed); vec3 l = mix(VIO,LIL,.7)*gl*(1.-a); c += l; a = max(a, max(c.r,max(c.g,c.b)));
  o = vec4(min(c,1.), min(a,1.));
}`;

/** A solid icon as the loop keeps it: its program (null while it compiles), how it is held, and what the pointer adds. */
interface Body { name: string; src: string; prog: Prog | null; view: readonly [number, number, number, number]; sway: number; yaw: number; tip: number; near: number; from: number }
interface Item { cv: HTMLCanvasElement; cx: CanvasRenderingContext2D; scene: Scene | null; body: Body | null; turn: number; st: Stage; seen: boolean; dpr: number; last: number; onLive?: () => void; onStill?: () => void; live: boolean }

let gl: Gl | null = null, glCv: HTMLCanvasElement | null = null, prog: Prog | null = null, tri: (() => void) | null = null;
let raf = 0, starting = false, broken = false, reuse = 1, tick = 0, turns = 0;
const made = new Map<string, Prog | null>(); // the solid icons' programs, one each however many times an icon is on the page
const items = new Set<Item>();
const A = new Float32Array(MAX * 4), B = new Float32Array(MAX * 4);
let slow = 0, seenFrames = 0, spent = 0, wall = 0, prev = 0, calm = 0, over = 0, probe = false, forced = false;
/** The coarsest drawing allowed, three quarters at a time from where it is: a pixel drawn for every pixel of the page. Below
 *  that the sharp still is the better picture. */
export function lightest(from: number, dpr: number): number { let low = from; while (low * 0.75 * Math.min(dpr, 2) >= 0.95) low *= 0.75; return low; }

function boot(force: boolean): boolean {
  if (gl || broken) return !broken;
  glCv = document.createElement("canvas"); glCv.width = 16; glCv.height = 16;
  gl = glCv.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false }) as Gl | null;
  if (!gl || (softwareGl(gl) && !force)) { gl?.getExtension("WEBGL_lose_context")?.loseContext(); gl = null; broken = true; return false; }
  forced = force;
  if (softwareGl(gl)) reuse = 0.5; // (drawn on the processor, only when a test asks for it)
  tri = screen(gl);
  glCv.addEventListener("webglcontextlost", () => { gl = null; prog = null; broken = true; });
  return true;
}

/** The liquid shapes' own program: made with the first liquid picture, so a page of icons alone does without it. */
function pour() {
  if (!gl || prog || starting) return;
  starting = true;
  programs(gl, [FS], ([p]) => { prog = p; starting = false; wake(); }, () => { starting = false; for (const i of [...items]) if (i.scene) { items.delete(i); i.onStill?.(); } });
}

function frame(now: number) {
  raf = 0;
  if (!gl || !glCv || !tri || document.hidden) return;
  if (prev && now - prev < 11) { raf = requestAnimationFrame(frame); return; } // 60 a second is enough on a 120 Hz screen
  let any = false;
  tick++;
  const from = probe ? finish(gl) : 0;
  for (const it of items) {
    if (!it.seen) continue;
    any = true;
    const { cv, st, body } = it, w = cv.clientWidth, h = cv.clientHeight;
    if (w < 2 || h < 2 || !(body ? body.prog : prog)) continue;
    // icons at rest sway slowly: they take turns, half of them each round. One under the pointer is drawn every time
    if (body && it.live && !probe && body.near < 0.02 && !st.ptr.on && (tick + it.turn) % 2) continue;
    it.dpr = Math.min(window.devicePixelRatio || 1, 2) * reuse;
    const pw = Math.round(w * it.dpr), ph = Math.round(h * it.dpr);
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    if (glCv.width < pw) glCv.width = pw;
    if (glCv.height < ph) glCv.height = ph;
    st.dt = it.last ? Math.min(0.05, (now - it.last) / 1000) : 1 / 60; it.last = now; st.t += st.dt; st.w = w; st.h = h;
    if (body && body.prog) {
      const e = Math.min(1, st.dt * 6), on = st.ptr.on, s = st.t - body.from, { u, p } = body.prog, [yaw, tip, roll, zoom] = body.view;
      body.yaw += ((on ? st.ptr.x * 0.62 : 0) - body.yaw) * e; body.tip += ((on ? st.ptr.y * 0.42 : 0) - body.tip) * e; body.near += ((on ? 1 : 0) - body.near) * e;
      gl.useProgram(p);
      gl.viewport(0, glCv.height - ph, pw, ph); gl.enable(gl.SCISSOR_TEST); gl.scissor(0, glCv.height - ph, pw, ph);
      gl.uniform2f(u.uRes, pw, ph); gl.uniform1f(u.uT, st.t % 1000);
      gl.uniform4f(u.uView, yaw + body.sway * 0.5 * Math.sin(s * 0.8) - body.yaw, tip + 0.05 * Math.sin(s * 0.63) + body.tip, roll, zoom * (1 + 0.07 * body.near));
      tri();
      it.cx.clearRect(0, 0, pw, ph);
      it.cx.drawImage(glCv, 0, 0, pw, ph, 0, 0, pw, ph);
      if (!it.live) { it.live = true; it.onLive?.(); }
      continue;
    }
    if (!it.scene || !prog) continue;
    const shot = it.scene(st), n = Math.min(MAX, shot.shapes.length), k = it.dpr;
    for (let i = 0; i < n; i++) {
      const s = shot.shapes[i], j = i * 4;
      A[j] = s.x * k; A[j + 1] = s.y * k; A[j + 2] = (s.hx ?? 0) * k; A[j + 3] = (s.hy ?? 0) * k;
      B[j] = s.r * k; B[j + 1] = s.tint ?? 0; B[j + 2] = Math.max(0.5, (s.k ?? 18) * k); B[j + 3] = 0;
    }
    gl.useProgram(prog.p);
    gl.viewport(0, glCv.height - ph, pw, ph);
    gl.enable(gl.SCISSOR_TEST); gl.scissor(0, glCv.height - ph, pw, ph);
    gl.uniform4fv(prog.u.uA, A); gl.uniform4fv(prog.u.uB, B); gl.uniform1i(prog.u.uN, n);
    gl.uniform2f(prog.u.uRes, pw, ph); gl.uniform1f(prog.u.uT, st.t % 1000); gl.uniform1f(prog.u.uBev, (shot.bevel ?? 22) * k); gl.uniform1f(prog.u.uGlow, shot.glow ?? 0.3);
    gl.uniform4f(prog.u.uW, (shot.level ?? 0) * k, (shot.wave ?? 3) * k, shot.level === undefined ? 0 : 26 * k, shot.tint ?? 0);
    tri();
    it.cx.clearRect(0, 0, pw, ph);
    it.cx.drawImage(glCv, 0, 0, pw, ph, 0, 0, pw, ph);
    if (!it.live) { it.live = true; it.onLive?.(); }
  }
  // pictures that come slowly: the next round is timed, and only if drawing it is what takes long are they made lighter
  if (probe) {
    const ms = finish(gl) - from; seenFrames = 0; spent = 0; wall = 0;
    const low = lightest(reuse, window.devicePixelRatio || 1);
    // a machine that even the lightest version would be too much for gets the stills, now and not step by step. It is timed
    // three times over: a chip that is busy with something else for a moment is not a slow one
    over = !forced && ms * (low / reuse) ** 2 > 45 ? over + 1 : 0;
    if (over >= 3) return giveUp();
    probe = over > 0;
    if (probe) { /* the next round is timed too */ } else if (ms < 12) calm = now + 10_000; else if (low < reuse) reuse *= 0.75;
  } else if (prev && any) { const g = now - prev; seenFrames++; spent += Math.min(g, 250); wall += g; } // (one long stall while a page loads is not a slow machine)
  prev = now;
  const crawl = seenFrames >= 3 && seenFrames < 50 && wall > 1500;
  if (crawl || seenFrames >= 50) {
    slow = spent / seenFrames > 26 ? slow + (crawl ? 2 : 1) : 0; seenFrames = 0; spent = 0; wall = 0;
    if (slow >= 2) { slow = 0; probe = now > calm; }
  }
  if (any) raf = requestAnimationFrame(frame);
}
/** A machine that cannot keep up even with the lightest pictures: every one goes back to its still. */
function giveUp() {
  broken = true;
  for (const it of items) { it.live = false; it.onStill?.(); }
  items.clear();
  gl?.getExtension("WEBGL_lose_context")?.loseContext(); gl = null; prog = null; made.clear();
}
/** The program of a solid icon: made the first time one is about to be seen, shared by every copy of it after that. */
function make(b: Body) {
  if (b.prog || !gl || broken) return;
  const has = made.get(b.name);
  if (has) { b.prog = has; return; }
  if (has === null) return; // (being made)
  made.set(b.name, null);
  programs(gl, [b.src], ([p]) => { made.set(b.name, p); for (const i of items) if (i.body?.name === b.name) i.body.prog = p; wake(); }, () => { for (const i of [...items]) if (i.body?.name === b.name) { items.delete(i); i.onStill?.(); } });
}
function wake() { if (!raf && gl && !document.hidden && [...items].some((i) => i.seen)) { prev = 0; for (const i of items) i.last = 0; raf = requestAnimationFrame(frame); } }

interface Play { force?: boolean; at?: number; onLive?: () => void; onStill?: () => void }
/** Plays `scene` on `cv` whenever it is on screen. Returns the stop function; false-y machines keep the still picture. */
export const mountGoo = (cv: HTMLCanvasElement, scene: Scene, o: Play = {}): (() => void) => mount(cv, scene, null, cv.parentElement ?? cv, o);
/** Plays a solid icon (solid.ts) on `cv`. It leans to the pointer while that is over `host`, the card the icon is on. */
export const mountSolid = (cv: HTMLCanvasElement, name: string, src: string, d: { view: readonly [number, number, number, number]; sway?: number }, host: HTMLElement, o: Play = {}): (() => void) =>
  mount(cv, null, { name, src, prog: null, view: d.view, sway: d.sway ?? 0.5, yaw: 0, tip: 0, near: 0, from: o.at ?? 0 }, host, o);

function mount(cv: HTMLCanvasElement, scene: Scene | null, body: Body | null, host: HTMLElement, o: Play): () => void {
  const cx = cv.getContext("2d");
  if (!cx || !boot(!!o.force)) { o.onStill?.(); return () => {}; }
  const it: Item = { cv, cx, scene, body, turn: turns++, seen: false, dpr: 1, last: 0, onLive: o.onLive, onStill: o.onStill, live: false, st: { w: 1, h: 1, t: o.at ?? 0, dt: 0, ptr: { x: 0, y: 0, on: false }, host } };
  items.add(it);
  const io = new IntersectionObserver((x) => { it.seen = x[x.length - 1].isIntersecting; if (it.seen) { if (body) make(body); else pour(); } wake(); }, { rootMargin: "60px" });
  io.observe(cv);
  // (a liquid picture is told where the pointer is in its own pixels; an icon, how far from the middle of its card, -1 to 1)
  const move = (e: PointerEvent) => {
    if (body && e.pointerType === "touch") return;
    const r = (body ? host : cv).getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    it.st.ptr = body ? { x: (x / Math.max(1, r.width)) * 2 - 1, y: (y / Math.max(1, r.height)) * 2 - 1, on: true } : { x, y, on: true };
  };
  const off = () => { it.st.ptr.on = false; };
  host.addEventListener("pointermove", move, { passive: true });
  host.addEventListener("pointerleave", off);
  document.addEventListener("visibilitychange", wake);
  return () => { items.delete(it); io.disconnect(); host.removeEventListener("pointermove", move); host.removeEventListener("pointerleave", off); document.removeEventListener("visibilitychange", wake); };
}
