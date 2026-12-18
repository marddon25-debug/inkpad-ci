// scripts/stock-route-b-announce.mjs (re-audit RA-A2): every refusal, the happy path, and parity with the keeper's own
// derivations (sellBoxOf, releaseKey, messageId, snBurnOf) on mocked transports. Also routeb-go.mjs checkRelay's
// relay-owner rule (rehearsal open issue 2). No network.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });

const A = await import("./stock-route-b-announce.mjs");
const M = await A.loadModules();
const { B, R, messageId, snMailbox } = M;
const { encodeAbiParameters, keccak256, getAddress } = await import("viem");

// the repo's pinned vectors (stock-route-b.test.mjs: sellHash cast-computed from Types.sol)
const U = `0x${"1234".padStart(64, "0")}`, SALT = `0x${"abcdef".padStart(64, "0")}`;
const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const ORDER = { snUser: U, token: NVDA, amount: 10n ** 18n, minOut: 99_500_000n, keeperFee: 100_000n, feeBps: 0, deadline: 1_800_001_800n, lsId: `0x${"77".repeat(32)}`,
  lsReceiver: "0x000000000000000000000000000000000000bEEF", lsAmount: 99_000_000n, lsExpiry: 1_800_018_000n, lsAll: false, salt: SALT, lane: 0 };
const STOCK = { token: NVDA, router: "0x1111111111111111111111111111111111111111", sToken: "0x0abc", name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18 };
const CFG = { route: "0x00000000000000000000000000000000000000fa", buyImpl: "0x00000000000000000000000000000000000000b1", sellImpl: "0x00000000000000000000000000000000000000b2", homeImpl: "0x00000000000000000000000000000000000000b3",
  ism: "0x00000000000000000000000000000000000015a0", usdg: { router: "0x2222222222222222222222222222222222222222", sToken: "0x0bbb" }, stocks: { NVDA: STOCK } };
const BOX = B.sellBoxOf(CFG, ORDER);
const KEEPER = "0x000000000000000000000000000000000000cee2";
const ENDED = Number(ORDER.deadline + 3600n) * 1000; // an hour after the order's end
const pad32 = (x) => `0x${BigInt(x).toString(16).padStart(64, "0")}`;
const lo = (x) => `0x${(BigInt(x) & (2n ** 128n - 1n)).toString(16)}`, hi = (x) => `0x${(BigInt(x) >> 128n).toString(16)}`;

/** The burn as Starknet's mailbox emits it (stock-route-b.test.mjs burnEvents): Dispatch + the merkle insert. */
function burnEvents({ box = BOX, amount = ORDER.amount, sToken = STOCK.sToken, router = STOCK.router, nonce = 5, index = 77 } = {}) {
  const m = { version: 3, nonce, origin: B.SN_DOMAIN, destination: 4663, sender: pad32(sToken), recipient: pad32(router), body: `0x${box.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}` };
  const words = [], b = m.body.slice(2);
  for (let i = 0; i < b.length; i += 32) words.push(`0x${b.slice(i, i + 32).padEnd(32, "0")}`);
  const id = messageId(m);
  return { m, id, events: [
    { from_address: snMailbox, keys: [B.SN_SELECTOR.Dispatch], data: ["0x3", `0x${m.nonce.toString(16)}`, `0x${m.origin.toString(16)}`, lo(m.sender), hi(m.sender), "0x1237", lo(m.recipient), hi(m.recipient), `0x${(b.length / 2).toString(16)}`, `0x${words.length.toString(16)}`, ...words] },
    { from_address: "0x1", keys: [B.SN_SELECTOR.InsertedIntoTree], data: [lo(id), hi(id), `0x${index.toString(16)}`] },
  ] };
}

/** A mocked chain. The guard keeps expectedAt by the keeper's key and answers isExpected from it, as the contract does. */
function chain(o = {}) {
  const st = { at: new Map(), floor: 0n, delivered: false, capacity: 2n * 10n ** 17n, keeper: true, rescue: false, sends: [], logs: [], burnTime: ORDER.deadline - 600n,
    receipt: { execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L2", block_number: 900, events: burnEvents().events }, expectOk: true, now: ENDED, keeperAddr: KEEPER, ...o };
  const key = (r, b, a) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "uint256" }], [r, pad32(b), a]));
  const io = {
    config: CFG, now: () => st.now, log: (row) => st.logs.push(row), keeperAddress: () => st.keeperAddr,
    snReceipt: async () => (st.receiptErr ? Promise.reject(new Error("node down")) : st.receipt), snBlockTime: async () => st.burnTime,
    rh: {
      routeOf: async (t) => (getAddress(t) === getAddress(NVDA) ? STOCK.router : `0x${"0".repeat(40)}`),
      keeper: async (a) => st.keeper && getAddress(a) === getAddress(KEEPER), rescuePending: async () => st.rescue, delivered: async () => st.delivered,
      expectedAt: async (k) => st.at.get(k) ?? 0n, expectFloor: async () => st.floor,
      // the contract's own rule (SStockGuardIsm.isExpected), computed independently of the script
      isExpected: async (r, b, a) => { const at = st.at.get(key(r, b, a)) ?? 0n; return at !== 0n && at > st.floor; },
      bucket: async () => ({ capacity: st.capacity }), available: async () => st.capacity, availableSale: async () => 8n * 10n ** 17n, paused: async () => false,
      lastExpect: async () => ORDER.deadline, reserveOpen: async () => false,
    },
    expect: async (route, order) => {
      st.sends.push({ route, order });
      if (!st.expectOk) return { tx: "0xbad", ok: false };
      st.at.set(key(STOCK.router, B.sellBoxOf(CFG, order), order.amount), BigInt(Math.floor(st.now / 1000)));
      return { tx: "0xa11", ok: true };
    },
  };
  return { st, io, key };
}
const run = (io, inp = {}) => A.announcePass(io, M, { order: ORDER, tx: "0x5e11", send: false, afterVoid: false, ...inp });

test("parity: the script's message id, expected hash and box are the keeper's own (and the contract's layout)", async () => {
  const { io, key } = chain();
  const r = await run(io);
  assert.equal(r.code, A.EXIT.OK, r.reason);
  const { id } = burnEvents();
  assert.equal(r.fields.messageId, id);
  assert.equal(r.fields.messageId, messageId(B.snBurnOf(burnEvents().events, { mailbox: snMailbox, sToken: STOCK.sToken, router: STOCK.router, box: BOX, amount: ORDER.amount }).msg));
  assert.equal(r.fields.expectedHash, B.releaseKey(STOCK.router, BOX, ORDER.amount));
  assert.equal(r.fields.expectedHash, key(STOCK.router, BOX, ORDER.amount), "keccak256(abi.encode(router, bytes32(box), amount)), as SStockGuardIsm");
  assert.equal(r.fields.orderHash, "0x16d1ed46233b11db6538367c34deeffa2260b391149713910337b2e7d50fdd16", "the pinned Types.sol vector");
  assert.equal(r.fields.box, B.cloneAddress(CFG.route, CFG.sellImpl, r.fields.orderHash));
  assert.equal(r.fields.nonce, 5);
  assert.equal(r.fields.lane, 0);
  for (const k of ["user", "token", "amount", "messageId", "expectedHash", "isExpected", "expectFloor", "expectedAt", "delivered", "publicCapacity", "keeper"]) assert.ok(k in r.fields, k);
});

test("happy path: dry run sends nothing; --send announces through the keeper path and isExpected reads true; journalled", async () => {
  const { st, io } = chain();
  const dry = await run(io);
  assert.equal(dry.code, A.EXIT.OK);
  assert.match(dry.reason, /would announce/);
  assert.equal(st.sends.length, 0);
  const r = await run(io, { send: true });
  assert.equal(r.code, A.EXIT.OK, r.reason);
  assert.equal(st.sends.length, 1);
  assert.equal(st.sends[0].route, CFG.route);
  assert.deepEqual(st.sends[0].order, ORDER);
  assert.equal(r.fields.isExpectedAfter, true);
  assert.equal(st.logs.length, 2);
  assert.ok(st.logs.every((x) => x.kind === "stock-route-b-announce" && "code" in x && "messageId" in x));
  assert.ok(st.logs.every((x) => !Object.keys(x).some((k) => /key|secret|signature|private/i.test(k))), "no key field in the journal");
  // the same run again: already announced
  const again = await run(io, { send: true });
  assert.equal(again.code, A.EXIT.NOTHING);
  assert.equal(st.sends.length, 1);
});

test("refuses: not final on Starknet (missing, pre-confirmed, received)", async () => {
  for (const receipt of [null, { execution_status: "SUCCEEDED", finality_status: "PRE_CONFIRMED", events: burnEvents().events }, { execution_status: "SUCCEEDED", finality_status: "RECEIVED" }]) {
    const { st, io } = chain({ receipt });
    const r = await run(io, { send: true });
    assert.equal(r.code, A.EXIT.NOT_FINAL, JSON.stringify(receipt));
    assert.equal(st.sends.length, 0);
  }
});

test("refuses: a reverted Starknet transaction burned nothing", async () => {
  const { io } = chain({ receipt: { execution_status: "REVERTED", finality_status: "ACCEPTED_ON_L2", block_number: 1, events: [] } });
  assert.equal((await run(io)).code, A.EXIT.MISMATCH);
});

test("refuses: numbers that don't match the on-chain burn (amount, box, S- token, router), with what was seen", async () => {
  const cases = [
    burnEvents({ amount: ORDER.amount - 1n }).events,
    burnEvents({ box: "0x3333333333333333333333333333333333333333" }).events,
    burnEvents({ sToken: "0x0def" }).events,
    burnEvents({ router: "0x4444444444444444444444444444444444444444" }).events,
    [],
  ];
  for (const events of cases) {
    const { st, io } = chain({ receipt: { execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L1", block_number: 9, events } });
    const r = await run(io, { send: true });
    assert.equal(r.code, A.EXIT.MISMATCH);
    assert.match(r.reason, /has no burn of/);
    assert.equal(st.sends.length, 0);
  }
  // an order copy whose own fields differ (minOut) has another box: the burn is not its
  const { io } = chain();
  assert.equal((await run(io, { order: { ...ORDER, minOut: ORDER.minOut - 1n } })).code, A.EXIT.MISMATCH);
  // an order id that is not the copy's hash
  assert.equal((await run(io, { orderHash: `0x${"ab".repeat(32)}` })).code, A.EXIT.MISMATCH);
  // a token that is no route of this config, and a lane the code doesn't know
  assert.equal((await run(io, { order: { ...ORDER, token: "0x5555555555555555555555555555555555555555" } })).code, A.EXIT.MISMATCH);
  assert.equal((await run(io, { order: { ...ORDER, lane: 1 } })).code, A.EXIT.MISMATCH);
});

test("refuses: already delivered", async () => {
  const { st, io } = chain({ delivered: true });
  const r = await run(io, { send: true });
  assert.equal(r.code, A.EXIT.NOTHING);
  assert.match(r.reason, /already delivered/);
  assert.equal(st.sends.length, 0);
});

test("refuses: already announced (live, not voided)", async () => {
  const c = chain();
  c.st.at.set(c.key(STOCK.router, BOX, ORDER.amount), ORDER.deadline + 10n);
  const r = await run(c.io, { send: true });
  assert.equal(r.code, A.EXIT.NOTHING);
  assert.equal(r.fields.isExpected, true);
  assert.equal(c.st.sends.length, 0);
});

test("refuses without --after-void: a voided announcement, or a burn at or before expectFloor; with it: announces", async () => {
  const c = chain({ floor: ORDER.deadline + 100n });
  c.st.at.set(c.key(STOCK.router, BOX, ORDER.amount), ORDER.deadline + 50n); // voided: at <= floor
  const r = await run(c.io, { send: true });
  assert.equal(r.code, A.EXIT.NEEDS_AFTER_VOID);
  assert.match(r.reason, /voided/);
  assert.equal(c.st.sends.length, 0);
  const ok = await run(c.io, { send: true, afterVoid: true });
  assert.equal(ok.code, A.EXIT.OK, ok.reason);
  assert.equal(c.st.sends.length, 1);
  // never announced, but burned before the floor
  const d = chain({ floor: ORDER.deadline, burnTime: ORDER.deadline - 5n });
  assert.equal((await run(d.io)).code, A.EXIT.NEEDS_AFTER_VOID);
  assert.match((await run(d.io)).reason, /older than the void floor/);
});

test("refuses (the keeper's rule): a live sale, a release that fits the public capacity, a pending rescue", async () => {
  const live = chain({ now: Number(ORDER.deadline - 600n) * 1000 });
  const r1 = await run(live.io, { send: true });
  assert.equal(r1.code, A.EXIT.NOT_NOW);
  assert.match(r1.reason, /can still sell/);
  const fits = chain({ capacity: ORDER.amount });
  const r2 = await run(fits.io, { send: true });
  assert.equal(r2.code, A.EXIT.NOT_NOW);
  assert.match(r2.reason, /fits the public capacity/);
  const resc = chain({ rescue: true });
  assert.equal((await run(resc.io, { send: true })).code, A.EXIT.NOT_NOW);
  for (const x of [live, fits, resc]) assert.equal(x.st.sends.length, 0);
  // the same decision as the keeper's announcePlan with lateOnly
  assert.equal(R.announcePlan({ mark: 0n, nowS: ORDER.deadline + 3600n, until: ORDER.deadline, amount: ORDER.amount, publicCapacity: ORDER.amount, lateOnly: true }).canAnnounce, false);
});

test("refuses to send: no keeper key in this process, the key is no longer a keeper, a reverted or refused send", async () => {
  const none = chain({ keeperAddr: null });
  assert.equal((await run(none.io)).code, A.EXIT.OK, "a dry run needs no key");
  assert.equal((await run(none.io, { send: true })).code, A.EXIT.SEND);
  const off = chain({ keeper: false });
  assert.equal((await run(off.io, { send: true })).code, A.EXIT.SEND);
  assert.equal(off.st.sends.length, 0);
  const rev = chain({ expectOk: false });
  assert.equal((await run(rev.io, { send: true })).code, A.EXIT.SEND);
  const refused = chain();
  refused.io.expect = async () => { throw new Error("Nothing is sent: the keeper's kill switch is on (drill)."); };
  const r = await run(refused.io, { send: true });
  assert.equal(r.code, A.EXIT.SEND);
  assert.match(r.reason, /kill switch/);
});

test("an unreadable chain decides nothing; a hash the guard disagrees with is refused", async () => {
  const c = chain({ receiptErr: true });
  assert.equal((await run(c.io, { send: true })).code, A.EXIT.UNREAD);
  const d = chain();
  d.io.rh.expectFloor = async () => { throw new Error("429"); };
  assert.equal((await run(d.io, { send: true })).code, A.EXIT.UNREAD);
  const e = chain();
  e.io.rh.isExpected = async () => true; // the guard says announced, the keeper's key finds nothing
  const r = await run(e.io, { send: true });
  assert.equal(r.code, A.EXIT.MISMATCH);
  assert.match(r.reason, /not the guard's/);
  assert.equal(e.st.sends.length, 0);
});

test("order copies and arguments", () => {
  assert.deepEqual(A.orderFromJson(B, B.sellToWire(ORDER)), ORDER);
  assert.deepEqual(A.orderFromJson(B, JSON.parse(JSON.stringify({ hash: "0x", sell: B.sellToWire(ORDER) }))), ORDER);
  assert.throws(() => A.orderFromJson(B, { buy: {} }), /not a sell order/);
  assert.ok(A.parseArgs([]).error);
  assert.ok(A.parseArgs(["--order-file", "x.json"]).error, "a file needs --tx");
  assert.equal(A.parseArgs(["--order", `0x${"1".repeat(64)}`]).order, `0x${"1".repeat(64)}`);
  const a = A.parseArgs(["--tx", "0x5e11", "--order-file", "o.json", "--after-void", "--send"]);
  assert.deepEqual([a.tx, a.orderFile, a.afterVoid, a.send], ["0x5e11", "o.json", true, true]);
  assert.ok(A.parseArgs(["--tx", "nope", "--order-file", "o.json"]).error);
});

// ───────────────────────────── routeb-go.mjs checkRelay: the relay's owner (rehearsal open issue 2) ─────────────────────────────

const { checkRelay } = await import("../../contracts/script/stockroute/routeb-go.mjs");
const AD = (n) => getAddress(`0x${String(n).repeat(40)}`);
const ROUTE = AD(1), RELAY = AD("e"), OP = AD("f"), OWNER = AD("b"), GUARD = AD("c"), PAUSER = AD(8), RELAY_OWNER = AD(7);
const relayReads = (o = {}) => ({ code: async () => true, relayRoute: async () => ROUTE, isKeeper: async () => true, isOperator: async () => true,
  operatorLog: async () => [{ op: OP, on: true }], owner: async () => OWNER, guardian: async () => GUARD, pauser: async () => PAUSER,
  relayOwner: async () => RELAY_OWNER, relayPendingOwner: async () => `0x${"0".repeat(40)}`, keepers: async () => [RELAY], ...o });

test("routeb-go checkRelay: green with its own cold relay owner", async () => {
  assert.deepEqual(await checkRelay(ROUTE, RELAY, OP, relayReads()), { keeperRelay: RELAY, keeperRelayOperator: OP });
});

test("routeb-go checkRelay: fails when the relay's owner is the keeper (operator), the route owner, guardian, pauser or a route keeper; or a hand-over is staged", async () => {
  for (const [who, o] of [
    ["the keeper", { relayOwner: async () => OP }],
    ["the route owner", { relayOwner: async () => OWNER }],
    ["the guardian", { relayOwner: async () => GUARD }],
    ["the pauser", { relayOwner: async () => PAUSER }],
    ["a keeper of the route", { keepers: async () => [RELAY, RELAY_OWNER] }],
  ]) await assert.rejects(checkRelay(ROUTE, RELAY, OP, relayReads(o)), /relay's owner/, who);
  await assert.rejects(checkRelay(ROUTE, RELAY, OP, relayReads({ relayPendingOwner: async () => OP })), /pending owner/);
  await assert.rejects(checkRelay(ROUTE, RELAY, OP, relayReads({ relayOwner: async () => `0x${"0".repeat(40)}` })), /relay's owner/);
});
