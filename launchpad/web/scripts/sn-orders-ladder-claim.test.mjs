// STARKPad trigger orders, 2026-12-14 round: many take-profits AND stop-losses on one position (one ladder per token,
// shares capped at 100% per side across legs added at any time), one sender per fired order (claim -> sent -> receipt),
// a missed limit armed again, a short-gas refusal that keeps the order, the quick presets, one refresh.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const X = await import("../lib/starknet/orderOps.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");

const MAKER = "0x" + "a".repeat(40), TOKEN = "0x" + "b".repeat(40), OTHER = "0x" + "c".repeat(40);
const base = { maker: MAKER, chain: "starknet", token: TOKEN, symbol: "FOO", amount: "100", slippageBps: 300 };
let n = 0;
const leg = (role, p, pct, g = "g1", extra = {}) => Object.assign(newCondition({ ...base, side: "sell", kind: role === "sl" ? "stop" : "limit", limitPrice: p }, 1_000 + n++), { groupId: g, role, sizePct: pct, ...extra });
const inp = (role, p, pct) => ({ ...base, side: "sell", kind: role === "sl" ? "stop" : "limit", role, limitPrice: p, sizePct: pct });
const src = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");

test("REPRO (before): two chart take-profits were two 100% groups; now legs added later join the token's ladder and the cap holds", () => {
  const book = [leg("tp", 2, 50)];
  assert.equal(X.snJoinGroup(book, TOKEN), "g1");
  assert.equal(X.snJoinGroup(book, OTHER), undefined, "another token starts its own ladder");
  assert.equal(X.snShareLeft(book, TOKEN, "tp"), 50);
  assert.equal(X.snShareLeft(book, TOKEN, "sl"), 100);
  assert.equal(X.validateSnGroup([inp("tp", 3, 50)], book), null);
  assert.match(X.validateSnGroup([inp("tp", 3, 60)], book), /Take-profit sizes add up to 110%/);
  // a filled leg still counts: 50% sold, so 50% is free, not 100%
  book[0].status = "done";
  book.push(leg("sl", 0.5, 100));
  assert.equal(X.snShareLeft(book, TOKEN, "tp"), 50);
  assert.match(X.validateSnGroup([inp("tp", 3, 60)], book.filter((o) => o.groupId === "g1")), /110%/);
  // a later take-profit must still sit above the ladder's stop-loss
  assert.match(X.validateSnGroup([inp("tp", 0.4, 50)], book), /above the stop-loss/);
  // the whole ladder closed: the next leg starts fresh at 100%
  book[1].status = "cancelled";
  assert.equal(X.snShareLeft(book, TOKEN, "tp"), 100);
  assert.equal(X.snPresetShare(0), 0);
  assert.equal(X.snPresetShare(50), 50);
  assert.equal(X.snPresetShare(100, 25), 25);
  assert.equal(X.snPresetShare(10, 25), 10);
});

test("at most SN_MAX_GROUP open legs on one token's ladder", () => {
  const book = Array.from({ length: X.SN_MAX_GROUP }, (_, i) => leg("tp", 2 + i, 5));
  assert.match(X.validateSnGroup([inp("tp", 99, 5)], book), /At most 10 open/);
});

test("stop-loss ladder 50 / 50: the first stop sells half and keeps the rest; the second sells all that is left and closes the take-profits", () => {
  const sl1 = leg("sl", 0.8, 50), sl2 = leg("sl", 0.6, 50), tp = leg("tp", 2, 100);
  const book = [sl1, sl2, tp];
  assert.equal(X.tpLivePct(sl1, book), 50);
  let r = X.opConsume(book, sl1.id, 10, { txHash: "0x1", filled: "50" });
  assert.deepEqual(r.cancelled, [], "the second stop and the take-profit stay");
  assert.equal(sl2.status, "armed"); assert.equal(tp.status, "armed");
  assert.equal(X.tpLivePct(sl2, book), 100, "50% of the position = all of what the first stop left");
  assert.equal(X.ocoNeedsBalance(book, sl2.id), false, "50 + 50 = a full exit: no balance read needed");
  r = X.opConsume(book, sl2.id, 11, { txHash: "0x2", filled: "50" });
  assert.deepEqual(r.cancelled, [tp.id]);
  // a stop ladder under 100% (30 + 30): the take-profit stays unless nothing is left
  const a = leg("sl", 0.8, 30, "g2"), b = leg("sl", 0.6, 30, "g2"), t2 = leg("tp", 2, 100, "g2");
  const bk = [a, b, t2];
  X.opConsume(bk, a.id, 10, { txHash: "0x3" });
  assert.equal(X.ocoNeedsBalance(bk, b.id), true);
  assert.deepEqual(X.opConsume(bk, b.id, 11, { txHash: "0x4", left: 5n }).cancelled, []);
  assert.equal(t2.status, "armed");
  // a lone stop-loss keeps its old rule: it closes the group
  const s = leg("sl", 0.8, 100, "g3"), t3 = leg("tp", 2, 50, "g3");
  assert.deepEqual(X.opConsume([s, t3], s.id, 10, { txHash: "0x5" }).cancelled, [t3.id]);
});

test("REPRO (before): history trimmed a filled take-profit away and the next leg mis-sized; a filled leg now stays while its ladder is open", () => {
  const tp1 = leg("tp", 2, 50, "gL"), tp2 = leg("tp", 3, 50, "gL");
  tp1.status = "done";
  const noise = Array.from({ length: 40 }, (_, i) => Object.assign(leg("tp", 9, 10, "old" + i), { status: "cancelled" }));
  const old = (cur) => [...cur.filter((o) => o.status === "armed" || o.status === "triggered"), ...cur.filter((o) => o.status !== "armed" && o.status !== "triggered").slice(-30)];
  assert.equal(X.tpLivePct(tp2, old([tp1, ...noise, tp2])), 50, "the old trim: TP2 would sell 50% of what is left");
  const kept = X.trimBook([tp1, ...noise, tp2], [], 30);
  assert.ok(kept.includes(tp1));
  assert.equal(X.tpLivePct(tp2, kept), 100, "TP2 sells all that is left");
  assert.equal(kept.filter((o) => o.status === "cancelled").length, 30);
  // once the ladder is closed the filled leg ages out like any other
  tp2.status = "done";
  assert.ok(X.trimBook([tp1, tp2, ...noise], [], 30).length <= 30);
});

test("REPRO (before): a second device could send a fired order again (the guard was one browser's localStorage); now one claim, one transaction", () => {
  const o = leg("sl", 0.8, 100, "gC"); o.status = "triggered"; o.triggeredAt = 5;
  const book = [o];
  assert.equal(X.opClaim(book, o.id, "tabA", 1_000).ok, true);
  const b = X.opClaim(book, o.id, "tabB", 2_000);
  assert.deepEqual([b.ok, b.why], [false, "held"]);
  assert.equal(X.opClaim(book, o.id, "tabA", 2_500).ok, true, "the same tab may retry its own unsent claim (double tap after a decline)");
  // an abandoned wallet prompt lapses; a claim with a hash never does
  assert.equal(X.opClaim(book, o.id, "tabB", 2_500 + X.SN_CLAIM_MS).ok, true);
  assert.equal(X.opSent(book, o.id, "tabA", "0xabc", 3_000 + X.SN_CLAIM_MS), null, "tabA lost the claim: its hash is not recorded over tabB's live claim");
  assert.ok(X.opSent(book, o.id, "tabB", "0xdef", 3_000 + X.SN_CLAIM_MS));
  for (const who of ["tabA", "tabB", "tabC"]) assert.equal(X.opClaim(book, o.id, who, 9e12 > o.expiresAt ? o.expiresAt - 1 : 9e12).ok, false, who + " can't send while a transaction is unsettled");
  // only that transaction's revert frees it (from any tab), with the reason kept
  assert.equal(X.opRelease(book, o.id, "tabC", 4_000, { tx: "0x999" }), null);
  assert.ok(X.opRelease(book, o.id, "tabC", 4_000, { tx: "0xDEF", note: "Reverted: slippage. Tap to send again." }));
  assert.equal(o.sending, undefined); assert.match(o.sendNote, /Reverted/);
  assert.equal(X.snOrderState(o).detail, o.sendNote);
  assert.equal(X.opClaim(book, o.id, "tabA", 5_000).ok, true, "a safe retry");
  // consume / cancel / fail clear the claim; a closed order can't be claimed
  X.opConsume(book, o.id, 6_000, { txHash: "0xdef" });
  assert.equal(o.status, "done"); assert.equal(o.sending, undefined);
  assert.equal(X.opClaim(book, o.id, "tabA", 7_000).why, "gone");
});

test("the Sending state is what a person reads while a send is in flight", () => {
  const o = leg("tp", 2, 100, "gS"); o.status = "triggered"; o.expiresAt = Date.now() + 3_600_000;
  X.opClaim([o], o.id, "t", Date.now());
  assert.deepEqual([X.snOrderState(o).label, X.snOrderState(o).detail], ["Sending", "Confirm in your wallet."]);
  X.opSent([o], o.id, "t", "0x1", Date.now());
  assert.equal(X.snOrderState(o).detail, "Sent: waiting for the receipt.");
});

test("REPRO (before): a fired limit the market left sat Triggered until its deadline; now it is armed again and fires on the next crossing", () => {
  const o = newCondition({ ...base, side: "buy", kind: "limit", limitPrice: 1 }, 1_000);
  o.status = "triggered"; o.triggeredAt = 2_000; o.reason = "Price reached your buy limit.";
  const stop = leg("sl", 0.8, 100, "gR"); stop.status = "triggered";
  assert.equal(X.opRearm([stop], stop.id, 3_000), null, "a stop is a market order once hit: never re-armed");
  X.opClaim([o], o.id, "t", 3_000);
  assert.equal(X.opRearm([o], o.id, 3_500), null, "not while a send is in flight");
  X.opRelease([o], o.id, "t", 3_600);
  assert.ok(X.opRearm([o], o.id, 4_000));
  assert.deepEqual([o.status, o.triggeredAt, o.reason], ["armed", undefined, undefined]);
  assert.match(o.sendNote, /watching again/);
});

test("REPRO (before): a stop-loss with too little STRK for gas was closed as Failed; only 'nothing left' closes now", () => {
  const fs = X.snFireSize(Object.assign(leg("sl", 0.8, 100, "gF"), {}), { tokenRaw: 10n ** 20n, strkRaw: 0n, decimals: 18, reserveRaw: 0n, gasRaw: 10n ** 17n });
  assert.equal(fs.ok, false);
  assert.equal(X.snFailCloses(fs.reason), false, fs.reason);
  const none = X.snFireSize(leg("sl", 0.8, 100, "gF"), { tokenRaw: 0n, strkRaw: 10n ** 18n, decimals: 18, reserveRaw: 0n, gasRaw: 10n ** 17n });
  assert.equal(X.snFailCloses(none.reason), true, none.reason);
});

test("presets: +25 / 50 / 100% and -10 / 20 / 30% from the price now", () => {
  assert.deepEqual([...X.SN_TP_PRESETS], [25, 50, 100]);
  assert.deepEqual([...X.SN_SL_PRESETS], [10, 20, 30]);
  assert.equal(X.snPresetPrice("tp", 50, 2), 3);
  assert.ok(Math.abs(X.snPresetPrice("sl", 20, 2) - 1.6) < 1e-12);
  assert.equal(X.snPresetPrice("tp", 50, 0), 0, "no price: nothing to set (the button shows '-')");
});

test("wiring: the server joins the ladder inside the write, the route takes claim / sent / release / rearm, the page claims before the wallet opens", () => {
  const srv = src("lib/server/starknet/conditions.ts");
  assert.match(srv, /snJoinGroup\(cur, orders\[0\]\.token\) \?\? fresh/);
  assert.match(srv, /validateSnGroup\(legs, cur\.filter\(\(o\) => o\.groupId === groupId\)\)/);
  assert.match(srv, /trimBook\(cur, add, HISTORY_KEEP\)/);
  assert.match(srv, /o\.sending\.tx\.toLowerCase\(\) !== fill\.hash\.toLowerCase\(\)\) return \{ result: o \}/, "a consume with another hash can't close an order whose own send is unsettled");
  assert.match(srv, /priceSeenAt\.set\(token, Date\.now\(\)\); else priceMissed\.n\+\+/, "a skipped price read is counted and dated, not silent");
  assert.match(src("app/api/starknet/conditions/route.ts"), /b\.action === "claim" \|\| b\.action === "sent" \|\| b\.action === "release" \|\| b\.action === "rearm"/);
  const card = src("components/starknet/orders/SnOrdersCard.tsx");
  const claim = card.indexOf('sendSnOrder(conn, address, x.id, "claim");'), send = card.indexOf("tx = await executeStarknet(conn, plan.calls);");
  assert.ok(claim > 0 && send > claim, "claim first, wallet after");
  assert.match(card, /sendSnOrder\(conn, address, x\.id, "sent", \{ hash: tx \}\)/);
  assert.match(card, /useEffect\(\(\) => \{ if \(o\.rev > 0\) void bal\.refresh\?\.\(\); \}, \[o\.rev\]\)/, "balances re-read with the order list");
  assert.match(card, /data-quick-preset/); assert.match(card, /min-h-\[44px\]/); assert.match(card, /data-sn-price-late/);
  assert.doesNotMatch(card.slice(card.indexOf("data-sn-quick"), card.indexOf("{shown && (<>")), /[\u{1F300}-\u{1FAFF}—]/u, "no emojis, no em dashes");
  const cli = src("lib/client/starknetConditions.ts");
  assert.match(cli, /tell\(snKey\(maker\), s, me\)/, "one read is handed to every view of the wallet's orders");
});
