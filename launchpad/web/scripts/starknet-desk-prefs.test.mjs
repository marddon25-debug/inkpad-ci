// STARKPad bundle desk prefs saved for the signed-in wallet (owner 2026-12-12: "after section drags and customized, they
// must be saved for that wallet signature"): strict validation through the desk's own parsers, the 64 KB cap, one
// wallet never reaching another's prefs, first sign-in merge (upload / server wins + note), and the offline fallback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/starknet/deskPrefs.ts");
const { createDeskPrefsSync } = await import("../lib/starknet/deskPrefsSync.ts");
const { defaultLayout } = await import("../lib/starknet/deskLayout.ts");
const { newRule } = await import("../lib/starknet/holderAlerts.ts");

const TOKEN = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const arranged = () => {
  const l = defaultLayout(false);
  l.order.top = ["chart"];
  l.order.right = l.order.right.filter((x) => x !== "chart");
  l.closed = ["claims"];
  l.heights = { holders: 900 };
  l.hide.holders = ["sold"];
  return { ...P.emptyDeskPrefs(1), layout: l, alerts: { [TOKEN]: [newRule("r1", { name: "Big sells", side: "sell" })] }, alertSettings: { notify: true, sound: false, voice: true, perMin: 10 },
    strkAlerts: [{ id: "s1", name: "zone", on: true, kind: "enter", lo: 0.1, hi: 0.2, pct: null, mins: null, repeat: false, cooldownMin: 0, firedAt: null, done: false }],
    recent: [{ address: TOKEN, symbol: "STRK", name: "Starknet", logo: "", pinned: true, at: 5 }], labels: { "0xabc": { name: "main", note: "" } } };
};
const memStore = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, structuredClone(v)); } }; };

test("validation: junk shapes are refused, contents are cleaned by the desk's parsers", () => {
  for (const junk of [null, 5, "x", [], { v: 2 }, { v: 1, wallet: "0x1" }, { v: 1, layout: "top" }, { v: 1, alerts: [] }, { v: 1, alerts: { notatoken: [] } },
    { v: 1, alerts: { [TOKEN]: { id: "r" } } }, { v: 1, strkAlerts: {} }, { v: 1, recent: "0x1" }, { v: 1, labels: [] }, { v: 1, at: -1 }, { v: 1, alertSettings: 3 }]) {
    assert.equal(P.parseDeskPrefs(junk).ok, false, JSON.stringify(junk));
  }
  const r = P.parseDeskPrefs({ v: 1, layout: { v: 2, order: { top: ["chart", "nope", "chart"] }, heights: { chart: 99999, bogus: 5 }, hide: { holders: ["sold", "evil"] }, strk: "x" },
    alerts: { [TOKEN]: [{ id: "a", side: "weird", size: { min: "1" } }, { noid: true }], "0x1": [] }, recent: [{ address: "nope" }, { address: TOKEN, symbol: "<b>S</b>" }], labels: { "0xab": { name: "a\u0000b", note: 7 }, bad: { name: "x" } } });
  assert.equal(r.ok, true);
  const p = r.prefs;
  assert.deepEqual(p.layout.order.top, ["chart"]);
  assert.equal(p.layout.heights.chart, 2400);
  assert.equal("bogus" in p.layout.heights, false);
  assert.deepEqual(p.layout.hide.holders, ["sold"]);
  assert.equal(p.layout.strk, "tv");
  assert.equal(p.alerts[TOKEN].length, 1);
  assert.equal(p.alerts[TOKEN][0].side, "either");
  assert.equal(p.alerts[TOKEN][0].size.min, null);
  assert.equal("0x1" in p.alerts, false, "an empty rule list is not a saved list");
  assert.equal(p.recent.length, 1);
  assert.equal(p.recent[0].symbol, "bS/b");
  assert.deepEqual(Object.keys(p.labels), ["0xab"]);
  // a valid arranged desk round-trips unchanged
  const a = arranged();
  const back = P.parseDeskPrefs(JSON.parse(JSON.stringify(a)));
  assert.equal(back.ok, true);
  assert.equal(P.samePrefs(back.prefs, P.parseDeskPrefs(back.prefs).prefs), true);
  assert.deepEqual(back.prefs.layout.order.top, ["chart"]);
});

test("size cap: over 64 KB is refused (413), under it is kept", async () => {
  const labels = {};
  for (let i = 1; i <= 400; i++) labels["0x" + i.toString(16)] = { name: "n".repeat(32), note: "x".repeat(200) };
  const big = { v: 1, labels };
  assert.ok(P.prefsBytes(big) > P.DESK_PREFS_MAX_BYTES);
  const r = P.parseDeskPrefs(big);
  assert.equal(r.ok, false);
  const st = memStore();
  const out = await P.handleDeskPrefs("PUT", "sn:0xa", { prefs: big }, st);
  assert.equal(out.status, 413);
  assert.equal(st.m.size, 0);
  const ok = await P.handleDeskPrefs("PUT", "sn:0xa", { prefs: arranged() }, st);
  assert.equal(ok.status, 200);
  assert.ok(P.prefsBytes(ok.body.prefs) < P.DESK_PREFS_MAX_BYTES);
  assert.equal((await P.handleDeskPrefs("PUT", "sn:0xa", { prefs: "junk" }, st)).status, 400);
});

test("one wallet can never read or write another's prefs", async () => {
  const st = memStore();
  const A = "sn:0xa", B = "evm:0x" + "b".repeat(40);
  assert.equal((await P.handleDeskPrefs("PUT", A, { prefs: arranged() }, st)).status, 200);
  assert.deepEqual((await P.handleDeskPrefs("GET", B, null, st)).body, { prefs: null }, "B sees nothing of A's");
  await P.handleDeskPrefs("PUT", B, { prefs: P.emptyDeskPrefs(2) }, st);
  const a = await P.handleDeskPrefs("GET", A, null, st);
  assert.deepEqual(a.body.prefs.layout.order.top, ["chart"], "B's write did not touch A's");
  // no verified session: 401, nothing read or written; a body cannot name a wallet (unknown field)
  assert.equal((await P.handleDeskPrefs("GET", null, null, st)).status, 401);
  assert.equal((await P.handleDeskPrefs("PUT", "0xa", { prefs: arranged() }, st)).status, 401, "a raw address is not a verified id");
  assert.equal((await P.handleDeskPrefs("PUT", A, { prefs: { ...arranged(), wallet: B } }, st)).status, 400);
  assert.equal(st.m.size, 2);

  // the id comes only from the verified signed header: a header claiming wallet B but signed by A is refused
  const header = (maker, signer) => Buffer.from(JSON.stringify({ maker, exp: Date.now() + 60_000, signature: [signer] })).toString("base64");
  const verifier = (h) => async (maker) => JSON.parse(Buffer.from(h, "base64").toString()).signature[0] === maker;
  const hOk = header("0x0A", "0xa"), hForged = header("0xb", "0xa");
  const get = (h, extra = {}) => (n) => ({ "x-sn-cond-auth": h, ...extra })[n] ?? null;
  assert.equal(await P.resolveDeskWallet(get(hOk), { sn: verifier(hOk) }), "sn:0xa");
  assert.equal(await P.resolveDeskWallet(get(hForged), { sn: verifier(hForged) }), null);
  assert.equal(await P.resolveDeskWallet(() => null, { sn: async () => true }), null, "no session, no wallet");
  assert.equal(await P.resolveDeskWallet((n) => (n === "x-account-session" ? "tok" : null), { sn: async () => true }), null, "accounts off: no EVM verifier");
  assert.equal(await P.resolveDeskWallet((n) => (n === "x-account-session" ? "tok" : null), { sn: async () => true, evm: async () => "0x" + "C".repeat(40) }), "evm:0x" + "c".repeat(40));
  assert.equal(await P.resolveDeskWallet((n) => (n === "x-account-session" ? "tok" : null), { sn: async () => true, evm: async () => null }), null);
});

// ── the sync engine, with a fake network, a fake local copy and manual timers ──
function rig({ server = null, local = P.emptyDeskPrefs(1), fail = false } = {}) {
  const calls = [];
  let srv = server, loc = structuredClone(local), applied = 0;
  const timers = [];
  const s = createDeskPrefsSync({
    fetchJson: async (method, headers, body) => {
      calls.push({ method, headers, body });
      if (fail) throw new Error("offline");
      if (method === "GET") return { status: 200, body: { prefs: srv } };
      srv = body.prefs;
      return { status: 200, body: { ok: true } };
    },
    readLocal: () => structuredClone(loc),
    applyLocal: (p) => { loc = structuredClone(p); applied++; },
    setTimer: (f, ms) => { timers.push({ f, ms }); return timers.length - 1; },
    clearTimer: (i) => { if (timers[i]) timers[i].f = null; },
    now: () => 1000,
  });
  return { s, calls, timers, get srv() { return srv; }, get loc() { return loc; }, set loc(v) { loc = v; }, get applied() { return applied; } };
}
const AUTH = { id: "sn:0xa", headers: { "x-sn-cond-auth": "h" } };

test("first sign-in with nothing on the server: this browser's arrangement is uploaded and kept", async () => {
  const r = rig({ local: arranged() });
  await r.s.setAuth(AUTH);
  assert.deepEqual(r.calls.map((c) => c.method), ["GET", "PUT"]);
  assert.deepEqual(r.srv.layout.order.top, ["chart"]);
  assert.equal(r.applied, 0);
  assert.equal(r.s.getState().mode, "wallet");
  assert.equal(r.s.getState().note, "");
  // nothing arranged anywhere: nothing uploaded, still "saved to your wallet" from the next change on
  const e = rig();
  await e.s.setAuth(AUTH);
  assert.deepEqual(e.calls.map((c) => c.method), ["GET"]);
  assert.equal(e.s.getState().mode, "wallet");
});

test("both exist: the server wins, with the one-line note (none when they already match)", async () => {
  const r = rig({ server: arranged(), local: P.emptyDeskPrefs(1) });
  await r.s.setAuth(AUTH);
  assert.equal(r.applied, 1);
  assert.deepEqual(r.loc.layout.order.top, ["chart"]);
  assert.equal(r.s.getState().note, "Loaded your saved desk layout");
  assert.equal(r.calls.filter((c) => c.method === "PUT").length, 0, "the server copy is not overwritten by this browser's");
  const same = rig({ server: arranged(), local: arranged() });
  await same.s.setAuth(AUTH);
  assert.equal(same.s.getState().note, "");
  assert.deepEqual(P.decideSync(null, P.emptyDeskPrefs()).action, "none");
});

test("changes: debounced PUT when signed in, at once on Reset layout, nothing when signed out", async () => {
  const r = rig({ server: arranged(), local: arranged() });
  r.s.changed(); // before sign-in: nothing
  assert.equal(r.timers.length, 0);
  await r.s.setAuth(AUTH);
  r.loc = { ...r.loc, layout: null };
  r.s.changed(); r.s.changed();
  assert.equal(r.timers.filter((t) => t.f).length, 1, "one pending PUT");
  assert.equal(r.timers.at(-1).ms, 1500);
  r.timers.at(-1).f();
  await new Promise((ok) => setImmediate(ok));
  assert.equal(r.srv.layout, null, "the reset reached the server");
  r.loc = arranged();
  assert.equal(await r.s.flush(), true);
  assert.deepEqual(r.srv.layout.order.top, ["chart"]);
  await r.s.setAuth(null);
  const before = r.timers.length;
  r.s.changed();
  assert.equal(r.s.getState().mode, "browser");
  assert.equal(r.timers.length, before, "signed out: no PUT scheduled");
});

test("offline: the server can't be reached, the desk keeps working from this browser", async () => {
  const r = rig({ local: arranged(), fail: true });
  await r.s.setAuth(AUTH); // must not throw
  const st = r.s.getState();
  assert.equal(st.mode, "browser");
  assert.equal(st.offline, true);
  assert.equal(st.loading, false);
  assert.equal(r.applied, 0);
  assert.deepEqual(r.loc.layout.order.top, ["chart"], "this browser's copy untouched");
  assert.equal(await r.s.flush(), false);
});

test("a refused session (401) drops back to this browser and tells the caller", async () => {
  const dropped = [];
  const s = createDeskPrefsSync({ fetchJson: async () => ({ status: 401, body: {} }), readLocal: () => arranged(), applyLocal: () => assert.fail("never applied"), onUnauthorized: (a) => dropped.push(a.id) });
  await s.setAuth(AUTH);
  assert.equal(s.getState().mode, "browser");
  assert.deepEqual(dropped, ["sn:0xa"]);
});
