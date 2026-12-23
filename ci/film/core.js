// core.js: INK Launcher's film engine. One place of liquid ink, drawn by marching rays through soft shapes: the site's own icons,
// its light, its colours. Every picture is the average of many slightly different ones: clean edges, soft focus, motion blur.
import { SOLID, PRIM } from "./shapes.js";
const Q = new URLSearchParams(location.search);
export const W = +(Q.get("w") ?? 1920), H = +(Q.get("h") ?? 1080), TALL = H > W; export const cfg = { sub: +(Q.get("s") ?? 16), fps: +(Q.get("fps") ?? 30) };
export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)), lerp = (a, b, t) => a + (b - a) * t, mix3 = (a, b, t) => a.map((v, i) => lerp(v, b[i], t));
export const seg = (t, a, b) => clamp((t - a) / (b - a)), pulse = (t, at, d = 0.25) => (t < at ? 0 : Math.exp(-(t - at) / d));
export const ease = { io: (x) => { x = clamp(x); return x * x * x * (x * (6 * x - 15) + 10); }, out: (x) => 1 - (1 - clamp(x)) ** 3, out5: (x) => 1 - (1 - clamp(x)) ** 5, in: (x) => clamp(x) ** 3, in2: (x) => clamp(x) ** 2, back: (x, k = 1.5) => { x = clamp(x) - 1; return 1 + (k + 1) * x * x * x + k * x * x; }, spring: (x, f = 11, d = 6) => (x <= 0 ? 0 : 1 - Math.exp(-x * d) * Math.cos(x * f)) };
/** A path through keys [[time, value(s)], …] that never jerks. */
export const track = (keys) => { const A = keys.map(([t, v]) => [t, Array.isArray(v) ? v : [v]]), one = !Array.isArray(keys[0][1]); return (t) => { let i = 0; while (i < A.length - 2 && t > A[i + 1][0]) i++; const [t1, a] = A[i], [t2, b] = A[Math.min(i + 1, A.length - 1)], [t0, z] = A[Math.max(0, i - 1)], [t3, c] = A[Math.min(i + 2, A.length - 1)], d = Math.max(1e-6, t2 - t1), u = clamp((t - t1) / d);
  const r = a.map((v, k) => { const m1 = i > 0 ? ((b[k] - z[k]) / (t2 - t0)) * d : 0, m2 = i + 2 < A.length ? ((c[k] - v) / (t3 - t1)) * d : 0, u2 = u * u, u3 = u2 * u; return (2 * u3 - 3 * u2 + 1) * v + (u3 - 2 * u2 + u) * m1 + (3 * u2 - 2 * u3) * b[k] + (u3 - u2) * m2; }); return one ? r[0] : r; }; };
/** How far the world has to be turned back so that a thing that is turned by (yaw, pitch, roll) lies straight (rows of the matrix). */
export const turn = (y, p = 0, r = 0) => { const cy = Math.cos(y), sy = Math.sin(y), cp = Math.cos(p), sp = Math.sin(p), cr = Math.cos(r), sr = Math.sin(r), m = (A, B) => { const o = []; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o.push(A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j]); return o; };
  const R = m([cy, 0, sy, 0, 1, 0, -sy, 0, cy], m([1, 0, 0, 0, cp, -sp, 0, sp, cp], [cr, -sr, 0, sr, cr, 0, 0, 0, 1])); return R; }; // (its columns are the thing's axes; as a GLSL mat3 read by rows it is the way back)

export const canvas = document.getElementById("c"); canvas.width = W; canvas.height = H;
export const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
gl.getExtension("EXT_color_buffer_float"); const FB = gl.getExtension("EXT_float_blend"); gl.getExtension("OES_texture_float_linear"); const AN = gl.getExtension("EXT_texture_filter_anisotropic");
const VS = "#version 300 es\nin vec2 a; out vec2 uv; void main(){ uv = a*.5+.5; gl_Position = vec4(a,0.,1.); }";
{ const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); }
export const program = (fs, name = "") => { const sh = (k, src) => { const s = gl.createShader(k); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s), n = +(/0:(\d+)/.exec(log)?.[1] ?? 0); throw new Error(`${name}: ${log.slice(0, 500)}\n${src.split("\n").slice(Math.max(0, n - 3), n + 2).join("\n").slice(0, 900)}`); } return s; };
  const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, "a"); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`${name}: ${gl.getProgramInfoLog(p)}`);
  const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); for (let i = 0; i < n; i++) { const f = gl.getActiveUniform(p, i), k = f.name.replace(/\[0\]$/, ""); u[k] = { l: gl.getUniformLocation(p, f.name), t: f.type, n: f.size }; } return { p, u }; };
const SET = { [gl.FLOAT]: "1fv", [gl.FLOAT_VEC2]: "2fv", [gl.FLOAT_VEC3]: "3fv", [gl.FLOAT_VEC4]: "4fv", [gl.INT]: "1iv", [gl.SAMPLER_2D]: "1iv" };
export const put = (P, o) => { for (const [k, v] of Object.entries(o)) { const u = P.u[k]; if (!u) continue; const a = Array.isArray(v) ? v.flat(3) : v.length ? v : [v]; if (u.t === gl.FLOAT_MAT3) gl.uniformMatrix3fv(u.l, false, a); else gl["uniform" + SET[u.t]](u.l, a); } };
const target = (w, h, f = gl.RGBA16F, near = false) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE15); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, f, w, h); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, near ? gl.NEAREST : gl.LINEAR], [gl.TEXTURE_MAG_FILTER, near ? gl.NEAREST : gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); const b = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, b); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return { t, b, w, h }; };
const onto = (T) => { gl.bindFramebuffer(gl.FRAMEBUFFER, T?.b ?? null); gl.viewport(0, 0, T?.w ?? W, T?.h ?? H); }, tri = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
export const bind = (unit, t) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); return unit; };

// ── pictures and letters ──
export const picture = async (src) => { const im = new Image(); im.src = src; await im.decode(); return fromCanvas(im, true); };
export const fromCanvas = (im, mip = false, old = null) => { const t = old ?? gl.createTexture(); gl.activeTexture(gl.TEXTURE15); gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, im); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  if (mip) gl.generateMipmap(gl.TEXTURE_2D); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); if (mip && AN) gl.texParameterf(gl.TEXTURE_2D, AN.TEXTURE_MAX_ANISOTROPY_EXT, 8); return { t, w: im.naturalWidth || im.width, h: im.naturalHeight || im.height }; };
export const FONT = (px, w = 800, st = "expanded") => (x) => { x.font = `${st} ${w} ${px}px InkSans`; x.fontStretch = st; x.fontKerning = "normal"; };
await (async () => { const f = new FontFace("InkSans", "url(fonts/ink-sans.woff2)", { weight: "400 800", stretch: "80% 125%" }); document.fonts.add(await f.load()); await document.fonts.ready; })();
/** One line of letters as a field of distances (for solid letters): { tex, cells: [[x0, x1]…], aspect } in units of the line's height, y from -.5 to .5. */
export const letters = (text, { track: tr = -0.02, weight = 800, pad = 0.35 } = {}) => {
  const CH = 256, K = 3, em = CH * 0.72, c = document.createElement("canvas"), x = c.getContext("2d", { willReadFrequently: true }); FONT(em * K, weight)(x);
  const ws = [...text].map((ch) => x.measureText(ch).width / K), P = CH * pad; let X = P; const at = ws.map((w, i) => { const q = X; X += w + tr * em; return q; }), w = Math.ceil((X + P) / 4) * 4, h = CH;
  c.width = w * K; c.height = h * K; FONT(em * K, weight)(x); x.fillStyle = "#fff"; x.textBaseline = "alphabetic"; [...text].forEach((ch, i) => x.fillText(ch, at[i] * K, h * K * 0.5 + em * K * 0.36));
  const d = x.getImageData(0, 0, w * K, h * K).data, n = w * K * h * K, on = new Float32Array(n), off = new Float32Array(n); for (let i = 0; i < n; i++) { const a = d[i * 4 + 3] / 255; on[i] = a > 0.5 ? 0 : 1e9; off[i] = a > 0.5 ? 1e9 : 0; }
  const edt = (g, W_, H_) => { const f = new Float64Array(Math.max(W_, H_)), v = new Int32Array(f.length), z = new Float64Array(f.length + 1), go = (n_, o, s) => { for (let i = 0; i < n_; i++) f[i] = g[o + i * s]; let k = 0; v[0] = 0; z[0] = -1e20; z[1] = 1e20; for (let q = 1; q < n_; q++) { let s_; do { const r = v[k]; s_ = (f[q] + q * q - f[r] - r * r) / (2 * (q - r)); } while (s_ <= z[k] && --k > -1); k++; v[k] = q; z[k] = s_; z[k + 1] = 1e20; } k = 0; for (let q = 0; q < n_; q++) { while (z[k + 1] < q) k++; const r = v[k]; g[o + q * s] = (q - r) ** 2 + f[r]; } }; for (let i = 0; i < W_; i++) go(H_, i, W_); for (let j = 0; j < H_; j++) go(W_, j * W_, 1); };
  edt(on, w * K, h * K); edt(off, w * K, h * K); const D = new Float32Array(w * h); for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { let s = 0; for (let b = 0; b < K; b++) for (let a = 0; a < K; a++) { const q = (j * K + b) * w * K + i * K + a; s += Math.sqrt(on[q]) - Math.sqrt(off[q]); } D[(h - 1 - j) * w + i] = s / (K * K) / K / CH; }
  const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE15); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, w, h, 0, gl.RED, gl.FLOAT, D); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  return { t, text, aspect: w / h, cells: [...text].map((ch, i) => [at[i] / CH - w / CH / 2, (at[i] + ws[i]) / CH - w / CH / 2]) }; };

// ── the place ──
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
in vec2 uv; out vec4 o;
uniform vec2 uRes, uJit, uLens; uniform float uT, uTan, uFoc, uSea, uSmoke, uGlow, uDim; uniform vec3 uRo; uniform mat3 uCam;
uniform vec4 uRip[8]; uniform vec4 uBall[20]; uniform float uBallM[20]; uniform int uNB;
uniform sampler2D uP0, uP1, uP2, uP3, uTxt, uPre, uSmk; uniform float uAsp;
uniform vec3 uCP[4]; uniform mat3 uCR[4]; uniform vec4 uCB[4]; // plates: where, how turned, half size + corner + how lit
uniform vec4 uK[16];                                          // whatever a scene wants to move
const vec3 KEY = normalize(vec3(-.50,.74,.62));
${PRIM}
/** the room all round: the page's own violet, with ink drifting through it */
vec3 room(vec3 d, bool fine){
  float y = d.y; vec3 c = mix(vec3(.110,.028,.340), vec3(.350,.145,.860), smoothstep(-.03,.72,y));
  c += vec3(.24,.14,.40)*exp(-pow((y-.012)*5.5,2.))*.46; c += vec3(.24,.14,.26)*exp(-3.2*length(d-normalize(vec3(-.30,.40,-1.))));
  if(fine && uSmoke > 0.){ float s = texture(uSmk, vec2(atan(d.x,-d.z)/2.9+.5, (y+.04)/1.04)).r, k = smoothstep(.46,.86,s)*smoothstep(-.02,.22,y)*(1.-smoothstep(.62,1.15,y));
    c = mix(c, vec3(.120,.030,.36), smoothstep(.62,.30,s)*.55*uSmoke*smoothstep(0.,.25,y)); c = mix(c, vec3(.66,.47,1.), k*.55*uSmoke); }
  return c*uDim;
}
/** a page on a thick plate of glass */
vec3 inCard(vec3 p, int i){ return uCR[i]*(p-uCP[i]); }
float plate(vec3 p, int i){ vec3 q = inCard(p,i); vec4 b = uCB[i]; float f = max(max(abs(q.x)-b.x, abs(q.y)-b.y), abs(q.z))-.10; return f > .25 ? f : flat2(bx2(q.xy, b.xy, b.z), q.z, .050, .042); }
/** solid letters: the field of the line, cell by cell, each with its own place (uK: x = drop, y = tilt, z = swell) */
float line2(vec2 p){ vec2 q = vec2(p.x/uAsp, p.y)+.5, c = clamp(q, vec2(.002), vec2(.998)); return texture(uTxt, c).r + length((q-c)*vec2(uAsp,1.)); }
/** a letter as fat as a drop: its face swells towards the middle of the stroke */
float fat(float d, float z, float h, float r, float k){ float u = c01(-d*15.); return flat2(d, z, h+k*u*(2.-u), r); }
`;
const SEA = `
vec2 seaLean(vec2 p){
  vec2 g = vec2(.020*cos(p.x*1.7+uT+p.y*.6)+.012*cos(p.x*4.1-p.y*2.6+uT), .018*cos(p.y*1.9-uT+p.x*.5)-.010*cos(p.x*4.1-p.y*3.1+uT));
  for(int i=0;i<8;i++){ vec4 r = uRip[i]; if(r.w <= 0.) continue; vec2 v = p-r.xy; float l = length(v), x = l-r.z*1.35, k = r.w*exp(-x*x*3.2)*exp(-r.z*.85)*cos(x*10.)*10.*smoothstep(0.,.15,l); g += v/max(l,1e-3)*k; }
  return g;
}`;
/** One ray for each block of 8 x 8: how far all of the block's rays go without meeting anything (x), and their mirror images on the sea (y). 1e5 = nothing there at all. */
const FIRST = `
float cone(vec3 ro, vec3 rd, float t, float end, float r0, float k, int n){ for(int i=0;i<n;i++){ float f = (world(ro+rd*t).x*.90-r0-k*t)/(1.+k); if(f < .0012*t+.0005) return t; t += f; if(t > end) return 1e5; } return t; }
void main(){
  vec2 s = ((floor(gl_FragCoord.xy)*8.+4.+uJit)*2.-uRes)/uRes.y*uTan; vec3 rd = normalize(uCam*vec3(s,-1.)), ro = uRo;
  { vec3 f = ro+rd*(uFoc/max(dot(rd, uCam*vec3(0.,0.,-1.)),.1)); ro += uCam*vec3(uLens,0.); rd = normalize(f-ro); }
  float k = 14.*uTan/uRes.y, end = 26.; if(uSea > .5 && rd.y+k < -1e-4) end = min(end, -ro.y/(rd.y+k)+.05); // (14: the way to a block's corner and a pixel more, there and back)
  float a = cone(ro,rd,.05,end,0.,k,80), b = 0.;
  if(uSea > .5 && rd.y < -2.*k){ float tp = -ro.y/rd.y, near = exp(-max(tp-7.1,0.)*.055), D = k*tp/-rd.y*1.3, A = 0.; vec3 p = ro+rd*tp; vec2 g = seaLean(p.xz)*near;
    for(int i=0;i<8;i++){ vec4 r = uRip[i]; if(r.w <= 0.) continue; float x = max(abs(length(p.xz-r.xy)-r.z*1.35)-D,0.); A += r.w*10.*exp(-x*x*3.2)*exp(-r.z*.85); }
    vec3 r = reflect(rd, normalize(vec3(-g.x,1.,-g.y))); r.y = max(r.y,.015); r = normalize(r); b = cone(p+vec3(0.,.004,0.), r, .02, 16., D, k+near*(min(.16*D,.07)+min(26.*A*D,2.2*A))*2.+.004, 44); }
  o = vec4(a,b,0.,1.);
}`;
const TAIL = `
vec3 nrm(vec3 p, float e_){ vec3 n = vec3(0.); for(int i=0;i<4;i++){ vec3 e = .5773*(2.*vec3(float(((i+3)>>1)&1),float((i>>1)&1),float(i&1))-1.); n += e*world(p+e*e_).x; } return normalize(n); }
float shade(vec3 p){ float r = 1., t = .05; for(int i=0;i<22;i++){ float h = world(p+KEY*t).x; r = min(r, .5+4.5*h/t); t += clamp(h*.85,.04,.30); if(r < .01 || t > 3.4) break; } return ez(r); }
float nook(vec3 p, vec3 n){ float s = 0., w = 1.; for(int i=1;i<=4;i++){ float h = .065*float(i); s += (h-min(world(p+n*h).x, uSea > .5 ? p.y+n.y*h+.02 : 9.))*w; w *= .70; } return c01(1.-2.0*s); }
vec3 sky(vec3 r, float rough){
  vec3 X = normalize(cross(vec3(0.,1.,0.),KEY)), Y = cross(KEY,X); float k = dot(r,KEY); vec2 w = vec2(dot(r,X),dot(r,Y))/max(k,.05);
  float win = k > 0. ? 1.-smoothstep(-.02-rough,.05+rough, bx2(w-vec2(.02,.05), vec2(.46,.34), .20)) : 0.;
  float lamp = exp(-pow((r.x-.84)*7.,2.))*smoothstep(-.55,.25,r.y)*smoothstep(-.25,.25,r.z), low = exp(-pow(length(r-normalize(vec3(-.55,-.78,.35)))*2.7,2.));
  return vec3(1.,.985,1.)*win*1.45+vec3(.90,.82,1.)*lamp*.55+vec3(.62,.38,1.)*low*.42+vec3(.70,.55,1.)*smoothstep(.0,1.,r.y)*.26+vec3(.40,.16,.94)*smoothstep(.2,-.95,r.y)*.50;
}
const vec3 PA[4] = vec3[4](vec3(1.,.985,1.), vec3(.83,.72,1.), vec3(.55,.31,1.), vec3(.155,.085,.34));
const vec3 PB[4] = vec3[4](vec3(.60,.43,1.), vec3(.42,.19,.96), vec3(.20,.03,.70), vec3(.022,.006,.075));
/** materials 0 white, 1 lilac, 2 violet, 3 black ink, 4 its own light, 5 green, 6 red; from 10 on: a scene's own pictures */
vec3 surf(vec3 p, vec3 n, vec3 rd, float m, float sh, float ao){
  vec3 r = reflect(rd,n); float nv = max(dot(n,-rd),0.), F = pow(1.-nv,4.);
  if(m > 3.5 && m < 4.5) return mix(vec3(.80,.66,1.), vec3(1.), c01(nv*1.2))*1.25;
  vec3 a, b; float g = 1., dk = 0.;
  if(m > 4.5){ bool up = m < 5.5; a = up ? vec3(.62,1.,.80) : vec3(1.,.70,.72); b = up ? vec3(.05,.55,.38) : vec3(.72,.12,.34); g = .8; }
  else { int i = int(clamp(floor(m),0.,3.)), j = min(i+1,3); float f = fract(m); a = mix(PA[i],PA[j],f); b = mix(PB[i],PB[j],f); g = m < 1. ? .62 : (m > 2.5 ? 1.35 : 1.); dk = c01(m-2.); }
  float d = c01(.36+.64*dot(n,KEY)); d *= mix(.46,1.,sh);
  vec3 c = mix(b, a, smoothstep(.04,.98,d)); c = mix(c, b*.55, (1.-ao)*.80);
  c += a*vec3(.40,.22,.70)*.30*c01(.35-n.y*.8)*ao*(1.-dk*.6);
  c += sky(r, .05+.10*(1.-nv))*(.16+.84*F)*g*mix(.35,1.,sh)*mix(.45,1.,ao);
  c += vec3(.78,.64,1.)*pow(1.-nv,2.8)*(.20+.42*max(dot(n,normalize(vec3(.8,.35,-.4))),0.));
  return c;
}
vec3 pic(int i, vec2 u, float lod){ u = clamp(u,.001,.999); return (i == 0 ? textureLod(uP0,u,lod) : i == 1 ? textureLod(uP1,u,lod) : i == 2 ? textureLod(uP2,u,lod) : textureLod(uP3,u,lod)).rgb; }
/** a plate's face: the page in its own colours, a rim of light glass round it */
vec3 page(int i, vec3 p, vec3 n, vec3 rd, float t, float sh, float ao){
  vec3 q = inCard(p,i), rn = reflect(rd,n); vec4 b = uCB[i]; float e = bx2(q.xy, b.xy-.032, b.z-.026), px = t*2.*uTan/uRes.y;
  if(q.z < .02 || e > .004) return surf(p,n,rd,1.35,sh,ao);
  vec2 size = vec2(i == 0 ? textureSize(uP0,0) : i == 1 ? textureSize(uP1,0) : i == 2 ? textureSize(uP2,0) : textureSize(uP3,0)); vec2 u = q.xy/(2.*(b.xy-.032))+.5; float lod = max(log2(size.y*px/(2.*(b.y-.032))/max(dot(n,-rd),.25))-.75, 0.);
  float F = pow(1.-max(dot(n,-rd),0.),4.); vec3 c = pic(i,u,lod)*b.w*mix(.80,1.,sh)+sky(rn,.10)*(.020+.55*F);
  return e < -.004 ? c : mix(c, surf(p,n,rd,1.35,sh,ao), smoothstep(-.004,.004,e));
}
float balls(vec3 ro, vec3 rd, out int id){ float t = 1e5; id = -1; for(int i=0;i<20;i++){ if(i >= uNB) break; vec4 b = uBall[i]; vec3 v = ro-b.xyz; float B = dot(v,rd), D = B*B-dot(v,v)+b.w*b.w; if(D > 0.){ float s = -B-sqrt(D); if(s > .02 && s < t){ t = s; id = i; } } } return t; }
float march(vec3 ro, vec3 rd, float t, float end, int n){ for(int i=0;i<n;i++){ float h = world(ro+rd*t).x; if(h < .0006*t+.0003) return t; t += h*.92; if(t > end) break; } return 1e5; }
/** what a ray meets, without its mirror image: for reflections */
vec3 glance(vec3 ro, vec3 rd, float t0){
  int id; float tb = balls(ro,rd,id), t = t0 > 1e4 ? 1e5 : march(ro,rd,max(.02,t0),min(tb,16.),34);
  if(t < tb){ vec3 p = ro+rd*t, n = nrm(p,.004); float m = world(p).y; return m > 9.5 ? skin(p,n,rd,m,t,1.,1.) : surf(p,n,rd,m,1.,.9); }
  if(id >= 0){ vec3 p = ro+rd*tb, n = normalize(p-uBall[id].xyz); return surf(p,n,rd,uBallM[id],1.,1.); }
  return room(rd,false);
}
/** the page's own ground: #38128f at the horizon, #6229e6 above, and ink drifting through it */
vec3 ground(vec3 d){ vec2 q = d.xy/-d.z; float y = clamp((q.y+.004)/.115,0.,1.); vec3 c = mix(vec3(.225,.075,.575), vec3(.384,.161,.902), smoothstep(0.,.62,y)); c = mix(c, vec3(.478,.255,.965), smoothstep(.45,1.15,y)*.75);
  c *= 1.-.36*exp(-pow((q.x+.227)*6.4,2.)-pow((q.y-.036)*9.5,2.)); float s = texture(uSmk, vec2(q.x*1.15+.52, .16+q.y*3.4)).r, k = smoothstep(.44,.86,s)*smoothstep(0.,.35,y);
  c = mix(c, vec3(.205,.060,.560), smoothstep(.60,.28,s)*.55*uSmoke*smoothstep(.0,.4,y)); return mix(c, vec3(.66,.47,1.), k*.36*uSmoke)*uDim; }
void main(){
  vec2 s = ((gl_FragCoord.xy+uJit)*2.-uRes)/uRes.y*uTan; vec3 rd = normalize(uCam*vec3(s,-1.)), ro = uRo;
  { vec3 f = ro+rd*(uFoc/max(dot(rd, uCam*vec3(0.,0.,-1.)),.1)); ro += uCam*vec3(uLens,0.); rd = normalize(f-ro); }
  float tp = uSea > .5 && rd.y < -1e-4 ? -ro.y/rd.y : 1e5; int id; float tb = balls(ro,rd,id), end = min(min(tp,tb),26.); vec2 pre = texelFetch(uPre, ivec2(gl_FragCoord.xy)/8, 0).xy; float t = pre.x > 1e4 ? 1e5 : march(ro,rd,max(.05,pre.x),end,110); vec3 c; float fog = 0.;
  if(t < end){ vec3 p = ro+rd*t, n = nrm(p,.0012+.0004*t); float m = world(p).y, sh = shade(p+n*.016), ao = nook(p,n); c = m > 9.5 ? skin(p,n,rd,m,t,sh,ao) : surf(p,n,rd,m,sh,ao); }
  else if(id >= 0 && tb < tp){ vec3 p = ro+rd*tb, n = normalize(p-uBall[id].xyz); t = tb; c = surf(p,n,rd,uBallM[id],1.,1.); }
  else if(tp < 60.){ t = tp; vec3 p = ro+rd*tp; float near = exp(-max(tp-7.1,0.)*.055); vec2 g = seaLean(p.xz)*near; vec3 n = normalize(vec3(-g.x,1.,-g.y)), r = reflect(rd,n); r.y = max(r.y,.015); r = normalize(r); float nv = max(dot(n,-rd),0.), F = .09+.80*pow(1.-nv,3.3), dm = world(p).x;
    for(int i=0;i<20;i++){ if(i >= uNB) break; dm = min(dm, length(p-uBall[i].xyz)-uBall[i].w); }
    c = mix(vec3(.026,.005,.118), vec3(.092,.028,.330), pow(1.-nv,2.))*uDim; c += glance(p+vec3(0.,.004,0.), r, pre.y)*F*1.02; c += vec3(1.)*pow(max(dot(r,KEY),0.),140.)*.9;
    c += vec3(.60,.38,1.)*(.42*exp(-5.*max(dm,0.)))*uGlow+vec3(.95,.88,1.)*(1.-smoothstep(.0,.022,abs(dm-.010)))*.30; c += vec3(.50,.34,1.)*clamp((g.y*.9-g.x*.35-.022)*3.8,0.,.75); c *= mix(.46, 1., smoothstep(.0,.46,gl_FragCoord.y/uRes.y)); fog = 1.-exp(-max(tp-15.,0.)*.060); }
  else { t = 40.; c = ground(rd); }
  if(t < 39. || fog > 0.) c = mix(c, ground(vec3(rd.x,max(rd.y,0.),rd.z)), max(fog, 1.-exp(-max(t-17.1,0.)*.045)));
  o = vec4(pow(max(c,0.), vec3(2.2)), 1.);
}`;
/** A scene's program: `world` = vec2 world(vec3 p), `skin` = what the materials from 10 on look like, `uses` = the site's icons in it. */
export const place = (o) => { const top = HEAD + (o.uses ?? []).map((k) => SOLID[k].glsl).join("\n") + "\n" + (o.more ?? "") + "\n", w = "vec2 world(vec3 p){ " + o.world + " }\n" + SEA;
  return Object.assign(program(top + "vec2 world(vec3 p);\nvec3 surf(vec3,vec3,vec3,float,float,float); vec3 page(int,vec3,vec3,vec3,float,float,float);\nvec3 skin(vec3 p, vec3 n, vec3 rd, float m, float t, float sh, float ao){ " + (o.skin ?? "return page(int(m-9.5),p,n,rd,t,sh,ao);") + " }\n" + w + TAIL, o.name), { first: program(top + w + FIRST, o.name + " (first)") }); };

// ── one picture ──
const ONE = {}, sum = (k) => (ONE[k] ??= target(W, H, FB ? gl.RGBA32F : gl.RGBA16F, true));
const low = [2, 4, 8, 16, 32].map((d) => [target(Math.ceil(W / d), Math.ceil(H / d)), target(Math.ceil(W / d), Math.ceil(H / d))]);
const FSQ = (body, u = "") => program(`#version 300 es\nprecision highp float; precision highp sampler2D;\nin vec2 uv; out vec4 o; uniform sampler2D a, b; uniform vec2 px; ${u}\n${body}`, "after");
const DOWN = FSQ("void main(){ vec3 c = vec3(0.); for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++) c += texture(a, uv+vec2(x,y)*px).rgb*(x==0?2.:1.)*(y==0?2.:1.); o = vec4(max(c/16.-cut,0.),1.); }", "uniform float cut;");
const BLUR = FSQ("void main(){ vec3 c = texture(a,uv).rgb*.2270; c += (texture(a,uv+px*1.3846).rgb+texture(a,uv-px*1.3846).rgb)*.3162; c += (texture(a,uv+px*3.2308).rgb+texture(a,uv-px*3.2308).rgb)*.0703; o = vec4(c,1.); }");
const POUR = FSQ(`uniform vec2 res; uniform float wipe; uniform vec4 from;
float h21(vec2 p){ p = fract(p*vec2(123.34,456.21)); p += dot(p,p+45.32); return fract(p.x*p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f); return mix(mix(h21(i),h21(i+vec2(1.,0.)),f.x),mix(h21(i+vec2(0.,1.)),h21(i+vec2(1.,1.)),f.x),f.y); }
float fbm(vec2 p){ float s = 0., a = .5; for(int i=0;i<4;i++){ s += a*vn(p); p = mat2(1.6,1.2,-1.2,1.6)*p+3.1; a *= .5; } return s; }
float edge(vec2 p){ vec2 q = p-from.xy; float n = fbm(p*1.7+from.z)*.80+fbm(p*4.1-from.z)*.14; return wipe*from.w-length(q)-(n-.42)*.95*min(1.,wipe*3.); }
void main(){ // the next scene runs in like poured ink: a round wet edge with light on it
  vec2 p = (uv-.5)*res/res.y; float d = edge(p), k = smoothstep(-.0016,.0016,d), w = .055*(1.-smoothstep(.80,1.,wipe))+.002, e = 1.-smoothstep(0.,w,d); vec2 h = vec2(2./res.y,0.), g = vec2(edge(p+h.xy)-d, edge(p+h.yx)-d)/h.x; g /= max(length(g),1.);
  vec3 n = normalize(vec3(-g*e*1.5, 1.05-e*.55)), K = normalize(vec3(-.50,.74,.62)); float l = clamp(dot(n,K),0.,1.); vec2 bend = -g*e*.030; vec3 A = texture(a,uv).rgb*(1.-.45*smoothstep(-.10,0.,d)*step(d,0.)), B = texture(b, uv+bend*vec2(res.y/res.x,1.)).rgb;
  vec3 ink = mix(vec3(.030,.003,.160), vec3(.40,.17,1.), pow(l,2.2))+vec3(1.)*pow(max(dot(reflect(vec3(0.,0.,-1.),n),K),0.),22.)*1.3+vec3(.34,.20,.62)*pow(1.-n.z,2.); o = vec4(mix(A, mix(B, ink, e*.92), k), 1.); }`);
const LAST = FSQ(`uniform sampler2D g1, g2, g3, g4, words; uniform vec2 res; uniform float seed, fade, bloom, vig;
float h21(vec2 p){ p = fract(p*vec2(123.34,456.21)); p += dot(p,p+45.32); return fract(p.x*p.y); }
void main(){
  vec3 c = texture(a,uv).rgb+(texture(g1,uv).rgb*.30+texture(g2,uv).rgb*.28+texture(g3,uv).rgb*.24+texture(g4,uv).rgb*.22)*bloom;
  vec2 v = uv-.5; c *= 1.-vig*smoothstep(.25,.95,length(v*vec2(1.05,1.))); c = pow(max(c,0.), vec3(1./2.2)); vec3 hi = max(c-.86,0.); c = min(c,.86)+hi/(1.+hi*3.2)*.98; // (whites roll off softly)
  vec4 w = texture(words,uv); c = c*(1.-w.a)+w.rgb; c *= fade;  o = vec4(c,1.);
}`);
const HAL = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
export const camAt = ({ ro, to, fov = 32, roll = 0 }) => { const n = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); }, x = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], f = n(to.map((v, i) => v - ro[i])), c = Math.cos(roll), s = Math.sin(roll); let r = n(x(f, [0, 1, 0])), u = x(r, f); const r2 = r.map((v, i) => v * c + u[i] * s), u2 = u.map((v, i) => v * c - r[i] * s); return { m: [...r2, ...u2, ...f.map((v) => -v)], tan: Math.tan((fov * Math.PI) / 360) }; };
const wordsC = document.createElement("canvas"); wordsC.width = W; wordsC.height = H; const wx = wordsC.getContext("2d"); let wordsT = null;
const blank = fromCanvas(Object.assign(document.createElement("canvas"), { width: 1, height: 1 })), clearUnits = () => { for (let i = 0; i < 8; i++) bind(i, blank.t); };
const pre = target(Math.ceil(W / 8), Math.ceil(H / 8), gl.RG32F, true), smk = target(1024, 512);
const SMOKE = program(`#version 300 es
precision highp float; in vec2 uv; out vec4 o; uniform float uT;
float h21(vec2 p){ p = fract(p*vec2(123.34,456.21)); p += dot(p,p+45.32); return fract(p.x*p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f); return mix(mix(h21(i),h21(i+vec2(1.,0.)),f.x),mix(h21(i+vec2(0.,1.)),h21(i+vec2(1.,1.)),f.x),f.y); }
float fbm(vec2 p){ float s = 0., a = .5; for(int i=0;i<5;i++){ s += a*vn(p); p = mat2(1.6,1.2,-1.2,1.6)*p+3.1; a *= .5; } return s; }
void main(){ vec2 q = vec2((uv.x-.5)*2.9*1.9, (uv.y*1.04-.04)*2.3); float t = .30; vec2 L = ${(+(Q.get("smoke") ?? 0)).toFixed(4)}*vec2(cos(uT), sin(uT)); vec2 w = vec2(fbm(q+vec2(1.7,-t*2.)+L), fbm(q+vec2(5.2,1.3-t)+L.yx)); o = vec4(fbm(q*1.15+2.4*w+vec2(.3,-t*2.4)+L)); }`, "smoke");
/** How far (in pixels) the fastest corner of a page runs while the shutter is open, and how often such a moment has to be drawn: a page in a hurry must never show as copies of itself. */
export const runs = (sc, t) => { const h = 0.25 / cfg.fps * (sc.blur ?? 1), at = (q) => { const c = sc.cam(q), k = camAt(c), m = k.m, o = sc.set(q); return (o.uCP ?? []).map((p, i) => (p[1] < -20 ? null : [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([x, y]) => { const R = o.uCR[i], b = o.uCB[i], d = p.map((v, j) => v + R[j * 3] * x * b[0] + R[j * 3 + 1] * y * b[1] - c.ro[j]), z = -(m[6] * d[0] + m[7] * d[1] + m[8] * d[2]); return z < 0.3 ? null : [(m[0] * d[0] + m[1] * d[1] + m[2] * d[2]) / z / k.tan * H / 2, (m[3] * d[0] + m[4] * d[1] + m[5] * d[2]) / z / k.tan * H / 2]; }))); }, a = at(t - h), b = at(t + h); let far = 0;
  a.forEach((p, i) => p && b[i] && p.forEach((v, j) => { const w = b[i][j]; if (!v || !w || (Math.min(Math.abs(v[0]), Math.abs(w[0])) > W && Math.min(Math.abs(v[1]), Math.abs(w[1])) > H)) return; far = Math.max(far, Math.hypot(v[0] - w[0], v[1] - w[1])); })); return far; };
export const steps = (sc, t) => { if (cfg.sub <= 4) return cfg.sub; const n = Math.round(cfg.sub * (sc.rush?.(t) ?? 1)); return Math.max(n, Math.min(4 * cfg.sub, Math.ceil(runs(sc, t) / 1.25))); };
const draw = (sc, t, into) => { const N = steps(sc, t), T = sum(into); clearUnits(); onto(smk); gl.useProgram(SMOKE.p); put(SMOKE, { uT: sc.set(t).uT ?? t + (sc.t0 ?? 0) }); tri(); onto(T); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.useProgram(sc.P.p); gl.enable(gl.BLEND); gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE); gl.blendColor(0, 0, 0, 1 / N);
  (sc.show ? sc.show(t) : sc.pics ?? []).forEach((p, i) => bind(i, p.t)); if (sc.txt) bind(4, sc.txt.t); bind(6, smk.t); const same = { uP0: 0, uP1: 1, uP2: 2, uP3: 3, uTxt: 4, uPre: 5, uSmk: 6, uAsp: sc.txt?.aspect ?? 1, uRes: [W, H] }; put(sc.P, same); gl.useProgram(sc.P.first.p); put(sc.P.first, same);
  for (let i = 0; i < N; i++) { const sh = N > 1 ? ((i + 0.5) / N - 0.5) * 0.5 / cfg.fps * (sc.blur ?? 1) : 0, q = t + sh, c = sc.cam(q), k = camAt(c), a = HAL(i + 1, 5) * 6.2832, r = Math.sqrt(HAL(i + 1, 7)) * (c.ap ?? 0.02) * (N > 1 ? 1 : 0);
    const u = { uT: q + (sc.t0 ?? 0), uRo: c.ro, uCam: k.m, uTan: k.tan * (TALL ? 1 : 1), uFoc: c.foc ?? Math.hypot(...c.to.map((v, j) => v - c.ro[j])), uJit: N > 1 ? [HAL(i + 1, 2) - 0.5, HAL(i + 1, 3) - 0.5] : [0, 0], uLens: [Math.cos(a) * r, Math.sin(a) * r], uSea: 1, uSmoke: 1, uGlow: 1, uDim: 1, uNB: 0, uRip: new Array(32).fill(0), ...sc.set(q) };
    u.uRip = [...u.uRip.flat(), ...new Array(32).fill(0)].slice(0, 32); if (u.uBall) { u.uNB = u.uBall.length; u.uBallM = [...u.uBallM, ...new Array(20).fill(0)].slice(0, 20); u.uBall = [...u.uBall.flat(), ...new Array(80).fill(0)].slice(0, 80); } if (u.uK) u.uK = [...u.uK.flat(), ...new Array(64).fill(0)].slice(0, 64); bind(5, blank.t); onto(pre); gl.disable(gl.BLEND); gl.useProgram(sc.P.first.p); put(sc.P.first, u); tri(); onto(T); gl.enable(gl.BLEND); gl.useProgram(sc.P.p); bind(5, pre.t); put(sc.P, u); tri(); gl.flush(); }
  gl.disable(gl.BLEND); return T; };
/** The film at time t. `film.find(t)` says which scenes are on: [{ sc, t }] or, while one runs into the next, two of them and how far. */
export const render = (film, t) => { const { on, wipe = 0, from = [0, 0, 1, 2.2], fade = 1, bloom = 0.55, vig = 0.5 } = film.find(t); let M = draw(on[0].sc, on[0].t, "a");
  if (on[1] && wipe > 0) { const B = draw(on[1].sc, on[1].t, "b"), T = sum("m"); clearUnits(); onto(T); gl.useProgram(POUR.p); bind(0, M.t); bind(1, B.t); put(POUR, { a: 0, b: 1, res: [W, H], wipe, from }); tri(); M = T; }
  let src = M; low.forEach(([p, q], i) => { clearUnits(); onto(p); gl.useProgram(DOWN.p); bind(0, src.t); put(DOWN, { a: 0, px: [1 / src.w, 1 / src.h], cut: i === 0 ? 0.62 : 0 }); tri(); gl.useProgram(BLUR.p); clearUnits(); onto(q); bind(0, p.t); put(BLUR, { a: 0, px: [1 / p.w, 0] }); tri(); clearUnits(); onto(p); bind(0, q.t); put(BLUR, { a: 0, px: [0, 1 / p.h] }); tri(); src = p; });
  wx.clearRect(0, 0, W, H); film.words(wx, t); gl.activeTexture(gl.TEXTURE15); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); wordsT ??= { t: gl.createTexture() }; gl.bindTexture(gl.TEXTURE_2D, wordsT.t); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, wordsC); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  clearUnits(); onto(null); gl.useProgram(LAST.p); bind(0, M.t); [1, 2, 3, 4].forEach((g) => bind(g, low[g][0].t)); bind(5, wordsT.t); put(LAST, { a: 0, g1: 1, g2: 2, g3: 3, g4: 4, words: 5, res: [W, H], fade, bloom, vig, seed: (t * 7.31) % 1 }); tri(); };
