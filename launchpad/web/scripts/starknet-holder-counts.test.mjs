import test from "node:test";
import assert from "node:assert/strict";
const { holderCounts, isFlagged, isDiamondHand } = await import("../lib/starknet/holderCounts.ts");

const NOW = 1_800_000_000;
const row = (x) => ({ address: "0x1", balance: 10, pct: null, kind: "wallet", bought: 10, sold: 0, buys: 1, sells: 0, investedUsd: 5, investedStrk: null, soldUsd: null, avgEntryUsd: null, entryMcapUsd: null, costUsd: null, boughtHeld: 10, realizedUsd: null, receivedTokens: 0, received: false, receivedOnly: false, allocation: 0, firstBuy: NOW - 1000, since: NOW - 1000, firstTrade: NOW - 1000, lastTrade: NOW - 1000, reentries: 0, ...x });
const o = { key: (a) => a.toLowerCase(), mine: new Set(["0xdesk"]), insiders: new Set(["0xdev"]), nowSec: NOW };

test("counts holders now, unflagged, new, exited and re-entered (owner 2026-12-12)", () => {
  const rows = [
    row({ address: "0xa" }), // organic, new in 24h
    row({ address: "0xb", since: NOW - 3 * 86_400 }), // organic, new in 7d
    row({ address: "0xdesk" }), // ours
    row({ address: "0xdev" }), // insider
    row({ address: "0xalloc", receivedOnly: true, allocation: 5, buys: 0 }), // allocation-only
    row({ address: "0xpool", kind: "pool" }), // pool: not a holder wallet
    row({ address: "0xx1", balance: 0, exited: true, sells: 1, lastTrade: NOW - 100 }), // exited today, organic
    row({ address: "0xx2", balance: 0, exited: true, sells: 1, lastTrade: NOW - 5 * 86_400, reentries: 1 }), // exited earlier
    row({ address: "0xdesk2", balance: 0, exited: true, sells: 1 }),
    row({ address: "0xA" }), // the same wallet as 0xa: counted once
  ];
  const c = holderCounts(rows, { ...o, mine: new Set(["0xdesk", "0xdesk2"]) });
  assert.equal(c.holdersNow, 5);
  assert.equal(c.unflaggedNow, 2);
  assert.equal(c.new24h, 4);
  assert.equal(c.new7d, 5);
  assert.equal(c.exited, 3);
  assert.equal(c.exitedUnflagged, 2);
  assert.equal(c.exited24h, 2);
  assert.equal(c.reentered, 1);
});

test("unknown hold start is never counted as new; a never-traded zero row is not an investor", () => {
  const c = holderCounts([row({ address: "0xa", since: null }), row({ address: "0xz", balance: 0, buys: 0, sells: 0 })], o);
  assert.equal(c.new24h, 0);
  assert.equal(c.exited, 0);
  assert.equal(isFlagged(row({ platform: true }), o), true);
});

test("diamond hands: bought, never sold, still holding, and not ours / platform / insider / allocation / creator (owner 2026-12-12)", () => {
  const d = (x) => isDiamondHand(row(x), { ...o, creator: "0xcreator" });
  assert.equal(d({ address: "0xa" }), true);
  assert.equal(d({ address: "0xa", sells: 1, sold: 2 }), false, "sold some");
  assert.equal(d({ address: "0xa", balance: 0, exited: true }), false, "exited");
  assert.equal(d({ address: "0xdesk" }), false, "our wallet");
  assert.equal(d({ address: "0xdev" }), false, "insider");
  assert.equal(d({ address: "0xp", platform: true }), false, "platform");
  assert.equal(d({ address: "0xr", receivedOnly: true, buys: 0, bought: 0 }), false, "received only");
  assert.equal(d({ address: "0xcreator" }), false, "creator");
  assert.equal(d({ address: "0xpool", kind: "pool" }), false, "pool");
});
