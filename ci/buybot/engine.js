// engine.js: draws INK Launcher's buy clips. One well of liquid ink, marched ray by ray through soft shapes. Grown out of the
// launch film's engine (inkpad-overlay/design/film/core.js), with three things of its own:
//   - everything that moves by itself (waves, clouds of ink) is back where it began after LOOP seconds: the clip never jumps;
//   - ink that lets light through where it is thin, and that mirrors what stands around it;
//   - a second pass, "face": where the token's logo will sit (light on it, gloss over it, how much of it is seen), so that
//     the bot can put any logo there later without drawing in 3D.
import { LOOP, FPS, camAt } from "./math.js";
const Q = new URLSearchParams(location.search);
export const W = +(Q.get("w") ?? 1080), H = +(Q.get("h") ?? 960), SUB = +(Q.get("s") ?? 16);

export const canvas = document.getElementById("c"); canvas.width = W; canvas.height = H;
export const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
gl.getExtension("EXT_color_buffer_float"); const FB = gl.getExtension("EXT_float_blend"); gl.getExtension("OES_texture_float_linear");
const VS = "#version 300 es\nin vec2 a; out vec2 uv; void main(){ uv = a*.5+.5; gl_Position = vec4(a,0.,1.); }";
{ const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); }
const program = (fs, name = "") => { const sh = (k, src) => { const s = gl.createShader(k); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s), n = +(/0:(\d+)/.exec(log)?.[1] ?? 0); throw new Error(`${name}: ${log.slice(0, 700)}\n${src.split("\n").slice(Math.max(0, n - 2), n + 1).join("\n").slice(0, 900)}`); } return s; };
  const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, "a"); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`${name}: ${gl.getProgramInfoLog(p)}`);
  const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); for (let i = 0; i < n; i++) { const f = gl.getActiveUniform(p, i), k = f.name.replace(/\[0\]$/, ""); u[k] = { l: gl.getUniformLocation(p, f.name), t: f.type }; } return { p, u }; };
const SET = { [gl.FLOAT]: "1fv", [gl.FLOAT_VEC2]: "2fv", [gl.FLOAT_VEC3]: "3fv", [gl.FLOAT_VEC4]: "4fv", [gl.INT]: "1iv", [gl.SAMPLER_2D]: "1iv" };
const put = (P, o) => { for (const [k, v] of Object.entries(o)) { const u = P.u[k]; if (!u) continue; const a = Array.isArray(v) ? v.flat(3) : [v]; if (u.t === gl.FLOAT_MAT3) gl.uniformMatrix3fv(u.l, false, a); else gl["uniform" + SET[u.t]](u.l, a); } };
const target = (w, h, f = gl.RGBA16F, near = false) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE15); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, f, w, h); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, near ? gl.NEAREST : gl.LINEAR], [gl.TEXTURE_MAG_FILTER, near ? gl.NEAREST : gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); const b = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, b); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return { t, b, w, h }; };
const onto = (T) => { gl.bindFramebuffer(gl.FRAMEBUFFER, T?.b ?? null); gl.viewport(0, 0, T?.w ?? W, T?.h ?? H); }, tri = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
const bind = (unit, t) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); };

// ── soft shapes and the place they stand in ──
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
in vec2 uv; out vec4 o;
uniform vec2 uRes, uJit, uLens; uniform float uT, uTan, uFoc, uDim, uHalo; uniform vec3 uRo; uniform mat3 uCam; uniform int uPass, uNB;
uniform vec4 uRip[8], uBall[28]; uniform float uBallM[28]; uniform sampler2D uPre, uSmk;
uniform vec4 uDrop;        // the big drop: where it is, how large
uniform mat3 uTurn;        // how it is turned (the way back)
uniform vec4 uForm;        // 1 = round, more = taller; how high its tip is; how bright the ring round the logo is; its phase
uniform vec4 uCr[4];       // two crowns: [radius, height, wall, turned by] [fingers, how deep, bead, how far they lean out]
uniform vec4 uJet;         // the column under the drop: foot, neck, how high, how much it is twisted
uniform vec4 uFan;         // a ring of jets: radius, height, how many, seed
uniform vec4 uJoin;        // a small drop that joins the big one: where, how large
const float LOOP = ${LOOP.toFixed(3)}, FACE = .50, WIN = .74; // where the drop's front is cut flat, and the logo's radius on it (1 = the drop's)
const vec3 KEY = normalize(vec3(-.50,.74,.62)), RIM = normalize(vec3(.62,.38,-.68));
float c01(float x){ return clamp(x,0.,1.); }
float ez(float x){ x = c01(x); return x*x*(3.-2.*x); }
float smin(float a, float b, float k){ float h = max(k-abs(a-b),0.)/k; return min(a,b)-h*h*k*.25; }
float smax(float a, float b, float k){ return -smin(-a,-b,k); }
float bx2(vec2 p, vec2 b, float r){ vec2 q = abs(p)-b+r; return length(max(q,0.))+min(max(q.x,q.y),0.)-r; }
float hash(float n){ return fract(sin(n*12.9898)*43758.5453); }
/** round at its foot (r), thinning to k at height h above it */
float cone(vec3 p, float r, float k, float h){ vec2 q = vec2(length(p.xz),p.y); float b = (r-k)/h, a = sqrt(1.-b*b), u = dot(q,vec2(-b,a)); return u < 0. ? length(q)-r : (u > a*h ? length(q-vec2(0.,h))-k : dot(q,vec2(a,b))-r); }
/** the drop in its own measure (radius 1, tip up), its front cut flat for the logo; y: 10 = that window, 11 = ink, 12 = the ring of light */
vec2 bigDrop(vec3 q){
  vec3 u = vec3(q.x*uForm.x, q.y/uForm.x, q.z); float d = smin(length(u)-1., cone(u-vec3(0.,.46,0.), .56, .035, uForm.y-.46), .46);
  float r = length(u.xy); d = smax(d, u.z-FACE, .11); float m = u.z > FACE-.05 && r < WIN ? 10. : 11.;
  float g = length(vec2(r-WIN-.018, u.z-FACE+.006))-.021; if(uForm.z > .01 && g < d){ d = g; m = 12.; }
  return vec2(d*min(uForm.x,1./uForm.x)*.96, m);
}
/** No step may be longer than the way to the next finger's part: a ray would jump through it. (Only for the steps, never for the shape.) */
float LIM = 1e3;
/** what sinks into the sea takes its light on the water with it, bit by bit: h = how high it still stands, H = from where on it goes under */
float sunk(float h, float H){ return (1.-ez(h/H))*.34+(1.-ez((h-.012)/(H*.85)))*1.1; }
/** a crown: a wall of ink that opens like a bell, round fingers that run up out of it, a bead on each of them */
float crown(vec3 p, vec4 A, vec4 B){
  if(A.y < .012) return 1e3; float born = ez(A.y/.30), away = sunk(A.y,.30); B.w *= min(1., A.y/.90); B.z *= mix(.35,1.,born); // (low, it stands upright and thin: it sinks into the sea without a trace)
  float r = length(p.xz), far = max(max(r-A.x-B.w*2.4-.30, A.x-.35-r), p.y-A.y*1.75-B.z*2.); if(far > .30) return far+away;
  float n = B.x, s = 6.2831853/n, an = atan(p.z,p.x)+A.w, i = floor(an/s+.5), f = an-i*s, id = mod(i+4.*n,n)+A.w*7.+1.;
  float k = .5+.5*cos(f*n), low = 1.-B.y, tall = low+B.y*(.75+1.0*hash(id)), lay = B.w*(.80+.40*hash(id+3.));
  float Y = clamp(p.y/A.y,0.,1.8), g = 1./sqrt(1.+pow(B.w*(.30+1.40*Y)/A.y,2.)), t = A.z*mix(1.35,.50,min(Y/low,1.));
  float d = smax(abs(r-A.x-B.w*(.30*Y+.70*Y*Y))*g-t, (p.y-A.y*low*(.90+.34*k*k))*.80, .07);
  vec3 q = vec3(r*cos(f), p.y, r*sin(f)), a = vec3(A.x+B.w*.19, A.y*.40, 0.), b = vec3(A.x+lay*(.30*tall+.70*tall*tall), A.y*tall, 0.), ba = b-a;
  float h = c01(dot(q-a,ba)/dot(ba,ba)), br = B.z*(.60+.75*hash(id+5.));
  d = smin(d, (length(q-a-ba*h)-mix(A.z*1.45, br*.42, pow(h,.62)))*.92, .15);
  d = smin(d, length(q-b-normalize(ba)*br*.55)-br, .10);
  LIM = min(LIM, max((s*.5-abs(f))*r*.95,.05)); return d*.88+away;
}
/** a ring of jets, each with its own height, thin at the top and with a bead there */
float fan(vec3 p){
  if(uFan.y < .012) return 1e3; float born = ez(uFan.y/.42), away = sunk(uFan.y,.22), skirt = .03+.17*ez(uFan.y/.75);
  float r = length(p.xz), far = max(abs(r-uFan.x)-.55, p.y-uFan.y*1.5-.3); if(far > .30) return far+away;
  float n = uFan.z, s = 6.2831853/n, an = atan(p.z,p.x)+uFan.w, i = floor(an/s+.5), f = an-i*s, id = mod(i+4.*n,n)+uFan.w*3.+2., h = uFan.y*(.55+.90*hash(id));
  vec3 q = vec3(r*cos(f)-uFan.x-.10*p.y, p.y, r*sin(f)); float y = c01(p.y/h), d = length(q.xz)-(.040+.055*(1.-y)+skirt*exp(-p.y*6.)); d = smax(d, p.y-h, .05);
  LIM = min(LIM, max((s*.5-abs(f))*r*.95,.05)); return smin(d, length(q-vec3(0.,h,0.))-(.075+.05*hash(id+9.))*born, .10)*.66+away;
}
/** the column that carries the drop */
float column(vec3 p){
  if(uJet.z < .012) return 1e3; float away = sunk(uJet.z,.40);
  float r = length(p.xz), far = max(r-uJet.x-uJet.y-.35, p.y-uJet.z-.15); if(far > .30) return far+away;
  float R = uJet.y+uJet.x*exp(-p.y*3.4)+.10*uJet.x*exp(-p.y*.9); if(uJet.w > .001) R *= 1.+uJet.w*cos(3.*atan(p.z,p.x)+p.y*4.6-uForm.w);
  float slope = uJet.x*(3.4*exp(-max(p.y,0.)*3.4)+.09*exp(-max(p.y,0.)*.9)); return smax((r-R)/sqrt(1.+slope*slope), p.y-uJet.z, .12)*(uJet.w > .001 ? .68 : .85)+away;
}
/** ink that stands on the sea runs out into it; far from it there is nothing (the sea itself is drawn apart) */
float foot(float d, float y, float k){ y += .02; return d-y > k ? d-k : smin(d,y,k); }
vec2 world(vec3 p){
  LIM = 1e3; float s = smin(min(crown(p,uCr[0],uCr[1]), crown(p,uCr[2],uCr[3])), min(column(p), fan(p)), .10), m = 11., R = uDrop.w, b = 1e3;
  { vec3 q = p-uDrop.xyz; float far = length(q-vec3(0.,.24*R,0.))-1.95*R; if(far > .45) b = far; else { vec2 w = bigDrop(uTurn*q/R); b = w.x*R; m = w.y; } }
  if(uJoin.w > .01) { float j = length(p-uJoin.xyz)-uJoin.w; if(j < b) m = 11.; b = smin(b, j, .26); }
  if(s < b) m = 11.; float d = smin(b, s, .20);
  return vec2(foot(d, p.y, .30), m);
}
/** the room all round: night violet, a light behind the drop, clouds of ink */
vec3 room(vec3 d, bool fine){
  float y = d.y; vec3 c = mix(vec3(.056,.014,.172), vec3(.084,.023,.232), smoothstep(-.02,.45,y));
  c += vec3(.29,.125,.68)*exp(-pow((y-.004)*8.5,2.))*exp(-d.x*d.x*5.)*.46;
  vec3 hd = normalize(vec3(0.,2.05,-1.)-uRo); float a = length((d-hd)*vec3(.92,1.,1.)); c += (vec3(.45,.195,.97)*exp(-a*a*17.)*.66+vec3(.44,.30,.62)*exp(-a*a*60.)*.42)*uHalo;
  if(fine){ float s = texture(uSmk, vec2(atan(d.x,-d.z)/2.3+.5, (y+.04)/1.04)).r, k = smoothstep(.46,.84,s)*smoothstep(-.02,.20,y);
    c = mix(c, vec3(.040,.010,.145), smoothstep(.60,.28,s)*.55*smoothstep(0.,.22,y)); c += vec3(.30,.17,.80)*k*.40*(.55+.6*uHalo); }
  return c*uDim;
}
vec2 seaLean(vec2 p){
  float w = 6.2831853/LOOP*uT; vec2 g = vec2(.018*cos(p.x*1.7+w+p.y*.6)+.011*cos(p.x*4.1-p.y*2.6+w), .016*cos(p.y*1.9-w+p.x*.5)-.009*cos(p.x*4.1-p.y*3.1+w));
  for(int i=0;i<8;i++){ vec4 r = uRip[i]; if(r.w <= 0.) continue; vec2 v = p-r.xy; float l = length(v), x = l-r.z*1.55, k = r.w*exp(-x*x*1.7)*exp(-r.z*.50)*cos(x*8.5)*8.5*smoothstep(0.,.15,l); g += v/max(l,1e-3)*k; }
  return g;
}`;
/** One ray for each block of 8 x 8: how far all of the block's rays go without meeting anything (x), and their mirror images on the sea (y). */
const FIRST = `
float cone1(vec3 ro, vec3 rd, float t, float end, float r0, float k, int n){ for(int i=0;i<n;i++){ float f = (min(world(ro+rd*t).x,LIM)*.90-r0-k*t)/(1.+k); if(f < .0012*t+.0005) return t; t += f; if(t > end) return 1e5; } return t; }
void main(){
  vec2 s = ((floor(gl_FragCoord.xy)*8.+4.+uJit)*2.-uRes)/uRes.y*uTan; vec3 rd = normalize(uCam*vec3(s,-1.)), ro = uRo;
  { vec3 f = ro+rd*(uFoc/max(dot(rd, uCam*vec3(0.,0.,-1.)),.1)); ro += uCam*vec3(uLens,0.); rd = normalize(f-ro); }
  float k = 14.*uTan/uRes.y, end = 26.; if(rd.y+k < -1e-4) end = min(end, -ro.y/(rd.y+k)+.05);
  float a = cone1(ro,rd,.05,end,0.,k,90), b = 0.;
  if(rd.y < -2.*k){ float tp = -ro.y/rd.y, near = exp(-tp*.055), D = k*tp/-rd.y*1.3, A = 0.; vec3 p = ro+rd*tp; vec2 g = seaLean(p.xz)*near;
    for(int i=0;i<8;i++){ vec4 r = uRip[i]; if(r.w <= 0.) continue; float x = max(abs(length(p.xz-r.xy)-r.z*1.55)-D,0.); A += r.w*8.5*exp(-x*x*1.7)*exp(-r.z*.50); }
    vec3 r = reflect(rd, normalize(vec3(-g.x,1.,-g.y))); r.y = max(r.y,.015); r = normalize(r); b = A*near > .10 ? 0. : cone1(p+vec3(0.,.004,0.), r, .02, 16., D, k+near*(min(.16*D,.07)+min(26.*A*D,2.2*A))*2.+.004, 44); }
  o = vec4(a,b,0.,1.);
}`;
const MAIN = `
vec3 nrm(vec3 p, float e_){ vec3 n = vec3(0.); for(int i=0;i<4;i++){ vec3 e = .5773*(2.*vec3(float(((i+3)>>1)&1),float((i>>1)&1),float(i&1))-1.); n += e*world(p+e*e_).x; } return normalize(n); }
float shade(vec3 p){ float r = 1., t = .05; for(int i=0;i<24;i++){ float h = world(p+KEY*t).x; r = min(r, .5+4.5*h/t); t += clamp(h*.85,.04,.30); if(r < .01 || t > 3.6) break; } return ez(r); }
float nook(vec3 p, vec3 n){ float s = 0., w = 1.; for(int i=1;i<=4;i++){ float h = .065*float(i); s += (h-min(world(p+n*h).x, p.y+n.y*h+.02))*w; w *= .70; } return c01(1.-1.8*s); }
float thin(vec3 p, vec3 n){ float s = 0.; for(int i=1;i<=4;i++){ float h = .055*float(i); s += c01(-world(p-n*h).x/h); } return 1.-s*.25; }
/** the lamps: a tall window at the upper left, a strip at the right, a glow from below */
vec3 sky(vec3 r, float rough){
  vec3 X = normalize(cross(vec3(0.,1.,0.),KEY)), Y = cross(KEY,X); float k = dot(r,KEY); vec2 w = vec2(dot(r,X),dot(r,Y))/max(k,.05);
  float win = k > 0. ? 1.-smoothstep(-.02-rough,.05+rough, bx2(w-vec2(.02,.05), vec2(.40,.36), .22)) : 0.;
  float lamp = exp(-pow((r.x-.82)*6.5,2.))*smoothstep(-.60,.25,r.y)*smoothstep(-.35,.20,r.z), low = exp(-pow(length(r-normalize(vec3(-.55,-.78,.35)))*2.5,2.));
  return vec3(1.,.98,1.)*win*1.55+vec3(.84,.74,1.)*lamp*.72+vec3(.62,.36,1.)*low*.46+vec3(.60,.44,1.)*smoothstep(.0,1.,r.y)*.22+vec3(.34,.12,.90)*smoothstep(.2,-.95,r.y)*.42;
}
float SOFT = 0.;
vec3 inkSkin(vec3 p, vec3 n, vec3 rd, float sh, float ao, float th){
  vec3 r = reflect(rd,n); float nv = max(dot(n,-rd),0.), F = pow(1.-nv,4.), d = c01(.36+.64*dot(n,KEY))*mix(.42,1.,sh);
  vec3 c = mix(vec3(.056,.013,.180), vec3(.410,.165,.985), ez(d)*.95); c = mix(c, vec3(.58,.33,1.), th*(.10+.50*d)); c *= mix(.42,1.,ao);
  c += vec3(.40,.20,.80)*.26*c01(.35-n.y*.8)*ao;
  c += sky(r,.05+.08*(1.-nv)+SOFT)*(.17+.83*F*(1.-1.6*SOFT))*1.18*mix(.38,1.,sh)*mix(.50,1.,ao);
  c += vec3(.74,.56,1.)*pow(1.-nv,2.7)*(.16+.80*c01(dot(n,RIM)))*mix(.6,1.,ao);
  return c;
}
/** what is behind the logo's place when no logo is there: dark glass */
vec3 glass(vec3 p, vec3 n, vec3 rd, float sh, float ao){ vec3 r = reflect(rd,n); float F = pow(1.-max(dot(n,-rd),0.),4.); return vec3(.19,.080,.56)*mix(.6,1.,sh)*ao+sky(r,.10)*(.05+.60*F); }
vec3 look(float m, vec3 p, vec3 n, vec3 rd, float sh, float ao, float th){
  if(m > 11.5) return mix(vec3(.44,.24,1.), vec3(.93,.84,1.), c01(uForm.z))*(.50+1.0*uForm.z);
  if(m < 10.5 && m > 9.5) return glass(p,n,rd,sh,ao);
  vec3 c = inkSkin(p,n,rd,sh,ao,th); return m < 9.5 ? mix(c, mix(vec3(.47,.25,1.), vec3(.93,.86,1.), ez(.30+.75*dot(n,KEY)))+sky(reflect(rd,n),.05)*.30, m) : c; // (0 to 1: a drop that is paler)
}
float balls(vec3 ro, vec3 rd, out int id){ float t = 1e5; id = -1; for(int i=0;i<28;i++){ if(i >= uNB) break; vec4 b = uBall[i]; vec3 v = ro-b.xyz; float B = dot(v,rd), D = B*B-dot(v,v)+b.w*b.w; if(D > 0.){ float s = -B-sqrt(D); if(s > .02 && s < t){ t = s; id = i; } } } return t; }
float march(vec3 ro, vec3 rd, float t, float end, int n){ for(int i=0;i<n;i++){ float h = min(world(ro+rd*t).x,LIM); if(h < .0006*t+.0003) return t; t += h*.92; if(t > end) break; } return 1e5; }
/** what a ray meets, without its mirror image: for reflections */
vec3 glance(vec3 ro, vec3 rd, float t0, int n_){
  int id; float tb = balls(ro,rd,id), t = t0 > 1e4 ? 1e5 : march(ro,rd,max(.02,t0),min(tb,16.),n_);
  if(t < tb){ vec3 p = ro+rd*t, n = nrm(p,.010); SOFT = .28; vec3 c = min(look(world(p).y,p,n,rd,1.,.9,.15), vec3(.95,.80,1.1)); SOFT = 0.; return c; }
  if(id >= 0){ vec3 p = ro+rd*tb, n = normalize(p-uBall[id].xyz); return look(uBallM[id],p,n,rd,1.,1.,.35); }
  return room(rd,false);
}
vec3 sea(vec3 p, vec3 rd, vec3 n, float t0){
  vec3 r = reflect(rd,n); r.y = max(r.y,.015); r = normalize(r); float nv = max(dot(n,-rd),0.), F = .10+.80*pow(1.-nv,3.2), dm = world(p).x;
  for(int i=0;i<28;i++){ if(i >= uNB) break; dm = min(dm, length(p-uBall[i].xyz)-uBall[i].w); }
  vec3 c = mix(vec3(.020,.004,.098), vec3(.070,.020,.270), pow(1.-nv,2.))*uDim; c += glance(p+vec3(0.,.004,0.), r, t0, 38)*F*1.05; c += vec3(1.)*pow(max(dot(r,KEY),0.),140.)*.9;
  return c+vec3(.54,.32,1.)*.40*exp(-4.2*max(dm,0.));
}
void main(){
  vec2 s = ((gl_FragCoord.xy+uJit)*2.-uRes)/uRes.y*uTan; vec3 rd = normalize(uCam*vec3(s,-1.)), ro = uRo;
  { vec3 f = ro+rd*(uFoc/max(dot(rd, uCam*vec3(0.,0.,-1.)),.1)); ro += uCam*vec3(uLens,0.); rd = normalize(f-ro); }
  float tp = rd.y < -1e-4 ? -ro.y/rd.y : 1e5; int id; float tb = balls(ro,rd,id), end = min(min(tp,tb),26.); vec2 pre = texelFetch(uPre, ivec2(gl_FragCoord.xy)/8, 0).xy; float t = pre.x > 1e4 ? 1e5 : march(ro,rd,max(.05,pre.x),end,130);
  if(uPass == 1){ // the logo's place: light, gloss, seen or not
    o = vec4(0.,0.,0.,1.); if(t < end){ vec3 p = ro+rd*t; float m = world(p).y; if(m > 9.5 && m < 10.5){ vec3 n = nrm(p,.0012+.0004*t), r = reflect(rd,n); float sh = shade(p+n*.016), ao = nook(p,n), F = pow(1.-max(dot(n,-rd),0.),4.), rr = length((uTurn*(p-uDrop.xyz)/uDrop.w).xy*vec2(uForm.x,1./uForm.x));
      float l = mix(.66,1.,c01(.30+.80*dot(n,KEY)))*mix(.72,1.,sh)*mix(.62,1.,ao)*mix(1.,.70,smoothstep(WIN-.13,WIN,rr)); vec3 k = sky(r,.09)*(.055+.75*F)+(glance(p+n*.02,r,.02,20)-room(r,false))*.10; o = vec4(l*.8, c01(dot(k,vec3(.30,.40,.30))), 1., 1.); } }
    return; }
  vec3 c; float fog = 0.;
  if(t < end){ vec3 p = ro+rd*t, n = nrm(p,.0012+.0004*t); float m = world(p).y, sh = shade(p+n*.016), ao = nook(p,n), th = m > 10.5 && m < 11.5 ? thin(p,n) : 0.; c = look(m,p,n,rd,sh,ao,th);
    if(m > 10.5 && m < 11.5){ vec3 r = reflect(rd,n); float F = pow(1.-max(dot(n,-rd),0.),4.); c += (glance(p+n*.02,r,.02,30)-room(r,false)*.6)*(.10+.70*F)*ao; if(p.y < .16){ vec3 q = vec3(p.x,.0,p.z); vec2 g = seaLean(q.xz)*exp(-tp*.055); c = mix(sea(q,rd,normalize(mix(vec3(-g.x,1.,-g.y),n,ez(p.y/.10))),.02), c, ez(p.y/.16)); } } }
  else if(id >= 0 && tb < tp){ vec3 p = ro+rd*tb, n = normalize(p-uBall[id].xyz); t = tb; c = look(uBallM[id],p,n,rd,1.,1.,.40); }
  else if(tp < 160.){ t = tp; vec3 p = ro+rd*tp; vec2 g = seaLean(p.xz)*exp(-tp*.055); c = sea(p,rd,normalize(vec3(-g.x,1.,-g.y)),pre.y); fog = 1.-exp(-max(tp-5.5,0.)*.075); }
  else { t = 40.; c = room(normalize(vec3(rd.x,max(rd.y,.004),rd.z)),true); }
  if(t < 39. || fog > 0.) c = mix(c, room(normalize(vec3(rd.x,max(rd.y,.004),rd.z)),false), max(fog, 1.-exp(-max(t-11.,0.)*.045)));
  o = vec4(pow(max(c,0.), vec3(2.2)), 1.);
}`;
let P = null, F1 = null;
export const init = () => { P = program(HEAD + MAIN, "well"); F1 = program(HEAD + FIRST, "well (first)"); };

// ── one picture ──
const sum = target(W, H, FB ? gl.RGBA32F : gl.RGBA16F, true), low = [2, 4, 8, 16, 32].map((d) => [target(Math.ceil(W / d), Math.ceil(H / d)), target(Math.ceil(W / d), Math.ceil(H / d))]);
const FSQ = (body, u = "") => program(`#version 300 es\nprecision highp float; precision highp sampler2D;\nin vec2 uv; out vec4 o; uniform sampler2D a; uniform vec2 px; ${u}\n${body}`, "after");
const DOWN = FSQ("void main(){ vec3 c = vec3(0.); for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++) c += texture(a, uv+vec2(x,y)*px).rgb*(x==0?2.:1.)*(y==0?2.:1.); c /= 16.; if(cut > 0.){ float m = max(c.r,max(c.g,c.b)), k = clamp(m-cut+.22,0.,.44); c *= max(k*k/.88, m-cut)/max(m,1e-4); } o = vec4(c,1.); }", "uniform float cut;");
const BLUR = FSQ("void main(){ vec3 c = texture(a,uv).rgb*.2270; c += (texture(a,uv+px*1.3846).rgb+texture(a,uv-px*1.3846).rgb)*.3162; c += (texture(a,uv+px*3.2308).rgb+texture(a,uv-px*3.2308).rgb)*.0703; o = vec4(c,1.); }");
const COPY = FSQ("void main(){ o = vec4(texelFetch(a, ivec2(gl_FragCoord.xy), 0).rgb, 1.); }");
const LAST = FSQ(`uniform sampler2D g1, g2, g3, g4; uniform vec2 res; uniform float seed, bloom, vig;
float h21(vec2 p){ p = fract(p*vec2(123.34,456.21)); p += dot(p,p+45.32); return fract(p.x*p.y); }
vec3 soft(sampler2D s){ vec2 e = 1./vec2(textureSize(s,0)); vec3 c = vec3(0.); for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++) c += texture(s, uv+vec2(x,y)*e*.75).rgb*(3.-abs(float(x)))*(3.-abs(float(y))); return c/81.; }
void main(){
  vec3 c = texture(a,uv).rgb+(soft(g1)*.30+soft(g2)*.30+soft(g3)*.28+soft(g4)*.30)*bloom;
  vec2 v = uv-.5; c *= 1.-vig*smoothstep(.28,.90,length(v)); c = pow(max(c,0.), vec3(1./2.2)); float M = max(c.r,max(c.g,c.b)), L = M < .84 ? M : .84+.16*(1.-exp(-(M-.84)/.30)); c *= L/max(M,1e-4); c = mix(c, vec3(.905,.850,1.)*L, smoothstep(.98,2.1,M)*.88);
  c += (h21(gl_FragCoord.xy+seed*61.7)+h21(gl_FragCoord.yx*1.13+seed*17.3)-1.)/240.; o = vec4(c,1.);
}`);
const HAL = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const blank = target(1, 1), clearUnits = () => { for (let i = 0; i < 8; i++) bind(i, blank.t); }, pre = target(Math.ceil(W / 8), Math.ceil(H / 8), gl.RG32F, true), smk = target(1024, 512);
/** clouds of ink; two moments one loop apart, one fading into the other: at the end they are what they were at the start */
const SMOKE = program(`#version 300 es
precision highp float; in vec2 uv; out vec4 o; uniform float uT;
float h21(vec2 p){ p = fract(p*vec2(123.34,456.21)); p += dot(p,p+45.32); return fract(p.x*p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f); return mix(mix(h21(i),h21(i+vec2(1.,0.)),f.x),mix(h21(i+vec2(0.,1.)),h21(i+vec2(1.,1.)),f.x),f.y); }
float fbm(vec2 p){ float s = 0., a = .5; for(int i=0;i<5;i++){ s += a*vn(p); p = mat2(1.6,1.2,-1.2,1.6)*p+3.1; a *= .5; } return s; }
float at(vec2 q, float t){ t *= .055; vec2 w = vec2(fbm(q+vec2(1.7,-t*2.)), fbm(q+vec2(5.2,1.3-t))); return fbm(q*1.15+2.6*w+vec2(.3,-t*2.4)); }
void main(){ vec2 q = vec2((uv.x-.5)*5.2, (uv.y*1.04-.04)*2.6); float u = fract(uT/${LOOP.toFixed(3)}); o = vec4(mix(at(q,u*${LOOP.toFixed(3)}), at(q,(u-1.)*${LOOP.toFixed(3)}), u)); }`, "smoke");
/** The sum of n slightly different pictures at time t: clean edges, soft focus, motion blur. `face`: the logo's place instead of the picture. */
const draw = (sc, t, face) => { const N = Math.max(1, Math.round(SUB * (sc.rush?.(t) ?? 1))); clearUnits(); onto(smk); gl.disable(gl.BLEND); gl.useProgram(SMOKE.p); put(SMOKE, { uT: t }); tri(); onto(sum); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE); gl.blendColor(0, 0, 0, 1 / N); bind(6, smk.t);
  const box = face ? sc.box(t) : null, same = { uPre: 5, uSmk: 6, uRes: [W, H], uPass: face ? 1 : 0 }; for (const p of [P, F1]) { gl.useProgram(p.p); put(p, same); } if (face && !box) return;
  for (let i = 0; i < N; i++) { const q = t + (N > 1 ? ((i + 0.5) / N - 0.5) * 0.5 / FPS : 0), c = sc.cam(q), k = camAt(c), a = HAL(i + 1, 5) * 6.2832, r = Math.sqrt(HAL(i + 1, 7)) * (c.ap ?? 0.02) * (N > 1 ? 1 : 0), s = sc.set(q);
    const u = { uT: q, uRo: c.ro, uCam: k.m, uTan: k.tan, uFoc: c.foc, uJit: N > 1 ? [HAL(i + 1, 2) - 0.5, HAL(i + 1, 3) - 0.5] : [0, 0], uLens: [Math.cos(a) * r, Math.sin(a) * r], uDim: 1, uHalo: 1, ...s, uRip: [...s.uRip.flat(), ...new Array(32).fill(0)].slice(0, 32), uNB: Math.min(28, s.balls.length), uBall: [...s.balls.slice(0, 28).flatMap((b) => b.slice(0, 4)), ...new Array(112).fill(0)].slice(0, 112), uBallM: [...s.balls.slice(0, 28).map((b) => b[4]), ...new Array(28).fill(0)].slice(0, 28) };
    delete u.balls; bind(5, blank.t); onto(pre); gl.disable(gl.BLEND); gl.useProgram(F1.p); put(F1, u); tri(); onto(sum); gl.enable(gl.BLEND); if (box) { gl.enable(gl.SCISSOR_TEST); gl.scissor(...box); } gl.useProgram(P.p); bind(5, pre.t); put(P, u); tri(); gl.disable(gl.SCISSOR_TEST); gl.flush(); }
  gl.disable(gl.BLEND); };
export const render = (sc, t, face = false) => { draw(sc, t, face); if (face) { clearUnits(); onto(null); gl.useProgram(COPY.p); bind(0, sum.t); put(COPY, { a: 0 }); tri(); return; }
  let src = sum; low.forEach(([p, q], i) => { clearUnits(); onto(p); gl.useProgram(DOWN.p); bind(0, src.t); put(DOWN, { a: 0, px: [1 / src.w, 1 / src.h], cut: i === 0 ? 0.55 : 0 }); tri(); gl.useProgram(BLUR.p); clearUnits(); onto(q); bind(0, p.t); put(BLUR, { a: 0, px: [1 / p.w, 0] }); tri(); clearUnits(); onto(p); bind(0, q.t); put(BLUR, { a: 0, px: [0, 1 / p.h] }); tri(); src = p; });
  clearUnits(); onto(null); gl.useProgram(LAST.p); bind(0, sum.t); [1, 2, 3, 4].forEach((g) => bind(g, low[g][0].t)); put(LAST, { a: 0, g1: 1, g2: 2, g3: 3, g4: 4, res: [W, H], bloom: 0.62, vig: 0.42, seed: (t * 7.31) % 1 }); tri(); };
