// STARKPad stocks fast lane, INSTANT MODE: unit tests (the end-to-end scenarios live in scripts/stock-fast-sim-instant.mjs
// and run through scripts/stock-fast-sim.test.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { poseidonHashMany } from "@scure/starknet";
import { makeInstant, USERS, KEYS, BANDKEY, pub, I, M, ADDR, USD, E18 } from "./stock-fast-instant-mock.mjs";
for (const k of ["STARKNET_STOCK_FAST", "NEXT_PUBLIC_STARKNET_STOCKS_FAST", "STOCK_FAST_EXECUTE_TRANSFERS", "STOCK_FAST_ROLE"]) delete process.env[k];
const A = M.abi, F = M.float, WD = M.watch, K = M.store.K;
const BAND = await import("../lib/server/starknet/stockFastBand.ts");

// ───────────────────────────── the quote hash (build notes 9.2: version 2, 14 felts) ─────────────────────────────

test("quote_hash v2: JS equals an independent poseidon over the documented 14-felt preimage (build notes 9.2)", () => {
  // Computed with @scure/starknet directly from literal felts, not through stockFastAbi.ts:
  // [ 'STARKPAD_STOCK_QUOTE', 2, 'SN_MAIN', escrow, side, user, token, amount_in, amount_out, max_fee_bps, valid_from, expiry, epoch, quote_id ]
  const ss = (t) => BigInt("0x" + Buffer.from(t, "ascii").toString("hex"));
  assert.equal(ss("STARKPAD_STOCK_QUOTE"), 0x535441524b5041445f53544f434b5f51554f5445n);
  assert.equal(ss("SN_MAIN"), 0x534e5f4d41494en);
  const pre = [ss("STARKPAD_STOCK_QUOTE"), 2n, ss("SN_MAIN"), 0xe5c0n, 1n, 0xa11cen, 0x5a5an, 100_000_000n, 165_000_000_000_000_000n, 50n, 1_765_296_000n, 1_765_296_012n, 3n, 0x1234n];
  assert.equal(pre.length, 14);
  const indep = poseidonHashMany(pre);
  // the pinned vector (from this preimage on 2026-12-11). MUST be cross-checked against the deployed escrow's
  // quote_hash view before launch (launch checklist; fork proof 8 of build notes 9.11).
  assert.equal("0x" + indep.toString(16), "0x21772d40d66975647947845b8404ae4ffc6e53b7501964bed6a1b781beff9f9");
  const q = { side: 1, user: "0xa11ce", token: "0x5a5a", amountIn: 100_000_000n, amountOut: 165_000_000_000_000_000n, maxFeeBps: 50, validFrom: 1_765_296_000n, expiry: 1_765_296_012n, epoch: 3n, quoteId: "0x1234" };
  assert.equal(BigInt(A.quoteHash("0xe5c0", q)), indep);
  assert.equal(BigInt(A.quoteHash("0xe5c0", { ...q, epoch: 4n })) === indep, false, "the epoch is in the hash");
  assert.equal(BigInt(A.quoteHash("0xe5c0", { ...q, validFrom: 1n })) === indep, false, "valid_from is in the hash");
  assert.equal(A.AUDIT_ABI, true);
  assert.equal(A.QUOTE_VERSION, 2);
  // the Cairo source still names the same preimage (a cheap guard against a silent reorder)
  const cairo = readFileSync(new URL("../../contracts/starknet/stock_escrow/src/escrow.cairo", import.meta.url), "utf8");
  assert.match(cairo, /QUOTE_TAG, QUOTE_VERSION, chain_id, escrow\.into\(\), side\.into\(\), user\.into\(\), token\.into\(\), amount_in\.into\(\),\s*amount_out\.into\(\), max_fee_bps\.into\(\), valid_from\.into\(\), expiry\.into\(\), epoch\.into\(\), \*q\.quote_id,/);
  assert.match(cairo, /pub const QUOTE_VERSION: felt252 = 2;/);
});

test("quote layout: one place (QUOTE_IX) and the sign registry's mirror agree; swap calldata is quote + min_out + [2, r, s]", () => {
  for (const k of ["side", "user", "token", "amountIn", "expiry", "len"]) assert.equal(I.sign.SIGN_QUOTE_IX[k], A.QUOTE_IX[k], k);
  assert.equal(A.QUOTE_IX.len, 10, "version-2 Quote: 10 felts");
  const q = { side: 2, user: USERS.a, token: ADDR.sToken, amountIn: 5n, amountOut: 7n, maxFeeBps: 50, validFrom: 1n, expiry: 9n, epoch: 0n, quoteId: "0x77" };
  const d = A.swapCalldata(q, 6n, ["0x1", "0x2"]);
  assert.equal(d.length, A.QUOTE_IX.len + 4);
  assert.deepEqual([d[A.QUOTE_IX.amountIn], d[A.QUOTE_IX.len], d[A.QUOTE_IX.len + 1]].map(BigInt), [5n, 6n, 2n]);
  const calls = A.swapCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, quote: q, minOut: 6n, sig: ["0x1", "0x2"] });
  assert.equal(BigInt(calls[0].contract_address), BigInt(ADDR.sToken), "a sell approves the S- token");
  assert.deepEqual(calls[0].calldata.map(BigInt), [BigInt(ADDR.escrow), 5n, 0n], "exactly amount_in, high word 0");
  assert.equal(calls[1].entry_point, "swap_sell");
});

test("the signature: verifies under the pinned key with either y; not under another key; a hash >= 2^251 is refused", async () => {
  const { ec } = await import("starknet");
  const h = A.quoteHash(ADDR.escrow, { side: 1, user: USERS.a, token: ADDR.sToken, amountIn: 1n, amountOut: 1n, maxFeeBps: 0, validFrom: 0n, expiry: 1n, epoch: 0n, quoteId: "0x1" });
  const s = ec.starkCurve.sign(h, KEYS.quote), sig = ["0x" + s.r.toString(16), "0x" + s.s.toString(16)];
  assert.equal(I.inst.verifyQuoteSig(h, sig, pub(KEYS.quote)), true);
  assert.equal(I.inst.verifyQuoteSig(h, sig, pub(KEYS.rotated)), false);
  assert.equal(I.inst.verifyQuoteSig("0x" + (1n << 251n).toString(16), sig, pub(KEYS.quote)), false);
});

// ───────────────────────────── the sign policy registration (stockFastSign.ts) ─────────────────────────────

test("sign registry: only the exact instant pair of that account, only until the quote's expiry", () => {
  I.sign.clearStockFastExpect();
  const now = 1_000_000_000;
  const q = { side: 1, user: USERS.a, token: ADDR.sToken, amountIn: 50n * USD, amountOut: E18 / 12n, maxFeeBps: 50, validFrom: BigInt(now / 1000 - 2), expiry: BigInt(now / 1000 + 12), epoch: 0n, quoteId: "0x99" };
  const calls = A.swapCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, quote: q, minOut: q.amountOut, sig: ["0x1", "0x2"] });
  assert.equal(I.sign.expectStockFastSwap(USERS.b, calls, "x", now), false, "not the quote's user");
  assert.equal(I.sign.expectStockFastSwap(USERS.a, calls, "STARKPad stocks instant: buy S-SPY", now), true);
  assert.equal(I.sign.stockFastExpected(USERS.a, calls, now + 1_000), "STARKPad stocks instant: buy S-SPY");
  assert.equal(I.sign.stockFastExpected(USERS.a, calls, now + 12_001), null, "lapses at the quote's expiry");
  const more = A.swapCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, quote: { ...q, amountIn: q.amountIn + 1n }, minOut: q.amountOut, sig: ["0x1", "0x2"] });
  assert.equal(I.sign.stockFastExpected(USERS.a, more, now + 1_000), null, "a different amount is not auto-approved");
  const lower = A.swapCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, quote: q, minOut: 1n, sig: ["0x1", "0x2"] });
  assert.equal(I.sign.stockFastExpected(USERS.a, lower, now + 1_000), null, "a changed min_out is not auto-approved");
  assert.equal(I.sign.fastSwapShape([calls[0], { ...calls[1], contract_address: ADDR.stranger }]), false, "approve spender must be the swap's contract");
  assert.equal(I.sign.fastSwapShape([...calls, calls[0]]), false, "exactly two calls");
  assert.equal(I.sign.expectStockFastSwap(USERS.a, calls, "late", now + 13_000), false, "an expired quote is never registered");
  const src = readFileSync(new URL("../lib/starknet/signPolicy.ts", import.meta.url), "utf8");
  assert.equal(src.split("stockFastExpected").length - 1, 2, "signPolicy.ts untouched: one import, one call");
});

// ───────────────────────────── panics, decoders ─────────────────────────────

test("every panic of the swap path maps to a plain sentence and an action; raw node text never shows", () => {
  const cairo = readFileSync(new URL("../../contracts/starknet/stock_escrow/src/escrow.cairo", import.meta.url), "utf8");
  const body = (name) => { const i = cairo.lastIndexOf(`fn ${name}(`); return cairo.slice(i, cairo.indexOf("\n        }\n", i)); };
  const panics = new Set(["check_quote", "take_limits", "swap_buy", "swap_sell", "deliver_exact"].flatMap((f) => [...body(f).matchAll(/'SE: ([^']+)'/g)].map((m) => m[1])));
  assert.ok(panics.size >= 15, `found ${panics.size}`);
  for (const p of panics) {
    const m = A.instantError(`Execution failed. Failure reason: 0x... ('SE: ${p}').`);
    assert.notEqual(m.fix, "unknown", `unmapped: ${p}`);
    assert.ok(!/SE:|0x/.test(m.text), m.text);
  }
  assert.equal(A.instantError("SE: inventory too low").fix, "fallback");
  assert.equal(A.instantError("SE: quote expired").fix, "requote");
  assert.equal(A.instantError("SE: swaps are paused").fix, "paused");
  assert.equal(A.instantError("weird node error").fix, "unknown");
});

test("decoders refuse wrong lengths; holdings joins the u256", () => {
  assert.equal(A.decodeInstantConfig(["0x5", "0x6", "0x10", "0x20", "0x3c"]), null, "the pre-audit 5-felt layout is refused");
  assert.deepEqual(A.decodeInstantConfig(["0x5", "0xc", "0xb", "0x6", "0x3", "0x10", "0x20", "0x3c"]), { inventorySolver: "0x5", inventoryCold: "0xc", bandKey: "0xb", quoteKey: "0x6", quoteEpoch: 3n, swapMaxUsdc6: 16n, hourlyUsdc6: 32n, maxQuoteTtlS: 60 });
  assert.deepEqual(A.decodeBand(["100000000", "104000000", "300", "1765296000"]), { minPx: 100_000_000n, maxPx: 104_000_000n, maxAgeS: 300, setAt: 1_765_296_000 });
  assert.equal(A.decodeBand(["0x0", "0x0", "0x0", "0x0"]), null, "min_px 0 = no band");
  assert.equal(A.decodeSwapRoom(["0x1"]), null);
  assert.equal(A.decodeSwapRoom(["1", "2", "3", "4", "5", "6"]).tokenHourlyRoom, 6n);
  assert.deepEqual(A.decodeHoldings(["0x1", "0x1", "0x2", "0x3", "0x4"]), { balance: 1n + (1n << 128n), open: 2n, fees: 3n, inventory: 4n });
  assert.equal(A.decodeBool(["0x2"]), null);
  assert.equal(A.decodeBand(["0x5", "0x4", "0x0", "0x0"]), null, "min above max is no band");
});

// ───────────────────────────── the server: caps, reservations, the browser check ─────────────────────────────

test("per-account, per-IP and live-quote caps bound how many free options one session holds", async () => {
  I.q.resetInstantLimits();
  const W = makeInstant();
  await W.fundInventory(5_000n * USD, 8n * E18);
  const ask = (user, ip) => I.q.instantQuote(W.deps(ip), { side: "buy", ticker: "SPY", user, amount: String(10n * USD) });
  const a = [await ask(USERS.a, "x1"), await ask(USERS.a, "x1"), await ask(USERS.a, "x1")];
  assert.deepEqual(a.map((x) => x.lane === "instant" ? "ok" : x.reason), ["ok", "ok", "live_quotes"], "two live quotes per account");
  W.t += 15_000; await W.watchOk();
  // (two live quotes of 12 s already bound an account to about 8 a minute; the counters bound it independently)
  await W.store.set(K.irl(USERS.b), { q: Array.from({ length: 12 }, (_, i) => W.t - i * 1_000) });
  assert.equal((await ask(USERS.b, "x2")).reason, "rate", "12 a minute per account");
  await W.store.set(K.irl(USERS.b), { q: Array.from({ length: 240 }, (_, i) => W.t - 120_000 - i * 10_000) });
  assert.equal((await ask(USERS.b, "x3")).reason, "rate", "240 an hour per account");
  const ips = [];
  for (let i = 0; i < 31; i++) ips.push((await ask("0x" + (0x1000 + i).toString(16), "same-ip")).reason ?? "ok");
  assert.equal(ips.at(-1), "rate", "30 a minute per IP");
});

test("the browser check: wrong key, worse price, different amount, wrong fee all refuse before the wallet opens", async () => {
  I.q.resetInstantLimits();
  const W = makeInstant();
  await W.fundInventory(2_000n * USD, 4n * E18);
  const a = await I.q.instantQuote(W.deps(), { side: "buy", ticker: "SPY", user: USERS.a, amount: String(100n * USD) });
  assert.equal(a.lane, "instant");
  const own = ((100n * USD - 500_000n) * E18) / W.priceE6;
  const mine = { side: "buy", stock: W.stock, usdc: ADDR.usdc, user: USERS.a, amountIn: 100n * USD, quoteKey: pub(KEYS.quote), nowS: W.nowS(), feeBps: 50, ownRouteOut: own };
  assert.deepEqual(I.inst.instantProblems(a.wire, mine), []);
  assert.ok(I.inst.instantProblems(a.wire, { ...mine, quoteKey: pub(KEYS.rotated) }).some((p) => /quote key/.test(p)));
  assert.ok(I.inst.instantProblems(a.wire, { ...mine, ownRouteOut: own * 2n }).some((p) => /worse/.test(p)));
  assert.ok(I.inst.instantProblems(a.wire, { ...mine, amountIn: 1n }).some((p) => /amount/.test(p)));
  assert.ok(I.inst.instantProblems(a.wire, { ...mine, feeBps: 20 }).some((p) => /fee/.test(p)));
  assert.ok(I.inst.instantProblems(a.wire, { ...mine, ownRouteOut: null }).length > 0, "unpriced in the browser = nothing signed");
  assert.equal(I.inst.instantMinOut(I.inst.instantOf(a.wire)), BigInt(a.wire.quote.amountOut), "buy: min_out is the displayed output");
});

test("the price band gate: quotes only strictly inside a fresh band that outlives the quote; missing or stale = no quote", async () => {
  I.q.resetInstantLimits();
  const ask = async (W) => I.q.instantQuote(W.deps(), { side: "buy", ticker: "SPY", user: USERS.a, amount: String(10n * USD) });
  const W = makeInstant(); await W.fundInventory(2_000n * USD, 4n * E18);
  assert.equal((await ask(W)).lane, "instant", "the default band of the mock is centred on the price");
  const set = (W, minPx, maxPx, maxAgeS = 300) => W.execute(BANDKEY, [A.bandCall(ADDR.escrow, ADDR.sToken, { minPx, maxPx, maxAgeS })]);
  I.q.resetInstantLimits(); const W2 = makeInstant(); await W2.fundInventory(2_000n * USD, 4n * E18);
  set(W2, 580n * USD, 600n * USD);
  assert.equal((await ask(W2)).reason, "band", "a buy priced above the band's top");
  I.q.resetInstantLimits(); const W3 = makeInstant(); await W3.fundInventory(2_000n * USD, 4n * E18);
  set(W3, 595n * USD, 620n * USD, 60); W3.t += 50_000; await W3.watchOk();
  assert.equal((await ask(W3)).reason, "band", "the band would go stale during the quote");
  I.q.resetInstantLimits(); const W4 = makeInstant({ band: false }); await W4.fundInventory(2_000n * USD, 4n * E18);
  assert.equal((await ask(W4)).reason, "band", "no band");
  assert.throws(() => A.bandCall(ADDR.escrow, ADDR.sToken, { minPx: 100n, maxPx: 106n, maxAgeS: 300 }), /outside/, "over 5% wide is never sent");
  assert.throws(() => A.bandCall(ADDR.escrow, ADDR.sToken, { minPx: 100n, maxPx: 101n, maxAgeS: 3_601 }), /outside/, "max age over 1 h is never sent");
});

test("band job: centred refresh, edge refresh, no stale feed, no big jump, nothing while killed", async () => {
  const ref = (usd, at) => ({ usd, at, sources: 2, spreadBps: 0 });
  assert.equal(BAND.bandPlan({ band: null, ref: ref(600, 1_000_000), nowMs: 1_000_000 }).action, "set");
  const b = { minPx: 591n * USD, maxPx: 609n * USD, setAt: 1_000, maxAgeS: 300 };
  assert.equal(BAND.bandPlan({ band: b, ref: ref(600, 1_010_000), nowMs: 1_010_000 }).action, "keep");
  assert.equal(BAND.bandPlan({ band: b, ref: ref(606.5, 1_010_000), nowMs: 1_010_000 }).action, "set", "near an edge");
  assert.equal(BAND.bandPlan({ band: b, ref: ref(600, 900_000), nowMs: 1_010_000 }).action, "skip", "stale feed");
  assert.equal(BAND.bandPlan({ band: b, ref: ref(700, 1_100_000), nowMs: 1_100_000 }).action, "skip", "a 16% jump is not followed");
  const store = M.store.memoryFastStore(), sent = [];
  const io = { now: () => 1_000_000, store, stocks: () => [{ ticker: "SPY", escrow: ADDR.escrow, sToken: ADDR.sToken }], band: async () => null, reference: async () => ref(600, 1_000_000), send: async (c) => { sent.push(c); return { tx: "0x1" }; }, log: () => {}, alarm: async () => {} };
  await M.store.setKill(store, "test", "owner", 1);
  assert.equal((await BAND.bandPass(io)).set.length, 0);
  assert.equal(sent.length, 0, "kill switch: nothing sent, the band ages out");
  await M.store.clearKillByOwner(store);
  assert.deepEqual((await BAND.bandPass(io)).set, ["SPY"]);
  assert.equal(sent[0][0].entry_point, "set_price_band");
  assert.equal(sent[0][0].calldata.length, 4, "token, min_px, max_px, max_age");
  const d = BAND.bandPlan({ band: null, ref: ref(600, 1_000_000), nowMs: 1_000_000 });
  assert.ok(A.bandShapeOk(d) && d.maxPx * 10_000n <= d.minPx * 10_500n, "every band the job sets is one the escrow accepts");
});

// ───────────────────────────── watchdog additions ─────────────────────────────

const quietIo = (store, over = {}) => ({
  now: () => 1_000_000, store, tickers: async () => [], escrowUsdc: async () => ({ balance: 10n, open: 0n, fees: 0n, inventory: 10n }), fills: async () => [],
  lanes: async () => ({ rhsn: true, snrh: true }), configDigest: async () => "d", allowances: async () => [], jobs: async () => [], ledger: async () => [], ...over,
});
test("W10i: a swap of a quote never issued kills, then (only then) voids, zeroes the key and pauses; without senders it pages for hand action", async () => {
  const store = M.store.memoryFastStore(), done = [];
  const sw = [{ quoteId: "0x1", ticker: "SPY", side: "buy", usd6: 1n, tokens: E18, tx: "0x", issued: false, offBps: 9_000 }];
  const r = await WD.fastWatchPass(quietIo(store, { swaps: async () => sw, voidQuotes: async () => { done.push("void"); return "v"; }, quoteKeyOff: async () => { done.push("key"); return "k"; }, pauseEscrow: async () => { done.push("pause"); return "p"; } }), WD.emptyFastWatchState());
  assert.ok(r.kill);
  assert.deepEqual(done, ["void", "key", "pause"]);
  const s2 = M.store.memoryFastStore();
  const r2 = await WD.fastWatchPass(quietIo(s2, { swaps: async () => sw }), WD.emptyFastWatchState());
  assert.ok(r2.alarms.some((a) => /BY HAND/.test(a.text)));
  const s3 = M.store.memoryFastStore();
  const r3 = await WD.fastWatchPass(quietIo(s3, { swaps: async () => [{ ...sw[0], issued: true, offBps: 10 }] }), WD.emptyFastWatchState());
  assert.equal(r3.kill, null, "our own swaps at a fair price change nothing");
  const s4 = M.store.memoryFastStore(), done4 = [];
  const r4 = await WD.fastWatchPass(quietIo(s4, { swaps: async () => [{ ...sw[0], issued: true, offBps: 500 }], voidQuotes: async () => { done4.push("void"); return "v"; }, quoteKeyOff: async () => { done4.push("key"); return "k"; }, pauseEscrow: async () => { done4.push("pause"); return "p"; } }), WD.emptyFastWatchState());
  assert.ok(r4.kill && /far from the market/.test(r4.kill));
  assert.deepEqual(done4, ["void", "key"], "a price gap (build notes 9.10): void and zero the key, no pause");
});
test("W11 canary: a failure turns fast quotes off (reversible), a skip does not; W6 flags slow orders", async () => {
  const store = M.store.memoryFastStore();
  const r = await WD.fastWatchPass(quietIo(store, { canary: async () => [{ ticker: "SPY", status: "fail", why: "x" }] }), WD.emptyFastWatchState());
  assert.ok(/canary failed/.test(r.row.fastOff ?? "") && r.kill === null && r.alarms.some((a) => a.key === "fast:canary:SPY"));
  const ok = await WD.fastWatchPass(quietIo(M.store.memoryFastStore(), { canary: async () => [{ ticker: "SPY", status: "skipped", why: "market_closed" }] }), WD.emptyFastWatchState());
  assert.ok(!/canary/.test(ok.row.fastOff ?? "") && !ok.alarms.some((a) => a.key.startsWith("fast:canary")));
  const slow = WD.inTransitTooLong([{ side: "buy", state: "LOCKED", userOutcome: "pending", seenAt: 0 }, { side: "sell", state: "FILL_SENT", userOutcome: "pending", seenAt: 990_000 }], 1_000_000);
  assert.equal(slow.length, 1);
});

// ───────────────────────────── float: gas burn, the guarded executor ─────────────────────────────

test("gas burn rate counts only drops, scales to an hour, needs 10 minutes of readings; refills come from the ledger", () => {
  const s = [{ at: 0, strk: "1000", eth: "10" }, { at: 600_000, strk: "900", eth: "10" }, { at: 900_000, strk: "1500", eth: "9" }, { at: 1_200_000, strk: "1400", eth: "9" }];
  assert.deepEqual(F.burnPerHour(s, 1_200_000), { strk: 600n, eth: 3n });
  assert.deepEqual(F.burnPerHour(s.slice(0, 1), 1_200_000), { strk: 0n, eth: 0n });
  assert.deepEqual(F.refillsToday([{ kind: "gas", note: "STRK", at: 1 }, { kind: "gas", note: "ETH", at: 2 }, { kind: "sweep", at: 3 }], 10), { strk: 1, eth: 1 });
});
test("guarded executor: own addresses only, per-action and daily caps; transfers stay off without the env flag", async () => {
  const sent = [], spent = [];
  const ex = F.guardedExecutor({ sweep: async (a) => { sent.push(a); return "0xs"; } }, { snSolver: ADDR.solverSn, rhSolver: ADDR.solverRh, snSweep: "0xc01d", rhSweep: null, arc: null }, spent, () => 1);
  assert.equal(await ex.sweep({ type: "sweep", from: "starknet", amount6: 1_000n * USD, why: "t" }), "0xs");
  assert.equal(sent[0].to, "0xc01d");
  await assert.rejects(ex.sweep({ type: "sweep", from: "robinhood", amount6: USD, why: "t" }), /No sweep wallet/);
  await assert.rejects(ex.sweep({ type: "sweep", from: "starknet", amount6: 6_000n * USD, why: "t" }), /per-action/);
  for (let i = 0; i < 4; i++) await ex.sweep({ type: "sweep", from: "starknet", amount6: 4_000n * USD, why: "t" }).catch(() => {});
  assert.ok(spent.reduce((a, x) => a + x.amount, 0n) <= F.EXEC_CAPS.sweepPerDay6, "daily cap");
  const ran = await F.runFloatPlan([{ type: "sweep", from: "starknet", amount6: USD, why: "t" }], { log: () => {}, alarm: async () => {}, exec: ex });
  assert.equal(ran[0].outcome, "planned", "STOCK_FAST_EXECUTE_TRANSFERS is unset: planned only");
});

test("instant result: a row only from a success receipt carrying this quote's swap event", async () => {
  I.q.resetInstantLimits();
  const W = makeInstant();
  await W.fundInventory(2_000n * USD, 4n * E18);
  W.mint(ADDR.usdc, USERS.a, 500n * USD);
  const t = await W.trade(USERS.a, "buy", 50n * USD);
  assert.equal(t.result.status, "done");
  assert.deepEqual(await I.q.instantResult(W.deps(), t.wire.quoteId, "0x999"), { status: "pending" }, "unknown tx = pending, never a row");
  const other = await W.trade(USERS.a, "buy", 50n * USD);
  assert.deepEqual(await I.q.instantResult(W.deps(), t.wire.quoteId, other.tx), { status: "pending" }, "a success receipt of another quote is not this trade");
});

test("re-audit: every set_quote_key bumps the epoch; the server never signs with a stale epoch (epoch fence)", async () => {
  I.q.resetInstantLimits();
  const W = makeInstant(); await W.fundInventory(2_000n * USD, 4n * E18);
  const ask = (deps) => I.q.instantQuote(deps ?? W.deps(), { side: "buy", ticker: "SPY", user: USERS.a, amount: String(10n * USD) });
  const a = await ask();
  assert.equal(a.lane, "instant"); assert.equal(a.wire.quote.epoch, "0");
  // cold re-sets the SAME key: the epoch still moves, the quote above is dead on chain
  const COLD = (await import("./stock-fast-instant-mock.mjs")).COLD;
  W.execute(COLD, [{ contract_address: ADDR.escrow, entry_point: "set_quote_key", calldata: [pub(KEYS.quote)] }]);
  assert.equal(W.e.epoch, 1n);
  assert.ok(W.e.events.some((e) => e.keys[0] === A.INSTANT_EVENT.QuotesVoided), "QuotesVoided emitted");
  const b = await ask();
  assert.equal(b.lane, "instant"); assert.equal(b.wire.quote.epoch, "1", "the next quote carries the new epoch");
  // a lagging node still returns epoch 0: the fence (1, already seen) refuses to sign
  const lag = W.deps(); const inst = lag.instant;
  lag.instant = async (s) => { const r = await inst(s); return { ...r, config: { ...r.config, quoteEpoch: 0n } }; };
  const c = await ask(lag);
  assert.equal(c.lane, "order", "stale epoch: no instant quote"); assert.equal(c.reason, "instant_off");
  // an epoch seen only through the QuotesVoided event (watcher) also fences
  assert.equal(await M.store.noteEpoch(W.store, ADDR.escrow, 5n), 5n);
  assert.equal(await M.store.noteEpoch(W.store, ADDR.escrow, 2n), 5n, "monotonic");
  assert.equal((await ask()).reason, "instant_off", "chain says 1, the fence says 5: refuse");
});

test("re-audit: the quote key and the band key never load in one process", async () => {
  const src = readFileSync(new URL("../lib/server/starknet/stockFastLive.ts", import.meta.url), "utf8");
  const keyConflict = M.store.keyConflict;
  {
    assert.equal(keyConflict({ STOCK_FAST_ROLE: "quoter", STOCK_FAST_QUOTE_KEY: "0x1" }), null);
    assert.equal(keyConflict({ STOCK_FAST_ROLE: "band,inventory", STOCK_FAST_BAND_KEY: "0x1", STOCK_FAST_BAND_ACCOUNT: "0x2" }), null);
    assert.equal(keyConflict({ STOCK_FAST_ROLE: "inventory" }), null, "no band key mode: bands set by cold, the server only reads");
    assert.match(keyConflict({ STOCK_FAST_ROLE: "band", STOCK_FAST_QUOTE_KEY: "0x1" }), /never be in the same process/);
    assert.match(keyConflict({ STOCK_FAST_ROLE: "quoter", STOCK_FAST_BAND_KEY: "0x1" }), /never be in the same process/);
    assert.match(keyConflict({ STOCK_FAST_ROLE: "quoter,band" }), /never be in the same process/);
  }
  assert.match(src, /if \(!hasRole\("quoter"\) \|\| keyConflict\(\)\) return null;/, "the quoter refuses with a band key present");
  assert.match(src, /!hasRole\("band"\) \|\| !address \|\| keyConflict\(\)\) return null;/, "the band job refuses with a quote key present");
  const worker = readFileSync(new URL("../lib/server/starknet/stockFastWorker.ts", import.meta.url), "utf8");
  assert.match(worker, /const conflict = live\.keyConflict\(\);\s*if \(conflict\) throw new Error\(conflict\);/, "the worker refuses to start");
});
