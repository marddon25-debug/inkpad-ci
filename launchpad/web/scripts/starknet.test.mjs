#!/usr/bin/env node
// lib/starknet/*: calldata encoding, the launch price/pool math, the launch and swap call
// builders, and the AVNU call check. The on-chain behaviour (address prediction, the locked
// position, swaps) is proven on a mainnet fork by scripts/starknet-fork-e2e.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { register, createRequire } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const E = await import("../lib/starknet/encode.ts");
const K = await import("../lib/starknet/ekubo.ts");
const C = await import("../lib/starknet/constants.ts");
const A = await import("../lib/starknet/avnu.ts");
const sn = createRequire(import.meta.url)("starknet");

test("ByteArray encoding matches Cairo (and starknet.js), and decodes back", () => {
  assert.deepEqual(E.byteArray("Starknet Token"), ["0x0", "0x537461726b6e657420546f6b656e", "0xe"]);
  for (const s of ["", "ETH", "a".repeat(31), "A token name that is longer than thirty-one bytes!", "Mixed 123 !?.,"]) {
    const ours = E.byteArray(s);
    const ref = sn.CallData.compile([sn.byteArray.byteArrayFromString(s)]).map((x) => "0x" + BigInt(x).toString(16));
    assert.deepEqual(ours, ref, s);
    assert.equal(E.decodeString(ours), s);
  }
  assert.equal(E.decodeString(["0x455448"]), "ETH"); // short-string tokens
  assert.equal(E.decodeString(E.byteArray("Émoji 🚀")), "Émoji 🚀"); // our encoder is byte-exact (launches still allow ASCII only)
});

test("u256 / i129 / addresses", () => {
  assert.deepEqual(E.u256(2n ** 128n + 5n), ["0x5", "0x1"]);
  assert.equal(E.fromU256("0x5", "0x1"), 2n ** 128n + 5n);
  assert.deepEqual(E.i129(-7), ["0x7", "0x1"]);
  assert.deepEqual(E.i129(7), ["0x7", "0x0"]);
  assert.equal(E.snAddress("0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), C.STRK.address);
  for (const bad of ["0x0", "0x" + "8".padEnd(63, "0"), "abc", "", "0x" + "f".repeat(65)]) assert.equal(E.snAddress(bad), "", bad);
  assert.throws(() => E.hexFelt(2n ** 252n));
});

// Uniform over real addresses (< 2^251): the first of 63 hex digits is 0-7.
const randAddr = () => "0x" + Math.floor(Math.random() * 8).toString(16) + [...crypto.getRandomValues(new Uint8Array(31))].map((b) => b.toString(16).padStart(2, "0")).join("");

test("launch price: never under the ask (both token orders, STRK and USDC), on the tick grid, single-sided bounds", () => {
  let order0 = 0, order1 = 0;
  for (let i = 0; i < 400; i++) {
    const token = randAddr();
    const quote = i % 2 ? C.STRK : C.USDC;
    const ask = 1000 + Math.random() * 1e6;
    const p = K.launchPrice({ token, quote, supplyTokens: 1e9, startMcapUsd: ask, quoteUsd: quote === C.USDC ? 1 : 0.1 });
    assert.ok(p.startMcapUsd >= ask * (1 - 1e-9), `${p.startMcapUsd} < ${ask}`);
    assert.ok(p.startMcapUsd <= ask * 1.0205, `rounded too far: ${p.startMcapUsd / ask}`);
    assert.equal(Math.abs(p.initialTick % C.LAUNCH_TICK_SPACING), 0);
    if (p.tokenIsToken0) { order0++; assert.equal(p.lower, p.initialTick); assert.equal(p.upper, K.MAX_ALIGNED_TICK); }
    else { order1++; assert.equal(p.upper, p.initialTick); assert.equal(p.lower, -K.MAX_ALIGNED_TICK); }
    assert.equal(BigInt(p.key.token0) < BigInt(p.key.token1), true);
  }
  assert.ok(order0 > 0 && order1 > 0, "both orders exercised");
});

test("launch price: the $1,000 floor is refused below, accepted at", () => {
  assert.throws(() => K.launchPrice({ token: randAddr(), quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 999.99, quoteUsd: 0.1 }), /at least \$1,000/);
  assert.ok(K.launchPrice({ token: randAddr(), quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 1000, quoteUsd: 0.1 }).startMcapUsd >= 1000);
});

test("fresh-pool buy estimate: grows with size, never more than the pool", () => {
  for (const token of [randAddr(), "0x07" + "f".repeat(62)]) {
    const p = K.launchPrice({ token, quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 5000, quoteUsd: 0.1 });
    const pooled = 10n ** 27n;
    let last = 0n;
    for (const q of [1n, 10n, 100n, 10_000n, 10_000_000n]) {
      const out = K.freshPoolBuyOut(p, pooled, q * 10n ** 18n);
      assert.ok(out > last && out < pooled, `${q}: ${out}`);
      last = out;
    }
    // 1 STRK at $0.10 into a $5,000 cap with 1e9 supply buys about 0.1/5000*1e9*0.99 = 19,800 tokens.
    const one = Number(K.freshPoolBuyOut(p, pooled, 10n ** 18n)) / 1e18;
    assert.ok(one > 19_000 && one < 20_100, String(one));
  }
});

test("launch calls: deploy (preset, not_from_zero), renounce, initialize_pool (never maybe_), deposit, lock to 0xdead, opening buy", () => {
  const creator = "0x0" + "1".repeat(63);
  const token = randAddr();
  const price = K.launchPrice({ token, quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 5000, quoteUsd: 0.1 });
  const supplyRaw = 10n ** 27n;
  const calls = K.launchCalls({ creator, name: "Cat", symbol: "CAT", supplyRaw, pooledRaw: supplyRaw, salt: "0x1234", token, price, quote: C.STRK.address, nftId: 42n, devBuyRaw: 10n ** 18n });
  assert.deepEqual(calls.map((c) => c.entry_point), ["deploy_contract", "renounce_ownership", "initialize_pool", "transfer", "mint_and_deposit_and_clear_both", "transfer_from", "transfer", "swap", "clear_minimum_to_recipient", "clear"]);
  assert.equal(calls[0].contract_address, C.UDC);
  assert.equal(calls[0].calldata[0], C.OZ_ERC20_CLASS);
  assert.equal(calls[0].calldata[2], "0x1");
  assert.equal(calls[2].contract_address, C.EKUBO.core);
  assert.deepEqual(calls[5].calldata, [E.hexFelt(BigInt(creator)), C.LP_LOCK_ADDRESS, "0x2a", "0x0"]);
  assert.equal(calls[5].contract_address, C.EKUBO.positionsNft);
  assert.equal(K.launchCalls({ creator, name: "Cat", symbol: "CAT", supplyRaw, pooledRaw: supplyRaw, salt: "0x1", token, price, quote: C.STRK.address, nftId: 1n }).length, 6);
  assert.throws(() => K.launchCalls({ creator, name: "Cat", symbol: "CAT", supplyRaw, pooledRaw: supplyRaw + 1n, salt: "0x1", token, price, quote: C.STRK.address, nftId: 1n }));
  for (const c of calls) for (const x of c.calldata) assert.match(x, /^0x[0-9a-f]+$/, "hex felts only");
});

test("a taxed launch pool carries the tax-pool extension; an untaxed one has none", async () => {
  const { V2 } = await import("../lib/starknet/v2.ts");
  assert.equal(BigInt(K.launchPoolKey("0x01", "0x02").extension), 0n);
  assert.equal(BigInt(K.launchPoolKey("0x01", "0x02", "0.3", 0).extension), 0n);
  const taxed = K.launchPoolKey("0x01", "0x02", "1", 600);
  assert.equal(BigInt(taxed.extension), BigInt(V2.taxPool));
  assert.equal(taxed.fee, C.launchFeeKey("1", 600).fee);
  // the extension rides in the pool key felts (core, Positions, the locker and the router all see it)
  assert.equal(BigInt(K.poolKeyFelts(taxed)[4]), BigInt(V2.taxPool));
  assert.ok(BigInt(V2.taxPool) > 0n && BigInt(V2.taxPoolClass) > 0n);
});

test("locker v5 wiring: the token, the lock, register and the taxed pool follow the chosen locker; v4 stays the default", async () => {
  const { V2, tokenCtorV2, taxPoolFor, isV5Locker, STARKPAD_LOCKERS, V5 } = await import("../lib/starknet/v2.ts");
  const L5 = "0x06d99263cb61c10dc20f5038606e01d24c41dcb991c8d99bb7fd0d8565552f93", T5 = "0x0512b9e40f7399e369e01cecdf0ddb831d31f456cf5177148b0e37a18de63fe3";
  const o = { protectSecs: 0, maxWalletBps: 0, maxTxBps: 0, holdersBps: 5000 };
  // ctor: name(3) symbol(3) supply(2) creator quote LOCKER ...
  assert.equal(BigInt(tokenCtorV2("A", "A", 1n, "0x1", "0x2", o)[10]), BigInt(V2.locker));
  assert.equal(BigInt(tokenCtorV2("A", "A", 1n, "0x1", "0x2", { ...o, locker: L5 })[10]), BigInt(L5));
  assert.equal(BigInt(K.launchPoolKey("0x01", "0x02", "1", 400, T5).extension), BigInt(T5));
  assert.equal(BigInt(K.launchPoolKey("0x01", "0x02", "1", 0, T5).extension), 0n);
  // until v2.json has lockerV5 (written by the mainnet deploy), nothing is v5
  if (!V5) {
    assert.equal(isV5Locker(L5), false);
    assert.equal(BigInt(taxPoolFor(L5)), BigInt(V2.taxPool));
    assert.equal(BigInt(STARKPAD_LOCKERS[0]), BigInt(V2.locker));
  }
  const supplyRaw = 10n ** 27n, token = "0x0" + "1".repeat(63);
  const price = K.launchPrice({ token, quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 5000, quoteUsd: 0.1, taxBps: 400, taxPool: T5 });
  assert.equal(BigInt(price.key.extension), BigInt(T5));
  const calls = K.launchCalls({ creator: "0xc0ffee", name: "A", symbol: "A", supplyRaw, pooledRaw: supplyRaw, salt: "0x1", token, price, quote: C.STRK.address, nftId: 9n, v2: { ...o, locker: L5, taxBps: 400 }, feeWallet: "0xfee" });
  assert.equal(BigInt(calls.find((c) => c.entry_point === "transfer_from").calldata[1]), BigInt(L5));
  assert.equal(BigInt(calls.find((c) => c.entry_point === "register").contract_address), BigInt(L5));
  assert.equal(BigInt(calls.find((c) => c.entry_point === "set_creator").contract_address), BigInt(L5));
});

test("swap calls: the price limit follows the direction", () => {
  const key = K.launchPoolKey("0x01", "0x02");
  const sell0 = K.swapCalls({ key, tokenIn: "0x01", tokenOut: "0x02", amountIn: 5n, minOut: 3n, recipient: "0x9" });
  const sell1 = K.swapCalls({ key, tokenIn: "0x02", tokenOut: "0x01", amountIn: 5n, minOut: 3n, recipient: "0x9" });
  const limit = (cs) => E.fromU256(cs[1].calldata[5], cs[1].calldata[6]);
  assert.equal(limit(sell0), C.MIN_SQRT_RATIO);
  assert.equal(limit(sell1), C.MAX_SQRT_RATIO);
  assert.deepEqual(sell0[2].calldata, ["0x2", "0x3", "0x0", "0x9"]);
});

test("AVNU calls are only accepted in their exact expected shape", () => {
  const taker = "0x0" + "a".repeat(63), sell = C.STRK.address, buy = C.USDC.address, amount = 10n ** 20n;
  const good = [
    { contract_address: sell, entry_point: "approve", calldata: [A.AVNU_EXCHANGE, E.hexFelt(amount), "0x0"] },
    { contract_address: A.AVNU_EXCHANGE, entry_point: "multi_route_swap", calldata: [sell, E.hexFelt(amount), "0x0", buy, "0x5", "0x0", "0x4", "0x0", taker, "0x0", "0x0", "0x1", sell, buy] },
  ];
  assert.equal(A.verifyAvnu(good, { taker, sell, buy, amount }), true);
  const mut = (i, k, v) => good.map((c, j) => (j === i ? { ...c, calldata: c.calldata.map((x, n) => (n === k ? v : x)) } : c));
  assert.equal(A.verifyAvnu(mut(1, 8, "0x1234"), { taker, sell, buy, amount }), false, "beneficiary");
  assert.equal(A.verifyAvnu(mut(1, 9, "0x64"), { taker, sell, buy, amount }), false, "integrator fee");
  assert.equal(A.verifyAvnu(mut(0, 0, "0x1234"), { taker, sell, buy, amount }), false, "spender");
  assert.equal(A.verifyAvnu(mut(0, 1, E.hexFelt(amount * 2n)), { taker, sell, buy, amount }), false, "approve amount");
  assert.equal(A.verifyAvnu([...good, good[0]], { taker, sell, buy, amount }), false, "extra call");
  assert.equal(A.verifyAvnu(good, { taker, sell, buy: C.ETH.address, amount }), false, "buy token");
});

const CV = await import("../lib/starknet/curve.ts");

test("launch curve: closed form matches the pool math, milestones are consistent", () => {
  const c = { startMcapUsd: 5000, pooledPct: 100 };
  assert.equal(CV.mcapAfter(c, 0), 5000);
  // Selling the whole pool is out of reach: share sold < 1 for any finite buying.
  assert.ok(CV.soldAfter(c, 1e12) < 1);
  for (const m of [10_000, 100_000, 1_000_000]) {
    const q = CV.buysToReach(c, m);
    assert.ok(Math.abs(CV.mcapAfter(c, q) - m) / m < 1e-9, `round trip ${m}`);
    assert.ok(Math.abs(CV.mcapAtSold(c, CV.soldAfter(c, q)) - m) / m < 1e-9, `sold<->cap ${m}`);
  }
  // Against the exact fresh-pool fill: 1% of the opening value bought moves the cap ~2%.
  const t = "0x07" + "f".repeat(62);
  const p = K.launchPrice({ token: t, quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 5000, quoteUsd: 0.1 });
  const pooled = 10n ** 27n;
  const buyUsd = 50, buyStrk = BigInt(Math.round((buyUsd / 0.1) * 1e6)) * 10n ** 12n;
  const exactSold = Number(K.freshPoolBuyOut(p, pooled, buyStrk)) / 1e27;
  const capRatio = p.startMcapUsd / 5000; // grid rounding of the opening price
  const modelSold = CV.soldAfter({ startMcapUsd: p.startMcapUsd, pooledPct: 100 }, buyUsd);
  assert.ok(Math.abs(exactSold - modelSold) / modelSold < 0.01, `${exactSold} vs ${modelSold} (cap x${capRatio.toFixed(4)})`);
  const ms = CV.milestones(c);
  assert.ok(ms.length >= 3 && ms.every((m, i) => i === 0 || m.buysUsd > ms[i - 1].buysUsd));
});

const PR = await import("../lib/starknet/profile.ts");

test("token profile: links normalised, junk refused, digest binds the exact profile", () => {
  const p = PR.cleanProfile({ website: "example.com", x: "@starkpad", telegram: "starkpadtg", description: "hi <b>there</b>" });
  assert.equal(p.website, "https://example.com/");
  assert.equal(p.x, "https://x.com/starkpad");
  assert.equal(p.telegram, "https://t.me/starkpadtg");
  assert.ok(!p.description.includes("<"));
  assert.throws(() => PR.cleanProfile({ image: "javascript:alert(1)" }), /logo/);
  assert.throws(() => PR.cleanProfile({ website: "http://insecure.example" }), /website/);
  assert.throws(() => PR.cleanProfile({ image: "data:image/svg+xml;base64,PHN2Zz4=" }), /logo/); // no SVG (scripts)
  const t = "0x0" + "1".repeat(63);
  const a = PR.profileTypedData(t, p, 1), b = PR.profileTypedData(t, { ...p, description: "changed" }, 1);
  assert.notEqual(a.message.digest, b.message.digest);
  assert.equal(a.domain.name, "STARKPad");
});

test("launch allocations: transfers in the launch tx, never more than the outside share", () => {
  const creator = "0x0" + "1".repeat(63);
  const token = randAddr();
  const price = K.launchPrice({ token, quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 5000, quoteUsd: 0.1 });
  const supplyRaw = 10n ** 27n, pooledRaw = (supplyRaw * 9n) / 10n;
  const calls = K.launchCalls({ creator, name: "A", symbol: "A", supplyRaw, pooledRaw, salt: "0x1", token, price, quote: C.STRK.address, nftId: 1n, allocations: [{ to: "0x0" + "2".repeat(63), raw: supplyRaw / 20n }] });
  assert.deepEqual(calls.slice(0, 3).map((c) => c.entry_point), ["deploy_contract", "renounce_ownership", "transfer"]);
  assert.throws(() => K.launchCalls({ creator, name: "A", symbol: "A", supplyRaw, pooledRaw, salt: "0x1", token, price, quote: C.STRK.address, nftId: 1n, allocations: [{ to: "0x02", raw: supplyRaw / 5n }] }), /exceed/);
});
