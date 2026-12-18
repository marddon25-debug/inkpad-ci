// Opt-in e2e (not in npm test): every Starknet advanced-order type end to end on a local MAINNET FORK, through the
// APP's own code: the orders API route (SNIP-12 session checked by the account's is_valid_signature on the fork), the
// server's KV write path + sharded watcher (tickSnConditions), the fire-time size check (snFireSize, the same function
// the page runs), the curve planner the page posts to, a landed trade, and consume with its hash (the server reads the
// filled amount from the receipt). The price is moved by a second wallet trading the curve.
//   starknet-devnet --seed 0 --port 5813 --host 127.0.0.1 --accounts 8 \
//     --fork-network https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo --fork-block <head-2> \
//     --initial-balance 10000000000000000000000000
//   (cd <empty scratch dir> && NEXT_PUBLIC_LIVE_ORDERS=1 node --conditions=react-server \
//      --import <web>/scripts/sn-server-register.mjs <web>/scripts/starknet-fork-orders.mjs)
// Run it from an EMPTY directory: with no KV configured the server's store is ./.data of the working directory.
import { createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
const RPC = process.env.SN_FORK_RPC || "http://127.0.0.1:5813/rpc";
Object.assign(process.env, { STARKNET_RPC_URL: RPC, COMMUNITY_STARKNET_RPC: RPC, STARKNET_RPC_TIMEOUT_MS: "180000", KV_REST_API_URL: "", KV_REST_API_TOKEN: "", NEXT_PUBLIC_LIVE_ORDERS: "1" });
if (process.cwd().startsWith(WEB)) { console.error("run from an empty scratch directory (the file store is ./.data)"); process.exit(2); }
const execute0 = Account.prototype.execute;
Account.prototype.execute = function (calls, details = {}) { return execute0.call(this, calls, { tip: 0n, ...details }); };

const raw = async (method, params = {}) => { const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
process.env.STARKPAD_FEE_RECIPIENT = accts[7].address;
const CV = await import(`${WEB}/lib/server/starknet/curve.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const S = await import(`${WEB}/lib/server/starknet/conditions.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const SC = await import(`${WEB}/lib/starknet/conditions.ts`);
const X = await import(`${WEB}/lib/starknet/orderOps.ts`);
const ROUTE = await import(`${WEB}/app/api/starknet/conditions/route.ts`);
const provider = new RpcProvider({ nodeUrl: RPC });
const mk = (i, label) => ({ label, addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const creator = mk(0, "creator"), trader = mk(1, "trader"), whale = mk(2, "whale"), empty = mk(3, "empty");
const STRK = C.STRK.address, DEC = 6, E18 = 10n ** 18n;
const RESERVE = 5n * 10n ** 17n, GAS = 15n * 10n ** 16n; // the page's gasReserve.ts numbers
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata.map(String) })));
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", hash: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const results = [];
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? ` - ${x}` : ""}`); return !!ok; };
const u = (r) => BigInt(r[0]) + (BigInt(r[1] ?? 0) << 128n);
const bal = async (tok, who) => u(await R.snCall(tok, "balance_of", [who.addr]));
const dec6 = (r) => X.fromRaw(r, DEC);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the orders API with a real SNIP-12 session per wallet ──────────────────────────────────────────────────
const sessions = new Map();
async function auth(who) {
  if (sessions.has(who.addr)) return sessions.get(who.addr);
  const maker = SC.snKey(who.addr), exp = Date.now() + SC.SN_COND_AUTH_TTL_MS;
  const sig = await who.a.signMessage(SC.snCondAuthTypedData(maker, exp));
  const signature = Array.isArray(sig) ? sig.map((x) => "0x" + BigInt(x).toString(16)) : ["0x" + sig.r.toString(16), "0x" + sig.s.toString(16)];
  const h = Buffer.from(JSON.stringify({ maker, exp, signature })).toString("base64");
  sessions.set(who.addr, h);
  return h;
}
let ipN = 0;
async function api(who, body, method = "POST") {
  const headers = { "x-sn-cond-auth": await auth(who), "content-type": "application/json", "x-real-ip": `10.9.${(ipN >> 8) & 255}.${ipN++ & 255}` };
  const res = method === "POST"
    ? await ROUTE.POST(new Request("http://local/api/starknet/conditions", { method: "POST", headers, body: JSON.stringify({ maker: who.addr, ...body }) }))
    : await ROUTE.GET(new Request(`http://local/api/starknet/conditions?maker=${SC.snKey(who.addr)}`, { headers }));
  const j = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${j.error}`);
  return j;
}
const orderOf = async (who, id) => { const l = await api(who, {}, "GET"); return [...l.open, ...l.history].find((o) => o.id === id); };

// ── launch a curve token, give the trader and the whale a position ─────────────────────────────────────────
check("pad live on the fork at its mainnet address", await CV.curveLive());
const plan = await CV.planCurveLaunch({ creator: creator.addr, name: "Orders Fork", symbol: "ORDR" });
const L = await exec(creator, plan.calls);
check("launch lands", L.ok, L.reason.slice(0, 160));
const token = SC.snKey(plan.token);
const trade = async (who, side, amount, slip = 500) => { const p = await CV.planCurveTrade({ taker: who.addr, token, side, amount, slippageBps: slip }); return exec(who, p.calls); };
check("trader buys 3,000 STRK", (await trade(trader, "buy", "3000")).ok);
check("whale buys 8,000 STRK (to move the price both ways)", (await trade(whale, "buy", "8000")).ok);

/** The watcher's own price (snOrderPrice). A fork read can pass the server's 1.5 s per-tick budget and answer null
 *  for that tick (by design: a slow token never holds the others); the harness asks again until it has one. */
const price = async () => { for (let i = 0; i < 20; i++) { const p = (await S.snOrderPrice(token, 0))?.priceUsd ?? 0; if (p > 0) return p; await sleep(300); } throw new Error("no price after 20 reads"); };
/** The whale trades until the watcher's price crosses `target`. Sized from the curve itself (price = vq / vt on a
 *  constant product: up by f takes vq·(√f − 1) STRK, down by f sells vt·(1/√f − 1) tokens), 5% past it for the fee. */
async function moveTo(target) {
  const up = target > (await price());
  for (let i = 0; i < 12; i++) {
    const p = await price();
    if (up ? p >= target : p <= target) return p;
    const c = (await CV.readCurve(token)).curve;
    const vq = Number(BigInt(c.virtualQuoteReserves)) / 1e18, vt = Number(BigInt(c.virtualTokenReserves)) / 1e6;
    const f = target / p;
    if (f > 1) {
      const strk = Math.max(1, vq * (Math.sqrt(f * 1.012) - 1) * 1.05);
      const r = await trade(whale, "buy", strk.toFixed(4), 1500);
      if (!r.ok) throw new Error(`whale buy: ${r.reason.slice(0, 120)}`);
    } else {
      const toks = BigInt(Math.floor(vt * (1 / Math.sqrt(f * 0.988) - 1) * 1.05 * 1e6));
      const have = await bal(token, whale);
      const r = await trade(whale, "sell", dec6(toks < have ? toks : have), 1500);
      if (!r.ok) throw new Error(`whale sell: ${r.reason.slice(0, 120)}`);
    }
    const q = await price();
    if (up ? q >= target : q <= target) return q;
  }
  throw new Error(`price never reached ${target}`);
}
async function tick() { for (let i = 0; i < 6; i++) { await sleep(450); await S.tickSnConditions(); } }

/** What the page's Execute does: size from the live balance (snFireSize), the curve planner, the wallet, then
 *  consume with the hash (or fail with the reason when there is nothing to trade). */
async function executeOrder(who, o) {
  const fs = X.snFireSize(o, { tokenRaw: await bal(token, who), strkRaw: await bal(STRK, who), decimals: DEC, reserveRaw: RESERVE, gasRaw: GAS });
  if (!fs.ok) { await api(who, { action: "fail", id: o.id, reason: fs.reason }); return { failed: fs.reason }; }
  const r = await trade(who, o.side, fs.amount, o.slippageBps);
  if (!r.ok) throw new Error(`execute ${o.kind}: ${r.reason.slice(0, 160)}`);
  if (o.kind === "dca" && Array.isArray(o.dca?.fills)) await api(who, { action: "fill", id: o.id, hash: r.hash });
  else await api(who, { action: "consume", id: o.id, hash: r.hash });
  return { hash: r.hash, fs };
}
const place = (who, body) => api(who, { action: "place", token, symbol: "ORDR", slippageBps: 500, ...body });
const firedIds = async (who) => (await api(who, {}, "GET")).open.filter((o) => o.status === "triggered").map((o) => o.id);
const row = (type, ok, proof) => { results.push({ type, ok, proof }); console.log(`  -> ${type}: ${ok ? "works" : "BROKEN"} · ${proof}`); };
const short = (h) => (h ? `${h.slice(0, 10)}…` : "-");

async function scenario(name, fn) {
  try { await fn(); } catch (e) { check(`${name} threw`, false, String(e?.message ?? e).slice(0, 220)); row(name, false, String(e?.message ?? e).slice(0, 120)); }
  try { await api(trader, { action: "cancelAll" }); await api(empty, { action: "cancelAll" }); } catch { /* */ }
}

// 1. limit buy (exact STRK)
await scenario("Limit buy", async () => {
  const p0 = await price();
  const o = await place(trader, { side: "buy", kind: "limit", amount: "50", basis: "price", limitPrice: p0 * 0.97, durationMs: 86_400_000 });
  await tick();
  const early = await firedIds(trader);
  await moveTo(p0 * 0.965);
  await tick();
  const fired = await firedIds(trader);
  const t0 = await bal(token, trader);
  const ex = await executeOrder(trader, o);
  const got = (await bal(token, trader)) - t0;
  const after = await orderOf(trader, o.id);
  const ok = check("limit buy: waits, fires on the crossing, buys, closes Filled with its tx and the amount from the receipt",
    !early.includes(o.id) && fired.includes(o.id) && after.status === "done" && after.txHash === ex.hash && X.toRaw(after.filled, DEC) === got && X.snOrderState(after).label === "Filled", `filled ${after.filled}`);
  row("Limit buy", ok, `fired at ${(p0 * 0.965).toPrecision(4)} ≤ ${(p0 * 0.97).toPrecision(4)}, tx ${short(ex.hash)}, got ${after.filled} ORDR`);
});

// 2. limit sell, sized 25% of the position (re-read at fire time)
await scenario("Limit sell (25% of position)", async () => {
  const p0 = await price();
  const o = await place(trader, { side: "sell", kind: "limit", amount: dec6((await bal(token, trader)) / 4n), sizePct: 25, basis: "price", limitPrice: p0 * 1.03, durationMs: 86_400_000 });
  await moveTo(p0 * 1.035);
  await tick();
  const fired = await firedIds(trader);
  const b0 = await bal(token, trader);
  const ex = await executeOrder(trader, o);
  const sold = b0 - (await bal(token, trader));
  const after = await orderOf(trader, o.id);
  const ok = check("limit sell 25%: fires above, sells exactly 25% of what is held at fire time, Filled", fired.includes(o.id) && sold === (b0 * 2500n) / 10_000n && after.status === "done" && X.snOrderState(after).label === "Filled", `sold ${dec6(sold)} of ${dec6(b0)}`);
  row("Limit sell (25% size)", ok, `sold ${dec6(sold)} = 25% of ${dec6(b0)}, tx ${short(ex.hash)}`);
});

// 3. stop (stop-loss, exact amount)
await scenario("Stop sell (exact)", async () => {
  const p0 = await price();
  const o = await place(trader, { side: "sell", kind: "stop", amount: "1000", basis: "price", limitPrice: p0 * 0.97, durationMs: 86_400_000 });
  await moveTo(p0 * 0.965);
  await tick();
  const fired = await firedIds(trader);
  const b0 = await bal(token, trader);
  const ex = await executeOrder(trader, o);
  const sold = b0 - (await bal(token, trader));
  const after = await orderOf(trader, o.id);
  const ok = check("stop sell: fires on the fall, sells exactly the 1,000 asked", fired.includes(o.id) && sold === 1000n * 10n ** 6n && X.snOrderState(after).label === "Filled");
  row("Stop (SL) exact size", ok, `sold 1000 ORDR, tx ${short(ex.hash)}`);
});

// 4. breakout stop buy
await scenario("Stop buy (breakout)", async () => {
  const p0 = await price();
  const o = await place(trader, { side: "buy", kind: "stop", amount: "40", basis: "price", limitPrice: p0 * 1.03, durationMs: 86_400_000 });
  await moveTo(p0 * 1.035);
  await tick();
  const fired = await firedIds(trader);
  const ex = await executeOrder(trader, o);
  const after = await orderOf(trader, o.id);
  const ok = check("stop buy: fires on the breakout, buys 40 STRK worth, Filled", fired.includes(o.id) && Number(after.filled) > 0 && X.snOrderState(after).label === "Filled");
  row("Stop buy (breakout)", ok, `tx ${short(ex.hash)}, got ${after.filled} ORDR`);
});

// 5. trailing stop, 10% of the position
await scenario("Trailing", async () => {
  const p0 = await price();
  const o = await place(trader, { side: "sell", kind: "trailing", amount: dec6((await bal(token, trader)) / 10n), sizePct: 10, trail: 5, durationMs: 86_400_000 });
  await tick();
  const peak = await moveTo(p0 * 1.06);
  await tick();
  const mid = await orderOf(trader, o.id);
  const peakOk = mid.status === "armed" && mid.peak >= p0 * 1.05;
  await moveTo(mid.peak * 0.945);
  await tick();
  const fired = await firedIds(trader);
  const b0 = await bal(token, trader);
  const ex = await executeOrder(trader, o);
  const sold = b0 - (await bal(token, trader));
  const after = await orderOf(trader, o.id);
  const ok = check("trailing 5%: the peak follows the rise, fires 5% under it, sells 10% of the position", peakOk && fired.includes(o.id) && sold === b0 / 10n && X.snOrderState(after).label === "Filled", `peak ${mid.peak.toPrecision(4)} (moved to ${peak.toPrecision(4)})`);
  row("Trailing stop (10% size)", ok, `peak ${mid.peak.toPrecision(4)}, fired ≤ ${(mid.peak * 0.95).toPrecision(4)}, sold ${dec6(sold)}, tx ${short(ex.hash)}`);
});

// 6. % move buy
await scenario("% move", async () => {
  const p0 = await price();
  const o = await place(trader, { side: "buy", kind: "move", amount: "30", movePct: -4, durationMs: 86_400_000 });
  await moveTo(p0 * 0.955);
  await tick();
  const fired = await firedIds(trader);
  const ex = await executeOrder(trader, o);
  const after = await orderOf(trader, o.id);
  const ok = check("% move -4%: measured from the price when placed, fires on the drop, buys", Math.abs(o.refValue / p0 - 1) < 0.01 && fired.includes(o.id) && X.snOrderState(after).label === "Filled");
  row("% move buy", ok, `ref ${o.refValue.toPrecision(4)}, fired at -4%, tx ${short(ex.hash)}`);
});

// 7. TWAP buy: 2 slices 1 minute apart, each landed slice counted from its receipt
await scenario("TWAP", async () => {
  const o = await place(trader, { side: "buy", kind: "dca", amount: "25", dca: { everyMs: 60_000, rounds: 2, twap: true } });
  await tick();
  const due1 = (await api(trader, {}, "GET")).open.find((x) => x.id === o.id);
  const ex1 = await executeOrder(trader, due1);
  const mid = await orderOf(trader, o.id);
  const midState = X.snOrderState(mid);
  await sleep(61_000);
  await tick();
  const due2 = await orderOf(trader, o.id);
  const ex2 = await executeOrder(trader, due2);
  const after = await orderOf(trader, o.id);
  const ok = check("TWAP: slice 1 counted from its receipt (Partly filled, running), slice 2 a minute later, then Filled",
    mid.dca.fills.length === 1 && midState.label === "Partly filled" && after.status === "done" && after.dca.fills.length === 2 && X.snOrderState(after).label === "Filled", `${midState.detail}`);
  row("TWAP (2 slices)", ok, `slice txs ${short(ex1.hash)}, ${short(ex2.hash)}; after slice 1: ${midState.label} (${midState.detail})`);
});

// 8. OCO: TP1 50% + TP2 50% + SL 100% in one group; TP1 fills, then the SL, and TP2 is cancelled
await scenario("OCO + partial TPs", async () => {
  const p0 = await price();
  const pos = await bal(token, trader);
  const leg = (role, kind, lp, pct) => ({ token, symbol: "ORDR", side: "sell", kind, role, sizePct: pct, amount: dec6((pos * BigInt(pct)) / 100n), slippageBps: 500, basis: "price", limitPrice: lp, durationMs: 86_400_000 });
  const g = await api(trader, { action: "placeGroup", legs: [leg("tp", "limit", p0 * 1.05, 50), leg("tp", "limit", p0 * 1.2, 50), leg("sl", "stop", p0 * 0.97, 100)] });
  const [tp1, tp2, sl] = g.orders;
  check("group: 3 legs, one group id, sizes kept", g.orders.length === 3 && new Set(g.orders.map((x) => x.groupId)).size === 1 && tp1.sizePct === 50 && sl.role === "sl");
  await moveTo(p0 * 1.06);
  await tick();
  const f1 = await firedIds(trader);
  const b0 = await bal(token, trader);
  const ex1 = await executeOrder(trader, { ...tp1, ...(await orderOf(trader, tp1.id)) });
  const sold1 = b0 - (await bal(token, trader));
  const s1 = { tp2: (await orderOf(trader, tp2.id)).status, sl: (await orderOf(trader, sl.id)).status };
  check("TP1 fires alone, sells 50% of the position; TP2 and the SL stay armed (partial take-profit)", f1.includes(tp1.id) && !f1.includes(tp2.id) && !f1.includes(sl.id) && sold1 === b0 / 2n && s1.tp2 === "armed" && s1.sl === "armed", `sold ${dec6(sold1)}`);
  await moveTo(p0 * 0.965);
  await tick();
  const f2 = await firedIds(trader);
  const b1 = await bal(token, trader);
  const ex2 = await executeOrder(trader, await orderOf(trader, sl.id));
  const sold2 = b1 - (await bal(token, trader));
  const tp2After = await orderOf(trader, tp2.id);
  check("SL fires, sells 100% of what is LEFT (never more than held), and TP2 is cancelled in the same write (OCO)", f2.includes(sl.id) && sold2 === b1 && tp2After.status === "cancelled" && /OCO/.test(tp2After.cancelReason ?? ""), tp2After.cancelReason);
  await moveTo(p0 * 1.22);
  await tick();
  const f3 = await firedIds(trader);
  const ok = check("price then runs past TP2: nothing fires (it was cancelled)", !f3.length && (await orderOf(trader, tp2.id)).status === "cancelled");
  row("TP + SL together (OCO) + partial TPs", ok, `TP1 sold ${dec6(sold1)} (50%) tx ${short(ex1.hash)}; SL sold the remaining ${dec6(sold2)} tx ${short(ex2.hash)}; TP2 → ${tp2After.cancelReason}`);
});

// 9. partial fill: an exact sell larger than the balance sells what is held and reads "Partly filled"
await scenario("Partial fill", async () => {
  check("trader buys back in", (await trade(trader, "buy", "500")).ok);
  const p0 = await price();
  const held = await bal(token, trader);
  const o = await place(trader, { side: "sell", kind: "limit", amount: dec6(held * 2n), basis: "price", limitPrice: p0 * 1.02, durationMs: 86_400_000 });
  await moveTo(p0 * 1.025);
  await tick();
  const ex = await executeOrder(trader, o);
  const after = await orderOf(trader, o.id);
  const st = X.snOrderState(after);
  const ok = check("exact sell of 2x the balance: sells all that is held, never more; state Partly filled with filled of asked", ex.fs.partial && ex.fs.raw === held && (await bal(token, trader)) === 0n && st.label === "Partly filled", st.detail);
  row("Partly filled", ok, `asked ${dec6(held * 2n)}, held ${dec6(held)}, sold ${after.filled}: ${st.label} (${st.detail}), tx ${short(ex.hash)}`);
});

// 10. cancel: placed → cancelled → price crosses → no fire
await scenario("Cancel", async () => {
  check("trader buys a position", (await trade(trader, "buy", "500")).ok);
  const p0 = await price();
  const o = await place(trader, { side: "sell", kind: "stop", amount: "100", basis: "price", limitPrice: p0 * 0.97, durationMs: 86_400_000 });
  await tick();
  const c = await api(trader, { action: "cancel", id: o.id });
  await moveTo(p0 * 0.95);
  await tick();
  await sleep(1_000);
  await tick();
  const after = await orderOf(trader, o.id);
  const ok = check("placed → cancelled → price crosses → no fire (still Cancelled after more ticks)", c.status === "cancelled" && after.status === "cancelled" && !after.triggeredAt && !(await firedIds(trader)).length);
  row("Cancel (then price crosses)", ok, `cancelled, price went to ${(p0 * 0.95).toPrecision(4)} < trigger ${(p0 * 0.97).toPrecision(4)}, never fired`);
});

// 11. cancel all + 12. edit
await scenario("Cancel all + edit", async () => {
  const p0 = await price();
  const a = await place(trader, { side: "buy", kind: "limit", amount: "10", basis: "price", limitPrice: p0 * 0.98, durationMs: 86_400_000 });
  const b = await place(trader, { side: "buy", kind: "move", amount: "10", movePct: -1.5, durationMs: 86_400_000 });
  const c = await place(trader, { side: "buy", kind: "limit", amount: "10", basis: "price", limitPrice: p0 * 0.8, durationMs: 86_400_000 });
  const ca = await api(trader, { action: "cancelAll", token });
  // edit: a limit buy at -20% moved to -3% (one write: the old order cancelled, the new one placed)
  const d = await place(trader, { side: "buy", kind: "limit", amount: "10", basis: "price", limitPrice: p0 * 0.8, durationMs: 86_400_000 });
  const e = await api(trader, { action: "replace", id: d.id, side: "buy", kind: "limit", amount: "12", basis: "price", limitPrice: p0 * 0.97, durationMs: 86_400_000, token, symbol: "ORDR", slippageBps: 500 });
  await moveTo(p0 * 0.965);
  await tick();
  const fired = await firedIds(trader);
  const old = await orderOf(trader, d.id);
  const ok1 = check("cancel all: 3 open orders cancelled in one call; none fires on the crossing", ca.cancelled.length === 3 && ![a.id, b.id, c.id].some((x) => fired.includes(x)));
  const ok2 = check("edit = cancel + re-place: old order Cancelled (Edited), the new price fires, new amount kept", old.status === "cancelled" && /Edited/.test(old.cancelReason) && fired.includes(e.id) && e.amount === "12");
  await executeOrder(trader, await orderOf(trader, e.id));
  row("Cancel all", ok1, `${ca.cancelled.length} cancelled, 0 fired after the crossing`);
  row("Edit price / amount", ok2, `old -20% → Cancelled (${old.cancelReason}); new -3% x 12 STRK fired`);
});

// 13. failed: an order that fires with nothing to sell closes as Failed with the reason
await scenario("Failed", async () => {
  const p0 = await price();
  const o = await place(empty, { side: "sell", kind: "stop", amount: "100", basis: "price", limitPrice: p0 * 0.98, durationMs: 86_400_000 });
  await moveTo(p0 * 0.975);
  await tick();
  const fired = (await api(empty, {}, "GET")).open.filter((x) => x.status === "triggered").map((x) => x.id);
  const r = await executeOrder(empty, await orderOf(empty, o.id));
  const after = await orderOf(empty, o.id);
  const ok = check("fires with no tokens held: nothing is sent; Failed with the reason", fired.includes(o.id) && r.failed && X.snOrderState(after).label === "Failed" && /Nothing left/.test(after.failReason), after.failReason);
  row("Failed (with reason)", ok, `${after.failReason}`);
});

// 14. recurring (DCA): round 1 is due now
await scenario("Recurring", async () => {
  const o = await place(trader, { side: "buy", kind: "dca", amount: "15", dca: { everyMs: 3_600_000, rounds: 3 } });
  await tick();
  const ex = await executeOrder(trader, await orderOf(trader, o.id));
  const after = await orderOf(trader, o.id);
  const ok = check("recurring buy: round 1 due at once, bought, next round armed an hour out", after.status === "armed" && after.dca.done === 1 && after.dca.nextAt > Date.now() + 3_500_000);
  row("Recurring (DCA)", ok, `round 1/3 tx ${short(ex.hash)}, next in 1 h`);
});

console.log("\n| Order type | Works | Proof (fork) |\n|---|---|---|");
for (const r of results) console.log(`| ${r.type} | ${r.ok ? "works" : "BROKEN"} | ${r.proof} |`);
const pass = out.filter(Boolean).length;
console.log(`\n${pass}/${out.length} checks passed`);
process.exit(pass === out.length ? 0 : 1);
