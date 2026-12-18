// STARKPad stocks fast lane, INSTANT MODE scenarios for the dry-run simulator (scripts/stock-fast-sim.mjs runs them
// after the order-path scenarios). The real quote, check and result code (stockFastInstantQuote.ts), the real browser
// check (stockFastInstant.ts), the real inventory solver (stockFastInventory.ts) and the real watchdog
// (stockFastWatch.ts) run against the in-memory escrow of scripts/stock-fast-instant-mock.mjs.
// EVERY scenario ends with the same three checks: no user funds held anywhere (the escrow holds exactly its inventory
// plus its fees), the inventory ledger equals the chain, and no value was created or destroyed in the closed system.
import { makeInstant, USERS, KEYS, GUARD, COLD, BANDKEY, pub, I, M, ADDR, USD, E18 } from "./stock-fast-instant-mock.mjs";

const A = M.abi, K = M.store.K;
const usdc = (W, u) => W.balOf(ADDR.usdc, u), stk = (W, u) => W.balOf(ADDR.sToken, u);

async function world(o = {}) {
  I.q.resetInstantLimits();
  const W = makeInstant(o);
  await W.fundInventory(o.invUsdc ?? 2_000n * USD, o.invTokens ?? 4n * E18);
  for (const u of [USERS.a, USERS.b, USERS.thief]) W.mint(ADDR.usdc, u, 1_000n * USD);
  W.mint(ADDR.sToken, USERS.a, E18 / 2n); W.mint(ADDR.sToken, USERS.b, E18 / 2n);
  W.mint(ADDR.usdc, COLD, 0n); W.mint(ADDR.sToken, COLD, 0n);
  W.start = { usdc: W.total(ADDR.usdc), token: W.total(ADDR.sToken) };
  return W;
}
/** The three end checks, after the inventory solver books every swap. */
async function end(W) {
  const r = await I.inv.inventoryPass(W.invIo());
  const b = W.books();
  return [
    ["no user funds held: the escrow holds exactly its inventory plus its fees", b.usdc && b.token && W.e.open === 0n],
    ["the inventory ledger equals the chain", r.mismatches.length === 0 && !r.unread.some((x) => x.startsWith("inventory"))],
    ["no USDC created or destroyed (closed system)", W.total(ADDR.usdc) === W.start.usdc],
    ["no S- created except by a restock's delivered lock", W.total(ADDR.sToken) === W.start.token + mintedByRestock(W)],
  ];
}
/** The inventory solver's own withdrawal, booked as the live solver books it. */
async function withdraw(W, asset, amount) {
  const { tx } = await W.invIo().snSend([A.withdrawInventoryCall(ADDR.escrow, asset, amount)]);
  await I.inv.bookInventory(W.store, { at: W.t, id: tx, kind: "inv_withdraw", usdc6: "0" }, { [asset]: -amount });
}
const mintedByRestock = (W) => [...W.rh.bought.values()].filter((b) => b.delivered).reduce((a, b) => a + b.locked, 0n);

const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name: `instant: ${name}`, fn });

scenario("happy buy then sell (one transaction each, row only from the receipt)", async () => {
  const W = await world(), u0 = usdc(W, USERS.a), t0 = stk(W, USERS.a);
  const b = await W.trade(USERS.a, "buy", 100n * USD);
  const got = stk(W, USERS.a) - t0;
  const s = await W.trade(USERS.a, "sell", got);
  const back = usdc(W, USERS.a) - (u0 - 100n * USD);
  return [
    ["the buy landed with a SwapBuy row", b.stage === "sent" && b.result.status === "done" && b.result.swap.received === String(got)],
    ["the buyer got at least the displayed minimum", got >= I.inst.instantMinOut(I.inst.instantOf(b.wire))],
    ["the sell landed with a SwapSell row", s.stage === "sent" && s.result.status === "done"],
    ["the round trip cost only the fees and the spread (0.5% + 0.3% each way, under 2%)", back > 98_000_000n && back < 100n * USD],
    ["the exact pair was a 2-call multicall: approve(exact amount_in) then swap", b.calls.length === 2 && b.calls[0].entry_point === "approve" && BigInt(b.calls[0].calldata[1]) === 100n * USD && b.calls[1].entry_point === "swap_buy"],
    ...(await end(W)),
  ];
});

scenario("expired quote: the chain reverts, nothing moves, one tap re-quotes", async () => {
  const W = await world(), u0 = usdc(W, USERS.a);
  const late = await W.trade(USERS.a, "buy", 50n * USD, { skipCheck: true, beforeSend: () => { W.t += 13_000; } });
  const browser = await W.trade(USERS.a, "buy", 50n * USD, { delayMs: 9_000 });
  W.t += 15_000;
  const again = await W.trade(USERS.a, "buy", 50n * USD);
  return [
    ["sent after expiry: reverted 'quote expired', fix = requote", late.result.status === "reverted" && late.result.fix === "requote"],
    ["the user's USDC was untouched by the revert", usdc(W, USERS.a) <= u0 && W.txs.get(late.tx).status === "reverted"],
    ["a price with under 4 s left is refused in the browser before the wallet opens", browser.stage === "browser" && browser.problems.some((p) => /expired/.test(p))],
    ["the re-quote fills", again.result?.status === "done"],
    ...(await end(W)),
  ];
});

scenario("replay: the same signed quote sent twice", async () => {
  const W = await world();
  const a = await W.trade(USERS.a, "buy", 50n * USD);
  const t1 = stk(W, USERS.a), u1 = usdc(W, USERS.a);
  const tx = W.execute(USERS.a, a.calls);
  const r = await I.q.instantResult(W.deps(), a.wire.quoteId, tx);
  const other = W.execute(USERS.b, a.calls);
  const chk = await I.q.instantCheck(W.deps(), { quoteId: a.wire.quoteId, user: USERS.a, minOut: String(I.inst.instantMinOut(I.inst.instantOf(a.wire))) });
  return [
    ["the replay reverted 'quote already used'", W.txs.get(tx).status === "reverted" && /quote already used/.test(W.txs.get(tx).reason) && r.status === "reverted" && r.fix === "requote"],
    ["another account can't use it ('caller is not the user')", /caller is not the user/.test(W.txs.get(other).reason)],
    ["the pre-send check refuses a used quote", chk.ok === false && chk.fix === "requote"],
    ["nothing moved on the replay", stk(W, USERS.a) === t1 && usdc(W, USERS.a) === u1],
    ...(await end(W)),
  ];
});

scenario("inventory exhausted mid-flight: clear message, order path offered, nothing stuck", async () => {
  const W = await world({ invTokens: E18 / 2n });
  const drain = () => withdraw(W, ADDR.sToken, W.inv(ADDR.sToken) - E18 / 100n);
  const checked = await W.trade(USERS.a, "buy", 200n * USD, { beforeSend: undefined, between: drain });
  I.q.resetInstantLimits();
  const sent = await (async () => { const W2 = await world({ invTokens: E18 / 2n }); const r = await W2.trade(USERS.a, "buy", 200n * USD, { skipCheck: true, beforeSend: () => withdraw(W2, ADDR.sToken, W2.inv(ADDR.sToken) - E18 / 100n) }); return { r, ok: (await end(W2)).every(([, x]) => x) }; })();
  const after = await W.trade(USERS.b, "buy", 200n * USD);
  return [
    ["the pre-send check says fallback (order path) before the wallet opens", checked.stage === "check" && checked.check.fix === "fallback" && /stock first|can't fill/i.test(checked.check.text)],
    ["sent anyway: reverted 'inventory too low', fix = fallback", sent.r.result?.status === "reverted" && sent.r.result.fix === "fallback"],
    ["the reverted world is still balanced", sent.ok],
    ["the next quote is refused with lane 'order' (the fast order path takes it)", after.stage === "quote" && after.answer.lane === "order" && after.answer.reason === "inventory"],
    ...(await end(W)),
  ];
});

scenario("limit hit: per-swap and hourly caps refuse before signing; a lowered cap mid-flight reverts cleanly", async () => {
  const W = await world();
  W.e.limits.set("0x" + BigInt(ADDR.sToken).toString(16), { perSwap: E18, hourly: E18 / 2n + E18 / 10n });
  const one = await W.trade(USERS.a, "buy", 290n * USD);
  const two = await W.trade(USERS.b, "buy", 290n * USD);
  const size = await W.trade(USERS.b, "buy", 1_001n * USD);
  W.t += 3_600_000; await W.watchOk(); await W.refreshBand(); // an hour later the band job has kept the band fresh
  const mid = await W.trade(USERS.b, "buy", 100n * USD, { skipCheck: true, beforeSend: () => { W.e.limits.set("0x" + BigInt(ADDR.sToken).toString(16), { perSwap: E18 / 1000n, hourly: E18 }); } });
  return [
    ["the first fills", one.result?.status === "done"],
    ["the second is refused before signing: hourly, lane 'order'", two.stage === "quote" && two.answer.reason === "hourly" && two.answer.lane === "order"],
    ["above the per-swap USDC cap: refused 'size', lane 'order'", size.stage === "quote" && size.answer.reason === "size"],
    ["a cap lowered between quote and send: reverted 'swap size', fix = fallback", mid.result?.status === "reverted" && mid.result.fix === "fallback"],
    ...(await end(W)),
  ];
});

scenario("quote key rotated, then zeroed", async () => {
  const W = await world();
  const owner = W.execute(GUARD, [{ contract_address: ADDR.escrow, entry_point: "set_quote_key", calldata: [pub(KEYS.rotated)] }]);
  const before = await W.trade(USERS.a, "buy", 50n * USD, { skipCheck: true, beforeSend: () => { W.execute(COLD, [{ contract_address: ADDR.escrow, entry_point: "set_quote_key", calldata: [pub(KEYS.rotated)] }]); } });
  const mismatch = await W.trade(USERS.a, "buy", 50n * USD);
  W.signKey = KEYS.rotated; W.pinnedKey = pub(KEYS.rotated);
  const rotated = await W.trade(USERS.a, "buy", 50n * USD);
  const zeroed = await W.trade(USERS.b, "buy", 50n * USD, { skipCheck: true, beforeSend: () => { W.execute(GUARD, [A.quoteKeyOffCall(ADDR.escrow)]); } });
  const off = await W.trade(USERS.b, "buy", 50n * USD);
  return [
    ["only the cold address can set a non-zero quote key (the guardian can't)", W.txs.get(owner).status === "reverted"],
    ["a quote signed before the key change reverts 'quote voided' (set_quote_key bumps the epoch), fix = requote", before.result?.status === "reverted" && before.result.fix === "requote" && /quote voided/.test(W.txs.get(before.tx).reason)],
    ["while the server's key isn't the chain's: no quote ('key'), order path offered", mismatch.stage === "quote" && mismatch.answer.reason === "key" && mismatch.answer.lane === "order"],
    ["after the pinned key and the signer are rotated together: fills", rotated.result?.status === "done"],
    ["key zeroed by the guardian mid-flight: reverted 'quote voided' (the zeroing bumps the epoch); the re-quote then falls back", zeroed.result?.status === "reverted" && /quote voided/.test(W.txs.get(zeroed.tx).reason)],
    ["no quote while the key is 0", off.stage === "quote" && off.answer.lane === "order"],
    ...(await end(W)),
  ];
});

scenario("pause: swaps stop, nothing is held, the inventory solver can still withdraw", async () => {
  const W = await world();
  const mid = await W.trade(USERS.a, "sell", E18 / 10n, { skipCheck: true, beforeSend: () => { W.execute(GUARD, [A.pauseCall(ADDR.escrow)]); } });
  const after = await W.trade(USERS.a, "buy", 50n * USD);
  const r = await withdraw(W, ADDR.usdc, 100n * USD).then(() => true, () => false);
  return [
    ["sent while paused: reverted 'swaps are paused', fix = paused", mid.result?.status === "reverted" && mid.result.fix === "paused"],
    ["no quote while paused, lane 'none' with a plain reason", after.stage === "quote" && after.answer.reason === "paused" && after.answer.lane === "none"],
    ["withdraw_inventory still works while paused (nothing trapped)", r],
    ...(await end(W)),
  ];
});

scenario("two users racing for the last inventory", async () => {
  const W = await world({ invTokens: E18 / 5n });
  const a = await W.trade(USERS.a, "buy", 100n * USD);
  const b = await W.trade(USERS.b, "buy", 100n * USD);
  // the same race with the reservation store split (two servers that don't share it): the chain decides
  I.q.resetInstantLimits();
  const W2 = await world({ invTokens: E18 / 5n });
  const d1 = W2.deps("ip1"), d2 = { ...W2.deps("ip2"), store: M.store.memoryFastStore() };
  await d2.store.set(K.watch, { at: W2.t, fastOff: false, buysOff: false, sellsOff: false, tickersOff: [], alarms: [] });
  const q1 = await I.q.instantQuote(d1, { side: "buy", ticker: "SPY", user: USERS.a, amount: String(100n * USD) });
  const q2 = await I.q.instantQuote(d2, { side: "buy", ticker: "SPY", user: USERS.b, amount: String(100n * USD) });
  const send = (u, w) => W2.execute(u, A.swapCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, quote: I.inst.instantOf(w), minOut: I.inst.instantMinOut(I.inst.instantOf(w)), sig: w.sig }));
  const tx1 = send(USERS.a, q1.wire), tx2 = send(USERS.b, q2.wire);
  const r2 = await I.q.instantResult(d2, q2.wire.quoteId, tx2);
  return [
    ["the first user fills", a.result?.status === "done"],
    ["the second is told before signing: inventory, lane 'order'", b.stage === "quote" && b.answer.reason === "inventory" && b.answer.lane === "order"],
    ["split stores: both quoted, the first lands, the second reverts 'inventory too low'", q1.lane === "instant" && q2.lane === "instant" && W2.txs.get(tx1).status === "success" && W2.txs.get(tx2).status === "reverted" && r2.fix === "fallback"],
    ["the split-store world is balanced too", (await end(W2)).every(([, x]) => x)],
    ...(await end(W)),
  ];
});

scenario("stolen quote key: every swap is in band, the loss is bounded by V x w/(1+w); the watchdog kills, voids, zeroes the key and pauses", async () => {
  const W = await world({ invTokens: 40n * E18, invUsdc: 3_000n * USD });
  W.e.limits.set("0x" + BigInt(ADDR.sToken).toString(16), { perSwap: 2n * E18, hourly: 20n * E18 });
  const u0 = { a: usdc(W, USERS.a), b: usdc(W, USERS.b) }, t0 = { a: stk(W, USERS.a), b: stk(W, USERS.b) };
  const { ec } = await import("starknet");
  const thief = (q) => { const s = ec.starkCurve.sign(A.quoteHash(ADDR.escrow, q), KEYS.quote); return W.execute(USERS.thief, A.swapCalls({ escrow: ADDR.escrow, usdc: ADDR.usdc, quote: q, minOut: q.side === 1 ? q.amountOut : 1n, sig: ["0x" + s.r.toString(16), "0x" + s.s.toString(16)] })); };
  const mk = (i, over) => ({ side: 1, user: USERS.thief, token: ADDR.sToken, amountIn: 1_000_000n, amountOut: 2n * E18, maxFeeBps: 100, validFrom: BigInt(W.nowS()), expiry: BigInt(W.nowS() + 30), epoch: W.e.epoch, quoteId: "0x" + (0xbad000 + i).toString(16), ...over });
  const greedy = thief(mk(0)); // 1 USDC for 2 shares: outside the band
  // the best he can do in band: buy at the band's bottom (shares worth more than he pays), for an hour, as fast as the bucket allows
  const band = W.e.bands.get("0x" + BigInt(ADDR.sToken).toString(16));
  let n = 0, paid = 0n, got = 0n;
  for (let i = 1; i < 120; i++) {
    const shares = E18, cost = (shares * band.minPx + E18 - 1n) / E18;
    const tx = thief(mk(i, { amountIn: cost, amountOut: shares }));
    if (W.txs.get(tx).status === "success") { n++; paid += cost; got += shares; }
    W.t += 30_000; if (W.nowS() - band.setAt > 240) { W.priceE6 = W.priceE6; await W.refreshBand(); }
  }
  const lossAtTrue = (got * W.priceE6) / E18 - (paid - (paid * 50n) / 10_000n); // value taken at the true price, less what the inventory received
  const bound = I.inst.stolenKeyBound6({ hourlyUsdc6: W.e.hourlyUsdc, minPx: band.minPx, maxPx: band.maxPx, windows: 2 }) + (W.e.hourlyUsdc * 2n * 50n) / 10_000n;
  const swaps = W.e.events.filter((e) => BigInt(e.keys[2]) === BigInt(USERS.thief)).map((e) => { const s = A.decodeSwapEvent(e, ADDR.escrow); return { quoteId: s.quoteId, ticker: "SPY", side: s.side, usd6: s.usdcIn, tokens: s.tokensOut, tx: "", issued: false, offBps: 150 }; });
  const io = {
    now: () => W.t, store: W.store, tickers: async () => [], escrowUsdc: async () => ({ balance: W.balOf(ADDR.usdc, ADDR.escrow), open: 0n, fees: W.e.fees, inventory: W.inv(ADDR.usdc) }),
    fills: async () => [], lanes: async () => ({ rhsn: true, snrh: true }), configDigest: async () => "d", allowances: async () => [], jobs: async () => [], ledger: async () => [],
    swaps: async () => swaps,
    voidQuotes: async () => W.execute(ADDR.solverSn, [A.voidQuotesCall(ADDR.escrow)]),
    pauseEscrow: async () => W.execute(GUARD, [A.pauseCall(ADDR.escrow)]), quoteKeyOff: async () => W.execute(GUARD, [A.quoteKeyOffCall(ADDR.escrow)]),
  };
  const wr = await M.watch.fastWatchPass(io, M.watch.emptyFastWatchState());
  const later = thief(mk(999, { amountIn: (E18 * band.minPx) / E18 + 1n, amountOut: E18, epoch: 0n }));
  return [
    ["a price outside the band reverts even with the real quote key", W.txs.get(greedy).status === "reverted" && /price below band/.test(W.txs.get(greedy).reason)],
    ["in-band swaps landed only up to the hourly value bucket (at most 2 x 5,000 USDC counted in the hour)", n > 0 && (got * band.maxPx) / E18 <= 2n * W.e.hourlyUsdc + band.maxPx],
    ["the solver side's loss at the true price is within V x w/(1+w) (build notes 9.8)", lossAtTrue <= bound],
    ["the watchdog set the kill switch", !!wr.kill && /never issued/.test(wr.kill)],
    ["it voided, zeroed the key and paused, after the kill switch", wr.actions.filter((a) => a.done).map((a) => a.type).join(",") === "void_quotes,quote_key_off,pause_escrow" && W.e.paused && BigInt(W.e.quoteKey) === 0n && W.e.epoch === 2n],
    ["after that the stolen key moves nothing", W.txs.get(later).status === "reverted"],
    ["other users' wallets were never touched", usdc(W, USERS.a) === u0.a && usdc(W, USERS.b) === u0.b && stk(W, USERS.a) === t0.a && stk(W, USERS.b) === t0.b],
    ...(await end(W)),
  ];
});

scenario("void quotes: every signed quote dies at once, new quotes carry the new epoch", async () => {
  const W = await world();
  const old = await W.trade(USERS.a, "buy", 50n * USD, { skipCheck: true, beforeSend: () => { W.execute(ADDR.solverSn, [A.voidQuotesCall(ADDR.escrow)]); } });
  W.t += 15_000; await W.watchOk();
  const fresh = await W.trade(USERS.a, "buy", 50n * USD);
  const stranger = W.execute(USERS.b, [A.voidQuotesCall(ADDR.escrow)]);
  return [
    ["a quote of the old epoch reverts 'quote voided', fix = requote", old.result?.status === "reverted" && old.result.fix === "requote" && /voided/.test(W.txs.get(old.tx).reason)],
    ["the next quote is signed for epoch 1 and fills", fresh.result?.status === "done" && fresh.wire.quote.epoch === "1"],
    ["nobody but hot or cold can void", W.txs.get(stranger).status === "reverted"],
    ...(await end(W)),
  ];
});

scenario("price band: the band key refreshes it; a stale band stops instant swaps (and quotes) by itself", async () => {
  const W = await world();
  const ok = await W.trade(USERS.a, "buy", 50n * USD);
  W.t += 200_000; await W.watchOk();
  const moved = W.priceE6; W.priceE6 = (moved * 1008n) / 1000n;
  const r1 = await W.refreshBand();
  const after = await W.trade(USERS.b, "buy", 50n * USD);
  await M.store.setKill(W.store, "test", "owner", W.t);
  W.t += 400_000;
  const r2 = await W.refreshBand();
  await M.store.clearKillByOwner(W.store); await W.watchOk();
  const stale = await W.trade(USERS.a, "buy", 50n * USD);
  const sent = await W.trade(USERS.b, "sell", E18 / 10n, { skipCheck: true, beforeSend: () => { W.t += 0; } });
  const cold = W.execute(USERS.thief, [A.bandCall(ADDR.escrow, ADDR.sToken, { minPx: 1n, maxPx: 1n, maxAgeS: 3_600 })]);
  return [
    ["fills inside the band", ok.result?.status === "done"],
    ["the band job (band key) re-centred the band when due", r1.set.includes("SPY") && after.result?.status === "done"],
    ["with the kill switch on the band job sends nothing", r2.set.length === 0],
    ["a stale band: no quote ('band', lane 'order')", stale.stage === "quote" && stale.answer.reason === "band" && stale.answer.lane === "order"],
    ["nobody but the cold address or the band key can set a band", W.txs.get(cold).status === "reverted" && /band setter/.test(W.txs.get(cold).reason)],
    ...(await end(W)),
  ];
});

scenario("restock during swaps: the inventory solver buys through the order path's desk and deposits", async () => {
  const W = await world({ invTokens: E18 });
  const io = W.invIo();
  const p1 = await I.inv.inventoryPass(io);
  const s1 = await W.trade(USERS.a, "buy", 100n * USD);
  const p2 = await I.inv.inventoryPass(io);
  const s2 = await W.trade(USERS.b, "sell", E18 / 10n);
  const p3 = await I.inv.inventoryPass(io);
  const p4 = await I.inv.inventoryPass(io);
  const p5 = await I.inv.inventoryPass(io);
  const jobs = (await W.store.get(K.restock)).v ?? [];
  const value = Number(W.inv(ADDR.sToken)) / 1e18 * Number(W.priceE6) / 1e6;
  return [
    ["a restock started when the inventory fell under its low mark", p1.started.includes("SPY")],
    ["swaps kept filling during the restock", s1.result?.status === "done" && s2.result?.status === "done"],
    ["the restock finished: locked, minted to the solver, deposited", jobs.some((j) => j.state === "DONE") && [p2, p3, p4, p5].some((p) => p.advanced.some((x) => x.endsWith("DONE")))],
    ["the token inventory is back near its target", value > 1_500 && value < 2_500],
    ["only one restock ran", jobs.length === 1],
    ...(await end(W)),
  ];
});

scenario("reference feed stale or missing: no quotes at all, nothing reserved", async () => {
  const W = await world();
  W.refAgeMs = 20_000;
  const stale = await W.trade(USERS.a, "buy", 50n * USD);
  W.refAgeMs = 0; W.refOk = false;
  const none = await W.trade(USERS.a, "sell", E18 / 10n);
  const res = (await W.store.get(K.ires)).v ?? [];
  return [
    ["stale feed: refused 'reference_stale', lane 'none'", stale.stage === "quote" && stale.answer.reason === "reference_stale" && stale.answer.lane === "none"],
    ["no feed: refused 'reference_unavailable'", none.stage === "quote" && none.answer.reason === "reference_unavailable"],
    ["no room was reserved and no quote stored", res.length === 0 && ![...W.store.rows.keys()].some((x) => x.startsWith("snf:iq:") && x !== "snf:iq:global")],
    ...(await end(W)),
  ];
});

scenario("no quoter role or a malformed request: nothing is signed", async () => {
  const W = await world();
  W.role = false;
  const a = await W.trade(USERS.a, "buy", 50n * USD);
  W.role = true;
  const bad = await I.q.instantQuote(W.deps(), { side: "buy", ticker: "SPY", user: "0x" + "f".repeat(64), amount: "5" }).then(() => "answered", (e) => e.status);
  return [
    ["without the role: instant_off, lane 'order'", a.stage === "quote" && a.answer.reason === "instant_off" && a.answer.lane === "order"],
    ["a non-felt user is a 400, never a quote", bad === 400],
    ...(await end(W)),
  ];
});

export const instantScenarios = scenarios;
