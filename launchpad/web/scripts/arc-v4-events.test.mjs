import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";
import {
  ARC_V4_POOL_MANAGER, ARC_V4_USDC, ARC_V4_SWAP_TOPIC, ARC_V4_MIN_SQRT_PRICE,
  ARC_V4_MAX_SQRT_PRICE, ARC_V4_MAX_LOGS, ArcV4EventError,
  computeArcV4PoolId, createArcV4EventDecoder, arcV4SpotPrice, formatArcV4Units,
} from "../lib/server/arcV4Events.ts";

// Synthetic own-registry fixtures. None are deployed, registered, or third-party tokens.
const TOKEN0 = "0x1111111111111111111111111111111111111111";
const TOKEN1 = "0x9999999999999999999999999999999999999999";
const HOOK = "0x7777777777777777777777777777777777772044";
const ROUTER = "0x8888888888888888888888888888888888888888";
const BLOCK = `0x${"ab".repeat(32)}`;
const TX = `0x${"cd".repeat(32)}`;
const OTHER_BLOCK = `0x${"ef".repeat(32)}`;
const OTHER_TX = `0x${"12".repeat(32)}`;
const Q96 = 1n << 96n;
const U256 = 1n << 256n;
const SWAP = parseAbiItem("event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)");
const DATA = [{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }];

function entry(tokenIs0 = true) {
  const token = tokenIs0 ? TOKEN0 : TOKEN1;
  const key = { currency0: tokenIs0 ? token : ARC_V4_USDC, currency1: tokenIs0 ? ARC_V4_USDC : token,
    fee: 10000, tickSpacing: 200, hooks: HOOK };
  return { ...key, chainId: 5042, poolManager: ARC_V4_POOL_MANAGER, poolId: computeArcV4PoolId(key),
    token, tokenDecimals: 18, quote: ARC_V4_USDC, quoteDecimals: 6 };
}

function log(e = entry(), options = {}) {
  const tokenDelta = options.tokenDelta ?? 2n * 10n ** 18n;
  const quoteDelta = options.quoteDelta ?? -3_000_001n;
  const amount0 = e.token === e.currency0 ? tokenDelta : quoteDelta;
  const amount1 = e.token === e.currency0 ? quoteDelta : tokenDelta;
  return { address: ARC_V4_POOL_MANAGER,
    topics: encodeEventTopics({ abi: [SWAP], eventName: "Swap", args: { id: e.poolId, sender: ROUTER } }),
    data: encodeAbiParameters(DATA, [amount0, amount1, options.sqrt ?? Q96, options.liquidity ?? 100n,
      options.tick ?? 0, options.fee ?? 10000]),
    blockNumber: "0x100", blockHash: BLOCK, transactionHash: TX, transactionIndex: "0x2", logIndex: "0x7", removed: false,
    ...options.identity,
  };
}

function withWord(value, index, raw) {
  const word = (raw < 0n ? U256 + raw : raw).toString(16).padStart(64, "0");
  assert.equal(word.length, 64);
  return { ...value, data: value.data.slice(0, 2 + index * 64) + word + value.data.slice(2 + (index + 1) * 64) };
}

function fails(fn, code) {
  assert.throws(fn, (error) => error instanceof ArcV4EventError && (!code || error.code === code));
}

test("PoolId and Swap topic match independently generated Foundry cast vectors", () => {
  assert.equal(entry().poolId, "0xd7ba1db569f16870541a1ceb6850ef5bbfb24f7e82776a72840c147e3fddda68");
  assert.equal(ARC_V4_SWAP_TOPIC, "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f");
  assert.notEqual(computeArcV4PoolId({ ...entry(), hooks: "0x6666666666666666666666666666666666662044" }), entry().poolId);
});

for (const tokenIs0 of [true, false]) {
  for (const buy of [true, false]) {
    test(`${buy ? "buy" : "sell"}, token currency${tokenIs0 ? "0" : "1"}: signed swapper legs and exact units`, () => {
      const e = entry(tokenIs0);
      const result = createArcV4EventDecoder(e).decode(log(e, {
        tokenDelta: (buy ? 1n : -1n) * 2000000000000000001n, quoteDelta: (buy ? -1n : 1n) * 3000001n,
      }));
      assert.equal(result.side, buy ? "buy" : "sell");
      assert.equal(result.grossTokenAmount, "2.000000000000000001");
      assert.equal(result.grossQuoteAmount, "3.000001");
      assert.equal(result.tokenDeltaRaw, `${buy ? "" : "-"}2000000000000000001`);
      assert.equal(result.quoteDeltaRaw, `${buy ? "-" : ""}3000001`);
      assert.equal(result.senderRouter, ROUTER);
      assert.equal("trader" in result, false);
      assert.equal("user" in result, false);
      assert.equal(result.amountBasis, "gross-pool-delta-before-afterSwap-hook");
      assert.equal(result.blockNumber, "256");
      assert.equal(result.transactionIndex, "2");
      assert.equal(result.logIndex, "7");
      assert.ok(result.eventId.includes(BLOCK) && result.eventId.includes(TX));
      assert.doesNotThrow(() => JSON.stringify(result), "all output amounts/identities are JSON-safe strings");
    });
  }
}

test("scope excludes other emitter, hook-derived pool, poolId, and event before payload decoding", () => {
  const e = entry(); const decoder = createArcV4EventDecoder(e); const good = log(e);
  const thirdParty = { ...e, hooks: "0x6666666666666666666666666666666666662044" };
  thirdParty.poolId = computeArcV4PoolId(thirdParty);
  for (const excluded of [
    { ...good, address: ROUTER, data: "not ABI" },
    { ...good, topics: [good.topics[0], `0x${"11".repeat(32)}`], data: "not ABI" },
    { ...log(thirdParty), data: "not ABI" },
    { ...good, topics: [`0x${"22".repeat(32)}`], data: "not ABI" },
  ]) assert.equal(decoder.decode(excluded), null);
  assert.equal(decoder.index([good, log(thirdParty)]).eventCount, 1);
  assert.equal(decoder.index([good, log(thirdParty)]).ignoredCount, 1);
});

test("registry rejects native/wrapper quotes, wrong decimals/network/manager/ordering, unsupported key, and pool mismatch", () => {
  const e = entry();
  for (const changes of [
    { chainId: 5042002 }, { poolManager: ROUTER }, { quote: `0x${"00".repeat(20)}` },
    { quote: ROUTER }, { quoteDecimals: 18 }, { tokenDecimals: 6 }, { token: TOKEN1 },
    { currency0: e.currency1, currency1: e.currency0 }, { currency0: `0x${"00".repeat(20)}` },
    { currency1: e.currency0 }, { fee: 3000 }, { tickSpacing: 60 },
    { hooks: "0x77777777777777777777777777777777777700c4" },
    { hooks: "0x6666666666666666666666666666666666662044" },
    { poolId: `0x${"33".repeat(32)}` }, { poolId: `0x${"00".repeat(32)}` },
    { currency0: "0x123" },
  ]) fails(() => createArcV4EventDecoder({ ...e, ...changes }));
  fails(() => createArcV4EventDecoder(undefined));
  const mutable = entry(); const decoder = createArcV4EventDecoder(mutable);
  mutable.token = TOKEN1;
  assert.equal(decoder.entry.token, TOKEN0, "later caller mutation cannot change the registry scope");
});

test("six data words and two indexed arguments are mandatory; seven-word sender-in-data trap rejected", () => {
  const good = log(); const decoder = createArcV4EventDecoder(entry());
  assert.equal(good.topics.length, 3);
  assert.equal(good.data.length, 2 + 6 * 64);
  const unindexedTrap = { ...good, topics: good.topics.slice(0, 2), data: good.topics[2] + good.data.slice(2) };
  for (const bad of [unindexedTrap, { ...good, topics: [...good.topics, good.topics[2]] },
    { ...good, data: `${good.data}${"00".repeat(32)}` }, { ...good, data: good.data.slice(0, -2) },
    { ...good, data: `0x${"g".repeat(384)}` }, { ...good, topics: [good.topics[0], ePoolId(), "0x01"] }]) {
    fails(() => decoder.decode(bad), "INVALID_LOG");
  }
});
function ePoolId() { return entry().poolId; }

test("noncanonical sender padding and zero sender are rejected", () => {
  const decoder = createArcV4EventDecoder(entry()); const good = log();
  for (const sender of [`0x${(1n << 160n).toString(16).padStart(64, "0")}`, `0x${"00".repeat(32)}`]) {
    fails(() => decoder.decode({ ...good, topics: [good.topics[0], good.topics[1], sender] }));
  }
});

test("int128 sign extension, negative range and signed padding are strict", () => {
  const decoder = createArcV4EventDecoder(entry()); const good = log();
  for (const [index, raw] of [
    [0, 1n << 127n], [0, -(1n << 127n) - 1n], [0, 1n << 200n],
    [1, (1n << 128n) - 1n], // truncated 128-bit -1 with zero rather than FF padding
    [1, -(1n << 128n)],
  ]) fails(() => decoder.decode(withWord(good, index, raw)), "INVALID_ABI_WORD");
});

test("uint160/uint128/uint24 padding and int24 sign extension are strict", () => {
  const decoder = createArcV4EventDecoder(entry()); const good = log();
  for (const [index, raw] of [[2, 1n << 160n], [3, 1n << 128n], [5, 1n << 24n],
    [4, (1n << 24n) - 1n], [4, -(1n << 23n) - 1n]]) {
    fails(() => decoder.decode(withWord(good, index, raw)), "INVALID_ABI_WORD");
  }
});

test("zero and same-sign pool legs never count as volume", () => {
  const decoder = createArcV4EventDecoder(entry());
  for (const [tokenDelta, quoteDelta] of [[0n, 1n], [1n, 0n], [0n, 0n], [1n, 1n], [-1n, -1n]]) {
    fails(() => decoder.decode(log(entry(), { tokenDelta, quoteDelta })), "INVALID_LEGS");
  }
});

test("int128 extrema and canonical price/tick/liquidity limits retain full precision", () => {
  const e = entry(); const decoder = createArcV4EventDecoder(e);
  for (const [sqrt, tick] of [[ARC_V4_MIN_SQRT_PRICE, -887272], [ARC_V4_MAX_SQRT_PRICE - 1n, 887272]]) {
    const result = decoder.decode(log(e, { tokenDelta: -(1n << 127n), quoteDelta: (1n << 127n) - 1n,
      sqrt, tick, liquidity: (1n << 128n) - 1n, fee: 10990 }));
    assert.equal(result.grossTokenRaw, (1n << 127n).toString());
    assert.equal(result.grossQuoteRaw, ((1n << 127n) - 1n).toString());
    assert.equal(result.liquidity, ((1n << 128n) - 1n).toString());
    assert.equal(result.sqrtPriceX96, sqrt.toString());
    assert.equal(result.tick, String(tick));
    assert.equal(result.swapFeePips, "10990", "event fee may include protocol fee beyond static LP fee");
  }
  assert.equal(decoder.decode(log(e, { liquidity: 0n })).liquidity, "0", "liquidity after reaching range edge may be zero");
});

test("out-of-TickMath prices/ticks and nonsensical event fees are rejected", () => {
  const decoder = createArcV4EventDecoder(entry());
  for (const sqrt of [0n, ARC_V4_MIN_SQRT_PRICE - 1n, ARC_V4_MAX_SQRT_PRICE]) fails(() => decoder.decode(log(entry(), { sqrt })), "INVALID_PRICE");
  for (const tick of [-887273, 887273]) fails(() => decoder.decode(log(entry(), { tick })), "INVALID_TICK");
  for (const fee of [0, 9999, 1000001]) fails(() => decoder.decode(log(entry(), { fee })), "INVALID_FEE");
});

test("pending/malformed block, transaction, index and removed identities fail closed", () => {
  const decoder = createArcV4EventDecoder(entry()); const good = log();
  for (const changes of [
    { blockHash: null }, { transactionHash: "0x123" }, { blockHash: `0x${"00".repeat(32)}` },
    { blockNumber: null }, { blockNumber: "0x0100" }, { blockNumber: "256" },
    { blockNumber: 9007199254740992 }, { logIndex: -1 }, { transactionIndex: 0.5 },
    { logIndex: 1n << 64n }, { removed: undefined }, { removed: "false" },
  ]) fails(() => decoder.decode({ ...good, ...changes }), "INVALID_IDENTITY");
  const result = decoder.decode({ ...good, blockNumber: 9007199254740993n, transactionIndex: 2, logIndex: 7 });
  assert.equal(result.blockNumber, "9007199254740993");
});

test("sqrt price orientation and 18/6 decimal scaling are exact in both orders", () => {
  assert.equal(arcV4SpotPrice(entry(true), Q96).quotePerToken, "1000000000000");
  assert.equal(arcV4SpotPrice(entry(false), Q96).quotePerToken, "1000000000000");
  assert.equal(arcV4SpotPrice(entry(true), Q96 * 2n).quotePerToken, "4000000000000");
  assert.equal(arcV4SpotPrice(entry(false), Q96 * 2n).quotePerToken, "250000000000");
  const p = arcV4SpotPrice(entry(false), Q96 * 3n, 6);
  assert.equal(p.quotePerToken, "111111111111.111111");
  assert.equal(p.numerator, "1000000000000");
  assert.equal(p.denominator, "9");
  assert.equal(p.truncated, true);
  assert.equal(p.rounding, "down");
});

test("price truncation is bounded, non-scientific and preserves an exact rational", () => {
  for (const e of [entry(true), entry(false)]) {
    for (const sqrt of [ARC_V4_MIN_SQRT_PRICE, Q96 - 1n, Q96 + 1n, ARC_V4_MAX_SQRT_PRICE - 1n]) {
      const p = arcV4SpotPrice(e, sqrt, 80);
      assert.match(p.quotePerToken, /^(0|[1-9][0-9]*)(\.[0-9]{1,80})?$/);
      const [integer, fraction = ""] = p.quotePerToken.split(".");
      const decimalScaled = BigInt(integer) * 10n ** 80n + BigInt(fraction.padEnd(80, "0"));
      const numerator = BigInt(p.numerator); const denominator = BigInt(p.denominator);
      assert.equal(decimalScaled, numerator * 10n ** 80n / denominator);
    }
  }
  assert.equal(arcV4SpotPrice(entry(false), Q96 * 3n, 0).quotePerToken, "111111111111");
  const tiny = arcV4SpotPrice(entry(true), ARC_V4_MIN_SQRT_PRICE, 0);
  assert.equal(tiny.quotePerToken, "0"); assert.equal(tiny.truncated, true); assert.notEqual(tiny.numerator, "0");
  for (const precision of [-1, 81, 1.5, NaN, Infinity, "30"]) fails(() => arcV4SpotPrice(entry(), Q96, precision), "INVALID_PRECISION");
  fails(() => arcV4SpotPrice(entry(), 1), "INVALID_PRICE");
});

test("base-unit formatting never converts monetary values through Number", () => {
  assert.equal(formatArcV4Units(0n, 18), "0");
  assert.equal(formatArcV4Units(-1n, 18), "-0.000000000000000001");
  assert.equal(formatArcV4Units(9007199254740993n, 6), "9007199254.740993");
  assert.equal(formatArcV4Units(10n ** 40n, 18), "10000000000000000000000");
  assert.equal(formatArcV4Units(-123n, 0), "-123");
  fails(() => formatArcV4Units(1, 18), "INVALID_AMOUNT");
});

test("duplicates do not inflate trades or gross volume; unique same-transaction logs do count", () => {
  const decoder = createArcV4EventDecoder(entry()); const first = log();
  const second = log(entry(), { tokenDelta: -(10n ** 18n), quoteDelta: 1_000_000n, identity: { logIndex: "0x8" } });
  const result = decoder.index([second, first, first, structuredClone(second)]);
  assert.equal(result.eventCount, 2); assert.equal(result.duplicateCount, 2);
  assert.deepEqual(result.swaps.map(s => s.logIndex), ["7", "8"]);
  assert.deepEqual(result.grossVolume, { tokenRaw: "3000000000000000000", quoteRaw: "4000001",
    buyTokenRaw: "2000000000000000000", buyQuoteRaw: "3000001", sellTokenRaw: "1000000000000000000", sellQuoteRaw: "1000000" });
});

test("removed tombstones win in either delivery order and repeated removals do not subtract twice", () => {
  const decoder = createArcV4EventDecoder(entry()); const active = log(); const removed = { ...active, removed: true };
  assert.equal(decoder.decode(removed).removed, true);
  for (const logs of [[active, removed, active], [removed, active, removed], [removed]]) {
    const result = decoder.index(logs);
    assert.equal(result.eventCount, 0); assert.equal(result.removedEventIds.length, 1);
    assert.equal(result.grossVolume.tokenRaw, "0"); assert.equal(result.grossVolume.quoteRaw, "0");
  }
});

test("reorg reinclusion counts only new block and old removal cannot delete its replacement", () => {
  const decoder = createArcV4EventDecoder(entry()); const old = log();
  const replacement = log(entry(), { tokenDelta: 4n * 10n ** 18n, quoteDelta: -5_000_000n,
    identity: { blockHash: OTHER_BLOCK, transactionHash: TX } });
  const result = decoder.index([old, replacement, { ...old, removed: true }, replacement]);
  assert.equal(result.eventCount, 1); assert.equal(result.swaps[0].blockHash, OTHER_BLOCK);
  assert.equal(result.grossVolume.tokenRaw, "4000000000000000000");
  assert.equal(result.grossVolume.quoteRaw, "5000000");
});

test("conflicting active forks, changed duplicate payloads and reused block slots fail instead of inflating", () => {
  const decoder = createArcV4EventDecoder(entry()); const first = log();
  for (const other of [
    { ...first, blockHash: OTHER_BLOCK },
    { ...first, blockHash: OTHER_BLOCK, blockNumber: "0x101" },
    { ...first, transactionHash: OTHER_TX },
    withWord(first, 1, -3_000_002n),
    { ...first, transactionIndex: "0x3" },
  ]) fails(() => decoder.index([first, other]));
});

test("aggregated volumes above uint128 remain exact decimal strings", () => {
  const e = entry(); const decoder = createArcV4EventDecoder(e);
  const value = (1n << 127n) - 1n;
  const logs = Array.from({ length: 10 }, (_, i) => log(e, {
    tokenDelta: value, quoteDelta: -value, identity: { logIndex: BigInt(i) },
  }));
  const result = decoder.index(logs.concat(logs));
  assert.equal(result.eventCount, 10); assert.equal(result.duplicateCount, 10);
  assert.equal(result.grossVolume.quoteRaw, (value * 10n).toString());
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("block hashes and transaction positions cannot carry inconsistent identities across distinct logs", () => {
  const decoder = createArcV4EventDecoder(entry()); const first = log();
  for (const identity of [
    { blockNumber: "0x101", logIndex: "0x8" },
    { transactionIndex: "0x3", logIndex: "0x8" },
    { transactionHash: OTHER_TX, logIndex: "0x8" },
  ]) fails(() => decoder.index([first, log(entry(), { identity })]));
  const valid = log(entry(), { identity: { transactionHash: OTHER_TX, transactionIndex: "0x3", logIndex: "0x8" } });
  assert.equal(decoder.index([valid, first]).eventCount, 2);
});

test("bounded input window rejects excess work and malformed matching logs fail the batch", () => {
  const decoder = createArcV4EventDecoder(entry());
  assert.equal(decoder.index([]).eventCount, 0);
  fails(() => decoder.index(Array(ARC_V4_MAX_LOGS + 1).fill(log())), "INVALID_LOG_WINDOW");
  fails(() => decoder.index([log(), { ...log(), data: "0x" }]), "INVALID_LOG");
});
