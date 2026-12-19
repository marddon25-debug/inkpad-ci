// node --experimental-strip-types --test scripts/stock-mint-first.test.mjs
// STARKStock instant buy, the pure half (lib/starknet/stockMintFirst.ts): firm quote with the 3% buffer, income and
// shortfall, order id, InstantVault calldata and view decoding, config parse, the payment match.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
const M = await import("../lib/starknet/stockMintFirst.ts");

const E18 = 10n ** 18n;
const VAULT = "0x0123", ST = "0x0456", BUYER = "0x0abc";

test("firm price is live + 3%, rounded up; shares rounded down", () => {
  const q = M.firmQuote({ usdcIn6: 100_000_000n, feeBps: 50, livePx6: 180_000_000n, decimals: 18 });
  assert.equal(q.fee6, 500_000n);
  assert.equal(q.net6, 99_500_000n);
  assert.equal(q.firmPx6, 185_400_000n);
  assert.equal(q.shares, (99_500_000n * E18) / 185_400_000n);
  assert.ok(q.shares < q.standardShares);
  // the margin is about 3% of net at the live price
  assert.ok(q.marginUsd6 > 2_890_000n && q.marginUsd6 < 2_910_000n, String(q.marginUsd6));
  assert.equal(M.firmQuote({ usdcIn6: 10n, feeBps: 0, livePx6: 3n, decimals: 0 }).firmPx6, 4n); // ceil(3 * 1.03)
});

test("firm quote refuses bad input", () => {
  assert.throws(() => M.firmQuote({ usdcIn6: 1n, feeBps: 50, livePx6: 0n, decimals: 18 }));
  assert.throws(() => M.firmQuote({ usdcIn6: 0n, feeBps: 50, livePx6: 1n, decimals: 18 }));
  assert.throws(() => M.firmQuote({ usdcIn6: 1n, feeBps: 101, livePx6: 1n, decimals: 18 }));
});

test("income and shortfall per order", () => {
  const up = M.orderIncome({ shares: E18, delivered: E18 + E18 / 50n, px6: 180_000_000n, decimals: 18 });
  assert.equal(up.shares, E18 / 50n);
  assert.equal(up.usd6, 3_600_000n);
  assert.equal(up.shortfall, false);
  const down = M.orderIncome({ shares: E18, delivered: E18 - E18 / 100n, px6: 180_000_000n, decimals: 18 });
  assert.equal(down.usd6, -1_800_000n);
  assert.equal(down.shortfall, true);
  assert.equal(M.sharesUsd6(1n, 180_000_000n, 18), 1n); // rounds up
});

test("order id is a non-zero felt from the buy hash", () => {
  const h = "0x" + "ff".repeat(32);
  const id = M.earlyOrderId(h);
  assert.ok(BigInt(id) < 2n ** 251n && BigInt(id) > 0n);
  assert.equal(BigInt(id), BigInt(h) >> 5n);
  assert.throws(() => M.earlyOrderId("0x12"));
  assert.throws(() => M.earlyOrderId("0x" + "00".repeat(31) + "1f"));
});

test("calls: mint_early, convert, unwrap with u256 low/high", () => {
  const big = (1n << 130n) + 5n;
  assert.deepEqual(M.mintEarlyCall(VAULT, "0x7", BUYER, big), { contractAddress: "0x123", entrypoint: "mint_early", calldata: ["0x7", "0xabc", "0x5", "0x4"] });
  assert.deepEqual(M.convertCall(VAULT, "0x7", 9n), { contractAddress: "0x123", entrypoint: "convert", calldata: ["0x7", "0x9", "0x0"] });
  assert.deepEqual(M.unwrapCall(VAULT, 9n), { contractAddress: "0x123", entrypoint: "unwrap", calldata: ["0x9", "0x0"] });
  assert.throws(() => M.mintEarlyCall(VAULT, "0x7", BUYER, 0n));
  assert.throws(() => M.mintEarlyCall(VAULT, "0x7", "0x0", 1n));
});

test("vault views decode (config layout of InstantVault.config)", () => {
  const u = (x) => [`0x${(x & (2n ** 128n - 1n)).toString(16)}`, `0x${(x >> 128n).toString(16)}`];
  const config = [ST, "0x7ea", ...u(5n * E18), ...u(50n * E18), ...u(E18), ...u(11n * E18), "0x1", "0x0", "0x2", "0x3", "0x1"];
  const v = M.decodeVault(config, [...u(3n * E18), ...u(E18)], u(E18), ["0x6b49d200"]);
  assert.equal(v.hardMaxOrder, 5n * E18);
  assert.equal(v.totalCap, 11n * E18);
  assert.equal(v.minter, "0x3");
  assert.equal(v.paused, true);
  assert.equal(v.unbacked, 2n * E18);
  assert.equal(v.room, E18);
  assert.equal(v.unbackedSince, 1_800_000_000);
  assert.throws(() => M.decodeVault(config.slice(1), [...u(1n), ...u(1n)], u(1n), ["0x0"]));
});

test("config parse: empty means off, every field checked", () => {
  assert.deepEqual(M.parseMintFirstConfig({ minter: "", vaults: [] }), { missing: ["minter", "vaults"] });
  const ok = M.parseMintFirstConfig({ minter: "0x5", vaults: [{ ticker: "NVDA", vault: VAULT, sToken: ST, decimals: 18 }] });
  assert.ok("config" in ok);
  assert.ok("missing" in M.parseMintFirstConfig({ minter: "0x5", vaults: [{ ticker: "NVDA", vault: ST, sToken: ST, decimals: 18 }] }));
  assert.ok("missing" in M.parseMintFirstConfig({ minter: "0x5", vaults: [{ ticker: "NVDA", vault: VAULT, sToken: ST, decimals: 18 }, { ticker: "NVDA", vault: "0x9", sToken: ST, decimals: 18 }] }));
});

test("flags are exactly '1'", () => {
  assert.equal(M.serverFlagOn({}), false);
  assert.equal(M.serverFlagOn({ STARKNET_STOCK_MINT_FIRST: "true" }), false);
  assert.equal(M.serverFlagOn({ STARKNET_STOCK_MINT_FIRST: "1" }), true);
  assert.equal(M.pageFlagOn(undefined), false);
  assert.equal(M.pageFlagOn("1"), true);
});

test("payment must carry exactly the quoted calls from the buyer", () => {
  const sel = (n) => ({ transfer: "0x83afd3f4caedc6eebf44246fe54e38c95e3179a5ec9ea81740eca5b482d12e", deposit: "0x99" })[n];
  const expected = [{ contractAddress: "0x0c", entrypoint: "transfer", calldata: ["0x1", "0x64", "0x0"] }, { contractAddress: "0x0d", entrypoint: "deposit", calldata: ["0x2"] }];
  const calldata = ["0x2", "0xc", sel("transfer"), "0x3", "0x1", "0x64", "0x0", "0xd", "0x99", "0x1", "0x2"];
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata, expected, selectorOf: sel }), true);
  assert.equal(M.paymentMatches({ sender: "0xdead", buyer: BUYER, calldata, expected, selectorOf: sel }), false);
  const less = [...calldata]; less[5] = "0x63"; // one unit less paid
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata: less, expected, selectorOf: sel }), false);
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata: ["0x1", ...calldata.slice(1, 7)], expected, selectorOf: sel }), false); // payment left out
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata: [...calldata, "0x0"], expected, selectorOf: sel }), false); // trailing junk
  // a coin swap in front is fine; the quoted calls split apart or reordered is not
  const swapFirst = ["0x3", "0xe", "0x77", "0x1", "0x5", ...calldata.slice(1)];
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata: swapFirst, expected, selectorOf: sel }), true);
  const split = ["0x3", ...calldata.slice(1, 7), "0xe", "0x77", "0x0", ...calldata.slice(7)];
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata: split, expected, selectorOf: sel }), false);
  assert.equal(M.paymentMatches({ sender: BUYER, buyer: BUYER, calldata, expected: [], selectorOf: sel }), false);
  assert.equal(M.decodeMulticall(["0x0"]), null);
});
