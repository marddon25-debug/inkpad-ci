// One chart for a multi-chain token (lib/multichain/fillMerge.ts): each remote fill shows once, in its replay's place,
// tagged with its chain + taker; pending fills show at once and are replaced (same tape key) when the replay lands.
// The live proof on the testnet runs: scripts/multichain-chart-proof.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { mergeRemoteFills, fillHomeAmounts, starknetFillHome } = await import("../lib/multichain/fillMerge.ts");
const { homeOfCopy, oraclePoolsFor, remoteChain } = await import("../lib/multichain/oraclePools.ts");
const { tapeKey } = await import("../lib/bundleDesk.ts");

const KEEPER = "0x6396875cdfb0377b1f95ee3263ca68d41959a6cd";
const E18 = 10n ** 18n, E6 = 10n ** 6n;
const tr = (time, side, tok, q, trader, tx, price = q / tok) => ({ time, side, priceBase: price, baseAmount: q, tokenAmount: tok, trader, txHash: tx, venue: "pool" });
const fill = (o) => ({ chainId: 46630, pool: "0xhook", taker: "0xtaker", isBuy: true, exactIn: true, replayed: true, ...o });
const opts = { keepers: new Set([KEEPER]), tokenDecimals: 18, quoteDecimals: 6 };

test("gross home amounts: the fee is on the unspecified side (output for exact in, input for exact out)", () => {
  // buy exact in: 5 USDC in, 990 tokens net + 10 fee out
  assert.deepEqual(fillHomeAmounts({ isBuy: true, homeAmountSpecified: -5n * E6, homeAmountOther: 990n * E18, homeFee: 10n * E18 }), { exactIn: true, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 });
  // buy exact out: 1000 tokens out, 5.05 USDC paid incl 0.05 fee
  assert.deepEqual(fillHomeAmounts({ isBuy: true, homeAmountSpecified: 1000n * E18, homeAmountOther: 5_050_000n, homeFee: 50_000n }), { exactIn: false, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 });
  // sell exact in: 1000 tokens in, 4.95 USDC net + 0.05 fee
  assert.deepEqual(fillHomeAmounts({ isBuy: false, homeAmountSpecified: -1000n * E18, homeAmountOther: 4_950_000n, homeFee: 50_000n }), { exactIn: true, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 });
  // sell exact out: 5 USDC out, 1010 tokens paid incl 10 fee
  assert.deepEqual(fillHomeAmounts({ isBuy: false, homeAmountSpecified: 5n * E6, homeAmountOther: 1010n * E18, homeFee: 10n * E18 }), { exactIn: false, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 });
});

test("a Starknet Fill's data (the viewer's own receipt) gives the same home amounts as the server's read", () => {
  const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
  const u = (x) => [x & ((1n << 128n) - 1n), x >> 128n];
  // a sell exact in: 1000 tokens in (home specified -1000e18, a negative felt), 4.95 USDC net + 0.05 fee
  const data = ["0", ...u(1000n * E18), ...u(7n * E18), ...u(50_000n), "3", "1", P - 1000n * E18, ...u(4_950_000n), "0"].map((x) => "0x" + BigInt(x).toString(16));
  assert.deepEqual(starknetFillHome(data), { isBuy: false, exactIn: true, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 });
});

test("a replay becomes its fill: same place, price and amounts; the fill's chain, taker, tx and time", () => {
  const home = [tr(100, "buy", 10, 1, "0xa", "0x1"), tr(130, "buy", 1000, 5, KEEPER, "0xreplay", 0.006), tr(140, "sell", 20, 2, "0xb", "0x2")];
  const m = mergeRemoteFills(home, [fill({ id: 1, tx: "0xfill", time: 120, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 })], opts);
  assert.equal(m.trades.length, 3);
  assert.equal(m.matched, 1);
  const f = m.trades[1];
  assert.deepEqual([f.priceBase, f.tokenAmount, f.baseAmount, f.side], [0.006, 1000, 5, "buy"]);
  assert.deepEqual([f.trader, f.txHash, f.fromChain, f.homeTx, f.time], ["0xtaker", "0xfill", 46630, "0xreplay", 120]);
  assert.ok(m.trades.every((t) => t.trader !== KEEPER), "the tape never shows the keeper for a fill");
});

test("an Arc trade between the fill and its replay: the fill's time is clamped (price order kept, candles never step back)", () => {
  const home = [tr(100, "sell", 50, 3, "0xa", "0x1"), tr(130, "buy", 1000, 5, KEEPER, "0xreplay")];
  const m = mergeRemoteFills(home, [fill({ id: 1, tx: "0xfill", time: 90, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 })], opts);
  assert.deepEqual(m.trades.map((t) => [t.txHash, t.time]), [["0x1", 100], ["0xfill", 100]]);
});

test("pending fill shows at once; its replay replaces it under the same tape key (never twice on a live tape)", () => {
  const f = fill({ id: 7, tx: "0xfill", time: 200, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 });
  const before = mergeRemoteFills([tr(150, "sell", 1, 1, "0xa", "0x1")], [{ ...f, replayed: false }], opts);
  assert.equal(before.pending, 1);
  const p = before.trades.find((t) => t.pending);
  assert.equal(p.priceBase, 0.005);
  const after = mergeRemoteFills([tr(150, "sell", 1, 1, "0xa", "0x1"), tr(203, "buy", 1000, 5, KEEPER, "0xreplay", 0.0051)], [f], opts);
  const r = after.trades.find((t) => t.fromChain);
  assert.equal(tapeKey(p), tapeKey(r), "same key: the live tape swaps the row in place");
  // the page keys rows by `${venue}:${tapeKey}` (a pending row without the venue doubled on a live tape, found in the UI run)
  assert.equal(`${p.venue}:${tapeKey(p)}`, `${r.venue}:${tapeKey(r)}`, "the same venue too");
  assert.equal(after.trades.length, 2);
});

test("the same amounts again and again (a trader selling 15 each time): each fill takes its own replay, in order; a live poll's window reaches back far enough to hold the older replays", () => {
  const sell = (t, tx) => tr(t, "sell", 15, 0.0015, KEEPER, tx, 0.0001);
  const home = [sell(110, "0xr18"), sell(300, "0xr20")];
  const fills = [fill({ id: 18, tx: "0xf18", time: 105, isBuy: false, tokenRaw: 15n * E18, quoteRaw: 1500n }), fill({ id: 20, tx: "0xf20", time: 295, isBuy: false, tokenRaw: 15n * E18, quoteRaw: 1500n })];
  const m = mergeRemoteFills(home, fills, opts);
  assert.deepEqual(m.trades.map((t) => [t.txHash, t.homeTx, t.homeTime]), [["0xf18", "0xr18", 110], ["0xf20", "0xr20", 300]]);
  // a window that starts after the older replay: the older fill is left out by the route (lib/server/remoteFills.ts
  // MERGE_LOOKBACK_S); were it passed in, it would take the newer replay: the reason the window reaches back
  const wrong = mergeRemoteFills([sell(300, "0xr20")], fills, opts);
  assert.equal(wrong.trades[0].txHash, "0xf18", "(the hazard the lookback removes)");
  assert.equal(mergeRemoteFills([sell(300, "0xr20")], fills.filter((f) => f.time >= 290 - 60), opts).trades[0].txHash, "0xf20");
});

test("a replayed fill whose replay the home list doesn't reach yet (indexer behind the keeper) stays pending, not dropped", () => {
  const home = [tr(100, "buy", 10, 1, "0xa", "0x1")];
  const m = mergeRemoteFills(home, [fill({ id: 9, tx: "0xfill", time: 140, tokenRaw: 1000n * E18, quoteRaw: 5n * E6, replayed: true })], opts);
  assert.equal(m.pending, 1);
  assert.equal(m.trades.find((t) => t.txHash === "0xfill").pending, true);
});

test("unmatched: a keeper trade with no fill stays a normal trade; a replayed fill with no replay listed is left out", () => {
  const home = [tr(200, "buy", 10, 1, KEEPER, "0xk")];
  const m = mergeRemoteFills(home, [fill({ id: 1, tx: "0xfill", time: 50, tokenRaw: 999n * E18, quoteRaw: 5n * E6 })], opts);
  assert.equal(m.trades.length, 1);
  assert.equal(m.trades[0].trader, KEEPER);
  assert.equal(m.unmatchedReplays, 1);
  assert.equal(m.matched, 0);
});

test("two chains' fills replayed in one interleaved order each match their own replay once", () => {
  const home = [tr(110, "buy", 1000, 5, KEEPER, "0xr1"), tr(111, "sell", 400, 2, KEEPER, "0xr2"), tr(112, "buy", 1000, 5, KEEPER, "0xr3")];
  const fills = [
    fill({ id: 1, tx: "0xrh1", time: 100, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 }),
    fill({ chainId: 23448591, pool: "0xsn", id: 1, tx: "0xsn1", time: 105, isBuy: false, tokenRaw: 400n * E18, quoteRaw: 2n * E6 }),
    fill({ id: 2, tx: "0xrh2", time: 108, tokenRaw: 1000n * E18, quoteRaw: 5n * E6 }),
  ];
  const m = mergeRemoteFills(home, fills, opts);
  assert.equal(m.matched, 3);
  assert.deepEqual(m.trades.map((t) => t.txHash), ["0xrh1", "0xsn1", "0xrh2"]);
  assert.deepEqual(m.trades.map((t) => t.homeTx), ["0xr1", "0xr2", "0xr3"]);
});

test("the registry: copies resolve to their home token; remote chains are labelled; Starknet ids match unpadded", () => {
  assert.deepEqual(homeOfCopy(46630, "0x7d379b6f9ac0a68285a3e84dec1a14d6034fbd4f"), { home: 5042002, homeToken: "0x41617d2ae099941eb23f642b40c0e146f138f19a" });
  assert.deepEqual(homeOfCopy(23448591, "0x771534967f6e93b6e2163d034c2321161de1306d9b122c3a046195b932ede7")?.home, 5042002);
  assert.equal(homeOfCopy(46630, "0x41617d2ae099941eb23f642b40c0e146f138f19a"), null);
  assert.equal(remoteChain(46630).label, "Robinhood");
  assert.equal(remoteChain(23448591).label, "Starknet");
  assert.ok(oraclePoolsFor(5042002, "0x41617d2ae099941eb23f642b40c0e146f138f19a").some((p) => p.kind === "hook"));
});
