// Route A keeper (lib/server/starknet/stockRoute.ts stockRouteStep) on a mocked Arc: progress follows the boxes' state
// and events, whoever sent them; a send that times out is settled from its receipt later and resent only once dropped;
// forward pays the Hyperlane fee as msg.value; sell is never sent into its TooLate window; the sell quote refuses sales
// under the hub's minRedeem. (The 2026-12-09 stall bugs: STARKNET_STOCK_ROUTE_DEPLOY.md section 8.)
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
const K = await import("../lib/server/starknet/stockRoute.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN = "0x902E4bfa0359158b0bBF5CFF955AeBa8CE3F947d";
const WARP = "0x0000000000000000000000000000000000002222";
const F = "0x00000000000000000000000000000000000000Fa";
const P = "0x00000000000000000000000000000000000000B1"; // buy: pay box; sell: sell box
const D = "0x00000000000000000000000000000000000000B2"; // buy: deliver box
const STRANGER_TX = `0x${"5".repeat(64)}`;
const T0 = 1_800_000_000_000; // ms
const lc = (a) => a.toLowerCase();

const wire = (o) => ({ ...o, relayValue: o.relayValue.toString(), deadline: o.deadline.toString() });
const baseOrder = (buy, deadlineS) => ({
  snUser: `0x${"123".padStart(64, "0")}`, buy, stock: TOKEN, warp: WARP, relayTo: buy ? "0x0729E2a4716d9f7dD17858d5d504426D228697f7" : "0x0000000000000000000000000000000000000000",
  relayHash: `0x${"0".repeat(64)}`, relayValue: buy ? 10n * 10n ** 18n : 0n, deadline: BigInt(deadlineS), cctpFeeBps: 3, salt: `0x${"2a".padStart(64, "0")}`,
});
const sellOrder = (extra = {}) => ({
  id: "0xs", side: "sell", snUser: `0x${"123".padStart(64, "0")}`, token: TOKEN, copy: "0x1", created: T0, amount: "1000000000000000000", expect: "1",
  box: P, order: wire(baseOrder(false, T0 / 1000 + 3600)), stage: "sending", txs: {}, fromBlock: "1000", ...extra,
});
const buyOrder = (extra = {}) => ({
  id: "0xb", side: "buy", snUser: `0x${"123".padStart(64, "0")}`, token: TOKEN, copy: "0x1", created: T0, amount: "10000000", expect: "1",
  box: P, deliver: D, order: wire(baseOrder(true, T0 / 1000 + 300)), deliverOrder: wire(baseOrder(true, T0 / 1000 + 3600)), relayData: "0xabcd",
  requestId: "0xreq", stage: "paying", txs: {}, fromBlock: "1000", ...extra,
});

/** A tiny Arc: balances, box state, logs, receipts. `onSend` decides what each send does (default: mines, succeeds). */
function chain(opts = {}) {
  const w = {
    t: T0, head: 2000n, code: new Set(), bal: new Map(), ran: new Set(), fronter: new Map(), logs: [], receipts: new Map(),
    sends: [], laned: [], mints: [], sales: [], delivers: [], hypFee: 1_000n, redeemFee: 500n, logsFail: false, logReads: [],
    mintAnswer: () => ({ status: "sent", hash: "0xmint" }), saleAnswer: () => ({ status: "sold" }), deliverAnswer: () => ({ status: "pending" }),
    onSend: null, ...opts,
  };
  const key = (t, a) => `${lc(t)}:${lc(a)}`;
  w.setBal = (t, a, v) => w.bal.set(key(t, a), v);
  w.log = (box, name, tx, block = 1500n) => w.logs.push({ box, name, tx, block });
  let n = 0;
  const io = {
    now: () => w.t,
    head: async () => w.head,
    code: async (a) => w.code.has(lc(a)),
    balance: async (t, a) => w.bal.get(key(t, a)) ?? 0n,
    ran: async (b) => w.ran.has(lc(b)),
    fronter: async (b) => w.fronter.get(lc(b)) ?? "0x0000000000000000000000000000000000000000",
    logs: async (boxes, from, to) => {
      w.logReads.push([from, to]);
      if (w.logsFail) throw new Error("rate limited");
      return w.logs.filter((l) => boxes.some((b) => lc(b) === lc(l.box)) && l.block >= from && l.block <= to);
    },
    send: async (fn, to, args, value) => {
      const hash = `0x${(++n).toString(16).padStart(64, "0")}`;
      w.sends.push({ fn, to, args, value, hash });
      const r = w.onSend ? w.onSend({ fn, to, args, value, hash }, w) : "success";
      if (r === "throw") throw new Error("execution reverted: Done()");
      w.receipts.set(hash, r); // "success" | "reverted" | null (not mined yet)
      if (r === "success") apply(w, fn, to, hash);
      return hash;
    },
    receipt: async (h) => w.receipts.get(h) ?? null,
    hypFee: async () => w.hypFee,
    redeemFee: async () => w.redeemFee,
    deliver: async (id, tag) => { w.delivers.push(id); return w.deliverAnswer(); },
    sale: async (tx) => { w.sales.push(tx); return w.saleAnswer(tx); },
    mint: async (tx) => { w.mints.push(tx); return w.mintAnswer(tx); },
    fastLane: (tx) => w.laned.push(tx),
  };
  return { w, io };
}
/** What a mined success does to the box (the contract's effect + its event, in the next block). */
function apply(w, fn, to, hash) {
  if (fn === "open") { w.code.add(lc(P)); w.code.add(lc(D)); return; }
  const box = to;
  if (fn === "run") { w.ran.add(lc(box)); w.setBal(USDC, box, 0n); w.log(box, "Ran", hash, w.head + 1n); }
  if (fn === "forward") { w.setBal(TOKEN, box, 0n); w.log(box, "Forwarded", hash, w.head + 1n); }
  if (fn === "sell") { w.fronter.set(lc(box), "0x00000000000000000000000000000000000000Ee"); w.setBal(TOKEN, box, 0n); w.log(box, "Sold", hash, w.head + 1n); }
  if (fn === "home") { w.setBal(USDC, box, 0n); w.log(box, "Home", hash, w.head + 1n); }
}
const step = (io, o) => K.stockRouteStep(io, F, o);
const sentFns = (w) => w.sends.map((s) => s.fn);

// ------------------------------------------------------------------------------------------ sell

test("sell: a stranger's `sell` counts as done; the Robinhood sale runs off the stranger's transaction", async () => {
  const { w, io } = chain();
  w.code.add(lc(P));
  w.fronter.set(lc(P), "0x000000000000000000000000000000000000dEaD");
  w.log(P, "Sold", STRANGER_TX);
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), [], "no second sell");
  assert.deepEqual(w.sales, [STRANGER_TX]);
  assert.equal(o.txs.sell, STRANGER_TX);
  assert.equal(o.stage, "paying-out");
});

test("sell: sold on chain (fronter set) but the event not visible yet: waits, sends nothing", async () => {
  const { w, io } = chain();
  w.code.add(lc(P));
  w.fronter.set(lc(P), "0x000000000000000000000000000000000000dEaD");
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), []);
  assert.equal(o.stage, "selling");
  assert.match(o.note, /finding the sale/);
});

test("sell: the keeper's own sell times out -> its hash is kept; the next tick settles it, no second send", async () => {
  const { w, io } = chain({ onSend: ({ fn }) => (fn === "sell" ? null : "success") });
  w.code.add(lc(P));
  w.setBal(TOKEN, P, 10n ** 18n);
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), ["sell"]);
  const h = w.sends[0].hash;
  assert.equal(o.pending.sell.hash, h, "saved before the wait");
  assert.equal(w.sends[0].value, (500n * 11n) / 10n, "CCIP fee fronted with 10% room");
  // tick 2: still unmined, inside the stale window: nothing resent
  w.t += 30_000;
  await step(io, o);
  assert.deepEqual(sentFns(w), ["sell"]);
  // it mines: success; the next tick records the sale and runs it on Robinhood
  w.receipts.set(h, "success");
  apply(w, "sell", P, h);
  w.t += 5_000;
  await step(io, o);
  assert.deepEqual(sentFns(w), ["sell"], "never sent twice");
  assert.equal(o.txs.sell, h);
  assert.deepEqual(w.sales, [h]);
  assert.equal(o.pending.sell, undefined);
  assert.equal(o.stage, "paying-out");
});

test("sell: a send that mined nowhere after the stale window is sent again (the box refuses a second sale anyway)", async () => {
  const { w, io } = chain({ onSend: () => null });
  w.code.add(lc(P));
  w.setBal(TOKEN, P, 10n ** 18n);
  const o = await step(io, sellOrder());
  w.t += K.PENDING_STALE_MS + 1;
  w.onSend = () => "success";
  await step(io, o);
  assert.deepEqual(sentFns(w), ["sell", "sell"]);
  assert.equal(o.stage, "paying-out");
});

test("sell: never sent inside the TooLate window; after the deadline the copy goes back with the fee as value", async () => {
  const { w, io } = chain();
  w.code.add(lc(P));
  w.setBal(TOKEN, P, 10n ** 18n);
  const dl = T0 / 1000 + 3600;
  w.t = (dl - Number(K.SELL_MARGIN_S) + 1) * 1000;
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), [], "too close to the deadline to sell");
  w.t = (dl + 1) * 1000;
  await step(io, o);
  assert.deepEqual(sentFns(w), ["forward"]);
  assert.equal(w.sends[0].value, (1_000n * 11n) / 10n + 1n, "Hyperlane fee + 10% (the box refunds the rest)");
  assert.equal(o.stage, "returned");
  assert.deepEqual(w.laned, [w.sends[0].hash], "fast lane");
});

test("sell: our sell reverts (TooLate) -> note, then the return path after the deadline", async () => {
  const { w, io } = chain({ onSend: ({ fn }) => (fn === "sell" ? "reverted" : "success") });
  w.code.add(lc(P));
  w.setBal(TOKEN, P, 10n ** 18n);
  const o = await step(io, sellOrder());
  assert.match(o.note, /reverted/);
  assert.equal(o.txs.sell, undefined);
  w.t = (T0 / 1000 + 3601) * 1000;
  await step(io, o);
  assert.deepEqual(sentFns(w), ["sell", "forward"]);
  assert.equal(o.stage, "returned");
});

test("sell: a stranger's `home` counts; the Starknet mint runs off it and retries until Circle has attested", async () => {
  const { w, io } = chain();
  w.code.add(lc(P));
  w.fronter.set(lc(P), "0x000000000000000000000000000000000000dEaD");
  w.log(P, "Sold", STRANGER_TX);
  w.log(P, "Home", `0x${"6".repeat(64)}`);
  w.mintAnswer = () => ({ status: "pending" });
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), [], "no home of our own");
  assert.equal(o.stage, "paying-out", "not done before the mint");
  assert.deepEqual(w.sales, [], "proceeds already went home: no sale call");
  w.mintAnswer = () => ({ status: "sent", hash: "0xsnmint" });
  await step(io, o);
  assert.equal(o.mints[`0x${"6".repeat(64)}`], "0xsnmint");
  assert.equal(o.txs.homeMint, "0xsnmint");
  assert.equal(o.stage, "done");
  // a mint someone else made also settles it
  const { w: w2, io: io2 } = chain({ mintAnswer: () => ({ status: "minted" }) });
  w2.code.add(lc(P)); w2.fronter.set(lc(P), "0x000000000000000000000000000000000000dEaD");
  w2.log(P, "Sold", STRANGER_TX); w2.log(P, "Home", `0x${"7".repeat(64)}`);
  assert.equal((await step(io2, sellOrder())).stage, "done");
});

test("sell: our own home times out -> the mint still runs once the receipt is in", async () => {
  const { w, io } = chain({ onSend: ({ fn }) => (fn === "home" ? null : "success") });
  w.code.add(lc(P));
  w.fronter.set(lc(P), "0x000000000000000000000000000000000000dEaD");
  w.log(P, "Sold", STRANGER_TX);
  w.setBal(USDC, P, 5_000_000n);
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), ["home"]);
  assert.equal(o.stage, "paying-out");
  const h = w.sends[0].hash;
  w.receipts.set(h, "success"); apply(w, "home", P, h);
  await step(io, o);
  assert.deepEqual(w.mints, [h]);
  assert.equal(o.stage, "done");
  assert.deepEqual(sentFns(w), ["home"]);
});

test("sell: an unopened box is opened first, and nothing is sent to it before that receipt (a no-code call does nothing)", async () => {
  const { w, io } = chain({ onSend: ({ fn }) => (fn === "open" ? null : "success") });
  w.setBal(TOKEN, P, 10n ** 18n);
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), ["open"]);
  assert.equal(w.sends[0].to, F);
  await step(io, o);
  assert.deepEqual(sentFns(w), ["open"], "open still pending: no sell");
  w.receipts.set(w.sends[0].hash, "success"); apply(w, "open", F, w.sends[0].hash);
  await step(io, o);
  assert.deepEqual(sentFns(w), ["open", "sell"]);
});

// ------------------------------------------------------------------------------------------ buy

test("buy: a stranger's forward means done, and it goes to the fast lane", async () => {
  const { w, io } = chain();
  w.code.add(lc(P)); w.code.add(lc(D)); w.ran.add(lc(P));
  w.log(P, "Ran", `0x${"a".repeat(64)}`);
  w.log(D, "Forwarded", STRANGER_TX);
  const o = await step(io, buyOrder({ stage: "buying" }));
  assert.deepEqual(sentFns(w), []);
  assert.deepEqual(w.laned, [STRANGER_TX]);
  assert.equal(o.txs.forward, STRANGER_TX);
  assert.equal(o.stage, "done");
  assert.deepEqual(w.delivers, [], "no courier call after delivery");
  // laned once only
  await step(io, o);
  assert.deepEqual(w.laned, [STRANGER_TX]);
});

test("buy: run, then forward (fee as value); our forward timing out is settled later, never sent twice", async () => {
  const { w, io } = chain({ onSend: ({ fn }) => (fn === "forward" ? null : "success") });
  w.code.add(lc(P)); w.code.add(lc(D));
  w.setBal(USDC, P, 10_000_000n);
  const o = await step(io, buyOrder());
  assert.deepEqual(sentFns(w), ["run"]);
  assert.deepEqual(w.sends[0].args[1], "0xabcd", "the quoted Relay calldata");
  assert.equal(o.stage, "buying");
  assert.deepEqual(w.delivers, ["0xreq"], "courier asked in the same tick");
  // the courier delivers the Uni stock to the deliver box
  w.setBal(TOKEN, D, 5n * 10n ** 17n);
  await step(io, o);
  assert.deepEqual(sentFns(w), ["run", "forward"]);
  const fwd = w.sends[1];
  assert.equal(fwd.to, D);
  assert.equal(fwd.value, (1_000n * 11n) / 10n + 1n);
  assert.equal(o.stage, "delivering");
  await step(io, o);
  assert.deepEqual(sentFns(w), ["run", "forward"], "pending: not resent");
  w.receipts.set(fwd.hash, "success"); apply(w, "forward", D, fwd.hash);
  await step(io, o);
  assert.equal(o.stage, "done");
  assert.deepEqual(w.laned, [fwd.hash]);
});

test("buy: run is not sent within its TooLate window; the USDC goes home after the deadline, minted on Starknet", async () => {
  const { w, io } = chain({ mintAnswer: () => ({ status: "pending" }) });
  w.code.add(lc(P)); w.code.add(lc(D));
  w.setBal(USDC, P, 10_000_000n);
  w.t = (T0 / 1000 + 300 - Number(K.RUN_MARGIN_S) + 1) * 1000;
  const o = await step(io, buyOrder());
  assert.deepEqual(sentFns(w), []);
  w.t = (T0 / 1000 + 301) * 1000;
  await step(io, o);
  assert.deepEqual(sentFns(w), ["home"]);
  assert.equal(w.sends[0].to, P);
  assert.equal(o.stage, "refunding", "not refunded before the mint");
  w.mintAnswer = () => ({ status: "sent", hash: "0xm" });
  await step(io, o);
  assert.equal(o.stage, "refunded");
  assert.equal(o.txs.homePayMint, "0xm");
});

test("buy: a stranger's home of the pay box counts as the refund", async () => {
  const { w, io } = chain();
  w.code.add(lc(P));
  w.t = (T0 / 1000 + 400) * 1000;
  w.log(P, "Home", STRANGER_TX);
  const o = await step(io, buyOrder());
  assert.deepEqual(sentFns(w), []);
  assert.deepEqual(w.mints, [STRANGER_TX]);
  assert.equal(o.txs.homePay, STRANGER_TX);
  assert.equal(o.stage, "refunded");
});

test("buy: a third party's run counts (box state), the courier is asked, nothing is resent", async () => {
  const { w, io } = chain();
  w.code.add(lc(P)); w.ran.add(lc(P));
  const o = await step(io, buyOrder());
  assert.deepEqual(sentFns(w), []);
  assert.deepEqual(w.delivers, ["0xreq"]);
  assert.equal(o.stage, "buying");
});

test("no relayer configured: the mint is not waited on (as before), nothing is recorded for later", async () => {
  const { w, io } = chain({ mintAnswer: () => ({ status: "off" }) });
  w.code.add(lc(P));
  w.t = (T0 / 1000 + 400) * 1000;
  w.log(P, "Home", STRANGER_TX);
  const o = await step(io, buyOrder());
  assert.equal(o.stage, "refunded");
  assert.equal(o.mints, undefined);
});

// ------------------------------------------------------------------------------------------ scanning

test("event scan: from the quote's block, incremental, bounded per tick; a failed read still runs balance-based steps", async () => {
  const { w, io } = chain();
  w.head = 1000n + 5_000n * 25n;
  w.code.add(lc(P));
  w.setBal(TOKEN, P, 10n ** 18n);
  w.logsFail = true;
  const o = await step(io, sellOrder());
  assert.deepEqual(sentFns(w), ["sell"], "the sale still went out on balances and state");
  assert.match(o.note ?? "", /./);
  w.logsFail = false;
  w.logReads.length = 0;
  const o2 = sellOrder();
  await step(io, o2);
  assert.equal(w.logReads[0][0], 990n, "starts just before the quote's block");
  assert.equal(w.logReads.length, 20, "at most 20 reads a tick");
  const cursor = BigInt(o2.scanned);
  w.logReads.length = 0;
  await step(io, o2);
  assert.equal(w.logReads[0][0], cursor + 1n, "continues where it stopped");
});

test("event scan: an order from before the fix (no fromBlock) starts early enough for its age", async () => {
  const { w, io } = chain();
  w.head = 10_000_000n;
  w.t = T0 + 3_600_000; // an hour after the quote
  const o = sellOrder({ fromBlock: undefined });
  await step(io, o);
  const from = w.logReads[0][0];
  assert.ok(w.head - from >= 3600n * 2n + 600n, "covers an hour at 0.5 s blocks with room");
});

test("box event ABI matches StarknetStockBox.sol", () => {
  const sol = src("../contracts/src/mirror/StarknetStockBox.sol");
  for (const ev of K.BOX_EVENTS) {
    const sig = `event ${ev.name}(${ev.inputs.map((i) => `${i.type}${i.indexed ? " indexed" : ""} ${i.name}`).join(", ")});`;
    assert.ok(sol.includes(sig), sig);
  }
});

// ------------------------------------------------------------------------------------------ the sell quote's minimum

test("sell size: refused below the hub's minRedeem, with the number; unread minimum refuses too", () => {
  const p = { symbol: "S-TSLA", decimals: 18 };
  assert.equal(K.sellSizeProblem({ ...p, amount: 10n ** 15n, minRedeem: 10n ** 15n }), null);
  assert.equal(K.sellSizeProblem({ ...p, amount: 2n * 10n ** 18n, minRedeem: 10n ** 15n }), null);
  assert.equal(K.sellSizeProblem({ ...p, amount: 10n ** 15n - 1n, minRedeem: 10n ** 15n }), "The smallest sale of S-TSLA is 0.001 (the Uni stock hub's minimum): sell at least that much.");
  assert.equal(K.sellSizeProblem({ ...p, amount: 0n, minRedeem: 10n ** 15n }), "Nothing to sell.");
  assert.match(K.sellSizeProblem({ ...p, amount: 10n ** 18n, minRedeem: null }), /Couldn't read/);
  assert.equal(K.sellSizeProblem({ ...p, amount: 1n, minRedeem: 0n }), null);
});

test("the sell quote checks minRedeem before it saves an order or returns calls", () => {
  const s = src("lib/server/starknet/stockRoute.ts");
  const q = s.slice(s.indexOf("export async function stockRouteSellQuote"), s.indexOf("// ---------------------------------------------------------------- the keeper"));
  const read = q.indexOf('functionName: "minRedeem"'), check = q.indexOf("sellSizeProblem("), save = q.indexOf("saveOrder(");
  assert.ok(read > 0 && check > read && save > check, "read, then refuse, then save");
  assert.match(q, /if \(small\) throw new FastError\(small/);
});
