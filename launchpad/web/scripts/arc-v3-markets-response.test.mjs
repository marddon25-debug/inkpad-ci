import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { createArcV3MarketsFixture, ARC_V3_FIXTURE as C } from "./helpers/arc-v3-market-fixture.mjs";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith("/arcV3MarketsResponse.ts") && ["./arcV3Preparation", "./arcCandidatePreparation"].includes(specifier)) return nextResolve(`${specifier}.ts`, context);
  if (context.parentURL?.endsWith("/api/arc/v3/markets/route.ts") && specifier === "@/lib/server/arcV3Markets") return nextResolve(new URL("../lib/server/arcV3Markets.ts", import.meta.url).href, context);
  return nextResolve(specifier, context);
} });
const { parseArcV3MarketsResponse: parse } = await import("../lib/arcV3MarketsResponse.ts");
const { GET } = await import("../app/api/arc/v3/markets/route.ts");
async function response(options = {}, mutateFixture) {
  const fixture = createArcV3MarketsFixture(options); mutateFixture?.(fixture);
  // Synthetic reviewed-source input is ONLY used here to exercise the full client boundary.
  fixture.source.kind = "reviewed-own-deployment";
  const value = await fixture.load(); assert.equal(value.status, "verified-read-only");
  return value;
}
test("undeployed endpoint performs no RPC and has strict no-store headers", async () => {
  const result = await GET(new Request("https://example.test/api/arc/v3/markets"));
  assert.equal(result.status, 200); assert.equal(result.headers.get("cache-control"), "no-store"); assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  const value = parse(await result.json()); assert.equal(value.status, "not-deployed"); assert.equal(value.deployment, null); assert.deepEqual(value.markets, []);
});
for (const query of ["start=-1", "start=01", "start=1e3", "start=1.2", "start=", "start=0&start=1", "source=fixture", "rpc=https://example.test", "manifest=anything", `start=${1n << 256n}`]) {
  test(`endpoint rejects request-supplied activation or malformed cursor: ${query.slice(0, 35)}`, async () => {
    const result = await GET(new Request(`https://example.test/api/arc/v3/markets?${query}`)); assert.equal(result.status, 400); assert.equal(result.headers.get("cache-control"), "no-store");
  });
}
test("route has only a GET and does not read keys, environment, fixtures or live transport", async () => {
  const code = await readFile(new URL("../app/api/arc/v3/markets/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(code, /export (?:async )?function (?:POST|PUT|PATCH|DELETE)|process\.env|fetch\(|createPublicClient|from ["'][^"']*fixture/);
  assert.match(code, /kind: "not-deployed", deployment: null/);
});
for (const tokenIsCurrency0 of [true, false]) for (const lpMode of ["lock", "burn"]) {
  test(`strict response accepts source-verified fixture ${lpMode}/${tokenIsCurrency0}`, async () => {
    const value = await response({ row: { tokenIsCurrency0, lpMode } }); assert.equal(parse(value), value);
    assert.equal(value.markets[0].position.storedOwedUsdcRaw, "3000001"); assert.equal(value.writeEnabled, false);
  });
}
test("fixture status itself can never enter the live screen", async () => { assert.throws(() => parse({ status: "fixture" })); assert.throws(() => parse(awaitlessFixture)); });
const awaitlessFixture = await createArcV3MarketsFixture().load();
test("empty own-registry page and final cursor are valid without fabricated markets", async () => { const value = await response({ count: 0 }); assert.equal(parse(value).page.nextIndex, null); });
test("large exact cursor pagination remains internally consistent", async () => {
  const fixture = createArcV3MarketsFixture({ count: 11 }); fixture.source.kind = "reviewed-own-deployment";
  const first = parse(await fixture.load()); assert.equal(first.page.nextIndex, "10"); assert.equal(first.markets.length, 10);
  const next = parse(await fixture.load({ startIndex: 10n })); assert.equal(next.page.complete, true); assert.equal(next.markets[0].registryIndex, "10");
});
test("matured and withdrawn positions have distinct current custody states", async () => {
  assert.equal(parse(await response({ row: { elapsed: 7776001n } })).markets[0].lp.status, "unlockable");
  const value = parse(await response({ row: { withdrawn: true } })); assert.equal(value.markets[0].lp.status, "withdrawn"); assert.equal(value.markets[0].lp.principalRecipient, "withdrawal-complete");
});
test("extra liquidity is not incorrectly required to equal original seed", async () => {
  const value = await response({}, f => { const r = f.rows[0]; r.position[0] += 5n; f.set(r.pool, "liquidity", r.position[0]); });
  assert.equal(parse(value).markets[0].position.additionalLiquidityRaw, "5");
});
test("withdrawn-position donations stay explicitly inaccessible", async () => {
  const value = await response({ row: { withdrawn: true } }, f => { const r = f.rows[0]; r.position[0] = 5n; r.position[3] = 1n; f.set(r.pool, "liquidity", 5n); });
  const row = parse(value).markets[0]; assert.equal(row.position.residualAfterWithdrawal, true); assert.equal(row.position.additionalLiquidityRaw, "5"); assert.equal(row.lp.feeCollection, "inaccessible-after-withdrawal");
});

const mutations = {
  "write activation": v => { v.writeEnabled = true; }, "deployment approval": v => { v.deploymentApproved = true; },
  "wrong chain": v => { v.chainId = 5042002; }, "fixture status": v => { v.status = "fixture"; }, "unknown activation key": v => { v.wallet = "ready"; },
  "foreign factory": v => { v.deployment.factory = C.router; }, "component collision": v => { v.deployment.locker = C.router; },
  "uppercase identity": v => { v.deployment.factory = v.deployment.factory.toUpperCase(); }, "wrong coverage": v => { v.coverage = "all-pools"; },
  "bad page count": v => { v.page.returned = 0; }, "incomplete final page": v => { v.page.complete = false; }, "repeated cursor": v => { v.page.nextIndex = "0"; },
  "negative quantity": v => { v.markets[0].position.liquidityRaw = "-1"; }, "rounded numeric quantity": v => { v.markets[0].position.liquidityRaw = 10; },
  "exponent quantity": v => { v.markets[0].position.liquidityRaw = "1e18"; }, "padded quantity": v => { v.markets[0].position.liquidityRaw = "01"; },
  "overflow quantity": v => { v.markets[0].position.liquidityRaw = String(1n << 128n); }, "claimable total fiction": v => { v.markets[0].position.feeSnapshotBasis = "all-claimable-fees"; },
  "wrong position owner": v => { v.markets[0].position.owner = C.router; }, "forged seed": v => { v.markets[0].position.originalSeedLiquidityRaw = "1"; },
  "forged donations": v => { v.markets[0].position.additionalLiquidityRaw = "999"; }, "insufficient active liquidity": v => { v.markets[0].poolState.activeLiquidityRaw = "0"; },
  "invalid protocol fee nibble": v => { v.markets[0].poolState.protocolFeePacked = 2; }, "wrong pool fee tier": v => { v.markets[0].poolState.feeTier = 3000; },
  "wrong ordering": v => { v.markets[0].poolState.token0 = C.quote; }, "shifted seed range": v => { v.markets[0].launch.tickLower += 200; },
  "zero price": v => { v.markets[0].poolState.sqrtPriceX96Raw = "0"; }, "inconsistent tick": v => { v.markets[0].poolState.tick += 2; },
  "future creation": v => { v.markets[0].launch.createdAt = String(C.now + 1n); }, "locker self beneficiary": v => { v.markets[0].lp.beneficiary = C.locker; },
  "shortened lock": v => { v.markets[0].lp.unlockTime = "1"; }, "false unlockable": v => { v.markets[0].lp.status = "unlockable"; },
  "unknown custody status": v => { v.markets[0].lp.status = "unlocked"; }, "permanent lock fiction": v => { v.markets[0].lp.ownerCanExtend = false; },
  "inaccurate tax decay": v => { v.markets[0].taxes.currentTaxBps -= 1; }, "external sell enforcement fiction": v => { v.markets[0].taxes.sellPolicy = "all-routes"; },
  "unsplit tax": v => { v.markets[0].taxes.buyPlatformBps = 0; }, "wrong router tax": v => { v.markets[0].taxes.routerSellTaxBps = 0; },
  "unapproved high router fee": v => { v.feePolicy.tradeFeeBps = 101; }, "HTML token name": v => { v.markets[0].name = "<b>Token</b>"; },
  "control symbol": v => { v.markets[0].symbol = "T\u202eKN"; }, "duplicate market": v => { v.markets.push(v.markets[0]); v.page.returned = 2; v.page.totalTokens = "2"; },
};
for (const [name, change] of Object.entries(mutations)) test(`response rejects ${name}`, async () => { const value = await response(); change(value); assert.throws(() => parse(value)); });
test("withdrawal flags cannot make a future unlock acceptable", async () => {
  const value = await response({ row: { withdrawn: true } }); value.markets[0].lp.unlockTime = String(C.now + 1n); assert.throws(() => parse(value));
});
test("original lock is uint32-bounded but owner extensions can exceed it", async () => {
  const value = await response({}, f => { const r = f.rows[0]; r.lock[2] += 5000000000n; r.lockerPosition[4] = r.lock[2]; }); assert.equal(parse(value), value);
  value.markets[0].launch.originalUnlockTime = value.markets[0].lp.unlockTime; assert.throws(() => parse(value));
});
test("getters and prototype payloads are rejected without invoking them", async () => {
  let touched = false; const value = await response(); Object.defineProperty(value, "writeEnabled", { enumerable: true, get() { touched = true; return false; } });
  assert.throws(() => parse(value)); assert.equal(touched, false);
  assert.throws(() => parse(Object.create({ status: "not-deployed" })));
});
