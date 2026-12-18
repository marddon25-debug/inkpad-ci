// node --experimental-strip-types --test scripts/stock-fast-ops.test.mjs
// The three fast-lane operations scripts (rebalance, gas monitor, excess-share plan) against MOCKED transports: no
// network, no key. Every gate is tried: dry run, role, kill switch (on and unread), caps, unread values, own recipients.
import { registerHooks, register } from "node:module";
registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; if (s === "next/server") return n("next/server.js", c); return n(s, c); } });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
const O = await import("../lib/server/starknet/stockFastOps.ts");
const { EXEC_CAPS } = await import("../lib/server/starknet/stockFastFloat.ts");

const USD = 1_000_000n, E18 = 10n ** 18n;
const OWN = { snHot: "0x5001", rhHot: "0x000000000000000000000000000000000000a11c", arc: "0x000000000000000000000000000000000000a4c0", cold: "0x0c01d" };
const RAILS = {
  cctpOutCalls: ({ burn6, arcRecipient, maxFee6 }) => [{ contract_address: "0xusdc", entry_point: "approve", calldata: ["0xtm", String(burn6), "0"] }, { contract_address: "0xtm", entry_point: "deposit_for_burn_with_hook", calldata: [String(burn6), "26", arcRecipient, String(maxFee6)] }],
  cctpOutMaxFee6: async (b) => b / 1000n + 200_000n,
  cctpInTxs: ({ amount6, snRecipient }) => [{ to: "0xarcusdc", data: `0xapprove${amount6}` }, { to: "0xarctm", data: `0xburn${snRecipient}` }],
};
function io(over = {}) {
  const rows = [], alarms = [], sent = [];
  let st = O.emptyRebalanceState(), gst = O.emptyGasState(), now = 1_800_000_000_000;
  const x = {
    rows, alarms, sent,
    now: () => now, tick: (ms) => (now += ms),
    log: (r) => rows.push(r), alarm: async (a) => void alarms.push(a), kill: async () => null,
    read: async () => ({ snHotUsdc6: 2_000n * USD, snInvUsdc6: 400n * USD, rhUsdg6: 300n * USD }),
    state: async () => structuredClone(st), saveState: async (s) => void (st = structuredClone(s)),
    snSendHot: async (calls) => { sent.push(calls); return "0xtx1"; },
    get st() { return st; },
    ...over,
  };
  x.gas = { ...x, state: async () => structuredClone(gst), saveState: async (s) => void (gst = structuredClone(s)), get gst() { return gst; } };
  return x;
}
const ENV = { STOCK_FAST_ROLE: "rebalance,gas" };

test("rebalance: dry run plans Starknet -> Robinhood, sends nothing, journals the legs", async () => {
  const m = io();
  const r = await O.rebalancePass(m, { send: false, own: OWN, rails: RAILS, env: ENV });
  assert.equal(r.legs.length, 2);
  assert.equal(r.legs[0].auto, true);
  assert.equal(r.legs[0].recipient, OWN.arc);
  assert.equal(r.legs[1].auto, false);
  assert.match(r.legs[1].commands[0], /"recipient":"0x0+a11c"/);
  assert.equal(r.refused, "dry run (pass --send to act)");
  assert.equal(m.sent.length, 0);
  assert.ok(m.rows.some((x) => x.ev === "rebalance_planned"));
  assert.equal(m.st.moving, null);
});

test("rebalance: --send without the role, with the kill switch on, or unread: nothing is sent", async () => {
  for (const [over, env, want] of [
    [{}, {}, /STOCK_FAST_ROLE/],
    [{ kill: async () => "owner" }, ENV, /kill switch is on/],
    [{ kill: async () => { throw new Error("x"); } }, ENV, /could not be read/],
  ]) {
    const m = io(over);
    const r = await O.rebalancePass(m, { send: true, own: OWN, rails: RAILS, env });
    assert.match(r.refused, want);
    assert.equal(m.sent.length, 0);
  }
});

test("rebalance: --send with the role sends leg 1 only, marks moving before the send, and never twice", async () => {
  const m = io();
  const r = await O.rebalancePass(m, { send: true, own: OWN, rails: RAILS, env: ENV });
  assert.equal(r.refused, null);
  assert.equal(m.sent.length, 1);
  assert.equal(m.sent[0][1].calldata[2], OWN.arc);
  assert.deepEqual(m.st.moving.done, [1]);
  m.tick(60_000);
  const r2 = await O.rebalancePass(m, { send: true, own: OWN, rails: RAILS, env: ENV });
  assert.equal(r2.legs.length, 0, "no second rebalance while one is moving");
  assert.equal(m.sent.length, 1);
  // owner marks leg 2 done: no longer moving
  await O.rebalancePass(m, { send: false, own: OWN, rails: RAILS, env: ENV, done: [2] });
  assert.equal(m.st.moving, null);
});

test("rebalance: a lost answer keeps 'moving' and pages; the inventory is never moved; unread refuses", async () => {
  const m = io({ snSendHot: async () => { throw new Error("timeout"); } });
  await O.rebalancePass(m, { send: true, own: OWN, rails: RAILS, env: ENV });
  assert.ok(m.st.moving);
  assert.ok(m.alarms.some((a) => a.key === "fast:rebalance:failed"));
  const low = io({ read: async () => ({ snHotUsdc6: 100n * USD, snInvUsdc6: 3_000n * USD, rhUsdg6: 0n }) });
  const r = await O.rebalancePass(low, { send: true, own: OWN, rails: RAILS, env: ENV });
  assert.equal(low.sent.length, 0);
  assert.match(r.refused, /hot account's own USDC/);
  assert.ok(low.alarms.some((a) => a.key === "fast:rebalance:hot"));
  const un = io({ read: async () => ({ snHotUsdc6: null, snInvUsdc6: 1n, rhUsdg6: 1n }) });
  const r3 = await O.rebalancePass(un, { send: true, own: OWN, rails: RAILS, env: ENV });
  assert.match(r3.refused, /unread: snHotUsdc6/);
  assert.equal(un.sent.length, 0);
});

test("rebalance: Robinhood -> Starknet is owner commands only; caps refuse an oversized action; no Arc = no auto leg", async () => {
  const m = io({ read: async () => ({ snHotUsdc6: 100n * USD, snInvUsdc6: 0n, rhUsdg6: 2_800n * USD }) });
  const r = await O.rebalancePass(m, { send: true, own: OWN, rails: RAILS, env: ENV });
  assert.equal(r.legs[0].auto, false);
  assert.equal(r.legs[1].recipient, OWN.snHot);
  assert.match(r.refused, /owner command/);
  assert.equal(m.sent.length, 0);
  const big = io({ read: async () => ({ snHotUsdc6: 100_000n * USD, snInvUsdc6: 0n, rhUsdg6: 0n }) });
  const rb = await O.rebalancePass(big, { send: true, own: OWN, rails: RAILS, env: ENV, target6: 50_000n * USD });
  if (rb.legs.length && rb.legs[0].amount6 > EXEC_CAPS.rebalancePerAction6) assert.match(rb.refused, /cap/);
  const na = io();
  const rn = await O.rebalancePass(na, { send: true, own: { ...OWN, arc: null }, rails: RAILS, env: ENV });
  assert.equal(rn.legs[0].auto, false);
  assert.equal(na.sent.length, 0);
});

const ACCTS = [
  { name: "hot-sn", chain: "starknet", address: "0x5001", ...O.GAS_LEVELS.hotSn },
  { name: "guardian-sn", chain: "starknet", address: "0x6001", ...O.GAS_LEVELS.incidentSn, duringKill: true },
  { name: "hot-rh", chain: "robinhood", address: "0xa11c", ...O.GAS_LEVELS.hotRh },
];
test("gas: levels, page once an hour, dry run refills nothing", async () => {
  const bal = { "hot-sn": 250n * E18, "guardian-sn": 3n * E18, "hot-rh": (2n * E18) / 1000n };
  const m = io().gas;
  const sends = [];
  const g = { ...m, balance: async (a) => bal[a.name], refill: { starknet: async (to, amt) => (sends.push([to, amt]), "0xr") } };
  const r = await O.gasPass(g, { send: false, accounts: ACCTS, env: ENV });
  assert.deepEqual(r.rows.map((x) => x.level), ["low", "page", "page"]);
  assert.equal(r.rows[0].refill, String(350n * E18));
  assert.equal(sends.length, 0);
  const pagesAfter1 = m.alarms.length;
  assert.equal(pagesAfter1, 2);
  await O.gasPass(g, { send: false, accounts: ACCTS, env: ENV });
  assert.equal(m.alarms.length, pagesAfter1, "same page not repeated within the hour");
});

test("gas: --send refills with the role; kill switch stops all but the incident accounts; no funder = by hand; unread pages", async () => {
  const bal = { "hot-sn": 250n * E18, "guardian-sn": 3n * E18, "hot-rh": (2n * E18) / 1000n };
  const sends = [];
  const mk = (kill) => { const m = io({ kill }).gas; return { ...m, balance: async (a) => bal[a.name], refill: { starknet: async (to, amt) => (sends.push([to, amt]), "0xr") } }; };
  const r = await O.gasPass(mk(async () => null), { send: true, accounts: ACCTS, env: ENV });
  assert.deepEqual(r.sent.map((s) => s.name), ["hot-sn", "guardian-sn"]);
  assert.match(r.refused["hot-rh"], /no robinhood gas funder/);
  sends.length = 0;
  const k = await O.gasPass(mk(async () => "owner"), { send: true, accounts: ACCTS, env: ENV });
  assert.deepEqual(k.sent.map((s) => s.name), ["guardian-sn"]);
  assert.match(k.refused["hot-sn"], /kill switch/);
  const nr = await O.gasPass(mk(async () => null), { send: true, accounts: ACCTS, env: {} });
  assert.equal(nr.sent.length, 0);
  const m = io().gas;
  const u = await O.gasPass({ ...m, balance: async () => null, refill: {} }, { send: true, accounts: ACCTS.slice(0, 1), env: ENV });
  assert.equal(u.rows[0].level, "unread");
  assert.equal(m.alarms.length, 1);
});

test("gas: at most 4 refills a day per account", async () => {
  const m = io().gas;
  let n = 0;
  const g = { ...m, balance: async () => 1n * E18, refill: { starknet: async () => `0x${++n}` } };
  for (let i = 0; i < 6; i++) { await O.gasPass(g, { send: true, accounts: ACCTS.slice(0, 1), env: ENV }); m.tick(60_000); }
  assert.equal(n, O.GAS_REFILLS_PER_DAY);
});

test("excess plan: chunks by $1,000 and half the sale reserve, floors below the reference, no sends, unread = no chunk", () => {
  const now = 1_800_000_000_000;
  const rows = O.excessPlan([
    { ticker: "NVDA", sToken: "0x5a", decimals: 18, coldBalance: 20n * E18, refUsd: 180, refAt: now - 60_000, saleReservePerHour: 8n * E18 },
    { ticker: "TSLA", sToken: "0x5b", decimals: 18, coldBalance: 1n * E18, refUsd: null, refAt: null, saleReservePerHour: null },
    { ticker: "AAPL", sToken: "0x5c", decimals: 18, coldBalance: null, refUsd: 200, refAt: now, saleReservePerHour: 1n },
    { ticker: "ZERO", sToken: "0x5d", decimals: 18, coldBalance: 0n, refUsd: 1, refAt: now, saleReservePerHour: 1n },
  ], { hot: "0x5001", now });
  assert.equal(rows.length, 3);
  const nv = rows[0];
  assert.equal(nv.chunks.length, 5); // 4 shares a chunk (half of 8/h) < $1,000/180 = 5.55 shares
  assert.equal(nv.chunks[0].shares, 4n * E18);
  assert.equal(nv.chunks[0].usd6, 720n * USD);
  assert.equal(nv.chunks[0].minProceeds6, 720n * USD - (720n * USD * 150n) / 10_000n);
  assert.equal(nv.chunks[1].notBefore - nv.chunks[0].notBefore, 3_600_000);
  assert.deepEqual(nv.calls.keepAsInventory[0].calldata, ["0x5001", "0x" + (20n * E18).toString(16), "0x0"]);
  assert.equal(rows[1].chunks[0].minProceeds6, null);
  assert.match(rows[1].problems.join(" "), /no fresh reference price/);
  assert.equal(rows[2].chunks.length, 0);
  assert.match(rows[2].problems[0], /not read/);
});
