// STARKPad v7 anti-snipe buy tax, the app side (update 9), offline:
//   - lib/starknet/snipeTax.ts against the contract's own 1,040 vectors (cairo/starkpad/tests/data/snipe_tax_vectors.txt,
//     copied to scripts/fixtures/starknet-snipe-tax-vectors.txt; snforge's snipe_v7_unit checks the same file);
//   - the v7 token constructor tail (order + caps), the launch request's checks, the listing's parse;
//   - a taxed buy's net and min-out (the router / AVNU check the GROSS: the gross minimum must keep the buyer's net);
//   - wiring: everything is inert while v7 isn't deployed (V7 null in this checkout).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-snipe-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
delete process.env.NODE_ENV;
const cwd = process.cwd();
process.chdir(TMP);
globalThis.fetch = async () => { throw new Error("offline test: no network"); };
const S = await import("../lib/starknet/snipeTax.ts");
const W = await import("../lib/starknet/v7.ts");
const V2M = await import("../lib/starknet/v2.ts");
const L = await import("../lib/server/starknet/launch.ts");
const REG = await import("../lib/server/starknet/launches.ts");
const SN = await import("../lib/server/starknet/snipe.ts");
const SW = await import("../lib/server/starknet/swap.ts");
const SEC = await import("../lib/starknet/launchSections.ts");
const { hash } = await import("starknet");
process.chdir(cwd);
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const A = (c) => "0x0" + c.repeat(62);
const CREATOR = "0x" + "0".repeat(63) + "1";
const P = (h) => "0x" + BigInt(h).toString(16).padStart(64, "0");
// a seeded PRNG (the same numbers every run)
let seed = 0x5eed1234;
const rnd = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const rbig = (bits) => { let x = 0n; for (let i = 0; i < bits; i += 30) x = (x << 30n) | BigInt(ri(0, 2 ** 30 - 1)); return x & ((1n << BigInt(bits)) - 1n); };

test("parity: snipeTax.ts reproduces all 1,040 contract vectors (rate, tax, net)", () => {
  const text = src("scripts/fixtures/starknet-snipe-tax-vectors.txt");
  // the fixture is the contract suite's file, byte for byte
  assert.equal(text, src("cairo/starkpad/tests/data/snipe_tax_vectors.txt"));
  const v = S.parseVectors(text);
  assert.equal(v.length, 1040);
  let taxed = 0, edges = 0;
  for (const x of v) {
    const rate = S.snipeRateBps(x.bps, x.secs, x.opensAt, x.now);
    assert.equal(rate, x.rate, `rate ${x.bps}/${x.secs} open ${x.opensAt} now ${x.now}`);
    assert.equal(S.snipeTaxOf(x.gross, rate), x.tax);
    assert.equal(S.snipeNetOf(x.gross, rate), x.net);
    assert.equal(x.net + x.tax, x.gross);
    if (x.tax > 0n) taxed++;
    if (x.now === x.opensAt || x.now === x.opensAt + x.secs || x.now + 1n === x.opensAt) edges++;
  }
  assert.ok(taxed > 300 && edges > 50, `coverage: ${taxed} taxed, ${edges} edges`);
});

test("rate: 0 before the open and from ends_at on, the full bps at the open, never rises once open", () => {
  assert.equal(S.snipeRateBps(9000, 300, 1000n, 999n), 0);
  assert.equal(S.snipeRateBps(9000, 300, 1000n, 1000n), 9000);
  assert.equal(S.snipeRateBps(9000, 300, 1000n, 1150n), 4500);
  assert.equal(S.snipeRateBps(9000, 300, 1000n, 1299n), 30);
  assert.equal(S.snipeRateBps(9000, 300, 1000n, 1300n), 0);
  assert.equal(S.snipeRateBps(9000, 300, 0n, 5n), 0, "not started");
  assert.equal(S.snipeRateBps(0, 300, 1000n, 1000n), 0);
  for (let k = 0; k < 200; k++) {
    const bps = ri(1, 9000), secs = ri(1, 300), open = BigInt(ri(1, 1e6));
    let prev = Infinity;
    for (let t = 0; t <= secs; t++) {
      const r = S.snipeRateBps(bps, secs, open, open + BigInt(t));
      assert.ok(r <= prev && r <= bps);
      prev = r;
    }
  }
});

test("snipeMaxRate / snipeQuoteRate: the highest rate any second in the range charges (brute force)", () => {
  for (let k = 0; k < 400; k++) {
    const s = { bps: ri(0, 9000), secs: ri(0, 300), opensAt: BigInt(ri(0, 1) ? ri(500, 1500) : 0) };
    if ((s.bps === 0) !== (s.secs === 0)) { s.bps = 0; s.secs = 0; }
    const from = BigInt(ri(0, 2000)), to = from + BigInt(ri(0, 400));
    let want = 0;
    if (s.opensAt === 0n) want = s.bps; // not started: the window opens at the launch
    else for (let t = from; t <= to; t++) want = Math.max(want, S.snipeRateBps(s.bps, s.secs, s.opensAt, t));
    assert.equal(S.snipeMaxRate(s, from, to), want, JSON.stringify({ ...s, opensAt: String(s.opensAt), from: String(from), to: String(to) }));
    const now = BigInt(ri(400, 2000));
    const q = S.snipeQuoteRate(s, now);
    for (let t = now - BigInt(S.SNIPE_QUOTE_SLACK_SEC); t <= now + BigInt(S.SNIPE_QUOTE_HORIZON_SEC); t++) assert.ok(q >= S.snipeRateBps(s.bps, s.secs, s.opensAt, t));
  }
  // a window about to open counts as open (its rate jumps 0 -> bps in one second)
  assert.equal(S.snipeQuoteRate({ bps: 2500, secs: 120, opensAt: 1030n }, 1000n), 2500);
  assert.equal(S.snipeQuoteRate({ bps: 2500, secs: 120, opensAt: 2000n }, 1000n), 0);
  // inside the window: the rate S.SNIPE_QUOTE_SLACK_SEC earlier (rates only fall)
  assert.equal(S.snipeQuoteRate({ bps: 9000, secs: 300, opensAt: 1000n }, 1150n), S.snipeRateBps(9000, 300, 1000n, 1140n));
});

test("taxed buy: the gross minimum keeps the buyer's net minimum at the quoted rate and every lower one", () => {
  for (let k = 0; k < 3000; k++) {
    const gross = k < 300 ? BigInt(ri(0, 5000)) : rbig(ri(20, 110));
    const rate = [0, 1, 9000, 8999, 5000][k % 5] ?? ri(0, 9000);
    const r = k % 7 === 0 ? ri(0, 9000) : rate;
    const slip = [0, 1, 50, 100, 300, 1000, 5000][k % 7];
    const t = S.taxedBuy(gross, r, slip);
    assert.equal(t.net, S.snipeNetOf(gross, r));
    assert.equal(t.tax + t.net, gross);
    assert.equal(t.netMin, S.slippageMin(t.net, slip));
    // the router lets through any gross >= grossMin; at the quoted rate or lower the buyer nets >= netMin
    for (const r2 of [r, Math.floor(r / 2), 0, Math.max(0, r - 1)]) assert.ok(S.snipeNetOf(t.grossMin, r2) >= t.netMin, `net at ${r2}`);
    // ...and it is the smallest such gross (no extra slack handed to a sandwich)
    if (t.grossMin > 0n) assert.ok(S.snipeNetOf(t.grossMin - 1n, r) < t.netMin);
    // never stricter than the untaxed minimum on the same fill (+1 for rounding): no extra reverts (a dust net whose
    // minimum is floored up to 1 aside)
    if ((t.net * BigInt(10_000 - slip)) / 10_000n > 0n) assert.ok(t.grossMin <= S.slippageMin(gross, slip) + 1n, `grossMin ${t.grossMin} vs ${S.slippageMin(gross, slip)}`);
    // the fill itself always passes its own minimum
    assert.ok(t.grossMin <= gross);
  }
  // untaxed = the planner's old figures exactly
  const u = S.taxedBuy(123456789n, 0, 100);
  assert.deepEqual([u.net, u.netMin, u.grossMin], [123456789n, SW.minOut(123456789n, 100), SW.minOut(123456789n, 100)]);
  // a worked example: 1,000 tokens at 25% and 1% slippage
  const w = S.taxedBuy(1000n * 10n ** 18n, 2500, 100);
  assert.equal(w.net, 750n * 10n ** 18n);
  assert.equal(w.netMin, 7425n * 10n ** 17n);
  assert.equal(w.grossMin, 990n * 10n ** 18n);
});

test("snipeFigures (planner): net shown, gross minimum to the router; the dry run's own burn raises the rate, never lowers it", () => {
  const sn = { rate: 2500, bps: 9000, secs: 300, opensAt: 1000, endsAt: 1300, taxFree: false, now: 1200 };
  const g = 10n ** 21n;
  const f = SW.snipeFigures(g, sn, 100);
  assert.equal(f.net, (g * 7500n) / 10000n);
  assert.equal(f.grossMin, S.taxedBuy(g, 2500, 100).grossMin);
  assert.deepEqual({ bps: f.info.bps, startBps: f.info.startBps, endsAt: f.info.endsAt, tax: f.info.tax }, { bps: 2500, startBps: 9000, endsAt: 1300, tax: String(g - f.net) });
  // the dry run took 30% (an earlier block): that rate is used
  assert.equal(SW.snipeFigures(g, sn, 100, { tax: (g * 3000n) / 10000n, bps: 3000 }).rate, 3000);
  // ...a later block's lower rate never lowers the quote's
  assert.equal(SW.snipeFigures(g, sn, 100, { tax: (g * 1000n) / 10000n, bps: 1000 }).rate, 2500);
  // only the burn seen (no SnipeTaxed parsed): the rate it implies, rounded up
  assert.equal(SW.snipeFigures(g, null, 100, { tax: (g * 1234n) / 10000n + 1n, bps: 0 }).rate, 1235);
  // no tax anywhere -> null: the planner's untaxed path, byte for byte
  assert.equal(SW.snipeFigures(g, null, 100), null);
  // a v7 token whose tax couldn't be read, and no burn seen -> unknown (the planner refuses a signable plan)
  assert.deepEqual(SW.snipeFigures(g, { unknown: true }, 100), { unknown: true });
  // tax-free buyer: rate 0, figures = untaxed
  const tf = SW.snipeFigures(g, { ...sn, rate: 0, taxFree: true }, 100);
  assert.deepEqual([tf.net, tf.grossMin, tf.info.taxFree], [g, SW.minOut(g, 100), true]);
});

test("snipeTaxedIn: reads SnipeTaxed (u256 halves summed), else the buyer's burn to 0xdead; other tokens / buyers ignored", () => {
  const token = A("5"), buyer = A("6");
  const sel = (n) => hash.getSelectorFromName(n);
  const ev = (from, keys, data) => ({ from, keys, data });
  const taxed = (b, tax, bps) => ev(token, [sel("SnipeTaxed"), b], ["0x64", "0x0", "0x" + (tax & ((1n << 128n) - 1n)).toString(16), "0x" + (tax >> 128n).toString(16), "0x" + bps.toString(16), "0x0", "0x0"]);
  const big = (1n << 130n) + 7n;
  assert.deepEqual(SN.snipeTaxedIn([taxed(buyer, 25n, 2500), taxed(buyer, big, 3000), taxed(A("7"), 99n, 9000), ev(A("8"), [sel("SnipeTaxed"), buyer], ["0x1", "0x0", "0x5", "0x0", "0x1", "0x0", "0x0"])], token, buyer), { tax: 25n + big, bps: 3000 });
  const burn = ev(token, [sel("Transfer"), buyer, "0xdead"], ["0x2a", "0x0"]);
  assert.deepEqual(SN.snipeTaxedIn([burn, ev(token, [sel("Transfer"), buyer, A("9")], ["0x2a", "0x0"])], token, buyer), { tax: 42n, bps: 0 });
  assert.deepEqual(SN.snipeTaxedIn([], token, buyer), { tax: 0n, bps: 0 });
});

test("v7 token constructor: ..., early_wallet_bps, snipe_bps, snipe_secs, whitelist length, entries (0, 0, 0 when off)", () => {
  const o = { protectSecs: 300, maxWalletBps: 200, maxTxBps: 100, holdersBps: 5000, locker: A("7"), early: { secs: 120, signer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", capBps: 100, walletBps: 50 } };
  const off = V2M.tokenCtorV7("Name", "SYM", 10n ** 27n, CREATOR, A("2"), o);
  assert.deepEqual(off.slice(-7), ["0x78", "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x64", "0x32", "0x0", "0x0", "0x0"]);
  const wl = [A("a"), "0x" + "b".repeat(63)];
  const on = V2M.tokenCtorV7("Name", "SYM", 10n ** 27n, CREATOR, A("2"), { ...o, snipe: { bps: 2500, secs: 120, whitelist: wl } });
  assert.equal(on.length, off.length + 2);
  assert.deepEqual(on.slice(off.length - 3), ["0x9c4", "0x78", "0x2", "0x" + "a".repeat(62), "0x" + "b".repeat(63)]);
  assert.deepEqual(S.snipeCalldata(0, 0, []), ["0x0", "0x0", "0x0"]);
  // V7 is off in this checkout: tokenCtorV2 keeps the v6 layout (no early tail, no snipe tail) whatever is asked
  assert.equal(W.V7, null);
  const v6 = V2M.tokenCtorV2("Name", "SYM", 10n ** 27n, CREATOR, A("2"), { ...o, early: undefined });
  assert.deepEqual(V2M.tokenCtorV2("Name", "SYM", 10n ** 27n, CREATOR, A("2"), { ...o, snipe: { bps: 2500, secs: 120, whitelist: wl } }), v6);

  // the listing reads the same calldata back (UDC ContractDeployed: address, deployer, unique, class, n, calldata.., salt)
  const udc = (c) => [A("3"), A("4"), "0x0", A("9"), "0x" + c.length.toString(16), ...c, "0x1"];
  const pOff = REG.v2Ctor(udc(off), true);
  assert.deepEqual(pOff.snipe, { bps: 0, secs: 0, whitelist: [] });
  assert.equal(pOff.early.walletBps, 50);
  const pOn = REG.v2Ctor(udc(on), true);
  assert.deepEqual(pOn.snipe, { bps: 2500, secs: 120, whitelist: wl.map(P) });
  // a class without the tax (calldata ends after the early window) reads as off; a short or long tail is refused
  assert.deepEqual(REG.v2Ctor(udc(off.slice(0, -3)), true).snipe, { bps: 0, secs: 0, whitelist: [] });
  assert.equal(REG.v2Ctor(udc([...off.slice(0, -1), "0x2", A("a")]), true), null, "length 2, one entry");
  assert.equal(REG.v2Ctor(udc([...on, "0x1"]), true), null, "trailing felt");
  assert.equal(REG.v2Ctor(udc(off.slice(0, -1)), true), null, "half a tail");
  // the listing's cap check (as the token / locker refuse them)
  assert.match(src("lib/server/starknet/launches.ts"), /if \(sn && snipeConfigError\(sn\.bps, sn\.secs, sn\.whitelist, creator\)\) throw bad\("not a STARKPad launch: the anti-snipe tax is outside STARKPad's caps"\)/);
  assert.match(src("lib/server/starknet/launches.ts"), /\.\.\.\(v7 && ctor\?\.snipe && ctor\.snipe\.bps > 0 \? \{ snipe: /);
});

test("caps: snipeConfigError is the token constructor's checks", () => {
  const ok = (b, s, w = []) => S.snipeConfigError(b, s, w, CREATOR);
  assert.equal(ok(0, 0), null);
  assert.equal(ok(9000, 300), null);
  assert.equal(ok(1, 1, [A("a")]), null);
  assert.equal(ok(9001, 300), "StarkPad: bad snipe tax");
  assert.equal(ok(9000, 301), "StarkPad: bad snipe tax");
  assert.equal(ok(100, 0), "StarkPad: bad snipe tax");
  assert.equal(ok(0, 60), "StarkPad: bad snipe tax");
  assert.equal(ok(0, 0, [A("a")]), "StarkPad: bad snipe whitelist", "a list while off");
  assert.equal(ok(100, 60, ["0x0"]), "StarkPad: bad snipe whitelist");
  assert.equal(ok(100, 60, ["0x1"]), "StarkPad: bad snipe whitelist", "the creator (any padding)");
  assert.equal(ok(100, 60, Array.from({ length: 51 }, (_, i) => "0x" + (i + 2).toString(16))), "StarkPad: bad snipe whitelist");
  assert.equal(ok(100, 60, Array.from({ length: 50 }, (_, i) => "0x" + (i + 2).toString(16))), null);
});

test("launch request: checkSnipeInput / parseSnipe mirror the caps in plain words; duplicates stored once", () => {
  const c = (raw) => S.checkSnipeInput(raw, CREATOR);
  assert.deepEqual(c(undefined).value, S.SNIPE_OFF);
  assert.deepEqual(c({ bps: 0, secs: 0, whitelist: [] }).value, S.SNIPE_OFF);
  assert.deepEqual(c({ bps: 2500, secs: 120, whitelist: ["0xA", "0x0a", " 0xb "] }).value, { bps: 2500, secs: 120, whitelist: ["0x" + "0".repeat(63) + "a", "0x" + "0".repeat(63) + "b"] });
  const err = (raw, re) => assert.match(c(raw).error ?? "", re, JSON.stringify(raw));
  err({ bps: 9001, secs: 60 }, /0-90% at the open/);
  err({ bps: 25.5, secs: 60 }, /whole bps/);
  err({ bps: 100, secs: 301 }, /0-300 seconds/);
  err({ bps: 100, secs: 0 }, /both the tax and the window, or neither/);
  err({ bps: 0, secs: 60 }, /both the tax and the window, or neither/);
  err({ bps: 0, secs: 0, whitelist: [A("a")] }, /only with the anti-snipe tax on/);
  err({ bps: 100, secs: 60, whitelist: Array.from({ length: 51 }, (_, i) => "0x" + (i + 2).toString(16)) }, /up to 50 addresses/);
  err({ bps: 100, secs: 60, whitelist: ["0x0"] }, /zero address/);
  err({ bps: 100, secs: 60, whitelist: ["0x" + "0".repeat(63) + "1"] }, /your own wallet/);
  err({ bps: 100, secs: 60, whitelist: ["hello"] }, /not a Starknet address/);
  err({ bps: 100, secs: 60, whitelist: ["0x" + "8".repeat(63)] }, /not a Starknet address/, ">= 2^251");
  err({ bps: 100, secs: 60, whitelist: "0x1" }, /a list of Starknet addresses/);
  err([1], /\{ bps, secs, whitelist \}/);
  // whatever passes the request check passes the token's constructor
  for (let k = 0; k < 300; k++) {
    const raw = { bps: ri(0, 1) ? ri(0, 9500) : 0, secs: ri(0, 1) ? ri(0, 330) : 0, whitelist: Array.from({ length: ri(0, 3) ? ri(0, 4) : ri(45, 55) }, () => (ri(0, 20) ? "0x" + rbig(200).toString(16) : ri(0, 1) ? "0x0" : CREATOR)) };
    const r = c(raw);
    if (r.value) assert.equal(S.snipeConfigError(r.value.bps, r.value.secs, r.value.whitelist, CREATOR), null, JSON.stringify(raw));
  }
  // the server's wrapper: a 400 with the same words
  assert.deepEqual(L.parseSnipe(undefined, CREATOR), S.SNIPE_OFF);
  assert.throws(() => L.parseSnipe({ bps: 9500, secs: 60 }, CREATOR), (e) => e.status === 400 && /0-90%/.test(e.message));
  // planLaunch: checked before anything is built; refused (never silently dropped) unless the launch is a v7 one
  const pl = src("lib/server/starknet/launch.ts");
  assert.match(pl, /const p = parseLaunch\(r\);\n(  \/\/[^\n]*\n)+  const snipe = parseSnipe\(r\.snipe, p\.creator\);\n  const snipeOn = snipe\.bps > 0;\n  const usd = /);
  assert.match(pl, /const early = useV7 \? earlyFor\(V7\) : undefined;\n  if \(snipeOn && V7 && !useV7\) throw bad\([^)]*, 503\);\n  if \(snipeOn && !useV7\) throw bad\(/);
  assert.match(pl, /\.\.\.\(useV7 \? \{ split, early, \.\.\.\(snipeOn \? \{ snipe \} : \{\}\) \} : \{\}\)/);
});

test("launch form: the tax-free box (validated, zero / creator refused, duplicates dropped, at most 50) and its payload", () => {
  const box = (text, creator = CREATOR) => S.parseSnipeWhitelist(text, creator);
  const b = box(`0xa, 0xA\n0x${"0".repeat(63)}a;0xb  0x0 0x1 nope`);
  assert.deepEqual(b.list, ["0x" + "0".repeat(63) + "a", "0x" + "0".repeat(63) + "b"]);
  assert.deepEqual([b.dupes, b.zero, b.creator, b.invalid], [2, true, true, ["nope"]]);
  const many = Array.from({ length: 51 }, (_, i) => "0x" + (i + 2).toString(16)).join("\n");
  assert.equal(box(many).over, true);
  assert.equal(box(many).list.length, 51);
  const f = (text, bps = 2500, secs = 120) => S.snipeFormOut({ bps, secs, text }, CREATOR);
  assert.deepEqual(f("0xa 0xa").payload, { bps: 2500, secs: 120, whitelist: ["0x" + "0".repeat(63) + "a"] });
  assert.equal(f("0xa", 2500, 0).payload, null, "window off = off, the box ignored");
  assert.equal(f("0xa", 0, 120).payload, null, "0% = off");
  assert.equal(f("0xa", 2500, 240).payload, null, "only the offered windows");
  assert.match(f("nope").error, /^Not Starknet addresses: nope$/);
  assert.match(f("0x0").error, /zero address/);
  assert.match(f("0x1").error, /Your own wallet/);
  assert.match(f(many).error, /^Up to 50 addresses: remove 1$/);
  assert.equal(f("").error, "");
  // every payload the form can send passes the server's check and the token's constructor
  for (const secs of S.SNIPE_WINDOWS) for (const bps of [0, 1, 2500, 9000]) {
    const p = f("0xa 0xb", bps, secs).payload;
    if (p) { assert.deepEqual(S.checkSnipeInput(p, CREATOR).value, p); assert.equal(S.snipeConfigError(p.bps, p.secs, p.whitelist, CREATOR), null); }
  }
  assert.deepEqual([...S.SNIPE_WINDOWS], [0, 60, 120, 180, 300]);
  assert.ok(Math.max(...S.SNIPE_WINDOWS) <= S.MAX_SNIPE_SECS);
  // the preview: full bps at the open, 0 at the end, never rising
  const cv = S.snipeCurve(2500, 120, 24);
  assert.deepEqual([cv[0], cv.at(-1)], [{ t: 0, bps: 2500 }, { t: 120, bps: 0 }]);
  for (let i = 1; i < cv.length; i++) assert.ok(cv[i].bps <= cv[i - 1].bps);
  assert.deepEqual([S.fmtSnipeLeft(0), S.fmtSnipeLeft(59.9), S.fmtSnipeLeft(125), S.fmtSnipeLeft(-3)], ["0:00", "0:59", "2:05", "0:00"]);
  // a box problem opens Advanced (never out of sight)
  assert.equal(SEC.sectionErrors({ snipe: "x" }).advanced, "x");
});

test("wiring: inert until v7 is deployed (V7 null here); v6 / v2 launches and every other token behave as before", async () => {
  assert.equal(W.V7, null);
  // the server read answers null without touching the chain (fetch throws in this test)
  assert.equal(await SN.snipeState(A("5")), null);
  assert.equal(await SN.snipeBuyTax(A("5"), A("6")), null);
  const sn = src("lib/server/starknet/snipe.ts");
  assert.match(sn, /if \(!token \|\| !V7\) return null;/);
  assert.match(sn, /if \(!l \|\| !isV7Locker\(l\.locker\)\) return null;/);
  // the planner reads it only with V7 set and only for a buy of a non-core token; untaxed plans keep their figures
  const sw = src("lib/server/starknet/swap.ts");
  assert.match(sw, /const snipeP: Promise<SnipeBuy \| null> = !V7 \|\| CORE_TOKENS\.some\(\(t\) => sameAddress\(t\.address, buyA\)\) \? Promise\.resolve\(null\) : snipeBuyTax\(buyA, taker\)/);
  assert.match(sw, /const minimum = fig \? fig\.grossMin : minOut\(best\.out, slippageBps\);/);
  assert.match(sw, /const minimum = taxed \? taxed\.grossMin : minOut\(best\.quoted, slippageBps\);/);
  // an unread tax never yields a signable plan
  assert.match(sw, /if \(fig && "unknown" in fig\) throw Object\.assign\(new Error\(`couldn't read \$\{buy\.symbol\}'s anti-snipe tax/);
  assert.match(sw, /if \(fig && !taxed && r\.quoteOnly !== true\) throw/);
  // client: nothing fetches or renders with V7 null
  const ui = src("components/starknet/SnipeTax.tsx");
  assert.match(ui, /if \(!V7 \|\| !token\) return;/);
  assert.equal((ui.match(/if \(!V7 \|\| !(s|tax)\) return null;/g) ?? []).length, 3, "banner, quote note, order line");
  // the launch form: controls and payload only on the v7 path
  const lf = src("components/starknet/LaunchForm.tsx");
  assert.match(lf, /\{v7ui && <SnipeTaxControls value=\{snipe\} /);
  assert.match(lf, /\.\.\.\(v7ui && snipeOut\.payload \? \{ snipe: snipeOut\.payload \} : \{\}\)/);
  assert.match(lf, /const snipeErr = v7ui \? snipeOut\.error : "";/);
  // the token page: the banner only with V7 and a STARKPad v2-family launch
  assert.match(src("app/(site)/terminal/[address]/page.tsx"), /\{V7 && d\.starknetLaunch\?\.version === 2 && <SnipeTaxBanner token=\{d\.address\} \/>\}/);
  // swap box: the tax line and the note; a taxed quote is never reused from the tab's cache
  const sb = src("components/starknet/SwapBox.tsx");
  assert.match(sb, /label: "Anti-snipe tax \(burned\)", bps: st\.bps/);
  assert.match(sb, /\{plan\?\.snipeTax && <SnipeQuoteNote tax=\{plan\.snipeTax\} seenAt=\{plan\.seenAt\} \/>\}/);
  assert.match(sb, /if \(!x\.snipeTax\) quoteCache\.set\(/);
  // orders ticket: the live line on buys
  assert.match(src("components/starknet/orders/SnOrdersCard.tsx"), /\{effSide === "buy" && route === "swap" && <SnipeTaxLine token=\{token\} \/>\}/);
  // the exact line the brief asks for, in the form and the banner
  assert.equal((ui.match(/t\("Buys only\. The tax is burned\. Fixed at launch, nobody can change it\. The tax-free list is public\."\)/g) ?? []).length, 2);
  // the curve pad's anti-snipe presets fit the 300 s cap
  // (2026-12-11 launcher pass: the presets moved to lib/starknet/launcherFlow.ts, renamed Light / Strong, same numbers;
  // CurveLaunch.tsx uses them as SNIPE)
  const cl = src("lib/starknet/launcherFlow.ts");
  assert.match(src("components/starknet/curve/CurveLaunch.tsx"), /const SNIPE = CURVE_SNIPE;/);
  assert.match(cl, /soft: \{ label: "Light", bps: 1000, secs: 120, /);
  assert.match(cl, /hard: \{ label: "Strong", bps: 2500, secs: 300, /);
  for (const m of cl.match(/export const CURVE_SNIPE = \{[\s\S]*?\} as const;/)[0].matchAll(/secs: (\d+)/g)) assert.ok(Number(m[1]) <= 300);
});
