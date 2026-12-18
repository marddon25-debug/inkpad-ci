#!/usr/bin/env node
// STARKPad stocks fast lane: EXCESS SHARES at the cold address. The inventory pass withdraws shares above the high mark
// to the cold address (withdraw_inventory pays only that address) and pages; this script PREPARES what the owner does
// next. It reads the cold address's S- token balances and a reference price, and prints, per token, a sale plan in
// chunks (at most $1,000 each and at most half the route's sale reserve per hour, one chunk an hour) with a proceeds
// floor per chunk (reference less 1% slippage and the 0.5% route fee), plus the alternative: send the shares back to the
// hot solver to be inventory again. NOTHING IS SENT, there is no --send: the cold key is never on a server; the cold
// wallet signs every step itself (on the site's stock sell page, or the printed transfer).
//
//   node scripts/stock-fast-excess.mjs --tokens NVDA=0x...,TSLA=0x... [--reserve NVDA=8] [--px NVDA=180.5] [--json]
// env: STOCK_FAST_COLD (cold address), STOCK_FAST_SN_ACCOUNT (hot solver, for the keep-as-inventory transfer), STARKNET_RPC_URL.
// Without --px the reference is read live (CNBC/Yahoo, as the band job reads it); a price that is not read = no floor, no chunk sale.
import { parseArgs, env, journal, snBalance, show, O } from "./stock-fast-ops-cli.mjs";
const a = parseArgs();
const cold = env("STOCK_FAST_COLD"), hot = env("STOCK_FAST_SN_ACCOUNT");
if (!cold || !hot || !a.tokens) { console.error("need STOCK_FAST_COLD, STOCK_FAST_SN_ACCOUNT and --tokens TICKER=0xsToken,..."); process.exit(2); }
const kv = (s) => Object.fromEntries(String(s || "").split(",").filter(Boolean).map((p) => p.split("=")));
const toks = kv(a.tokens), res = kv(a.reserve), pxs = kv(a.px);
const { referenceLive } = await import("../lib/server/starknet/stockFastLive.ts");
const now = Date.now();
const rows = await Promise.all(Object.entries(toks).map(async ([ticker, sToken]) => {
  const ref = pxs[ticker] ? { usd: Number(pxs[ticker]), at: now } : await referenceLive({ ticker }).then((r) => (r ? { usd: r.usd ?? r.price ?? null, at: r.at ?? now } : null)).catch(() => null);
  return { ticker, sToken, decimals: 18, coldBalance: await snBalance(sToken, cold).catch(() => null), refUsd: ref?.usd ?? null, refAt: ref?.at ?? null, saleReservePerHour: res[ticker] ? BigInt(Math.round(Number(res[ticker]) * 1e6)) * 10n ** 12n : null };
}));
const plan = O.excessPlan(rows, { hot, now });
journal(undefined, "excess")({ ev: "excess_plan", cold, rows: plan.map((p) => ({ ticker: p.ticker, shares: p.shares, usd6: p.usd6, chunks: p.chunks.length, problems: p.problems })) });
if (a.json) { console.log(show(plan)); process.exit(0); }
const f = (x, d) => (x === null ? "-" : (Number(x / 10n ** BigInt(d - 4)) / 1e4).toFixed(4));
for (const p of plan) {
  console.log(`\n${p.ticker} (${p.sToken}): ${f(p.shares, 18)} shares at the cold address, about $${p.usd6 === null ? "-" : f(p.usd6, 6)}`);
  for (const q of p.problems) console.log(`  ! ${q}`);
  for (const c of p.chunks) console.log(`  chunk ${c.n}: sell ${f(c.shares, 18)} shares, not before ${new Date(c.notBefore).toISOString()}, accept no less than $${c.minProceeds6 === null ? "- (no floor: do not sell)" : f(c.minProceeds6, 6)}`);
  console.log(`  (A) sell home: from the cold wallet on the site's ${p.ticker} sell (standard lane), one chunk at a time, with the floor above as the minimum`);
  console.log(`  (B) keep as inventory: cold wallet sends ${p.calls.keepAsInventory[0].entry_point}(${p.calls.keepAsInventory[0].calldata.join(", ")}) on ${p.sToken}; the hot solver deposits it again`);
}
process.exit(0);
