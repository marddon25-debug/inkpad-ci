// INK's bridge (lib/inkpad/bridge/*). No network: every provider's answer is a recording made on 2026-12-22
// (scripts/fixtures/ink-bridge/). Run: node --experimental-strip-types --test scripts/inkpad-bridge.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const SENT = await import("../lib/inkpad/bridge/sent.ts");
const SIGN = await import("../lib/inkpad/bridge/sign.ts");
const T = await import("../lib/inkpad/bridge/types.ts");

const h = (c) => `0x${String(c).repeat(64).slice(0, 64)}`, a = (c) => `0x${String(c).repeat(40).slice(0, 40)}`;
const ME = a(1), FRIEND = a(2), ZERO = `0x${"0".repeat(40)}`;
const ASK = { from: 8453, coin: ZERO, to: 57073, get: ZERO, amount: 10n ** 16n, owner: ME, recipient: ME };
const FIRST = {
  id: "x", at: "asking", rev: 0, owner: ME, recipient: ME, from: 8453, coin: ZERO, to: 57073, get: ZERO, amount: String(ASK.amount), out: "9990000000000000", least: "9990000000000000",
  by: "across", via: "Across", seconds: 2, target: a(9), ref: null, mark: null, nonce: 7, block: "100", before: null, askedAt: 1_000, sentAt: null, minedAt: null, endedAt: null,
  hash: null, seen: false, paid: false, fill: null, odd: false, refund: null, absent: false, group: null, row: null, tab: "t1",
};

/** Every state that can be reached, and every step between them. */
function walk(first, events, next, same, look) {
  const seen = new Map([[same(first), first]]), line = [first];
  let steps = 0;
  while (line.length) {
    const s = line.shift();
    for (const e of events) {
      const n = next(s, e); steps++;
      look(s, e, n);
      const k = same(n);
      if (!seen.has(k)) { seen.set(k, n); line.push(n); }
      assert.ok(seen.size < 20_000, "the states do not grow without end");
    }
  }
  return { states: [...seen.values()], steps };
}

// ---- 1. a sent transfer ----------------------------------------------------------------------------------------------------
const H1 = h("a"), H2 = h("b"), F = h("f");
const SENT_EVENTS = [
  { t: "hash", hash: H1, now: 2 }, { t: "refused", now: 2 }, { t: "lost" }, { t: "found", hash: H1, now: 3 }, { t: "absent" }, { t: "unsure" }, { t: "letGo", now: 4 },
  { t: "mined", hash: H1, ok: true, now: 5 }, { t: "mined", hash: H1, ok: false, now: 5 }, { t: "mined", hash: H2, ok: true, now: 5 }, { t: "mined", hash: H2, ok: false, now: 5 },
  { t: "replaced", hash: H1, by: H2, now: 6 }, { t: "replaced", hash: h("c"), by: H2, now: 6 },
  { t: "seen" }, { t: "filled", fill: F, odd: false }, { t: "filled", fill: null, odd: false }, { t: "proven", now: 7 }, { t: "expired" }, { t: "refunded", tx: h("e"), now: 8 },
];
const plain = (s) => JSON.stringify({ ...s, rev: 0, sentAt: s.sentAt && 1, minedAt: s.minedAt && 1, endedAt: s.endedAt && 1 });

test("a sent transfer: over every order of events, it is never free to be sent again unless the chain or the person's own no says so", () => {
  const w = walk(FIRST, SENT_EVENTS, SENT.next, plain, (s, e, n) => {
    const where = `${s.at} + ${JSON.stringify(e)} -> ${n.at}`;
    if (s.hash) assert.ok(n.hash, `a transaction number is never lost: ${where}`);
    if (!SENT.free(s) && SENT.free(n)) {
      const chain = (e.t === "mined" && !e.ok && e.hash === s.hash) || e.t === "refunded";
      // (after many minutes without a trace on the chain the person may let go of one that has a number too)
      const person = (!s.hash && e.t === "refused" && (s.at === "asking" || s.at === "unknown")) || (e.t === "letGo" && s.absent && !s.seen && !s.paid && (s.hash ? s.at === "sent" : s.at === "unknown"));
      assert.ok(chain || person, `made free by ${where}`);
    }
    if (n.at === "arrived" && s.at !== "arrived") assert.ok(e.t === "proven" && s.paid && s.hash, `arrived without two witnesses: ${where}`);
    if (s.at === "arrived" || s.at === "refunded") assert.equal(n, s, `an end is an end: ${where}`);
    if (n !== s) assert.equal(n.rev, s.rev + 1, "every change is counted");
    const st = SENT.steps(n);
    if (st.sent) assert.ok(n.minedAt !== null && n.hash, `"Sent" is shown only after a receipt: ${where}`);
    if (st.arrived) assert.equal(n.at, "arrived");
    if (st.seen) assert.ok(st.sent, "seen comes after sent");
  });
  assert.ok(w.states.length > 25 && w.steps > 400, `${w.states.length} states, ${w.steps} steps`);
  for (const at of ["asking", "unknown", "sent", "crossing", "refunding", "arrived", "refunded", "reverted", "dropped"]) assert.ok(w.states.some((s) => s.at === at), `${at} is reached`);
});

test("PAGES-4: a transfer whose receipt could not be read stays under way, keeps its number and holds back the same one", () => {
  let s = SENT.next(FIRST, { t: "hash", hash: H1, now: 2 });
  // (no receipt: nothing is reported, so nothing changes; hours later it is still the same transfer)
  assert.equal(s.at, "sent"); assert.equal(s.hash, H1);
  assert.equal(SENT.free(s), false); assert.equal(SENT.steps(s).sent, false);
  assert.equal(SENT.holding([s], ASK), s, "the same transfer is not made twice");
  assert.equal(SENT.holding([s], { ...ASK, amount: 2n }), undefined, "another amount is another transfer");
  assert.equal(SENT.holding([s], { ...ASK, recipient: FRIEND }), undefined);
  assert.equal(SENT.late(s, s.sentAt + 170_000), false); assert.equal(SENT.late(s, s.sentAt + 181_000), true);
  // the bridge filled it and the payment is there: arrived, although our own receipt never read
  s = SENT.next(SENT.next(s, { t: "filled", fill: F, odd: false }), { t: "proven", now: 9 });
  assert.equal(s.at, "arrived"); assert.deepEqual(SENT.steps(s), { sent: true, seen: true, arrived: true });
  assert.equal(SENT.holding([s], ASK), undefined);
});

test("a wallet that says no leaves nothing; one that says nothing is looked for on the chain before it is let go", () => {
  assert.equal(SENT.next(FIRST, { t: "refused", now: 2 }).at, "dropped");
  const lost = SENT.next(FIRST, { t: "lost" });
  assert.equal(lost.at, "unknown"); assert.equal(SENT.holding([lost], ASK), lost);
  assert.equal(SENT.next(lost, { t: "letGo", now: 3 }), lost, "not before the chain was asked");
  assert.equal(SENT.next(lost, { t: "refused", now: 3 }).at, "dropped", "one question has one answer: a clear no counts, however late");
  const there = SENT.next(lost, { t: "found", hash: H1, now: 3 }); assert.equal(SENT.next(there, { t: "refused", now: 4 }), there, "but not against what stands on the chain");
  const none = SENT.next(lost, { t: "absent" }), again = SENT.next(none, { t: "unsure" });
  assert.equal(SENT.next(again, { t: "letGo", now: 4 }), again, "the last look could not tell: not let go");
  const gone = SENT.next(none, { t: "letGo", now: 4 });
  assert.equal(gone.at, "dropped"); assert.equal(SENT.free(gone), true);
  // it was confirmed after all
  const back = SENT.next(gone, { t: "found", hash: H1, now: 5 });
  assert.equal(back.at, "sent"); assert.equal(back.hash, H1);
});

// ---- 2. from the press to the wallet -------------------------------------------------------------------------------------
const K1 = T.keyOf(ASK), K2 = T.keyOf({ ...ASK, amount: 1n });
const route = (by, key, out, spender = null) => ({ by, via: by, key, out, least: out, seconds: 1, tx: { to: a(9), data: "0x", value: 1n }, spender, gas: null, feeUsd: null, ref: null, mark: null, till: null });
const SHOWN = { out: 1000n, least: 1000n };

test("the ask in one line: any other chain, coin, amount, wallet or recipient is another ask", () => {
  const all = [ASK, { ...ASK, from: 1 }, { ...ASK, to: 10 }, { ...ASK, coin: a(5) }, { ...ASK, get: a(5) }, { ...ASK, amount: 3n }, { ...ASK, owner: FRIEND }, { ...ASK, recipient: FRIEND }];
  assert.equal(new Set(all.map(T.keyOf)).size, all.length);
  assert.equal(T.keyOf({ ...ASK, owner: ME.toUpperCase().replace("0X", "0x") }), K1, "the spelling of an address does not matter");
});

test("the way to the wallet: over every order of events, only a fresh route for this very ask, at most half a percent under what was shown, gets there", () => {
  const events = [
    { t: "press", key: K1, shown: SHOWN }, { t: "press", key: K2, shown: SHOWN },
    { t: "route", route: route("across", K1, 1000n), now: 0 }, { t: "route", route: route("across", K1, 995n), now: 0 }, { t: "route", route: route("across", K1, 994n), now: 0 },
    { t: "route", route: route("relay", K1, 999n, a(8)), now: 0 }, { t: "route", route: route("across", K2, 1000n), now: 0 },
    { t: "route", route: { ...route("relay", K1, 1000n), least: 995n }, now: 0 }, { t: "route", route: { ...route("relay", K1, 1000n), least: 994n }, now: 0 },
    { t: "allowed" }, { t: "approved" }, { t: "passed", now: 100 }, { t: "passed", now: SIGN.FRESH_MS + 1 }, { t: "passed", now: -5 }, { t: "failed", why: "x" }, { t: "nothing", why: "none" },
    { t: "ask", key: K1 }, { t: "ask", key: K2 }, { t: "answered" },
  ];
  const text = (s) => JSON.stringify(s, (_, v) => (typeof v === "bigint" ? String(v) : v));
  const w = walk(SIGN.IDLE, events, SIGN.step, text, (s, e, n) => {
    const where = `${s.at} + ${text(e)} -> ${n.at}`;
    for (const key of [K1, K2]) {
      const r = SIGN.toSign(n, key, 100);
      if (!r) continue;
      assert.equal(r.key, key, where); assert.equal(n.key, key, where);
      assert.ok(r.out >= SIGN.floorOf(n.shown.out) && r.least >= SIGN.floorOf(n.shown.least), `less than what was shown: ${where}`);
      assert.ok(!n.tried.includes(r.by), `one that refused: ${where}`);
      assert.equal(SIGN.toSign(n, key, SIGN.FRESH_MS + 6_000), null, "an old answer is not signed");
    }
    if (n.at === "wallet" && s.at !== "wallet") assert.ok(s.at === "trial" && e.t === "passed" && e.now >= 0 && e.now <= SIGN.FRESH_MS, `into the wallet by ${where}`);
    if (n.at === "fresh" && !["trial", "allow", "fresh"].includes(s.at)) assert.equal(e.t, "press", `started by ${where}`);
    if (e.t === "ask" && e.key !== s.key && s.at !== "wallet") assert.equal(n.at, "idle", "another ask ends the press");
    if (s.at === "wallet" && n.at !== "wallet") assert.ok(e.t === "answered" && n.at === "idle", "the wallet is asked once for a press");
    assert.ok(n.late <= SIGN.ROUNDS && n.tried.length <= 2 && new Set(n.tried).size === n.tried.length, "a press ends: late answers are counted, a bridge that refused is not taken again");
  });
  assert.ok(w.states.some((s) => s.at === "wallet") && w.states.some((s) => s.at === "worse") && w.states.some((s) => s.at === "off"), `${w.states.length} states`);
});

test("a worse price is shown first: 0.5% less passes, more needs one more press, and that press is for the new figure", () => {
  const go = (out) => SIGN.step(SIGN.step(SIGN.IDLE, { t: "press", key: K1, shown: { out: 1000n, least: 990n } }), { t: "route", route: route("across", K1, out), now: 0 });
  assert.equal(go(995n).at, "trial"); assert.equal(go(2000n).at, "trial");
  const w = go(994n);
  assert.equal(w.at, "worse"); assert.equal(w.shown.out, 994n); assert.equal(SIGN.toSign(w, K1, 0), null);
  const again = SIGN.step(SIGN.step(w, { t: "press", key: K1, shown: w.shown }), { t: "route", route: route("across", K1, 994n), now: 0 });
  assert.equal(SIGN.toSign(SIGN.step(again, { t: "passed", now: 5 }), K1, 6).out, 994n);
  // as much is expected, but less is promised: the same rule for the figure that says "at least"
  const vow = (least, shown = { out: 1000n, least: 1000n }) => SIGN.step(SIGN.step(SIGN.IDLE, { t: "press", key: K1, shown }), { t: "route", route: { ...route("relay", K1, 1000n), least }, now: 0 });
  assert.equal(vow(995n).at, "trial"); const l = vow(994n); assert.deepEqual([l.at, l.shown], ["worse", { out: 1000n, least: 994n }]); assert.equal(vow(994n, l.shown).at, "trial", "agreed to");
  assert.deepEqual([[1000n, 994n], [994n, 994n], [1000n, 995n]].map(([out, least]) => SIGN.lessSure({ out, least }, SHOWN)), [true, false, false]);
});

test("after a press that came back with less, the button names the new figure until it is agreed to or the bridges are as good as before", () => {
  const seen = route("across", K1, 1000n), less = route("across", K1, 980n), w = { key: K1, route: less, seen, was: SHOWN }, at = (x, best, key = K1) => { const s = SIGN.standing(x, key, best); return [s.route?.out ?? null, s.was]; };
  assert.deepEqual(at(null, seen), [1000n, null]); assert.deepEqual(at(w, seen), [980n, SHOWN], "the new figure, though the bridges were not asked again yet");
  assert.deepEqual(at(w, route("across", K1, 981n)), [981n, SHOWN], "asked again: still less, so it is still named"); assert.deepEqual(at(w, route("relay", K1, 999n)), [999n, null], "as good as before");
  assert.deepEqual(at({ ...w, was: { out: 980n, least: 980n } }, seen), [980n, null], "agreed to: it stays on the page, the button is the usual one"); assert.deepEqual(at(w, null), [null, null]); assert.deepEqual(at(w, seen, K2), [1000n, null], "another ask");
});

test("PAGES-5: an answer that got old on the way is asked for again, a few times, then the press ends", () => {
  let s = SIGN.step(SIGN.IDLE, { t: "press", key: K1, shown: SHOWN });
  for (let i = 1; i <= SIGN.ROUNDS; i++) {
    s = SIGN.step(s, { t: "route", route: route("across", K1, 1000n), now: 0 });
    s = SIGN.step(s, { t: "passed", now: SIGN.FRESH_MS + 1 });
    assert.equal(s.at, i === SIGN.ROUNDS ? "off" : "fresh");
  }
  assert.equal(SIGN.toSign(s, K1, 0), null);
});

// ---- 3. what the bridges answer -------------------------------------------------------------------------------------------
import { readFileSync } from "node:fs";
const C = await import("../lib/inkpad/bridge/chains.ts");
const { readAcross, acrossUrl } = await import("../lib/inkpad/bridge/across.ts");
const { lookRelay, readRelay, relayBody, orderId } = await import("../lib/inkpad/bridge/relay.ts");
const { readLifi, lifiUrl } = await import("../lib/inkpad/bridge/lifi.ts");
const { ownRoute, ownServes } = await import("../lib/inkpad/bridge/own.ts");
const fix = (n) => JSON.parse(readFileSync(new URL(`./fixtures/ink-bridge/${n}.json`, import.meta.url), "utf8"));
const REC = { across: fix("across"), relay: fix("relay"), lifi: fix("lifi") }, READ = { across: readAcross, relay: readRelay, lifi: readLifi };
const askOf = (x) => ({ ...x.ask, amount: BigInt(x.ask.amount) });
const readOf = (by, n, change = () => {}, askChange = {}) => { const x = structuredClone(REC[by][n]); change(x.body, x); return READ[by]({ ...askOf(x), ...askChange }, x.status, x.body); };
const bare = (addr) => addr.slice(2).toLowerCase();
const said = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
const THIEF = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0";

test("recorded answers: each good one becomes a route for exactly what was asked", () => {
  const want = {
    across: { "base-ink-eth": 9994119031447147n, "ink-base-eth": 9975706871488681n, "base-ink-usdc": 9997145n, "base-usdc-ink-eth": 6436848396181545n, "ink-base-usdc-friend": 9996297n, "eth-ink-usdt": 9997134n, "base-eth-ink-usdc": 15295992n, "eth-weth": 9993703287416693n, "kbtc-eth": 30138478993485632n, dead: 9994181584294839n },
    relay: { "base-ink-eth": 9776313811196324n, "base-ink-usdc-friend": 9778497n, "base-usdc-ink-eth": 6331827511689868n, "ink-kbtc-eth-kbtc": 97657n, dead: 9926071450549307n },
    lifi: { "base-ink-eth": 9969008070194030n, "base-ink-usdc": 9975000n, "usdc-fast": 9972262n, "base-ink-usdc-friend": 24931731n, "ink-weth-avalanche-usdc-friend": 30096952n },
  };
  // (a bridge that is told no more than the number of an order kept elsewhere: whose order that is cannot be seen)
  for (const n of ["ink-base-eth-friend", "ink-kbtc-eth-kbtc"]) assert.equal(readOf("lifi", n).note, "a transaction we do not know", n);
  for (const by of Object.keys(want)) for (const [n, least] of Object.entries(want[by])) {
    const r = readOf(by, n), a0 = askOf(REC[by][n]);
    assert.ok(T.isRoute(r), `${by} ${n}: ${said(r)}`);
    assert.equal(r.least, least, `${by} ${n}`); assert.ok(r.out >= r.least);
    assert.equal(r.key, T.keyOf(a0)); assert.equal(r.tx.value, C.isNative(a0.coin) ? a0.amount : 0n, `${by} ${n} value`);
    const chain = C.chainOf(a0.from), allowed = by === "across" ? [chain.across.pool, ...C.acrossFront(a0.from)] : [chain[by]];
    assert.ok(allowed.some((x) => C.sameAddr(x, r.tx.to)), `${by} ${n} goes to ${r.tx.to}`);
    assert.equal(r.spender === null, C.isNative(a0.coin)); if (r.spender) assert.ok(C.sameAddr(r.spender, r.tx.to));
    assert.ok(r.tx.data.toLowerCase().includes(bare(a0.recipient)) || by === "relay", `${by} ${n}: the recipient stands in the transaction`);
  }
});

test("recorded refusals: too little, too much, no route and busy are told apart", () => {
  assert.equal(readOf("across", "tiny").why, "small"); assert.equal(readOf("relay", "tiny").why, "small");
  assert.deepEqual([readOf("across", "huge").why, readOf("across", "huge").limit], ["large", 11754564689287673379n]); assert.equal(readOf("relay", "huge").why, "large");
  assert.equal(readOf("across", "badtoken").why, "none"); assert.equal(readOf("lifi", "none").why, "none");
  assert.equal(readOf("across", "contract").why, "none", "a contract that cannot take ETH");
  for (const by of ["across", "relay", "lifi"]) for (const status of [0, 408, 429, 500, 502, 503]) assert.equal(READ[by](ASK, status, null).why, "busy", `${by} ${status}`);
  for (const by of ["across", "relay", "lifi"]) for (const body of [null, "x", [], {}, { swapTx: 1, steps: [{}], transactionRequest: "0x" }]) assert.equal(READ[by](ASK, 200, body).why, "bad", `${by} ${JSON.stringify(body)}`);
});

test("PAGES-3: an answer for another chain, coin, amount, wallet or recipient is refused, whatever it says about itself", () => {
  const coin = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  for (const [by, n] of [["across", "base-ink-eth"], ["across", "base-ink-usdc"], ["across", "base-usdc-ink-eth"], ["relay", "base-ink-eth"], ["relay", "base-ink-usdc-friend"], ["lifi", "base-ink-eth"], ["lifi", "base-ink-usdc"]]) {
    const was = askOf(REC[by][n]);
    for (const [what, change] of Object.entries({
      "from another chain": { from: 10 }, "to another chain": { to: 8453 === was.to ? 10 : 130 }, "another amount": { amount: was.amount + 1n }, "less": { amount: was.amount - 1n },
      "another recipient": { recipient: THIEF }, "another coin in": { coin: C.isNative(was.coin) ? coin : C.NATIVE }, "another coin out": { get: C.isNative(was.get) ? "0x2D270e6886d130D724215A266106e6832161EAEd" : C.NATIVE },
    })) {
      const r = readOf(by, n, () => {}, change);
      assert.ok(!T.isRoute(r) && r.why === "bad", `${by} ${n}, ${what}: ${said(r)}`);
    }
    assert.ok(!T.isRoute(readOf(by, n, () => {}, { owner: THIEF })), `${by} ${n}: a refund to another wallet`);
  }
});

test("a tampered transaction is refused: another contract, more money, another recipient, an unknown call", () => {
  const tx = { across: (b) => b.swapTx, relay: (b) => b.steps.at(-1).items[0].data, lifi: (b) => b.transactionRequest };
  for (const [by, n] of [["across", "base-ink-eth"], ["across", "base-ink-usdc"], ["across", "base-usdc-ink-eth"], ["across", "eth-weth"], ["relay", "base-ink-eth"], ["relay", "base-ink-usdc-friend"], ["lifi", "base-ink-eth"], ["lifi", "base-ink-usdc-friend"]]) {
    const was = askOf(REC[by][n]), of = tx[by];
    const cases = {
      "another contract": (b) => { of(b).to = THIEF; },
      "a front contract of another chain": (b) => { of(b).to = "0x8272d7493232835c920fD3a5c1E12a1BAef7D378"; },
      "another chain": (b) => { of(b).chainId = 1; },
      "more ETH": (b) => { of(b).value = String((C.isNative(was.coin) ? was.amount : 0n) + 1n); },
      "a call that is not known": (b) => { of(b).data = `0xa9059cbb${of(b).data.slice(10)}`; },
      "half a transaction": (b) => { const d = of(b).data; of(b).data = d.slice(0, 2 * Math.floor(Math.min(d.length, 400) / 4)); },
      "no transaction": (b) => { of(b).data = "0x"; },
    };
    if (by !== "relay") cases["everybody's address changed to another"] = (b) => { of(b).data = of(b).data.toLowerCase().replaceAll(bare(was.recipient), bare(THIEF)); };
    for (const [what, change] of Object.entries(cases)) {
      const r = readOf(by, n, change);
      assert.ok(!T.isRoute(r) && r.why === "bad", `${by} ${n}: ${what}`);
    }
  }
});

test("Across: the helper on the other chain may only unwrap and hand over to the recipient; anything else in its list is refused", () => {
  const r = readOf("across", "base-usdc-ink-eth"); assert.ok(T.isRoute(r));
  const me = bare(REC.across["base-usdc-ink-eth"].ask.recipient), drain = "ef8738d3";
  // the hand-over to another wallet
  const at = (d) => d.indexOf(drain) + 8 + 64 + 24;
  const swapped = readOf("across", "base-usdc-ink-eth", (b) => { const d = b.swapTx.data.toLowerCase(), i = at(d); assert.equal(d.slice(i, i + 40), me); b.swapTx.data = d.slice(0, i) + bare(THIEF) + d.slice(i + 40); });
  assert.equal(swapped.note, "another recipient");
  // the money is told to go through a contract nobody knows
  const helper = bare("0x0F7Ae28dE1C8532170AD4ee566B5801485c13a0E");
  const other = readOf("across", "base-usdc-ink-eth", (b) => { b.swapTx.data = b.swapTx.data.toLowerCase().replaceAll(helper, bare(THIEF)); });
  assert.equal(other.why, "bad");
  const call = readOf("across", "base-usdc-ink-eth", (b) => { b.swapTx.data = b.swapTx.data.toLowerCase().replace(drain, "095ea7b3"); });
  assert.equal(call.note, "a step we do not know");
  // a swap on the other chain is not provable: another bridge takes it
  assert.equal(readOf("across", "eth-kbtc").why, "bad");
  // a figure far over the least it promises is not shown
  assert.equal(readOf("across", "base-usdc-ink-eth", (b) => { b.expectedOutputAmount = String(BigInt(b.minOutputAmount) * 2n); }).note, "an odd figure");
  assert.equal(readOf("across", "base-ink-eth", (b) => { b.expectedOutputAmount = "99999999999999999999"; }).out, 9994119031447147n, "for a plain deposit the transaction itself says what arrives");
});

test("Relay: the number in the transaction is the hash of the order that names the recipient", () => {
  for (const n of ["base-ink-eth", "base-ink-usdc-friend", "base-usdc-ink-eth", "ink-kbtc-eth-kbtc"]) { const v2 = REC.relay[n].body.protocol.v2; assert.equal(orderId(v2.orderData), v2.orderId, n); }
  const change = (f) => readOf("relay", "base-ink-eth", (b) => f(b.protocol.v2.orderData, b));
  for (const [what, f] of Object.entries({
    "another recipient": (o) => { o.output.payments[0].recipient = THIEF; }, "a lower least": (o) => { o.output.payments[0].minimumAmount = "1"; }, "a call at the end": (o) => { o.output.calls = ["0x00"]; },
    "a fee": (o) => { o.fees = [{ recipientChainId: "base", recipient: THIEF, currencyChainId: "base", currency: C.NATIVE, amount: "5" }]; }, "another chain": (o) => { o.output.chainId = "base"; },
  })) assert.equal(change(f).why, "bad", `${what}, and the number no longer fits`);
  // the same lies with a number that fits them: refused for what they say
  const honest = (f) => change((o, b) => { f(o); const id = orderId(o); b.protocol.v2.orderId = id; const d = b.steps.at(-1).items[0].data; d.data = d.data.slice(0, -64) + id.slice(2); });
  assert.equal(honest((o) => { o.output.payments[0].recipient = THIEF; }).note, "another recipient");
  assert.equal(honest((o) => { o.output.chainId = "base"; }).note, "it goes to another chain");
  assert.equal(honest((o) => { o.inputs[0].refunds[0].recipient = THIEF; }).note, "a refund would go to somebody else");
  assert.equal(honest((o) => { o.fees = [{ recipientChainId: "base", recipient: THIEF, currencyChainId: "base", currency: C.NATIVE, amount: "5" }]; }).note, "a fee we did not ask for");
  assert.equal(readOf("relay", "base-ink-eth", (b) => { b.steps.push(structuredClone(b.steps[0])); }).why, "bad", "two transactions");
});

test("Relay is asked to keep close to its figure: a fifth of a percent for the same kind of coin, one percent for others", async () => {
  const { BRIDGES } = await import("../lib/inkpad/bridge/net.ts"), was = globalThis.fetch, sent = [], of = (id, symbol) => C.chainOf(id).coins.find((c) => c.symbol === symbol).address;
  globalThis.fetch = async (url, init) => { sent.push([String(url), JSON.parse(init.body)]); return { status: 500, json: async () => ({}) }; };
  const relay = BRIDGES.find((b) => b.by === "relay");
  try { for (const x of [ASK, { ...ASK, coin: of(8453, "USDC"), get: of(57073, "USDT0") }, { ...ASK, coin: of(8453, "USDC") }]) { assert.equal((await relay.ask(x)).why, "busy"); assert.equal((await relay.look(x)).why, "busy"); } } finally { globalThis.fetch = was; }
  const q = "https://api.relay.link/quote", p = "https://api.relay.link/price";
  assert.deepEqual(sent.map(([url, b]) => [url, b.slippageTolerance]), [[q, "20"], [p, "20"], [q, "20"], [p, "20"], [q, "100"], [p, "100"]]);
  assert.deepEqual(sent[0][1], sent[1][1], "both are asked about the very same transfer");
});

const PRICE = fix("price"), priced = (n, change = () => {}, askChange = {}) => { const x = structuredClone(PRICE[n]); change(x.body, x); return lookRelay({ ...askOf(x), ...askChange }, x.status, x.body); };
test("Relay's price (recorded 2026-12-24): the figure for exactly this transfer, with nothing in it that could be signed", () => {
  const want = { "base-ink-eth": [9975838663800108n, 9955886986472508n], "base-ink-usdc-friend": [9978284n, 9958328n], "base-usdc-ink-eth": [6482462006160250n, 6469497082147930n], "ink-kbtc-eth-kbtc": [99679n, 99480n], dead: [9975838733988162n, 9955887056520186n] };
  for (const [n, [out, least]] of Object.entries(want)) {
    const r = priced(n), a0 = askOf(PRICE[n]);
    assert.ok(T.isOffer(r) && !T.isRoute(r), `${n}: ${said(r)}`); assert.deepEqual([r.by, r.key, r.out, r.least], ["relay", T.keyOf(a0), out, least], n);
    assert.ok(r.seconds >= 1 && r.feeUsd !== null && r.fuel > 0n, n); assert.equal(r.spender === null, C.isNative(a0.coin), n);
    for (const x of ["tx", "ref", "mark"]) assert.ok(!(x in r), `${n}: no ${x}`);
  }
  assert.equal(priced("tiny").why, "small"); assert.equal(priced("huge").why, "large");
  for (const status of [0, 408, 429, 500, 503]) assert.equal(lookRelay(ASK, status, null).why, "busy", String(status));
  for (const body of [null, "x", [], {}, { details: { currencyIn: 1 } }]) assert.equal(lookRelay(ASK, 200, body).why, "bad", JSON.stringify(body));
  // a figure for something else is no figure
  const usdc = (id) => C.chainOf(id).coins.find((c) => c.symbol === "USDC").address;
  for (const n of Object.keys(want)) {
    const was = askOf(PRICE[n]);
    for (const [what, change] of Object.entries({ "from another chain": { from: 10 }, "to another chain": { to: 130 }, "another amount": { amount: was.amount + 1n }, "another coin in": { coin: C.isNative(was.coin) ? usdc(8453) : C.NATIVE }, "another coin out": { get: C.isNative(was.get) ? usdc(57073) : C.NATIVE }, "another recipient": { recipient: THIEF } })) {
      const r = priced(n, () => {}, change); assert.ok(!T.isOffer(r) && r.why === "bad", `${n}, ${what}: ${said(r)}`);
    }
    const odd = (f) => priced(n, (b) => f(b.details.currencyOut));
    assert.equal(odd((o) => { o.minimumAmount = String(BigInt(o.amount) + 1n); }).note, "an odd figure", "more promised than expected"); assert.equal(odd((o) => { o.minimumAmount = String((BigInt(o.amount) * 9n) / 10n); }).note, "an odd figure", "a promise far under the figure");
    assert.equal(odd((o) => { o.minimumAmount = "0"; }).why, "bad"); assert.equal(odd((o) => { delete o.minimumAmount; }).why, "bad");
  }
});

test("asked too often: the site's own server puts the same question to Relay, and its answer is checked like any other", async () => {
  const { BRIDGES } = await import("../lib/inkpad/bridge/net.ts"), relay = BRIDGES.find((b) => b.by === "relay"), was = globalThis.fetch, rec = REC.relay["base-ink-usdc-friend"], x = askOf(rec);
  const run = async (f, say) => { const sent = []; globalThis.fetch = async (url, init) => { sent.push([String(url), JSON.parse(init.body), init]); const r = say(String(url), sent.length); return { status: r.status, json: async () => r.body }; }; try { return [await f(), sent]; } finally { globalThis.fetch = was; } };
  const mine = (url) => url.endsWith("/api/ink-bridge"), often = { status: 429, body: { message: "Too many requests" } }, site = (body, status = 200) => (url) => (mine(url) ? { status, body } : often);
  const [ok, sent] = await run(() => relay.ask(x), site({ status: 200, body: rec.body }));
  assert.ok(T.isRoute(ok)); assert.equal(ok.out, readOf("relay", "base-ink-usdc-friend").out);
  assert.equal(sent.length, 2); assert.ok(mine(sent[1][0])); assert.deepEqual(sent[1][1], { ...x, amount: String(x.amount) }); assert.equal(sent[1][2].method, "POST");
  // whoever stands in between cannot change who is paid, or how much
  const bent = structuredClone(rec.body); bent.protocol.v2.orderData.output.payments[0].recipient = THIEF; assert.equal((await run(() => relay.ask(x), site({ status: 200, body: bent })))[0].why, "bad");
  assert.equal((await run(() => relay.ask({ ...x, recipient: THIEF }), site({ status: 200, body: rec.body })))[0].why, "bad");
  // the server had no time either, or no words: busy, never "no route". What Relay itself refuses stays refused
  for (const s of [site({ status: 429, body: null }), site({ error: "Too many requests." }, 429), site(null), site({ status: "200", body: rec.body }), site({}, 500)]) assert.equal((await run(() => relay.ask(x), s))[0].why, "busy");
  assert.equal((await run(() => relay.ask(x), site({ status: 400, body: { errorCode: "AMOUNT_TOO_LOW" } })))[0].why, "small");
  const [, once] = await run(() => relay.ask(x), () => ({ status: 200, body: rec.body })); assert.equal(once.length, 1, "the server is asked only then");
  // the price: never through the server, and by the other question once Relay has closed that door
  const [p, one] = await run(() => relay.look(askOf(PRICE["base-ink-eth"])), () => PRICE["base-ink-eth"]); assert.ok(T.isOffer(p) && !T.isRoute(p)); assert.deepEqual(one.map((r) => r[0]), ["https://api.relay.link/price"]);
  assert.equal((await run(() => relay.look(x), () => often))[1].length, 1);
  for (const status of [401, 403, 404, 405, 410]) { const [r, two] = await run(() => relay.look(x), (url) => (url.endsWith("/price") ? { status, body: {} } : { status: 200, body: rec.body })); assert.ok(T.isRoute(r), String(status)); assert.equal(two.length, 2); }
});

test("no fee and no name of ours in any question; the refund goes to the wallet that pays", () => {
  const all = [acrossUrl(ASK), lifiUrl(ASK), JSON.stringify(relayBody(ASK, 50))];
  for (const q of all) assert.doesNotMatch(q, /appFee|integrator|referrer|"?fee"?[=:]/i, q);
  assert.match(all[0], new RegExp(`refundAddress=${ME}.*refundOnOrigin=true`)); assert.match(all[2], new RegExp(`"refundTo":"${ME}"`));
});

test("Ink's own bridge: ETH from Ethereum to Ink only, one for one, to the recipient", () => {
  const a1 = { ...ASK, from: 1, recipient: FRIEND }, r = ownRoute(a1);
  assert.deepEqual([r.out, r.least, r.tx.value, r.tx.to], [a1.amount, a1.amount, a1.amount, "0x88FF1e5b602916615391F55854588EFcBB7663f0"]);
  assert.equal(r.tx.data.slice(0, 10), "0xe11013dd"); assert.equal(r.tx.data.slice(34, 74), bare(FRIEND));
  assert.equal(ownServes(a1), true);
  for (const x of [{ from: 8453 }, { to: 8453 }, { coin: a(5) }, { get: a(5) }, { from: 57073, to: 1 }]) assert.equal(ownServes({ ...a1, ...x }), false, "the way back takes seven days: not offered");
});

test("the table: one side is always Ink, no coin twice, no other product's chain, every logo from this site or a known host", () => {
  assert.equal(C.INK.id, 57073); assert.ok(C.OTHERS.length >= 16);
  assert.equal(new Set(C.CHAINS.map((c) => c.id)).size, C.CHAINS.length);
  for (const id of [5042, 99901, 5042002]) assert.equal(C.chainOf(id), undefined);
  for (const c of C.CHAINS) {
    assert.equal(new Set(c.coins.map((x) => x.address.toLowerCase())).size, c.coins.length, c.name);
    for (const x of c.coins) assert.match(x.logo, /^\/logos\/tokens\/[a-z]+\.svg$|^https:\/\/(assets\.coingecko\.com|static\.debank\.com)\//, `${c.name} ${x.symbol}`);
    assert.ok(c.across || c.relay || c.lifi, `${c.name} has a bridge`); assert.match(c.explorer, /^https:\/\/[a-z0-9.-]+$/);
  }
});

// ---- 4. all bridges at once -----------------------------------------------------------------------------------------------
const R = await import("../lib/inkpad/bridge/race.ts");
const tickle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
/** A clock that is moved by hand, and bridges that answer what they are told to, when they are told to. One written as { look, ask }
 *  has a lighter question for the figure. */
function stage(script, more = {}) {
  let now = 0; const timers = new Set(), asked = [], lifi = { left: 45 };
  const later = (ms, f) => { const t = { at: now + ms, f }; timers.add(t); return () => timers.delete(t); };
  const go = async (ms) => { const end = now + ms; for (;;) { await tickle(); const t = [...timers].filter((x) => x.at <= end).sort((x, y) => x.at - y.at)[0]; if (!t) break; now = Math.max(now, t.at); timers.delete(t); t.f(); } now = end; await tickle(); };
  const put = (by, say0, sign) => (x) => { const key = T.keyOf(x), n = asked.filter((q) => q.by === by).length; asked.push({ by, at: now, key, amount: x.amount, sign }); const say = say0({ ask: x, key, n, now }); return new Promise((yes, no) => { const ms = say?.ms ?? 0; const out = () => (say instanceof Error ? no(say) : yes(say.r ?? say)); if (ms) later(ms, out); else out(); }); };
  const bridges = Object.entries(script).map(([by, f]) => (typeof f === "function" ? { by, serves: () => true, ask: put(by, f, true) } : { by, serves: () => true, ask: put(by, f.ask, true), look: put(by, f.look, false) }));
  const env = { visible: true }, q = new R.Quotes({ bridges, worth: { out: () => null, gas: () => null }, now: () => now, later, visible: () => env.visible, lifiLeft: () => lifi.left, lifiAsked: () => { lifi.left--; }, ...more });
  return { q, go, asked, env, lifi, count: (by) => asked.filter((x) => x.by === by).length, at: () => now };
}
const good = (by, out, over = {}) => ({ key }) => ({ ...route(by, key, out), ...over });
const no = (by, why, over = {}) => ({ key }) => ({ by, why, key, ...over });

test("the first good answer is shown at once, a better one takes its place, and two that are the same do not flicker", async () => {
  const s = stage({ across: ({ key }) => ({ ms: 400, r: route("across", key, 990_000n) }), relay: ({ key, n }) => ({ ms: 900, r: route("relay", key, n ? 995_100n : 995_000n) }) });
  s.q.want(ASK); assert.equal(s.q.get().state, "asking");
  await s.go(800); assert.equal(s.q.get().state, "route"); assert.equal(s.q.get().best.by, "across"); assert.equal(s.q.get().waiting > 0, true);
  await s.go(600); assert.equal(s.q.get().best.by, "relay"); assert.deepEqual(s.q.get().routes.map((r) => r.by), ["relay", "across"]);
  // a hair better is not worth a change
  const t = stage({ across: good("across", 1_000_000n), relay: ({ key }) => ({ ms: 500, r: route("relay", key, 1_000_100n) }) });
  t.q.want(ASK); await t.go(3_000); assert.equal(t.q.get().routes[0].by, "relay"); assert.equal(t.q.get().best.by, "across");
  // the person's own pick is kept, and let go when that bridge has no answer
  t.q.choose("relay"); assert.equal(t.q.get().best.by, "relay"); t.q.choose(null);
});

test("fast ones first: a slow route wins only when it brings clearly more", () => {
  const w = { out: () => null, gas: () => null }, K = T.keyOf(ASK);
  const at = (by, out, seconds) => ({ ...route(by, K, out), seconds });
  assert.deepEqual(R.ranked(ASK, [at("lifi", 9_990_000n, 1080), at("across", 9_970_000n, 5)], w).map((r) => r.by), ["across", "lifi"], "18 minutes for 0.2% more");
  assert.deepEqual(R.ranked(ASK, [at("across", 9_600_000n, 5), at("own", 10_000_000n, 90)], w).map((r) => r.by), ["own", "across"], "90 seconds for 4% more");
  assert.deepEqual(R.ranked(ASK, [at("own", 10_000_000n, 90), at("across", 9_995_000n, 2)], w).map((r) => r.by), ["across", "own"]);
  // with prices, the gas counts; without a price for one of them, nobody's does
  const priced = { out: (_, o) => Number(o) / 1e6, gas: (_, r) => (r.by === "relay" ? 0.01 : 1) };
  assert.equal(R.ranked(ASK, [at("across", 10_000_000n, 2), at("relay", 9_900_000n, 2)], priced)[0].by, "relay");
  assert.equal(R.ranked(ASK, [at("across", 10_000_000n, 2), at("relay", 9_900_000n, 2)], { ...priced, gas: (_, r) => (r.by === "relay" ? null : 1) })[0].by, "across");
});

test("PAGES-6: a bridge that is busy is asked again by itself until it answers; the page says busy and never \"no route\"", async () => {
  const s = stage({ across: ({ key, n }) => (n < 3 ? { by: "across", why: "busy", key } : route("across", key, 5n)), relay: ({ n }) => (n < 9 ? new Error("no net") : null) });
  s.q.want(ASK); await s.go(1_000); assert.equal(s.q.get().state, "busy");
  await s.go(1_500); assert.equal(s.count("across"), 2); assert.equal(s.q.get().state, "busy");
  await s.go(20_000); assert.equal(s.q.get().state, "route"); assert.equal(s.q.get().best.out, 5n);
  // a figure that was good stays up while a bridge is busy
  const t = stage({ across: ({ key, n }) => (n === 0 ? route("across", key, 5n) : { by: "across", why: "busy", key }) });
  t.q.want(ASK); await t.go(30_000); assert.equal(t.q.get().state, "route"); assert.ok(t.count("across") >= 3);
  await t.go(60_000); assert.equal(t.q.get().state, "busy", "but not for ever");
});

test("PAGES-7: a real no is remembered for a minute, over other amounts too, and never sticks", async () => {
  let open = false;
  const s = stage({ across: ({ key }) => (open ? route("across", key, 5n) : { by: "across", why: "none", key }), lifi: ({ key }) => ({ by: "lifi", why: "none", key }) });
  s.q.want(ASK); await s.go(30_000); assert.equal(s.q.get().state, "none"); assert.equal(s.count("lifi"), 1); assert.equal(s.count("across"), 1);
  s.q.want({ ...ASK, amount: 5n }); await s.go(5_000); s.q.want(ASK); await s.go(5_000);
  assert.equal(s.asked.filter((x) => x.key === K1 && x.by === "lifi").length, 1, "going back to the amount asks nothing");
  assert.equal(s.q.get().state, "none");
  open = true; await s.go(60_000); assert.equal(s.q.get().state, "route", "after a minute it is asked again by itself");
  // the person's own "Try again" does not wait
  const t = stage({ across: ({ key, n }) => (n ? route("across", key, 5n) : { by: "across", why: "none", key }) });
  t.q.want(ASK); await t.go(3_000); assert.equal(t.q.get().state, "none"); t.q.again(true); await t.go(10); assert.equal(t.q.get().state, "route");
});

test("an answer that cannot be checked is asked for once more, and never takes a good figure away", async () => {
  const odd = (by, key) => ({ by, why: "bad", key });
  // the first answer is one of those, the second is fine: the page never says "no route", nor is the amount remembered as one without
  const s = stage({ across: ({ key, n }) => (n === 0 ? odd("across", key) : route("across", key, 5n)) }), seen = []; s.q.subscribe(() => seen.push(s.q.get().state));
  s.q.want(ASK); await s.go(1_000); assert.deepEqual([s.q.get().state, s.count("across")], ["route", 2]); assert.ok(!seen.includes("none"), seen.join());
  s.q.want({ ...ASK, amount: 5n }); await s.go(1_000); s.q.want(ASK); await s.go(1_000); assert.equal(s.q.get().state, "route");
  // later on, and twice in a row: the figure stays, the next lap asks again
  const t = stage({ across: ({ key, n }) => (n === 1 || n === 2 ? odd("across", key) : route("across", key, 5n)) });
  t.q.want(ASK); await t.go(13_000); assert.deepEqual([t.q.get().state, t.count("across")], ["route", 3]); await t.go(12_000); assert.deepEqual([t.q.get().state, t.count("across")], ["route", 4]);
  // nothing else any more: the figure goes when its time is over. Never a good one: asked twice, then left alone for a minute, LI.FI once
  const u = stage({ across: ({ key, n }) => (n ? odd("across", key) : route("across", key, 5n)) }); u.q.want(ASK); await u.go(50_000); assert.equal(u.q.get().state, "route"); await u.go(30_000); assert.equal(u.q.get().state, "none");
  const v = stage({ across: ({ key }) => odd("across", key), lifi: ({ key }) => odd("lifi", key) }); v.q.want(ASK); await v.go(50_000); assert.deepEqual([v.q.get().state, v.count("across"), v.count("lifi")], ["none", 2, 1]);
  // the press as well: the second answer is taken, and one that pays somebody else never is
  const w = stage({ across: ({ key, n }) => (n === 1 ? odd("across", key) : route("across", key, 10n)), relay: good("relay", 9n) }); let got;
  w.q.want(ASK); await w.go(500); void w.q.fresh(ASK, []).then((x) => { got = x; }); await w.go(10); assert.equal(got.by, "across");
});

test("typing asks nobody until it stops, LI.FI once for an amount; hidden or signing, nobody is asked", async () => {
  const s = stage({ across: good("across", 8n), lifi: good("lifi", 7n) });
  for (let i = 1n; i <= 8n; i++) { s.q.want({ ...ASK, amount: i }); await s.go(200); }
  assert.equal(s.asked.length, 0); await s.go(2_000);
  assert.deepEqual([s.count("across"), s.count("lifi")], [1, 1]); assert.ok(s.asked.every((x) => x.amount === 8n));
  await s.go(60_000); assert.equal(s.count("across"), 6, "every 12 seconds, the first time too"); assert.equal(s.count("lifi"), 1, "LI.FI is not asked again while another route is shown");
  const n = s.count("across"); s.env.visible = false; await s.go(60_000); assert.equal(s.count("across"), n); s.env.visible = true; s.q.again(false); await s.go(100); assert.equal(s.count("across"), n + 1);
  s.q.pause(true); await s.go(60_000); assert.equal(s.count("across"), n + 1); s.q.pause(false); await s.go(100); assert.equal(s.count("across"), n + 2);
  // its share is nearly used up: kept for asks that have no other route
  const t = stage({ across: good("across", 9n), lifi: good("lifi", 80n) }); t.lifi.left = 20;
  t.q.want(ASK); await t.go(3_000); assert.equal(t.count("lifi"), 0); assert.equal(t.q.get().best.by, "across");
  const u = stage({ across: no("across", "none"), lifi: good("lifi", 80n) }); u.lifi.left = 20;
  u.q.want(ASK); await u.go(3_000); assert.equal(u.q.get().best.by, "lifi");
});

test("a late answer for an earlier amount is nobody's answer, and one that names another ask is refused", async () => {
  const s = stage({ across: ({ key, ask }) => ({ ms: ask.amount === 1n ? 3_000 : 100, r: route("across", key, ask.amount) }) });
  s.q.want({ ...ASK, amount: 1n }); await s.go(500); s.q.want({ ...ASK, amount: 2n }); await s.go(5_000);
  assert.equal(s.q.get().best.out, 2n); assert.equal(s.q.get().key, T.keyOf({ ...ASK, amount: 2n }));
  const t = stage({ across: () => route("across", K2, 9n) }); t.q.want(ASK); await t.go(2_000); assert.equal(t.q.get().best, null);
});

test("too much and too little: the page can say how much would go", async () => {
  const s = stage({ across: no("across", "large", { limit: 11n }), relay: no("relay", "large") }); s.q.want(ASK); await s.go(3_000);
  assert.deepEqual([s.q.get().state, s.q.get().limit], ["large", 11n]);
  const t = stage({ across: no("across", "small"), relay: no("relay", "none") }); t.q.want(ASK); await t.go(3_000); assert.equal(t.q.get().state, "small");
});

test("asked afresh for the press: the shown one first, the next when it says no, a silent one is not waited for alone", async () => {
  const s = stage({ across: ({ key, n }) => (n ? { by: "across", why: "bad", key } : route("across", key, 10n)), relay: good("relay", 9n), lifi: good("lifi", 8n) });
  s.q.want(ASK); await s.go(500); assert.equal(s.q.get().best.by, "across");
  let got; void s.q.fresh(ASK, []).then((x) => { got = x; }); await s.go(10); assert.equal(got.by, "relay");
  void s.q.fresh(ASK, ["relay", "across"]).then((x) => { got = x; }); await s.go(10); assert.equal(got.by, "lifi");
  void s.q.fresh(ASK, ["relay", "across", "lifi"]).then((x) => { got = x; }); await s.go(10); assert.deepEqual(got, []);
  const t = stage({ across: ({ key, n }) => ({ ms: n ? 60_000 : 0, r: route("across", key, 10n) }), relay: good("relay", 9n) });
  t.q.want(ASK); await t.go(500); got = null; void t.q.fresh(ASK, []).then((x) => { got = x; }); await t.go(2_000); assert.equal(got, null); await t.go(1_000); assert.equal(got.by, "relay");
});

const figure = (by, key, out) => { const { tx, ref, mark, till, ...o } = route(by, key, out); return o; };
test("the page runs on Relay's price; what can be signed is asked for only at the press", async () => {
  const s = stage({ relay: { look: ({ key, n }) => figure("relay", key, 9_000_000n + BigInt(n)), ask: ({ key }) => route("relay", key, 9_000_100n) }, across: no("across", "none") });
  s.q.want(ASK); await s.go(120_000);
  const laps = s.asked.filter((x) => x.by === "relay"); assert.ok(laps.length >= 9 && laps.every((x) => !x.sign), `${laps.length} figures in two minutes, none of them the scarce question`);
  assert.deepEqual([s.q.get().state, s.q.get().best.by, "tx" in s.q.get().best], ["route", "relay", false]);
  let got; s.q.pause(true); void s.q.fresh(ASK, []).then((x) => { got = x; }); await s.go(10);
  assert.ok(T.isRoute(got)); assert.equal(got.out, 9_000_100n); assert.deepEqual(s.asked.filter((x) => x.sign && x.by === "relay").length, 1);
  assert.equal(s.q.get().best, got, "what the press was told stands on the page as well");
  // a figure for a line of a list: the light question again
  const n = s.asked.length, other = { ...ASK, amount: ASK.amount + 7n }; void s.q.glance(other, []).then((x) => { got = x; }); await s.go(10); assert.equal(got.key, T.keyOf(other)); assert.ok(!T.isRoute(got)); assert.ok(s.asked.slice(n).every((x) => x.by !== "relay" || !x.sign));
  void s.q.glance(ASK, ["relay"]).then((x) => { got = x; }); await s.go(10); assert.deepEqual(got.map((x) => x.why), ["none"]);
  // a new amount after every key: never the scarce question
  const t = stage({ relay: { look: ({ key }) => figure("relay", key, 5n), ask: () => assert.fail("asked for something to sign while typing") } });
  for (let i = 1n; i <= 30n; i++) { t.q.want({ ...ASK, amount: ASK.amount + i }); await t.go(500); assert.equal(t.q.get().state, "route"); }
});

test("a press on a pair that only a busy bridge carries: it is waited for, for as long as the press stands", async () => {
  const busy = (till) => ({ look: ({ key }) => figure("relay", key, 100n), ask: ({ key, now }) => (now < till ? { by: "relay", why: "busy", key } : route("relay", key, 100n)) });
  const press = async (till, over = {}) => {
    const s = stage({ relay: busy(till), across: no("across", "none"), lifi: no("lifi", "none") }), w = { on: true, said: 0 }; let got;
    s.q.want(ASK); await s.go(500); s.q.pause(true);
    void s.q.fresh(ASK, [], undefined, { still: () => w.on, busy: () => { w.said++; } }).then((x) => { got = x; });
    return Object.assign(s, { w, got: () => got, signed: () => s.asked.filter((x) => x.by === "relay" && x.sign).length }, over);
  };
  const a1 = await press(12_000); await a1.go(100); assert.equal(a1.got(), undefined); assert.equal(a1.w.said, 1, "the page is told that it waits"); await a1.go(25_000); assert.ok(T.isRoute(a1.got())); assert.equal(a1.signed(), 4, "at 0, 3, 9 and 19 seconds");
  // others are asked with the first question only: they have said no
  assert.equal(a1.asked.filter((x) => x.by === "across" && x.at > 1_000).length, 0);
  // it stays busy: the press ends by itself after a minute, and says what it was
  const b = await press(Infinity), sum = R.PRESS_MS.reduce((x, y) => x + y, 0); await b.go(sum - 100); assert.equal(b.got(), undefined); await b.go(200); assert.equal(b.got().find((x) => x.by === "relay").why, "busy"); assert.equal(b.signed(), 1 + R.PRESS_MS.length); assert.ok(sum >= 45_000 && sum <= 65_000);
  // the person changed the amount, or stopped waiting: nothing is asked any more
  const c = await press(Infinity); await c.go(4_000); const n = c.signed(); c.w.on = false; await c.go(60_000); assert.equal(c.signed(), n); assert.equal(c.got().find((x) => x.by === "relay").why, "busy");
  // nobody waits where every bridge said no, or where nobody watches over the press (a list's figures)
  const d = stage({ relay: no("relay", "none"), across: no("across", "small") }); let got; void d.q.fresh(ASK, [], undefined, { still: () => true, busy: () => assert.fail("nothing to wait for") }).then((x) => { got = x; }); await d.go(10); assert.deepEqual(got.map((x) => x.why), ["small", "none"]);
  const e = stage({ relay: busy(Infinity) }); got = undefined; void e.q.fresh(ASK, []).then((x) => { got = x; }); await e.go(10); assert.equal(got[0].why, "busy");
  // while one is busy another one that takes it goes first
  const f = stage({ relay: busy(Infinity), across: good("across", 90n) }); void f.q.fresh(ASK, [], undefined, { still: () => true, busy: () => assert.fail("not needed") }).then((x) => { got = x; }); await f.go(10); assert.equal(got.by, "across");
});

// ---- 5. following it until it is there ---------------------------------------------------------------------------------------
const FOL = await import("../lib/inkpad/bridge/follow.ts");
const REAL = fix("receipts"), SAID = fix("status");
const BASE_POOL = C.chainOf(8453).across.pool, INK_POOL = C.INK.across.pool;
const T0 = 1_000_000;
const sentOne = (over = {}) => ({ ...FIRST, at: "sent", hash: H1, askedAt: T0, sentAt: T0, target: C.ACROSS_FRONT[0], mark: `0x${"0a".repeat(8)}`, ...over });
/** Eyes that see nothing, except what a test lets them see. */
const eyes = (over = {}) => ({ now: () => T0 + 30_000, receipt: async () => null, known: async () => null, count: async () => null, height: async () => null, logs: async () => null, balance: async () => null, status: async () => ({ status: 0, body: null }), ...over });
const run = async (s, e) => (await FOL.look(s, eyes(e))).reduce(SENT.next, s);

test("a bridge's word counts only for this very transfer: hash and both chains are compared", () => {
  const f = SAID["across-filled"].body, s = sentOne({ from: 1, to: 57073, hash: f.depositTxHash });
  assert.deepEqual(FOL.heard(s, SAID["across-filled"]), { t: "filled", fill: f.fillTx, odd: false });
  for (const over of [{ hash: H2 }, { from: 8453 }, { to: 8453 }, { hash: null }]) assert.equal(FOL.heard({ ...s, ...over }, SAID["across-filled"]), null, JSON.stringify(over));
  assert.equal(FOL.heard(s, SAID["across-unknown"]), null, "not found is not a no");
  const w = SAID["across-swap"].body; assert.equal(FOL.heard(sentOne({ hash: w.depositTxHash }), SAID["across-swap"]).t, "filled");
  assert.equal(FOL.heard(sentOne({ hash: w.depositTxHash }), { status: 200, body: { ...w, actionsSucceeded: false } }).odd, true);
  assert.equal(FOL.heard(sentOne({ hash: w.depositTxHash }), { status: 200, body: { ...w, status: "expired" } }).t, "expired");
  assert.equal(FOL.heard(sentOne({ hash: w.depositTxHash }), { status: 200, body: { ...w, status: "refunded", depositRefundTxHash: H2 } }).tx, H2);
  const l = SAID["lifi-done"].body, ls = sentOne({ by: "lifi", from: 57073, to: 8453, hash: l.sending.txHash });
  assert.deepEqual(FOL.heard(ls, SAID["lifi-done"]), { t: "filled", fill: l.receiving.txHash, odd: false, came: { chain: 8453, coin: l.receiving.token.address, units: l.receiving.amount } });
  assert.equal(FOL.heard({ ...ls, to: 1 }, SAID["lifi-done"]), null);
  assert.equal(FOL.heard(ls, SAID["lifi-somebody-else"]), null, "LI.FI answered a made-up number with somebody else's transfer");
  assert.equal(FOL.heard(ls, SAID["lifi-none"]), null);
  const rs = sentOne({ by: "relay", ref: h(7) });
  assert.equal(FOL.heard(rs, SAID["relay-waiting"]), null); assert.equal(FOL.heard(rs, SAID["relay-unknown"]), null);
  const ok = { status: 200, body: { status: "success", inTxHashes: [H1], txHashes: [H2], destinationChainId: 57073 } };
  assert.equal(FOL.heard(rs, ok).fill, H2); assert.equal(FOL.heard({ ...rs, hash: H2 }, ok), null); assert.equal(FOL.heard({ ...rs, to: 8453 }, ok), null);
  assert.equal(FOL.heard(rs, { status: 200, body: { status: "failure", inTxHashes: [H1] } }).t, "seen", "a failure there is not the end: it is paid back or tried again");
  assert.equal(FOL.heard(rs, { status: 200, body: { status: "refund", inTxHashes: [H1], txHashes: [H2] } }).t, "refunded");
});

test("Ink's own bridge: the payment on Ink is known from the receipt on Ethereum (three real ones)", async () => {
  for (const o of REAL.own) assert.equal(FOL.inkSide(o.l1), o.ink);
  const o = REAL.own[1], other = structuredClone(o.l1); other.logs.find((l) => l.topics[0].startsWith("0xb3813568")).data = other.logs[0].data;
  assert.notEqual(FOL.inkSide(other), o.ink); assert.equal(FOL.inkSide({ ...o.l1, logs: [] }), null);
  const s = sentOne({ by: "own", from: 1, hash: o.l1.hash, target: C.OWN_BRIDGE.door, mark: null });
  const l1 = async (chain, hash) => (chain === 1 && hash === o.l1.hash ? o.l1 : null);
  const mid = await run(s, { receipt: l1 }); assert.equal(mid.at, "crossing"); assert.equal(mid.seen, true);
  assert.equal((await run(mid, { receipt: l1 })).at, "crossing", "not before Ink has it");
  const l2 = (topic) => async (chain, hash) => (await l1(chain, hash)) ?? (chain === 57073 && hash === o.ink ? { ok: true, logs: [{ address: "0x4200000000000000000000000000000000000007", topics: [topic, h(1)], data: "0x" }], blockHash: H1 } : null);
  const end = await run(mid, { receipt: l2("0x4641df4a962071e12719d8c8c8e5ac7fc4d97b927346a3d7a335b1f7517e133c") });
  assert.equal(end.at, "arrived"); assert.equal(end.fill, o.ink);
});

test("PAGES-4: whatever cannot be read, a sent transfer stays under way; only the chain says that it failed", async () => {
  const s = sentOne();
  for (const age of [1e3, 2e5, 1e7, 1e9]) assert.deepEqual(await FOL.look(s, eyes({ now: () => T0 + age })), [], `${age} ms without an answer`);
  const lost = { known: async () => false, count: async () => 7 };
  assert.deepEqual(await FOL.look(s, eyes({ ...lost, now: () => T0 + 5e5 })), [], "no node knows it, but nothing took its place");
  const odd = await run(s, { ...lost, now: () => T0 + 1e7 }); assert.deepEqual([odd.at, odd.absent, SENT.free(odd)], ["sent", true, false], "after ten minutes the page says so, and asks the person");
  const bad = await run(s, { receipt: async () => ({ ok: false, logs: [], blockHash: H1 }) }); assert.equal(bad.at, "reverted"); assert.equal(SENT.free(bad), true);
  const good = await run(s, { receipt: async (c) => (c === 8453 ? { ok: true, logs: [], blockHash: H1 } : null) }); assert.equal(good.at, "crossing"); assert.equal(SENT.free(good), false);
});

test("arrived: only with the bridge's word and the payment seen on the other chain", async () => {
  const b = { ...SAID["across-swap"].body, depositTxHash: H1, depositTxnRef: H1, fillTx: F, fillTxnRef: F }, s = sentOne({ at: "crossing", minedAt: T0 });
  const status = async () => ({ status: 200, body: b });
  const there = (logs, ok = true) => async (c, hash) => (c === 57073 && hash === F ? { ok, logs, blockHash: H1 } : null);
  const paid = await run(s, { status }); assert.deepEqual([paid.at, paid.paid, SENT.steps(paid).arrived], ["crossing", true, false]);
  assert.equal((await run(paid, { status, receipt: there([], true) })).at, "crossing", "a transaction without Across's own contract in it is no payment");
  assert.equal((await run(paid, { status, receipt: there([{ address: INK_POOL, topics: [], data: "0x" }], false) })).at, "crossing", "nor one that failed");
  assert.equal((await run(paid, { status, receipt: there([{ address: INK_POOL, topics: [], data: "0x" }]) })).at, "arrived");
  // the payment it named first never shows (another took its place): it is asked again, and the next one counts
  const G = h("9"), other = async (c, hash) => (c === 57073 && hash === G ? { ok: true, logs: [{ address: INK_POOL, topics: [], data: "0x" }], blockHash: H1 } : null);
  const wait = await run(paid, { status, receipt: other }); assert.deepEqual([wait.at, wait.fill], ["crossing", F]);
  const moved = await run(wait, { status: async () => ({ status: 200, body: { ...b, fillTx: G, fillTxnRef: G } }), receipt: other }); assert.deepEqual([moved.at, moved.fill], ["arrived", G]);
  // the payment stands there but the bridge has not said a word
  assert.equal((await run(s, { receipt: there([{ address: INK_POOL, topics: [], data: "0x" }]) })).at, "crossing");
  // a bridge that does not name its transaction: what the recipient holds has to have grown by the least that was promised
  const r = sentOne({ by: "relay", at: "crossing", minedAt: T0, ref: h(7), before: "100", least: "50" }), said = async () => ({ status: 200, body: { status: "success", inTxHashes: [H1] } });
  assert.equal((await run(r, { status: said, balance: async () => 149n })).at, "crossing"); assert.equal((await run(r, { status: said, balance: async () => 150n })).at, "arrived");
  assert.equal((await run(r, { balance: async () => 10_000n })).at, "crossing", "money that came from elsewhere proves nothing");
});

test("Across's server is down: its contract on the other chain says it as well (a real deposit and its real payment)", async () => {
  const d = REAL.acrossDeposit, f = REAL.acrossFill, s = sentOne({ from: 1, at: "crossing", minedAt: T0, hash: d.hash });
  const asked = [];
  const e = { receipt: async (c, hash) => (c === 1 && hash === d.hash ? d : c === 57073 && hash === f.hash ? f : null), height: async () => 100_000n, logs: async (c, at, from, to, topics) => { asked.push({ c, at, from, to, topics }); return f.logs.filter((l) => topics.every((t, i) => l.topics[i].toLowerCase() === t.toLowerCase())); } };
  assert.equal((await run(s, { ...e, status: async () => ({ status: 503, body: null }) })).at, "arrived");
  assert.equal(asked[0].c, 57073); assert.ok(C.sameAddr(asked[0].at, INK_POOL)); assert.ok(asked[0].to - asked[0].from <= 1000n);
  asked.length = 0; assert.equal((await run(s, { ...e, status: async () => SAID["across-unknown"] })).at, "crossing"); assert.equal(asked.length, 0, "while its server answers, the chain is not searched");
});

test("a wallet that gave no answer: looked for by the mark only this transfer has, let go only when the chain has nothing", async () => {
  const d = REAL.acrossDeposit.logs.find((l) => l.topics[0].startsWith("0x32ed1a40")), w = (i) => d.data.slice(2 + i * 64, 2 + (i + 1) * 64);
  const owner = `0x${d.topics[3].slice(-40)}`, mark = `0x${w(4).slice(-8)}${w(5).slice(-8)}`;
  const made = { from: 1, to: 57073, owner, mark, target: C.ACROSS_FRONT[0], recipient: `0x${w(7).slice(-40)}`, amount: String(BigInt(`0x${w(2)}`)), out: String(BigInt(`0x${w(3)}`)), least: String(BigInt(`0x${w(3)}`)) };
  const s = { ...FIRST, ...made, at: "unknown", block: "1000", nonce: 7, askedAt: T0 - 60_000 };
  assert.equal(FOL.isOurs(s, d), true, "the real log, found by its two times");
  assert.equal(FOL.isOurs({ ...s, mark: `0x${"0b".repeat(8)}` }, d), false); assert.equal(FOL.isOurs({ ...s, owner: ME }, d), false); assert.equal(FOL.isOurs({ ...s, from: 8453 }, d), false, "another chain's contract");
  const all = { count: async () => 8, height: async () => 4_000n };
  const found = await run(s, { ...all, logs: async (c, at, from, to) => (from <= 2_000n && to >= 2_000n ? [d] : []) }); assert.equal(found.at, "sent"); assert.equal(found.hash, d.transactionHash);
  assert.equal((await run(s, { ...all, logs: async () => [] })).absent, true);
  assert.equal((await run(s, { ...all, height: async () => 14_000n, logs: async (c, at, from) => (from > 2_000n ? null : []) })).absent, false, "one part did not read: nothing is said");
  assert.equal((await run(s, { ...all, count: async () => null, logs: async () => null })).absent, false);
  assert.equal((await run(s, { count: async () => 7 })).absent, true, "this wallet has sent nothing since");
  assert.equal((await run(s, { count: async () => 7, now: () => T0 - 5_000 })).absent, false, "not in the first minute (Ethereum)");
  assert.equal((await run({ ...s, absent: true }, { count: async () => 8, height: async () => null })).absent, false, "a look that cannot tell takes it back");
  assert.equal((await run({ ...s, nonce: null }, { count: async () => 7 })).absent, false);
  // Relay and LI.FI write their number into the chain's log; Ink's own bridge its amount and both addresses
  const lr = REAL.lifiRelay.logs, li = lr.find((l) => l.topics[0].startsWith("0xcba69f43")), id = `0x${li.data.slice(2 + 64, 2 + 128)}`;
  assert.equal(FOL.isOurs({ ...s, by: "lifi", from: 57073, target: li.address, mark: id }, li), true); assert.equal(FOL.isOurs({ ...s, by: "lifi", from: 57073, target: li.address, mark: H2 }, li), false);
  const box = lr.find((l) => l.topics[0].startsWith("0x80320665")), order = `0x${box.data.slice(-64)}`;
  assert.equal(FOL.isOurs({ ...s, by: "relay", from: 57073, target: box.address, mark: order }, box), true); assert.equal(FOL.isOurs({ ...s, by: "relay", from: 57073, target: box.address, mark: null }, box), false);
  const o = REAL.own[1].l1.logs.find((l) => l.topics[0].startsWith("0x2849b430")), os = { ...s, by: "own", from: 1, target: C.OWN_BRIDGE.door, mark: null, owner: `0x${o.topics[1].slice(-40)}`, recipient: `0x${o.topics[2].slice(-40)}`, amount: String(BigInt(`0x${o.data.slice(2, 66)}`)) };
  assert.equal(FOL.isOurs(os, o), true); assert.equal(FOL.isOurs({ ...os, amount: "1" }, o), false); assert.equal(FOL.isOurs({ ...os, recipient: FRIEND }, o), false);
});

test("a higher fee or a cancel in the wallet: the new number is followed; one that was cancelled is free when the person says so, never by itself", async () => {
  const s = sentOne({ from: 1, hash: H1, nonce: 7, block: "1000" }), d = REAL.acrossDeposit.logs.find((l) => l.topics[0].startsWith("0x32ed1a40")), w = (i) => d.data.slice(2 + i * 64, 2 + (i + 1) * 64);
  const mine = { ...s, to: 57073, owner: `0x${d.topics[3].slice(-40)}`, mark: `0x${w(4).slice(-8)}${w(5).slice(-8)}`, recipient: `0x${w(7).slice(-40)}`, amount: String(BigInt(`0x${w(2)}`)), out: String(BigInt(`0x${w(3)}`)), least: String(BigInt(`0x${w(3)}`)) };
  const gone = { known: async () => false, count: async () => 8, height: async () => 1_500n, now: () => T0 + 4 * 60_000 };
  const moved = await run(mine, { ...gone, logs: async () => [d] }); assert.equal(moved.hash, d.transactionHash); assert.equal(moved.at, "sent");
  assert.equal((await run(mine, { ...gone, logs: async () => [] })).at, "sent"); assert.equal((await run(mine, { ...gone, logs: async () => null, now: () => T0 + 1e8 })).at, "sent");
  // (the wallet's count went up, and nothing of ours is there: it was cancelled, or it still waits behind another one)
  const off = await run(mine, { ...gone, logs: async () => [], now: () => T0 + 31 * 60_000 }); assert.deepEqual([off.at, off.absent, off.hash], ["sent", true, H1]); assert.equal(SENT.free(off), false);
  const said = SENT.next(off, { t: "letGo", now: T0 + 32 * 60_000 }); assert.equal(said.at, "dropped"); assert.equal(SENT.next(said, { t: "mined", hash: H1, ok: true, now: T0 + 33 * 60_000 }).at, "crossing", "and if it does land after all, the page says so");
});

test("over 4,000 made-up lives with readers that fail at random: never free while the money left, never arrived before it was paid", async () => {
  let x = 12345; const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const ends = {};
  for (let i = 0; i < 4_000; i++) {
    // the truth: when it is mined, whether it fails there, when it is paid out or paid back
    const sentIt = rnd() < 0.8, fails = rnd() < 0.15, minedAt = T0 + rnd() * 2e5, paidAt = fails || rnd() < 0.2 ? Infinity : minedAt + rnd() * 4e5, backAt = !fails && paidAt === Infinity ? minedAt + 6e5 : Infinity;
    let now = T0 + 1_000, s = { ...FIRST, askedAt: T0, block: "1000", mark: `0x${"0a".repeat(8)}`, target: C.ACROSS_FRONT[0] };
    // (some wallets answer, some do not)
    s = SENT.next(s, sentIt && rnd() < 0.6 ? { t: "hash", hash: H1, now } : { t: "lost" });
    const w = (x) => x.toString(16).padStart(64, "0"), eth = BigInt(C.chainOf(8453).wrapped), mark = BigInt("0x0a0a0a0a");
    const mine = { address: BASE_POOL, topics: ["0x32ed1a409ef04c7b0227189c3a103dc5ac10e775a15b785dcc510201f7c25ad3", `0x${w(57073n)}`, h(2), `0x${w(BigInt(ME))}`], data: `0x${[eth, eth, BigInt(s.amount), BigInt(s.out), mark, mark, 0n, BigInt(ME), 0n, 320n, 0n].map(w).join("")}`, transactionHash: H1 };
    const flaky = (v) => (rnd() < 0.3 ? null : v), isMined = () => sentIt && now >= minedAt;
    const e = eyes({ now: () => now, receipt: async (c, hash) => flaky(c === 8453 ? (isMined() && hash === H1 ? { ok: !fails, logs: [mine], blockHash: H1 } : null) : now >= paidAt && hash === F ? { ok: true, logs: [{ address: INK_POOL, topics: [], data: "0x" }], blockHash: H1 } : null),
      known: async () => flaky(sentIt), count: async () => flaky(sentIt ? 8 : 7), height: async () => flaky(3_000n), logs: async (c) => flaky(c === 8453 && isMined() && !fails ? [mine] : []),
      status: async () => (rnd() < 0.4 ? { status: 0, body: null } : !isMined() || fails ? SAID["across-unknown"] : { status: 200, body: { originChainId: 8453, destinationChainId: 57073, depositTxHash: H1, status: now >= paidAt ? "filled" : now >= backAt ? "refunded" : "pending", fillTx: now >= paidAt ? F : null } }) });
    for (let k = 0; k < 260 && !SENT.settled(s); k++) {
      now += FOL.pace(s, now) ?? 60_000;
      for (const ev of await FOL.look(s, e)) { s = SENT.next(s, ev); if (ev.t === "absent") assert.ok(!isMined() || fails, `life ${i}: "not on the chain", and it is`); }
      if (SENT.free(s)) assert.ok(fails && isMined() || now >= backAt, `life ${i}: free although the money left (${s.at})`);
      if (s.at === "arrived") assert.ok(now >= paidAt, `life ${i}: arrived before it was paid`);
      // (a person who never confirmed it says so)
      if (s.absent && !sentIt && rnd() < 0.2) { s = SENT.next(s, { t: "letGo", now }); assert.equal(s.at, "dropped"); break; }
    }
    ends[s.at] = (ends[s.at] ?? 0) + 1;
  }
  assert.ok(ends.arrived > 1_500 && ends.reverted > 100 && ends.refunded > 100 && ends.dropped > 500 && !ends.crossing && !ends.sent, JSON.stringify(ends));
});

// ---- 6. the list kept in the browser -------------------------------------------------------------------------------------------
const ST = await import("../lib/inkpad/bridge/store.ts");
const shelf = (raw = null) => { const m = new Map(raw === null ? [] : [[ST.STORE_KEY, raw]]); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, raw: () => m.get(ST.STORE_KEY) }; };
const fresh = (over = {}) => ({ ...FIRST, askedAt: Date.now(), ...over });

test("the list survives a reload; a reload while the wallet was open is looked for, never forgotten", () => {
  const box = shelf(), one = new ST.Book(box);
  one.add(fresh({ id: "a" })); one.add(fresh({ id: "b" })); one.tell("b", { t: "hash", hash: H1, now: 5 });
  const two = new ST.Book(box); assert.deepEqual(two.all().map((s) => [s.id, s.at]).sort(), [["a", "asking"], ["b", "sent"]]);
  two.adopt("another tab", Date.now()); assert.equal(two.all().find((s) => s.id === "a").at, "asking", "the wallet is still open in the first tab");
  two.adopt("t1", Date.now()); assert.equal(two.all().find((s) => s.id === "a").at, "unknown"); assert.equal(two.all().find((s) => s.id === "b").at, "sent");
  const old = new ST.Book(shelf(JSON.stringify([fresh({ id: "a", askedAt: Date.now() - 700_000 })]))); old.adopt("other", Date.now()); assert.equal(old.all()[0].at, "unknown");
});

test("two tabs: the later version of a transfer stays, neither writes over the other", () => {
  const box = shelf(), one = new ST.Book(box), two = new ST.Book(box); let told = 0; two.subscribe(() => told++);
  one.add(fresh({ id: "a" })); one.tell("a", { t: "hash", hash: H1, now: 5 }); two.add(fresh({ id: "b" }));
  assert.deepEqual(new ST.Book(box).all().map((s) => s.id).sort(), ["a", "b"]); assert.equal(two.all().find((s) => s.id === "a").at, "sent"); assert.ok(told > 0);
  one.tell("a", { t: "mined", hash: H1, ok: true, now: 6 }); two.tell("a", { t: "seen" });
  const last = new ST.Book(box).all().find((s) => s.id === "a"); assert.equal(last.at, "crossing"); assert.equal(last.seen, true);
  assert.equal(two.tell("nobody", { t: "seen" }), undefined);
});

test("rubbish in the storage, or none at all, breaks nothing; what is not finished is never thrown out", () => {
  for (const raw of ["", "{", "null", "{}", "[1,null,{}]", JSON.stringify([{ ...fresh(), amount: "1.5" }])]) assert.deepEqual(new ST.Book(shelf(raw)).all(), [], raw);
  const none = new ST.Book(null); none.add(fresh({ id: "a" })); assert.equal(none.all().length, 1);
  const full = new ST.Book({ getItem: () => { throw new Error("off"); }, setItem: () => { throw new Error("full"); } }); full.add(fresh({ id: "a" })); full.tell("a", { t: "hash", hash: H1, now: 5 }); assert.equal(full.all()[0].hash, H1);
  const now = Date.now(), done = Array.from({ length: 80 }, (_, i) => fresh({ id: `d${i}`, at: "arrived", hash: H1, askedAt: now - i })), open = Array.from({ length: 10 }, (_, i) => fresh({ id: `o${i}`, at: "crossing", hash: H1, askedAt: now - 1e9 - i }));
  const l = ST.trim([...done, ...open], now); assert.equal(l.length, 60); assert.equal(l.filter((s) => s.id.startsWith("o")).length, 10); assert.equal(l[0].id, "d0");
  assert.equal(ST.trim([fresh({ at: "dropped" })], now).length, 0, "a no in the wallet leaves nothing"); assert.equal(ST.trim([fresh({ at: "dropped", absent: true })], now).length, 1); assert.equal(ST.trim([fresh({ at: "dropped", absent: true, askedAt: now - 2e6 })], now).length, 0);
});

// ---- 7. one press of the button --------------------------------------------------------------------------------------------------
const SEND = await import("../lib/inkpad/bridge/send.ts");
const ERR = await import("../lib/inkpad/bridge/errors.ts");
const MINE = { ...ASK, coin: C.NATIVE }, KM = T.keyOf(MINE), AMT = 9_990_000n, AGREED = { out: AMT, least: AMT };
const NO = Object.assign(new Error("User rejected the request."), { code: 4001 });
/** Hands that do as they are told and write down everything they were asked to do. */
function hands(over = {}) {
  const did = [], box = shelf(), book = new ST.Book(box); let now = 0, n = 0;
  const h1 = {
    did, book, box, tick: (ms) => { now += ms; }, now: () => now, time: () => Date.now(), id: () => `id${++n}`, tab: () => "t1", key: () => KM,
    fresh: async (x, skip) => { did.push(`ask ${["across", "relay", "lifi"].find((b) => !skip.includes(b)) ?? "-"}`); const by = ["across", "relay", "lifi"].find((b) => !skip.includes(b)); return by ? route(by, T.keyOf(x), AMT) : []; },
    allowance: async () => 0n, approve: async (x, s) => { did.push(`approve ${x.amount} for ${s}`); }, trial: async (x, r) => { did.push(`trial ${r.by}`); return { ok: true, gas: 9n, block: 100n, nonce: 7, before: 5n }; },
    open: async (x, r, gas, opened) => { did.push(`written before the wallet: ${book.all().length}`); opened(); did.push(`written when it opens: ${new ST.Book(box).all()[0]?.at}`); did.push(`sign ${r.by} ${r.out} gas ${gas}`); return H1; },
    isNo: ERR.isNo, notSent: ERR.notSent, keep: (s) => book.add(s), tell: (id, e) => { book.tell(id, e); }, say: () => {},
  };
  return Object.assign(h1, typeof over === "function" ? over(h1) : over);
}

test("one press: asked afresh, tried, written down, then the wallet; the number is kept at once", async () => {
  const x = hands(), r = await SEND.press(MINE, AGREED, x);
  assert.deepEqual(r, { k: "sent", id: "id1", hash: H1 });
  assert.deepEqual(x.did, ["ask across", "trial across", "written before the wallet: 0", "written when it opens: asking", `sign across ${AMT} gas 9`]);
  const s = new ST.Book(x.box).all()[0]; assert.deepEqual([s.at, s.hash, s.nonce, s.block, s.before, s.amount, s.recipient, s.tab], ["sent", H1, 7, "100", "5", String(MINE.amount), ME, "t1"]);
  assert.equal(SENT.holding(x.book.all(), MINE)?.id, "id1", "the same press again finds it");
});

test("PAGES-4: the wallet goes silent: it is \"checking\", with a trace, and the same transfer is held back; a clear no leaves nothing", async () => {
  for (const e of [new Error("Request timed out"), new Error("disconnected"), "x", undefined]) {
    const x = hands((o) => ({ open: async (_, __, ___, opened) => { opened(); throw e; } })), r = await SEND.press(MINE, AGREED, x);
    assert.equal(r.k, "lost"); assert.equal(x.book.all()[0].at, "unknown"); assert.equal(SENT.holding(x.book.all(), MINE)?.id, r.id);
  }
  const no = hands(() => ({ open: async (_, __, ___, opened) => { opened(); throw NO; } })); assert.deepEqual(await SEND.press(MINE, AGREED, no), { k: "refused" }); assert.equal(no.book.all().length, 0); assert.equal(SENT.holding(no.book.all(), MINE), undefined);
  // the wallet had moved to another network by the time it was asked, or no node took it for lack of money: it never left
  const off = Object.assign(new Error("x"), { name: "TransactionExecutionError", cause: Object.assign(new Error("The current chain of the wallet does not match"), { name: "ChainMismatchError" }) });
  const other = hands(() => ({ open: async (_, __, ___, opened) => { opened(); throw off; } })); assert.equal((await SEND.press(MINE, AGREED, other)).k, "wallet"); assert.equal(other.book.all().length, 0);
  // it failed before the wallet was asked: nothing was sent, and the wallet's own words are shown
  const early = hands(() => ({ open: async () => { throw new Error("Your wallet network changed"); } })); assert.deepEqual(await SEND.press(MINE, AGREED, early), { k: "wallet", note: "Your wallet network changed" }); assert.equal(early.book.all().length, 0);
});

test("a route that refuses on the way is left out, the next one takes over by itself, for the figure that was shown or not at all", async () => {
  const x = hands(() => ({ trial: async (_, r) => (r.by === "across" ? { ok: false, why: "reverts" } : { ok: true, gas: 1n, block: 1n, nonce: 1, before: null }) })), r = await SEND.press(MINE, AGREED, x);
  assert.equal(r.k, "sent"); assert.equal(x.book.all()[0].by, "relay");
  const less = hands((o) => ({ trial: x.trial, fresh: async (y, skip) => route(skip.length ? "relay" : "across", T.keyOf(y), skip.length ? 9_900_000n : AMT) })), w = await SEND.press(MINE, AGREED, less);
  assert.equal(w.k, "worse"); assert.equal(w.route.out, 9_900_000n); assert.equal(less.book.all().length, 0);
  // the next one expects as much and promises less: shown first, and the next press is for that. One that promises nearly as much takes over by itself
  const vows = (per) => hands(() => ({ trial: x.trial, fresh: async (y, skip) => (skip.length ? { ...route("relay", T.keyOf(y), AMT), least: (AMT * per) / 1000n } : route("across", T.keyOf(y), AMT)) }));
  const low = vows(994n), l = await SEND.press(MINE, AGREED, low); assert.deepEqual([l.k, l.route?.by, low.book.all().length], ["worse", "relay", 0]);
  assert.equal((await SEND.press(MINE, { out: l.route.out, least: l.route.least }, vows(994n))).k, "sent"); assert.equal((await SEND.press(MINE, AGREED, vows(998n))).k, "sent");
  const all = hands(() => ({ trial: async () => ({ ok: false, why: "reverts" }) })), z = await SEND.press(MINE, AGREED, all); assert.equal(z.k, "none"); assert.deepEqual(all.did, ["ask across", "ask relay", "ask lifi", "ask -"]);
  assert.deepEqual(await SEND.press(MINE, AGREED, hands(() => ({ fresh: async (y) => [{ by: "across", why: "none", key: "" }, { by: "relay", why: "busy", key: "" }] }))), { k: "none", why: "busy" }, "busy is not \"no route\"");
  assert.deepEqual(await SEND.press(MINE, AGREED, hands(() => ({ fresh: async (y, skip) => (skip.length ? [{ by: "relay", why: "busy", key: "" }] : route("across", T.keyOf(y), AGREED.out)), trial: async () => ({ ok: false, why: "reverts" }) }))), { k: "none", why: "none" }, "one that failed on the chain is an answer, whatever the others are");
  assert.deepEqual(await SEND.press(MINE, AGREED, hands(() => ({ trial: async () => ({ ok: false, why: "unread" }) }))), { k: "quiet" }, "a node that does not answer is not the bridges' fault");
  assert.deepEqual(await SEND.press(MINE, AGREED, hands(() => ({ trial: async () => ({ ok: false, why: "poor" }) }))), { k: "poor" });
});

test("the bridge on the page fails on the chain every time, or is slow every time: the second press gets through", async () => {
  for (const how of ["fails", "slow", "the other one answers only now"]) {
    const slow = how === "slow", s = stage({ across: ({ key, n }) => ({ ms: slow && n ? 6_000 : 100, r: route("across", key, AMT) }), relay: ({ key, n }) => (how.endsWith("now") && !n ? { by: "relay", why: "busy", key } : { ms: 300, r: route("relay", key, 9_700_000n) }) });
    const x = hands(() => ({ now: s.at, fresh: s.q.fresh.bind(s.q), trial: async (_, r) => (r.by === "across" && !slow ? { ok: false, why: "reverts" } : { ok: true, gas: 1n, block: 1n, nonce: 1, before: null }) }));
    // what the page does with it (Form.tsx)
    let worse = null; const page = () => SIGN.standing(worse, KM, s.q.get().best);
    const press = async () => {
      const on = page().route, shown = { out: on.out, least: on.least }; let r; worse = worse && { ...worse, was: shown }; s.q.pause(true);
      void SEND.press(MINE, shown, x).then((v) => { s.q.pause(false); r = v; if (v.k === "worse") { s.q.stay(v.route, on, v.failed); worse = { key: KM, route: v.route, seen: s.q.get().best, was: shown }; } });
      await s.go(8_000); return r;
    };
    s.q.want(MINE); await s.go(2_000); assert.equal(page().route.by, "across");
    assert.equal((await press()).k, "worse"); assert.deepEqual([page().route.by, page().route.out, page().was], ["relay", 9_700_000n, AGREED], how);
    for (let i = 1; i <= 40; i++) { await s.go(1_000); assert.deepEqual([page().route.by, page().was], ["relay", AGREED], `${how}: ${i} s later, though the other one says its better figure again and again`); }
    assert.deepEqual(s.q.get().routes.map((r) => r.by), ["across", "relay"]);
    assert.equal((await press()).k, "sent"); assert.equal(x.book.all()[0].by, "relay");
    // only for this ask, and only until the person picks
    s.q.choose(null); assert.equal(s.q.get().best.by, "across"); s.q.stay(route("relay", KM, 1n), route("across", KM, 2n), ["across"]); s.q.want(null); s.q.want(MINE); await s.go(8_000); assert.equal(s.q.get().best.by, "across", how);
  }
});

test("PAGES-5: an answer that got old before the wallet opened is asked for again", async () => {
  let times = 0;
  const x = hands((o) => ({ trial: async (_, r) => { o.tick(++times === 1 ? 25_000 : 10); return { ok: true, gas: null, block: null, nonce: null, before: null }; } })), r = await SEND.press(MINE, AGREED, x);
  assert.equal(r.k, "sent"); assert.deepEqual(x.did.slice(0, 2), ["ask across", "ask across"]);
  const never = hands((o) => ({ trial: async () => { o.tick(25_000); return { ok: true, gas: null, block: null, nonce: null, before: null }; } })); assert.equal((await SEND.press(MINE, AGREED, never)).k, "none"); assert.ok(!never.did.some((d) => d.startsWith("sign")));
});

test("the ask changed on the way (amount, coin, wallet, recipient): the wallet is not opened", async () => {
  for (const stop of ["fresh", "trial"]) {
    let key = KM; const x = hands((o) => { const was = o[stop]; return { key: () => key, [stop]: async (...l) => { const v = await was(...l); key = K2; return v; } }; });
    assert.deepEqual(await SEND.press(MINE, AGREED, x), { k: "changed" }); assert.ok(!x.did.some((d) => d.startsWith("sign"))); assert.equal(x.book.all().length, 0);
  }
});

test("a coin: allowed first, for exactly the amount and only to the route's own contract; the transfer is the next press", async () => {
  const coin = { ...MINE, coin: a(5) }, k = T.keyOf(coin), via = async (x) => route("across", T.keyOf(x), AMT, a(9));
  let has = 0n; const x = hands((o) => ({ key: () => k, fresh: via, allowance: async (_, s) => (assert.equal(s, a(9)), has), approve: async (y, s) => { o.did.push(`approve ${y.amount} for ${s}`); has = y.amount; } }));
  assert.deepEqual(await SEND.press(coin, AGREED, x), { k: "approved" }); assert.deepEqual(x.did, [`approve ${coin.amount} for ${a(9)}`]); assert.equal(x.book.all().length, 0);
  assert.equal((await SEND.press(coin, AGREED, x)).k, "sent"); assert.ok(!x.did.slice(1).some((d) => d.startsWith("approve")), "not twice");
  const no = hands(() => ({ key: () => k, fresh: via, approve: async () => { throw NO; } })); assert.deepEqual(await SEND.press(coin, AGREED, no), { k: "refused" });
  assert.deepEqual(await SEND.press(coin, AGREED, hands(() => ({ key: () => k, fresh: via, allowance: async () => null }))), { k: "quiet" }, "what is allowed did not read: nothing is asked");
});

// ---- 8. several wallets ------------------------------------------------------------------------------------------------------
const L = await import("../lib/inkpad/bridge/list.ts");
const W1 = "0x47e7c9deDB17403F712cb62de71306Fb654154F1", W2 = "0xE1264B8009EA92244bCF861ccBdaB28D81DB9369", ETH = { symbol: "ETH", decimals: 18 }, U6 = { symbol: "USDC", decimals: 6 };
const readL = (text, coin = ETH, each = null, comma = "group") => L.readList(text, coin, each, comma, (x) => (x.toLowerCase().endsWith("dead") ? "nothing sent there comes back." : null));

test("a list as people paste it: spaces, tabs, commas, the coin's name, decimal commas; the total adds up", () => {
  const l = readL(`${W1} 0.5\n\n${W2.toLowerCase()},0,25 ETH\r\n${FRIEND};\t1.5eth\n${ME}=2`);
  assert.equal(l.problem, null); assert.deepEqual(l.rows.map((r) => [r.line, r.amount]), [[1, 5n * 10n ** 17n], [3, 25n * 10n ** 16n], [4, 15n * 10n ** 17n], [5, 2n * 10n ** 18n]]); assert.equal(l.total, 425n * 10n ** 16n);
  assert.deepEqual(readL(`${W1}\n${W2} 3`, U6, 7n).rows.map((r) => r.amount), [7n, 3_000_000n], "the same amount for those without one");
  assert.deepEqual(readL("").rows, []); assert.equal(readL("").problem, null);
});

test("finding 21: a line that cannot be read is named, never left out, and 1,250 is asked about, not guessed", () => {
  const why = (t, ...o) => readL(t, ...o).problem;
  assert.match(why(`${W1} 1\nhello`), /^Line 2: that is not a wallet/); assert.match(why(`${W1.slice(0, -1)} 1`), /not a wallet/); assert.match(why(`${W1.replace("7c9de", "7C9de")} 1`), /typo/);
  assert.match(why(`${W1} 1\n\n${W1.toLowerCase()} 2`), /^Line 3: this wallet is on line 1/); assert.match(why(W1), /amount is missing/); assert.match(why(`${W1} 0`), /not an amount/); assert.match(why(`${W1} -1`), /not an amount/); assert.match(why(`${W1} 1e3`), /not an amount/); assert.match(why(`${W1} 1 2`), /not an amount/);
  assert.match(why(`${W1} 0.1234567`, U6), /not an amount/, "finer than the coin: not cut in silence"); assert.match(why("0x000000000000000000000000000000000000dEaD 1"), /comes back/);
  assert.match(why(`${W1} 1,250`), /dot for the decimals/); assert.equal(readL(`${W1} 1,250.5`).rows[0].amount, 12505n * 10n ** 17n); assert.equal(readL(`${W1} 1.250,5`).rows[0].amount, 12505n * 10n ** 17n); assert.equal(readL(`${W1} 0,250`).rows[0].amount, 25n * 10n ** 16n);
  assert.equal(readL(`${W1} 1,5`, ETH, null, "decimal").rows[0].amount, 15n * 10n ** 17n); assert.match(readL(Array.from({ length: 21 }, (_, i) => `0x${String(i + 10).repeat(20)} 1`).join("\n")).problem, /Up to 20/);
});

test("PAGES-4 and 9: a list that was stopped, corrected or loaded again pays nobody twice; one that failed may be made again", () => {
  const p = { ...ASK }, l = readL(`${W1} 0.5\n${W2} 0.25`), rec = (r, over) => ({ ...FIRST, id: r.recipient, group: "g", amount: String(r.amount), recipient: r.recipient, ...over });
  const all = [rec(l.rows[0], { at: "unknown" }), rec(l.rows[1], { at: "reverted", hash: H1 })];
  assert.equal(L.sentOf(all, "g", l.rows[0])?.at, "unknown"); assert.equal(L.sentOf(all, "g", l.rows[1]), undefined);
  const again = readL(`${W2} 0.25\n${FRIEND} 1\n${W1} 0.5`); assert.equal(L.sentOf(all, "g", again.rows[2])?.id, l.rows[0].recipient, "found by what it is, not by its place");
  assert.equal(L.sentOf(all, "g", { ...l.rows[0], amount: 7n })?.at, "unknown", "another amount in its line (or above the list) does not make it unpaid: a second payment takes a new list");
  assert.equal(L.sentOf(all, "another list", l.rows[0]), undefined);
  // paid from another account, on another network or in another coin: paid all the same, and the page says so
  const day = 86_400_000, now = 1_000 + day / 4, paid = (over) => rec(l.rows[0], { at: "arrived", hash: H1, ...over }), of = (s, at = now, r = l.rows[0]) => L.paidBefore(s, p, r, at);
  assert.equal(of(paid()), false, "this list's own, today"); assert.equal(of(paid(), 1_000 + day), true, "on another day"); assert.equal(of(paid(), now, { amount: 7n }), true);
  for (const over of [{ owner: FRIEND }, { from: 1 }, { to: 10 }, { coin: a(5) }, { get: a(5) }]) assert.equal(of(paid(over)), true, JSON.stringify(over));
  // and it is said only of money that is gone
  for (const at of ["asking", "unknown", "sent", "refunding"]) assert.equal(of(paid({ at }), 1_000 + 9 * day), false, at);
  assert.equal(of(paid({ at: "crossing" }), 1_000 + day), true); assert.equal(of(undefined), false);
  assert.ok(SENT.holding(all, { ...ASK, recipient: W1, amount: l.rows[0].amount }), "and in another list it is held back while nobody knows what became of it");
});

// ---- 9. links and what the page says -------------------------------------------------------------------------------------------
const LK = await import("../lib/inkpad/bridge/links.ts"), SH = await import("../lib/inkpad/bridge/show.ts");
const USDC_B = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", USDC_I = "0x2D270e6886d130D724215A266106e6832161EAEd";

test("links: both sides, one side, by name or address, both ways; one side is always Ink and rubbish opens the first pair", () => {
  const p = (from, to) => { const x = LK.pairOf(from, to), l = LK.linkOf(x); assert.deepEqual(LK.pairOf(l.from, l.to), x, "what is written is read back"); assert.ok(x.from === 57073 !== (x.to === 57073)); return `${l.from} ${l.to}`; };
  const first = "8453:ETH 57073:ETH";
  for (const [f, t] of [[null, null], ["", ""], ["x:y", "0x:1"], ["999999:ETH", "57073:ETH"], ["8453:NOPE", null], ["57073:ETH", "57073:ETH"], ["8453:ETH", "10:ETH"]]) assert.ok(p(f, t).endsWith("57073:ETH") || p(f, t).startsWith("57073:ETH"), `${f} ${t}: ${p(f, t)}`);
  assert.equal(p(null, null), first); assert.equal(p("8453:ETH", "57073:ETH"), first); assert.equal(p("8453:usdc", null), "8453:USDC 57073:USDC"); assert.equal(p(null, "57073:USDC"), "8453:USDC 57073:USDC"); assert.equal(p(`8453:${USDC_B}`, "57073:ETH"), "8453:USDC 57073:ETH");
  assert.equal(p("57073:ETH", null), "57073:ETH 8453:ETH"); assert.equal(p(null, "1:USDC"), "57073:USDC 1:USDC"); assert.equal(p("57073:USDT0", "8453"), "57073:USDT0 8453:USDT"); assert.equal(p("57073:kBTC", "8453:ETH"), "57073:kBTC 8453:ETH"); assert.equal(p("56", null), "56:BNB 57073:ETH"); assert.equal(p("56:ETH", null), "56:ETH 57073:ETH");
});

test("turning round and changing a side: the kind of coin stays, on both sides", () => {
  const p = LK.pairOf("8453:USDC", "57073:USDC"), t = (x) => { const l = LK.linkOf(x); return `${l.from} ${l.to}`; };
  assert.equal(t(LK.flip(p)), "57073:USDC 8453:USDC"); assert.deepEqual(LK.flip(LK.flip(p)), p); assert.equal(t(LK.withFar(p, 1)), "1:USDC 57073:USDC"); assert.equal(t(LK.withFar(LK.flip(p), 42161)), "57073:USDC 42161:USDC");
  assert.equal(t(LK.withFar(p, 8453, C.NATIVE)), "8453:ETH 57073:ETH"); assert.equal(t(LK.withFar(LK.pairOf("8453:USDC", "57073:ETH"), 1)), "1:USDC 57073:ETH", "a chosen other coin stays"); assert.equal(t(LK.withFar(p, 57073)), t(p)); assert.equal(t(LK.withFar(p, 12345)), t(p));
  assert.equal(t(LK.withFar(LK.FIRST_PAIR, 56)), "56:BNB 57073:ETH"); assert.equal(t(LK.withFar(LK.pairOf("56:BNB", "57073:ETH"), 8453)), "8453:ETH 57073:ETH"); assert.equal(t(LK.withFar(LK.pairOf("57073:ETH", "8453:ETH"), 137)), "57073:ETH 137:ETH");
  assert.equal(t(LK.withNear(LK.FIRST_PAIR, USDC_I)), "8453:USDC 57073:USDC"); assert.equal(t(LK.withNear(LK.pairOf("56:BNB", "57073:ETH"), USDC_I)), "56:BNB 57073:USDC");
  for (const c of C.OTHERS) for (const x of c.coins) for (const y of C.INK.coins) { const q = LK.pairOf(`${c.id}:${x.address}`, `57073:${y.address}`); if (C.carried(c.id, x.address, 57073, y.address)) assert.ok(C.sameAddr(q.coin, x.address) && C.sameAddr(q.get, y.address)); }
});

test("ETH is offered as ETH and in no other form, on every chain; a transfer that was made in its token form is still shown, as ETH", () => {
  for (const c of [C.INK, ...C.OTHERS]) {
    assert.ok(c.coins.every((x) => !/^W(ETH|BNB|POL|AVAX|MON|HYPE|XPL)$/i.test(x.symbol) && !C.sameAddr(x.address, c.wrapped)), c.name);
    assert.ok(c.coins.filter((x) => x.symbol === "ETH").length <= 1, `${c.name} has ETH once`); assert.equal(C.coinOf(c.id, c.wrapped), undefined);
    const seen = C.coinSeen(c.id, c.wrapped); assert.deepEqual([seen.symbol, seen.decimals, seen.address], [c.gas, 18, c.wrapped]);
    for (const x of c.coins) assert.equal(C.coinSeen(c.id, x.address), C.coinOf(c.id, x.address));
  }
  assert.equal(C.coinSeen(8453, "0x00000000000000000000000000000000000000ff"), undefined); assert.equal(C.coinSeen(12345, C.INK.wrapped), undefined);
  const l = LK.linkOf(LK.pairOf("8453:WETH", "57073:WETH")); assert.deepEqual([l.from, l.to], ["8453:ETH", "57073:ETH"], "an older link opens on ETH");
});

test("a pair nobody carries is never on the page, whatever is picked, turned or linked; a coin picked by hand stays", () => {
  const ok = (p) => C.carried(p.from, p.coin, p.to, p.get) && C.coinOf(p.from, p.coin) && C.coinOf(p.to, p.get) && (p.from === 57073) !== (p.to === 57073), t = (x) => { const l = LK.linkOf(x); return `${l.from} ${l.to}`; };
  // the list itself: every name in it is a coin of that chain, and nothing common is in it (but two coins of Avalanche into ETH, which only bridges took that keep the order to themselves)
  assert.equal(C.NOT_CARRIED.size, 11);
  for (const x of C.NOT_CARRIED) { const [a1, b1] = x.split(">").map((y) => y.split(":")); for (const [id, sym] of [a1, b1]) assert.ok(C.chainOf(Number(id)).coins.some((c) => c.symbol === sym), x); assert.ok(/kBTC|^43114:(AVAX|USDT)>57073:ETH$/.test(x), x); }
  let all = 0, left = 0;
  for (const c of C.OTHERS) for (const x of c.coins) for (const y of C.INK.coins) for (const p of [{ from: c.id, coin: x.address, to: 57073, get: y.address }, { from: 57073, coin: y.address, to: c.id, get: x.address }]) {
    all++; if (!C.carried(p.from, p.coin, p.to, p.get)) left++;
    const l = LK.linkOf(p); assert.ok(ok(LK.pairOf(l.from, l.to)), t(p)); if (!ok(p)) continue;
    assert.ok(ok(LK.flip(p)));
    for (const d of C.OTHERS) { assert.ok(ok(LK.withFar(p, d.id))); for (const z of d.coins) { const q = LK.withFar(p, d.id, z.address); assert.ok(ok(q)); assert.ok(C.sameAddr(p.from === 57073 ? q.get : q.coin, z.address), "the picked coin stays"); } }
    for (const z of LK.coinsOf(p.from === 57073 ? "from" : "to", 57073, c.id)) { const q = LK.withNear(p, z.address); assert.ok(ok(q)); assert.ok(C.sameAddr(p.from === 57073 ? q.coin : q.get, z.address)); }
    assert.ok(ok(LK.withNear(p, C.INK.wrapped)));
  }
  assert.deepEqual([all, left], [360, C.NOT_CARRIED.size], "all the others are offered");
  assert.deepEqual(LK.coinsOf("from", 57073, 324).map((x) => x.symbol), ["ETH", "USDC", "USDT0", "kBTC"]); assert.equal(LK.coinsOf("to", 57073, 324).length, 4); assert.equal(LK.coinsOf("from", 8453, 57073).length, 3);
  assert.equal(t(LK.pairOf("43114:AVAX", "57073:kBTC")), "43114:USDC 57073:kBTC"); assert.equal(t(LK.pairOf("57073:WETH", "56:BNB")), "57073:ETH 56:BNB"); assert.equal(t(LK.flip(LK.pairOf("57073:kBTC", "8453:WETH"))), "8453:ETH 57073:kBTC");
});

test("figures: cut and never rounded up, a full number for the field, \"-\" for what is not known", () => {
  const e = (s) => { const [w, f = ""] = s.split("."); return BigInt(w + f.padEnd(18, "0")); };
  for (const [x, want] of [["0", "0"], ["0.00999999999", "0.00999999"], ["0.05", "0.05"], ["1.23456789", "1.23456"], ["12.3456789", "12.3456"], ["1234.5678", "1,234.56"], ["1234567.891", "1,234,567"], ["0.000000001", "<0.00000001"], ["0.999999999", "0.999999"], ["0.000123456789", "0.00012345"]]) assert.equal(SH.amount(e(x), 18), want, x);
  assert.equal(SH.amount(null, 18), "-"); assert.equal(SH.amount(5n, 0), "5"); assert.equal(SH.plain(e("0.05"), 18), "0.05"); assert.equal(SH.plain(10n ** 18n, 18), "1"); assert.equal(SH.plain(1n, 18), `0.${"0".repeat(17)}1`);
  assert.deepEqual([SH.usd(null), SH.usd(0.004), SH.usd(0), SH.usd(1234.5), SH.usd(NaN)], ["-", "<$0.01", "$0", "$1,234.50", "-"]); assert.deepEqual([9999.99, 12345.67, 999999, 1234567, 45678901].map(SH.usd), ["$9,999.99", "$12,346", "$999,999", "$1.23M", "$45.68M"], "short enough for a small phone"); assert.deepEqual([SH.about(1), SH.about(90), SH.about(9000)], ["~1 sec", "~2 min", "~3 h"].map((x, i) => (i === 1 ? "~2 min" : x)));
  const r = { ...route("across", K1, 9_990_000_000_000_000n), feeUsd: 5 };
  assert.ok(Math.abs(SH.cost(ASK, r, 0.01, { ETH: 3000 }) - 0.04) < 1e-9, "like coins: the difference at one price"); assert.equal(SH.cost(ASK, r, null, { ETH: 3000 }), null); assert.equal(SH.cost(ASK, { ...r, feeUsd: null }, 0.01, {}), null); assert.equal(SH.cost({ ...ASK, get: USDC_I }, r, 0.01, { ETH: 3000 }), 5.01, "unlike coins: the bridge's own figures");
  assert.equal(SH.keepBack(1n, 1n), 2n * 10n ** 13n); assert.equal(SH.keepBack(10n ** 9n, 500_000n), 10n ** 15n);
});

test("the one button always says the next thing to do", () => {
  const best = route("across", K1, 9_990_000_000_000_000n), view = { state: "route", key: K1, best, routes: [best], waiting: 0, limit: null }, none = (state, limit = null) => ({ ...view, state, best: null, routes: [], limit });
  const f = { stage: null, owner: ME, walletChain: 8453, ask: ASK, badRecipient: false, tick: false, held: 10n ** 18n, gasHeld: 10n ** 18n, gas: 10n ** 12n, view, same: undefined, was: null, allowed: null };
  const u = { ...ASK, coin: USDC_B, get: USDC_I, amount: 10_000_000n }, ur = { ...best, spender: a(9) }, uv = { ...view, best: ur, routes: [ur] };
  for (const [want, act, over] of [
    ["Connect wallet", "connect", { owner: null }], ["Enter an amount", "none", { ask: null }], ["Enter an amount", "none", { ask: { ...ASK, amount: 0n } }], ["Check the address", "none", { badRecipient: true }],
    ["Not enough ETH on Base", "none", { held: 1n }], ["Leave some ETH for gas", "none", { held: ASK.amount + 1n }], ["No ETH on Base for gas", "none", { ask: u, view: uv, gasHeld: 0n }], ["Not enough USDC on Base", "none", { ask: u, view: uv, held: 1n }],
    ["Already on its way", "none", { same: { ...FIRST, at: "sent" } }], ["Checking the last one", "none", { same: { ...FIRST, at: "unknown" } }],
    ["Finding the best route", "none", { view: none("asking") }], ["Bridges are busy. Try again", "again", { view: none("busy") }], ["No route now. Try again", "again", { view: none("none") }], ["Amount too small", "none", { view: none("small") }], ["Amount too large", "none", { view: none("large") }], ["Use 11.7545 ETH, the most", "most", { view: none("large", 11754564689287673379n) }],
    ["Switch to Base", "switch", { walletChain: 57073 }], ["Switch to Base", "switch", { walletChain: undefined }], ["Tick the box first", "none", { tick: true }], ["Now 0.0098 ETH. Bridge?", "go", { route: { ...best, out: 98n * 10n ** 14n, least: 98n * 10n ** 14n }, was: best }], ["At least 0.00991234. Bridge?", "go", { route: { ...best, least: 9_912_340_000_000_000n }, was: best }],
    ["Approve USDC", "go", { ask: u, view: uv, allowed: 0n }], ["Bridge 10 USDC", "go", { ask: u, view: uv, allowed: 10_000_000n }], ["Bridge 10 USDC", "go", { ask: u, view: uv, allowed: null }], ["Bridge 0.01 ETH", "go", {}], ["Bridge 0.01 ETH", "go", { held: null, gas: null }],
    ["Confirm in your wallet", "none", { stage: "wallet", owner: null }], ["Approve in your wallet", "none", { stage: "approve" }], ["Waiting for the bridge", "none", { stage: "busy" }],
    ["This transfer is blocked", "none", { lost: { bps: 6_000, usd: 90, verdict: "stop" }, walletChain: 57073 }], ["Bridge 0.01 ETH", "go", { lost: { bps: 2_200, usd: 90, verdict: "ask" } }], ["Bridge anyway, lose about 22%", "go", { lost: { bps: 2_200, usd: 90, verdict: "ask" }, sure: true }], ["Bridge anyway", "go", { lost: { bps: null, usd: null, verdict: "ask" }, sure: true }],
    ["Bridge 0.01 ETH", "go", { lost: { bps: 100, usd: 90, verdict: "fine" }, sure: true }], ["Not enough ETH on Base", "none", { held: 1n, lost: { bps: 6_000, usd: 90, verdict: "stop" } }],
  ]) { const n = SH.nextStep({ ...f, route: (over.view ?? view).best, ...over }); assert.deepEqual([n.label, n.act], [want, act]); assert.ok(n.label.length <= 30, `${n.label} fits a small phone`); }
});

test("errors: a clear no, what never left, and everything else; a silent node is not a failing transfer", () => {
  const wrap = (e) => Object.assign(new Error("outer"), { name: "TransactionExecutionError", cause: e });
  for (const e of [{ code: 4001 }, { code: "ACTION_REJECTED" }, { code: 5000 }, new Error("MetaMask Tx Signature: User denied transaction signature."), { name: "UserRejectedRequestError" }, "User rejected the request"]) { assert.equal(ERR.isNo(e), true, JSON.stringify(e)); assert.equal(ERR.isNo(wrap(e)), true); }
  for (const [e, said] of [
    [new Error("The wallet account, connector or network changed. Restore the selected wallet and network, then retry."), "Your wallet is on another account or network. Nothing was sent."],
    [wrap({ name: "ConnectorChainMismatchError", shortMessage: "The current chain of the connector (id: 1) does not match the connection's chain (id: 8453)." }), "Your wallet is on another account or network. Nothing was sent."],
    [new Error("Connect a wallet first."), "Your wallet is not connected any more. Nothing was sent."], [{ shortMessage: "Connector not connected." }, "Your wallet is not connected any more. Nothing was sent."],
    [{ name: "SwitchChainError", shortMessage: "An error occurred when attempting to switch chain.", details: "Request of type 'wallet_switchEthereumChain' already pending for origin https://x.y. Please wait." }, "Your wallet has another question open. Answer that one first."],
    [{ name: "SwitchChainError", shortMessage: "An error occurred when attempting to switch chain." }, "Your wallet did not change its network. Nothing was sent."],
    [{ name: "InsufficientFundsError", shortMessage: "The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account." }, "Not enough in your wallet, gas included. Nothing was sent."],
    [{ name: "WaitForTransactionReceiptTimeoutError", shortMessage: `Timed out while waiting for transaction with hash "0x${"ab".repeat(32)}" to be confirmed.` }, "Your approval is still on its way. Press again when it has arrived."],
    [new Error("The approval failed. Nothing was sent."), "The approval failed. Nothing was sent."], [{ code: -32603 }, "Your wallet gave an error. Nothing was sent."], [null, "Your wallet gave an error. Nothing was sent."],
  ]) assert.equal(ERR.line(e), said);
  for (const e of [new Error("Request timed out"), { code: -32603 }, { code: 4900 }, undefined, null, "", new Error("already known"), new Error("nonce too low"), new Error("The user's node is out")]) { assert.equal(ERR.isNo(e), false, String(e)); assert.equal(ERR.notSent(e), false, String(e)); }
  assert.equal(ERR.notSent(wrap({ name: "ChainMismatchError" })), true); assert.equal(ERR.notSent({ details: "insufficient funds for gas * price + value" }), true);
  assert.equal(ERR.trialSays({ shortMessage: "Execution reverted with reason: InvalidQuoteTimestamp" }), "reverts"); assert.equal(ERR.trialSays({ details: "insufficient funds for transfer" }), "poor"); assert.equal(ERR.trialSays({ details: "execution reverted: ERC20: transfer amount exceeds balance" }), "poor");
  // (the words of the seventeen networks' own nodes for a wallet that cannot pay, asked one by one on 2026-12-22)
  for (const details of ["EVM error: OutOfFunds", "insufficient balance", "insufficient funds for gas * price + value: address 0xE1264B8009EA92244bCF861ccBdaB28D81DB9369 have 0 want 10000000000000000", "failed with 50000000 gas: insufficient funds for gas * price + value: address 0x00 have 0 wa",
    "insufficient funds for gas + value. balance: 0, fee: 0, value: 10000000000000000", "execution reverted: BEP20: transfer amount exceeds balance"]) assert.equal(ERR.trialSays(wrap({ name: "TransactionRejectedRpcError", code: -32003, shortMessage: "Transaction creation failed.", details })), "poor", details);
  // (a request's own bytes stand in a node error's long text: only its short words are read)
  assert.equal(ERR.trialSays({ name: "HttpRequestError", shortMessage: "HTTP request failed.", message: "HTTP request failed. Request body: {data: 0xdeadbeef revert}" }), "unread"); assert.equal(ERR.trialSays({ name: "TimeoutError", shortMessage: "The request took too long to respond." }), "unread"); assert.equal(ERR.line({ shortMessage: "First\nsecond" }), "First");
});

test("the follower: each at its own pace, nothing while hidden, all at once when the page comes back; let go only after a look just made", async () => {
  let now = T0; const timers = new Set(), later = (ms, f) => { const t = { at: now + ms, f }; timers.add(t); return () => timers.delete(t); }, env = { visible: true };
  const go = async (ms) => { const end = now + ms; for (;;) { await tickle(); const t = [...timers].filter((x) => x.at <= end).sort((x, y) => x.at - y.at)[0]; if (!t) break; now = Math.max(now, t.at); timers.delete(t); t.f(); } now = end; await tickle(); };
  const book = new ST.Book(null); let looks = 0, there = false, made = 7;
  const f = new FOL.Follower(book, eyes({ now: () => now, receipt: async (c) => { looks++; return there ? { ok: true, logs: [], blockHash: H1 } : null; }, count: async () => made, height: async () => 2_000n, logs: async () => [], status: async () => SAID["across-unknown"] }), { later, visible: () => env.visible });
  book.add(sentOne({ id: "a", askedAt: now, sentAt: now })); f.start(); await go(11_000); assert.ok(looks >= 5 && looks <= 7, `${looks} looks in 11 seconds`);
  env.visible = false; const was = looks; await go(60_000); assert.equal(looks, was); env.visible = true; f.now(); await go(10); assert.equal(looks, was + 1);
  there = true; await go(10_000); assert.equal(book.all()[0].at, "crossing");
  book.add({ ...FIRST, id: "b", at: "unknown", askedAt: now }); assert.equal(await f.letGo("b"), false, "asked too soon"); await go(20_000); assert.equal(book.all().find((s) => s.id === "b").absent, true);
  made = 8; const p = f.letGo("b"); await go(1_000); assert.equal(await p, true, "the count went up, but nothing of ours is in the chain's log");
  f.stop(); await go(60_000); const end = looks; await go(60_000); assert.equal(looks, end);
});

// ---- 12. what the wallet holds, a list being sent, and the words ------------------------------------------------------------
const { getAddress } = await import("viem");
const { Purse } = await import("../lib/inkpad/bridge/purse.ts");
const MANY = await import("../lib/inkpad/bridge/many.ts");

test("every address in the table is in its checked form (a wrong capital stops the approval)", () => {
  const seen = []; const walkIt = (x) => { if (typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x)) seen.push(x); else if (x && typeof x === "object") Object.values(x).forEach(walkIt); };
  walkIt([C.CHAINS, C.ACROSS_FRONT, C.ACROSS_FRONT_ZK, C.OWN_BRIDGE]);
  assert.ok(seen.length > 120);
  for (const x of seen) assert.equal(getAddress(x.toLowerCase()), x);
});

test("PAGES-14 and 17: an unread balance is not a zero, one that was read stays when the next read fails, and another account never sees it", async () => {
  let t = 0, says = null; const p = new Purse(async (id, who) => { if (!says) throw new Error("no"); return new Map([[`${id}:x`, says[who] ?? 0n]]); }, () => t);
  await p.look(ME, [1]); assert.equal(p.of(ME, 1, "1:x"), null); assert.equal(p.knows(ME, 1), false); assert.equal(p.of(null, 1, "1:x"), null);
  says = { [ME]: 5n, [FRIEND]: 0n }; t = 1_000; await p.look(ME, [1]); assert.equal(p.of(ME, 1, "1:x"), null, "a node that failed is left alone for a moment");
  t = 5_000; await p.look(ME, [1]); assert.equal(p.of(ME, 1, "1:x"), 5n); assert.equal(p.of(ME.toUpperCase().replace("0X", "0x"), 1, "1:x"), 5n);
  assert.equal(p.of(FRIEND, 1, "1:x"), null, "the other account has not been read"); await p.look(FRIEND, [1]); assert.equal(p.of(FRIEND, 1, "1:x"), 0n);
  says = null; t = 40_000; await p.look(ME, [1]); assert.equal(p.of(ME, 1, "1:x"), 5n);
  says = { [ME]: 4n }; t = 41_000; await p.look(ME, [1]); assert.equal(p.of(ME, 1, "1:x"), 5n); p.stale(1); await p.look(ME, [1]); assert.equal(p.of(ME, 1, "1:x"), 4n, "something moved: read at once");
});

test("a list: one after another, only rows that were not paid; a no in the wallet ends the run and the next press goes on with the rest", async () => {
  const rows = [1n, 2n, 3n, 4n].map((n, i) => ({ line: i + 1, recipient: a(i + 3), amount: n * 10n ** 15n })), plan = { group: "g", from: 8453, coin: ZERO, to: 57073, get: ZERO, owner: ME, rows };
  let all = [], asked = [], say = () => ({ k: "sent" });
  const run = new MANY.Runner({ all: () => all, send: async (x, shown, p) => { asked.push([x.recipient, x.amount, p.total, shown.out]); const o = say(asked.length, x); if (o.k === "sent" || o.k === "lost") all = [{ ...FIRST, id: `${asked.length}`, at: o.k === "sent" ? "sent" : "unknown", hash: o.k === "sent" ? H1 : null, recipient: x.recipient, amount: String(x.amount), group: p.list.group, row: p.list.row }, ...all]; return o; } });
  const fig = (n) => ({ out: n - 1n, least: n - 2n });
  // the second one is declined: nobody after it is asked for (finding 22)
  say = (n) => (n === 2 ? { k: "refused" } : { k: "sent" });
  await run.run(plan, fig); assert.equal(asked.length, 2); assert.deepEqual(run.get().halt, { why: "refused", row: 1 }); assert.equal(run.get().on, false);
  assert.equal(asked[0][2], 10n ** 16n, "the first approval covers all four"); assert.equal(asked[1][2], 9n * 10n ** 15n, "the next one only what is left (finding 24)");
  // pressed again: the first one is not paid twice (finding 9); an approval on the way is not a transfer
  asked = []; let once = true; say = () => (once ? ((once = false), { k: "approved" }) : { k: "sent" });
  await run.run(plan, fig); assert.deepEqual(asked.map((x) => x[0]), [a(4), a(4), a(5), a(6)]); assert.equal(run.get().halt, null); assert.equal(MANY.left(plan, all).length, 0);
  asked = []; await run.run(plan, fig); assert.equal(asked.length, 0, "all paid: nothing is asked for");
  // a wallet that gives no clear answer: held back, not asked again, and the run stands still
  all = []; asked = []; once = true; say = () => (once ? ((once = false), { k: "lost" }) : { k: "sent" }); await run.run(plan, fig); assert.equal(asked.length, 1); assert.equal(run.get().halt.why, "lost");
  asked = []; await run.run(plan, fig); assert.deepEqual(asked.map((x) => x[0]), [a(4), a(5), a(6)], "the unclear one is still being looked for");
  // stopped half way: the one in the wallet is finished, no other is begun
  all = []; asked = []; say = (n) => { if (n === 2) run.stop(); return { k: "sent" }; }; await run.run(plan, fig); assert.equal(asked.length, 2); assert.deepEqual(run.get().halt, { why: "stopped", row: 2 });
  // worse, no figure, the same one made by hand and still open, a wallet on another network, a crash: each ends it, nothing is guessed
  all = []; say = () => ({ k: "worse", route: { out: 1n } }); await run.run(plan, fig); assert.equal(run.get().halt.why, "worse");
  asked = []; await run.run(plan, () => null); assert.equal(asked.length, 0); assert.equal(run.get().halt.why, "none");
  all = [{ ...FIRST, at: "sent", hash: H1, recipient: rows[0].recipient, amount: String(rows[0].amount) }]; await run.run(plan, fig); assert.equal(asked.length, 0); assert.equal(run.get().halt.why, "same");
  all = []; say = () => ({ k: "wallet", note: "Other network" }); await run.run(plan, fig); assert.deepEqual(run.get().halt, { why: "wallet", row: 0, note: "Other network" });
  say = () => { throw new Error("?"); }; await run.run(plan, fig); assert.equal(run.get().on, false); assert.equal(run.get().halt.why, "busy");
});

test("two presses at once start one run", async () => {
  const rows = [{ line: 1, recipient: a(3), amount: 5n }]; let n = 0, go; const gate = new Promise((r) => { go = r; });
  const run = new MANY.Runner({ all: () => [], send: async () => { n++; await gate; return { k: "refused" }; } }), plan = { group: "g", from: 8453, coin: ZERO, to: 57073, get: ZERO, owner: ME, rows };
  const one = run.run(plan, () => ({ out: 1n, least: 1n })), two = run.run(plan, () => ({ out: 1n, least: 1n })); go(); await one; await two; assert.equal(n, 1);
});

test("the one button of a list, and why a list stands still", () => {
  const f = { on: false, turning: false, owner: true, onChain: true, rows: 3, left: 3, problem: false, priced: true, stuck: null, total: 30n, held: 100n, gas: 3n, gasHeld: 100n, native: true, coin: "ETH", chain: "Base", gasCoin: "ETH", halt: null };
  for (const [want, act, over] of [
    ["Connect wallet", "connect", { owner: false }], ["Check the list", "none", { problem: true, rows: 0, left: 0 }], ["Paste a list", "none", { rows: 0, left: 0 }], ["New list", "new", { left: 0 }], ["New list with these 3", "anew", { left: 0, again: 2 }], ["New list with this one", "anew", { rows: 1, left: 0, again: 1 }],
    ["See the one not sent", "see", { left: 0, gone: 1, again: 2 }], ["See the 2 not sent", "see", { left: 0, gone: 2, back: 1 }], ["See the one coming back", "see", { left: 0, back: 1 }], ["See the last one", "see", { twin: true }],
    ["Not enough ETH on Base", "none", { held: 29n }], ["Leave some ETH for gas", "none", { held: 32n }], ["No ETH on Base for gas", "none", { native: false, coin: "USDC", gasHeld: 2n }],
    ["Finding the best route", "none", { priced: false }], ["Bridges are busy. Try again", "again", { priced: false, stuck: "busy" }], ["No route now. Try again", "again", { priced: false, stuck: "none" }], ["An amount is too small", "none", { priced: false, stuck: "small" }], ["An amount is too large", "none", { priced: false, stuck: "large" }],
    ["Switch to Base", "switch", { onChain: false }], ["Switching network", "none", { turning: true, onChain: false }], ["Send to 3 wallets", "go", {}], ["Send to 1 wallet", "go", { rows: 1, left: 1 }], ["Go on with 2 left", "go", { left: 2 }], ["Go on at the new price", "go", { halt: { why: "worse", row: 0, route: {} } }],
    ["This list is blocked", "none", { lost: { bps: 6_000, usd: 90, verdict: "stop" } }], ["Send to 3 wallets", "go", { lost: { bps: 2_200, usd: 90, verdict: "ask" } }], ["Send anyway, lose about 22%", "go", { lost: { bps: 2_200, usd: 90, verdict: "ask" }, sure: true }],
    ["Sending 1 of 3", "none", { on: true }], ["Sending 3 of 3", "none", { on: true, left: 1 }], ["Sending 3 of 3", "none", { on: true, left: 0 }], ["Send to 3 wallets", "go", { held: null, gas: null, gasHeld: null }],
  ]) { const n = MANY.manyStep({ ...f, ...over }); assert.deepEqual([n.label, n.act], [want, act]); assert.ok(n.label.length <= 30); }
  assert.equal(MANY.manyStep({ ...f, on: true }).busy, true);
  const say = (why, some, more) => MANY.haltLine({ why, row: 1, ...more }, "Base", ETH, some);
  assert.equal(say("refused", false), "Cancelled in your wallet. Nothing was sent."); assert.equal(say("refused", true), "Cancelled in your wallet. The rest was not sent."); assert.match(say("stopped", true), /^Stopped/); assert.match(say("poor", false), /on Base, gas included/); assert.match(say("changed", true), /Another wallet is connected/); assert.match(say("none", true), /^Wallet 2: no bridge/);
  assert.equal(say("quiet", false), "Base did not answer. Nothing was sent."); assert.equal(say("same", false, { gone: true }), "Wallet 2: your wallet was asked for the same before. See that one first.");
  // (one that may have left is never called "not sent")
  assert.equal(say("lost", true), "Wallet 2: your wallet gave no answer. Looking on Base."); assert.doesNotMatch(say("same", true), /not sent|Nothing/); assert.equal(say("worse", false, { route: { out: 98n * 10n ** 14n, least: 98n * 10n ** 14n } }), "The price moved. Wallet 2 now gets 0.0098 ETH."); assert.equal(say("worse", false, { route: { out: 98n * 10n ** 14n, least: 97n * 10n ** 14n } }), "The price moved. Wallet 2 now gets 0.0098 ETH, at least 0.0097."); assert.equal(say("wallet", true, { note: "Other network" }), "Other network");
});

test("the words of a transfer say only what was proven", () => {
  const say = (o, now = 0) => SH.wordsOf({ ...FIRST, hash: H1, sentAt: 1_000, ...o }, now);
  assert.equal(say({ at: "sent" }).title, "Sending"); assert.equal(say({ at: "crossing", minedAt: 2_000 }).title, "On its way"); assert.equal(say({ at: "crossing", minedAt: 2_000, paid: true }).title, "Landing");
  assert.equal(say({ at: "crossing", minedAt: 2_000 }, 200_000).title, "Taking longer"); assert.match(say({ at: "crossing", minedAt: 2_000 }, 200_000).line, /2\.5 hours/); assert.doesNotMatch(say({ at: "crossing", minedAt: 2_000, by: "relay" }, 200_000).line, /Across|LI\.FI|2\.5/);
  assert.deepEqual([say({ at: "arrived", endedAt: 5_000 }).title, say({ at: "arrived", endedAt: 5_000 }).line], ["Arrived", "On Ink in 4 s"]); assert.match(say({ at: "arrived", endedAt: 5_000, odd: true }).line, /another coin/);
  assert.match(say({ at: "unknown", hash: null }).title, /Checking/); for (const at of ["asking", "unknown", "sent", "crossing", "refunding"]) assert.notEqual(say({ at }).tone, "good");
  for (const at of ["asking", "unknown", "sent", "crossing"]) assert.doesNotMatch(JSON.stringify(say({ at })), /fail|arrived/i, at);
  for (const by of ["across", "relay", "lifi", "own"]) for (const at of ["asking", "unknown", "sent", "crossing", "refunding", "arrived", "refunded", "reverted", "dropped"]) assert.ok(say({ at, by }, 10 ** 9).line.length <= 72, `${by} ${at} is one line`);
});
