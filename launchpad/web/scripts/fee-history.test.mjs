// Creator fees PAID to date (lib/feeHistory.ts, run by lib/server/feeHistory.ts): the decoding and
// attribution rules, offline. The levy rules mirror LaunchToken._update (the levy Transfer is emitted
// before the buyer's own) and LaunchRouter.sell (fees first, the seller's payout last).
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { levyFromTransfers, distributedCreator, historyProgress, historySynced, snCollected, snCurveLp, snCurveTrade } from "../lib/feeHistory.ts";
import { chainTotals, groupByCreator, paidText } from "../lib/fees.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const T = "0x1111111111111111111111111111111111111111", Q = "0x3600000000000000000000000000000000000000";
const POOL = "0x2222222222222222222222222222222222222222", ROUTER = "0x3333333333333333333333333333333333333333";
const CREATOR = "0x4444444444444444444444444444444444444444", BUYER = "0x5555555555555555555555555555555555555555", PLAT = "0x6666666666666666666666666666666666666666";
const tokens = new Map([[T, { pool: POOL, quote: Q, treasury: CREATOR }]]);
const routers = new Set([ROUTER]);
const x = (address, from, to, value, tx, logIndex) => ({ address, from, to, value, tx, logIndex });

test("buy levy: Transfer(pool -> treasury) followed by the buyer's own transfer counts", () => {
  const logs = [x(T, POOL, CREATOR, 30n, "0xa", 1), x(T, POOL, PLAT, 5n, "0xa", 2), x(T, POOL, BUYER, 965n, "0xa", 3)];
  assert.deepEqual(levyFromTransfers(logs, tokens, routers).get(T), { token: 30n, quote: 0n });
});

test("the creator buying their own token: only the levy counts, not the purchase", () => {
  const logs = [x(T, POOL, CREATOR, 30n, "0xb", 1), x(T, POOL, CREATOR, 970n, "0xb", 2)];
  assert.deepEqual(levyFromTransfers(logs, tokens, routers).get(T), { token: 30n, quote: 0n });
  // an untaxed buy by the creator (a single transfer) is not tax
  assert.equal(levyFromTransfers([x(T, POOL, CREATOR, 1000n, "0xc", 1)], tokens, routers).get(T), undefined);
});

test("sell tax through the router: quote to the treasury that is not the seller's payout", () => {
  const logs = [
    x(T, ROUTER, POOL, 1000n, "0xd", 1), // the router selling T into the pool identifies the token
    x(Q, POOL, ROUTER, 100n, "0xd", 2),
    x(Q, ROUTER, PLAT, 1n, "0xd", 3),
    x(Q, ROUTER, CREATOR, 3n, "0xd", 4), // tax
    x(Q, ROUTER, BUYER, 96n, "0xd", 5), // payout
  ];
  assert.deepEqual(levyFromTransfers(logs, tokens, routers).get(T), { token: 0n, quote: 3n });
  // the creator selling: tax then their own payout, both to the creator; only the first is tax
  const own = [x(T, ROUTER, POOL, 1000n, "0xe", 1), x(Q, ROUTER, CREATOR, 3n, "0xe", 3), x(Q, ROUTER, CREATOR, 96n, "0xe", 4)];
  assert.deepEqual(levyFromTransfers(own, tokens, routers).get(T), { token: 0n, quote: 3n });
});

test("a treasury that is a vault is never counted from transfers (Distributed counts it)", () => {
  const vaulted = new Map([[T, { pool: POOL, quote: Q, treasury: "" }]]);
  const logs = [x(T, POOL, CREATOR, 30n, "0xa", 1), x(T, POOL, BUYER, 970n, "0xa", 2)];
  assert.equal(levyFromTransfers(logs, vaulted, routers).size, 0);
});

test("Distributed: the creator's token and quote parts", () => {
  const w = (n) => BigInt(n).toString(16).padStart(64, "0");
  assert.deepEqual(distributedCreator("0x" + w(7) + w(1) + w(9) + w(2) + w(3)), [7n, 9n]);
  assert.equal(distributedCreator("0x" + w(1)), null);
});

test("progress and synced never call a partial history complete", () => {
  const segs = [{ tokens: ["a"], from: "100", cursor: "150", until: null }];
  assert.equal(historyProgress(segs, 199n), 0.5);
  assert.equal(historySynced(segs, 199n), false);
  assert.equal(historySynced([{ ...segs[0], cursor: "200" }], 199n), true);
  // a catch-up segment still open keeps the whole history unsynced
  const two = [{ tokens: ["a"], from: "100", cursor: "200", until: null }, { tokens: ["b"], from: "50", cursor: "60", until: "99" }];
  assert.equal(historySynced(two, 199n), false);
  assert.ok(historyProgress(two, 199n) < 1);
  assert.equal(paidText({ state: "syncing", progress: 0.374, creatorUsd: 12 }), "Syncing (37% of history)");
  assert.equal(paidText({ state: "synced", progress: 1, creatorUsd: 12 }), "$12.00");
});

test("chain paid totals: null (not partial) while any row is syncing", () => {
  const row = (state, usd) => ({ creatorUsd: 1, platformUsd: 1, totalUsd: 2, unread: [], paid: { state, progress: 0.5, creatorUsd: usd, platformLpUsd: 0 } });
  assert.equal(chainTotals([row("synced", 3), row("syncing", null)]).paidCreatorUsd, null);
  assert.equal(chainTotals([row("synced", 3), row("synced", 4)]).paidCreatorUsd, 7);
});

test("per-creator view: one creator's tokens summed, syncing shown as syncing", () => {
  const r = (token, creator, pending, paid) => ({ chain: "arc-mainnet", token, symbol: token, href: "", creatorAddress: creator, creatorUsd: pending, paid });
  const g = groupByCreator([
    r("A", CREATOR, 1, { state: "synced", progress: 1, creatorUsd: 5 }),
    r("B", CREATOR.toUpperCase().replace("0X", "0x"), 2, { state: "synced", progress: 1, creatorUsd: 6 }),
    r("C", BUYER, 3, { state: "syncing", progress: 0.2, creatorUsd: null }),
  ]);
  const a = g.find((x) => x.creator.toLowerCase() === CREATOR);
  assert.equal(a.tokens.length, 2);
  assert.equal(a.pendingUsd, 3);
  assert.deepEqual(a.paid, { state: "synced", progress: 1, usd: 11 });
  assert.equal(g.find((x) => x.creator === BUYER).paid.state, "syncing");
});

const u = (n) => ["0x" + BigInt(n).toString(16), "0x0"];
test("Starknet locker v4 Collected: creator part + tax kept; refuses an unknown layout", () => {
  // quote_amount, token_amount, then 9 u256: platQ, holdQ, creQ, platT, burnT, creT, taxQ, taxT, taxBurn
  const data = ["0x64", "0xc8", ...u(10), ...u(20), ...u(30), ...u(40), ...u(50), ...u(60), ...u(70), ...u(80), ...u(8)];
  const p = snCollected("v4", ["0xsel", "0x1", "0xabc"], data);
  assert.deepEqual(p, { token: "0xabc", creatorQuote: 100n, creatorToken: 132n, platformQuote: 10n, platformToken: 40n });
  assert.equal(snCollected("v4", ["0xsel", "0x1", "0xabc"], data.slice(1)), null);
});

test("Starknet v5 / fee locker: a zero paid-to address means the community, not the creator", () => {
  const v5 = ["0x64", "0xc8", ...u(10), ...u(20), ...u(30), ...u(40), ...u(50), ...u(60), ...u(70), ...u(80), ...u(8), "0x0", "0x9", ...u(5)];
  assert.deepEqual(snCollected("v5", ["0xsel", "0x1", "0xabc"], v5), { token: "0xabc", creatorQuote: 70n, creatorToken: 72n, platformQuote: 10n, platformToken: 40n });
  // fee locker: bps, platQ, platT, holdQ, creQ, burnT, creT, taxQ, taxT, taxBurn, creator_paid_to, tax_paid_to, rewards
  const fee = ["0x64", "0xc8", "0x64", ...u(11), ...u(22), ...u(33), ...u(44), ...u(55), ...u(66), ...u(77), ...u(88), ...u(8), "0x5", "0x6", ...u(1)];
  assert.deepEqual(snCollected("fee", ["0xsel", "0x1", "0xabc"], fee), { token: "0xabc", creatorQuote: 121n, creatorToken: 146n, platformQuote: 11n, platformToken: 22n });
});

test("Starknet curve pad: LpFeesCollected and the per-trade creator fee", () => {
  const lp = [...u(100), ...u(50), ...u(80), ...u(40), "0x7"];
  assert.deepEqual(snCurveLp(["0xsel", "0xabc"], lp), { token: "0xabc", creatorQuote: 40n, creatorToken: 80n, platformQuote: 10n, platformToken: 20n });
  assert.deepEqual(snCurveLp(["0xsel", "0xabc"], [...lp.slice(0, 8), "0x0"]).creatorQuote, 0n, "community: not paid to the creator");
  const trade = ["0xr", "0x1", ...u(1), ...u(2), ...u(3), ...u(4), ...u(5), ...u(6), ...u(7), ...u(8), ...u(9), ...u(10), "0x99"];
  assert.deepEqual(snCurveTrade(["0xsel", "0xabc", "0xu"], trade), { token: "0xabc", creatorQuote: 5n, creatorToken: 0n, platformQuote: 4n, platformToken: 0n });
});

test("the indexer reuses the shared paced log gate and the app's durable store", () => {
  const src = fs.readFileSync(path.join(root, "lib/server/feeHistory.ts"), "utf8");
  assert.match(src, /from "\.\/logSweep"/);
  assert.match(src, /logGate\(c\.cfg\)/);
  assert.match(src, /from "\.\/kv"/);
  assert.ok(!/[–—]/.test(src + fs.readFileSync(path.join(root, "lib/feeHistory.ts"), "utf8")));
});
