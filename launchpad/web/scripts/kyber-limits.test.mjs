// The security-critical core of the KyberSwap Limit Order integration (lib/live/kyberCheck.ts):
// the exact price maths, and the EIP-712 verification that refuses to let the wallet sign anything
// other than exactly the order the user asked for. This is what makes the "server never signs"
// design safe: a tampered order message (another maker, another token, a larger amount, a fee over
// the cap, a predicate that validates against another contract) must be REFUSED, not signed.
// Ported from the terminal's evm-limits checks (paperpump).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { checkOrderTypedData, checkCancelTypedData, priceMul, plainDecimal, feeOf, toRaw, fromRaw, loQuoteAssets, KYBER_DSLO, ORDER_FIELDS, ZERO_ADDR } =
  await import("../lib/live/kyberCheck.ts");

const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const ORDER_TYPE = ORDER_FIELDS.split(",").map((f) => {
  const [name, type] = f.split(":");
  return { name, type };
});
const MAKER = "0x1111111111111111111111111111111111111111";
const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN = "0x2222222222222222222222222222222222222222";

/** Build an order typed-data message that is EXACTLY what the checker expects for these params,
 *  the way Kyber's sign-message endpoint would, so checkOrderTypedData(td, w) returns null. */
function goodOrder({ chainId = 5042, making = 1000000n, taking = 500000000000000000n, expiredAt = Math.floor(Date.now() / 1000) + 3600, feeRate = 100 } = {}) {
  const amounts = word(making) + word(taking);
  const feeConfig = (BigInt(feeRate) << 160n).toString();
  const predicate = "0x961d5b1e" + "63592c2b" + word(BigInt(expiredAt)) + "cf6fc6e3" + word(MAKER) + word(KYBER_DSLO);
  const message = {
    salt: "123456789",
    makerAsset: USDC,
    takerAsset: TOKEN,
    maker: MAKER,
    receiver: MAKER,
    allowedSender: ZERO_ADDR,
    makingAmount: String(making),
    takingAmount: String(taking),
    feeConfig,
    makerAssetData: "0x",
    takerAssetData: "0x",
    getMakerAmount: "0xf4a215c3" + amounts,
    getTakerAmount: "0x296637bf" + amounts,
    predicate,
    interaction: "0x",
  };
  const td = { types: { Order: ORDER_TYPE }, domain: { name: "Kyber DSLO Protocol", version: "2", chainId, verifyingContract: KYBER_DSLO }, primaryType: "Order", message };
  const w = { chainId, contract: KYBER_DSLO, maker: MAKER, makerAsset: USDC, takerAsset: TOKEN, makingAmount: making, takingAmount: taking, expiredAt };
  return { td, w };
}

test("checkOrderTypedData accepts exactly the order asked for", () => {
  const { td, w } = goodOrder();
  assert.equal(checkOrderTypedData(td, w), null);
});

test("checkOrderTypedData refuses tampering with every material field", () => {
  const cases = [
    ["another contract", (td) => (td.domain.verifyingContract = "0x" + "9".repeat(40))],
    ["another chain", (td) => (td.domain.chainId = 1)],
    ["another protocol", (td) => (td.domain.name = "Evil Protocol")],
    ["another maker", (td) => (td.message.maker = "0x" + "9".repeat(40))],
    ["another receiver", (td) => (td.message.receiver = "0x" + "9".repeat(40))],
    ["restricts who can fill", (td) => (td.message.allowedSender = "0x" + "9".repeat(40))],
    ["trades other tokens", (td) => (td.message.makerAsset = "0x" + "9".repeat(40))],
    ["carries other amounts", (td) => (td.message.makingAmount = "999")],
    ["runs extra calls", (td) => (td.message.interaction = "0xdeadbeef")],
    ["prices fills differently", (td) => (td.message.getMakerAmount = "0xf4a215c3" + word(1n) + word(2n))],
    ["expires at another time", (td) => (td.message.predicate = td.message.predicate.replace("63592c2b", "63592c2b".replace("c", "d")))],
  ];
  for (const [why, mutate] of cases) {
    const { td, w } = goodOrder();
    mutate(td);
    const result = checkOrderTypedData(td, w);
    assert.ok(result !== null, `expected refusal for: ${why}`);
  }
});

test("checkOrderTypedData refuses a fee over the 1% cap", () => {
  const { td, w } = goodOrder({ feeRate: 1001 }); // > MAX_LO_FEE_RATE (1000 = 1%)
  const result = checkOrderTypedData(td, w);
  assert.ok(result && /fee/i.test(result), result || "expected a fee refusal");
});

test("checkCancelTypedData accepts a matching cancel and refuses mismatches", () => {
  const good = { types: { CancelOrder: [] }, domain: { chainId: 5042 }, primaryType: "CancelOrder", message: { chainId: 5042, maker: MAKER, orderIds: [7, 8] } };
  assert.equal(checkCancelTypedData(good, { chainId: 5042, maker: MAKER, orderIds: [7, 8] }), null);
  assert.ok(checkCancelTypedData(good, { chainId: 5042, maker: MAKER, orderIds: [7, 9] })); // other orders
  assert.ok(checkCancelTypedData({ ...good, message: { ...good.message, maker: "0x" + "9".repeat(40) } }, { chainId: 5042, maker: MAKER, orderIds: [7, 8] })); // other maker
});

test("priceMul / plainDecimal / toRaw / fromRaw are exact", () => {
  // 10 USDC (6dp) at a limit of 2 USDC per token (18dp) → 5 tokens on a buy (invert = divide by price).
  const making = toRaw("10", 6); // 10_000_000
  assert.equal(making, 10000000n);
  const taking = priceMul(making, 6, "2", 18, true); // buy: tokens out = USDC / price
  assert.equal(fromRaw(taking, 18), 5);
  // Sell: 5 tokens (18dp) at 2 USDC/token → 10 USDC (6dp) out (not inverted).
  const sellTaking = priceMul(toRaw("5", 18), 18, "2", 6, false);
  assert.equal(fromRaw(sellTaking, 6), 10);
  assert.equal(plainDecimal(0.00001234567), "0.00001234567");
  assert.equal(plainDecimal(1234.5), "1234.5");
  assert.equal(plainDecimal(0), "");
});

test("feeOf unpacks the packed feeConfig", () => {
  const f = feeOf((100n << 160n).toString());
  assert.equal(f.rate, 100); // 0.1%
  assert.equal(f.takerAssetFee, false);
});

test("loQuoteAssets: Arc offers USDC only (base is USDC itself); a WETH chain offers both", () => {
  const arc = loQuoteAssets({ chainId: 5042, contracts: { weth: USDC }, baseIsWrappedNative: false });
  assert.deepEqual(arc.map((q) => q.key), ["USDC"]);
  const base = loQuoteAssets({ chainId: 8453, contracts: { weth: "0x4200000000000000000000000000000000000006" }, baseIsWrappedNative: true });
  assert.deepEqual(base.map((q) => q.key).sort(), ["USDC", "WRAPPED"]);
});
