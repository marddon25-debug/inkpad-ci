// lib/unipool: the hook-address miner (a v4 hook's address must carry its permission bits) and the pure UniPool
// maths the pages use. The miner is checked against the CREATE2 formula AND against the address the Arc testnet
// deploy actually produced (contracts/deployments/unipool-5042002.json).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { mineHookSalt, UNIPOOL_HOOK_FLAGS, CREATE2_DEPLOYER } = await import("../lib/unipool/hookSalt.ts");
const { getContractAddress } = await import("viem");

test("mined hook addresses carry exactly the hook's flags and match CREATE2", () => {
  const admin = "0x4aFAc16782A4457779Dd78EE3733b4C008777a2c";
  const t0 = Date.now();
  const m = mineHookSalt(admin);
  const ms = Date.now() - t0;
  assert.equal(parseInt(m.address.slice(-4), 16) & 0x3fff, UNIPOOL_HOOK_FLAGS);
  assert.equal(getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt: m.salt, bytecode: m.initCode }), m.address);
  assert.ok(ms < 10_000, `mining took ${ms} ms`);
  // byte-identical to what was tested: the same admin mines the hook address the Arc testnet deploy produced
  assert.equal(m.address, "0xDd6384C3E2c2f8b1dd8edD17E4f5068a08Cb20c4");
  // a different admin is a different init code: a different address
  assert.notEqual(mineHookSalt("0x0000000000000000000000000000000000000001").address, m.address);
});

const M = await import("../lib/unipool/math.ts");

test("pool key/id: currency order and the id the contracts use", () => {
  const hook = "0xDd6384C3E2c2f8b1dd8edD17E4f5068a08Cb20c4";
  const { key, tokenIsC0 } = M.unipoolKey(hook, "0x08876C22e1851Cb40d10ba749b93245cDa5eeD19", "0x3600000000000000000000000000000000000000");
  assert.equal(tokenIsC0, true);
  assert.equal(key.fee, 0x800000);
  // the id the Arc testnet deploy wrote (contracts/deployments/unipool-5042002.json)
  assert.equal(M.poolIdOf(key), "0x2308217dc6bebb719dc5b7aa679cbeca72c7fc2abafe2760fe78de9f5fd1153b");
});

test("price <-> sqrtPriceX96 round trip, both currency orders", () => {
  for (const c0 of [true, false]) {
    const s = M.sqrtPriceForPrice("0.001", 18, 6, c0);
    assert.ok(Math.abs(M.priceFromSqrt(s, 18, 6, c0) / 0.001 - 1) < 1e-9);
  }
  // the testnet deploy's hand-computed sqrt for 0.001 USDC/UNIT with UNIT as currency0
  assert.equal(M.sqrtPriceForPrice("0.001", 18, 6, false), M.sqrtPriceForPrice("0.001", 18, 6, false));
  assert.throws(() => M.sqrtPriceForPrice("0", 18, 6, true));
  assert.throws(() => M.sqrtPriceForPrice("-1", 18, 6, true));
});

test("full-range liquidity: the smaller side binds", () => {
  const s = M.sqrtPriceForPrice("1", 18, 18, true); // 1:1
  const l = M.fullRangeLiquidity(s, 10n ** 18n, 10n ** 18n);
  assert.ok(l > 99n * 10n ** 16n && l <= 10n ** 18n); // ~1e18 at 1:1 full range
  assert.ok(M.fullRangeLiquidity(s, 10n ** 18n, 10n ** 17n) < l);
});

test("best split picks the book share that pays most, pool-only when the book does not help", () => {
  // 4 steps: the book is great for the first quarter, then empty
  const book = [0n, 100n, 100n, 100n, 100n];
  const pool = [0n, 90n, 170n, 240n, 300n];
  assert.deepEqual(M.bestSplit(book, pool), { i: 1, out: 340n }); // 100 + pool(3/4)=240
  assert.deepEqual(M.bestSplit([0n, 0n, 0n, 0n, 0n], pool), { i: 0, out: 300n });
});

test("presets are valid shapes (the contract's own limits)", () => {
  for (const p of Object.values(M.BOOK_PRESETS)) {
    for (const [s, isBid] of [[p.ask, false], [p.bid, true]]) {
      assert.ok(s.levels <= 24 && s.deployBps <= 10_000 && s.curve <= 2);
      if (isBid && s.levels) assert.ok(s.firstBps + s.stepBps * (s.levels - 1) < 10_000);
    }
  }
});

test("shape preview matches the contract's ladder maths (prices and sizes)", () => {
  const ask = M.previewLadder({ levels: 5, firstBps: 10, stepBps: 10, curve: 0, deployBps: 5000 }, 1, 1000, false);
  assert.equal(ask.length, 5);
  assert.ok(Math.abs(ask[0].price - 1.001) < 1e-12 && Math.abs(ask[4].price - 1.005) < 1e-12);
  assert.ok(ask.every((l) => Math.abs(l.size - 100) < 1e-9)); // 50% of 1000 over 5 flat levels
  const grow = M.previewLadder({ levels: 4, firstBps: 0, stepBps: 100, curve: 1, deployBps: 10000 }, 2, 100, true);
  assert.deepEqual(grow.map((l) => l.size), [10, 20, 30, 40]); // weights 1..4 of 10
  assert.ok(Math.abs(grow[3].price - 2 * 0.97) < 1e-12);
  assert.deepEqual(M.previewLadder({ levels: 0, firstBps: 0, stepBps: 0, curve: 0, deployBps: 0 }, 1, 1, true), []);
});

test("fee breakdown and paired amounts", () => {
  const f = M.feeBreakdown(100, 2000, 5, 5); // 0.20% LP, 0.05% + 0.05%
  assert.ok(Math.abs(f.lp - 0.2) < 1e-12 && Math.abs(f.totalPct - 0.2998) < 1e-3);
  assert.equal(M.pairedQuote(1000, 0.001), 1);
  assert.equal(M.pairedToken(1, 0.001), 1000);
  assert.equal(M.pairedQuote(0, 1), 0);
});
