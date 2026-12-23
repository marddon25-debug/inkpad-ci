// The pad's history from one reading of the chain (lib/inkpad/padBook.ts, padHistory.ts): on the live pad's own logs, and on a
// made-up chain whose every trade and balance is known.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { cover, digest, emptyBook, follow, newcomers, pack, PAD_TOPIC, traderIn, unpack, untimed, whole } = await import("../lib/inkpad/padBook.ts");
const { makePadHistory } = await import("../lib/inkpad/padHistory.ts");

const ZERO = "0x" + "0".repeat(40), DEAD = "0x" + "0".repeat(36) + "dead";
const addr = (n) => "0x" + BigInt(n).toString(16).padStart(40, "0");
const topic = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const words = (...v) => "0x" + v.map((x) => (BigInt(x) & ((1n << 256n) - 1n)).toString(16).padStart(64, "0")).join("");
const plain = (b) => [...b.tokens].map(([t, x]) => [t, x.born, [...x.bal].map(([a, v]) => [a, String(v)]).sort(), x.trades]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

// ── the live pad, blocks 64125669 to 64200000 ──
const LIVE = JSON.parse(fs.readFileSync(new URL("./inkpad-padlogs.json", import.meta.url), "utf8"));
const liveLogs = LIVE.logs.map(([address, topics, data, block, time, transactionHash, i]) => ({ address, topics, data, blockNumber: "0x" + block.toString(16), blockTimestamp: "0x" + time.toString(16), transactionHash, logIndex: "0x" + i.toString(16) }));
const livePlaces = { pads: new Set([LIVE.pad]), venues: new Set([LIVE.venue]), pm: LIVE.pm, baseDecimals: 18, ours: new Set([LIVE.pad, LIVE.venue, "0xd167236f7853dab7b3ddda66e6ac5ebe98252044", "0x260c299fb916f7a68cbd82ff0f1b9ace02828f7f", "0x9e793700f03960629e9ac008621223e2c941a438"]) };
const WETH = 0x4200000000000000000000000000000000000006n;
const pairUp = (pools) => new Map([...pools].map(([id, x]) => [id, { token: x.token, isT0: BigInt(x.token) < WETH, decimals: 18 }]));
const livePools = pairUp(newcomers(liveLogs, emptyBook(), livePlaces).pools);

test("the live pad: every token, every trade under the wallet that made it, every balance", () => {
  const { book, unnamed } = digest(liveLogs, livePools, livePlaces);
  assert.equal(unnamed.length, 0);
  const t = (a) => book.tokens.get(a);
  const owner = "0xa6274c9b22c127143b201294eddc51c344444444", curve = t("0xd4f06e0bba99c5a8be3fc1019ac416507dd9759e"), pair = t("0x432736fbde322595f8cbafa9ec4947ad96611d1b"), pool = t("0x99c7a1c652ee73379b0292318603de5636187743");
  assert.equal(book.tokens.size, 4);
  assert.deepEqual(curve.born, { block: 64131809, time: 1797630220 });
  // sent through the fee router, and still under the wallet
  assert.deepEqual(curve.trades.map((x) => [x.side, x.trader]), [["buy", owner], ["buy", owner], ["buy", owner], ["sell", owner], ["sell", owner]]);
  // one launch that bought for two wallets: each buy under the wallet that got the tokens
  assert.deepEqual(pair.trades.map((x) => [x.side, x.trader]), [["buy", owner], ["buy", "0x627674e6ac2a851710500a4e9e9c499299860c8c"], ["sell", owner], ["sell", "0x627674e6ac2a851710500a4e9e9c499299860c8c"]]);
  assert.equal(new Set(pair.trades.slice(0, 2).map((x) => x.txHash)).size, 1);
  // six buys in one second: kept in the chain's order, so the price climbs from each to the next
  const six = pool.trades.slice(0, 6);
  assert.equal(new Set(six.map((x) => x.time)).size, 1);
  assert.ok(six.every((x, i) => x.side === "buy" && Math.abs(x.baseAmount - 0.145) < 1e-12 && (i === 0 || x.priceBase > six[i - 1].priceBase)));
  assert.equal(pool.trades.length, 14); assert.equal(new Set(pool.trades.map((x) => x.trader)).size, 8);
  assert.ok(pool.trades.every((x) => x.venue === "pool" && /^0x[0-9a-f]{40}$/.test(x.trader)));
  assert.ok(Math.abs(pool.trades.at(-1).priceBase - 3.2106e-9) < 1e-13);
  for (const x of book.tokens.values()) { assert.ok(whole(x)); assert.equal([...x.bal.values()].reduce((s, v) => s + v, 0n), 10n ** 27n); }
});

// (two parts of the site count the same thing: the list of trades, and the Bundler's profit, which is made from it)
test("the live pad: a wallet that only traded holds what the list's rows leave it, the way the Bundler counts them", async () => {
  const { inkAddsUp, inkRow } = await import("../lib/inkpad/bundleBook.ts"), hooks = new Set([LIVE.fees[0][0]]);
  const fees = LIVE.fees.map(([address, topics, data, block, time, transactionHash, i]) => ({ address, topics, data, blockNumber: "0x" + block.toString(16), blockTimestamp: "0x" + time.toString(16), transactionHash, logIndex: "0x" + i.toString(16) }));
  const { book } = digest([...liveLogs, ...fees], livePools, { ...livePlaces, hooks }), said = [];
  for (const [token, t] of book.tokens) for (const who of new Set(t.trades.map((x) => x.trader))) {
    const sum = (side) => t.trades.filter((x) => x.trader === who && x.side === side).reduce((n, x) => n + inkRow(x).tokens, 0);
    said.push([`${token.slice(0, 8)} ${who.slice(0, 8)}`, inkAddsUp(sum("buy"), sum("sell"), Number(t.bal.get(who) ?? 0n) / 1e18)]);
  }
  assert.equal(said.length, 12);
  assert.deepEqual(said.filter(([, ok]) => !ok).map(([k]) => k), ["0x99c7a1 0xe93685"], "its creator got tokens in the launch: his gain cannot be told from trades");
  // ETH: the bundle's 1% goes on top of a buy, and out of what a sale paid
  const near = (a, b) => assert.ok(Math.abs(a / b - 1) < 1e-12, `${a} is not ${b}`);
  near(inkRow({ side: "buy", baseAmount: 0.99, tokenAmount: 5 }).quote, 1); near(inkRow({ side: "sell", baseAmount: 1, tokenAmount: 5 }).quote, 0.99);
});

test("cut anywhere, kept as text and put together again, it is the same history", () => {
  const all = digest(liveLogs, livePools, livePlaces).book; let s = 9;
  const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return s % n; };
  for (let k = 0; k < 40; k++) {
    const cuts = Array.from({ length: 4 }, () => 64125669 + rnd(74331)).sort((a, b) => a - b), edges = [0, ...cuts, 1e9];
    const parts = edges.slice(1).map((hi, i) => unpack(pack(digest(liveLogs.filter((l) => Number(l.blockNumber) > edges[i] && Number(l.blockNumber) <= hi), livePools, livePlaces).book)));
    assert.deepEqual(plain(parts.reduce((x, y) => follow(x, y), emptyBook())), plain(all));
  }
  assert.throws(() => unpack(pack(all).replace(/^\[\d+,/, "[0,")));
  assert.throws(() => unpack("nothing"));
});

test("whose trade it was: through a router that keeps nothing, never a contract, and nobody rather than a guess", () => {
  const [A, B, R, X, M] = [1, 2, 3, 4, 5].map((n) => addr(n + 0xa0)), ours = new Set([R]);
  const m = (i, from, to, value) => ({ i, from, to, value: BigInt(value) }), all = { i: 5, lo: -1, hi: Infinity, market: M };
  // a pool buy paid out to somebody else's router, which hands it on whole
  assert.equal(traderIn([m(8, M, X, 96), m(9, X, A, 96)], { ...all, side: "buy", amount: 100n, curve: false }, ours), A);
  // our own router may keep a little back
  assert.equal(traderIn([m(8, M, R, 96), m(9, R, A, 95)], { ...all, side: "buy", amount: 100n, curve: false }, ours), A);
  // a wallet that got tokens and sent others on is itself the buyer
  assert.equal(traderIn([m(8, M, A, 96), m(9, A, B, 10)], { ...all, side: "buy", amount: 100n, curve: false }, ours), A);
  // sells: the pool is paid after the trade, the curve before it
  assert.equal(traderIn([m(1, A, R, 100), m(8, R, M, 100)], { ...all, side: "sell", amount: 100n, curve: false }, ours), A);
  assert.equal(traderIn([m(1, A, R, 100), m(3, R, M, 100)], { ...all, side: "sell", amount: 100n, curve: true }, ours), A);
  // two buys in one transaction, each paid out before it is written down
  const two = [m(1, M, A, 50), m(3, M, B, 70)];
  assert.equal(traderIn(two, { side: "buy", i: 2, lo: -1, hi: 4, amount: 50n, market: M, curve: true }, ours), A);
  assert.equal(traderIn(two, { side: "buy", i: 4, lo: 2, hi: Infinity, amount: 70n, market: M, curve: true }, ours), B);
  assert.equal(traderIn([], { ...all, side: "buy", amount: 1n, curve: false }, ours), null);
  assert.equal(traderIn([m(8, M, R, 96)], { ...all, side: "buy", amount: 100n, curve: false }, ours), null);
  assert.equal(traderIn([m(8, M, DEAD, 96)], { ...all, side: "buy", amount: 100n, curve: false }, ours), null);
  assert.equal(traderIn([m(8, A, M, 7)], { ...all, side: "sell", amount: 100n, curve: false }, ours), null);
});

test("the finished stretches that cover the past: large ones first, small ones after, no block twice", () => {
  assert.deepEqual(cover(100, 100 + 35, [36, 432]), [{ from: 100, size: 36 }]);
  assert.deepEqual(cover(100, 100 + 34, [36, 432]), []);
  const c = cover(100, 100 + 432 * 2 + 36 * 3 + 5, [36, 432]);
  assert.deepEqual(c.map((x) => x.size), [432, 432, 36, 36, 36]);
  c.forEach((x, i) => assert.equal(x.from, i ? c[i - 1].from + c[i - 1].size : 100));
});

// ── a made-up chain ──
const PAD = addr(0xf001), VENUE = addr(0xf002), PM = addr(0xf003), ROUTER = addr(0xf004), COIN = addr(0x8000);
const PLACES = { pads: new Set([PAD]), venues: new Set([VENUE]), pm: PM, baseDecimals: 18, ours: new Set([PAD, VENUE, ROUTER]) };
/** Tokens launched all along the way, some on the curve (a few of those move to a pool later), some straight into a pool. */
function made(seed, floor, head, tokens, deals) {
  let s = seed; const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return s % n; };
  const logs = [], truth = new Map(), plan = [];
  let txn = 0;
  const place = new Map(), next = (block) => { const i = place.get(block) ?? rnd(4); place.set(block, i + 1); return i; }; // a log's number is its own within the block
  const tx = (block) => { const hash = topic(addr(++txn)); return (address, topics, data) => logs.push({ address, topics, data, block, hash, i: next(block) }); };
  const put = (token, x) => truth.get(token).trades.push(x), move = (token, a, b, v) => { const m = truth.get(token).bal; if (a !== ZERO) m.set(a, (m.get(a) ?? 0n) - v); if (b !== ZERO) m.set(b, (m.get(b) ?? 0n) + v); };
  const span = head - floor;
  for (let k = 0; k < tokens; k++) plan.push({ at: floor + 1 + rnd(span - 1), launch: k });
  for (let k = 0; k < deals; k++) plan.push({ at: floor + 1 + rnd(span - 1), deal: rnd(1e6) });
  plan.sort((a, b) => a.at - b.at || (a.launch === undefined ? 1 : -1));
  const live = [];
  for (const e of plan) {
    const log = tx(e.at), time = 5000 + e.at, send = (token, a, b, v) => { log(token, [PAD_TOPIC.transfer, topic(a), topic(b)], words(v)); move(token, a, b, v); };
    if (e.launch !== undefined) {
      const token = addr(0x7000 + e.launch * 0x101), pooled = e.launch % 3 === 0;
      truth.set(token, { bal: new Map(), trades: [], born: { block: e.at, time } });
      send(token, ZERO, PAD, 10n ** 27n);
      const t = { token, pool: pooled ? topic(addr(0x99000 + e.launch)) : null, curve: !pooled, id: e.launch }; live.push(t);
      if (pooled) { send(token, PAD, VENUE, 10n ** 27n); send(token, VENUE, PM, 10n ** 27n); log(VENUE, [PAD_TOPIC.opened, topic(token), t.pool], words(1, 1)); }
      log(PAD, [PAD_TOPIC.launched, topic(token), topic(addr(0x500))], "0x");
      continue;
    }
    if (!live.length) continue;
    const t = live[e.deal % live.length], bal = truth.get(t.token).bal, isT0 = BigInt(t.token) < BigInt(COIN);
    if (t.curve && t.id % 3 === 2 && e.deal % 23 === 0) { // the curve fills: its tokens move to a pool
      t.curve = false; t.pool = topic(addr(0x99000 + t.id)); const left = bal.get(PAD);
      send(t.token, PAD, VENUE, left); send(t.token, VENUE, PM, left); log(VENUE, [PAD_TOPIC.graduated, topic(t.token), t.pool], words(1, 1, 1)); continue;
    }
    const market = t.curve ? PAD : PM, holders = [...bal].filter(([a, v]) => v > 0n && ![PAD, PM, VENUE, ROUTER].includes(a)), sells = holders.length && e.deal % 3 === 0, via = e.deal % 2 === 0;
    const times = !sells && e.deal % 11 === 0 ? 3 : 1; // now and then one transaction buys for three wallets
    for (let q = 0; q < times; q++) {
      const [w, has] = sells ? holders[e.deal % holders.length] : [addr(0x100 + ((e.deal >> 3) + q * 7) % 60), 0n], v = sells ? (e.deal % 4 === 0 ? has : has / 2n + 1n) : 10n ** 20n + BigInt(e.deal + q), coin = 10n ** 15n + BigInt(e.deal);
      if (sells && v > has) continue;
      const row = { time, side: sells ? "sell" : "buy", baseAmount: Number(coin) / 1e18, tokenAmount: Number(v) / 1e18, trader: w, venue: t.curve ? "curve" : "pool" };
      if (t.curve) {
        if (sells) { if (via) send(t.token, w, ROUTER, v); send(t.token, via ? ROUTER : w, PAD, v); } else send(t.token, PAD, via ? ROUTER : w, v);
        log(PAD, [PAD_TOPIC.curveTrade, topic(t.token), topic(via ? ROUTER : w)], words(sells ? 0 : 1, coin, v, 2n * 10n ** 18n + coin, 10n ** 27n, 1, time));
        if (!sells && via) send(t.token, ROUTER, w, v);
      } else {
        const mine = sells ? -v : v, theirs = sells ? coin : -coin;
        if (sells && via) send(t.token, w, VENUE, v);
        log(PM, [PAD_TOPIC.swap, t.pool, topic(VENUE)], words(isT0 ? mine : theirs, isT0 ? theirs : mine, 2n ** 96n + BigInt(e.deal), 1, 0, 0));
        if (sells) send(t.token, via ? VENUE : w, PM, v); else { send(t.token, PM, via ? ROUTER : w, v); if (via) send(t.token, ROUTER, w, v); }
      }
      put(t.token, row);
    }
  }
  for (const x of truth.values()) for (const [a, v] of x.bal) if (v === 0n) x.bal.delete(a);
  return { logs, truth };
}
function node(c, floor, over = {}) {
  const n = {
    head: 0, calls: [], fail: () => false, late: 0, other: 0,
    src: {
      floor, step: 90,
      head: async () => n.head,
      places: async () => { n.other++; return PLACES; },
      logs: async (f, lo, hi) => {
        n.calls.push([f, lo, hi]); assert.ok(hi - lo < 90 && lo <= hi, `one question covers ${hi - lo + 1} blocks`);
        await new Promise((r) => setTimeout(r, 0));
        if (n.fail(lo, hi, f)) throw new Error("refused");
        const from = new Set(f.address);
        return c.logs.filter((l) => l.block >= lo && l.block <= Math.min(hi, n.head - n.late) && from.has(l.address) && f.topics.every((t, k) => t.includes(l.topics[k])))
          .map((l) => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: "0x" + l.block.toString(16), blockTimestamp: n.bare ? null : "0x" + (5000 + l.block).toString(16), transactionHash: l.hash, logIndex: "0x" + l.i.toString(16) }));
      },
      pairs: async (pools) => { n.other++; return new Map(pools.map((x) => [x.id, { token: x.token, isT0: BigInt(x.token) < BigInt(COIN), decimals: 18 }])); },
      times: async (blocks) => { n.other++; return new Map(blocks.map((b) => [b, 5000 + b])); },
      signers: async () => { n.other++; return new Map(); },
      ...over,
    },
  };
  return n;
}
function shelf() { const m = new Map(); return { m, keeper: { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } } }; }
const OPT = { sizes: [360, 1440], settle: 90, loose: 30, gapMs: 0 };
/** What the chain's history says about a token up to a block. */
const upTo = (c, token, block) => {
  const bal = new Map();
  for (const l of c.logs) if (l.address === token && l.block <= block) { const [a, b, v] = ["0x" + l.topics[1].slice(26), "0x" + l.topics[2].slice(26), BigInt(l.data)]; if (a !== ZERO) bal.set(a, (bal.get(a) ?? 0n) - v); if (b !== ZERO) bal.set(b, (bal.get(b) ?? 0n) + v); }
  return { bal: [...bal].filter(([, v]) => v !== 0n).sort(), trades: c.truth.get(token).trades.filter((t) => t.time - 5000 <= block), born: c.truth.get(token).born };
};
const same = (got, want, why) => {
  assert.ok(got, `${why}: unread`);
  assert.deepEqual(got.born, want.born, why); assert.deepEqual([...got.bal].sort(), want.bal, why);
  assert.deepEqual(got.trades.map(({ time, side, baseAmount, tokenAmount, trader, venue }) => ({ time, side, baseAmount, tokenAmount, trader, venue })), want.trades, why);
};
const checkAll = async (h, c, head, age) => { for (const [token, t] of c.truth) { const got = await h.read(token, age); if (t.born.block > head) assert.equal(got, null); else same(got, upTo(c, token, head), `${token} at ${head}`); } };

test("a made-up chain: launches, curves, pools, moves to a pool and bundles, all of it exact, all tokens in one go", async () => {
  for (const seed of [3, 17, 88]) {
    const c = made(seed, 1000, 9000, 30, 900), n = node(c, 1000), k = shelf(), h = makePadHistory(n.src, k.keeper, OPT);
    n.head = 9000;
    assert.ok([...c.truth.values()].reduce((s, t) => s + t.trades.length, 0) > 700);
    await checkAll(h, c, 9000);
    // two questions a window, and a few more where something was launched
    const windows = Math.ceil(8001 / 90);
    assert.ok(n.calls.length <= windows * 4 + 8, `${n.calls.length} questions for ${windows} windows`);
    const before = n.calls.length; await checkAll(h, c, 9000);
    assert.equal(n.calls.length, before, "nothing is read again while it is fresh");
    assert.equal(await h.read(addr(0xbeef)), null);
  }
});

test("the past that comes with the site: of this format and this pad, without a gap, and as the chain's own logs tell it", async () => {
  const { PAD_SEED } = await import("../lib/inkpad/server/padSeed.data.ts"), { PAD_FORMAT, tokenIn } = await import("../lib/inkpad/padBook.ts"), { inflateRawSync } = await import("node:zlib");
  const rows = Object.entries(PAD_SEED).map(([k, v]) => { const [format, chain, pads, edition, floor, from, size] = k.split(":"); return { format, chain, pads, edition, floor: +floor, from: +from, size: +size, book: unpack(inflateRawSync(Buffer.from(v, "base64")).toString("utf8")) }; }).filter((x) => x.size === 36_000).sort((x, y) => x.from - y.from);
  assert.ok(rows.length >= 10, `${rows.length} stretches`);
  for (const [i, x] of rows.entries()) assert.deepEqual([x.format, x.chain, x.pads, x.edition, x.floor, x.from], [String(PAD_FORMAT), "57073", LIVE.pad, "0", 64_125_669, 64_125_669 + i * 36_000], "made for another format or pad: run design/pad/seed.mjs again");
  // the recorded logs reach to block 64,200,000: the first two stretches lie in them as a whole
  const gist = (b) => [...b.tokens].map(([t, x]) => [t, x.born?.block ?? null, [...x.bal].map(([a, v]) => [a, String(v)]).sort(), x.trades.map((r) => `${r.side} ${r.txHash} ${r.trader}`)]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const x of rows.slice(0, 2)) { const own = liveLogs.filter((l) => Number(l.blockNumber) >= x.from && Number(l.blockNumber) < x.from + x.size); assert.deepEqual(gist(x.book), gist(digest(own, livePools, livePlaces).book)); }
  const all = emptyBook(); for (const x of rows) follow(all, x.book);
  for (const token of all.tokens.keys()) assert.ok(whole(tokenIn(all, emptyBook(), token)), `${token}: more left a wallet than reached it`);
});

test("a server that wakes up starts from what was kept: the past is not read from the chain again", async () => {
  const c = made(5, 1000, 9000, 24, 700), n = node(c, 1000), k = shelf(); n.head = 8000;
  await checkAll(makePadHistory(n.src, k.keeper, OPT), c, 8000);
  assert.ok(k.m.size > 0);
  const cold = node(c, 1000); cold.head = 8000;
  await checkAll(makePadHistory(cold.src, k.keeper, OPT), c, 8000);
  assert.ok(cold.calls.every(([, lo]) => lo >= 8000 - 90 - 360), "only the blocks since the last kept stretch");
  assert.ok(cold.calls.length <= 14, `${cold.calls.length} questions`);
  // later on, with more of the past finished in the meantime
  const later = node(c, 1000); later.head = 9000;
  await checkAll(makePadHistory(later.src, k.keeper, OPT), c, 9000);
  assert.ok(later.calls.every(([, lo]) => lo > 7000), "what was kept is still used");
  // a keeper that forgets, or gives nonsense, costs a reading and nothing else
  for (const bad of [{ get: async () => { throw new Error("away"); }, put: async () => { throw new Error("full"); } }, { get: async () => "{}", put: async () => {} }, null]) {
    const m = node(c, 1000); m.head = 8000; await checkAll(makePadHistory(m.src, bad, OPT), c, 8000);
  }
});

test("block by block: each reading adds the new blocks only, and a block the node was late with is not missed", async () => {
  const c = made(29, 1000, 4000, 16, 700), n = node(c, 1000); let clock = 1e6; const h = makePadHistory(n.src, shelf().keeper, { ...OPT, now: () => clock });
  n.head = 2000; await checkAll(h, c, 2000);
  for (let head = 2003, k = 0; head < 4000; head += 7 + (k % 5) * 9, k++) {
    clock += 5000; n.head = head; const from = n.calls.length;
    n.late = k % 3 === 0 ? 6 : 0; // the newest blocks are missing from this answer
    await h.read(addr(0x7000));
    if (!n.late) { await checkAll(h, c, head); assert.ok(n.calls.slice(from).every(([, lo]) => lo >= head - 160)); }
  }
});

test("a trade that just landed: the answer comes from a reading begun after the question", async () => {
  const c = made(41, 1000, 3000, 8, 300), n = node(c, 1000), h = makePadHistory(n.src, null, OPT), token = [...c.truth.keys()][0];
  n.head = 2500; const early = h.read(token); // under way
  await new Promise((r) => setTimeout(r, 1));
  n.head = 3000; const now = await h.read(token, 0);
  same(now, upTo(c, token, 3000), "the new head"); await early;
  const n1 = n.calls.length; await Promise.all([...c.truth.keys()].map((t) => h.read(t)));
  assert.equal(n.calls.length, n1);
});

test("many pages asking for the chain as it is now: a few readings a second serve them all, each begun after its question", async () => {
  const c = made(43, 1000, 3000, 8, 300), n = node(c, 1000), h = makePadHistory(n.src, null, { ...OPT, gapMs: 120 }), token = [...c.truth.keys()][0];
  n.head = 2500; await h.read(token);
  const starts = [], head = n.src.head; n.src.head = async () => { starts.push(performance.now()); return head(); };
  await new Promise((r) => setTimeout(r, 130));
  const asked = performance.now(); let block = 2500;
  // forty questions within a third of a second, the chain moving on all the while
  await Promise.all(Array.from({ length: 40 }, async (_, k) => {
    await new Promise((r) => setTimeout(r, k * 8));
    const at = (n.head = ++block), got = await h.read(token, 0);
    assert.ok(got.trades.length >= upTo(c, token, at).trades.length, `the trades up to ${at}`);
  }));
  assert.ok(starts[0] - asked < 60, "the first is not kept waiting");
  assert.ok(starts.length >= 2 && starts.length <= 6, `${starts.length} readings for 40 questions`);
  for (let k = 1; k < starts.length; k++) assert.ok(starts[k] - starts[k - 1] >= 110, `${starts[k] - starts[k - 1]} ms apart`);
});

test("a refused question: no figure from half a stretch, what was finished stays, and the next reading completes it", async () => {
  const c = made(13, 1000, 6000, 20, 500), n = node(c, 1000), k = shelf(); let clock = 1e6;
  const h = makePadHistory(n.src, k.keeper, { ...OPT, now: () => clock }), token = [...c.truth.keys()][0];
  n.head = 6000; n.fail = (lo) => lo >= 4100;
  await assert.rejects(h.read(token), /refused/);
  const asked = n.calls.length; await assert.rejects(h.read(token), /refused/);
  assert.equal(n.calls.length, asked, "a node that just refused is left alone for a moment");
  clock += 5000; n.fail = () => false; const from = n.calls.length;
  await checkAll(h, c, 6000);
  assert.ok(n.calls.slice(from).every(([, lo]) => lo >= 1000 + 1440 * 2), "the finished stretches are not read again");
  // later refusals: the last whole reading stands for ten minutes, then it is unread
  clock += 60_000; n.fail = () => true; same(await h.read(token), upTo(c, token, 6000), "the last whole reading");
  clock += 700_000; await assert.rejects(h.read(token), /refused/);
});

test("missing transfers are noticed: never a wrong balance, and all of it is read again", async () => {
  const c = made(23, 1000, 5000, 12, 500), n = node(c, 1000), k = shelf(); let clock = 1e6, hole = true;
  const src = { ...n.src, logs: async (f, lo, hi) => (await n.src.logs(f, lo, hi)).filter((l) => !hole || l.topics[0] !== PAD_TOPIC.transfer || l.topics[2] === topic(PAD) || l.topics[1] !== topic(PAD)) };
  const h = makePadHistory(src, k.keeper, { ...OPT, now: () => clock }); n.head = 5000;
  const token = [...c.truth].find(([, t]) => t.trades.some((x) => x.side === "sell" && x.venue === "curve") && t.bal.size > 2)[0];
  await assert.rejects(h.read(token), /missing/);
  hole = false; clock += 5000;
  await checkAll(h, c, 5000);
});

test("a node that writes no times on its logs is asked for them; one that will not say keeps the stretch unread", async () => {
  const c = made(31, 1000, 3000, 9, 260), n = node(c, 1000); n.bare = true; n.head = 3000;
  await checkAll(makePadHistory(n.src, null, OPT), c, 3000);
  const m = node(c, 1000, { times: async () => new Map() }); m.bare = true; m.head = 3000;
  await assert.rejects(makePadHistory(m.src, null, OPT).read([...c.truth.keys()][0]), /time/);
  assert.deepEqual(untimed(liveLogs), []);
});

test("a trade whose wallet the transfers do not tell: its signer, and a stretch with an unread one is not kept", async () => {
  const c = made(7, 1000, 3000, 6, 200), blur = (l) => (l.topics[0] === PAD_TOPIC.transfer && l.topics[1] === topic(PM) ? { ...l, topics: [l.topics[0], l.topics[1], topic(DEAD)] } : l);
  const run = async (signers) => { const n = node(c, 1000, { signers }), k = shelf(); n.head = 3000; const src = { ...n.src, logs: async (f, lo, hi) => (await n.src.logs(f, lo, hi)).map(blur) }; const h = makePadHistory(src, k.keeper, OPT); const pooled = [...c.truth].find(([, t]) => t.trades.some((x) => x.venue === "pool" && x.side === "buy")); return { got: await h.read(pooled[0]).catch((e) => e), k }; };
  const known = await run(async (txs) => new Map(txs.map((t) => [t, addr(0x1234)])));
  const buys = (known.got.trades ?? []).filter((x) => x.venue === "pool" && x.side === "buy");
  if (known.got.trades) { assert.ok(buys.length > 0); assert.ok(buys.every((x) => x.trader === addr(0x1234))); }
  assert.ok((await run(async () => new Map())).k.m.size < known.k.m.size);
});
