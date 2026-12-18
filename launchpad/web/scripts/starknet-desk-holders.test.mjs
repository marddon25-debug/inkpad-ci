// The Starknet bundle desk's Holder book (owner 2026-12-12): every holder (the server's Transfer scan) with figures from
// the token's whole stored tape (lib/starknet/holderPnl.ts, lib/server/starknet/holderBook.ts), full desk width,
// sortable, filters that never hide an insider, and the terminal's DEV / linked markers unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { bookSummary, filterRows, holderFigures, holderRows, holdText, pnlBooks, rowFigures, walletBooks } from "../lib/starknet/holderPnl.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const key = (a) => a.toLowerCase();
const T = (time, side, tokenAmount, valueUsd, trader = "0xA", quoteStrk = null) => ({ time, side, tokenAmount, valueUsd, trader, quoteStrk });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("average-cost basis: realized at what the sells received, unrealized at the price now", () => {
  // buy 100 for $10, buy 100 for $30 (avg $0.20), sell 50 for $15 -> realized 15 - 10 = +5; 150 left cost $30
  const b = pnlBooks([T(300, "sell", 50, 15), T(100, "buy", 100, 10), T(200, "buy", 100, 30)], key).get("0xa");
  near(b.realizedUsd, 5);
  const f = holderFigures(b, 150, 0.3, 100 + 3 * 3600 + 12 * 60);
  near(f.costUsd, 30);
  near(f.unrealizedUsd, 150 * 0.3 - 30);
  near(f.totalUsd, 5 + 15);
  assert.equal(f.received, false);
  assert.equal(f.held, "3h 12m");
});

test("holder book row: invested, sold, entry, counts, P&L in USD and %", () => {
  const trades = [T(100, "buy", 100, 10, "0xA", 100), T(200, "buy", 100, 30, "0xA", 300), T(300, "sell", 50, 15, "0xA", 140)];
  const books = walletBooks(trades, key);
  const [r] = holderRows([{ address: "0xA", balance: 150 }], books, { supply: 1000, key });
  assert.equal(r.kind, "wallet");
  near(r.pct, 15);
  near(r.investedUsd, 40);
  near(r.investedStrk, 400);
  near(r.soldUsd, 15);
  near(r.avgEntryUsd, 0.2);
  near(r.entryMcapUsd, 200);
  assert.equal(r.buys, 2);
  assert.equal(r.sells, 1);
  near(r.realizedUsd, 5);
  assert.equal(r.received, false);
  assert.equal(r.firstBuy, 100);
  assert.equal(r.since, 100);
  const f = rowFigures(r, 0.3, 100 + 3600);
  near(f.unrealizedUsd, 15);
  near(f.totalUsd, 20);
  near(f.totalPct, 50);
  assert.equal(f.held, "1h 0m");
  // a buy quoted in another asset: the STRK total is unknown, never a partial sum
  const mixed = walletBooks([T(1, "buy", 10, 5, "0xB", 50), T(2, "buy", 10, 5, "0xB", null)], key).get("0xb");
  assert.equal(mixed.investedStrk, null);
});

test("received: only what buys minus sells don't explain; cost stays the bought part; allocations named", () => {
  const books = walletBooks([T(10, "buy", 100, 20, "0xA")], key, new Map([["0xc", { tokens: 50, at: 5 }]]));
  const alloc = new Map([["0xc", 50]]);
  const rows = holderRows([{ address: "0xA", balance: 400 }, { address: "0xB", balance: 70 }, { address: "0xC", balance: 50 }, { address: "0xA2", balance: 101 }], books, { supply: 1000, key, allocations: alloc, launchAt: 5 });
  const [a, b, c, a2] = rows;
  assert.equal(a.received, true);
  assert.equal(a.receivedOnly, false);
  near(a.receivedTokens, 300);
  near(a.costUsd, 20); // the bought part only
  near(rowFigures(a, 1, 20).unrealizedUsd, 100 - 20);
  assert.equal(b.receivedOnly, true);
  assert.equal(b.investedUsd, null);
  assert.equal(rowFigures(b, 1, 20).unrealizedUsd, null);
  assert.equal(b.since, null);
  assert.equal(c.receivedOnly, true);
  near(c.allocation, 50);
  assert.equal(c.since, 5); // held since the launch allocation
  assert.equal(a2.received, true); // no book at all: received
  // within the slack (tax rounding): not received
  const [d] = holderRows([{ address: "0xA", balance: 102 }], books, { supply: 1000, key, slack: 0.03 });
  assert.equal(d.received, false);
});

test("hold time restarts when a position goes to zero and back", () => {
  const b = walletBooks([T(10, "buy", 100, 10), T(20, "sell", 100, 12), T(50, "buy", 10, 1)], key).get("0xa");
  assert.equal(b.heldSince, 50);
  assert.equal(b.firstBuy, 10);
});

test("pools and contracts tagged, out of the stats; filters never hide an insider", () => {
  const books = walletBooks([T(1, "buy", 100, 10, "0xA"), T(2, "buy", 10, 1, "0xD")], key);
  const rows = holderRows([{ address: "0xPOOL", balance: 900 }, { address: "0xA", balance: 100 }, { address: "0xR", balance: 5 }, { address: "0xD", balance: 10 }, { address: "0xDEV", balance: 50 }, { address: "0xPLAT", balance: 3 }], books,
    { supply: 2000, key, pools: new Map([["0xpool", "Ekubo pools"]]), platform: new Set(["0xplat"]) });
  assert.equal(rows[0].kind, "pool");
  assert.equal(rows[0].received, false);
  const base = { mine: new Set(["0xd"]), insiders: new Set(["0xdev"]), hideOurs: false, hideReceived: false, hideContracts: false, minBalance: 0, minInvestedUsd: 0, key };
  assert.equal(filterRows(rows, base).length, 6);
  const keep = (f) => filterRows(rows, { ...base, ...f }).map((r) => r.address);
  assert.deepEqual(keep({ hideContracts: true }), ["0xA", "0xR", "0xD", "0xDEV", "0xPLAT"]);
  assert.deepEqual(keep({ hideOurs: true }), ["0xPOOL", "0xA", "0xR", "0xDEV"]); // desk + platform wallets
  assert.deepEqual(keep({ hideReceived: true }), ["0xPOOL", "0xA", "0xD", "0xDEV"]); // the insider stays though received-only
  assert.deepEqual(keep({ minBalance: 50, hideContracts: true }), ["0xA", "0xDEV"]);
  assert.deepEqual(keep({ minInvestedUsd: 5, hideContracts: true }), ["0xA", "0xDEV"]);
  const s = bookSummary(rows, 0.2, 10);
  assert.equal(s.wallets, 5);
  near(s.investedUsd, 11);
  near(s.unrealizedUsd, (100 * 0.2 - 10) + (10 * 0.2 - 1));
});

test("hold time text", () => {
  assert.equal(holdText(30), "<1m");
  assert.equal(holdText(3 * 3600 + 12 * 60 + 5), "3h 12m");
  assert.equal(holdText(2 * 86400 + 4 * 3600), "2d 4h");
  assert.equal(holdText(-1), "-");
});

test("wiring: full width under the chart, the server book, one row per swap, markers unchanged", () => {
  const chart = read("components/bundle/DeskChart.tsx");
  const ui = read("components/bundle/DeskHolders.tsx");
  const term = read("app/(site)/terminal/[address]/page.tsx");
  const srv = read("lib/server/starknet/holderBook.ts");
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(chart, /const DeskHolders = dynamic\(\(\) => import\("@\/components\/bundle\/DeskHolders"\)/);
  assert.match(chart, /<DeskHolders token=\{token\} d=\{m\.d\} /);
  assert.doesNotMatch(chart, /lg:grid-cols-3/, "Holders has its own full-width row");
  assert.match(ui, /\/api\/starknet\/holder-book\?token=/);
  assert.match(ui, /Holder book: \{total\.toLocaleString\("en-US"\)\} holders scanned/);
  assert.doesNotMatch(ui, /trade-index/);
  // the whole stored tape through snGuard (oneRowPerSwap), the scan with no cap, a per-token cache
  const book = ix.slice(ix.indexOf("export function snStoredBook"), ix.indexOf("export function terminalLiveAnswer"));
  assert.match(book, /readTrades<T>\(id, \{ limit: MAX_ROWS_PER_STREAM \}\)/);
  assert.match(book, /snGuard\(id, raw\)/);
  assert.match(srv, /scanHolders\([^)]*, Infinity\)/);
  assert.match(srv, /HOLDER_BOOK_CACHE_MS = 180_000/);
  assert.match(srv, /setTimeout\(\(\) => r\(null\), SCAN_WAIT_MS\)/);
  const marker = (s) => s.match(/\{devs\.has\(canonical\((?:h|r)\.address\)\) && \(insider\((?:h|r)\.address\) === "LINKED" \? [^\n]*?>DEV<\/span>\)\}/)?.[0];
  // the desk (owner's own tool) keeps its DEV / linked markers; the public terminal holders list tags only the
  // deployer wallet (owner 2026-12-14: "1 deployer wallet per project")
  assert.ok(marker(ui));
  assert.ok(!marker(term));
  assert.match(term, /snDeployer && canonical\(h\.address\) === canonical\(snDeployer\) && <span [^>]*title="The wallet that deployed this token">DEV<\/span>/);
});

test("Hide launch allocations: hides allocation-only wallets, keeps buyers with an allocation and the DEV wallet (owner 2026-12-12)", async () => {
  const { filterRows } = await import("../lib/starknet/holderPnl.ts");
  const base = { kind: "wallet", platform: false, balance: 10, investedUsd: null };
  const rows = [
    { ...base, address: "0xa", allocation: 5, receivedOnly: true },
    { ...base, address: "0xb", allocation: 5, receivedOnly: false },
    { ...base, address: "0xdev", allocation: 5, receivedOnly: true },
    { ...base, address: "0xc", allocation: 0, receivedOnly: false },
  ];
  const f = { mine: new Set(), insiders: new Set(["0xdev"]), creator: "0xdev", hideOurs: false, hideReceived: false, hideAllocations: true, hideContracts: false, minBalance: 0, minInvestedUsd: 0, key: (a) => a };
  assert.deepEqual(filterRows(rows, f).map((r) => r.address), ["0xb", "0xdev", "0xc"]);
  assert.equal(filterRows(rows, { ...f, hideAllocations: false }).length, 4);
});

test("past investors (exited): every wallet the tape saw trade that holds none now, with realized P&L, invested, sold, first / last trade (owner 2026-12-12)", async () => {
  const { exitedRows, walletBooks, holderRows, filterRows, bookSummary, rowFigures } = await import("../lib/starknet/holderPnl.ts");
  const trades = [T(100, "buy", 100, 10, "0xA"), T(200, "sell", 100, 15, "0xA"), T(150, "buy", 50, 5, "0xB"), T(300, "buy", 10, 2, "0xC"), T(310, "sell", 4, 1, "0xC")];
  const books = walletBooks(trades, key);
  const holders = [{ address: "0xB", balance: 50 }];
  const ex = exitedRows(holders, books, { supply: 1000, key, exact: true });
  assert.equal(ex.count, 2);
  const a = ex.rows.find((r) => r.address === "0xa");
  assert.equal(a.exited, true);
  assert.equal(a.balance, 0);
  near(a.investedUsd, 10);
  near(a.soldUsd, 15);
  near(a.realizedUsd, 5);
  assert.equal(a.firstTrade, 100);
  assert.equal(a.lastTrade, 200);
  near(rowFigures(a, 1, 500).totalUsd, 5);
  // not exact (top holders only): only wallets whose own trades net to zero; 0xC still holds 6 by its trades
  assert.deepEqual(exitedRows(holders, books, { supply: 1000, key, exact: false }).rows.map((r) => r.address), ["0xa"]);
  // largest invested first, capped, count kept
  const capped = exitedRows(holders, books, { supply: 1000, key, exact: true, max: 1 });
  assert.equal(capped.rows.length, 1); assert.equal(capped.count, 2); assert.equal(capped.truncated, true);
  // the filter: on by default; hiding them never hides an insider
  const rows = [...holderRows(holders, books, { supply: 1000, key }), ...ex.rows];
  const f = { mine: new Set(), insiders: new Set(["0xc"]), hideOurs: false, hideReceived: false, hideContracts: false, minBalance: 0, minInvestedUsd: 0, key };
  assert.equal(filterRows(rows, f).length, 3);
  assert.deepEqual(filterRows(rows, { ...f, hideExited: true }).map((r) => r.address), ["0xB", "0xc"]);
  const s = bookSummary(rows, 0.2, 500);
  assert.equal(s.exited, 2); assert.equal(s.holders, 1);
  near(s.investedUsd, 17);
});

test("wiring: exited investors from the same cached tape, the chip on by default, the summary says if they are in the totals", () => {
  const srv = read("lib/server/starknet/holderBook.ts");
  const ui = read("components/bundle/DeskHolders.tsx");
  assert.match(srv, /const ex = exitedRows\(allHolders, books, \{ \.\.\.rowOpts, exact: exactExit, max: HOLDER_BOOK_MAX_ROWS \}\);/);
  assert.match(srv, /exited: \{ count: ex\.count, truncated: ex\.truncated, exact: exactExit \}/);
  // (2026-12-12 later: holders now first; exited one chip away)
  assert.match(ui, /const \[showExited, setShowExited\] = useState\(false\);/);
  assert.match(ui, /hideExited: !showExited/);
  assert.match(ui, /totals \{showExited && exitedAll \? "include" : "exclude"\} exited investors/);
  assert.match(ui, />Exited<\/span>/);
});

test("other holders P&L: organic scope (no allocation-only, desk, platform, pools unless included), cost-weighted entry, break-even, unknown never zero", async () => {
  const { organicRows, organicSummary, walletBooks, holderRows, exitedRows, bucketOf } = await import("../lib/starknet/holderPnl.ts");
  // A: 100 for $10 + 100 for $30 (entry $0.20), holds 200. B: 300 for $30 ($0.10), sold 100 for $20 (realized +10), holds 200.
  // D: a desk wallet. X: exited (+5). P: a pool. L: an allocation-only wallet. U: a buy with no USD value.
  const trades = [T(1, "buy", 100, 10, "0xA"), T(2, "buy", 100, 30, "0xA"), T(3, "buy", 300, 30, "0xB"), T(4, "sell", 100, 20, "0xB"), T(5, "buy", 50, 50, "0xD"),
    T(6, "buy", 10, 1, "0xX"), T(7, "sell", 10, 6, "0xX"), T(8, "buy", 40, 0, "0xU")];
  const books = walletBooks(trades, key, new Map([["0xl", { tokens: 500, at: 0 }]]));
  const holders = [{ address: "0xA", balance: 200 }, { address: "0xB", balance: 200 }, { address: "0xD", balance: 50 }, { address: "0xP", balance: 9000 }, { address: "0xL", balance: 500 }, { address: "0xU", balance: 40 }, { address: "0xPLAT", balance: 5 }];
  const o = { supply: 10000, key, pools: new Map([["0xp", "Ekubo pools"]]), allocations: new Map([["0xl", 500]]), launchAt: 0, platform: new Set(["0xplat"]) };
  const rows = [...holderRows(holders, books, o), ...exitedRows(holders, books, { ...o, exact: true }).rows];
  const mine = new Set(["0xd"]);
  const scope = (include) => organicRows(rows, { key, mine, include }).map((r) => key(r.address)).sort();
  assert.deepEqual(scope({}), ["0xa", "0xb", "0xu", "0xx"]);
  assert.deepEqual(scope({ exited: false }), ["0xa", "0xb", "0xu"]);
  assert.deepEqual(scope({ desk: true, allocations: true, platform: true, contracts: true }), ["0xa", "0xb", "0xd", "0xl", "0xp", "0xplat", "0xu", "0xx"]);
  const s = organicSummary(rows, { key, mine, priceUsd: 0.25, nowSec: 100, supply: 10000, include: { exited: false } });
  assert.equal(s.wallets, 3);
  near(s.investedUsd, 70); assert.equal(s.investedUnknown, 1); // U never counts as $0
  // cost-weighted entry over A and B: $70 / 500 tokens = $0.14 (not the mean of $0.20 and $0.10)
  near(s.avgEntryUsd, 0.14); near(s.avgEntryMcapUsd, 1400);
  near(s.realizedUsd, 10);
  // unrealized: A 200*0.25-40 = 10; B 200*0.25-20 = 30; U unknown
  near(s.unrealizedUsd, 40); assert.equal(s.unrealizedUnknown, 1);
  near(s.totalUsd, 50); assert.equal(s.totalUnknown, 1);
  near(s.totalPct, (50 / 70) * 100);
  assert.equal(s.inProfit, 2); near(s.pctInProfit, 100);
  // break-even unknown while U has no cost; without U: (40 + 20 - 10) / 400 = 0.125
  assert.equal(s.breakEvenUsd, null);
  const s2 = organicSummary(rows.filter((r) => key(r.address) !== "0xu"), { key, mine, priceUsd: 0.25, nowSec: 100, supply: 10000, include: { exited: false } });
  near(s2.breakEvenUsd, 0.125);
  assert.equal(s2.best.address, "0xB"); assert.equal(s2.worst.address, "0xA");
  // buckets: B +40 on 30 = +133% (over 100); A +10 on 40 = +25% (+20..100)
  assert.deepEqual(s2.buckets, [1, 1, 0, 0, 0]);
  assert.equal(bucketOf(100.01), 0); assert.equal(bucketOf(20), 2); assert.equal(bucketOf(0), 2); assert.equal(bucketOf(-20), 3); assert.equal(bucketOf(-20.01), 4);
  // median hold of the wallets holding now (A since 1, B since 3, U since 8 at now 100): 97
  assert.equal(s.medianHoldSec, 97);
});

test("re-entries: sold out (95% or more of the cycle's peak) then bought again; partial sells don't count", async () => {
  const { cycleStep, CYCLE0, walletTimeline, walletBooks, holderRows, filterRows } = await import("../lib/starknet/holderPnl.ts");
  // sell to zero then buy = one re-entry
  let t = walletTimeline([{ time: 1, side: "buy", tokenAmount: 100, valueUsd: 10 }, { time: 2, side: "sell", tokenAmount: 100, valueUsd: 15 }, { time: 3, side: "buy", tokenAmount: 50, valueUsd: 10 }]);
  assert.equal(t.reentries, 1);
  assert.deepEqual(t.rows.map((r) => r.mark), [null, "exit", "reentry"]);
  assert.deepEqual(t.rows.map((r) => r.balance), [100, 0, 50]);
  assert.equal(t.cycles.length, 2);
  near(t.cycles[0].realizedUsd, 5);
  assert.equal(t.cycles[0].to, 2);
  assert.equal(t.cycles[1].to, null);
  near(t.rows[0].priceUsd, 0.1);
  // 94% sold then buy: no exit, no re-entry; 95% sold: exit
  t = walletTimeline([{ time: 1, side: "buy", tokenAmount: 100, valueUsd: 10 }, { time: 2, side: "sell", tokenAmount: 94, valueUsd: 9 }, { time: 3, side: "buy", tokenAmount: 10, valueUsd: 1 }]);
  assert.equal(t.reentries, 0);
  t = walletTimeline([{ time: 1, side: "buy", tokenAmount: 100, valueUsd: 10 }, { time: 2, side: "sell", tokenAmount: 95, valueUsd: 9 }, { time: 3, side: "buy", tokenAmount: 10, valueUsd: 1 }]);
  assert.equal(t.reentries, 1);
  // several partial sells adding up to the exit count; a second round trip makes x2
  t = walletTimeline([{ time: 1, side: "buy", tokenAmount: 100, valueUsd: 10 }, { time: 2, side: "sell", tokenAmount: 50, valueUsd: 5 }, { time: 3, side: "sell", tokenAmount: 50, valueUsd: 5 }, { time: 4, side: "buy", tokenAmount: 10, valueUsd: 1 }, { time: 5, side: "sell", tokenAmount: 10, valueUsd: 2 }, { time: 6, side: "buy", tokenAmount: 1, valueUsd: null }]);
  assert.equal(t.reentries, 2);
  assert.equal(t.cycles[2].investedUsd, null, "unknown never zero");
  assert.equal(cycleStep(CYCLE0, "sell", 5).mark, null, "a sell with nothing bought is no exit");
  // the same rule in the Holder book's counts, and the "Re-entered only" filter
  const trades = [T(1, "buy", 100, 10, "0xA"), T(2, "sell", 100, 12, "0xA"), T(3, "buy", 40, 4, "0xA"), T(4, "buy", 10, 1, "0xB")];
  const books = walletBooks(trades, key);
  assert.equal(books.get("0xa").reentries, 1);
  const rows = holderRows([{ address: "0xA", balance: 40 }, { address: "0xB", balance: 10 }], books, { supply: 1000, key });
  const f = { mine: new Set(), insiders: new Set(), hideOurs: false, hideReceived: false, hideContracts: false, minBalance: 0, minInvestedUsd: 0, key };
  assert.deepEqual(filterRows(rows, { ...f, reentryOnly: true }).map((r) => r.address), ["0xA"]);
});

test("hide our wallets / trades: saved per browser, desk + platform wallets, everywhere; tags stay on others", async () => {
  const { parseHide, HIDE_KEY } = await import("../lib/starknet/deskLayout.ts");
  const { isOurs, PLATFORM_WALLETS } = await import("../lib/starknet/ourWallets.ts");
  assert.equal(HIDE_KEY, "starkpad.sn-desk-hide.v1");
  assert.deepEqual(parseHide(JSON.stringify({ holders: true, trades: true })), { holders: true, trades: true });
  assert.deepEqual(parseHide(JSON.stringify({ holders: "yes" })), { holders: false, trades: false });
  assert.deepEqual(parseHide("{"), { holders: false, trades: false });
  const v2 = JSON.parse(read("lib/starknet/v2.json")), cp = JSON.parse(read("lib/starknet/curvePad.json"));
  for (const a of [v2.platformRecipient, v2.deployer, cp.owner, cp.feeRecipient]) assert.ok(PLATFORM_WALLETS.has("0x" + BigInt(a).toString(16)), a);
  assert.equal(isOurs("0x06C91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5", new Set()), true);
  assert.equal(isOurs("0x123", new Set(["0x123"])), true);
  assert.equal(isOurs("0x456", new Set(["0x123"])), false);
  const client = read("lib/client/deskLayout.ts");
  assert.match(client, /write\(HIDE_KEY, JSON\.stringify\(hide\)\);/);
  assert.match(read("components/bundle/DeskHolders.tsx"), /const hideOurs = hide\.holders;/);
  assert.match(read("components/bundle/DeskOrganicPnl.tsx"), /hideOurs \? \{ \.\.\.inc0, desk: false, platform: false \} : inc0/);
  assert.match(read("components/bundle/DeskTrades.tsx"), /if \(hide\.trades && !w && isOurs\(k, mine\)\) return false;/);
  assert.match(read("components/bundle/DeskAlerts.tsx"), /desk: isOurs\(k, L\.mine\) \}\);/);
  assert.match(read("lib/server/starknet/holderBook.ts"), /const platform = new Set\(PLATFORM_WALLETS\);/);
  assert.match(read("components/bundle/DeskHolders.tsx"), /Holders now: \{holdersAll\.toLocaleString\("en-US"\)\}/);
});

test("Hide launch allocations hides linked allocation wallets that never bought, never the creator (owner 2026-12-12)", async () => {
  const P = await import("../lib/starknet/holderPnl.ts");
  const row = (address, x = {}) => ({ address, balance: 10, kind: "wallet", buys: 0, sells: 0, allocation: 0, receivedOnly: false, exited: false, reentries: 0, investedUsd: null, ...x });
  const rows = [row("0xdev", { allocation: 100 }), row("0xlinked", { allocation: 50, receivedOnly: true }), row("0xtraded", { allocation: 50, sells: 2, receivedOnly: true }), row("0xallocbuyer", { allocation: 50, buys: 1, investedUsd: 20 }), row("0xbuyer", { buys: 1, investedUsd: 10 })];
  const f = { mine: new Set(), insiders: new Set(["0xdev", "0xlinked"]), creator: "0xdev", hideOurs: false, hideReceived: false, hideAllocations: true, hideContracts: false, hideExited: false, reentryOnly: false, minBalance: 0, minInvestedUsd: 0, key: (a) => a };
  assert.deepEqual(P.filterRows(rows, f).map((r) => r.address), ["0xdev", "0xallocbuyer", "0xbuyer"]);
  assert.equal(P.filterRows(rows, { ...f, hideAllocations: false }).length, 5, "off: everyone shows");
});

test("owner 2026-12-13: Left holders only and Hide sellers (insiders stay visible)", () => {
  const rows = [
    { address: "0xH", exited: false, sells: 0, sold: 0, kind: "wallet", balance: 10 },
    { address: "0xS", exited: false, sells: 2, sold: 5, kind: "wallet", balance: 4 },
    { address: "0xX", exited: true, sells: 1, sold: 9, kind: "wallet", balance: 0 },
    { address: "0xDEV", exited: false, sells: 3, sold: 7, kind: "wallet", balance: 1 },
  ];
  const base = { mine: new Set(), insiders: new Set(["0xdev"]), hideOurs: false, hideReceived: false, hideContracts: false, minBalance: 0, minInvestedUsd: 0, key };
  const keep = (f) => filterRows(rows, { ...base, ...f }).map((r) => r.address);
  assert.deepEqual(keep({ exitedOnly: true }), ["0xX"]); // a selection: DEV still holds, so it is not a left holder
  assert.deepEqual(keep({ exitedOnly: true, hideExited: true }), ["0xX"], "left-only wins over the hide-exited default");
  assert.deepEqual(keep({ hideSellers: true }), ["0xH", "0xDEV"]);
  const rep = read("components/bundle/DeskHolderReport.tsx");
  assert.match(rep, /label: "Left holders"/);
  assert.match(rep, /data-holder-hide-sellers/);
  const tbl = read("components/bundle/DeskHolders.tsx");
  assert.match(tbl, /"Left holders only", "left-only"/);
  assert.match(tbl, /"Hide sellers", "hide-sellers"/);
});
