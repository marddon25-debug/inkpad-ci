// STARKPad stocks fast lane, INSTANT MODE: an in-memory escrow for the tests and the simulator. It enforces the
// instant-mode rules exactly as read from contracts/starknet/stock_escrow/src/escrow.cairo after the audit fixes (build
// notes section 9: check_quote with valid_from / epoch, swap_buy, swap_sell, take_limits with the price band and the
// leaky hourly buckets counting the band value, deposit_inventory (hot) / withdraw_inventory (to cold), void_quotes,
// set_price_band (cold or band key), pause, set_quote_key)
// in the contract's order, with the real Stark ECDSA check over the real quote hash (lib/starknet/stockFastAbi.ts).
// A user's transaction is atomic: [approve, swap] applies whole or reverts whole, as on Starknet.
// No network, no key outside this process (the quote keys are throwaway test values made here).
import { M, ADDR, FAST_CFG, B_CFG, T0, USD, E18 } from "./stock-fast-mock.mjs";
import { ec } from "starknet";

export const I = {
  inst: await import("../lib/starknet/stockFastInstant.ts"),
  q: await import("../lib/server/starknet/stockFastInstantQuote.ts"),
  inv: await import("../lib/server/starknet/stockFastInventory.ts"),
  sign: await import("../lib/starknet/stockFastSign.ts"),
  band: await import("../lib/server/starknet/stockFastBand.ts"),
};
const A = M.abi, K = M.store.K;
const k = (a) => "0x" + BigInt(a).toString(16);
const HOUR = 3600;
class Revert extends Error { constructor(m) { super(m); this.revert = true; } }
const req = (c, m) => { if (!c) throw new Revert(m); };

/** Throwaway Stark keys for the tests (never used anywhere else). */
export const KEYS = { quote: "0x51a7e0000000000000000000000000000000000000000000000000000000001", rotated: "0x51a7e0000000000000000000000000000000000000000000000000000000002", thief: "0x51a7e0000000000000000000000000000000000000000000000000000000003" };
export const pub = (priv) => ec.starkCurve.getStarkKey(priv);
export const USERS = { a: "0x0a11ce00000000000000000000000000000000000000000000000000000a11", b: "0x0b0b0000000000000000000000000000000000000000000000000000000b0b", thief: "0x07e1f0000000000000000000000000000000000000000000000000000007e1f" };
export const GUARD = "0x06a4d0000000000000000000000000000000000000000000000000000006a4d";
export const COLD = "0x0c01d0000000000000000000000000000000000000000000000000000000c01d", BANDKEY = "0x0ba4d0000000000000000000000000000000000000000000000000000000ba4d";

export function makeInstant(o = {}) {
  const W = {
    t: o.t ?? T0, store: M.store.memoryFastStore(), alarms: [], logs: [], txs: new Map(), txSeq: 0, idSeq: 1n,
    priceE6: o.priceE6 ?? 600n * USD, refOk: true, refAgeMs: 0, kyberOk: true,
    signKey: KEYS.quote, pinnedKey: pub(KEYS.quote), role: true,
    e: {
      paused: false, quoteKey: pub(KEYS.quote), inventorySolver: ADDR.solverSn, cold: COLD, bandKey: BANDKEY, epoch: 0n, bands: new Map(),
      feeBps: 50, swapMaxUsdc: 1_000n * USD, hourlyUsdc: 5_000n * USD,
      limits: new Map([[k(ADDR.sToken), { perSwap: 50n * E18, hourly: 500n * E18 }]]),
      inventory: new Map(), used: new Set(), usdcBucket: { used: 0n, at: 0 }, tokenBuckets: new Map(), fees: 0n, open: 0n, events: [],
    },
    bal: new Map(), allow: new Map(),
  };
  const bk = (tok, who) => `${k(tok)}|${k(who)}`;
  W.balOf = (tok, who) => W.bal.get(bk(tok, who)) ?? 0n;
  W.mint = (tok, who, v) => W.bal.set(bk(tok, who), W.balOf(tok, who) + v);
  const xfer = (tok, from, to, v) => { req(W.balOf(tok, from) >= v, "u256_sub Overflow"); W.bal.set(bk(tok, from), W.balOf(tok, from) - v); W.mint(tok, to, v); };
  const pull = (tok, from, v) => { const a = W.allow.get(bk(tok, from) + "|" + k(ADDR.escrow)) ?? 0n; req(a >= v, "ERC20: insufficient allowance"); W.allow.set(bk(tok, from) + "|" + k(ADDR.escrow), a - v); const before = W.balOf(tok, ADDR.escrow); xfer(tok, from, ADDR.escrow, v); req(W.balOf(tok, ADDR.escrow) - before === v, "SE: short transfer in"); };
  const inv = (a) => W.e.inventory.get(k(a)) ?? 0n;
  const setInv = (a, v) => W.e.inventory.set(k(a), v);
  const nowS = () => Math.floor(W.t / 1000);
  W.nowS = nowS;
  const level = (b, cap, now) => { const el = now > b.at ? now - b.at : 0; if (el >= HOUR) return 0n; const drain = (cap * BigInt(el)) / BigInt(HOUR); return drain >= b.used ? 0n : b.used - drain; };
  const isInvAsset = (a) => BigInt(a) === BigInt(ADDR.usdc) || BigInt(a) === BigInt(ADDR.sToken);

  // ── the escrow's entry points (caller = the account sending) ──
  function checkQuote(caller, q, side, sig) {
    req(!W.e.paused, "SE: swaps are paused");
    req(q.side === side, "SE: wrong side");
    req(BigInt(q.user) !== 0n && BigInt(caller) === BigInt(q.user), "SE: caller is not the user");
    req(BigInt(q.token) === BigInt(ADDR.sToken), "SE: token not available");
    const now = BigInt(nowS());
    req(now >= q.validFrom, "SE: quote not yet valid");
    req(now <= q.expiry, "SE: quote expired");
    req(q.expiry - q.validFrom <= 60n, "SE: quote lives too long");
    req(q.epoch === W.e.epoch, "SE: quote voided");
    req(BigInt(q.quoteId) !== 0n, "SE: zero quote id");
    req(!W.e.used.has(k(q.quoteId)), "SE: quote already used");
    req(BigInt(W.e.quoteKey) !== 0n, "SE: instant mode is off");
    req(sig.length === 2, "SE: bad quote signature");
    req(I.inst.verifyQuoteSig(A.quoteHash(ADDR.escrow, q), sig, W.e.quoteKey), "SE: bad quote signature");
    req(q.amountIn > 0n && q.amountOut > 0n, "SE: zero amount");
    req(q.maxFeeBps <= 100, "SE: max fee above the cap");
    req(W.e.feeBps <= q.maxFeeBps, "SE: fee above the signed max");
    W.e.used.add(k(q.quoteId));
    return W.e.feeBps;
  }
  function voided(by) { W.e.epoch += 1n; W.e.events.push({ from_address: ADDR.escrow, keys: [A.INSTANT_EVENT.QuotesVoided], data: [W.e.epoch, BigInt(by)].map(k), block: W.txSeq }); }
  function checkBand(usdc, shares) {
    const b = W.e.bands.get(k(ADDR.sToken)) ?? { minPx: 0n, maxPx: 0n, maxAgeS: 0, setAt: 0 };
    req(b.minPx > 0n, "SE: no price band");
    const now = nowS(), age = now > b.setAt ? now - b.setAt : 0;
    req(age <= b.maxAgeS, "SE: price band stale");
    const paid = usdc * E18;
    req(paid >= shares * b.minPx, "SE: price below band");
    req(paid <= shares * b.maxPx, "SE: price above band");
    return (shares * b.maxPx + E18 - 1n) / E18;
  }
  function takeLimits(usdc, tokens) {
    const lim = W.e.limits.get(k(ADDR.sToken)) ?? { perSwap: 0n, hourly: 0n };
    req(lim.perSwap > 0n, "SE: token not instant");
    req(tokens <= lim.perSwap, "SE: swap size");
    req(usdc >= 1_000_000n, "SE: swap size");
    const value = checkBand(usdc, tokens);
    req(value <= W.e.swapMaxUsdc, "SE: swap size");
    const now = nowS();
    const lu = level(W.e.usdcBucket, W.e.hourlyUsdc, now);
    req(lu + value <= W.e.hourlyUsdc, "SE: hourly usdc limit");
    W.e.usdcBucket = { used: lu + value, at: now };
    const tb = W.e.tokenBuckets.get(k(ADDR.sToken)) ?? { used: 0n, at: 0 }, lt = level(tb, lim.hourly, now);
    req(lt + tokens <= lim.hourly, "SE: hourly token limit");
    W.e.tokenBuckets.set(k(ADDR.sToken), { used: lt + tokens, at: now });
  }
  const entry = {
    approve(caller, token, [spender, lo, hi]) { W.allow.set(bk(token, caller) + "|" + k(spender), BigInt(lo) + (BigInt(hi) << 128n)); },
    swap_buy(caller, _to, d) {
      const q = decodeQuote(d), minOut = BigInt(d[Q.len]), sig = d.slice(Q.len + 2, Q.len + 2 + Number(d[Q.len + 1]));
      const rate = checkQuote(caller, q, 1, sig), out = q.amountOut;
      req(minOut > 0n && out >= minOut, "SE: below the minimum");
      req(inv(ADDR.sToken) >= out, "SE: inventory too low");
      takeLimits(q.amountIn, out);
      const fee = (q.amountIn * BigInt(rate)) / 10_000n;
      setInv(ADDR.sToken, inv(ADDR.sToken) - out); setInv(ADDR.usdc, inv(ADDR.usdc) + q.amountIn - fee); W.e.fees += fee;
      pull(ADDR.usdc, q.user, q.amountIn); xfer(ADDR.sToken, ADDR.escrow, q.user, out);
      W.e.events.push({ from_address: ADDR.escrow, keys: [A.INSTANT_EVENT.SwapBuy, q.quoteId, q.user, q.token], data: [q.amountIn, out, fee, BigInt(rate)].map(k), block: W.txSeq });
    },
    swap_sell(caller, _to, d) {
      const q = decodeQuote(d), minOut = BigInt(d[Q.len]), sig = d.slice(Q.len + 2, Q.len + 2 + Number(d[Q.len + 1]));
      const rate = checkQuote(caller, q, 2, sig), gross = q.amountOut, fee = (gross * BigInt(rate)) / 10_000n, net = gross - fee;
      req(minOut > 0n && net >= minOut, "SE: below the minimum");
      req(inv(ADDR.usdc) >= gross, "SE: inventory too low");
      takeLimits(gross, q.amountIn);
      setInv(ADDR.usdc, inv(ADDR.usdc) - gross); W.e.fees += fee; setInv(ADDR.sToken, inv(ADDR.sToken) + q.amountIn);
      pull(ADDR.sToken, q.user, q.amountIn); xfer(ADDR.usdc, ADDR.escrow, q.user, net);
      W.e.events.push({ from_address: ADDR.escrow, keys: [A.INSTANT_EVENT.SwapSell, q.quoteId, q.user, q.token], data: [q.amountIn, gross, net, fee, BigInt(rate)].map(k), block: W.txSeq });
    },
    deposit_inventory(caller, _to, [asset, amount]) {
      req(BigInt(caller) === BigInt(W.e.inventorySolver), "SE: only the inventory solver");
      req(isInvAsset(asset), "SE: not an inventory asset"); req(BigInt(amount) > 0n, "SE: zero amount");
      setInv(asset, inv(asset) + BigInt(amount)); pull(asset, caller, BigInt(amount));
    },
    withdraw_inventory(caller, _to, [asset, amount]) {
      req([W.e.inventorySolver, W.e.cold].some((x) => BigInt(x) === BigInt(caller)), "SE: only the inventory solver");
      req(isInvAsset(asset), "SE: not an inventory asset"); req(BigInt(amount) > 0n, "SE: zero amount");
      req(BigInt(amount) <= inv(asset), "SE: above the inventory");
      setInv(asset, inv(asset) - BigInt(amount)); xfer(asset, ADDR.escrow, W.e.cold, BigInt(amount)); // always to cold
    },
    pause(caller) { req(BigInt(caller) === BigInt(GUARD), "SE: not allowed"); W.e.paused = true; },
    // re-audit: EVERY set_quote_key bumps the epoch and emits QuotesVoided
    set_quote_key(caller, _to, [key]) {
      if (BigInt(key) === 0n) req([GUARD, W.e.cold, W.e.inventorySolver].some((x) => BigInt(x) === BigInt(caller)), "SE: not allowed");
      else req(BigInt(caller) === BigInt(W.e.cold), "SE: only the cold address");
      W.e.quoteKey = BigInt(key) === 0n ? "0x0" : k(key); voided(caller);
    },
    void_quotes(caller) { req([W.e.cold, W.e.inventorySolver].some((x) => BigInt(x) === BigInt(caller)), "SE: not allowed"); voided(caller); },
    set_price_band(caller, _to, [token, min, max, age]) {
      req([W.e.cold, W.e.bandKey].some((x) => BigInt(x) === BigInt(caller)), "SE: only the band setter");
      const b = { minPx: BigInt(min), maxPx: BigInt(max), maxAgeS: Number(BigInt(age)) };
      req(A.bandShapeOk(b), "SE: bad price band");
      W.e.bands.set(k(token), { ...b, setAt: nowS() });
    },
  };
  const Q = A.QUOTE_IX;
  const decodeQuote = (d) => ({ side: Number(BigInt(d[Q.side])), user: k(d[Q.user]), token: k(d[Q.token]), amountIn: BigInt(d[Q.amountIn]), amountOut: BigInt(d[Q.amountOut]), maxFeeBps: Number(BigInt(d[Q.maxFeeBps])), validFrom: BigInt(d[Q.validFrom]), expiry: BigInt(d[Q.expiry]), epoch: BigInt(d[Q.epoch]), quoteId: k(d[Q.quoteId]) });
  const snapshot = () => structuredClone({ e: W.e, bal: W.bal, allow: W.allow });
  const restore = (s) => { W.e = s.e; W.bal = s.bal; W.allow = s.allow; };
  /** One Starknet transaction of `calls` from `caller`: whole or nothing. Returns the tx hash. */
  W.execute = (caller, calls) => {
    const s = snapshot(), tx = "0x" + (0x7000000 + ++W.txSeq).toString(16), evAt = W.e.events.length;
    try {
      for (const c of calls) {
        const fn = c.entry_point === "approve" ? entry.approve : entry[c.entry_point];
        if (!fn) throw new Revert(`no entry ${c.entry_point}`);
        if (c.entry_point === "approve") fn(caller, c.contract_address, c.calldata);
        else { req(BigInt(c.contract_address) === BigInt(ADDR.escrow), "bad contract"); fn(caller, c.contract_address, c.calldata); }
      }
      W.txs.set(tx, { status: "success", events: W.e.events.slice(evAt).map((e) => ({ ...e, tx })) });
    } catch (e) {
      if (!e.revert) throw e;
      restore(s);
      W.txs.set(tx, { status: "reverted", events: [], reason: `Execution failed: Failure reason: '${e.message}'` });
    }
    return tx;
  };
  W.simulate = (caller, calls) => { const s = snapshot(), seq = W.txSeq, tx = W.execute(caller, calls), r = W.txs.get(tx); restore(s); W.txs.delete(tx); W.txSeq = seq; return r.status === "success" ? { ok: true } : { ok: false, reason: r.reason }; };
  /** The escrow's books: its balance of each asset is exactly what it owes (inventory + fees; no instant user funds). */
  W.books = () => ({
    usdc: W.balOf(ADDR.usdc, ADDR.escrow) === inv(ADDR.usdc) + W.e.fees + W.e.open,
    token: W.balOf(ADDR.sToken, ADDR.escrow) === inv(ADDR.sToken),
  });
  W.inv = inv;
  W.room = () => {
    const now = nowS(), lim = W.e.limits.get(k(ADDR.sToken)) ?? { perSwap: 0n, hourly: 0n };
    return { usdcInventory: inv(ADDR.usdc), tokenInventory: inv(ADDR.sToken), swapMaxUsdc6: W.e.swapMaxUsdc, swapMaxTokens: lim.perSwap,
      usdcHourlyRoom: W.e.hourlyUsdc - level(W.e.usdcBucket, W.e.hourlyUsdc, now), tokenHourlyRoom: lim.hourly - level(W.e.tokenBuckets.get(k(ADDR.sToken)) ?? { used: 0n, at: 0 }, lim.hourly, now) };
  };

  // ── the server's deps (the real instantQuote / instantCheck / instantResult run on these) ──
  const stock = { ticker: "SPY", symbol: "S-SPY", escrow: ADDR.escrow, sToken: ADDR.sToken, stock: ADDR.stock, router: ADDR.router, decimals: 18 };
  W.stock = stock;
  W.watchOk = () => W.store.set(K.watch, { at: W.t, fastOff: false, buysOff: false, sellsOff: false, tickersOff: [], alarms: [] });
  W.deps = (ip = "1.1.1.1") => ({
    now: () => W.t, store: W.store,
    env: () => ({ fast: { ...FAST_CFG, quoteKey: W.pinnedKey }, b: B_CFG, usdc: ADDR.usdc }),
    access: async () => null, ipKey: () => ip,
    snHeadTime: async () => nowS(),
    escrow: async () => ({ paused: W.e.paused, maxOrder6: 500n * USD, feeBps: W.e.feeBps, listed: true, enabled: true, usdc: ADDR.usdc }),
    instant: async () => ({ config: { inventorySolver: W.e.inventorySolver, inventoryCold: W.e.cold, bandKey: W.e.bandKey, quoteKey: W.e.quoteKey, quoteEpoch: W.e.epoch, swapMaxUsdc6: W.e.swapMaxUsdc, hourlyUsdc6: W.e.hourlyUsdc, maxQuoteTtlS: 60 }, room: W.room() }),
    band: async () => W.e.bands.get(k(ADDR.sToken)) ?? null,
    kyber: async (tin, _tout, amount) => { if (!W.kyberOk) return null; const buy = BigInt(tin) === BigInt(M.b.USDG); return { out: buy ? (amount * E18) / W.priceE6 : (amount * W.priceE6) / E18, at: W.t }; },
    reference: async () => (W.refOk ? { usd: Number(W.priceE6) / 1e6, at: W.t - W.refAgeMs, sources: 2, spreadBps: 0 } : null),
    signer: () => (W.role && W.signKey ? { key: pub(W.signKey), sign: (h) => { const s = ec.starkCurve.sign(h, W.signKey); return [k(s.r), k(s.s)]; } } : null),
    quoteId: () => k((W.idSeq++ * 0x9e3779b97f4a7c15n) % (1n << 248n) || 1n),
    simulate: async (user, calls) => W.simulate(user, calls),
    receipt: async (tx) => { const r = W.txs.get(tx); return r ? { status: r.status, accepted: true, events: r.events, reason: r.reason } : null; },
  });

  /** A user's whole instant trade, as the page does it: quote, browser check, pre-send check, sign, send, result. */
  W.trade = async (user, side, amount, opt = {}) => {
    const d = W.deps(opt.ip ?? user);
    const a = await I.q.instantQuote(d, { side, ticker: "SPY", user, amount: String(amount) });
    if (a.lane !== "instant") return { stage: "quote", answer: a };
    if (opt.delayMs) W.t += opt.delayMs;
    if (opt.between) await opt.between();
    const w = a.wire, q = I.inst.instantOf(w), minOut = I.inst.instantMinOut(q);
    const own = side === "buy" ? (amount - I.inst.instantBuyFee(amount, w.feeBps)) * E18 / W.priceE6 : (amount * W.priceE6) / E18;
    const problems = I.inst.instantProblems(w, { side, stock, usdc: ADDR.usdc, user, amountIn: amount, quoteKey: W.pinnedKey, nowS: nowS(), feeBps: w.feeBps, ownRouteOut: own });
    if (problems.length) return { stage: "browser", problems, wire: w };
    if (!opt.skipCheck) {
      const c = await I.q.instantCheck(d, { quoteId: w.quoteId, user, minOut: String(minOut) });
      if (!c.ok) return { stage: "check", check: c, wire: w };
    }
    const calls = A.swapCalls({ escrow: w.escrow, usdc: ADDR.usdc, quote: q, minOut, sig: w.sig });
    if (opt.beforeSend) await opt.beforeSend(w);
    const tx = W.execute(user, calls);
    const r = await I.q.instantResult(d, w.quoteId, tx);
    return { stage: "sent", tx, result: r, wire: w, calls };
  };
  /** The inventory solver's own deposits, booked in the ledger as the live solver books them. */
  W.fundInventory = async (usdc, tokens) => {
    W.mint(ADDR.usdc, ADDR.solverSn, usdc); W.mint(ADDR.sToken, ADDR.solverSn, tokens);
    for (const [asset, amt] of [[ADDR.usdc, usdc], [ADDR.sToken, tokens]]) {
      if (!amt) continue;
      const tx = W.execute(ADDR.solverSn, A.depositInventoryCalls(ADDR.escrow, asset, amt));
      await I.inv.bookInventory(W.store, { at: W.t, id: tx, kind: "inv_deposit", usdc6: "0" }, { [asset]: amt });
    }
  };
  /** Total value of each asset in the closed system (users + escrow + solver + thief): it never changes by a swap. */
  W.total = (tok) => [...W.bal.entries()].filter(([key]) => key.startsWith(k(tok) + "|")).reduce((a, [, v]) => a + v, 0n);

  // ── the inventory solver's io (a restock: buy on "Robinhood", mint to the solver, deposit) ──
  W.rh = { usdg: 5_000n * USD, bought: new Map(), cursor: 0 };
  W.invIo = () => ({
    now: () => W.t, store: W.store, log: (r) => W.logs.push(r), alarm: async (a) => { W.alarms.push(a); },
    stocks: () => [stock], solverSn: ADDR.solverSn, desk: ADDR.desk, usdc: ADDR.usdc,
    room: async () => W.room(), inventoryOf: async (_e, a) => inv(a), snTokenBalance: async (t) => W.balOf(t, ADDR.solverSn),
    snBalances: async () => ({ usdc6: W.balOf(ADDR.usdc, ADDR.solverSn), strk: 10n ** 20n }),
    swapEvents: async () => { const evs = W.e.events.slice(W.rh.cursor).map((e) => ({ ...A.decodeSwapEvent(e, ADDR.escrow), escrow: ADDR.escrow, tx: e.tx ?? "" })).filter((x) => x.side); return { events: evs, cursor: String(W.e.events.length) }; },
    swapCursorSave: async (c) => { W.rh.cursor = Number(c); },
    snSend: async (calls) => { const tx = W.execute(ADDR.solverSn, calls); if (W.txs.get(tx).status !== "success") throw new Error(W.txs.get(tx).reason); return { tx }; },
    snTx: async (tx) => ({ status: W.txs.get(tx)?.status ?? null, accepted: true, block: 1 }),
    snProcess: async (_m, message) => { const b = [...W.rh.bought.values()].find((x) => x.message === message); W.mint(ADDR.sToken, ADDR.solverSn, b.locked); b.delivered = true; return { tx: "0xp" + b.id.slice(2, 10) }; },
    snDelivered: async (mid) => [...W.rh.bought.values()].some((x) => x.messageId === mid && x.delivered),
    rhBuyAndLock: async (p) => { req(W.rh.usdg >= p.usdgIn, "USDG short"); W.rh.usdg -= p.usdgIn; const got = (p.usdgIn * E18) / W.priceE6; W.rh.bought.set(p.id, { id: p.id, usdgIn: p.usdgIn, got, locked: got, messageId: "0x" + p.id.slice(2, 12).padEnd(64, "0"), message: "0x" + p.id.slice(2), index: 1, tx: "0xb" + p.id.slice(2, 10), delivered: false }); return { tx: "0xb" + p.id.slice(2, 10) }; },
    rhBought: async (id) => W.rh.bought.get(id) ?? null,
    rhTx: async () => ({ status: "success" }), rhBalances: async () => ({ usdg6: W.rh.usdg, eth: 10n ** 17n }), rhHypFee: async () => 1_000n,
    rhToSnMetadata: async () => "0x01",
    kyber: async (_a, _b, amount) => ({ data: "0x", out: (amount * E18) / W.priceE6, at: W.t }),
    reference: async () => (W.refOk ? { usd: Number(W.priceE6) / 1e6, at: W.t - W.refAgeMs, sources: 2, spreadBps: 0 } : null),
    newId: () => k(0xf00000n + W.idSeq++),
  });

  /** The band bot's step (the real bandPass, as the band key). */
  W.bandIo = () => ({
    now: () => W.t, store: W.store, stocks: () => [stock], log: (r) => W.logs.push(r), alarm: async (a) => { W.alarms.push(a); },
    band: async () => W.e.bands.get(k(ADDR.sToken)) ?? null,
    reference: async () => (W.refOk ? { usd: Number(W.priceE6) / 1e6, at: W.t - W.refAgeMs, sources: 2, spreadBps: 0 } : null),
    send: async (calls) => { const tx = W.execute(BANDKEY, calls); if (W.txs.get(tx).status !== "success") throw new Error(W.txs.get(tx).reason); return { tx }; },
  });
  W.refreshBand = () => I.band.bandPass(W.bandIo());
  W.watchOk();
  if (o.band !== false) W.execute(BANDKEY, [A.bandCall(ADDR.escrow, ADDR.sToken, { minPx: (W.priceE6 * 985n) / 1000n, maxPx: (W.priceE6 * 1015n) / 1000n, maxAgeS: 300 })]);
  return W;
}
export { USD, E18, ADDR, M, T0 };
