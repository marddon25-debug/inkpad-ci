// Holders and launch time counted from the chain itself (lib/inkpad/holderBook.ts), and the quick search for a contract's
// first block (lib/inkpad/firstBlock.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { makeHolderBook } from "../lib/inkpad/holderBook.ts";
import { searchFirstBlock } from "../lib/inkpad/firstBlock.ts";

const ZERO = "0x" + "0".repeat(40);
const addr = (n) => "0x" + n.toString(16).padStart(40, "0");
/** A made-up chain: tokens minted at their own block to the pad, then moved about at random. */
function chain(seed, tokens, moves, head) {
  let s = seed; const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return s % n; };
  const logs = [], bal = new Map();
  tokens.forEach((t, i) => {
    const born = 1000 + i * 700, own = new Map([[addr(1), 10n ** 6n]]);
    logs.push({ token: t, from: ZERO, to: addr(1), value: 10n ** 6n, block: BigInt(born), time: born * 2 });
    for (let k = 0; k < moves; k++) {
      const held = [...own].filter(([, v]) => v > 0n), [from, v] = held[rnd(held.length)], to = v > 1n && rnd(9) === 0 ? ZERO : addr(2 + rnd(40)), value = to === ZERO ? v / 2n : rnd(5) === 0 ? v : BigInt(rnd(Number(v)) + 1);
      own.set(from, own.get(from) - value); if (to !== ZERO) own.set(to, (own.get(to) ?? 0n) + value);
      logs.push({ token: t, from, to, value, block: BigInt(born + 1 + Math.floor((k * (head - born - 2)) / moves)), time: null });
    }
    bal.set(t, own);
  });
  return { logs, truth: (t, upTo) => { const m = new Map(); for (const l of logs) if (l.token === t && l.block <= upTo) { if (l.from !== ZERO) m.set(l.from, (m.get(l.from) ?? 0n) - l.value); if (l.to !== ZERO) m.set(l.to, (m.get(l.to) ?? 0n) + l.value); } return [...m].filter(([, v]) => v > 0n).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)); } };
}
const T = [addr(0xa1), addr(0xa2), addr(0xa3)];
function node(c, head, over = {}) {
  const n = {
    now: head, asked: [], fail: () => false,
    src: {
      floor: 900n, step: 500n,
      head: async () => BigInt(n.now),
      firstBlock: async () => null,
      moves: async (tokens, lo, hi) => { n.asked.push([tokens.slice(), lo, hi]); await new Promise((r) => setTimeout(r, 1)); if (n.fail(lo, hi)) throw new Error("refused"); return c.logs.filter((l) => tokens.includes(l.token) && l.block >= lo && l.block <= hi); },
      ...over,
    },
  };
  return n;
}
const same = (held, truth) => assert.deepEqual(held.holders.map((h) => [h.address, h.raw]).sort(), truth.slice().sort());

test("every holder with the right balance, largest first, and the mint as the launch", async () => {
  const c = chain(7, T, 300, 9000), n = node(c, 9000), book = makeHolderBook(n.src);
  const [a, b, d] = await Promise.all(T.map((t) => book.read(t)));
  [a, b, d].forEach((h, i) => { same(h, c.truth(T[i], 9000n)); assert.equal(h.born.block, BigInt(1000 + i * 700)); assert.equal(h.born.time, (1000 + i * 700) * 2); });
  assert.ok(a.holders.every((h, i, l) => i === 0 || l[i - 1].raw >= h.raw));
  // three tokens asked for together cost one pass, and no block is read twice
  assert.equal(n.asked.length, Math.ceil((9000 - 900 + 1) / 500));
  assert.ok(n.asked.every(([t]) => t.length === 3));
  const spans = n.asked.map(([, lo, hi]) => [lo, hi]).sort((x, y) => Number(x[0] - y[0]));
  assert.equal(spans[0][0], 900n); assert.equal(spans.at(-1)[1], 9000n);
  assert.ok(spans.every(([lo], i) => i === 0 || lo === spans[i - 1][1] + 1n));
});

test("a later read adds the new blocks only, and a new token joins without upsetting the others", async () => {
  const c = chain(11, T, 200, 9000); let clock = 1_000_000;
  const n = node(c, 6000), book = makeHolderBook(n.src, { now: () => clock });
  same(await book.read(T[0]), c.truth(T[0], 6000n));
  const first = n.asked.length;
  same(await book.read(T[0]), c.truth(T[0], 6000n));
  assert.equal(n.asked.length, first, "still fresh: nothing is read");
  clock += 60_000; n.now = 9000;
  const [a, b] = await Promise.all([book.read(T[0]), book.read(T[1].toUpperCase().replace("0X", "0x"))]);
  same(a, c.truth(T[0], 9000n)); same(b, c.truth(T[1], 9000n));
  assert.ok(n.asked.slice(first).filter(([t]) => t.includes(T[0])).every(([, , hi]) => hi > 6000n), "blocks counted before are not read again for the first token");
});

test("a refused window: no figure at all, what was read is kept, and the next read finishes the count", async () => {
  const c = chain(5, T, 250, 9000), n = node(c, 9000); let clock = 5_000_000;
  const book = makeHolderBook(n.src, { now: () => clock, lanes: 4 });
  n.fail = (lo) => lo >= 5000n;
  assert.equal(await book.read(T[0]), null);
  n.fail = () => false; const before = n.asked.length;
  same(await book.read(T[0]), c.truth(T[0], 9000n));
  assert.ok(n.asked.slice(before).every(([, lo]) => lo >= 4000n), "the part already counted is not read again");
  // a refusal later on: the last whole count stands for a while, then it is unread
  clock += 60_000; n.now = 9400; n.fail = () => true;
  same(await book.read(T[0]), c.truth(T[0], 9000n));
  clock += 700_000;
  assert.equal(await book.read(T[0]), null);
});

test("missing transfers are noticed: a balance below zero is never shown, and a token with no mint is unread", async () => {
  const c = chain(3, T, 120, 9000), n = node(c, 9000), book = makeHolderBook({ ...n.src, moves: async (t, lo, hi) => (await n.src.moves(t, lo, hi)).filter((l) => l.from !== ZERO) });
  assert.equal(await book.read(T[0]), null);
  assert.equal(await makeHolderBook(n.src).read(addr(0xdead)), null);
});

test("an old pad and a young token: the count starts at the token's own first block", async () => {
  const c = chain(9, T, 50, 60_000), n = node(c, 60_000, { firstBlock: async (t) => BigInt(1000 + T.indexOf(t) * 700) });
  same(await makeHolderBook(n.src).read(T[2]), c.truth(T[2], 60_000n));
  assert.equal(n.asked.map(([, lo]) => lo).sort((a, b) => Number(a - b))[0], 2400n);
  const m = node(c, 60_000, { firstBlock: async () => { throw new Error("no history"); } });
  same(await makeHolderBook(m.src).read(T[2]), c.truth(T[2], 60_000n));
});

test("first block: exact for every place in the range, in few rounds, and null rather than a guess", async () => {
  for (const [lo, hi] of [[1n, 1n], [1n, 2n], [5n, 14n], [100n, 173n]]) for (let born = lo; born <= hi; born++) assert.equal(await searchFirstBlock(lo, hi, async (b) => b >= born), born);
  let rounds = 0, open = 0;
  const born = 64_181_003n;
  assert.equal(await searchFirstBlock(64_125_670n, 64_441_111n, async (b) => { if (open++ === 0) rounds++; await new Promise((r) => setTimeout(r, 1)); open--; return b >= born; }), born);
  assert.ok(rounds <= 7, `${rounds} rounds`);
  let n = 0;
  assert.equal(await searchFirstBlock(1n, 1000n, async (b) => { if (n++ % 5 === 0) throw new Error("busy"); return b >= 777n; }, async () => {}), 777n);
  assert.equal(await searchFirstBlock(1n, 1000n, async (b) => { if (b > 500n && b < 700n) throw new Error("gone"); return b >= 777n; }, async () => {}), null);
});
