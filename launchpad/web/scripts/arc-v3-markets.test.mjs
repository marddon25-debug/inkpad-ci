import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { createArcV3MarketsFixture as fixture, ARC_V3_FIXTURE as C, arcV3FixtureHash as H } from "./helpers/arc-v3-market-fixture.mjs";
const { loadArcV3Markets, ARC_V3_MARKET_READ_ABI } = await import("../lib/server/arcV3Markets.ts");
const { arcCandidateSqrtPriceAtTick: sqrtAtTick } = await import("../lib/arcCandidatePreparation.ts");

async function unavailable(f, code, extra) {
  const result = await f.load(extra);
  assert.equal(result.status, "unavailable", JSON.stringify(result)); assert.deepEqual(result.markets, []);
  assert.equal(result.writeEnabled, false); assert.equal(result.deploymentApproved, false);
  if (code) assert.equal(result.error.code, code, JSON.stringify(result)); return result;
}
async function success(f, extra) {
  const result = await f.load(extra); assert.equal(result.status, "fixture", JSON.stringify(result)); return result;
}

test("not-deployed source returns honest empty data without touching a client", async () => {
  let accessed = false;
  const source = { kind: "not-deployed", deployment: null, get client() { accessed = true; throw new Error("must not access"); } };
  const result = await loadArcV3Markets({ source });
  assert.equal(result.status, "not-deployed"); assert.equal(result.deployment, null); assert.deepEqual(result.markets, []);
  assert.equal(result.writeEnabled, false); assert.equal(accessed, false);
});

test("baseline fixture has exact source range, pinned own position and current volume-tax data", async () => {
  const f = fixture(); const result = await success(f); const m = result.markets[0];
  assert.equal(result.markets.length, 1); assert.equal(result.deploymentApproved, false);
  assert.equal(result.coverage, "own-launcher-registry-snapshot-only"); assert.equal(result.pinnedBlock.number, "102");
  assert.deepEqual([m.launch.tickLower, m.launch.tickUpper], [-403600, -372000]);
  assert.equal(m.position.liquidityRaw, "2170452602106403606"); assert.equal(m.position.originalSeedLiquidityRaw, m.position.liquidityRaw);
  assert.equal(m.position.additionalLiquidityRaw, "0"); assert.equal(m.position.residualAfterWithdrawal, false);
  assert.equal(m.position.storedOwedTokenRaw, "123456789012345678901"); assert.equal(m.position.storedOwedUsdcRaw, "3000001");
  assert.equal(m.position.feeSnapshotBasis, "stored-position-owed-only-excludes-unpoked-growth");
  assert.equal(m.lp.status, "locked"); assert.equal(m.taxes.currentTaxBps, 1600); assert.equal(m.taxes.buyTreasuryBps, 200);
  assert.equal(m.taxes.buyPlatformBps, 1500); assert.equal(m.taxes.totalTokenBuyFeeBps, 1700);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  for (const [kind, call] of f.calls) { assert.ok(call.signal instanceof AbortSignal); if (["read", "code"].includes(kind)) assert.equal(call.blockNumber, 102n); }
  const chains = f.calls.filter(([kind]) => kind === "chain"); assert.equal(chains.length, 2);
  for (const [, call] of chains) assert.deepEqual({ method: call.method, params: call.params }, { method: "eth_chainId", params: [] });
});

test("only a trusted-source label can produce verified-read-only, never approval", async () => {
  const f = fixture(); f.source.kind = "reviewed-own-deployment"; const result = await f.load();
  assert.equal(result.status, "verified-read-only"); assert.equal(result.deploymentApproved, false); assert.equal(result.writeEnabled, false);
});

test("both currency orders retain source ranges and owed-asset mapping", async () => {
  const f = fixture({ row: { tokenIsCurrency0: false, lpMode: "burn" } }); const result = await success(f); const m = result.markets[0];
  assert.deepEqual([m.launch.tickLower, m.launch.tickUpper], [372000, 403600]);
  assert.equal(m.position.liquidityRaw, "2170452602107186266"); assert.equal(m.position.owner, C.dead);
  assert.equal(m.poolState.token0, C.quote); assert.equal(m.poolState.token1, f.rows[0].token);
  assert.equal(m.position.storedOwedTokenRaw, "123456789012345678901"); assert.equal(m.position.storedOwedUsdcRaw, "3000001");
  assert.equal(m.lp.status, "burned"); assert.equal(m.lp.feeCollection, "inaccessible-burned-position");
});

test("matured lock is unlockable and current beneficiary can differ from original creator", async () => {
  const beneficiary = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const f = fixture({ row: { elapsed: 7776001n, beneficiary } }); const m = (await success(f)).markets[0];
  assert.equal(m.lp.status, "unlockable"); assert.equal(m.lp.beneficiary, beneficiary);
  assert.notEqual(m.creator, beneficiary); assert.equal(m.lp.principalRecipient, "current-beneficiary-only");
  assert.equal(m.lp.ownerCanExtend, true);
});

test("owner extension changes current lock date but not original recorded duration", async () => {
  const f = fixture({ row: { elapsed: 7776001n, unlockTime: C.now + 1000000000000n } }); const m = (await success(f)).markets[0];
  assert.equal(m.lp.status, "locked"); assert.equal(m.lp.unlockTime, (C.now + 1000000000000n).toString());
  assert.ok(BigInt(m.launch.originalUnlockTime) < C.now); assert.equal(m.lp.ownerCanExtend, true);
});

test("matured withdrawn position is not advertised as collectable or withdrawable", async () => {
  const f = fixture({ row: { withdrawn: true } }); const m = (await success(f)).markets[0];
  assert.equal(m.lp.status, "withdrawn"); assert.equal(m.lp.feeCollection, "position-withdrawn");
  assert.equal(m.lp.principalRecipient, "withdrawal-complete"); assert.equal(m.lp.ownerCanExtend, false);
  assert.equal(m.position.liquidityRaw, "0"); assert.equal(m.position.residualAfterWithdrawal, false);
});

test("impossible early withdrawal and impossible original uint64-long lock fail", async () => {
  await unavailable(fixture({ row: { withdrawn: true, elapsed: 3600n } }), "LP_MISMATCH");
  const f = fixture(); const r = f.rows[0]; const impossible = r.launch.createdAt + (1n << 32n);
  r.launch.unlockTime = impossible; r.lock[2] = impossible; r.lockerPosition[4] = impossible;
  await unavailable(f, "INVALID_LAUNCH");
});

test("permissionless liquidity donations to locked and burned positions are represented", async () => {
  for (const lpMode of ["lock", "burn"]) {
    const f = fixture({ row: { lpMode } }); const r = f.rows[0]; r.position[0] += 123n;
    f.set(r.pool, "liquidity", r.position[0]); const m = (await success(f)).markets[0];
    assert.equal(m.position.originalSeedLiquidityRaw, r.ownLiquidity.toString());
    assert.equal(m.position.additionalLiquidityRaw, "123"); assert.equal(m.position.residualAfterWithdrawal, false);
  }
});

test("post-withdrawal donations remain explicitly inaccessible, including owed-only residue", async () => {
  for (const [liquidity, owed0] of [[123n, 0n], [0n, 7n]]) {
    const f = fixture({ row: { withdrawn: true } }); const r = f.rows[0];
    r.position[0] = liquidity; r.position[3] = owed0; f.set(r.pool, "liquidity", liquidity);
    const m = (await success(f)).markets[0]; assert.equal(m.lp.status, "withdrawn");
    assert.equal(m.lp.feeCollection, "inaccessible-after-withdrawal"); assert.equal(m.lp.principalRecipient, "withdrawal-complete");
    assert.equal(m.position.additionalLiquidityRaw, liquidity.toString()); assert.equal(m.position.residualAfterWithdrawal, true);
  }
});

test("live own position below original seed and inconsistent active liquidity fail", async () => {
  for (const lpMode of ["lock", "burn"]) {
    const f = fixture({ row: { lpMode } }); f.rows[0].position[0]--; await unavailable(f, "LP_MISMATCH");
  }
  const f = fixture(); f.set(f.rows[0].pool, "liquidity", 0n); await unavailable(f, "ACTIVE_LIQUIDITY_MISMATCH");
  const donated = fixture(); donated.rows[0].position[0]++; await unavailable(donated, "ACTIVE_LIQUIDITY_MISMATCH");
});

test("inactive one-sided boundary may have zero pool active liquidity while position exists", async () => {
  for (const boundary of ["upper", "lower-crossed"]) {
    const f = fixture(); const r = f.rows[0];
    const tick = boundary === "upper" ? r.launch.tickUpper : r.launch.tickLower;
    r.slot[0] = sqrtAtTick(tick); r.slot[1] = boundary === "upper" ? tick : tick - 1;
    f.set(r.pool, "liquidity", 0n); const m = (await success(f)).markets[0];
    assert.equal(m.poolState.activeLiquidityRaw, "0"); assert.equal(m.position.liquidityRaw, r.ownLiquidity.toString());
  }
});

test("greater active liquidity from other positions is not attributed to this LP", async () => {
  const f = fixture(); const r = f.rows[0]; f.set(r.pool, "liquidity", r.ownLiquidity + 999n);
  const m = (await success(f)).markets[0]; assert.equal(m.position.additionalLiquidityRaw, "0");
  assert.equal(m.poolState.activeLiquidityRaw, (r.ownLiquidity + 999n).toString());
});

test("tax calculation follows maximum of stepped time and exact buy-volume floor", async () => {
  const volume = C.supply / 50n;
  for (const [elapsed, bought, expected] of [[0n, volume, 3000], [99n, volume, 3000], [100n, volume, 2500], [599n, volume, 500], [600n, volume, 200], [1000n, 0n, 3000], [1000n, volume / 2n, 1600], [1000n, volume - 1n, 200]]) {
    const f = fixture({ row: { elapsed, bought } }); const m = (await success(f)).markets[0];
    assert.equal(m.taxes.currentTaxBps, expected); assert.equal(m.taxes.buyTreasuryBps, 200);
    assert.equal(m.taxes.buyPlatformBps, expected - 200 + 100); assert.equal(m.taxes.routerSellTaxBps, expected);
  }
});

test("zero or disabled launch premium retains creator base and separate platform fee", async () => {
  for (const [baseTaxBps, launchTaxBps] of [[0, 0], [200, 0], [200, 200]]) {
    const f = fixture({ row: { baseTaxBps, launchTaxBps } }); const taxes = (await success(f)).markets[0].taxes;
    assert.equal(taxes.currentTaxBps, baseTaxBps); assert.equal(taxes.launchTaxVolumeRaw, "0");
    assert.equal(taxes.totalTokenBuyFeeBps, baseTaxBps + 100);
  }
});

test("tax getters, premium splits and immutable tax evidence must all reconcile", async () => {
  for (const [field, value] of [["baseTaxBps", 100], ["launchTaxBps", 2500], ["launchTaxDuration", 599n], ["currentTaxBps", 1599], ["totalFeeBps", 1699], ["launchTaxVolume", 1n], ["launchTime", C.now - 100n], ["taxSplitBps", [201, 1499]]]) {
    const f = fixture(); f.set(f.rows[0].token, field, value); await unavailable(f, "TAX_MISMATCH");
  }
});

test("runtime pins cover core components and each exact immutable token/pool runtime", async () => {
  const base = fixture(); const addresses = [C.launcher, C.router, C.locker, C.factory, C.quote, base.rows[0].token, base.rows[0].pool];
  for (const address of addresses) for (const code of ["0x", "0xabc", "0x600055"]) {
    const f = fixture(); f.codes.set(address, code); await unavailable(f, "RUNTIME_MISMATCH");
  }
});

test("wrong raw chain and chain changes after reading fail closed", async () => {
  for (const chain of ["0x1", "0x4cef52", 5042, 5042n, "5042", null]) { const f = fixture(); f.state.chain = chain; await unavailable(f, "WRONG_CHAIN"); }
  const f = fixture(); let calls = 0; f.client.request = async () => ++calls === 1 ? "0x13b2" : "0x1"; await unavailable(f, "WRONG_CHAIN");
});

test("stale/future/predeployment heads and wrong deployment anchors fail", async () => {
  for (const state of [{ headTimestamp: C.now - 181n }, { headTimestamp: C.now + 31n }, { headNumber: 99n }]) await unavailable(fixture({ state }), "STALE_HEAD");
  const f = fixture(); f.manifest.launcher.deploymentBlockHash = H(999); await unavailable(f, "DEPLOYMENT_REORG");
});

test("pinned head or deployment reorg during reconciliation discards complete rows", async () => {
  for (const target of [100n, 102n]) {
    const f = fixture(); const original = f.client.getBlock; let reads = 0;
    f.client.getBlock = async params => { const block = await original(params); if ((params.blockNumber ?? 102n) === target && ++reads > 1) return { ...block, hash: H(999) }; return block; };
    await unavailable(f, "REORG");
  }
});

test("authority, wiring, fee versions and all policy getters are pinned", async () => {
  for (const [address, field, value] of [[C.launcher, "owner", C.platform], [C.launcher, "pendingOwner", C.platform], [C.locker, "owner", C.platform], [C.locker, "pendingOwner", C.platform], [C.launcher, "router", C.locker], [C.router, "launchpad", C.platform], [C.launcher, "creationFeeUsdc", 1n], [C.router, "SELL_TAX_POLICY_VERSION", 1n], [C.locker, "PRINCIPAL_ROUTING_VERSION", 1n], [C.quote, "decimals", 18], [C.launcher, "tokenFeeBps", 101], [C.locker, "creatorFeeBps", 4999]]) {
    const f = fixture(); f.set(address, field, value); await unavailable(f, "GETTER_MISMATCH");
  }
});

test("own registry, router and canonical pool ownership cannot disagree", async () => {
  for (const field of ["poolOf", "quoteOf", "allTokens"]) {
    const f = fixture(); const r = f.rows[0]; f.set(C.launcher, field, C.platform, field === "allTokens" ? [0n] : [r.token]); await unavailable(f, field === "allTokens" ? "REGISTRY_MISMATCH" : "GETTER_MISMATCH");
  }
  const f = fixture(); f.set(C.router, "poolFor", C.platform, [f.rows[0].token]); await unavailable(f, "GETTER_MISMATCH");
  const pool = fixture(); pool.set(pool.rows[0].pool, "token0", C.platform); await unavailable(pool, "GETTER_MISMATCH");
});

test("unreviewed registry rows or duplicate manifest evidence return no partial page", async () => {
  const f = fixture({ count: 2 }); f.manifest.launches.pop(); await unavailable(f, "UNREVIEWED_LAUNCH");
  assert.ok(f.calls.some(([kind, call]) => kind === "read" && call.address === f.rows[0].pool));
  for (const field of ["registryIndex", "token", "pool"]) {
    const duplicate = fixture({ count: 2 }); duplicate.manifest.launches[1][field] = duplicate.manifest.launches[0][field];
    await unavailable(duplicate, "INVALID_MANIFEST"); assert.equal(duplicate.calls.length, 0);
  }
});

test("foreign/unapproved/invalid source policy is rejected before RPC", async () => {
  for (const mutate of [f => { f.manifest.ownership = "third-party"; }, f => { f.manifest.chainId = 1; }, f => { f.manifest.policy.tradeFeeBps = 101; }, f => { f.manifest.policy.tokenFeeBps = 201; }, f => { f.manifest.policy.principalRoutingVersion = 1; }]) {
    const f = fixture(); mutate(f); await unavailable(f); assert.equal(f.calls.length, 0);
  }
});

test("unsafe amounts, malformed metadata and inconsistent source range fail", async () => {
  for (const value of [Number.MAX_SAFE_INTEGER + 1, -1n, "123", "0x01", 1.5]) {
    const f = fixture(); f.set(C.launcher, "tokenCount", value); await unavailable(f, "INVALID_AMOUNT");
  }
  for (const value of ["", "<script>", "x\u202ey", "x\u0000y", "a".repeat(129)]) {
    const f = fixture(); f.set(f.rows[0].token, "name", value); await unavailable(f, "INVALID_METADATA");
  }
  const f = fixture(); f.rows[0].launch.tickLower -= 200; await unavailable(f, "RANGE_MISMATCH");
});

test("pool sqrt/tick boundary semantics and protocol fee packed fields are validated", async () => {
  for (const mutation of [r => { r.slot[0] = 1n; }, r => { r.slot[1]++; }, r => { r.slot[6] = false; }, r => { r.slot[5] = 0x11; }]) {
    const f = fixture(); mutation(f.rows[0]); await unavailable(f, "INVALID_POOL");
  }
  const f = fixture(); f.rows[0].slot[5] = 0x4a; assert.equal((await success(f)).markets[0].poolState.protocolFeePacked, 0x4a);
});

test("locker records must reconcile mode, beneficiary, bounds and unlockability", async () => {
  for (const mutate of [r => { r.lock[5] = true; }, r => { r.lock[3] = false; }, r => { r.lockerPosition[3] = C.platform; }, r => { r.lockerPosition[1]--; }, r => { r.lock[2]--; }]) {
    const f = fixture(); mutate(f.rows[0]); await unavailable(f, "LP_MISMATCH");
  }
  const burn = fixture({ row: { lpMode: "burn" } }); burn.rows[0].lock[3] = true; await unavailable(burn, "LP_MISMATCH");
});

test("pagination limits rows and reports only pinned per-page registry coverage", async () => {
  const f = fixture({ count: 3 }); const first = await success(f, { startIndex: 0n, limit: 2 });
  assert.equal(first.markets.length, 2); assert.equal(first.page.nextIndex, "2"); assert.equal(first.page.complete, false); assert.equal(first.page.totalTokens, "3");
  const second = await success(f, { startIndex: 2n, limit: 2 }); assert.equal(second.markets.length, 1); assert.equal(second.page.nextIndex, null); assert.equal(second.page.complete, true);
  const empty = await success(f, { startIndex: 3n }); assert.deepEqual(empty.markets, []);
  assert.equal(empty.page.consistency, "pinned-snapshot-per-page-not-cross-page-finality");
  await unavailable(f, "INVALID_PAGE", { startIndex: 4n });
});

test("zero-token registry is valid; request bounds refuse excessive work", async () => {
  const result = await success(fixture({ count: 0 })); assert.deepEqual(result.markets, []); assert.equal(result.page.totalTokens, "0");
  for (const limit of [0, -1, 11, 1.5]) { const f = fixture(); await unavailable(f, "INVALID_REQUEST", { limit }); assert.equal(f.calls.length, 0); }
  for (const timeoutMs of [0, -1, 20001, 1.5]) await unavailable(fixture(), "INVALID_REQUEST", { timeoutMs });
});

test("RPC error after an earlier row produces a sanitized empty result", async () => {
  const f = fixture({ count: 2 }); const original = f.client.readContract;
  f.client.readContract = async params => { if (params.address === f.rows[1].token && params.functionName === "name") throw new Error("secret-url?apikey=DO-NOT-EXPOSE private-body"); return original(params); };
  const result = await unavailable(f, "READ_FAILED"); assert.equal(JSON.stringify(result).includes("DO-NOT-EXPOSE"), false);
});

test("deadline aborts even a provider that never resolves and returns no cached rows", async () => {
  const f = fixture(); let signal;
  f.client.readContract = async params => { signal = params.signal; return new Promise(() => {}); };
  await unavailable(f, "TIMEOUT", { timeoutMs: 10 }); assert.equal(signal.aborted, true);
});

test("read ABI has no mutable methods and module creates no client or signer", async () => {
  assert.ok(ARC_V3_MARKET_READ_ABI.every(item => item.type === "function" && item.stateMutability === "view"));
  const source = await readFile(new URL("../lib/server/arcV3Markets.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /createPublicClient|createWalletClient|writeContract|sendTransaction|privateKey|process\.env|fetch\(/);
});
