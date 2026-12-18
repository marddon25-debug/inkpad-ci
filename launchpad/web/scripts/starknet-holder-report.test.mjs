import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { holderReportCsv, holderReportSummary, holderReportText } = await import("../lib/starknet/holderReport.ts");
const NOW = 1_800_000_000;
const row = (x) => ({ address: "0xa", balance: 10, pct: 1, kind: "wallet", bought: 10, sold: 0, buys: 1, sells: 0, investedUsd: 5, investedStrk: null, soldUsd: null, avgEntryUsd: 0.5, entryMcapUsd: null, costUsd: 5, boughtHeld: 10, realizedUsd: 0, receivedTokens: 0, received: false, receivedOnly: false, allocation: 0, firstBuy: NOW - 60, since: NOW - 60, firstTrade: NOW - 60, lastTrade: NOW - 60, reentries: 0, ...x });

test("holder report CSV: every row, ranked by balance, unknown stays empty, tags and status (owner 2026-12-12)", () => {
  const csv = holderReportCsv([row({ address: "0xsmall", balance: 1 }), row({ address: "0xbig", balance: 100 }), row({ address: "0xgone", balance: 0, exited: true, sells: 1, investedUsd: null }), row({ address: "0xdev" })],
    { token: "0xtok", symbol: "TOK", priceUsd: 1, nowSec: NOW, key: (a) => a, mine: new Set(), insiders: new Set(["0xdev"]) });
  const lines = csv.trim().split("\n");
  assert.match(lines[0], /^# STARKPad holder report,TOK,0xtok/);
  assert.equal(lines.length, 2 + 4);
  assert.match(lines[2], /^1,0xbig,holder,/);
  assert.ok(lines.some((l) => /^,0xgone,exited,/.test(l)), "exited rows have no rank");
  assert.ok(lines.some((l) => /0xdev,holder \(flagged\),dev\/linked/.test(l)));
  const gone = lines.find((l) => l.includes("0xgone")).split(",");
  assert.equal(gone[7], "", "unknown invested is empty, not 0");
});

const base = { priceUsd: 1, nowSec: NOW, key: (a) => a, mine: new Set(["0xdesk"]), insiders: new Set(["0xdev", "0xlink"]), creator: "0xdev", supply: 1000 };
const book = () => [
  row({ address: "0xw1", balance: 300, investedUsd: 100, costUsd: 100, boughtHeld: 300, since: NOW - 3600 }),            // +200
  row({ address: "0xw2", balance: 100, investedUsd: 400, costUsd: 400, boughtHeld: 100, since: NOW - 3 * 86400 }),       // -300
  row({ address: "0xw3", balance: 50, investedUsd: null, costUsd: null, boughtHeld: 50, since: NOW - 10 * 86400 }),     // unknown
  row({ address: "0xgone", balance: 0, exited: true, buys: 1, sells: 1, investedUsd: 10, costUsd: 0, boughtHeld: 0, realizedUsd: 5, soldUsd: 15, lastTrade: NOW - 100, since: null }),
  row({ address: "0xback", balance: 20, reentries: 2, investedUsd: 20, costUsd: 20, boughtHeld: 20, since: NOW - 30 }),
  row({ address: "0xdesk", balance: 200, investedUsd: 50, costUsd: 50, boughtHeld: 200 }),
  row({ address: "0xdev", balance: 80, buys: 0, bought: 0, investedUsd: null, costUsd: null, boughtHeld: 0, receivedOnly: true, received: true, allocation: 100, sold: 20, soldUsd: 30, realizedUsd: null }),
  row({ address: "0xlink", balance: 5, sold: 50, soldUsd: 60 }),
  row({ address: "0xalloc", balance: 40, buys: 0, bought: 0, investedUsd: null, costUsd: null, boughtHeld: 0, receivedOnly: true, received: true, allocation: 40, realizedUsd: null }),
  row({ address: "0xpool", balance: 900, kind: "pool" }),
  row({ address: "0xpf", balance: 10, investedUsd: 5, costUsd: 5, boughtHeld: 10, pumpFun: { how: "class", username: "alice" } }),
];

test("holder report summary: headline figures, pools out, unknown stays null (owner 2026-12-12)", () => {
  const f = holderReportSummary(book(), base).figures;
  assert.equal(f.holdersNow, 9, "every wallet holding, pool excluded");
  assert.equal(f.exited, 1); assert.equal(f.exited24h, 1); assert.equal(f.reentered, 1); assert.equal(f.pumpNow, 1);
  // top 10 by balance, wallets only (the pool's 900 left out): 300+200+100+80+50+40+20+10+5 of 1000
  assert.equal(Math.round(f.top10Pct * 100) / 100, 80.5);
  assert.equal(Math.round(f.top50Pct * 100) / 100, 80.5);
  // outside investors: w1 w2 w3 gone back pf (desk, dev, link, alloc, pool flagged)
  assert.equal(f.investors, 6);
  assert.equal(f.investedUsd, 100 + 400 + 10 + 20 + 5); assert.equal(f.investedUnknown, 1);
  assert.equal(f.totalUsd, 200 - 300 + 5 + 0 + 5); assert.equal(f.pnlUnknown, 1);
  assert.equal(f.realizedUsd, 5); assert.equal(f.unrealizedUsd, 200 - 300 + 0 + 0 + 5);
  assert.equal(f.inProfit, 2); assert.equal(f.pnlKnown, 4); assert.equal(f.inProfitPct, 50);
  assert.equal(f.medianHoldSec, 3600, "median of the outside holders' holds: 30 s, 60 s, 1h, 3d, 10d");
});

test("holder report summary: an empty or unpriced book shows unknown, never 0", () => {
  const e = holderReportSummary([], base).figures;
  assert.equal(e.top10Pct, null); assert.equal(e.investedUsd, null); assert.equal(e.totalUsd, null); assert.equal(e.inProfitPct, null); assert.equal(e.medianHoldSec, null);
  const u = holderReportSummary(book(), { ...base, priceUsd: 0 }).figures;
  assert.equal(u.unrealizedUsd, 5 - 5 + 0, "only rows whose total is known: the exited one");
  assert.equal(holderReportSummary(book().map((r) => ({ ...r, pct: null })), { ...base, supply: 0 }).figures.top10Pct, null, "no supply and no pct: unknown share");
});

test("holder report lists: ranked, tagged, and the desk's hide filters respected", () => {
  const r = holderReportSummary(book(), base);
  assert.deepEqual(r.top.slice(0, 3).map((e) => e.row.address), ["0xw1", "0xdesk", "0xw2"]);
  assert.equal(r.top.length, 9);
  assert.equal(r.winners[0].row.address, "0xw1");
  assert.equal(r.losers[0].row.address, "0xw2");
  assert.equal(r.newest[0].row.address, "0xback");
  assert.deepEqual(r.exited.map((e) => e.row.address), ["0xgone"]);
  assert.deepEqual(r.reentered.map((e) => e.row.address), ["0xback"]);
  assert.deepEqual(r.insiders.map((e) => e.row.address), ["0xlink", "0xdev", "0xalloc"], "most sold first");
  const tag = (a) => r.top.concat(r.exited).find((e) => e.row.address === a);
  assert.deepEqual(tag("0xdev").tags, ["DEV", "allocation"]);
  assert.deepEqual(tag("0xlink").tags, ["linked"]);
  assert.deepEqual(tag("0xdesk").tags, ["desk"]);
  assert.deepEqual(tag("0xgone").tags, ["exited"]);
  assert.equal(tag("0xpf").pump, "@alice");
  assert.equal(tag("0xw1").pct, 30);
  const hid = holderReportSummary(book(), { ...base, hideOurs: true, hideAllocations: true });
  assert.ok(!hid.top.some((e) => e.row.address === "0xdesk"), "Hide our wallets");
  assert.ok(!hid.top.some((e) => e.row.address === "0xalloc"), "Hide launch allocations");
  assert.ok(hid.top.some((e) => e.row.address === "0xdev"), "an insider is never hidden by the allocation filter");
  assert.equal(hid.figures.holdersNow, 7);
});

test("holder report text: plain summary, STARKPad brand, unknown as -", () => {
  const t = holderReportText(holderReportSummary(book(), base), { token: "0xtok", symbol: "TOK", nowSec: NOW, filters: ["our wallets hidden"] });
  assert.match(t, /^STARKPad holder report: TOK 0xtok/);
  assert.match(t, /Holders now: 9 \(unflagged investors left: /);
  assert.match(t, /Top 10 hold 80.5% of supply/);
  assert.match(t, /Biggest winners:\n1\. 0xw1/);
  assert.match(t, /our wallets hidden/);
  const e = holderReportText(holderReportSummary([], base), { token: "0xtok", nowSec: NOW });
  assert.match(e, /Top 10 hold - of supply/);
  assert.match(e, /median hold -/);
  assert.ok(!/UniPad|Pad/.test(t));
});

test("holder report sorting: click a column for high to low, again for low to high; unknown always last (owner 2026-12-13)", async () => {
  const { sortEntries } = await import("../lib/starknet/holderReport.ts");
  const e = (address, x, totalUsd) => ({ row: row({ address, ...x }), f: { totalUsd }, tags: [], pump: null, pct: null });
  const list = [e("0xa", { balance: 5, investedUsd: 2 }, 10), e("0xb", { balance: 50, investedUsd: null }, null), e("0xc", { balance: 20, investedUsd: 9 }, -3)];
  const ids = (l) => l.map((x) => x.row.address).join(",");
  assert.equal(ids(sortEntries(list, "balance", "desc", NOW)), "0xb,0xc,0xa");
  assert.equal(ids(sortEntries(list, "balance", "asc", NOW)), "0xa,0xc,0xb");
  assert.equal(ids(sortEntries(list, "invested", "desc", NOW)), "0xc,0xa,0xb", "unknown invested last");
  assert.equal(ids(sortEntries(list, "invested", "asc", NOW)), "0xa,0xc,0xb", "unknown last both ways");
  assert.equal(ids(sortEntries(list, "pnl", "desc", NOW)), "0xa,0xc,0xb");
  assert.equal(ids(list), "0xa,0xb,0xc", "the input list is not mutated");
});
