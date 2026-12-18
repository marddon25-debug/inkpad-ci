// The connected wallet's position row on a STARKPad token page (owner 2026-12-14: "pnl for that token if am a holder of
// it"): average-cost P&L from the wallet's landed trades, tokens received by transfer at no cost (value yes, P&L "-"),
// unknown never 0. lib/starknet/myPosition.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./sn-server-hook.mjs", import.meta.url));
const { myPosition, showPosition } = await import("../lib/starknet/myPosition.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const near = (a, b, msg) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);

const b1 = { time: 1, side: "buy", tokenAmount: 100, valueUsd: 10 };
const b2 = { time: 2, side: "buy", tokenAmount: 100, valueUsd: 30 };
const s1 = { time: 3, side: "sell", tokenAmount: 50, valueUsd: 20 };
const s2 = { time: 4, side: "sell", tokenAmount: 150, valueUsd: 60 };

test("buys: average cost, value, unrealized in $ and %", () => {
  const p = myPosition([b2, b1], 200, 0.3);
  near(p.avgCostUsd, 0.2, "avg");
  near(p.costUsd, 40, "cost");
  near(p.valueUsd, 60, "value");
  near(p.unrealizedUsd, 20, "unrealized");
  near(p.unrealizedPct, 50, "unrealized %");
  near(p.realizedUsd, 0, "nothing sold");
  near(p.totalUsd, 20, "total");
  near(p.totalPct, 50, "total %");
  assert.equal(p.noCostTokens, 0);
  assert.equal(showPosition(p), true);
});

test("partial sell: realized at the average cost, the rest keeps its basis", () => {
  const p = myPosition([b1, b2, s1], 150, 0.3);
  near(p.realizedUsd, 10, "20 received - 50 x 0.2");
  near(p.costUsd, 30, "150 left at 0.2");
  near(p.unrealizedUsd, 15, "45 - 30");
  near(p.totalUsd, 25, "total");
  near(p.totalPct, 62.5, "25 / 40 invested");
  assert.equal(p.sells, 1);
});

test("transfer in: the received tokens count in the value, never in the P&L", () => {
  const p = myPosition([b1, b2, s1], 250, 0.3);
  assert.equal(p.noCostTokens, 100);
  near(p.valueUsd, 75, "whole balance valued");
  near(p.costUsd, 30, "only the bought part has a cost");
  near(p.unrealizedUsd, 15, "P&L on the bought part only");
  near(p.unrealizedPct, 50, "% on the bought part");
  // only received, never traded: value, and "-" for every P&L figure
  const r = myPosition([], 100, 0.3);
  near(r.valueUsd, 30, "value");
  assert.equal(r.noCostTokens, 100);
  for (const k of ["avgCostUsd", "costUsd", "unrealizedUsd", "unrealizedPct", "realizedUsd", "totalUsd", "totalPct"]) assert.equal(r[k], null, k);
  assert.equal(showPosition(r), true);
  // sold more than it bought here (received the rest): realized unknown, never invented
  const over = myPosition([b1, { time: 5, side: "sell", tokenAmount: 300, valueUsd: 90 }], 0, 0.3);
  assert.equal(over.realizedUsd, null);
  assert.equal(over.totalUsd, null);
});

test("full exit: everything realized, nothing unrealized, the row still shows", () => {
  const p = myPosition([b1, b2, s1, s2], 0, 0.3);
  near(p.realizedUsd, 40, "10 + (60 - 30)");
  assert.equal(p.unrealizedUsd, null);
  assert.equal(p.costUsd, null);
  near(p.valueUsd, 0, "holds none");
  near(p.totalUsd, 40, "total");
  near(p.totalPct, 100, "40 / 40 invested");
  assert.equal(showPosition(p), true);
});

test("unknown stays unknown: a trade without a USD value, an unread balance, no price", () => {
  const u = myPosition([b1, { time: 2, side: "buy", tokenAmount: 100, valueUsd: null }], 200, 0.3);
  assert.equal(u.costUsd, null);
  assert.equal(u.unrealizedUsd, null);
  assert.equal(u.realizedUsd, null);
  assert.equal(u.investedUsd, null);
  near(u.valueUsd, 60, "value still known");
  const nb = myPosition([b1], null, 0.3);
  assert.equal(nb.balance, null);
  assert.equal(nb.valueUsd, null);
  assert.equal(nb.unrealizedUsd, null);
  const np = myPosition([b1], 100, 0);
  assert.equal(np.valueUsd, null);
  assert.equal(np.unrealizedUsd, null);
  near(np.costUsd, 10, "cost needs no price");
  assert.equal(showPosition(myPosition([], 0, 0.3)), false, "no holding, no trade: no row");
});

test("wiring: the row reads the stored tape's wallet trades once per wallet + token, no poll, landed only", () => {
  const c = read("components/starknet/MyPositionRow.tsx");
  assert.match(c, /\/api\/starknet\/holder-book\?token=/);
  assert.doesNotMatch(c, /usePoll|setInterval|trade-index/, "never polled");
  assert.match(c, /useSnFastBalances\(/, "the balance comes from the page's one balance read");
  const hb = read("lib/server/starknet/holderBook.ts");
  assert.match(hb, /hit\.ver === ver/, "one build per wallet + token until the tape changes");
  for (const p of ["app/(site)/terminal/[address]/page.tsx", "app/(site)/starknet/curve/[token]/page.tsx"]) assert.match(read(p), /<MyPositionRow /, p);
});
