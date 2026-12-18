// Audit round 5 (2026-11-07) fixes, pinned: Burn "Max" fills the exact balance; bundle Fund "custom" amounts follow the
// wallet ROW and read "1,000" as 1000.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { exactRaw, toRaw } = await import("../lib/client/tokens.ts");
const { fundAmounts } = await import("../lib/bundleDesk.ts");

test("Max fills the exact balance: it parses back to the same raw amount, never more (r5-ops-3)", () => {
  for (const [bal, d] of [[1999990000000000000n, 18], [123456789999999000000n, 18], [12345678901234567890123n, 18], [1n, 18], [10n ** 18n, 18], [1234567n, 6], [0n, 6]]) {
    const t = exactRaw(bal, d);
    assert.equal(toRaw(t, d), bal, `${bal} -> ${t}`);
    assert.ok(!t.includes(","));
  }
  assert.equal(exactRaw(1999990000000000000n, 18), "1.99999");
});

test("custom fund amounts follow the wallet row; an address line in between shifts nothing (r5-ops-4)", () => {
  const w = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333"].map((address) => ({ address }));
  assert.deepEqual(fundAmounts("custom", w, { custom: "5\n0x2222222222222222222222222222222222222222,3\n7" }), [5_000_000n, 3_000_000n, 7_000_000n]);
  assert.deepEqual(fundAmounts("custom", w, { custom: "0x1111111111111111111111111111111111111111,1,000\n2\n3" }), [1_000_000_000n, 2_000_000n, 3_000_000n]);
  assert.deepEqual(fundAmounts("custom", w, { custom: "1,500.5\n\n2" }), [1_500_500_000n, 0n, 2_000_000n]); // a blank row = not funded
  assert.deepEqual(fundAmounts("custom", w, { custom: "4\n" }), [4_000_000n, 0n, 0n]);
});

test("trade rows are NET of the pool fee: what the PoolManager paid out, minus fees to platform/vault/hook (R5T-3)", async () => {
  const { arcPaidOut } = await import("../lib/arcV4Math.ts");
  const { readFileSync } = await import("node:fs");
  // two real UNIPAD txs on Arc mainnet (receipt Transfer logs of the token and USDC)
  const rx = JSON.parse(readFileSync(new URL("./fixtures/arc-unipad-receipts.json", import.meta.url), "utf8"));
  const f = { pm: "0x8366a39cc670b4001a1121b8f6a443a643e40951", token: "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C", quote: "0x3600000000000000000000000000000000000000",
    feeTo: ["0xa6274c9b22C127143B201294EDdc51C344444444", "0x07E2995Ab628895f51873Dc4E1856bDC75029efe", "0x31091B325fC8675A03bB8B4e3302f93005792044"] };
  // the launch buy: the Swap event said 47,129,673.70 tokens; the trader received 44,773,190.0156
  const buy = arcPaidOut(rx["0x957e359b966a5d273dc27d8242d4d208b8a3bbff9d60d08f8d1e93252a8273e8"], f);
  assert.equal(buy.token, 44773190015602606981820074n);
  // a sell: gross 42.10556 USDC; the pool paid 0.421055 platform + 1.684222 vault, 40.000283 to the swap
  const sell = arcPaidOut(rx["0x0caec4613b48db95ff8bb3ab0c9d92b39aada179ada921e7a2cf3d34c67c6083"], f);
  assert.equal(sell.quote, 40000283n);
  assert.equal(sell.token, 0n);
});

test("Arc trade paths never ask for an unlimited approval (R5T-2)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const f of ["lib/client/fastTrade.ts", "lib/client/arcRoutes.ts", "lib/client/arcBuyExactOut.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(!/maxUint256/.test(src), `${f} still references maxUint256`);
  }
});

test("out-of-range launcher pools quote from the range edge with the position's liquidity (R5T-1)", async () => {
  const { quoteArcV4 } = await import("../lib/arcV4Quote.ts");
  // UNIPAD on Arc mainnet, 2026-11-07: price past the range (active liquidity 0); the launch position holds this L
  const st = { sqrtPriceX96: 1461446703485210103287273052203988822378723970341n, lower: -887220, upper: 414540, tokenIsCurrency0: false, lpFeePips: 0 };
  assert.equal(quoteArcV4({ ...st, liquidity: 0n }, "buy", 5_000_000n, 0, 500).out, 0n); // the old quote: "would move the price too far"
  const q = quoteArcV4({ ...st, liquidity: 787871545561272609n }, "buy", 5_000_000n, 0, 500);
  // the chain's own V4Quoter for the same $5 buy: 4,745,501.83 UNIPAD
  assert.ok(Math.abs(Number(q.out) / 1e18 - 4745501.83) < 0.01, String(q.out));
});
