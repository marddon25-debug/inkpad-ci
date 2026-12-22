// INK Launcher's own icons as solid objects: a rocket, a chart panel, a wallet, a bridge ... each a few rounded shapes in
// Ink's purples and white, lit from the top left like wet lacquer. One small program per object (so a page compiles only
// the ones it shows), drawn by the same engine as the liquid pictures (goo.ts). The still pictures in public/ink-icons are
// these very programs at rest, so nothing jumps when the live one takes over.

/** The parts every object is made of, and how they are lit. `at(p)` (distance, material) comes from the object itself.
 *  Materials: 0 white, 1 lilac, 2 violet, 3 deep violet, 4 its own light. */
const HEAD = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o;
uniform vec2 uRes; uniform float uT; uniform vec4 uView;
const vec3 KEY = normalize(vec3(-.52,.74,.60));
float c01(float x){ return clamp(x,0.,1.); }
mat2 rot(float a){ float c = cos(a), s = sin(a); return mat2(c,-s,s,c); }
float ez(float x){ x = c01(x); return x*x*(3.-2.*x); }
float smin(float a, float b, float k){ float h = max(k-abs(a-b),0.)/k; return min(a,b)-h*h*k*.25; }
float smax(float a, float b, float k){ return -smin(-a,-b,k); }
float bx2(vec2 p, vec2 b, float r){ vec2 q = abs(p)-b+r; return length(max(q,0.))+min(max(q.x,q.y),0.)-r; }
float rb(vec3 p, vec3 b, float r){ vec3 q = abs(p)-b+r; return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.)-r; }
float cy(vec3 p, float R, float h, float r){ vec2 q = vec2(length(p.xz)-R+r, abs(p.y)-h+r); return length(max(q,0.))+min(max(q.x,q.y),0.)-r; }
float cz(vec3 p, float R, float h, float r){ return cy(p.xzy, R, h, r); }
float cap(vec3 p, vec3 a, vec3 b, float r){ vec3 u = p-a, v = b-a; return length(u-v*c01(dot(u,v)/dot(v,v)))-r; }
float ring(vec3 p, float R, float r){ return length(vec2(length(p.xy)-R, p.z))-r; }
float egg(vec3 p, vec3 r){ float k = length(p/r); return k*(k-1.)/max(length(p/(r*r)),1e-3); }
float flat2(float d, float z, float h, float r){ vec2 w = vec2(d+r, abs(z)-h+r); return min(max(w.x,w.y),0.)+length(max(w,0.))-r; }
float tri(vec3 p, vec3 a, vec3 b, vec3 c, float r){ vec3 ba = b-a, pa = p-a, cb = c-b, pb = p-b, ac = a-c, pc = p-c, n = cross(ba,ac);
  return sqrt(sign(dot(cross(ba,n),pa))+sign(dot(cross(cb,n),pb))+sign(dot(cross(ac,n),pc)) < 2.
    ? min(min(dot(ba*c01(dot(ba,pa)/dot(ba,ba))-pa,ba*c01(dot(ba,pa)/dot(ba,ba))-pa), dot(cb*c01(dot(cb,pb)/dot(cb,cb))-pb,cb*c01(dot(cb,pb)/dot(cb,cb))-pb)), dot(ac*c01(dot(ac,pc)/dot(ac,ac))-pc,ac*c01(dot(ac,pc)/dot(ac,ac))-pc))
    : dot(n,pa)*dot(n,pa)/dot(n,n))-r; }
vec2 U(vec2 a, vec2 b){ return a.x < b.x ? a : b; }
/** the mark's three columns, flat, in a circle of radius 1 */
float bars(vec2 p){ vec2 q = p; float d = 1e3; for(int i=0;i<3;i++){ float x = i==0 ? -.39 : (i==1 ? 0. : .39), t = i==0 ? .03 : (i==1 ? .62 : .30); d = min(d, bx2(q-vec2(x,(t-.62)*.5), vec2(.145,(t+.62)*.5), .075)); } return d; }
`;

const TAIL = `
vec3 turn(vec3 p){ p.yz = rot(uView.y)*p.yz; p.xz = rot(uView.x)*p.xz; p.xy = rot(uView.z)*p.xy; return p; }
vec2 map(vec3 p){ return at(turn(p)); }
vec3 nrm(vec3 p){ vec3 n = vec3(0.); for(int i=0;i<4;i++){ vec3 e = .5773*(2.*vec3(float(((i+3)>>1)&1),float((i>>1)&1),float(i&1))-1.); n += e*map(p+e*.0016).x; } return normalize(n); }
float shade(vec3 p){ float r = 1., t = .05; for(int i=0;i<22;i++){ float h = map(p+KEY*t).x; r = min(r, 8.*h/t); t += clamp(h*.9,.045,.20); if(r < .01 || t > 1.9) break; } return ez(r); }
float nook(vec3 p, vec3 n){ float s = 0., w = 1.; for(int i=1;i<=4;i++){ float h = .055*float(i); s += (h-map(p+n*h).x)*w; w *= .72; } return c01(1.-2.6*s); }
vec3 sky(vec3 r){
  float box = smoothstep(.78,.92,dot(r,KEY)), strip = exp(-pow((r.x-.80)*6.,2.))*smoothstep(-.6,.3,r.y)*smoothstep(-.2,.3,r.z);
  return vec3(1.)*box*1.10+vec3(.88,.80,1.)*strip*.42+vec3(.72,.58,1.)*smoothstep(.1,1.,r.y)*.30+vec3(.44,.19,.96)*smoothstep(.15,-.95,r.y)*.65;
}
vec3 lit(vec3 p, vec3 rd, float m){
  vec3 n = nrm(p), r = reflect(rd,n); float nv = max(dot(n,-rd),0.), F = pow(1.-nv,4.), sh = shade(p+n*.012), ao = nook(p,n);
  vec3 a, b; float g;
  if(m < .5){ a = vec3(.975,.955,1.); b = vec3(.55,.38,1.); g = .5; }
  else if(m < 1.5){ a = vec3(.85,.76,1.); b = vec3(.42,.20,.95); g = .7; }
  else if(m < 2.5){ a = vec3(.57,.35,1.); b = vec3(.19,.03,.66); g = 1.; }
  else if(m < 3.5){ a = vec3(.32,.12,.84); b = vec3(.09,.01,.36); g = 1.; }
  else { float k = c01(m-4.); return mix(vec3(.80,.66,1.), vec3(1.), c01(nv*1.2)*(1.-k*.4)); }
  float d = c01(.40+.60*dot(n,KEY)); d *= mix(.40,1.,sh);
  vec3 c = mix(b, a, smoothstep(.06,1.02,d)); c = mix(c, b*.62, (1.-ao)*.85);
  c += b*.35*c01(-n.y)*ao;                                                                     // light coming back up from the ground
  c += sky(r)*(.10+.90*F)*g*mix(.45,1.,sh)*mix(.4,1.,ao);
  c += vec3(.80,.68,1.)*pow(1.-nv,2.6)*(.22+.35*max(dot(n,normalize(vec3(.8,.3,-.4))),0.));   // the edge catches light, so a violet part never sinks into the violet page
  return c;
}
void main(){
  vec2 s = (uv*2.-1.)*vec2(uRes.x/uRes.y,1.)*1.42/uView.w; vec3 ro = vec3(0.,0.,7.), rd = normalize(vec3(s,0.)-ro);
  float px = 2.*1.42/uView.w/uRes.y, b = dot(ro,rd), q = b*b-dot(ro,ro)+2.35; vec4 c = vec4(0.);
  if(q > 0.){
    float t = -b-sqrt(q), end = -b+sqrt(q), best = 1e3, bt = t; vec2 h = vec2(1.,0.); bool hit = false;
    for(int i=0;i<72;i++){ h = map(ro+rd*t); if(h.x < best){ best = h.x; bt = t; } if(h.x < .0012){ hit = true; break; } t += h.x*.9; if(t > end) break; }
    if(hit || best < px){ vec3 p = ro+rd*(hit ? t : bt); float m = map(p).y; c = vec4(min(lit(p,rd,m),1.),1.)*(hit ? 1. : 1.-best/px); }
  }
  // its shadow on the page below it
  vec2 g = (s-vec2(0.,-1.20))/vec2(.78,.105); float w = exp(-dot(g,g)*1.5)*.42; c += vec4(vec3(.085,.015,.31)*w,w)*(1.-c.a);
  o = c;
}`;

export interface Solid { /** the shape: vec2 at(vec3 p) */ at: string; /** how it is held: turned, tipped, rolled, and how large */ view: readonly [number, number, number, number]; /** how far it sways */ sway?: number }

export const SOLIDS = {
  // Launch: a rocket with the mark's ink for fire
  rocket: {
    view: [-0.5, 0.18, -0.62, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      p.y -= .16+.05*sin(uT*2.1); p.x += .012*sin(uT*31.); vec3 q = p; float r = length(p.xz);
      float body = smax(length(vec2(r+.94,p.y+.02))-1.40, -(p.y+.60), .10);
      vec2 d = vec2(body, p.y > .50 ? 2. : 0.);
      d = U(d, vec2(length(vec2(length(vec2(r+.94,p.y+.02))-1.40, p.y-.50))-.022, 3.));
      vec3 w = p-vec3(0.,.13,.405); d = U(d, vec2(ring(w,.18,.055), 2.)); d = U(d, vec2(egg(w+vec3(0.,0.,.02),vec3(.15,.15,.08)), 3.));
      vec2 k = abs(p.x) > abs(p.z) ? vec2(abs(p.x),p.z) : vec2(abs(p.z),p.x);
      vec2 f = vec2(k.x,p.y); float fin = max(max(dot(f-vec2(.26,-.10),normalize(vec2(.62,.40))), dot(f-vec2(.72,-.70),normalize(vec2(1.,-.06)))), max(dot(f-vec2(.70,-.94),normalize(vec2(-.38,-.62))), .20-f.x));
      d = U(d, vec2(flat2(fin+.02,k.y,.066,.045), 2.));
      d = U(d, vec2(cy(p-vec3(0.,-.66,0.),.20,.09,.04), 3.));
      float L = .62+.10*sin(uT*17.)+.07*sin(uT*29.), y = -p.y-.72, h = c01(y/L); vec3 v = vec3(p.x+.03*sin(y*9.-uT*22.)*h, y-clamp(y,0.,L), p.z);
      float fire = length(v)-mix(.175,.015,h*h);
      for(int i=0;i<3;i++){ float k = fract(uT*.9+float(i)/3.); fire = smin(fire, length(p-vec3(.10*sin(float(i)*2.4)*k,-1.12-k*.50,.05*cos(float(i)*3.)))-.075*(1.-k)*ez(k*6.), .10); }
      d = U(d, vec2(fire*.8, 1.)); h = c01(y/(L*.62)); return U(d, vec2((length(vec3(v.x, y-clamp(y,0.,L*.62), p.z-.10))-mix(.115,.01,h*h))*.8, 4.)); }`,
  },
  // Terminal: a chart panel with its candles standing out of it
  chart: {
    view: [-0.46, 0.24, 0, 1.0], sway: 0.3,
    at: `vec2 at(vec3 p){
      p.y -= .02+.03*sin(uT*1.3);
      float o_ = bx2(p.xy, vec2(1.10,.88), .24), i_ = bx2(p.xy, vec2(.96,.74), .15);
      vec2 d = vec2(flat2(max(o_,-i_), p.z, .15, .05), 1.); d = U(d, vec2(flat2(i_-.03, p.z+.05, .07, .02), 3.));
      for(int i=0;i<3;i++) d = U(d, vec2(cap(p, vec3(-.86,-.40+.40*float(i),.022), vec3(.86,-.40+.40*float(i),.022), .011), 2.));
      for(int i=0;i<4;i++){ float f = float(i), x = -.63+f*.42, a = sin(uT*1.25+f*1.7), y = (i==0 ? -.28 : i==1 ? .06 : i==2 ? -.10 : .26)+.05*a, h = (i==0 ? .19 : i==1 ? .30 : i==2 ? .17 : .28)+.05*a, m = i==0 || i==2 ? 2. : 0.;
        d = U(d, vec2(rb(p-vec3(x,y,.13), vec3(.125,h,.12), .055), m)); d = U(d, vec2(cap(p, vec3(x,y-h-.13,.11), vec3(x,y+h+.13,.11), .026), m)); }
      return d; }`,
  },
  // Bundler: many wallets in one stack
  stack: {
    view: [0.62, 0.56, 0, 1.0], sway: 0.36,
    at: `vec2 at(vec3 p){
      float g = .43+.085*sin(uT*1.6); vec2 d = vec2(1e3,0.);
      for(int i=0;i<3;i++){ float f = float(i)-1.; vec3 q = p; q.y -= f*g+.03*sin(uT*1.6-float(i)*.9); q.xz = rot(.10*f*sin(uT*.8))*q.xz;
        d = U(d, vec2(rb(q, vec3(.86,.155,.66), .15), 2.-float(i)));
        d = U(d, vec2(rb(q-vec3(.0,-.0,.66), vec3(.26,.105,.055), .05), i==1 ? 2. : i==2 ? 2. : 1.)); d = U(d, vec2(length(q-vec3(0.,0.,.715))-.052, i==2 ? 0. : 0.)); }
      vec3 q = p; q.y -= g+.03*sin(uT*1.6-1.8); q.xz = rot(.10*sin(uT*.8))*q.xz; vec2 u = vec2(q.x,-q.z)/.42;
      return U(d, vec2(flat2(bars(u+vec2(0.,.02))*.42, q.y-.165, .035, .015), 2.)); }`,
  },
  // Bridge: towers, cables, and something always crossing
  bridge: {
    view: [-0.52, 0.30, 0, 1.0], sway: 0.32,
    at: `vec2 at(vec3 p){
      p.y += .06+.02*sin(uT*1.2); float ax = abs(p.x), az = abs(p.z), dk = -.40+.12*(1.-p.x*p.x/1.4); vec3 q = vec3(p.x,p.y-dk,p.z);
      vec2 d = vec2(rb(q, vec3(1.20,.075,.31), .06), 0.); d = U(d, vec2(rb(q-vec3(0.,.07,0.), vec3(1.12,.02,.045), .015), 1.));
      vec3 t = vec3(ax-.58, p.y-.02, az-.31); d = U(d, vec2(rb(t, vec3(.095,.84,.085), .06), 2.));
      d = U(d, vec2(rb(vec3(t.x,p.y-.66,p.z), vec3(.07,.075,.31), .05), 2.)); d = U(d, vec2(rb(vec3(t.x,p.y+.72,p.z), vec3(.24,.16,.46), .10), 3.));
      bool mid = ax < .58; float f = mid ? -.08+2.62*ax*ax : .80-(ax-.58)*1.86, g = mid ? 5.24*ax : -1.86;
      d = U(d, vec2(max(length(vec2((p.y-f)/sqrt(1.+g*g), az-.31))-.034, ax-1.19), 1.));
      float hx = abs(mod(p.x+.095,.19)-.095); d = U(d, vec2(max(max(length(vec2(hx,az-.31))-.017, p.y-f), max(dk-p.y, ax-1.05)), 1.));
      float k = fract(uT*.24), x = mix(-1.02,1.02,ez(k)), s = .165*ez(k*9.)*ez((1.-k)*9.);
      return U(d, vec2(length(p-vec3(x,-.40+.12*(1.-x*x/1.4)+.075+s,0.))-max(s,.001), 1.)); }`,
  },
  // Portfolio: a wallet, a card and a coin coming out of it
  wallet: {
    view: [-0.48, 0.24, 0.05, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      p.y += .20; float a = .5+.5*sin(uT*1.4), b = .5+.5*sin(uT*1.4-1.1);
      vec2 d = vec2(rb(p-vec3(0.,.04,-.13), vec3(1.02,.74,.15), .15), 3.);
      vec3 k = p-vec3(-.26,.58+.20*a,-.10); k.xy = rot(-.07)*k.xy; d = U(d, vec2(rb(k, vec3(.58,.42,.045), .04), 0.)); d = U(d, vec2(rb(k-vec3(-.18,.22,.045), vec3(.26,.055,.02), .02), 2.));
      vec3 c = p-vec3(.52,.62+.26*b,-.02); c.xz = rot(.5*sin(uT*.9))*c.xz; d = U(d, vec2(cz(c,.35,.065,.04), 1.)); d = U(d, vec2(flat2(bars(c.xy/.27)*.27, c.z-.06, .025, .01), 2.));
      d = U(d, vec2(rb(p-vec3(0.,-.10,.12), vec3(1.05,.63,.20), .18), 2.));
      d = U(d, vec2(rb(p-vec3(.82,-.06,.32), vec3(.30,.19,.09), .085), 1.)); return U(d, vec2(length(p-vec3(.72,-.06,.42))-.075, 0.)); }`,
  },
  // Multisender: a paper plane with what it carries spreading out behind it
  plane: {
    view: [-2.42, 0.80, -0.10, 1.02], sway: 0.26,
    at: `vec2 at(vec3 p){
      p.y -= .10+.05*sin(uT*1.7); p.xy = rot(.10*sin(uT*1.1))*p.xy; p.z -= .12;
      vec3 N = vec3(0.,.02,1.22), C = vec3(0.,-.04,-.62), L = vec3(-.98,.20,-.72), R = vec3(.98,.20,-.72), K = vec3(0.,-.46,-.66);
      vec2 d = vec2(tri(p,N,L,C+vec3(-.05,.02,0.),.030), 0.); d = U(d, vec2(tri(p,N,R,C+vec3(.05,.02,0.),.030), 0.)); d = U(d, vec2(tri(p,N,C,K,.034), 2.));
      for(int i=0;i<5;i++){ float f = float(i), k = fract(uT*.32+f*.2); vec3 q = vec3((f-2.)*.42*(.35+k),-.10-.22*k+.05*sin(f*2.),-.78-.52*k); d = U(d, vec2(length(p-q)-.105*ez(k*5.)*(1.-ez(k*1.6-.6)), mod(f,2.) < .5 ? 1. : 0.)); }
      return d; }`,
  },
  // Every tool: four pieces, each taking its turn to move
  blocks: {
    view: [-0.52, 0.42, 0, 1.0], sway: 0.36,
    at: `vec2 at(vec3 p){
      vec2 d = vec2(1e3,0.); float T = uT*.55, s = floor(T), f = ez(fract(T)*1.7);
      for(int i=0;i<4;i++){ vec3 q = p-vec3(i==0||i==3 ? -.50 : .50, i<2 ? .50 : -.50, 0.); bool on = int(mod(s,4.)) == i; float a = on ? f : 0.; q.z -= .22*sin(3.1416*a); q.xz = rot(3.1416*a)*q.xz;
        if(i==1) d = U(d, vec2(length(q)-.45, 0.)); else if(i==2) d = U(d, vec2(rb(q, vec3(.41), .13), 1.)); else d = U(d, vec2(rb(q, vec3(.41), .13), i==0 ? 2. : 3.));
        if(i==0) d = U(d, vec2(rb(vec3(q.xy,abs(q.z)-.42), vec3(.055,.20,.03), .025), 0.)); if(i==0) d = U(d, vec2(rb(vec3(q.xy,abs(q.z)-.42), vec3(.20,.055,.03), .025), 0.));
        if(i==3) d = U(d, vec2(ring(vec3(q.xy,abs(q.z)-.41),.19,.05), 1.)); }
      return d; }`,
  },
  // Docs: two pages, one written on
  page: {
    view: [-0.5, 0.22, 0.07, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      p.y -= .03*sin(uT*1.4); vec3 b = p-vec3(.16,-.06,-.20); b.xy = rot(-.16-.03*sin(uT*1.1))*b.xy; vec2 d = vec2(rb(b, vec3(.74,.94,.075), .07), 2.);
      float c = dot(p.xy-vec2(.46,.66), normalize(vec2(1.,1.))); float s = max(bx2(p.xy, vec2(.76,.98), .16), c-.12); d = U(d, vec2(flat2(s, p.z, .085, .05), 0.));
      float t = max(max(c-.10, .32-p.x), .52-p.y); d = U(d, vec2(flat2(t, p.z-.115, .035, .02), 1.));
      d = U(d, vec2(rb(p-vec3(-.36,.62,.09), vec3(.24,.085,.03), .03), 2.));
      for(int i=0;i<4;i++){ float f = float(i), w = (i==1 ? .40 : i==3 ? .26 : .50)*ez(uT*1.1-f*.4+1.); d = U(d, vec2(cap(p, vec3(-.54,.30-f*.27,.09), vec3(-.54+2.*w,.30-f*.27,.09), .042), i==0 ? 3. : 1.)); }
      return d; }`,
  },
  // Referrals: two links of one chain
  links: {
    view: [-0.35, 0.3, 0.72, 1.0], sway: 0.42,
    at: `vec2 at(vec3 p){
      float k = .045*sin(uT*1.6); vec3 a = p-vec3(0.,.42+k,0.), b = p+vec3(0.,.42+k,0.); a.xz = rot(.35)*a.xz; b.xz = rot(-1.05)*b.xz;
      a.y -= clamp(a.y,-.26,.26); b.y -= clamp(b.y,-.26,.26);
      return U(vec2(ring(a,.36,.155), 0.), vec2(ring(b,.36,.155), 2.)); }`,
  },
  // Discover: a compass whose needle is looking
  compass: {
    view: [-0.45, 0.34, 0, 1.0], sway: 0.34,
    at: `vec2 at(vec3 p){
      vec2 d = vec2(cz(p,1.04,.20,.13), 2.); d = U(d, vec2(ring(p-vec3(0.,0.,.17),.90,.085), 0.)); d = U(d, vec2(cz(p-vec3(0.,0.,.14),.86,.07,.02), 3.));
      vec2 q = abs(p.xy); q = q.x > q.y ? q : q.yx; d = U(d, vec2(cap(vec3(q,p.z), vec3(.66,0.,.215), vec3(.74,0.,.215), .035), 1.));
      float a = -.72+.55*sin(uT*1.1)*(.6+.4*sin(uT*.47))+.05*sin(uT*7.); vec3 n = p; n.xy = rot(a)*n.xy; vec2 m = abs(n.xy); float r = (m.x*.60+m.y*.155-.093)/length(vec2(.60,.155));
      d = U(d, vec2(flat2(r-.012, n.z-.30, .05, .03), n.y > 0. ? 0. : 1.)); return U(d, vec2(length(p-vec3(0.,0.,.35))-.085, 2.)); }`,
  },
  // A token: the mark's own coin
  coin: {
    view: [-0.5, 0.2, 0, 1.0], sway: 0.62,
    at: `vec2 at(vec3 p){
      p.y -= .04*sin(uT*1.5); vec2 d = vec2(cz(p,1.02,.17,.09), 2.); vec3 q = vec3(p.xy,abs(p.z)); d = U(d, vec2(ring(q-vec3(0.,0.,.15),.90,.07), 1.));
      vec2 u = p.z > 0. ? p.xy : vec2(-p.x,p.y); return U(d, vec2(flat2(bars(u/.86)*.86, q.z-.17, .075, .035), 0.)); }`,
  },
  // Ether, for wrapping and unwrapping
  ether: {
    view: [0.42, 0.16, 0, 1.0], sway: 0.9,
    at: `vec2 at(vec3 p){
      float y = .05*sin(uT*1.6); vec3 a = p-vec3(0.,y,0.), b = p+vec3(0.,y,0.); vec2 q = abs(a.xz), r = abs(b.xz);
      float up = (q.x+q.y)*.80+(a.y+.02)*.60-.62, lo = (q.x+q.y)*.42-(a.y+.02)*.90-.33, top = max(up/1.284, lo/1.079);
      float dn = (r.x+r.y)*.80-(b.y+.30)*.72-.56, cut = (r.x+r.y)*.42-(b.y+.02)*.90-.56; float low = max(dn/1.34, -cut/1.079);
      return U(vec2(top-.02, 0.), vec2(low-.02, 2.)); }`,
  },
  // Burn: a flame of ink
  flame: {
    view: [-0.3, 0.14, 0, 1.0], sway: 0.4,
    at: `vec2 at(vec3 p){
      p.y += .28; float s = .10*sin(p.y*3.1-uT*3.4)*smoothstep(-.4,1.,p.y); p.x += s; p.z += .5*s;
      float h = c01((p.y+.1)/1.42), r = mix(.70,.03,h*h*(1.6-.6*h)); float a = length(vec3(p.x,p.y-clamp(p.y,-.1,1.32),p.z))-r;
      vec3 q = p-vec3(-.46,.36+.03*sin(uT*2.7),.10); float hb = c01((q.y+.1)/.62); a = smin(a, length(vec3(q.x-.05*sin(q.y*6.-uT*4.),q.y-clamp(q.y,-.1,.52),q.z))-mix(.22,.02,hb*hb), .16);
      vec3 i = p-vec3(0.,-.16,.44); float hi = c01((i.y+.05)/.72); float n = length(vec3(i.x+.06*sin(i.y*5.-uT*4.),i.y-clamp(i.y,-.05,.62),i.z))-mix(.34,.02,hi*hi);
      return U(vec2(a*.75, 1.), vec2(n*.75, 2.)); }`,
  },
  // Your keys: what never leaves the wallet
  key: {
    view: [-0.4, 0.3, 0.72, 1.0], sway: 0.4,
    at: `vec2 at(vec3 p){
      p.y -= .30; vec2 d = vec2(flat2(abs(length(p.xy-vec2(0.,.22))-.40)-.155, p.z, .15, .09), 0.); d = U(d, vec2(rb(p-vec3(0.,-.74,0.), vec3(.115,.62,.12), .07), 0.));
      d = U(d, vec2(rb(p-vec3(.24,-1.16,0.), vec3(.20,.095,.10), .05), 0.)); d = U(d, vec2(rb(p-vec3(.20,-.84,0.), vec3(.16,.095,.10), .05), 0.));
      return U(d, vec2(rb(p-vec3(0.,-.24,0.), vec3(.20,.085,.185), .06), 2.)); }`,
  },
} as const satisfies Record<string, Solid>;

export type SolidName = keyof typeof SOLIDS;
/** The moment the still pictures (public/ink-icons) show: the live icon starts there, held just as it is in its still. */
export const SOLID_AT = 1.2;
/** The whole program for one object. */
export const solidSource = (name: SolidName) => HEAD + SOLIDS[name].at + TAIL;
