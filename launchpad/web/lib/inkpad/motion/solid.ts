// INK Launcher's own icons as solid objects: a rocket, a chart panel, a wallet, a bridge ... each a few fat, round, puffed-up
// shapes in Ink's purples, white and black ink, lit from the top left like wet lacquer (redrawn 2026-12-22, owner: "make the
// icons way better", "make things roundshaped"). One small program per object (so a page compiles only the ones it shows),
// drawn by the same engine as the liquid pictures (goo.ts). The still pictures in public/ink-icons are these very programs
// at rest, so nothing jumps when the live one takes over. The bottom bar's icons (design/bar.ts) use the same parts.

/** The parts every object is made of, and how they are lit. `at(p)` (distance, material) comes from the object itself.
 *  Materials: 0 white, 1 lilac, 2 violet, 3 black ink, 4 its own light. A material in between is a mix of its two
 *  neighbours: that is how lines and stripes are painted on a face with a soft edge. */
export const HEAD = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o;
uniform vec2 uRes; uniform float uT; uniform vec4 uView;
const vec3 KEY = normalize(vec3(-.50,.74,.62));
float c01(float x){ return clamp(x,0.,1.); }
mat2 rot(float a){ float c = cos(a), s = sin(a); return mat2(c,-s,s,c); }
float ez(float x){ x = c01(x); return x*x*(3.-2.*x); }
float smin(float a, float b, float k){ float h = max(k-abs(a-b),0.)/k; return min(a,b)-h*h*k*.25; }
float smax(float a, float b, float k){ return -smin(-a,-b,k); }
float sab(float x, float k){ return sqrt(x*x+k*k); }
float bx2(vec2 p, vec2 b, float r){ vec2 q = abs(p)-b+r; return length(max(q,0.))+min(max(q.x,q.y),0.)-r; }
float rb(vec3 p, vec3 b, float r){ vec3 q = abs(p)-b+r; return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.)-r; }
float cy(vec3 p, float R, float h, float r){ vec2 q = vec2(length(p.xz)-R+r, abs(p.y)-h+r); return length(max(q,0.))+min(max(q.x,q.y),0.)-r; }
float cz(vec3 p, float R, float h, float r){ return cy(p.xzy, R, h, r); }
float cap(vec3 p, vec3 a, vec3 b, float r){ vec3 u = p-a, v = b-a; return length(u-v*c01(dot(u,v)/dot(v,v)))-r; }
float ring(vec3 p, float R, float r){ return length(vec2(length(p.xy)-R, p.z))-r; }
float egg(vec3 p, vec3 r){ float k = length(p/r); return k*(k-1.)/max(length(p/(r*r)),1e-3); }
float flat2(float d, float z, float h, float r){ vec2 w = vec2(d+r, abs(z)-h+r); return min(max(w.x,w.y),0.)+length(max(w,0.))-r; }
/** a cushion: a rounded rectangle b (corner c) as thick as h, its edge rounded by r, its faces swollen by k */
float puff(vec3 p, vec2 b, float c, float h, float r, float k){ vec2 m = max(1.-(p.xy/b)*(p.xy/b),0.); return flat2(bx2(p.xy,b,c), p.z, h+k*m.x*m.y, r); }
/** paints material b over a inside the flat shape d */
float ink(float a, float b, float d){ return mix(b, a, smoothstep(-.010,.010,d)); }
float tri(vec3 p, vec3 a, vec3 b, vec3 c, float r){ vec3 ba = b-a, pa = p-a, cb = c-b, pb = p-b, ac = a-c, pc = p-c, n = cross(ba,ac);
  return sqrt(sign(dot(cross(ba,n),pa))+sign(dot(cross(cb,n),pb))+sign(dot(cross(ac,n),pc)) < 2.
    ? min(min(dot(ba*c01(dot(ba,pa)/dot(ba,ba))-pa,ba*c01(dot(ba,pa)/dot(ba,ba))-pa), dot(cb*c01(dot(cb,pb)/dot(cb,cb))-pb,cb*c01(dot(cb,pb)/dot(cb,cb))-pb)), dot(ac*c01(dot(ac,pc)/dot(ac,ac))-pc,ac*c01(dot(ac,pc)/dot(ac,ac))-pc))
    : dot(n,pa)*dot(n,pa)/dot(n,n))-r; }
/** a drop: round at its foot (r), thinning to k at height h above it */
float drop(vec3 p, float r, float k, float h){ vec2 q = vec2(length(p.xz),p.y); float b = (r-k)/h, a = sqrt(1.-b*b), u = dot(q,vec2(-b,a)); return u < 0. ? length(q)-r : (u > a*h ? length(q-vec2(0.,h))-k : dot(q,vec2(a,b))-r); }
vec2 U(vec2 a, vec2 b){ return a.x < b.x ? a : b; }
/** the mark's three columns, flat, in a circle of radius 1 */
float bars(vec2 p){ vec2 q = p; float d = 1e3; for(int i=0;i<3;i++){ float x = i==0 ? -.42 : (i==1 ? 0. : .42), t = i==0 ? .03 : (i==1 ? .62 : .30); d = min(d, bx2(q-vec2(x,(t-.62)*.5), vec2(.165,(t+.62)*.5), .16)); } return d; }
`;

export const TAIL = `
vec3 turn(vec3 p){ p.yz = rot(uView.y)*p.yz; p.xz = rot(uView.x)*p.xz; p.xy = rot(uView.z)*p.xy; return p; }
vec2 map(vec3 p){ return at(turn(p)); }
vec3 nrm(vec3 p){ vec3 n = vec3(0.); for(int i=0;i<4;i++){ vec3 e = .5773*(2.*vec3(float(((i+3)>>1)&1),float((i>>1)&1),float(i&1))-1.); n += e*map(p+e*.0022).x; } return normalize(n); }
float shade(vec3 p){ float r = 1., t = .04; for(int i=0;i<SH;i++){ float h = map(p+KEY*t).x; r = min(r, .5+4.5*h/t); t += clamp(h*.8,.03,.16); if(r < .01 || t > 2.1) break; } return ez(r); }
float nook(vec3 p, vec3 n){ float s = 0., w = 1.; for(int i=1;i<=4;i++){ float h = .06*float(i); s += (h-map(p+n*h).x)*w; w *= .72; } return c01(1.-2.2*s); }
/** the room the icon stands in, as it is mirrored in the lacquer: a big soft window at the top left, a tall lamp on the
 *  right, a round one below, and the violet of the page all round */
vec3 sky(vec3 r, float rough){
  vec3 X = normalize(cross(vec3(0.,1.,0.),KEY)), Y = cross(KEY,X); float k = dot(r,KEY); vec2 w = vec2(dot(r,X),dot(r,Y))/max(k,.05);
  float win = k > 0. ? 1.-smoothstep(-.02-rough,.05+rough, bx2(w-vec2(.02,.05), vec2(.46,.34), .20)) : 0.;
  float lamp = exp(-pow((r.x-.84)*7.,2.))*smoothstep(-.55,.25,r.y)*smoothstep(-.25,.25,r.z), low = exp(-pow(length(r-normalize(vec3(-.55,-.78,.35)))*2.7,2.));
  return vec3(1.,.985,1.)*win*1.12+vec3(.90,.82,1.)*lamp*.55+vec3(.62,.38,1.)*low*.42+vec3(.70,.55,1.)*smoothstep(.0,1.,r.y)*.26+vec3(.40,.16,.94)*smoothstep(.2,-.95,r.y)*.50;
}
const vec3 PA[4] = vec3[4](vec3(1.,.985,1.), vec3(.83,.72,1.), vec3(.55,.31,1.), vec3(.155,.085,.34));
const vec3 PB[4] = vec3[4](vec3(.60,.43,1.), vec3(.42,.19,.96), vec3(.20,.03,.70), vec3(.022,.006,.075));
vec3 lit(vec3 p, vec3 rd, float m){
  vec3 n = nrm(p), r = reflect(rd,n); float nv = max(dot(n,-rd),0.), F = pow(1.-nv,4.), sh = shade(p+n*.014), ao = nook(p,n);
  if(m > 3.5){ float k = c01(m-4.); return mix(vec3(.80,.66,1.), vec3(1.), c01(nv*1.2)*(1.-k*.4)); }
  int i = int(clamp(floor(m),0.,3.)), j = min(i+1,3); float f = fract(m);
  vec3 a = mix(PA[i],PA[j],f), b = mix(PB[i],PB[j],f); float g = m < 1. ? .62 : (m > 2.5 ? 1.35 : 1.), dk = c01(m-2.);
  float d = c01(.36+.64*dot(n,KEY)); d *= mix(.46,1.,sh);
  vec3 c = mix(b, a, smoothstep(.04,.98,d)); c = mix(c, b*.55, (1.-ao)*.80);
  c += a*vec3(.40,.22,.70)*.30*c01(.35-n.y*.8)*ao*(1.-dk*.6);                                   // light coming back up from the ground
  c += sky(r, .05+.10*(1.-nv))*(.16+.84*F)*g*mix(.35,1.,sh)*mix(.45,1.,ao);
  c += vec3(.78,.64,1.)*pow(1.-nv,2.8)*(.20+.42*max(dot(n,normalize(vec3(.8,.35,-.4))),0.));   // the edge catches light, so a violet or a black part never sinks into the page
  return c;
}
void main(){
  vec2 s = (uv*2.-1.)*vec2(uRes.x/uRes.y,1.)*1.42/uView.w; vec3 ro = vec3(0.,0.,7.), rd = normalize(vec3(s,0.)-ro);
  float px = 2.*1.42/uView.w/uRes.y, b = dot(ro,rd), q = b*b-dot(ro,ro)+2.35; vec4 c = vec4(0.);
  if(q > 0.){
    float t = -b-sqrt(q), end = -b+sqrt(q), best = 1e3, bt = t; vec2 h = vec2(1.,0.); bool hit = false;
    for(int i=0;i<80;i++){ h = map(ro+rd*t); if(h.x < best){ best = h.x; bt = t; } if(h.x < .0012){ hit = true; break; } t += h.x*.88; if(t > end) break; }
    if(hit || best < px){ vec3 p = ro+rd*(hit ? t : bt); float m = map(p).y; c = vec4(min(lit(p,rd,m),1.),1.)*(hit ? 1. : 1.-best/px); }
  }
  // its shadow on the page below it
  vec2 g = (s-vec2(0.,-1.20))/vec2(.78,.105); float w = exp(-dot(g,g)*1.5)*.42*GROUND; c += vec4(vec3(.050,.010,.18)*w,w)*(1.-c.a);
  o = c;
}`;

export interface Solid { /** the shape: vec2 at(vec3 p) */ at: string; /** how it is held: turned, tipped, rolled, and how large */ view: readonly [number, number, number, number]; /** how far it sways */ sway?: number }

export const SOLIDS = {
  // Launch: a fat little rocket with the mark's ink for fire
  rocket: {
    view: [-0.5, 0.16, -0.62, 1.03], sway: 0.34,
    at: `vec2 at(vec3 p){
      p.y -= .20+.05*sin(uT*2.1); p.x += .010*sin(uT*31.); float r = length(p.xz);
      float body = smax(egg(p, vec3(.60, p.y > 0. ? .98 : .94, .60)), -(p.y+.62), .16);
      vec2 d = vec2(body, 0.); d.y = ink(0., 2., .47-p.y);
      d = U(d, vec2(length(vec2(r-.520,p.y-.47))-.045, 3.));
      vec3 w = p-vec3(0.,.07,.515); d = U(d, vec2(ring(w,.215,.080), 1.)); d = U(d, vec2(egg(w-vec3(0.,0.,.045),vec3(.195,.195,.105)), 3.));
      vec2 k = abs(p.x) > abs(p.z) ? vec2(abs(p.x),p.z) : vec2(abs(p.z),p.x);
      d = U(d, vec2(tri(vec3(k.x,p.y,k.y), vec3(.47,-.12,0.), vec3(.84,-.78,0.), vec3(.45,-.60,0.), .115), 2.));
      d = U(d, vec2(cy(p-vec3(0.,-.68,0.),.27,.11,.08), 3.));
      float L = .60+.09*sin(uT*17.)+.06*sin(uT*29.); vec3 v = vec3(p.x+.03*sin(p.y*9.+uT*22.)*c01(-p.y-.8), -p.y-.80, p.z); float fire = drop(v, .235, .05, L);
      for(int i=0;i<3;i++){ float k = fract(uT*.9+float(i)/3.); fire = smin(fire, length(p-vec3(.10*sin(float(i)*2.4)*k,-1.20-k*.40,.05*cos(float(i)*3.)))-.095*(1.-k)*ez(k*6.), .10); }
      d = U(d, vec2(fire*.85, 1.)); return U(d, vec2(drop(v-vec3(0.,0.,.14), .145, .03, L*.62)*.85, 4.)); }`,
  },
  // Terminal: a rounded screen of black ink with its candles standing out of it
  chart: {
    view: [-0.46, 0.22, 0, 1.0], sway: 0.3,
    at: `vec2 at(vec3 p){
      p.y -= .02+.03*sin(uT*1.3);
      float o_ = bx2(p.xy, vec2(1.15,.94), .42), i_ = bx2(p.xy, vec2(.94,.73), .26);
      vec2 d = vec2(flat2(smax(o_,-i_,.06), p.z, .19, .10), 1.);
      float g = min(abs(p.y-.36), min(abs(p.y), abs(p.y+.36)))-.012; d = U(d, vec2(flat2(i_-.05, p.z+.05, .09, .03), ink(3., 2., g)));
      for(int i=0;i<4;i++){ float f = float(i), x = -.63+f*.42, a = sin(uT*1.25+f*1.7), y = (i==0 ? -.28 : i==1 ? .04 : i==2 ? -.12 : .24)+.05*a, h = (i==0 ? .21 : i==1 ? .32 : i==2 ? .20 : .30)+.05*a, m = i==0 ? 2. : i==2 ? 1. : 0.;
        d = U(d, vec2(rb(p-vec3(x,y,.15), vec3(.150,h,.145), .135), m)); d = U(d, vec2(cap(p, vec3(x,y-h-.11,.13), vec3(x,y+h+.11,.13), .038), m)); }
      return d; }`,
  },
  // Bundler: many wallets in one stack of cushions
  stack: {
    view: [0.66, 0.54, 0, 1.0], sway: 0.36,
    at: `vec2 at(vec3 p){
      float g = .47+.085*sin(uT*1.6); vec2 d = vec2(1e3,0.);
      for(int i=0;i<3;i++){ float f = float(i)-1.; vec3 q = p; q.y -= f*g+.03*sin(uT*1.6-float(i)*.9); q.xz = rot(.10*f*sin(uT*.8))*q.xz;
        float m = i==0 ? 3. : i==1 ? 2. : 0.; d = U(d, vec2(puff(q.xzy, vec2(.90,.78), .40, .165, .155, .035), m));
        d = U(d, vec2(cz(q-vec3(0.,0.,.77), .155,.075,.060), i==2 ? 2. : i==1 ? 0. : 1.)); d = U(d, vec2(length(q-vec3(0.,0.,.855))-.062, i==2 ? 0. : i==1 ? 2. : 0.)); }
      vec3 q = p; q.y -= g+.03*sin(uT*1.6-1.8); q.xz = rot(.10*sin(uT*.8))*q.xz; vec2 u = vec2(q.x,-q.z)/.46;
      return U(d, vec2(flat2(bars(u+vec2(0.,.02))*.46, q.y-.195, .045, .03), 2.)); }`,
  },
  // Bridge: fat towers with round tops, thick cables, and a ball always crossing
  bridge: {
    view: [-0.50, 0.30, 0, 1.0], sway: 0.32,
    at: `vec2 at(vec3 p){
      p.y += .06+.02*sin(uT*1.2); float ax = abs(p.x), az = abs(p.z), dk = -.38+.14*(1.-p.x*p.x/1.5); vec3 q = vec3(p.x,p.y-dk,p.z);
      vec2 d = vec2(rb(q, vec3(1.25,.105,.37), .10), ink(0., 1., bx2(vec2(mod(p.x+.16,.32)-.16,p.z), vec2(.09,.026), .025)));
      vec3 t = vec3(ax-.58, p.y-.02, az-.36); d = U(d, vec2(rb(t, vec3(.135,.84,.125), .12), 2.)); d = U(d, vec2(length(t-vec3(0.,.86,0.))-.165, 0.));
      d = U(d, vec2(cap(vec3(t.x,p.y-.58,p.z), vec3(0.,0.,-.36), vec3(0.,0.,.36), .085), 2.)); d = U(d, vec2(rb(vec3(t.x,p.y+.76,p.z), vec3(.29,.165,.52), .15), 3.));
      bool mid = ax < .58; float f = mid ? -.02+2.50*ax*ax : .82-(ax-.58)*1.74, g = mid ? 5.0*ax : -1.74;
      d = U(d, vec2(max(length(vec2((p.y-f)/sqrt(1.+g*g), az-.36))-.052, ax-1.17), 1.));
      float hx = abs(mod(p.x+.145,.29)-.145); d = U(d, vec2(max(max(length(vec2(hx,az-.36))-.027, p.y-f), max(dk-p.y, ax-1.0)), 1.));
      float k = fract(uT*.24), x = mix(-1.02,1.02,ez(k)), s = .20*ez(k*9.)*ez((1.-k)*9.);
      return U(d, vec2(length(p-vec3(x,-.38+.14*(1.-x*x/1.5)+.10+s,0.))-max(s,.001), 2.)); }`,
  },
  // Portfolio: a plump wallet, a card and a coin coming out of it
  wallet: {
    view: [-0.48, 0.22, 0.05, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      p.y += .20; float a = .5+.5*sin(uT*1.4), b = .5+.5*sin(uT*1.4-1.1);
      vec2 d = vec2(puff(p-vec3(0.,.05,-.17), vec2(1.05,.77), .34, .17, .16, .02), 3.);
      vec3 k = p-vec3(-.28,.60+.20*a,-.12); k.xy = rot(-.08)*k.xy; d = U(d, vec2(flat2(bx2(k.xy, vec2(.60,.44), .16), k.z, .055, .045), ink(0., 2., bx2(k.xy-vec2(-.18,.24), vec2(.27,.060), .058))));
      vec3 c = p-vec3(.52,.64+.26*b,-.04); c.xz = rot(.5*sin(uT*.9))*c.xz; d = U(d, vec2(cz(c,.38,.085,.075), 1.)); d = U(d, vec2(flat2(bars(c.xy/.29)*.29, abs(c.z)-.085, .025, .018), 2.));
      d = U(d, vec2(puff(p-vec3(0.,-.10,.15), vec2(1.10,.68), .34, .165, .155, .10), 2.));
      d = U(d, vec2(rb(p-vec3(.84,-.06,.37), vec3(.33,.215,.13), .128), 0.)); return U(d, vec2(length(p-vec3(.72,-.06,.49))-.088, 3.)); }`,
  },
  // Multisender: a puffed paper plane with what it carries spreading out behind it
  plane: {
    view: [-2.42, 0.80, -0.10, 1.03], sway: 0.26,
    at: `vec2 at(vec3 p){
      p.y -= .10+.05*sin(uT*1.7); p.xy = rot(.10*sin(uT*1.1))*p.xy; p.z -= .12;
      vec3 N = vec3(0.,.02,1.09), C = vec3(0.,-.04,-.54), L = vec3(-.92,.20,-.66), R = vec3(.92,.20,-.66), K = vec3(0.,-.46,-.60);
      float w = min(tri(p,N,L,C+vec3(-.07,.02,0.),.085), tri(p,N,R,C+vec3(.07,.02,0.),.085)); vec2 d = vec2(w, 0.); d = U(d, vec2(tri(p,N,C,K,.075), 2.));
      for(int i=0;i<5;i++){ float f = float(i), k = fract(uT*.32+f*.2); vec3 q = vec3((f-2.)*.42*(.35+k),-.10-.22*k+.05*sin(f*2.),-.80-.50*k); d = U(d, vec2(length(p-q)-.135*ez(k*5.)*(1.-ez(k*1.6-.6)), mod(f,2.) < .5 ? 1. : 2.)); }
      return d; }`,
  },
  // Every tool: a cushion, a ball, a ring and a drum, each taking its turn to move
  blocks: {
    view: [-0.50, 0.36, 0, 1.0], sway: 0.36,
    at: `vec2 at(vec3 p){
      vec2 d = vec2(1e3,0.); float T = uT*.55, s = floor(T), f = ez(fract(T)*1.7);
      for(int i=0;i<4;i++){ vec3 q = p-vec3(i==0||i==3 ? -.53 : .53, i<2 ? .53 : -.53, 0.); bool on = int(mod(s,4.)) == i; float a = on ? f : 0.; q.z -= .22*sin(3.1416*a); q.xz = rot(3.1416*a)*q.xz;
        if(i==1) d = U(d, vec2(length(q)-.48, 0.)); else if(i==3) d = U(d, vec2(ring(q,.315,.165), 1.));
        else if(i==2) { d = U(d, vec2(cz(q,.47,.26,.17), 3.)); d = U(d, vec2(length(vec3(q.xy,abs(q.z)-.25))-.17, 2.)); }
        else { d = U(d, vec2(rb(q, vec3(.455,.455,.40), .22), 2.)); vec3 v = vec3(q.xy,abs(q.z)-.40); d = U(d, vec2(min(cap(v,vec3(0.,-.165,0.),vec3(0.,.165,0.),.070), cap(v,vec3(-.165,0.,0.),vec3(.165,0.,0.),.070)), 0.)); } }
      return d; }`,
  },
  // Docs: two plump pages, one written on
  page: {
    view: [0.44, 0.18, -0.06, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      p.y -= .03*sin(uT*1.4); vec3 b = p-vec3(.20,-.05,-.24); b.xy = rot(-.17-.03*sin(uT*1.1))*b.xy; vec2 d = vec2(puff(b, vec2(.78,.97), .30, .09, .085, .02), 2.);
      float c = dot(p.xy-vec2(.46,.66), normalize(vec2(1.,1.))), e = bx2(p.xy, vec2(.82,1.03), .32), s = smax(e, c-.13, .10), m = 0.;
      m = ink(m, 2., bx2(p.xy-vec2(-.24,.56), vec2(.34,.115), .112));
      for(int i=0;i<3;i++){ float f = float(i), w = (i==1 ? .50 : i==2 ? .30 : .54)*ez(uT*1.1-f*.4+1.); m = ink(m, 1., bx2(p.xy-vec2(-.54+w,.14-f*.29), vec2(w,.062), .060)); }
      d = U(d, vec2(puff(p, vec2(.82,1.03), .32, .105, .10, .02)*step(c,.02)+1e3*step(.02,c), p.z > .03 ? m : 0.)); d = U(d, vec2(flat2(s, p.z, .115, .10), p.z > .03 ? m : 0.));
      float t = smax(smax(c-.11, .30-p.x, .10), .50-p.y, .10); return U(d, vec2(flat2(t, p.z-.135, .055, .045), 1.)); }`,
  },
  // Referrals: two fat links of one chain
  links: {
    view: [-0.35, 0.3, 0.72, 1.0], sway: 0.42,
    at: `vec2 at(vec3 p){
      float k = .045*sin(uT*1.6); vec3 a = p-vec3(0.,.42+k,0.), b = p+vec3(0.,.42+k,0.); a.xz = rot(.35)*a.xz; b.xz = rot(-1.05)*b.xz;
      a.y -= clamp(a.y,-.26,.26); b.y -= clamp(b.y,-.26,.26);
      return U(vec2(ring(a,.365,.180), 0.), vec2(ring(b,.365,.180), 2.)); }`,
  },
  // Discover: a compass whose needle is looking
  compass: {
    view: [-0.45, 0.30, 0, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      vec2 d = vec2(cz(p+vec3(0.,0.,.05),1.10,.25,.24), 2.); d = U(d, vec2(ring(p-vec3(0.,0.,.18),.89,.130), 0.)); d = U(d, vec2(cz(p-vec3(0.,0.,.15),.88,.09,.02), 3.));
      vec2 q = abs(p.xy); q = q.x > q.y ? q : q.yx; d = U(d, vec2(length(vec3(q,p.z)-vec3(.655,0.,.245))-.058, 1.));
      float a = -.72+.55*sin(uT*1.1)*(.6+.4*sin(uT*.47))+.05*sin(uT*7.); vec3 n = p; n.xy = rot(a)*n.xy; vec2 m = vec2(sab(n.x,.03),sab(n.y,.03)); float r = (m.x*.60+m.y*.25-.140)/length(vec2(.60,.25));
      d = U(d, vec2(flat2(r-.045, n.z-.35, .085, .07), ink(1., 0., -n.y))); return U(d, vec2(length(p-vec3(0.,0.,.42))-.105, 2.)); }`,
  },
  // A token: the mark's own coin
  coin: {
    view: [-0.5, 0.2, 0, 1.0], sway: 0.62,
    at: `vec2 at(vec3 p){
      p.y -= .04*sin(uT*1.5); vec2 d = vec2(cz(p,1.08,.22,.21), 2.); vec3 q = vec3(p.xy,abs(p.z)); d = U(d, vec2(ring(q-vec3(0.,0.,.17),.90,.105), 1.));
      vec2 u = p.z > 0. ? p.xy : vec2(-p.x,p.y); return U(d, vec2(flat2(bars(u/.84)*.84, q.z-.20, .095, .07), 0.)); }`,
  },
  // Ether, for wrapping and unwrapping: its gem with every edge rounded off
  ether: {
    view: [0.42, 0.16, 0, 1.0], sway: 0.9,
    at: `vec2 at(vec3 p){
      float y = .05*sin(uT*1.6); vec3 a = p-vec3(0.,y+.03,0.), b = p+vec3(0.,y-.03,0.); vec2 q = vec2(sab(a.x,.10),sab(a.z,.10)), r = vec2(sab(b.x,.10),sab(b.z,.10));
      float up = (q.x+q.y)*.80+(a.y+.02)*.60-.60, lo = (q.x+q.y)*.42-(a.y+.02)*.90-.33, top = smax(up/1.284, lo/1.079, .12);
      float dn = (r.x+r.y)*.80-(b.y+.37)*.72-.66, low = smax(dn/1.34, b.y+.44, .16);
      return U(vec2(top-.05, 0.), vec2(low-.05, 2.)); }`,
  },
  // Burn: a round flame of ink
  flame: {
    view: [-0.3, 0.14, 0, 1.0], sway: 0.4,
    at: `vec2 at(vec3 p){
      p.y += .40; float s = .10*sin(p.y*3.1-uT*3.4)*smoothstep(-.4,1.,p.y); vec3 u = p; u.x += s-.13*u.y*abs(u.y); u.z += .5*s;
      float a = drop(u, .80, .085, 1.42); vec3 q = p-vec3(-.44,.10+.03*sin(uT*2.7),.12); q.x += .16*q.y-.05*sin(q.y*6.-uT*4.); a = smin(a, drop(q, .34, .075, .74), .22);
      vec2 i = p.xy-vec2(.06,-.24); i.x += .06*sin(i.y*5.-uT*4.)-.12*i.y*abs(i.y); return vec2(a*.8, p.z > 0. ? ink(2., 0., drop(vec3(i,0.), .40, .05, .84)) : 2.); }`,
  },
  // Your keys: what never leaves the wallet
  key: {
    view: [-0.4, 0.26, 0.72, 1.0], sway: 0.4,
    at: `vec2 at(vec3 p){
      p.y -= .34; vec2 d = vec2(flat2(abs(length(p.xy-vec2(0.,.20))-.41)-.20, p.z, .20, .19), 0.); d = U(d, vec2(cap(p, vec3(0.,-.40,0.), vec3(0.,-1.28,0.), .165), 0.));
      d = U(d, vec2(cap(p, vec3(.08,-1.22,0.), vec3(.34,-1.22,0.), .135), 0.)); d = U(d, vec2(cap(p, vec3(.08,-.86,0.), vec3(.27,-.86,0.), .125), 0.));
      return U(d, vec2(cy(p-vec3(0.,-.36,0.), .255,.115,.10), 2.)); }`,
  },
} as const satisfies Record<string, Solid>;

export type SolidName = keyof typeof SOLIDS;
/** The moment the still pictures (public/ink-icons) show: the live icon starts there, held just as it is in its still. */
export const SOLID_AT = 1.2;
/** The whole program for one object. */
export const solidSource = (name: SolidName) => solidProgram(SOLIDS[name].at);
/** (the same for any shape: `fine` is for the pictures that are drawn once, `ground` 0 leaves out the shadow under it) */
export const solidProgram = (at: string, fine = false, ground = 1) => HEAD + at + TAIL.replace(/\bSH\b/, fine ? "48" : "22").replace(/\bGROUND\b/, ground.toFixed(1));
