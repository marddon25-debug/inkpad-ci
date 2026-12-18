#!/usr/bin/env node
// lib/moveTrendRank.ts: the Move (Sui/Aptos) trending rail ranks through the shared scorer
// (lib/trendScore.ts) and never turns an unread term into a zero.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { moveTrendingFrom, moveTrendInput } = await import("../lib/moveTrendRank.ts");
const { trendScore } = await import("../lib/trendScore.ts");

const now = 1_800_000_000;
const tok = (o) => ({ address: "0x" + o.id, name: o.id, symbol: o.id.toUpperCase(), logo: "", sector: "meme", mode: "CURVE", graduated: false, kyc: false, devHoldsBps: 0, priceUsd: 1, priceBase: 1, quoteSymbol: "SUI", mcapUsd: 20_000, mcapBase: 10_000, progressBps: 1000, spark: [], createdAt: now - 3600, ...o });
const trades = (n, wallets, base = 50) => Array.from({ length: n }, (_, i) => ({ time: now - 60 * (i + 1), side: i % 2 ? "sell" : "buy", priceBase: 1, baseAmount: base, tokenAmount: 1, trader: "w" + (i % wallets), txHash: "h" + i, venue: "curve" }));

test("scores equal the shared trendScore on the same inputs", () => {
  const t = tok({ id: "a" });
  const tape = trades(40, 20);
  const { input } = moveTrendInput(t, tape, now);
  assert.equal(input.vol24hUsd, 40 * 50 * 2); // base x quoteUsd (mcapUsd / mcapBase = 2)
  assert.equal(input.traders24h, 20);
  assert.equal(input.holders, null);
  assert.equal(input.liquidityUsd, null);
  const r = moveTrendingFrom("sui", [t], new Map([[t.address, tape]]), now);
  assert.equal(r.trending[0].score, trendScore(input, now).score);
});

test("an active, broad market outranks a bigger quiet one and a one-wallet churn", () => {
  const busy = tok({ id: "busy" });
  const quiet = tok({ id: "quiet", mcapUsd: 200_000, mcapBase: 100_000 });
  const churn = tok({ id: "churn" });
  const tapes = new Map([[busy.address, trades(60, 30)], [quiet.address, []], [churn.address, trades(60, 1)]]);
  const r = moveTrendingFrom("aptos", [quiet, churn, busy], tapes, now);
  assert.equal(r.trending[0].symbol, "BUSY");
  const c = r.trending.find((x) => x.symbol === "CHURN");
  assert.ok(c.penalties.some((p) => p.key === "thin" || p.key === "oneWallet"), "wash dampening applies");
});

test("an unread tape stays unknown: unread names it, enriched is false", () => {
  const t = tok({ id: "x" });
  const r = moveTrendingFrom("sui", [t], new Map([[t.address, null]]), now);
  const x = r.trending[0];
  assert.equal(x.enriched, false);
  for (const k of ["volume24h", "traders24h", "holders", "liquidity"]) assert.ok(x.unread.includes(k));
  assert.equal(r.enriched, 0);
});
