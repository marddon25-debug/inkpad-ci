// The explorer's 1,000-log limit: no trade past it may be lost, and none counted twice (lib/inkpad/logPages.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { LOG_PAGE, pagedLogs } from "../lib/inkpad/logPages.ts";

const hex = (n) => `0x${n.toString(16)}`;
/** `blocks` blocks from 100 on, `per` logs in each (one transaction per block) */
const chain = (blocks, per) => Array.from({ length: blocks }, (_, b) => Array.from({ length: per }, (_, i) => ({ blockNumber: hex(100 + b), transactionHash: hex(7000 + b), logIndex: hex(i) }))).flat();
const node = (logs, cap = Infinity) => {
  const asked = [];
  return { asked, ask: async (from) => { asked.push(from); return logs.filter((l) => BigInt(l.blockNumber) >= from).slice(0, cap); } };
};
const once = (got, made) => { assert.equal(got.length, made); assert.equal(new Set(got.map((l) => `${l.transactionHash}:${l.logIndex}`)).size, made); };

test("an explorer that stops at 1,000 logs: every trade once, also those of the transaction it cut", async () => {
  for (const [blocks, per] of [[25, 60], [84, 60], [3000, 1], [17, 500]]) {
    const logs = chain(blocks, per), n = node(logs, LOG_PAGE);
    once(await pagedLogs(n.ask, 100n, 10_000n), blocks * per);
  }
});

test("a node without the limit is asked once; exactly 1,000 logs cost one more look", async () => {
  const free = node(chain(84, 60));
  once(await pagedLogs(free.ask, 100n, 10_000n), 5040);
  assert.equal(free.asked.length, 1);
  const round = node(chain(20, 50), LOG_PAGE);
  once(await pagedLogs(round.ask, 100n, 10_000n), 1000);
  assert.equal(round.asked.length, 2);
  const none = node([], LOG_PAGE);
  once(await pagedLogs(none.ask, 100n, 10_000n), 0);
  assert.equal(none.asked.length, 1);
});

test("one block that fills a page by itself does not hang the read, and the range's end is respected", async () => {
  const n = node(chain(3, 1200), LOG_PAGE);
  const got = await pagedLogs(n.ask, 100n, 10_000n);
  assert.equal(got.length, 3000); // 1,000 of each block: the explorer has no way to give the rest
  const end = node(chain(1, 1000), LOG_PAGE);
  once(await pagedLogs(end.ask, 100n, 100n), 1000);
  assert.equal(end.asked.length, 1);
});
