// STARKPad Stocks tab rules (lib/starknet/stocks.ts): verified-only, empty today, company-named memecoins refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STOCK_IMPOSTORS, VERIFIED_STARKNET_STOCKS, MIN_POOL_USD, claimsStock, listedStocks, snNorm, starknetStockVerdict } from "../lib/starknet/stocks.ts";

const good = {
  address: "0x0123", symbol: "TSLAx", name: "Tesla xStock", ticker: "TSLA", issuer: "Backed", decimals: 18,
  attestationUrl: "https://issuer.example/starknet", termsUrl: "https://issuer.example/terms", poolUsd: MIN_POOL_USD, verifiedAt: "2026-12-06",
};

test("the allowlist is empty today: no issuer has listed on Starknet", () => {
  assert.equal(VERIFIED_STARKNET_STOCKS.length, 0);
  assert.equal(listedStocks().length, 0);
});

test("every known look-alike is refused by address, whatever it claims to be", () => {
  for (const x of STOCK_IMPOSTORS) {
    assert.ok(snNorm(x.address), x.symbol);
    const v = starknetStockVerdict({ address: x.address, symbol: "USDC", name: "USD Coin" });
    assert.equal(v.kind, "refused");
    assert.equal(v.reason, "impostor");
  }
  // short and padded forms are the same address
  const short = STOCK_IMPOSTORS[0].address.replace(/^0x0+/, "0x");
  assert.equal(starknetStockVerdict({ address: short }).kind, "refused");
  // even an allowlist entry can't whitelist one
  assert.equal(listedStocks([{ ...good, address: STOCK_IMPOSTORS[0].address }]).length, 0);
});

test("a token claiming a stock without an issuer attestation is refused", () => {
  for (const t of [{ symbol: "NVDA" }, { symbol: "tQQQ" }, { symbol: "AAPLx" }, { symbol: "SPYon" }, { symbol: "X", name: "Tesla Token" }, { symbol: "BSTOCK" }, { symbol: "Z", name: "Tokenized Stock" }]) {
    assert.equal(claimsStock(t), true, JSON.stringify(t));
    const v = starknetStockVerdict({ address: "0x0999", ...t });
    assert.deepEqual(v, { kind: "refused", reason: "no-attestation" });
  }
  for (const t of [{ symbol: "STRK", name: "Starknet" }, { symbol: "ETH", name: "Ether" }, { symbol: "USDC", name: "USD Coin" }, { symbol: "PEPE", name: "Pepe" }]) assert.equal(claimsStock(t), false, t.symbol);
  assert.equal(starknetStockVerdict({ address: "0x0999", symbol: "PEPE" }).kind, "unknown");
});

test("listing needs an https issuer attestation + terms, a real pool and a valid address", () => {
  assert.equal(listedStocks([good]).length, 1);
  assert.equal(starknetStockVerdict({ address: "0x123", symbol: "TSLAx" }, [good]).kind, "verified");
  assert.equal(listedStocks([{ ...good, poolUsd: MIN_POOL_USD - 1 }]).length, 0);
  assert.equal(listedStocks([{ ...good, attestationUrl: "http://issuer.example" }]).length, 0);
  assert.equal(listedStocks([{ ...good, attestationUrl: "" }]).length, 0);
  assert.equal(listedStocks([{ ...good, termsUrl: "" }]).length, 0);
  assert.equal(listedStocks([{ ...good, address: "0xzz" }]).length, 0);
  assert.equal(listedStocks([{ ...good, issuer: " " }]).length, 0);
  assert.equal(listedStocks([good, { ...good, address: "0x00123" }]).length, 1, "one entry per address");
  // an unlisted entry is not "verified": it still claims a stock, so it's refused
  assert.equal(starknetStockVerdict({ address: "0x123", symbol: "TSLAx" }, [{ ...good, poolUsd: 1 }]).kind, "refused");
});
