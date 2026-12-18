import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./server/arcV4Events" && context.parentURL?.endsWith("/arcCandidateMarketsResponse.ts")) {
    return nextResolve("./server/arcV4Events.ts", context);
  }
  return nextResolve(specifier, context);
} });
const { parseArcCandidateMarketsResponse: parse, ArcCandidateResponseError } = await import("../lib/arcCandidateMarketsResponse.ts");
const { ARC_V4_POOL_MANAGER: PM, ARC_V4_USDC: QUOTE, computeArcV4PoolId, createArcV4EventDecoder, arcV4SpotPrice, formatArcV4Units } = await import("../lib/server/arcV4Events.ts");
const H = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const TOKEN = "0x1111111111111111111111111111111111111111";
const FACTORY = "0x5555555555555555555555555555555555555555";
const MARKET = "0x6666666666666666666666666666666666666666";
const HOOK = "0x7777777777777777777777777777777777772044";
const VAULT = "0x8888888888888888888888888888888888888888";
const CREATOR = "0x9999999999999999999999999999999999999999";
const PLATFORM = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROUTER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BASIS = "gross-pool-delta-before-afterSwap-hook";
const common = { chainId: 5042, writeEnabled: false, deploymentApproved: false, amountBasis: BASIS };
const empty = () => ({ ...common, status: "not-deployed", deployment: null, reason: "No reviewed own factory is deployed.", markets: [] });
const failed = () => ({ ...common, status: "unavailable", markets: [], error: { code: "REORG", message: "Block continuity changed." } });
const clone = (value) => JSON.parse(JSON.stringify(value));

function claims(asset, decimals, creatorRaw, platformRaw) {
  const total = creatorRaw + platformRaw; const backing = total + 9n;
  return { asset, decimals,
    creator: { account: CREATOR, raw: creatorRaw.toString(), amount: formatArcV4Units(creatorRaw, decimals) },
    platform: { account: PLATFORM, raw: platformRaw.toString(), amount: formatArcV4Units(platformRaw, decimals) },
    totalLiabilityRaw: total.toString(), totalLiabilityAmount: formatArcV4Units(total, decimals),
    backingRaw: backing.toString(), backingAmount: formatArcV4Units(backing, decimals), sameRecipient: false };
}

// Synthetic DTO built through the existing canonical event decoder. Only this TEST
// promotes its fixture status to exercise the verified-read-only browser boundary.
function syntheticFixture() {
  const key = { currency0: TOKEN, currency1: QUOTE, fee: 10000, tickSpacing: 200, hooks: HOOK };
  const poolId = computeArcV4PoolId(key);
  const registry = { ...key, chainId: 5042, poolManager: PM, poolId, token: TOKEN, tokenDecimals: 18, quote: QUOTE, quoteDecimals: 6 };
  const event = parseAbiItem("event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)");
  const raw = { address: PM,
    topics: encodeEventTopics({ abi: [event], eventName: "Swap", args: { id: poolId, sender: ROUTER } }),
    data: encodeAbiParameters(["int128", "int128", "uint160", "uint128", "int24", "uint24"].map((type) => ({ type })),
      [2000000000000000001n, -3000001n, 1n << 96n, 77n, 0, 10000]),
    blockNumber: 101n, blockHash: H(101), transactionHash: H(1001), transactionIndex: 0n, logIndex: 2n, removed: false };
  return { ...common, status: "fixture", factory: FACTORY,
    pinnedBlock: { number: "102", hash: H(102), timestamp: "1800000000" },
    window: { fromBlock: "100", toBlock: "102", nextFromBlock: null, completeThroughPinnedHead: true,
      coverage: "creation-and-swap-window-only-not-full-history", finality: "canonical-rpc-observation-not-finality-proof" },
    duplicateCreationCount: 0, markets: [{ token: TOKEN, name: "Response Fixture", symbol: "RFX", creator: CREATOR, market: MARKET,
      hook: HOOK, vault: VAULT, poolId, buyTaxBps: 300, sellTaxBps: 700, createdBlock: "100", creationTransaction: H(1000), registry,
      claims: { token: claims(TOKEN, 18, 123456789012345678901n, 123n), quote: claims(QUOTE, 6, 3000001n, 500001n) },
      pool: { sqrtPriceX96: (1n << 96n).toString(), tick: "0", lpFeePips: "10000", protocolFeePacked: "0", activeLiquidityRaw: "77",
        permanentPositionLiquidityRaw: "88", spotPrice: arcV4SpotPrice(registry, 1n << 96n) },
      swaps: clone(createArcV4EventDecoder(registry).index([raw])) }] };
}
function success() { return clone({ ...syntheticFixture(), status: "verified-read-only" }); }
function rejects(value) { assert.throws(() => parse(value), ArcCandidateResponseError); }
function mutate(operation) { const value = success(); operation(value, value.markets[0]); rejects(value); }

test("accepts only detached real empty/not-deployed and unavailable DTOs", () => {
  for (const value of [empty(), failed()]) {
    const result = parse(value); assert.deepEqual(result, value); assert.notEqual(result, value); assert.notEqual(result.markets, value.markets);
  }
});
test("accepts canonical test-only success with exact nested money and gross events", () => {
  const value = success(); const result = parse(value); assert.deepEqual(result, value);
  assert.equal(result.markets[0].claims.token.creator.amount, "123.456789012345678901");
  assert.equal(BigInt(result.markets[0].swaps.grossVolume.quoteRaw), 3000001n);
  value.markets[0].claims.quote.creator.amount = "forged after parse";
  assert.equal(result.markets[0].claims.quote.creator.amount, "3.000001");
});
test("fixture status is rejected even with otherwise coherent content", () => rejects(syntheticFixture()));
test("write, deployment and chain flags must be exact read-only values", () => {
  for (const field of ["writeEnabled", "deploymentApproved"]) for (const value of [true, "false", undefined]) {
    const input = empty(); input[field] = value; rejects(input);
  }
  rejects({ ...empty(), chainId: 31337 }); rejects({ ...empty(), amountBasis: "net-user-receipt" });
});
test("unknown fields and hidden release flags fail closed at every depth", () => {
  rejects({ ...empty(), mainnetReleaseApproved: true });
  mutate((_, m) => { m.claims.quote.writeEnabled = true; });
  mutate((_, m) => { m.swaps.swaps[0].userWallet = ROUTER; });
});
test("not-deployed and unavailable statuses cannot carry markets", () => {
  const market = success().markets[0]; rejects({ ...empty(), markets: [market] }); rejects({ ...failed(), markets: [market] });
  rejects({ ...empty(), deployment: FACTORY });
});
test("missing nested DTO objects and arrays are rejected instead of crashing render", () => {
  for (const key of ["claims", "pool", "swaps", "registry"]) mutate((_, m) => { delete m[key]; });
  mutate((_, m) => { m.claims.quote = null; }); mutate((_, m) => { m.swaps.swaps = null; });
});
test("raw money accepts only bounded canonical decimal strings", () => {
  for (const value of [null, {}, 3000001, "NaN", "Infinity", "1e9", "-1", "01", "0x10", "9".repeat(10000)]) {
    mutate((_, m) => { m.swaps.grossVolume.quoteRaw = value; });
    mutate((_, m) => { m.claims.quote.creator.raw = value; });
  }
});
test("claim amounts, formatted units, backing and total liability reconcile", () => {
  mutate((_, m) => { m.claims.quote.creator.amount = "3000001"; });
  mutate((_, m) => { m.claims.token.totalLiabilityRaw = "0"; });
  mutate((_, m) => { m.claims.quote.backingRaw = "0"; m.claims.quote.backingAmount = "0"; });
  mutate((_, m) => { m.claims.token.creator.account = PLATFORM; });
});
test("same-recipient credit is not double counted", () => {
  const value = success();
  for (const c of Object.values(value.markets[0].claims)) {
    c.platform = { ...c.creator }; c.sameRecipient = true;
    c.totalLiabilityRaw = c.creator.raw; c.totalLiabilityAmount = c.creator.amount;
  }
  assert.equal(parse(value).markets[0].claims.quote.sameRecipient, true);
  value.markets[0].claims.quote.sameRecipient = false; rejects(value);
});
test("address, hook bits and full PoolKey are canonical", () => {
  mutate((_, m) => { m.token = "0x123"; }); mutate((_, m) => { m.vault = TOKEN; });
  mutate((_, m) => { m.registry.fee = 3000; }); mutate((_, m) => { m.registry.currency0 = QUOTE; });
  mutate((_, m) => { m.poolId = H(999); m.registry.poolId = H(999); });
});
test("launch taxes and declared decimals are bounded", () => {
  mutate((_, m) => { m.buyTaxBps = 1001; }); mutate((_, m) => { m.sellTaxBps = 1.5; });
  mutate((_, m) => { m.claims.quote.decimals = 18; }); mutate((_, m) => { m.registry.tokenDecimals = 6; });
});
test("strict token metadata rejects oversized and dangerous display characters", () => {
  for (const value of ["", "x".repeat(65), "<script>", "hidden\u202Ename", "bad\u0000name"]) mutate((_, m) => { m.name = value; });
  mutate((_, m) => { m.symbol = "x".repeat(13); });
});
test("spot price precision, rational fields and formatted output must recompute exactly", () => {
  mutate((_, m) => { m.pool.spotPrice.quotePerToken = "1"; });
  mutate((_, m) => { m.pool.spotPrice.denominator = "0"; });
  mutate((_, m) => { m.pool.spotPrice.fractionalDigits = 1000000; });
  mutate((_, m) => { m.swaps.swaps[0].spotPrice.numerator = "9".repeat(10000); });
  mutate((_, m) => { m.pool.spotPrice.rounding = "up"; });
});
test("pool state rejects impossible sqrt, zero principal and unsupported protocol fees", () => {
  mutate((_, m) => { m.pool.sqrtPriceX96 = "0"; }); mutate((_, m) => { m.pool.permanentPositionLiquidityRaw = "0"; });
  mutate((_, m) => { m.pool.protocolFeePacked = "1001"; }); mutate((_, m) => { m.pool.lpFeePips = "3000"; });
});
test("swap signs, sides, raw units and gross basis must agree", () => {
  mutate((_, m) => { m.swaps.swaps[0].side = "sell"; });
  mutate((_, m) => { m.swaps.swaps[0].tokenDeltaRaw = "-2000000000000000001"; });
  mutate((_, m) => { m.swaps.swaps[0].grossQuoteAmount = "2.9"; });
  mutate((_, m) => { m.swaps.swaps[0].amountBasis = "net-after-hook-tax"; });
  mutate((_, m) => { m.swaps.swaps[0].amount0Raw = (1n << 127n).toString(); });
});
test("gross totals are recomputed from unique validated swaps", () => {
  mutate((_, m) => { m.swaps.grossVolume.quoteRaw = "6000002"; });
  mutate((_, m) => { m.swaps.grossVolume.sellQuoteRaw = "3000001"; });
  mutate((_, m) => { m.swaps.eventCount = 999; });
});
test("duplicate, removed, foreign and identity-mismatched swap rows are rejected", () => {
  mutate((_, m) => { m.swaps.swaps.push(clone(m.swaps.swaps[0])); m.swaps.eventCount++; });
  mutate((_, m) => { m.swaps.swaps[0].removed = true; });
  mutate((_, m) => { m.swaps.swaps[0].poolId = H(999); });
  mutate((_, m) => { m.swaps.swaps[0].eventId = "made-up-id"; });
  mutate((_, m) => { m.swaps.removedEventIds = ["removed"]; });
});
test("pin, cursor, coverage and event range metadata remain coherent", () => {
  mutate((v) => { v.window.toBlock = "103"; }); mutate((v) => { v.window.fromBlock = "0"; v.window.toBlock = "128"; });
  mutate((v) => { v.window.nextFromBlock = "103"; }); mutate((v) => { v.window.completeThroughPinnedHead = false; });
  mutate((v) => { v.window.finality = "finalized"; }); mutate((_, m) => { m.createdBlock = "99"; });
  mutate((_, m) => { m.swaps.swaps[0].blockNumber = "103"; });
});
test("valid incomplete window requires exact next block", () => {
  const value = success(); value.pinnedBlock.number = "300"; value.pinnedBlock.hash = H(300);
  value.window.completeThroughPinnedHead = false; value.window.nextFromBlock = "103";
  assert.equal(parse(value).window.nextFromBlock, "103");
  value.window.nextFromBlock = "104"; rejects(value);
});
test("oversized market, swap, row and error payloads are rejected", () => {
  mutate((v) => { v.markets = Array(21).fill(v.markets[0]); });
  mutate((_, m) => { m.swaps.swaps = Array(4001).fill(m.swaps.swaps[0]); });
  mutate((v) => { v.duplicateCreationCount = 4000; });
  const value = failed(); value.error.message = "x".repeat(513); rejects(value);
});
test("duplicate markets and reused deployment components are rejected", () => mutate((v) => { v.markets.push(clone(v.markets[0])); }));
test("validation errors are sanitized and do not echo input", () => {
  const value = failed(); value.error.code = "https://private.rpc/?secret=NEVER-ECHO";
  assert.throws(() => parse(value), (error) => error instanceof ArcCandidateResponseError && !error.message.includes("NEVER-ECHO"));
});
test("component uses strict parser and validator has no network/write path", async () => {
  const component = await readFile(new URL("../components/arc/ArcMarketsWorkspace.tsx", import.meta.url), "utf8");
  const validator = await readFile(new URL("../lib/arcCandidateMarketsResponse.ts", import.meta.url), "utf8");
  assert.match(component, /parseArcCandidateMarketsResponse\(JSON\.parse\(text\)\)/);
  assert.doesNotMatch(validator, /\bfetch\s*\(|process\.env|writeContract\s*\(|sendTransaction\s*\(/);
});
