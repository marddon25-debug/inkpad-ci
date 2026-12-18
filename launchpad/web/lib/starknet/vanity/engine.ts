// Starknet vanity-address engine (StarkTools "Vanity address", lib/starknet/vanity/vanity.worker.ts). Pure BigInt, no
// DOM, no keys: it grinds a contract-address SALT, which is public data. A Starknet address is
//   H(PREFIX, deployer, salt', class_hash, H(calldata)) mod (2^251 - 256)      H = pedersen chain (computeHashOnElements)
// with salt' = salt (deploy_account, UDC not-unique), pedersen(caller, salt) (UDC unique) or poseidon([caller, salt])
// (the STARKPad curve pad's deploy_syscall). Per try only salt' and the last four pedersens change, and in each of those
// one input is constant, so a try is: [salt' hash] + 4 "half" pedersens. Speed, against @scure/starknet's generic
// pedersen (252 projective adds + an affine conversion per hash, ~1.4k hashes/s on one M4 thread):
//   - the constant half is folded into one precomputed affine point;
//   - the variable half walks w-bit windows of precomputed affine multiples (Jacobian + affine mixed adds, 7M+4S);
//   - tries run in lockstep batches, so each step's Jacobian -> affine conversion costs ONE field inversion per batch
//     (Montgomery's trick) instead of one per hash.
// Every hit is re-derived by the page with starknet.js before it is shown (never trust the fast path alone).
import { ec } from "starknet";

export const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
export const ADDR_BOUND = 2n ** 251n - 256n;
/** "STARKNET_CONTRACT_ADDRESS" as a felt. */
export const CONTRACT_ADDRESS_PREFIX = 0x535441524b4e45545f434f4e54524143545f41444452455353n;
const LOW_BITS = 248n;
const LOW_MASK = (1n << LOW_BITS) - 1n;

// Pedersen shift point and the four bases (StarkWare's nothing-up-my-sleeve points, as in @scure/starknet).
const PED: readonly (readonly [bigint, bigint])[] = [
  [2089986280348253421170679821480865132823066470938446095505822317253594081284n, 1713931329540660377023406109199410414810705867260802078187082345529207694986n],
  [996781205833008774514500082376783249102396023663454813447423147977397232763n, 1668503676786377725805489344771023921079126552019160156920634619255970485781n],
  [2251563274489750535117886426533222435294046428347329203627021249169616184184n, 1798716007562728905295480679789526322175868328062420237419143593021674992973n],
  [2138414695194151160943305727036575959195309218611738193261179310511854807447n, 113410276730064486255102093846540133784865286929052426931474106396135072156n],
  [2379962749567351885752724891227938183011949129833673362440656643086021394946n, 776496453633298175483985398648758586525933812536653089401905292063708816422n],
];

// ── field ──────────────────────────────────────────────────────────────────────────────────────
const md = (x: bigint) => { x %= P; return x < 0n ? x + P : x; };
export function inv(a: bigint): bigint {
  // extended Euclid (a != 0)
  let r0 = P, r1 = md(a), t0 = 0n, t1 = 1n;
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [t0, t1] = [t1, t0 - q * t1]; }
  if (r0 !== 1n) throw new Error("not invertible");
  return md(t0);
}

// ── affine helpers (precompute only; not hot) ─────────────────────────────────────────────────────
type Aff = readonly [bigint, bigint];
function affAdd(a: Aff | null, b: Aff | null): Aff | null {
  if (!a) return b; if (!b) return a;
  if (a[0] === b[0]) {
    if (md(a[1] + b[1]) === 0n) return null;
    const l = md((3n * a[0] * a[0] + 1n) * inv(2n * a[1])); // curve a = 1
    const x = md(l * l - 2n * a[0]); return [x, md(l * (a[0] - x) - a[1])];
  }
  const l = md((b[1] - a[1]) * inv(b[0] - a[0]));
  const x = md(l * l - a[0] - b[0]); return [x, md(l * (a[0] - x) - a[1])];
}
function affMul(p: Aff, k: bigint): Aff | null {
  let r: Aff | null = null, q: Aff | null = p;
  while (k > 0n) { if (k & 1n) r = affAdd(r, q); q = affAdd(q, q); k >>= 1n; }
  return r;
}
/** Batch-normalise Jacobian points to affine with one inversion. */
function batchAffine(X: bigint[], Y: bigint[], Z: bigint[], outX: bigint[], outY: bigint[] | null) {
  const n = Z.length, acc = new Array<bigint>(n);
  let a = 1n;
  for (let i = 0; i < n; i++) { acc[i] = a; a = (a * Z[i]) % P; }
  let iv = inv(a);
  for (let i = n - 1; i >= 0; i--) {
    const zi = (iv * acc[i]) % P; iv = (iv * Z[i]) % P;
    const z2 = (zi * zi) % P;
    outX[i] = (X[i] * z2) % P;
    if (outY) outY[i] = (Y[i] * ((z2 * zi) % P)) % P;
  }
}

// ── windowed tables ─────────────────────────────────────────────────────────────────────────────
/** Affine multiples d * 2^(w*i) * B, flat: table[i * (2^w - 1) + d - 1] as [x, y] pairs in two arrays. */
interface Table { w: number; windows: number; xs: bigint[]; ys: bigint[] }
function buildTable(base: Aff, bits: number, w: number): Table {
  const windows = Math.ceil(bits / w), per = (1 << w) - 1;
  const xs: bigint[] = new Array(windows * per), ys: bigint[] = new Array(windows * per);
  let wb: Aff = base; // 2^(w*i) * B
  for (let i = 0; i < windows; i++) {
    // d * wb for d = 1..per, by repeated Jacobian adds, normalised in one batch
    const X: bigint[] = [], Y: bigint[] = [], Z: bigint[] = [];
    let cx = wb[0], cy = wb[1], cz = 1n;
    for (let d = 1; d <= per; d++) {
      X.push(cx); Y.push(cy); Z.push(cz);
      if (d < per) {
        if (d === 1) { const two = affAdd(wb, wb)!; cx = two[0]; cy = two[1]; cz = 1n; }
        else { const r = madd(cx, cy, cz, wb[0], wb[1]); cx = r[0]; cy = r[1]; cz = r[2]; }
      }
    }
    const ox: bigint[] = new Array(per), oy: bigint[] = new Array(per);
    batchAffine(X, Y, Z, ox, oy);
    for (let d = 0; d < per; d++) { xs[i * per + d] = ox[d]; ys[i * per + d] = oy[d]; }
    if (i + 1 < windows) wb = affMul(wb, 1n << BigInt(w))!;
  }
  return { w, windows, xs, ys };
}

/** Jacobian (X1,Y1,Z1) + affine (x2,y2), madd-2007-bl. Throws on the (probability ~2^-250) equal-x case. */
function madd(X1: bigint, Y1: bigint, Z1: bigint, x2: bigint, y2: bigint): [bigint, bigint, bigint] {
  const Z1Z1 = (Z1 * Z1) % P;
  const U2 = (x2 * Z1Z1) % P;
  const S2 = (((y2 * Z1) % P) * Z1Z1) % P;
  let H = U2 - X1; if (H < 0n) H += P;
  if (H === 0n) throw new Error("degenerate add");
  const HH = (H * H) % P;
  const I = (4n * HH) % P;
  const J = (H * I) % P;
  let r = 2n * (S2 - Y1); r %= P; if (r < 0n) r += P;
  const V = (X1 * I) % P;
  let X3 = (r * r - J - 2n * V) % P; if (X3 < 0n) X3 += P;
  let Y3 = (r * (V - X3) - 2n * ((Y1 * J) % P)) % P; if (Y3 < 0n) Y3 += P;
  let Z3 = ((Z1 + H) * (Z1 + H) - Z1Z1 - HH) % P; if (Z3 < 0n) Z3 += P;
  return [X3, Y3, Z3];
}

// ── half pedersen ───────────────────────────────────────────────────────────────────────────────
interface Half { lo: Table; hi: Table }
let HALF_A: Half | null = null, HALF_B: Half | null = null, TABLE_W = 0;
/** Build the tables once per worker (w = 8: 2 x 7.9k points, ~0.3 s). Larger w = fewer adds, more memory. */
export function initTables(w?: number) {
  w ??= TABLE_W || 8;
  if (TABLE_W === w && HALF_A && HALF_B) return;
  HALF_A = { lo: buildTable(PED[1], 248, w), hi: buildTable(PED[2], 4, 4) };
  HALF_B = { lo: buildTable(PED[3], 248, w), hi: buildTable(PED[4], 4, 4) };
  TABLE_W = w;
}
const partA = (v: bigint) => affAdd(affMul(PED[1], v & LOW_MASK), affMul(PED[2], v >> LOW_BITS));
const partB = (v: bigint) => affAdd(affMul(PED[3], v & LOW_MASK), affMul(PED[4], v >> LOW_BITS));
/** Reference pedersen(a, b) on affine points (precompute and tests only; slow). */
export const pedersenRef = (a: bigint, b: bigint): bigint => affAdd(affAdd(PED[0], partA(a)), partB(b))![0];
/** P0 + a*(P1,P2): the start point when the FIRST input is constant and the second is walked. */
const fixFirst = (a: bigint): Aff => affAdd(PED[0], partA(a))!;
/** P0 + b*(P3,P4): the start point when the SECOND input is constant and the first is walked. */
const fixSecond = (b: bigint): Aff => affAdd(PED[0], partB(b))!;
/** start + v * (table bases), Jacobian. `start` is affine. */
function walk(start: Aff, v: bigint, h: Half): [bigint, bigint, bigint] {
  let X = start[0], Y = start[1], Z = 1n;
  const lo = h.lo, w = BigInt(lo.w), per = (1 << lo.w) - 1, mask = BigInt(per);
  let x = v & LOW_MASK;
  for (let i = 0; x > 0n; i++, x >>= w) {
    const d = Number(x & mask);
    if (d) { const k = i * per + d - 1; [X, Y, Z] = madd(X, Y, Z, lo.xs[k], lo.ys[k]); }
  }
  const top = Number(v >> LOW_BITS);
  if (top) [X, Y, Z] = madd(X, Y, Z, h.hi.xs[top - 1], h.hi.ys[top - 1]);
  return [X, Y, Z];
}

// ── poseidon (hades, t = 3, 8 full + 83 partial rounds, x^3; MDS [[3,1,1],[1,-1,1],[1,1,-2]]) ──────
let RC: bigint[][] | null = null;
function rc(): bigint[][] { return RC ??= (ec.starkCurve.poseidonSmall as unknown as { roundConstants: bigint[][] }).roundConstants.map((r) => r.map(BigInt)); }
function hades(s0: bigint, s1: bigint, s2: bigint): [bigint, bigint, bigint] {
  const C = rc();
  for (let r = 0; r < 91; r++) {
    const c = C[r];
    s0 += c[0]; s1 += c[1]; s2 += c[2];
    if (r < 4 || r >= 87) {
      s0 %= P; s1 %= P; s2 %= P;
      s0 = (((s0 * s0) % P) * s0) % P; s1 = (((s1 * s1) % P) * s1) % P; s2 = (((s2 * s2) % P) * s2) % P;
    } else { s2 %= P; s2 = (((s2 * s2) % P) * s2) % P; }
    const t = s0 + s1 + s2;
    const n0 = (t + 2n * s0) % P, n1 = md(t - 2n * s1), n2 = md(t - 3n * s2);
    s0 = n0; s1 = n1; s2 = n2;
  }
  return [s0, s1, s2];
}
/** poseidon_hash_span([a, b]) / starknet.js computePoseidonHashOnElements([a, b]). */
export function poseidon2(a: bigint, b: bigint): bigint {
  const [x0, x1, x2] = hades(a, b, 0n);
  return hades(md(x0 + 1n), x1, x2)[0];
}

// ── the grind ───────────────────────────────────────────────────────────────────────────────────
export type SaltKind = "raw" | "pedersen" | "poseidon";
export interface GrindSpec {
  /** salt' = salt ("raw": deploy_account, UDC not-unique), pedersen(caller, salt) (UDC unique),
   *  poseidon([caller, salt]) (STARKPad curve pad). */
  kind: SaltKind;
  caller: bigint;
  deployer: bigint;
  classHash: bigint;
  /** computeHashOnElements(constructor calldata) */
  ctorHash: bigint;
  /** lowercase hex, matched on the address's 63 hex digits after "0x0" (prefix) / its last digits (suffix) */
  prefix: string;
  suffix: string;
}
export interface Matcher { test: (addr: bigint) => boolean }
export function matcher(prefix: string, suffix: string): Matcher {
  const sv = suffix ? BigInt("0x" + suffix) : 0n, sm = (1n << BigInt(4 * suffix.length)) - 1n;
  const pv = prefix ? BigInt("0x" + prefix) : 0n, ps = BigInt(252 - 4 * prefix.length);
  return { test: (a) => (!suffix || (a & sm) === sv) && (!prefix || (a >> ps) === pv) };
}

export interface Grinder {
  /** Try `count` salts from `start` (a multiple of the batch is fastest). Returns the first hit, or null. */
  run(start: bigint, count: number): { salt: bigint; address: bigint } | null;
}
export function grinder(spec: GrindSpec, batch = 128): Grinder {
  initTables();
  const A = HALF_A!, B = HALF_B!;
  const m = matcher(spec.prefix, spec.suffix);
  // constants of the chain: h2 = ped(ped(0, PREFIX), deployer); every later step has one constant input
  const h2 = pedersenRef(pedersenRef(0n, CONTRACT_ADDRESS_PREFIX), spec.deployer);
  const cCaller = fixFirst(spec.caller);         // pedersen(caller, salt) (UDC unique): walk b
  const cH2 = fixFirst(h2);                      // ped(h2, salt'):  walk b
  const cCls = fixSecond(spec.classHash);        // ped(h3, class):  walk a
  const cCtor = fixSecond(spec.ctorHash);        // ped(h4, ctorHash)
  const cLen = fixSecond(5n);                    // ped(h5, 5)

  const X = new Array<bigint>(batch), Y = new Array<bigint>(batch), Z = new Array<bigint>(batch), out = new Array<bigint>(batch);
  const step = (vals: bigint[], start: Aff, half: Half) => {
    for (let i = 0; i < batch; i++) { const r = walk(start, vals[i], half); X[i] = r[0]; Y[i] = r[1]; Z[i] = r[2]; }
    batchAffine(X, Y, Z, out, null);
    for (let i = 0; i < batch; i++) vals[i] = out[i];
  };
  return {
    run(start, count) {
      const v = new Array<bigint>(batch);
      for (let done = 0; done < count; done += batch) {
        const base = start + BigInt(done);
        for (let i = 0; i < batch; i++) {
          const s = base + BigInt(i);
          v[i] = spec.kind === "poseidon" ? poseidon2(spec.caller, s) : s;
        }
        try {
          if (spec.kind === "pedersen") step(v, cCaller, B);
          step(v, cH2, B);
          step(v, cCls, A);
          step(v, cCtor, A);
          step(v, cLen, A);
        } catch { continue; } // a degenerate add (~2^-250): skip this batch of salts
        for (let i = 0; i < batch; i++) {
          let a = v[i]; if (a >= ADDR_BOUND) a -= ADDR_BOUND;
          if (m.test(a)) return { salt: base + BigInt(i), address: a };
        }
      }
      return null;
    },
  };
}

/** Expected tries for a pattern: 16 per hex digit (the 63-digit prefix's first digit has 8 values: 0-7). */
export function expectedTries(prefix: string, suffix: string): number {
  return 16 ** suffix.length * (prefix ? 8 * 16 ** (prefix.length - 1) : 1);
}
