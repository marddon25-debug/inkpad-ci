#!/usr/bin/env node
// SUI/APTOS TRADE HISTORY: the tape and chart of a Move market, read from each chain's own Trade
// events (lib/move/{suiLaunchpad,aptosLaunchpad}.ts) and mapped to the feed's Trade shape
// (lib/move/moveTrades.ts).
//
// The amounts below are real: the Aptos ones are DCAT's trades on devnet v2, the Sui ones are the
// browser e2e market TCAT on testnet (2026-09-26). The transports are mocked, so the suite is
// offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { bcs } from "@mysten/sui/bcs";
import { toBase64 } from "@mysten/sui/utils";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const A = await import("../lib/move/aptosLaunchpad.ts");
const S = await import("../lib/move/suiLaunchpad.ts");
const T = await import("../lib/move/moveTrades.ts");
const C = await import("../lib/client/candles.ts");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ─── Aptos ──────────────────────────────────────────────────────────────────────────────────
const MODULE = "0x7536092fa71f1e6b3c49818793d0f6c7db024883e519d9e77d1dfcff6b4ef233";
const TOKEN = "0xc45d5e01129d2e70014ed748a6d8f3681f19bdf3f21a9f53868b64ed0f5e3cf"; // 63 hex digits: the indexer pads it
const OTHER = "0x" + "ab".repeat(32);
const TRADER = "0x2e823af796b1e0ab486d448e9d6ebf45f373c8c487918e50b1e486a728bb6980";
const aptosCfg = { rpcUrl: "https://node.test/v1", indexerUrl: "https://indexer.test/v1/graphql", moduleAddress: MODULE, module: "launchpad", decimals: 6, nativeDecimals: 8 };
const tradeEvent = (token, d) => ({ type: `${MODULE}::launchpad::Trade`, data: { token, trader: TRADER, v_n: "0", v_t: "0", real_n: "0", real_t: "0", graduated: false, creator_fee: "0", ...d } });
const TXS = {
  // version -> the node's /transactions/by_version answer
  101: { success: true, hash: "0xa1", version: "101", timestamp: "1790445345000000", events: [tradeEvent(TOKEN, { is_buy: true, native_amount: "10000000", token_amount: "24791318864774", fee: "100000", phase: 0 })] },
  102: { success: true, hash: "0xa2", version: "102", timestamp: "1790445383000000", events: [tradeEvent(TOKEN, { is_buy: false, native_amount: "17622131", token_amount: "20751661996184", fee: "178002", phase: 0 })] },
  103: { success: true, hash: "0xa3", version: "103", timestamp: "1790445412000000", events: [tradeEvent(OTHER, { is_buy: true, native_amount: "5", token_amount: "5", fee: "0", phase: 0 })] },
  104: { success: false, hash: "0xa4", version: "104", timestamp: "1790445413000000", events: [tradeEvent(TOKEN, { is_buy: true, native_amount: "9", token_amount: "9", fee: "0", phase: 0 })] },
  105: { success: true, hash: "0xa5", version: "105", timestamp: "1790445425000000", events: [tradeEvent(TOKEN, { is_buy: false, native_amount: "44525151", token_amount: "25590887386279", fee: "449750", phase: 1 })] },
};

function aptosFetch(log) {
  return async (url, init) => {
    log.push(String(url));
    if (String(url) === aptosCfg.indexerUrl) {
      const { variables } = JSON.parse(init.body);
      assert.equal(variables.a, A.aptosAddress(TOKEN), "the indexer is asked for the padded address");
      return json({ data: { account_transactions: [105, 104, 103, 102, 101].map((v) => ({ transaction_version: v })) } });
    }
    const v = String(url).split("/").pop();
    return TXS[v] ? json(TXS[v]) : json({ message: "not found" }, 404);
  };
}

test("aptosAddress pads and lowercases to the 64-hex form events and the indexer use", () => {
  assert.equal(A.aptosAddress(TOKEN), "0x0" + TOKEN.slice(2));
  assert.equal(A.aptosAddress("0xABC"), "0x" + "0".repeat(61) + "abc");
});

test("aptosTrades keeps only this token's successful trades, oldest first, and caches each version", async () => {
  const log = [];
  const rows = await A.aptosTrades(aptosCfg, TOKEN, aptosFetch(log));
  assert.deepEqual(rows.map((r) => r.version), ["101", "102", "105"], "another token's trade and a failed tx are dropped");
  assert.deepEqual(rows.map((r) => [r.isBuy, r.phase]), [[true, 0], [false, 0], [false, 1]]);
  assert.equal(rows[0].nativeAmount, 10_000_000n);
  assert.equal(rows[0].tokenAmount, 24_791_318_864_774n);
  assert.equal(rows[0].trader, TRADER);
  assert.equal(rows[0].timeMs, 1790445345000);
  assert.equal(log.filter((u) => u.includes("/by_version/")).length, 5);
  // A second read asks the indexer again but never re-reads a committed transaction.
  const again = [];
  await A.aptosTrades(aptosCfg, TOKEN, aptosFetch(again));
  assert.deepEqual(again, [aptosCfg.indexerUrl]);
});

test("an indexer error is an error, not an empty tape", async () => {
  const bad = async () => json({ errors: [{ message: "rate limited" }] });
  await assert.rejects(A.aptosTrades({ ...aptosCfg, rpcUrl: "https://other.test/v1" }, TOKEN, bad), /rate limited/);
});

test("Aptos rows map to the feed's shape: buys pay the fee on top, sells net it, the price excludes it", () => {
  const buy = T.aptosTradeToTrade({ version: "1", hash: "0xa1", timeMs: 1790445345999, trader: TRADER, isBuy: true, nativeAmount: 10_000_000n, tokenAmount: 24_791_318_864_774n, fee: 100_000n, phase: 0 }, 6, 8);
  assert.equal(buy.baseAmount, 0.1, "the buyer paid 0.1 APT, fee included");
  assert.equal(buy.time, 1790445345);
  assert.ok(Math.abs(buy.priceBase - 0.099 / 24_791_318.864774) < 1e-18, "curve price = (paid - fee) / tokens");
  const sell = T.aptosTradeToTrade({ version: "2", hash: "0xa2", timeMs: 0, trader: TRADER, isBuy: false, nativeAmount: 44_525_151n, tokenAmount: 25_590_887_386_279n, fee: 449_750n, phase: 1 }, 6, 8);
  assert.equal(sell.baseAmount, 0.44525151, "the seller received this, fee already taken");
  assert.ok(Math.abs(sell.priceBase - 0.44974901 / 25_590_887.386279) < 1e-18, "pool price = (received + fee) / tokens");
  assert.equal(sell.venue, "pool");
  assert.equal(T.aptosTradeToTrade({ ...sell, tokenAmount: 0n }, 6, 8), null, "a zero-token row cannot price anything");
});

// ─── Sui ────────────────────────────────────────────────────────────────────────────────────
const PKG = "0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687";
const MARKET = "0xf737f4197125b244a429f28fd9a6aa9a41688607f8fcf724f152551586af4824";
const SUI_TRADER = "0x1ea1aa4fa04f8883fc4410ceda0a9352fdd273c2eff3cb04ae4a41026d5501b6";
const suiCfg = { network: "testnet", graphqlUrl: "https://graphql.test/graphql", rpcUrl: "https://rpc.test", packageId: PKG, launchpadObject: "0x" + "cd".repeat(32), decimals: 6, nativeDecimals: 9 };
const TradeBcs = bcs.struct("Trade", {
  market: bcs.Address, trader: bcs.Address, is_buy: bcs.bool(), sui_amount: bcs.u64(), token_amount: bcs.u64(),
  fee: bcs.u64(), v_n: bcs.u64(), v_t: bcs.u64(), real_n: bcs.u64(), real_t: bcs.u64(), graduated: bcs.bool(),
});
const suiEvent = (market, d) => ({
  contents: {
    type: { repr: `${PKG}::launchpad::Trade` },
    bcs: toBase64(TradeBcs.serialize({ market, trader: SUI_TRADER, v_n: 0, v_t: 0, real_n: 0, real_t: 0, graduated: false, ...d }).toBytes()),
  },
});
const launched = { contents: { type: { repr: `${PKG}::launchpad::Launched` }, bcs: "AA==" } };
const tx = (digest, timestamp, status, events) => ({ digest, effects: { timestamp, status, events: { nodes: events } } });
const PAGE_NEW = {
  pageInfo: { hasPreviousPage: true, startCursor: "c1" },
  nodes: [
    tx("D3", "2026-09-26T20:22:50.404Z", "SUCCESS", [suiEvent(MARKET, { is_buy: true, sui_amount: 19_800_000, token_amount: 40_387_284_812_727, fee: 200_000, graduated: true })]),
    tx("D4", "2026-09-26T20:23:49.477Z", "SUCCESS", [suiEvent(MARKET, { is_buy: false, sui_amount: 49_580_294, token_amount: 108_863_926_212_707, fee: 495_803 })]),
    tx("DX", "2026-09-26T20:24:00.000Z", "FAILURE", [suiEvent(MARKET, { is_buy: true, sui_amount: 1, token_amount: 1, fee: 0 })]),
  ],
};
const PAGE_OLD = {
  pageInfo: { hasPreviousPage: false, startCursor: "c0" },
  nodes: [
    tx("D1", "2026-09-26T20:14:11.891Z", "SUCCESS", [launched, suiEvent(MARKET, { is_buy: true, sui_amount: 49_500_000, token_amount: 132_949_937_421_777, fee: 500_000 })]),
    tx("D2", "2026-09-26T20:21:24.802Z", "SUCCESS", [suiEvent("0x" + "ef".repeat(32), { is_buy: true, sui_amount: 7, token_amount: 7, fee: 0 }), suiEvent(MARKET, { is_buy: true, sui_amount: 19_800_000, token_amount: 44_390_630_190_910, fee: 200_000 })]),
  ],
};

test("suiTrades pages back through the market's transactions and keeps its successful Trade events in order", async () => {
  const asked = [];
  const fetchImpl = async (_url, init) => {
    const { variables } = JSON.parse(init.body);
    asked.push(variables.before);
    assert.equal(variables.m, MARKET);
    return json({ data: { transactions: variables.before === "c1" ? PAGE_OLD : PAGE_NEW } });
  };
  const rows = await S.suiTrades(suiCfg, MARKET, fetchImpl);
  assert.deepEqual(asked, [null, "c1"]);
  assert.deepEqual(rows.map((r) => r.digest), ["D1", "D2", "D3", "D4"], "another market's event and a failed tx are dropped");
  assert.equal(rows[0].suiAmount, 49_500_000n);
  assert.equal(rows[0].trader, SUI_TRADER);
  // The event reports the state AFTER the trade: D3 graduated the market, so only D4 is a pool trade.
  assert.deepEqual(rows.map((r) => r.inPool), [false, false, false, true]);
});

test("Sui rows map to the feed's shape: a buy pays sui_amount + fee, a sell receives sui_amount - fee", () => {
  const row = { digest: "D1", timeMs: Date.parse("2026-09-26T20:14:11.891Z"), trader: SUI_TRADER, isBuy: true, suiAmount: 49_500_000n, tokenAmount: 132_949_937_421_777n, fee: 500_000n, inPool: false };
  const buy = T.suiTradeToTrade(row, 6, 9);
  assert.equal(buy.baseAmount, 0.05, "the opening buy paid 0.05 SUI");
  assert.ok(Math.abs(buy.priceBase - 0.0495 / 132_949_937.421777) < 1e-20);
  const sell = T.suiTradeToTrade({ ...row, digest: "D4", isBuy: false, suiAmount: 49_580_294n, tokenAmount: 108_863_926_212_707n, fee: 495_803n }, 6, 9);
  assert.equal(sell.baseAmount, 0.049084491, "what the seller received, the quote the panel showed");
  assert.equal(sell.side, "sell");
});

test("the chart's bars come out strictly ascending even when two trades share a second", () => {
  const trades = [
    { time: 100, priceBase: 1, baseAmount: 1 },
    { time: 100, priceBase: 2, baseAmount: 1 },
    { time: 90, priceBase: 1.5, baseAmount: 1 },
  ];
  const bars = C.tradesToCandles(trades);
  assert.deepEqual(bars.map((b) => b.time), [100, 101, 102]);
  assert.equal(bars[1].open, 1);
  assert.equal(bars[1].close, 2);
});

// ─── review round 2026-09-27 ────────────────────────────────────────────────────────────────
test("a trade is charted at the spot price it left behind (post-trade reserves), matching the header", () => {
  // ARCT2's last pool sell on Sui testnet: its reserves after the trade, and the header's price.
  const row = { digest: "D6", timeMs: 0, trader: SUI_TRADER, isBuy: false, suiAmount: 35_690_368n, tokenAmount: 267_199_469_227_370n, fee: 356_904n, vN: 24_929_873n, vT: 453_830_227_104_567n, inPool: true };
  const t = T.suiTradeToTrade(row, 6, 9);
  assert.ok(Math.abs(t.priceBase - 0.024929873 / 453_830_227.104567) < 1e-22, "spot = (vN / 1e9) / (vT / 1e6)");
  assert.ok(t.priceBase < 35_690_368 / 1e9 / 267_199_469.22737, "a sell leaves the price below its own average fill");
  // Without reserves (an older row) the average fill price is the fallback, never 0.
  const noReserves = T.suiTradeToTrade({ ...row, vN: 0n, vT: 0n }, 6, 9);
  assert.ok(noReserves.priceBase > 0);
  const apt = T.aptosTradeToTrade({ version: "1", hash: "0xa", timeMs: 0, trader: TRADER, isBuy: true, nativeAmount: 2_000_000n, tokenAmount: 44_390_630_190_910n, fee: 20_000n, vN: 42_152_867n, vT: 896_167_990_000_000n, phase: 0 }, 6, 8);
  assert.ok(Math.abs(apt.priceBase - 0.42152867 / 896_167_990) < 1e-20);
});

test("aptosTrades and suiTrades carry each trade's post-trade reserves", async () => {
  const rows = await A.aptosTrades({ ...aptosCfg, rpcUrl: "https://node2.test/v1" }, TOKEN, async (url) => {
    if (String(url).endsWith("/graphql")) return json({ data: { account_transactions: [{ transaction_version: 7 }] } });
    return json({ success: true, hash: "0x7", version: "7", timestamp: "1000", events: [tradeEvent(TOKEN, { is_buy: true, native_amount: "1", token_amount: "1", fee: "0", phase: 0, v_n: "123", v_t: "456" })] });
  });
  assert.deepEqual([rows[0].vN, rows[0].vT], [123n, 456n]);
});
