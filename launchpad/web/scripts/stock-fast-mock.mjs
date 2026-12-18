// STARKPad stocks fast lane: IN-MEMORY CHAINS for the tests and the dry-run simulator. No network, no key, no store
// outside this process. The mock enforces the contracts' own rules (the escrow's checks as read from
// contracts/starknet/stock_escrow/src/escrow.cairo, the desk's one-purchase-per-order flag, the guard's release room),
// so a solver that tries something the chain would refuse gets a revert here too.
//   const W = await makeWorld();           one world = two chains + one shared store + one clock
//   const io = W.io("a");                  a solver process (its own identity; shares the world)
// Failure injection: W.fail.push({ action, mode }) with mode "before" (the send throws, nothing happened), "after"
// (it happened, the answer was lost), "nonce" (a nonce error, nothing happened), "revert" (mined and reverted);
// io.die() makes one process stop mid-flight (every later call of it throws; its leases stay until they expire).
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });

export const M = {
  fast: await import("../lib/starknet/stockFast.ts"),
  abi: await import("../lib/starknet/stockFastAbi.ts"),
  store: await import("../lib/server/starknet/stockFastStore.ts"),
  solver: await import("../lib/server/starknet/stockFastSolver.ts"),
  quote: await import("../lib/server/starknet/stockFastQuote.ts"),
  float: await import("../lib/server/starknet/stockFastFloat.ts"),
  worker: await import("../lib/server/starknet/stockFastWorker.ts"),
  watch: await import("../lib/server/starknet/stockFastWatch.ts"),
  relay: await import("../lib/multichain/starknetRelay.ts"),
  b: await import("../lib/starknet/stockRouteB.ts"),
};
const { FAST } = M.fast;
const A = M.abi;

export const ADDR = {
  escrow: "0x" + "e5c0".padStart(8, "0") + "1".repeat(20), solverSn: "0x50150150150150150150150150150150", user: "0x1111aaaa2222bbbb3333cccc", user2: "0x2222aaaa2222bbbb3333cccc", stranger: "0x666600006666",
  usdc: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", sToken: "0x7e57000000000000000000000000000000000000000000000000000000005a", mailbox: "0xaa11",
  desk: "0x00000000000000000000000000000000000de5c0", relay: "0x000000000000000000000000000000000000be1a", solverRh: "0x0000000000000000000000000000000000501e50", sellImpl: "0x0000000000000000000000000000000000005e11",
  stock: "0x00000000000000000000000000000000005710c0", router: "0x0000000000000000000000000000000000c0117a", route: "0x00000000000000000000000000000000000b0b0b", ism: "0x0000000000000000000000000000000000001533",
};
export const FAST_CFG = { desk: ADDR.desk, relay: ADDR.relay, solverSn: ADDR.solverSn, solverRh: ADDR.solverRh, sellLane: 2, sellImpl: ADDR.sellImpl, tickers: { SPY: { escrow: ADDR.escrow } } };
export const B_CFG = { route: ADDR.route, ism: ADDR.ism, zeroFeeHook: "0x2e40fee", venues: { kyber: 1 }, snIsmValidators: [], stocks: { SPY: { name: "SPDR S&P 500", symbol: "S-SPY", token: ADDR.stock, router: ADDR.router, sToken: ADDR.sToken, decimals: 18 } } };
export const ENV = { fast: FAST_CFG, b: B_CFG, usdc: ADDR.usdc, snMailbox: ADDR.mailbox, by: "test" };
/** Wednesday 2026-12-09 16:00:00 UTC = 11:00 in New York: the regular session, far from the close. */
export const T0 = Date.UTC(2026, 11, 9, 16, 0, 0);
const USD = 1_000_000n, E18 = 10n ** 18n;
const k = (a) => "0x" + BigInt(a).toString(16);
const pad32 = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const u = (d, i) => BigInt(d[i]) + (BigInt(d[i + 1]) << 128n);
class Revert extends Error { constructor(m) { super(m); this.revert = true; } }

let ipSeq = 0;
export async function makeWorld(o = {}) {
  M.quote.resetQuoteLimits();
  const W = {
    t: o.t ?? T0, store: M.store.memoryFastStore(), leases: new Map(), logs: [], alarms: [],
    priceE6: o.priceE6 ?? 600n * USD, // dollars (6 dp) per whole share
    fail: [], counts: { buyAndLock: 0, fill_buy: 0, fill_sell: 0, decline: 0, refund: 0, settle: 0, process: 0, burn: 0, reverted: 0, sendsTried: 0 },
    sn: { bal: new Map(), orders: new Map(), events: [], txs: new Map(), delivered: new Set(), used: new Set(), burns: [], block: 1000, paused: false, feeBps: 50, acceptMs: 2_000, seenBy: 2, headLagS: 0, fees: 0n },
    rh: { usdg: 1_500n * USD, eth: 3n * 10n ** 16n, done: new Set(), bought: new Map(), msgs: new Map(), nonce: 7, index: 100, boxes: new Map(), room: { available: 50n * E18, availableSale: 50n * E18, paused: false }, txs: new Map(), hypFee: 1_000n, stockAtSolver: 0n },
    validators: { rh: true, sn: true }, lanes: { rhsn: true, snrh: true }, stageOk: true, refOk: true, refSpreadBps: 0, refAgeMs: 0, kyberOk: true, kyberAgeMs: 0, sellSpreadBps: 0,
    flags: { buysOff: false, sellsOff: false, tickersOff: [] },
    txSeq: 0,
  };
  const balKey = (token, who) => `${k(token)}:${k(who)}`;
  W.bal = (token, who) => W.sn.bal.get(balKey(token, who)) ?? 0n;
  W.credit = (token, who, v) => W.sn.bal.set(balKey(token, who), W.bal(token, who) + v);
  const debit = (token, who, v, why) => { if (W.bal(token, who) < v) throw new Revert(why); W.sn.bal.set(balKey(token, who), W.bal(token, who) - v); };
  W.credit(ADDR.usdc, ADDR.solverSn, o.solverUsdc ?? 1_500n * USD);
  W.credit(ADDR.usdc, ADDR.user, 10_000n * USD); W.credit(ADDR.usdc, ADDR.user2, 10_000n * USD);
  W.credit(ADDR.sToken, ADDR.user, 20n * E18); W.credit(ADDR.sToken, ADDR.user2, 20n * E18);
  W.strk = 600n * E18;
  W.nowS = () => Math.floor(W.t / 1000);
  const t00 = W.t;
  W.advance = (ms) => { W.t += ms; W.sn.block = 1000 + Math.floor((W.t - t00) / 2_000); };
  const tx = (chain) => { const h = "0x" + (++W.txSeq + 0xabc000).toString(16); return h; };
  const snTx = (status, extra = {}) => { const h = tx(); W.sn.txs.set(h, { status, at: W.t, block: W.sn.block, ...extra }); return h; };

  // ── the escrow ──
  W.kyberBuyOut = (usdg6) => (usdg6 * E18) / W.priceE6;
  W.kyberSellOut = (tokens) => (tokens * W.priceE6) / E18;
  /** The user's own transaction: approve + open_*. Returns { id, tx }. Throws the escrow's refusal. */
  W.userOpen = (order, by = order.user) => {
    const id = A.orderId(ADDR.escrow, order);
    if (W.sn.paused) throw new Revert("SE: new orders are paused");
    if (k(by) !== k(order.user)) throw new Revert("SE: caller is not the user");
    if (k(order.solver) === k(order.user) || BigInt(order.solver) === 0n) throw new Revert("SE: bad solver");
    if (k(order.token) !== k(ADDR.sToken)) throw new Revert("SE: token not available");
    const ttl = Number(order.deadline) - W.nowS();
    if (ttl < 20 || ttl > 180) throw new Revert("SE: bad time to live");
    if (W.sn.feeBps > order.maxFeeBps) throw new Revert("SE: fee above the signed max");
    if (W.sn.orders.has(k(id))) throw new Revert("SE: order exists");
    const buy = order.side === A.SIDE_BUY;
    if (buy ? order.amountIn < USD || order.minOut <= 0n : order.amountIn <= 0n || order.minOut < USD) throw new Revert("SE: order size");
    debit(buy ? ADDR.usdc : ADDR.sToken, by, order.amountIn, "SE: transfer_from failed");
    W.sn.orders.set(k(id), { ...order, feeBps: W.sn.feeBps, state: A.ORDER_OPEN });
    const h = snTx("success");
    W.sn.events.push({ tx: h, block: W.sn.block, at: W.t, e: { from_address: ADDR.escrow, keys: [A.EVENT.OrderOpened, k(id), k(order.user), k(order.solver)], data: [k(order.token), k(order.side), k(order.amountIn), k(order.minOut), k(W.sn.feeBps), k(order.deadline), k(order.nonce), k(order.quoteId)] } });
    return { id: k(id), tx: h };
  };
  const payBack = (o) => W.credit(o.side === A.SIDE_BUY ? ADDR.usdc : ADDR.sToken, o.user, o.amountIn);
  W.refund = (id, state = A.ORDER_REFUNDED) => {
    const o = W.sn.orders.get(k(id));
    if (!o || o.state !== A.ORDER_OPEN) throw new Revert("SE: order not open");
    if (state === A.ORDER_REFUNDED && W.nowS() <= Number(o.deadline)) throw new Revert("SE: not expired");
    o.state = state; payBack(o);
  };
  function snApply(who, calls) {
    const events = [];
    for (const c of calls) {
      const d = c.calldata, fn = c.entry_point;
      if (fn === "approve") continue;
      if (fn === "fill_buy") {
        const o = W.sn.orders.get(k(d[0]));
        if (!o || o.state !== A.ORDER_OPEN) throw new Revert("SE: order not open");
        if (o.side !== A.SIDE_BUY) throw new Revert("SE: not a buy");
        if (k(who) !== k(o.solver)) throw new Revert("SE: only the solver");
        if (W.nowS() > Number(o.deadline)) throw new Revert("SE: deadline passed");
        const minted = u(d, 2), nonce = Number(BigInt(d[1])), size = Number(BigInt(d[4]));
        if (minted < o.minOut) throw new Revert("SE: below the minimum");
        if ((minted & A.TAG_MASK) !== (BigInt(d[0]) & A.TAG_MASK)) throw new Revert("SE: wrong order tag");
        const msg = [...W.rh.msgs.values()].find((m) => m.nonce === nonce && m.amount === minted && k(m.recipient) === k(who));
        if (!msg) throw new Revert("SE: ism verify failed (no such message)");
        if (W.sn.used.has(msg.id)) throw new Revert("SE: message already used");
        if (!W.sn.delivered.has(msg.id)) {
          if (size === 0 || !W.validators.rh) throw new Revert("SE: ism verify failed");
          W.sn.delivered.add(msg.id); W.credit(ADDR.sToken, who, minted);
        }
        debit(ADDR.sToken, who, minted, "SE: transfer_from failed");
        W.sn.used.add(msg.id); o.state = A.ORDER_FILLED; o.delivered = minted;
        const fee = (o.amountIn * BigInt(o.feeBps)) / 10_000n;
        W.sn.fees += fee; W.credit(ADDR.sToken, o.user, minted); W.credit(ADDR.usdc, who, o.amountIn - fee);
        W.counts.fill_buy++;
        events.push({ from_address: ADDR.escrow, keys: [A.EVENT.BuyFilled, k(d[0]), k(o.user), k(o.solver)], data: [] });
      } else if (fn === "fill_sell") {
        const o = W.sn.orders.get(k(d[0]));
        if (!o || o.state !== A.ORDER_OPEN) throw new Revert("SE: order not open");
        if (o.side !== A.SIDE_SELL) throw new Revert("SE: not a sell");
        if (k(who) !== k(o.solver)) throw new Revert("SE: only the solver");
        if (W.nowS() > Number(o.deadline)) throw new Revert("SE: deadline passed");
        const gross = u(d, 1), box = u(d, 3), fee = (gross * BigInt(o.feeBps)) / 10_000n;
        if (gross - fee < o.minOut) throw new Revert("SE: below the minimum");
        debit(ADDR.usdc, who, gross, "SE: transfer_from failed");
        W.credit(ADDR.usdc, o.user, gross - fee); W.sn.fees += fee; o.state = A.ORDER_FILLED; o.paid = gross - fee;
        W.counts.fill_sell++;
        W.sn.burns.push({ box: k(box), amount: o.amountIn, index: ++W.rh.index, message: burnMessage(box, o.amountIn), txRef: null });
        events.push({ from_address: ADDR.escrow, keys: [A.EVENT.SellFilled, k(d[0]), k(o.user), k(o.solver)], data: [] });
      } else if (fn === "decline") {
        const o = W.sn.orders.get(k(d[0]));
        if (!o || o.state !== A.ORDER_OPEN) throw new Revert("SE: order not open");
        if (k(who) !== k(o.solver)) throw new Revert("SE: only the solver");
        o.state = A.ORDER_DECLINED; payBack(o); W.counts.decline++;
      } else if (fn === "refund") { W.refund(d[0]); W.counts.refund++; }
      else if (fn === "transfer_remote") {
        const box = u(d, 1), amount = u(d, 3);
        debit(k(c.contract_address), who, amount, "burn: insufficient balance");
        W.sn.burns.push({ box: k(box), amount, index: ++W.rh.index, message: burnMessage(box, amount), txRef: null }); W.counts.burn++;
      } else if (fn === "process") {
        const msg = W.pendingProcess;
        if (!msg || W.sn.delivered.has(msg.id)) throw new Revert("already delivered");
        if (!W.validators.rh) throw new Revert("ism verify failed");
        W.sn.delivered.add(msg.id); W.credit(ADDR.sToken, msg.recipient, msg.amount); W.counts.process++;
      } else throw new Revert(`unknown call ${fn}`);
    }
    return events;
  }
  const burnMessage = (box, amount) => M.relay.encodeMessage({ version: 3, nonce: ++W.rh.nonce, origin: M.b.SN_DOMAIN, sender: pad32(ADDR.sToken), destination: M.b.RH_CHAIN_ID, recipient: pad32(ADDR.router), body: `0x${pad32(box).slice(2)}${pad32(amount).slice(2)}` });

  /** One send with failure injection. `apply` performs the effect and returns the receipt extras. */
  async function send(chain, action, apply) {
    W.counts.sendsTried++;
    await Promise.resolve(); // lets two processes interleave here
    const f = W.fail.findIndex((x) => x.action === action);
    const hit = f >= 0 ? W.fail.splice(f, 1)[0] : null, mode = hit?.mode ?? null;
    // `die`: the process stops right here (before the send, or after it with the answer lost)
    if (hit?.die && mode === "before") hit.die.die();
    if (mode === "before") throw new Error("connection reset before the send");
    if (mode === "nonce") throw new Error("Invalid transaction nonce");
    const h = tx();
    const txs = chain === "sn" ? W.sn.txs : W.rh.txs;
    if (mode === "revert") { txs.set(h, { status: "reverted", at: W.t, block: W.sn.block, reason: "SE: transfer_from failed (injected)" }); W.counts.reverted++; return { tx: h }; }
    try { const extra = apply(h) ?? {}; txs.set(h, { status: "success", at: W.t, block: W.sn.block, ...extra }); }
    catch (e) { if (!e.revert) throw e; txs.set(h, { status: "reverted", at: W.t, block: W.sn.block, reason: e.message }); W.counts.reverted++; }
    if (hit?.die && mode === "after") hit.die.die();
    if (mode === "after") throw new Error("timeout waiting for the node's answer");
    return { tx: h, nonce: W.txSeq };
  }

  W.io = (name = "a") => {
    let dead = false;
    const alive = (f) => (...a) => { if (dead) return Promise.reject(new Error(`process ${name} is dead`)); return f(...a); };
    const store = { get: alive((key) => W.store.get(key)), set: alive((key, v) => W.store.set(key, v)), mutate: alive((key, e, ap) => W.store.mutate(key, e, ap)) };
    const io = {
      name, die: () => { dead = true; }, get dead() { return dead; },
      now: () => W.t, store,
      log: (row) => { if (!dead) W.logs.push({ by: name, ...row }); },
      alarm: async (a) => { W.alarms.push(a); },
      lease: alive(async (n, ttl) => { const cur = W.leases.get(n); if (cur && cur.until > W.t && cur.by !== name) return false; W.leases.set(n, { by: name, until: W.t + ttl }); return true; }),
      unlease: alive(async (n) => { if (W.leases.get(n)?.by === name) W.leases.delete(n); }),
      hmacKey: () => "test-only-quote-key-0123456789abcdef-not-a-secret",
      snOpened: alive(async () => {
        const cur = (await W.store.get("snf:cursor")).v ?? { block: 0 };
        return { events: W.sn.events.filter((x) => x.block >= cur.block - 1 && k(x.e.keys[3]) === k(ADDR.solverSn)).map((x) => ({ ev: A.decodeOrderOpened(x.e, ADDR.escrow), escrow: ADDR.escrow, tx: x.tx })).filter((x) => x.ev), cursor: String(W.sn.block) };
      }),
      snCursorSave: alive((c) => W.store.set("snf:cursor", { block: Number(c) })),
      snOpenStatus: alive(async (escrow, id, txh) => {
        const o = W.sn.orders.get(k(id)), t = txh ? W.sn.txs.get(txh) : null;
        if (!o) return { seenBy: 0, accepted: false, blockTime: null };
        return { seenBy: W.sn.seenBy, accepted: !!t && W.t - t.at >= W.sn.acceptMs, blockTime: t ? Math.floor(t.at / 1000) : null };
      }),
      snOrder: alive(async (escrow, id) => {
        if (W.snReadFails) return null;
        const o = W.sn.orders.get(k(id));
        return o ? { user: o.user, solver: o.solver, token: o.token, amountIn: o.amountIn, minOut: o.minOut, deadline: BigInt(o.deadline), feeBps: o.feeBps, side: o.side, state: o.state } : { user: "0x0", solver: "0x0", token: "0x0", amountIn: 0n, minOut: 0n, deadline: 0n, feeBps: 0, side: 0, state: 0 };
      }),
      snTx: alive(async (h) => { const t = W.sn.txs.get(h); return t ? { status: t.status, accepted: W.t - t.at >= W.sn.acceptMs, block: t.block, reason: t.reason, events: t.events ?? [] } : { status: null, accepted: false, block: null }; }),
      snHead: alive(async () => ({ number: W.sn.block, time: W.nowS() - W.sn.headLagS })),
      snDelivered: alive(async (id) => W.sn.delivered.has(id.toLowerCase())),
      snSend: alive((calls) => {
        const main = calls.find((c) => c.entry_point !== "approve")?.entry_point ?? "approve";
        return send("sn", main === "transfer_remote" ? "unwind_burn" : main, (h) => { const before = W.sn.burns.length; const events = snApply(ADDR.solverSn, calls); for (const b of W.sn.burns.slice(before)) b.txRef = h; return { events }; });
      }),
      snProcess: alive((meta, message) => send("sn", "unwind_process", () => { const id = M.relay.messageId(M.relay.decodeMessage(message)).toLowerCase(); W.pendingProcess = W.rh.msgs.get(id); snApply(ADDR.solverSn, [{ entry_point: "process", calldata: [] }]); })),
      snBurn: alive(async (p) => { const b = W.sn.burns.find((x) => x.box === k(p.box) && x.amount === p.amount && (!p.tx || x.txRef === p.tx)); return b && b.txRef ? { tx: b.txRef, block: W.sn.txs.get(b.txRef)?.block ?? null, message: b.message, index: b.index } : null; }),
      snBalances: alive(async () => ({ usdc6: W.bal(ADDR.usdc, ADDR.solverSn), strk: W.strk })),
      rhDone: alive(async (id) => { if (W.rhReadFails) throw new Error("rpc down"); return W.rh.done.has(k(id)); }),
      rhBought: alive(async (id) => W.rh.bought.get(k(id)) ?? null),
      rhTx: alive(async (h) => ({ status: W.rh.txs.get(h)?.status ?? null })),
      rhBuyAndLock: alive((p) => send("rh", "buyAndLock", (h) => {
        if (W.rh.done.has(k(p.id))) throw new Revert("AlreadyBought");
        if (W.rh.usdg < p.usdgIn) throw new Revert("insufficient USDG");
        const got = W.kyberBuyOut(p.usdgIn), locked = A.lockable(p.id, got);
        if (locked < p.minStock) throw new Revert("TooLittle");
        W.rh.usdg -= p.usdgIn; W.rh.done.add(k(p.id)); W.rh.stockAtSolver += got - locked;
        const msg = { version: 3, nonce: ++W.rh.nonce, origin: M.b.RH_CHAIN_ID, sender: pad32(ADDR.router), destination: M.b.SN_DOMAIN, recipient: pad32(ADDR.sToken), body: `0x${pad32(p.snRecipient).slice(2)}${pad32(locked).slice(2)}` };
        const id = M.relay.messageId(msg).toLowerCase(), index = ++W.rh.index;
        W.rh.msgs.set(id, { id, nonce: msg.nonce, amount: locked, recipient: p.snRecipient, index });
        W.rh.bought.set(k(p.id), { tx: h, usdgIn: p.usdgIn, got, locked, messageId: id, message: M.relay.encodeMessage(msg), index });
        W.counts.buyAndLock++;
      })),
      rhSettle: alive((p) => send("rh", "settle", () => {
        const box = M.b.cloneAddress(ADDR.route, ADDR.sellImpl, M.b.sellHash(p.order)).toLowerCase();
        if (W.rh.boxes.get(box)?.sold) throw new Revert("Done");
        if (!W.validators.sn) throw new Revert("ism verify failed");
        if (W.rh.room.paused || W.rh.room.available + W.rh.room.availableSale < p.order.amount) throw new Revert("no release room");
        const got = (W.kyberSellOut(p.order.amount) * BigInt(10_000 - W.sellSpreadBps)) / 10_000n;
        if (got < p.order.minOut) throw new Revert("TooLittle");
        W.rh.boxes.set(box, { sold: true, got }); W.rh.usdg += got; W.counts.settle++;
      })),
      rhSettled: alive(async (order, box) => { const b = W.rh.boxes.get(box.toLowerCase()); return { sold: !!b?.sold, got: b?.got ?? null }; }),
      rhRoom: alive(async () => (W.roomUnread ? null : { ...W.rh.room })),
      rhBalances: alive(async () => ({ usdg6: W.rh.usdg, eth: W.rh.eth })),
      rhHypFee: alive(async () => W.rh.hypFee),
      rhToSnMetadata: alive(async () => (W.validators.rh ? "0x5151515151" : null)),
      snToRhMetadata: alive(async () => (W.validators.sn ? "0x5252525252" : null)),
      kyber: alive(async (tin, tout, amount) => {
        if (!W.kyberOk) return null;
        const buy = k(tout) === k(ADDR.stock);
        return { data: "0xfeed", out: buy ? W.kyberBuyOut(amount) : W.kyberSellOut(amount), at: W.t - W.kyberAgeMs };
      }),
      reference: alive(async () => (W.refOk ? { usd: Number(W.refPriceE6 ?? W.priceE6) / 1e6, at: W.t - W.refAgeMs, sources: W.refSources ?? 2, spreadBps: W.refSpreadBps } : null)),
      lane: alive(async (l) => W.lanes[l]),
      stage: alive(async () => W.stageOk),
      flags: alive(async () => { const kill = (await W.store.get("snf:kill")).v; return { kill: kill ? kill.reason : null, ...W.flags }; }),
    };
    return io;
  };

  // ── the quote API's deps on the same world ──
  W.quoteDeps = (ip = "ip1") => ({
    now: () => W.t, store: W.store, env: () => (W.laneOff ? null : { fast: FAST_CFG, b: B_CFG, usdc: ADDR.usdc }),
    hmacKey: () => "test-only-quote-key-0123456789abcdef-not-a-secret", salt: () => "0x" + (BigInt(++W.txSeq) * 104729n).toString(16),
    access: async () => W.accessClosed ?? null, standard: async () => W.standardClosed ?? null, ipKey: () => ip,
    snHeadTime: async () => (W.headUnread ? null : W.nowS() - W.sn.headLagS),
    escrow: async () => (W.escrowUnread ? null : { paused: W.sn.paused, maxOrder6: W.maxOrder6 ?? 500n * USD, feeBps: W.sn.feeBps, listed: true, enabled: !W.tokenOff, usdc: ADDR.usdc }),
    balance: async (token, user) => (W.balUnread ? null : W.bal(token, user)),
    kyber: async (tin, tout, amount) => (W.kyberOk ? { out: k(tout) === k(ADDR.stock) ? W.kyberBuyOut(amount) : W.kyberSellOut(amount), at: W.t - W.kyberAgeMs } : null),
    reference: async () => (W.refOk ? { usd: Number(W.refPriceE6 ?? W.priceE6) / 1e6, at: W.t - W.refAgeMs, sources: W.refSources ?? 2, spreadBps: W.refSpreadBps } : null),
    lane: async (l) => W.lanes[l],
    rhRoom: async () => (W.roomUnread ? null : { ...W.rh.room }),
  });
  /** The solver's heartbeat and the watchdog's row, as fresh as the clock (what a running lane publishes). */
  W.publish = async (over = {}) => {
    await W.store.set("snf:beat", { at: W.t, by: "a", leader: true, killed: null, snUsdc6: String(W.bal(ADDR.usdc, ADDR.solverSn)), rhUsdg6: String(W.rh.usdg), strkRaw: String(W.strk), ethWei: String(W.rh.eth), buysOff: false, sellsOff: false, buysInFlight: 0, buysByTicker: {}, sellsUnreleased: 0, sellsByTicker: {}, ...(over.beat ?? {}) });
    await W.store.set("snf:watch", { at: W.t, fastOff: null, buysOff: false, sellsOff: false, tickersOff: [], alarms: 0, ...(over.watch ?? {}) });
  };
  /** A quote through the real quote logic, then the user's own open with a nonce the "page" picks. */
  W.quoteAndOpen = async (side, amount, opt = {}) => {
    await W.publish();
    const user = opt.user ?? ADDR.user;
    const a = await M.quote.fastQuote(W.quoteDeps(opt.ip ?? `ip-${++ipSeq}`), { side, ticker: "SPY", user, amount: String(amount), slippageBps: opt.slippageBps ?? 30 });
    if (a.lane !== "fast") return { answer: a };
    const nonce = "0x" + (BigInt(++W.txSeq) * 15485863n + 1n).toString(16);
    const order = M.fast.orderOf(a.quote, nonce);
    const opened = W.userOpen(order);
    return { answer: a, quote: a.quote, order, ...opened };
  };
  W.job = async (id) => (await W.store.get(M.store.K.job(id))).v;
  /** Run passes of one process until `until(job)` or `max` passes; the clock moves `stepMs` between passes. */
  W.run = async (io, id, until, { max = 400, stepMs = 300 } = {}) => {
    for (let i = 0; i < max; i++) {
      await M.solver.solverPass(io, ENV).catch(() => {});
      const j = await W.job(id);
      if (j && until(j)) return j;
      W.advance(stepMs);
    }
    return W.job(id);
  };
  return W;
}
export const DONE_BUY = (j) => j.state === "FILLED" && j.landed;
export const DONE = (j) => M.solver.jobDone(j) || (j.state === "FILLED" && j.landed);
export { USD, E18, FAST };
