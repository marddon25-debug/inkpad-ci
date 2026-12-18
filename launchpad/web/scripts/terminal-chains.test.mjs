#!/usr/bin/env node
// lib/terminalChains.ts: the terminal's indexed chains, its OHLCV chart source and the
// GeckoTerminal token/pool parser that stands in for Dexscreener where Dexscreener is absent.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const tc = await import("../lib/terminalChains.ts");
const { CHAINS } = await import("../lib/chains.ts");

test("registry: unique keys that collide with no app chain or other terminal chain", () => {
  const keys = tc.INDEXED_CHAINS.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
  const taken = new Set([...CHAINS.map((c) => c.key), "solana", "starknet", "sui-mainnet", "aptos-mainnet"]);
  for (const k of keys) assert.ok(!taken.has(k), `${k} collides`);
  for (const c of tc.INDEXED_CHAINS) {
    assert.match(c.gt, /^[a-z0-9_-]+$/);
    assert.match(c.explorer, /^https:\/\/[a-z0-9.-]+$/);
  }
  assert.equal(tc.indexedChain("polygon").gt, "polygon_pos"); // GeckoTerminal ids are not Dexscreener's
  assert.equal(tc.indexedChain("sei").ds, "seiv2");
  assert.equal(tc.indexedChain("plasma").ds, undefined); // not listed by Dexscreener: GT stats
  assert.equal(tc.indexedChain("nope"), null);
});

test("token ids: EVM lowercased; TON and Tron exact and validated", () => {
  assert.equal(tc.tokenId("evm", "0x6982508145454Ce325dDbE47a25d4ec3d2311933"), "0x6982508145454ce325ddbe47a25d4ec3d2311933");
  assert.equal(tc.tokenId("evm", "0x123"), "");
  const usdt = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
  assert.equal(tc.tokenId("ton", usdt), usdt);
  assert.equal(tc.isTonAddress("0:" + "a".repeat(64)), true);
  assert.equal(tc.tokenId("ton", usdt.toLowerCase()), ""); // TON ids are case-sensitive: a lowercased one is not an address
  assert.equal(tc.tokenId("tron", "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S"), "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S");
  assert.equal(tc.isTronAddress("TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3"), false); // too short
  assert.equal(tc.isTronAddress("XSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S"), false);
});

test("id rules per kind: what may be linked", () => {
  const evm = tc.idRules("evm"), ton = tc.idRules("ton"), tron = tc.idRules("tron");
  assert.equal(evm.trader("0xAbC"), "");
  assert.equal(tron.tx("0x" + "a".repeat(64)), "a".repeat(64));
  assert.equal(tron.trader("TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S"), "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S");
  assert.equal(ton.tx("javascript:alert(1)"), "");
  assert.equal(ton.token(" EQabc "), "EQabc");
});

test("explorers: etherscan-style, tonviewer and tronscan paths", () => {
  assert.equal(tc.chainExplorer(tc.indexedChain("ethereum")).tx("0xab"), "https://etherscan.io/tx/0xab");
  assert.equal(tc.chainExplorer(tc.indexedChain("ton")).token("EQx"), "https://tonviewer.com/EQx");
  assert.equal(tc.chainExplorer(tc.indexedChain("tron")).address("Tx"), "https://tronscan.org/#/address/Tx");
});

test("OHLCV: path per timeframe, newest-first rows to ascending candles, junk dropped", () => {
  assert.equal(tc.gtOhlcvPath("bsc", "0xPool", "0xT", "4h", 300), "/networks/bsc/pools/0xPool/ohlcv/hour?aggregate=4&limit=300&currency=usd&token=0xT");
  assert.match(tc.gtOhlcvPath("sui-network", "0xp", "0x2::sui::SUI", "1m"), /pools\/0xp\/ohlcv\/minute\?aggregate=1&limit=500&currency=usd&token=0x2%3A%3Asui%3A%3ASUI$/);
  const rows = [[1791652500, 2.2, 2.25, 2.19, 2.24, 783.8], [1791650700, 2.1, 2.2, 2.0, 2.2, 1e4], [1791649800, 0, 1, 1, 1, 1], ["x"], [1791648900, 2, 1.9, 2.1, 2.05, -5]];
  const c = tc.parseGtOhlcv({ data: { attributes: { ohlcv_list: rows } } });
  assert.deepEqual(c.map((x) => x.time), [1791648900, 1791650700, 1791652500]);
  // a malformed high/low is widened to contain open and close; negative volume is 0
  assert.deepEqual(c[0], { time: 1791648900, open: 2, high: 2.05, low: 2, close: 2.05, volume: 0 });
  assert.equal(tc.parseGtOhlcv({ status: { error_code: 429 } }), null);
});

test("GT token: supply/mcap/logo, and only pools where the token is the BASE side", () => {
  const T = "0x912ce59144191c1204e64559fe8253a0e49e6548";
  const json = {
    data: { attributes: { name: "Arbitrum", symbol: "ARB", decimals: 18, normalized_total_supply: "9999998978.2", market_cap_usd: "1260386307", fdv_usd: "1300000000", price_usd: "0.126", image_url: "https://assets.coingecko.com/arb.png" } },
    included: [
      { type: "token", id: "arbitrum_0x82af", attributes: { symbol: "WETH" } },
      { type: "pool", attributes: { address: "0xpoolA", name: "ARB / WETH 0.05%", reserve_in_usd: "1778934", base_token_price_usd: "0.126", volume_usd: { m5: "1", h1: "2", h6: "3", h24: "4" }, transactions: { m5: { buys: 1, sells: 2 }, h24: { buys: 10, sells: 20 } }, price_change_percentage: { h24: "-1.5" }, pool_created_at: "2023-03-23T00:00:00Z" },
        relationships: { base_token: { data: { id: `arbitrum_${T}` } }, quote_token: { data: { id: "arbitrum_0x82af" } }, dex: { data: { id: "uniswap_v3_arbitrum" } } } },
      { type: "pool", attributes: { address: "0xpoolB", reserve_in_usd: "9e9" },
        relationships: { base_token: { data: { id: "arbitrum_0xother" } }, quote_token: { data: { id: `arbitrum_${T}` } }, dex: { data: { id: "x" } } } },
    ],
  };
  const g = tc.parseGtToken(json, "arbitrum", T, (a, b) => String(a).toLowerCase() === b.toLowerCase());
  assert.equal(g.totalSupply, 9999998978.2);
  assert.equal(g.mcapUsd, 1260386307);
  assert.equal(g.pools.length, 1); // poolB prices the OTHER token
  assert.equal(g.pools[0].pool, "0xpoolA");
  assert.equal(g.pools[0].quoteSymbol, "WETH");
  assert.deepEqual(g.pools[0].sells, { m5: 2, h1: 0, h6: 0, h24: 20 });
  assert.equal(g.pools[0].change.h24, -1.5);
  assert.equal(tc.parseGtToken({}, "arbitrum", T, () => true), null);
  assert.equal(tc.parseGtToken({ data: { attributes: { image_url: "missing.png" } } }, "x", T, () => true).logo, "");
});
