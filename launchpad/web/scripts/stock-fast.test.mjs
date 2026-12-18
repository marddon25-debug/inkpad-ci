// STARKPad stocks fast lane (design S v2): the shared rules, the adapter, the quote API, the sign policy registration
// and what the trade box shows. Every chain, store and feed is mocked (scripts/stock-fast-mock.mjs): no network, no key.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { makeWorld, M, ADDR, FAST_CFG, B_CFG, USD, E18, T0 } from "./stock-fast-mock.mjs";
for (const k of ["STARKNET_STOCK_FAST", "NEXT_PUBLIC_STARKNET_STOCKS_FAST", "STARKNET_STOCK_ROUTE_B", "STOCK_FAST_EXECUTE_TRANSFERS", "STOCK_FAST_KILL"]) delete process.env[k];
const F = M.fast, A = M.abi, Q = M.quote;
const SIGN = await import("../lib/starknet/stockFastSign.ts");
const POLICY = await import("../lib/starknet/signPolicy.ts");
const VIEW = await import("../components/starknet/stocks/fast/view.ts");
const { hash } = await import("starknet");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const quoteOf = async (W, side, amount, over = {}) => { await W.publish(over.publish); return Q.fastQuote(W.quoteDeps(over.ip ?? `t-${Math.random()}`), { side, ticker: "SPY", user: over.user ?? ADDR.user, amount: String(amount), slippageBps: over.slippageBps }); };

// ───────────────────────────── flags: off by default, nothing changes ─────────────────────────────

test("ships off: the pinned file is empty and both flags default to off", async () => {
  const json = JSON.parse(src("lib/starknet/stockFast.json"));
  assert.deepEqual(F.fastBuildGate(undefined, json), { on: false, why: ["flag"] });
  assert.equal(F.fastBuildGate("1", json).on, false, "the flag alone is not enough: the file must be filled");
  assert.equal(F.fastBuildGate("0", FAST_CFG).on, false);
  assert.equal(F.fastBuildGate("1", FAST_CFG).on, true);
  const L = await import("../lib/server/starknet/stockFastLive.ts");
  assert.equal(L.fastServerOn(), false);
  assert.equal(L.fastEnv(), null);
  process.env.STARKNET_STOCK_FAST = "1"; process.env.NEXT_PUBLIC_STARKNET_STOCKS_FAST = "1"; process.env.STARKNET_STOCK_ROUTE_B = "1";
  assert.equal(L.fastEnv(), null, "all flags on, file empty: still off");
  for (const k of ["STARKNET_STOCK_FAST", "NEXT_PUBLIC_STARKNET_STOCKS_FAST", "STARKNET_STOCK_ROUTE_B"]) delete process.env[k];
  assert.equal(await (await import("../lib/server/starknet/stockFastWatch.ts")).fastWatchHook(), null, "the watchdog hook does nothing while the lane is off");
});
test("the API route answers 404 for every method while the lane is off", async () => {
  const R = await import("../app/api/starknet/stock-fast/route.ts");
  assert.equal((await R.GET(new Request("http://localhost/api/starknet/stock-fast?health=1"))).status, 404);
  assert.equal((await R.POST(new Request("http://localhost/api/starknet/stock-fast", { method: "POST", body: JSON.stringify({ action: "quote" }) }))).status, 404);
});
test("the integration points are the two marked ones, and the slot returns its children when off", () => {
  const b = src("components/starknet/stocks/StocksB.tsx");
  assert.equal(b.split("FastLaneSlot").length - 1, 4, "one import (the name and its path), one open tag, one close tag");
  assert.match(b, /<FastLaneSlot stock=\{stock\} config=\{config\} ack=\{ack\} live=\{live\}>\s*<TradeBox key=\{stock\.ticker\} stock=\{stock\} config=\{config\} ack=\{ack\} live=\{live\}(?: buyMax=\{health\.data\?\.buyMax\})?(?: priceUsd=\{markets\.get\(stock\.token\.toLowerCase\(\)\)\?\.priceUsd \?\? null\})? \/>\s*<\/FastLaneSlot>/); // buyMax: the route's own per-buy limit
  const slot = src("components/starknet/stocks/fast/FastLaneSlot.tsx");
  assert.match(slot, /if \(!GATE\.on\) return <>\{children\}<\/>;/);
  assert.match(slot, /process\.env\.NEXT_PUBLIC_STARKNET_STOCKS_FAST/);
  assert.match(slot, /dynamic\(\(\) => import\("\.\/FastLane"\)/, "the fast box's code loads only when the lane is on");
  const p = src("lib/starknet/signPolicy.ts");
  assert.equal(p.split("stockFastExpected").length - 1, 2, "one import, one call");
});
test("parseFastConfig names what is missing and refuses malformed entries", () => {
  const r = F.parseFastConfig({});
  assert.ok("missing" in r && ["desk", "relay", "solverRh", "sellImpl", "solverSn", "tickers"].every((k) => r.missing.some((m) => m.startsWith(k))));
  assert.ok("missing" in F.parseFastConfig({ ...FAST_CFG, sellLane: 0 }));
  assert.ok("missing" in F.parseFastConfig({ ...FAST_CFG, tickers: { SPY: { escrow: "0x0" } } }));
  assert.equal(F.fastStock(FAST_CFG, B_CFG, "NOPE"), null);
  assert.equal(F.fastStock(FAST_CFG, { stocks: { SPY: { ...B_CFG.stocks.SPY, closed: true } } }, "SPY"), null);
});

// ───────────────────────────── the adapter ─────────────────────────────

test("order id: the Poseidon hash over the Cairo contract's exact preimage", () => {
  const o = { side: 1, user: "0x11", solver: "0x22", token: "0x33", amountIn: 5_000_000n, minOut: 7n, maxFeeBps: 50, deadline: 1_800_000_000n, nonce: "0xabc", quoteId: "0xdef" };
  const want = hash.computePoseidonHashOnElements(["0x535441524b5041445f53544f434b5f455343524f57", "0x1", "0x534e5f4d41494e", "0xe5c", "0x1", "0x11", "0x22", "0x33", "0x4c4b40", "0x7", "0x32", "0x6b49d200", "0xabc", "0xdef"]);
  assert.equal(BigInt(A.orderId("0xe5c", o)), BigInt(want));
  assert.equal(Buffer.from(A.DOMAIN_TAG.slice(2), "hex").toString(), "STARKPAD_STOCK_ESCROW");
  for (const f of ["side", "user", "solver", "token", "amountIn", "minOut", "maxFeeBps", "deadline", "nonce", "quoteId"]) {
    const t = { ...o, [f]: typeof o[f] === "bigint" ? o[f] + 1n : typeof o[f] === "number" ? (f === "side" ? 2 : o[f] + 1) : o[f] + "1" };
    assert.notEqual(A.orderId("0xe5c", t), A.orderId("0xe5c", o), `${f} is hashed`);
  }
  assert.notEqual(A.orderId("0xe5d", o), A.orderId("0xe5c", o), "the escrow address is hashed");
  assert.notEqual(A.orderId("0xe5c", o, "0x534e5f5345504f4c4941"), A.orderId("0xe5c", o), "the chain id is hashed");
});
test("the user's calls are exactly approve(escrow, amount_in) + open_*, in the contract's field order", () => {
  const o = { side: 1, user: ADDR.user, solver: ADDR.solverSn, token: ADDR.sToken, amountIn: 50n * USD, minOut: 9n, maxFeeBps: 50, deadline: 1_800_000_000n, nonce: "0xabc", quoteId: "0xdef" };
  const [ap, op] = A.openCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, order: o });
  assert.equal(BigInt(ap.contract_address), BigInt(ADDR.usdc));
  assert.deepEqual([ap.entry_point, ap.calldata.map(BigInt)], ["approve", [BigInt(ADDR.escrow), 50n * USD, 0n]]);
  assert.equal(op.entry_point, "open_buy");
  assert.deepEqual(op.calldata.map(BigInt), [1n, BigInt(ADDR.user), BigInt(ADDR.solverSn), BigInt(ADDR.sToken), 50n * USD, 9n, 50n, 1_800_000_000n, 0xabcn, 0xdefn]);
  const [ap2, op2] = A.openCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, order: { ...o, side: 2 } });
  assert.equal(BigInt(ap2.contract_address), BigInt(ADDR.sToken), "a sale approves the S- token, not USDC");
  assert.equal(op2.entry_point, "open_sell");
});
test("get_order, config and token_info are decoded in the contract's serialization order", () => {
  const s = A.decodeStoredOrder(["0x1", "0x2", "0x3", "0x64", "0xc8", "0x5", "0x32", "0x1", "0x1"]);
  assert.deepEqual([s.minOut, s.amountIn, s.deadline, s.feeBps, s.side, s.state], [100n, 200n, 5n, 50, 1, 1], "min_out comes before amount_in");
  assert.equal(A.decodeStoredOrder(["0x1"]), null);
  assert.equal(A.decodeStoredOrder(["0x1", "0x2", "0x3", "0x64", "0xc8", "0x5", "0x32", "0x1", "0x9"]), null, "an unknown state is not decoded");
  const cfg = Array.from({ length: 21 }, (_, i) => "0x" + (i + 1).toString(16)); cfg[15] = "0x1"; cfg[16] = "0x32"; cfg[17] = "0x19"; cfg[20] = "0x1dcd6500";
  const c = A.decodeConfig(cfg);
  assert.deepEqual([c.paused, c.feeBps, c.holderFeeBps, c.maxOrderUsdc, c.usdc], [true, 50, 25, 500_000_000n, "0x1"]);
  assert.equal(A.decodeConfig(cfg.slice(1)), null);
  assert.deepEqual(A.decodeTokenInfo(["0x1", "0x0", "0xc0117a", "0x0"]), { listed: true, enabled: false, rhRouter: 0xc0117an });
  assert.ok(A.ESCROW_ASSUMPTIONS.length >= 10 && A.ESCROW_ASSUMPTIONS.every((x) => /^(CHECKED|ASSUMED)/.test(x)));
});
test("OrderOpened is trusted only when its fields re-hash to its own id", async () => {
  const W = await makeWorld();
  const o = { side: 1, user: ADDR.user, solver: ADDR.solverSn, token: ADDR.sToken, amountIn: 50n * USD, minOut: 9n, maxFeeBps: 50, deadline: BigInt(W.nowS() + 100), nonce: "0xabc", quoteId: "0xdef" };
  W.userOpen(o);
  const e = W.sn.events[0].e, ev = A.decodeOrderOpened(e, ADDR.escrow);
  assert.ok(A.openedMatches(ADDR.escrow, ev, 50));
  assert.equal(A.openedMatches(ADDR.escrow, ev, 49), false, "another max fee is another order");
  assert.equal(A.openedMatches(ADDR.escrow, { ...ev, order: { ...ev.order, amountIn: ev.order.amountIn + 1n } }, 50), false);
  assert.equal(A.decodeOrderOpened({ ...e, from_address: "0xbad" }, ADDR.escrow), null, "an event of another contract is not an order");
});
test("the 40-bit order tag and the revert classification", () => {
  const id = "0x123456789abcdef0123456789";
  const got = 82_391_666_666_666_666n, l = A.lockable(id, got);
  assert.ok(l <= got && got - l < 1n << 40n && A.tagOk(id, l));
  assert.equal(A.lockable(id, 5n), 0n);
  assert.equal(A.fillRevertCounts("0x53453a206f72646572206e6f74206f70656e"), true, "'SE: order not open' as a hex short string counts");
  assert.equal(A.fillRevertCounts("SE: deadline passed"), false);
  assert.equal(A.fillRevertCounts("Insufficient max fee: resource bounds"), false);
  assert.equal(A.fillRevertCounts(""), false);
  assert.equal(A.fillRevertCounts("something nobody has seen"), false, "an unknown reason never counts toward the kill switch");
});

// ───────────────────────────── quote arithmetic and rules ─────────────────────────────

test("spec parameters: one place, the launch values", () => {
  assert.deepEqual([F.FAST.floatTarget6, F.FAST.orderCap6, F.FAST.minOrder6, F.FAST.hourlyCap6, F.FAST.dailyCap6, F.FAST.lossLimit6], [1_500n * USD, 500n * USD, 5n * USD, 5_000n * USD, 25_000n * USD, 20n * USD]);
  assert.deepEqual([F.FAST.ttlS, F.FAST.quoteValidS, F.FAST.preconfirmedMax6, F.FAST.finalBlocks, F.FAST.buyStartS, F.FAST.buyStopS, F.FAST.sellMinS], [{ buy: 120, sell: 75 }, 30, 100n * USD, 6, 60, 6, 10]);
  assert.deepEqual(F.FAST.quotes, { perMinute: 6, perHour: 60, perIpMinute: 20, declinesPerHour: 3, declinedBlockS: 3600, open: 2 });
});
test("buy and sell arithmetic: fee as the escrow computes it, solver cost, minimums", () => {
  const s = F.buySpend(100n * USD, 50);
  assert.deepEqual(s, { fee6: 500_000n, cost6: 250_000n + 130_000n, spend6: 100n * USD - 500_000n - 380_000n });
  assert.equal(F.feeOf(1_999n, 50), 9n, "floor");
  const out = 165_000_000_000_000_000n;
  assert.equal(F.buyMinOut(out, 30), (out - A.TAG_MASK) - ((out - A.TAG_MASK) * 30n) / 10_000n);
  const a = F.sellAmounts(100n * USD, 50, 30);
  assert.equal(a.cost6, 100_000n + 90_000n);
  assert.equal(a.gross6, 100n * USD - 190_000n);
  assert.equal(a.fee6, (a.gross6 * 50n) / 10_000n);
  assert.equal(a.minOut6, a.net6 - (a.net6 * 30n) / 10_000n);
  assert.equal(F.minStock(5n, 1_000_000_000_000_000_000n), (1_000_000_000_000_000_000n * 9_980n) / 10_000n - (1n << 40n));
  assert.equal(F.minStock(10n ** 18n, 10n ** 18n), 10n ** 18n, "never under the signed minimum");
  // a sell pays the quote when the fresh route supports it, less when it supports less, nothing under the minimum
  assert.equal(F.sellGross({ quotedGross6: a.gross6, freshOut6: 101n * USD, minOut6: a.minOut6, feeBps: 50 }), a.gross6, "never more than quoted");
  const less = F.sellGross({ quotedGross6: a.gross6, freshOut6: 99_900_000n, minOut6: a.minOut6, feeBps: 50 });
  assert.ok(less < a.gross6 && less - F.feeOf(less, 50) >= a.minOut6);
  assert.equal(F.sellGross({ quotedGross6: a.gross6, freshOut6: 99n * USD, minOut6: a.minOut6, feeBps: 50 }), null);
});
test("price band: two fresh agreeing sources, buys within 1.5%, sells at most 0.5% above and 1.5% below", () => {
  const now = T0, ref = { usd: 600, at: now - 1_000, sources: 2, spreadBps: 10 };
  const p = (side, execUsd, r = ref) => F.bandProblem({ side, usdg6: BigInt(Math.round(execUsd * 1e6)), tokens: E18, decimals: 18, ref: r, now });
  assert.equal(p("buy", 600), null);
  assert.equal(p("buy", 608.9), null);
  assert.equal(p("buy", 609.1), "price_out_of_band");
  assert.equal(p("buy", 590.9), "price_out_of_band");
  assert.equal(p("sell", 602.9), null);
  assert.equal(p("sell", 603.1), "price_out_of_band", "a sale priced too far ABOVE the market is refused (the solver would overpay)");
  assert.equal(p("sell", 591.1), null);
  assert.equal(p("sell", 590.9), "price_out_of_band");
  assert.equal(p("buy", 600, null), "reference_unavailable");
  assert.equal(p("buy", 600, { ...ref, sources: 1 }), "sources_disagree");
  assert.equal(p("buy", 600, { ...ref, spreadBps: 51 }), "sources_disagree");
  assert.equal(p("buy", 600, { ...ref, at: now - 15_001 }), "reference_stale");
  assert.equal(p("sell", 600, { ...ref, at: now - 5_001 }), "reference_stale", "sells need a 5 s reference");
  assert.equal(p("buy", 600, { ...ref, at: now - 14_000 }), null);
});
test("session: regular US hours only, no buys in the last 5 minutes, no sells in the last 10", () => {
  const close = Date.UTC(2026, 11, 9, 21, 0, 0); // 16:00 in New York
  assert.equal(F.sessionProblem("buy", T0), null);
  assert.equal(F.sessionProblem("buy", close - 6 * 60_000), null);
  assert.equal(F.sessionProblem("buy", close - 4 * 60_000), "near_close");
  assert.equal(F.sessionProblem("sell", close - 11 * 60_000), null);
  assert.equal(F.sessionProblem("sell", close - 9 * 60_000), "near_close");
  assert.equal(F.sessionProblem("buy", close + 60_000), "market_closed");
  assert.equal(F.sessionProblem("buy", Date.UTC(2026, 11, 12, 16, 0, 0)), "market_closed", "Saturday");
});
test("canonical JSON: sorted keys, no whitespace, numbers as decimal strings", () => {
  assert.equal(F.canonicalJson({ b: 2, a: 10n, c: { z: "0xab", y: [1, "x"] }, d: undefined }), '{"a":"10","b":"2","c":{"y":["1","x"],"z":"0xab"}}');
});
test("the page's nonce: 248 random bits, never zero, different every time", () => {
  const a = F.randomNonce(), b = F.randomNonce();
  assert.match(a, /^0x[0-9a-f]{62}$/); assert.notEqual(a, b);
  assert.ok(BigInt(F.randomNonce((x) => x.fill(0))) > 0n);
  assert.ok(BigInt(F.randomNonce((x) => x.fill(255))) < 2n ** 248n);
});

// ───────────────────────────── the quote API ─────────────────────────────

test("a fast buy quote: signed, expiring, with the fee, the minimum and the deadline", async () => {
  const W = await makeWorld(), a = await quoteOf(W, "buy", 50n * USD);
  assert.equal(a.lane, "fast");
  const q = a.quote, rec = (await W.store.get(M.store.K.quote(q.quoteId))).v;
  assert.equal(q.expiresAt - q.issuedAt, 30_000);
  assert.equal(q.order.deadline, W.nowS() + 120);
  assert.deepEqual([q.order.maxFeeBps, q.fee6, q.solverCost6, a.feeBps], [50, "250000", String(250_000n + 65_000n), 50]);
  assert.equal(BigInt(q.order.minOut), F.buyMinOut(W.kyberBuyOut(F.buySpend(50n * USD, 50).spend6), 30));
  assert.ok(M.solver.quoteHmacOk("test-only-quote-key-0123456789abcdef-not-a-secret", rec) && rec.used === false);
  assert.equal(M.solver.quoteHmacOk("another-key-another-key-another-key-0000", rec), false);
  assert.equal(M.solver.quoteHmacOk("test-only-quote-key-0123456789abcdef-not-a-secret", { ...rec, order: { ...rec.order, minOut: "1" } }), false, "a tampered minimum breaks the HMAC");
  assert.equal(JSON.stringify(a).includes("hmac"), false, "the HMAC stays on the server");
  assert.equal(JSON.stringify(a).includes("nonce"), false, "the order has no nonce until the page picks one");
  assert.equal(a.eta.text, "about 12 seconds");
  assert.equal((await quoteOf(W, "buy", 300n * USD)).eta.text, "about 15 seconds");
});
test("a fast sell quote: gross, fee on gross, minimum net of fee and slippage", async () => {
  const W = await makeWorld(), a = await quoteOf(W, "sell", E18 / 10n);
  assert.equal(a.lane, "fast");
  const s = F.sellAmounts(W.kyberSellOut(E18 / 10n), 50, 30);
  assert.deepEqual([a.quote.gross6, a.quote.fee6, a.quote.expected, a.quote.order.minOut], [String(s.gross6), String(s.fee6), String(s.net6), String(s.minOut6)]);
  assert.equal(a.quote.order.deadline, W.nowS() + 75);
  assert.equal(a.eta.text, "about 6 seconds");
});
test("the holder rate is the escrow's own answer for that wallet", async () => {
  const W = await makeWorld(); W.sn.feeBps = 25;
  const a = await quoteOf(W, "buy", 100n * USD);
  assert.deepEqual([a.feeBps, a.quote.order.maxFeeBps, a.quote.fee6], [25, 25, "250000"]);
});
test("never a fast quote when a gate says no: each reason, and whether the standard route is offered", async () => {
  const cases = [
    ["float (Robinhood USDG)", (W) => { W.rh.usdg = 20n * USD; }, "buy", "float"],
    ["gas (solver heartbeat says buys off)", null, "buy", "gas", { publish: { beat: { buysOff: true } } }],
    ["validator freshness (lane)", (W) => { W.lanes.rhsn = false; }, "buy", "validators"],
    ["validator freshness (watchdog flag)", null, "buy", "validators", { publish: { watch: { buysOff: true } } }],
    ["release room", (W) => { W.rh.room = { available: 0n, availableSale: 0n, paused: false }; }, "sell", "release_room"],
    ["release paused", (W) => { W.rh.room.paused = true; }, "sell", "release_room"],
    ["release room unread", (W) => { W.roomUnread = true; }, "sell", "release_room"],
    ["one unreleased sale of the ticker already", null, "sell", "release_room", { publish: { beat: { sellsByTicker: { SPY: 1 }, sellsUnreleased: 1 } } }],
    ["buys in flight at the cap", null, "buy", "caps", { publish: { beat: { buysInFlight: 4 } } }],
    ["kill switch", async (W) => { await M.store.setKill(W.store, "x", "owner", W.t); }, "buy", "killed"],
    ["solver heartbeat stale", null, "buy", "solver_away", { publish: { beat: { at: T0 - 11_000 } } }],
    ["solver not the leader", null, "buy", "solver_away", { publish: { beat: { leader: false } } }],
    ["watchdog row stale", null, "buy", "watchdog", { publish: { watch: { at: T0 - 61_000 } } }],
    ["watchdog says off", null, "buy", "watchdog", { publish: { watch: { fastOff: "x" } } }],
    ["ticker off", null, "buy", "token_off", { publish: { watch: { tickersOff: ["SPY"] } } }],
    ["clock skew against Starknet", (W) => { W.sn.headLagS = 16; }, "buy", "clock"],
    ["Starknet head unread", (W) => { W.headUnread = true; }, "buy", "clock"],
    ["escrow paused", (W) => { W.sn.paused = true; }, "buy", "escrow_paused"],
    ["escrow unread", (W) => { W.escrowUnread = true; }, "buy", "fee"],
    ["no route", (W) => { W.kyberOk = false; }, "buy", "no_route"],
    ["route older than 2 s", (W) => { W.kyberAgeMs = 2_100; }, "buy", "no_route"],
    ["no reference", (W) => { W.refOk = false; }, "buy", "reference_unavailable"],
    ["one price source", (W) => { W.refSources = 1; }, "buy", "sources_disagree"],
    ["price out of band", (W) => { W.refPriceE6 = 620n * USD; }, "buy", "price_out_of_band"],
    ["sell reference older than 5 s", (W) => { W.refAgeMs = 6_000; }, "sell", "reference_stale"],
    ["market closed", (W) => { W.t = Date.UTC(2026, 11, 12, 16, 0, 0); }, "buy", "market_closed"],
    ["lane off", (W) => { W.laneOff = true; }, "buy", "off"],
  ];
  for (const [name, setup, side, reason, over] of cases) {
    const W = await makeWorld();
    if (setup) await setup(W);
    const o = over ? JSON.parse(JSON.stringify(over)) : {};
    if (o.publish?.beat?.at) o.publish.beat.at += W.t - T0;
    if (o.publish?.watch?.at) o.publish.watch.at += W.t - T0;
    const a = await quoteOf(W, side, side === "buy" ? 50n * USD : E18 / 10n, o);
    assert.equal(a.lane === "fast" ? "fast" : a.reason, reason, name);
    assert.equal(a.lane, "standard", `${name}: the standard route is offered`);
    assert.ok(a.text && !/undefined|null/.test(a.text), `${name}: a plain reason`);
    W.standardClosed = "closed";
    const b = await quoteOf(W, side, side === "buy" ? 50n * USD : E18 / 10n, o);
    assert.equal(b.lane, "none", `${name}: no lane when the standard route is closed too`);
  }
});
test("size, balance, region and stage", async () => {
  const W = await makeWorld();
  assert.equal((await quoteOf(W, "buy", 4n * USD)).reason, "size");
  assert.equal((await quoteOf(W, "buy", 501n * USD)).reason, "size");
  W.maxOrder6 = 100n * USD;
  assert.equal((await quoteOf(W, "buy", 101n * USD)).reason, "size", "the escrow's own cap is honoured when it is lower");
  W.maxOrder6 = undefined;
  const poor = await quoteOf(W, "buy", 50n * USD, { user: ADDR.stranger });
  assert.deepEqual([poor.lane, poor.reason], ["none", "balance"], "a wallet that can't pay gets no quote on any lane");
  W.balUnread = true;
  assert.equal((await quoteOf(W, "buy", 50n * USD)).reason, "balance", "an unread balance is a refusal");
  W.balUnread = false; W.accessClosed = "Stock tokens on STARKPad aren't available in your country or region.";
  const r = await quoteOf(W, "buy", 50n * USD);
  assert.deepEqual([r.lane, r.reason, r.text], ["none", "access", W.accessClosed]);
  await assert.rejects(Q.fastQuote(W.quoteDeps(), { side: "buy", ticker: "SPY", user: "nope", amount: "5" }), /isn't valid/);
  await assert.rejects(Q.fastQuote(W.quoteDeps(), { side: "buy", ticker: "SPY", user: ADDR.user, amount: "50000000", slippageBps: 5 }), /isn't valid/);
  await assert.rejects(Q.fastQuote(W.quoteDeps(), { side: "buy", ticker: "SPY", user: ADDR.user, amount: "-1" }), /isn't valid/);
});
test("rate limits: 6 a minute per address, 2 open quotes, 20 a minute per IP, 3 declines close the lane for an hour", async () => {
  let W = await makeWorld();
  assert.equal((await quoteOf(W, "buy", 50n * USD)).lane, "fast");
  assert.equal((await quoteOf(W, "buy", 50n * USD)).lane, "fast");
  const third = await quoteOf(W, "buy", 50n * USD);
  assert.deepEqual([third.lane === "fast", third.reason], [false, "open_quotes"]);
  W.advance(31_000); // both quotes expired
  for (let i = 0; i < 3; i++) { assert.equal((await quoteOf(W, "buy", 50n * USD)).lane, "fast", `quote ${i + 3}`); W.advance(31_000 > 0 ? 0 : 0); await W.store.mutate(M.store.K.rl(ADDR.user), () => ({}), (c) => ({ next: { ...c, open: [] }, result: undefined })); }
  await W.store.mutate(M.store.K.rl(ADDR.user), () => ({}), (c) => ({ next: { ...c, q: c.q.map(() => W.t) }, result: undefined }));
  await quoteOf(W, "buy", 50n * USD); await W.store.mutate(M.store.K.rl(ADDR.user), () => ({}), (c) => ({ next: { ...c, open: [] }, result: undefined }));
  const seventh = await quoteOf(W, "buy", 50n * USD);
  assert.deepEqual([seventh.reason, seventh.retryAfterS], ["rate", 60]);
  W = await makeWorld();
  for (let i = 0; i < 20; i++) await quoteOf(W, "buy", 50n * USD, { ip: "one-ip", user: "0x" + (0x9000 + i).toString(16) });
  assert.equal((await quoteOf(W, "buy", 50n * USD, { ip: "one-ip", user: ADDR.user2 })).reason, "rate");
  assert.equal((await quoteOf(W, "buy", 50n * USD, { ip: "other-ip", user: ADDR.user2 })).lane, "fast");
  W = await makeWorld();
  await W.store.set(M.store.K.rl(ADDR.user), { q: [], d: [W.t - 1, W.t - 2, W.t - 3], open: [] });
  const d = await quoteOf(W, "buy", 50n * USD);
  assert.deepEqual([d.reason, d.retryAfterS > 3500], ["declined", true]);
  assert.notEqual(Q.ipHash("1.2.3.4"), "1.2.3.4"); assert.equal(Q.ipHash("1.2.3.4", T0), Q.ipHash("1.2.3.4", T0)); assert.notEqual(Q.ipHash("1.2.3.4", T0), Q.ipHash("1.2.3.4", T0 + 86_400_000));
});
test("hourly and daily caps, fill counts", () => {
  const lim = { hourlyCap6: 5_000n * USD, dailyCap6: 25_000n * USD, fillsPerHour: 60, fillsPerDay: 500 }, now = T0;
  const rows = (n, usd, ago = 0) => Array.from({ length: n }, (_, i) => ({ at: now - ago - i, side: "buy", usd6: String(usd * USD), id: `0x${i}` }));
  assert.equal(M.store.capsAllow(rows(9, 500n), "buy", 500n * USD, now, lim), true);
  assert.equal(M.store.capsAllow(rows(10, 500n), "buy", 1n, now, lim), false, "hourly dollars");
  assert.equal(M.store.capsAllow(rows(10, 500n), "sell", 500n * USD, now, lim), true, "each side has its own cap");
  assert.equal(M.store.capsAllow(rows(60, 5n), "buy", 5n * USD, now, lim), false, "60 fills an hour");
  assert.equal(M.store.capsAllow(rows(50, 500n, 2 * 3_600_000), "buy", 1n, now, lim), false, "daily dollars");
  assert.equal(M.store.capsAllow(rows(50, 500n, 25 * 3_600_000), "buy", 500n * USD, now, lim), true, "yesterday doesn't count");
});
test("the browser's own check refuses a quote that differs from what it knows", async () => {
  const W = await makeWorld(), a = await quoteOf(W, "buy", 50n * USD), q = a.quote, stock = F.fastStock(FAST_CFG, B_CFG, "SPY");
  const mine = { side: "buy", stock, solverSn: ADDR.solverSn, usdc: ADDR.usdc, user: ADDR.user, amountIn: 50n * USD, slippageBps: 30, feeBps: 50, ownKyberOut: W.kyberBuyOut(F.buySpend(50n * USD, 50).spend6), nowS: W.nowS() };
  assert.deepEqual(F.quoteProblems(q, mine), []);
  const bad = (patch, m = mine) => F.quoteProblems({ ...q, ...patch, order: { ...q.order, ...(patch.order ?? {}) } }, m).length > 0;
  assert.ok(bad({ escrow: "0xbad" }), "another escrow");
  assert.ok(bad({ order: { solver: "0xbad" } }), "another solver");
  assert.ok(bad({ order: { user: ADDR.user2 } }), "another wallet");
  assert.ok(bad({ order: { token: "0xbad" } }), "another token");
  assert.ok(bad({ usdc: "0xbad" }), "another dollar token");
  assert.ok(bad({ order: { amountIn: "49000000" } }), "another amount");
  assert.ok(bad({ order: { minOut: String(BigInt(q.order.minOut) * 99n / 100n) } }), "a minimum 1% under this browser's own price");
  assert.ok(bad({ order: { maxFeeBps: 100 } }), "a higher fee than shown");
  assert.ok(bad({ order: { deadline: W.nowS() + 500 } }), "a deadline too far away");
  assert.ok(bad({ order: { deadline: W.nowS() + 5 } }), "a deadline too close");
  assert.ok(bad({ solverCost6: "900000" }), "a network cost above the cap");
  assert.ok(bad({ fee6: "1" }), "a fee amount that isn't its rate");
  assert.ok(bad({}, { ...mine, ownKyberOut: null }), "no own price = no signature");
  assert.ok(bad({}, { ...mine, slippageBps: 50 }), "another slippage than chosen");
  const id = F.localOrderId(q, "0x55");
  assert.equal(BigInt(id), BigInt(A.orderId(q.escrow, F.orderOf(q, "0x55"))));
  assert.equal(BigInt(W.userOpen(F.orderOf(q, "0x55")).id), BigInt(id), "the id the page computes is the id the escrow keys the order under");
});
test("order status: a hint shows 'Order placed' and never a trade row; unknown orders are null", async () => {
  const W = await makeWorld(), a = await quoteOf(W, "buy", 50n * USD), d = W.quoteDeps();
  assert.equal(await Q.fastOrder(d, "0x1234"), null);
  assert.deepEqual(await Q.fastSubmitted(d, { quoteId: a.quote.quoteId, orderId: "0x1234", tx: "0x99" }), { ok: true });
  const v = await Q.fastOrder(d, "0x1234");
  assert.deepEqual([v.step, v.showRow, v.final, v.refund], ["opened", false, false, "none"]);
  assert.deepEqual(await Q.fastSubmitted(d, { quoteId: "0xdead", orderId: "0x1", tx: "0x2" }), { ok: false });
  assert.deepEqual((await Q.fastHealth(d)).open, true);
  await M.store.setKill(W.store, "x", "owner", W.t);
  assert.deepEqual((await Q.fastHealth(d)).reason, "killed");
});

// ───────────────────────────── what the page shows ─────────────────────────────

test("timeline estimates come from the measured legs, in the 'about N seconds' form", () => {
  const small = F.fastEta("buy", 50n * USD), big = F.fastEta("buy", 300n * USD), sell = F.fastEta("sell", 50n * USD);
  const L = F.LEG_S;
  assert.equal(small.landedS, L.sign + L.solverSees + L.rhIncluded + L.validators + L.fill + L.landed);
  assert.ok(Math.abs(big.landedS - small.landedS - L.waitAccepted) < 1e-9);
  assert.deepEqual([F.etaText(small), F.etaText(big), F.etaText(sell)], ["about 12 seconds", "about 15 seconds", "about 6 seconds"]);
  assert.equal(F.refundWithinS("buy"), 135);
  for (const f of ["components/starknet/stocks/fast/FastLane.tsx", "components/starknet/stocks/fast/FastLaneSlot.tsx", "components/starknet/stocks/fast/view.ts"]) assert.equal(/about \d+ (to \d+ )?seconds/.test(src(f)), false, `${f}: no hard-coded time`);
});
test("steps: a trade row only with the accepted fill; a refund replaces the unreached steps", () => {
  assert.deepEqual(F.fastTimeline({ side: "buy", step: "proving", refund: "none" }).map((r) => r.status), ["done", "done", "now", "todo"]);
  assert.deepEqual(F.fastTimeline({ side: "buy", step: "delivered", refund: "none" }).map((r) => r.status), ["done", "done", "done", "done"]);
  assert.deepEqual(F.fastTimeline({ side: "sell", step: "delivered", refund: "none" }).map((r) => r.label), ["Order placed", "Paying you", "Paid"]);
  assert.deepEqual(F.fastTimeline({ side: "buy", step: "refunding", refund: "pending" }).map((r) => [r.label, r.status]), [["Order placed", "done"], ["Refund on its way", "now"], ["Refunded", "todo"]]);
  assert.deepEqual(F.fastTimeline({ side: "buy", step: "refunded", refund: "done" }).map((r) => r.status), ["done", "done", "done"]);
  const base = { id: "0x1", side: "buy", ticker: "SPY", escrow: "0x2", user: "0x3", amountIn: "50000000", minOut: "5", feeBps: 50, deadline: 1, quoteId: "0x4", seenAt: 0, updatedAt: 0, openTx: null, history: [], usd6: "50000000", buy: { usdgIn: "1", locked: "77" } };
  const view = (p) => M.solver.jobView({ ...base, ...p });
  assert.deepEqual([view({ state: "FILL_SENT", userOutcome: "pending", landed: false }).showRow, view({ state: "FILLED", userOutcome: "filled", landed: false }).showRow], [false, false], "sent and pre-confirmed are statuses, not rows");
  const done = view({ state: "FILLED", userOutcome: "filled", landed: true });
  assert.deepEqual([done.showRow, done.step, done.received, done.final], [true, "delivered", "77", true]);
  assert.equal(view({ state: "FILLED", userOutcome: "filled", landed: false }).received, null, "no amount before the receipt");
  const stranded = view({ state: "STRANDED", userOutcome: "pending", landed: false });
  assert.deepEqual([stranded.step, stranded.refund, stranded.showRow], ["refunding", "pending", false]);
  assert.deepEqual([view({ state: "UNWOUND", userOutcome: "refunded", landed: false }).refund, view({ state: "DECLINED", userOutcome: "refunded", landed: false }).step], ["done", "refunded"]);
});
test("quote lines: price, STARKPad fee with its dollar amount, minimum; unknown is '-'", async () => {
  const W = await makeWorld(), stock = F.fastStock(FAST_CFG, B_CFG, "SPY");
  const empty = VIEW.quoteLines(null, stock, null);
  assert.deepEqual(empty.map((l) => l.label), ["Price", "STARKPad fee", "Network cost", "You get about", "Minimum you get", "Time"]);
  assert.ok(empty.every((l) => l.value === "-"));
  const a = await quoteOf(W, "buy", 50n * USD), lines = Object.fromEntries(VIEW.quoteLines(a.quote, stock, a.feeBps).map((l) => [l.label, l]));
  assert.equal(lines["STARKPad fee"].value, "0.5% ($0.25)");
  assert.equal(lines["Price"].value, "$600 per S-SPY");
  assert.match(lines["Minimum you get"].value, /^0\.082143 S-SPY$/);
  assert.equal(lines["Time"].value, "about 12 seconds");
  assert.match(lines["Time"].note, /comes back automatically within about 135 seconds/);
  const s = await quoteOf(W, "sell", E18 / 10n), sl = Object.fromEntries(VIEW.quoteLines(s.quote, stock, s.feeBps).map((l) => [l.label, l]));
  assert.equal(sl["Minimum you get"].note, "You receive at most the quoted amount and at least your minimum.");
  assert.match(sl["STARKPad fee"].value, /^0\.5% \(\$0\.29\)$/);
  assert.equal(VIEW.amt(null, 6), "-"); assert.equal(VIEW.usd(undefined), "-"); assert.equal(VIEW.pct(null), "-");
  assert.equal(VIEW.amt(1_999_999n, 6, 2), "1.99", "rounded down, never up");
});
test("the wallet's two calls are spelled out, with the exact amount, minimum, fee cap, deadline and solver", async () => {
  const W = await makeWorld(), stock = F.fastStock(FAST_CFG, B_CFG, "SPY"), a = await quoteOf(W, "buy", 50n * USD);
  const [one, two] = VIEW.signLines(a.quote, stock);
  assert.match(one, /^1\. Allow STARKPad's stock escrow \(0x.+\) to take exactly 50 USDC from your wallet, and nothing more\.$/);
  assert.match(two, /^2\. Place a buy order in that escrow: you pay 50 USDC and receive at least 0\.082143395453573775 S-SPY, STARKPad fee at most 0\.5%, valid until \d\d:\d\d:\d\d UTC\. Only STARKPad's solver/);
  assert.match(src("components/starknet/stocks/fast/FastLane.tsx"), /expectStockFastOrder\(address, calls,/);
});
test("sign policy: only the exact registered pair is let through, for that account, for 10 minutes", async () => {
  SIGN.clearStockFastExpect();
  const o = { side: 1, user: ADDR.user, solver: ADDR.solverSn, token: ADDR.sToken, amountIn: 50n * USD, minOut: 9n, maxFeeBps: 50, deadline: 1_800_000_000n, nonce: "0xabc", quoteId: "0xdef" };
  const calls = A.openCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, order: o });
  const policy = { self: ADDR.user, feeRecipients: [], contracts: {} };
  assert.equal(POLICY.reviewCalls(calls, policy).auto, false, "unregistered: the escrow is an unknown contract, the confirm sheet shows");
  assert.equal(SIGN.expectStockFastOrder(ADDR.user, calls, "STARKPad stocks fast lane: buy S-SPY", 1_000), true);
  assert.equal(SIGN.stockFastExpected(ADDR.user, calls, 2_000), "STARKPad stocks fast lane: buy S-SPY");
  assert.equal(SIGN.stockFastExpected(ADDR.user2, calls, 2_000), null, "another account");
  assert.equal(SIGN.stockFastExpected(ADDR.user, calls, 1_000 + 10 * 60_000), null, "expired");
  const more = A.openCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, order: { ...o, minOut: 8n } });
  assert.equal(SIGN.stockFastExpected(ADDR.user, more, 2_000), null, "a lower minimum is another transaction");
  assert.equal(SIGN.stockFastExpected(ADDR.user, [...calls, calls[0]], 2_000), null, "an extra call");
  assert.equal(SIGN.stockFastExpected(ADDR.user, [{ ...calls[0], calldata: [calls[0].calldata[0], "0xffffffffffffffffffffffffffffffff", "0x0"] }, calls[1]], 2_000), null, "a larger approval");
  SIGN.clearStockFastExpect();
  assert.equal(SIGN.expectStockFastOrder(ADDR.user2, calls, "x"), false, "an order for another wallet is not registered");
  assert.equal(SIGN.expectStockFastOrder(ADDR.user, [{ ...calls[0], calldata: [ADDR.stranger, calls[0].calldata[1], "0x0"] }, calls[1]], "x"), false, "an approval to anyone but the escrow being called");
  assert.equal(SIGN.expectStockFastOrder(ADDR.user, [calls[0], { ...calls[1], entry_point: "transfer" }], "x"), false);
  assert.equal(SIGN.expectStockFastOrder(ADDR.user, calls, "label"), true);
  const r = POLICY.reviewCalls(calls, policy);
  assert.deepEqual([r.auto, r.reviews.length, r.reviews.every((x) => x.ok && x.why === "label")], [true, 2, true]);
  SIGN.clearStockFastExpect();
});
test("copy: STARKPad only, no emojis, no em dashes, in every fast-lane file", () => {
  const files = [...readdirSync(new URL("../lib/starknet/", import.meta.url)).filter((f) => f.startsWith("stockFast")).map((f) => `lib/starknet/${f}`),
    ...readdirSync(new URL("../lib/server/starknet/", import.meta.url)).filter((f) => f.startsWith("stockFast")).map((f) => `lib/server/starknet/${f}`),
    ...readdirSync(new URL("../components/starknet/stocks/fast/", import.meta.url)).map((f) => `components/starknet/stocks/fast/${f}`),
    ...readdirSync(new URL("./", import.meta.url)).filter((f) => f.startsWith("stock-fast")).map((f) => `scripts/${f}`), "app/api/starknet/stock-fast/route.ts"];
  assert.ok(files.length >= 20);
  for (const f of files) {
    const s = src(f);
    assert.equal(/Uni[P]ad|Launch[y]/.test(s), false, `${f}: brand`);
    assert.equal(/\u2014|\p{Extended_Pictographic}/u.test(s), false, `${f}: an em dash or an emoji`);
  }
  for (const [k, v] of Object.entries(F.REASON_TEXT)) assert.ok(v.length > 10 && /\.$/.test(v), `reason ${k}`);
});
