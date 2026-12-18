import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { encodeAbiParameters, encodeEventTopics, encodePacked, keccak256, parseAbiItem } from "viem";

// Resolve one extensionless repo import for Node strip-types, without rewriting code.
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./arcV4Events" && context.parentURL?.endsWith("/arcCandidateMarkets.ts")) {
    return nextResolve("./arcV4Events.ts", context);
  }
  return nextResolve(specifier, context);
} });
const { loadArcCandidateMarkets, ARC_CREATED_TOPIC, ARC_MARKET_MAX_ROWS } = await import("../lib/server/arcCandidateMarkets.ts");
const { ARC_V4_POOL_MANAGER: PM, ARC_V4_USDC: QUOTE, computeArcV4PoolId } = await import("../lib/server/arcV4Events.ts");

// Explicit synthetic evidence only. The deployed HTTP route never imports this file.
const FACTORY = "0x5555555555555555555555555555555555555555";
const TOKEN = "0x1111111111111111111111111111111111111111";
const MARKET = "0x6666666666666666666666666666666666666666";
const HOOK = "0x7777777777777777777777777777777777772044";
const VAULT = "0x8888888888888888888888888888888888888888";
const CREATOR = "0x9999999999999999999999999999999999999999";
const PLATFORM = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROUTER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const NOW = 1_800_000_000n;
const H = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const CREATED = parseAbiItem("event TokenCreated(address indexed token,address indexed creator,bytes32 indexed poolId,address market,address hook,address vault,address quote,uint16 buyTaxBps,uint16 sellTaxBps)");
const SWAP = parseAbiItem("event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)");
const CREATED_DATA = ["address", "address", "address", "address", "uint16", "uint16"].map((type) => ({ type }));
const SWAP_DATA = ["int128", "int128", "uint160", "uint128", "int24", "uint24"].map((type) => ({ type }));
const key = { currency0: TOKEN, currency1: QUOTE, fee: 10000, tickSpacing: 200, hooks: HOOK };
const POOL = computeArcV4PoolId(key);
const callKey = (address, name, args = []) => `${address.toLowerCase()}:${name}:${args.map((x) => String(x).toLowerCase()).join(",")}`;

function fixture() {
  const codes = new Map([FACTORY, PM, QUOTE, TOKEN, MARKET, HOOK, VAULT].map((value, index) => [value, `0x60${(index + 1).toString(16).padStart(2, "0")}600055`]));
  const pin = (address) => ({ address, runtimeHash: keccak256(codes.get(address)) });
  const manifest = { schemaVersion: 1, ownership: "reviewed-own-deployment", chainId: 5042,
    factory: { ...pin(FACTORY), deploymentBlock: 100n, deploymentBlockHash: H(100) },
    poolManager: pin(PM), quote: pin(QUOTE), platform: PLATFORM, platformBps: 1500,
    launches: [{ token: TOKEN, tokenRuntimeHash: pin(TOKEN).runtimeHash, marketRuntimeHash: pin(MARKET).runtimeHash,
      hookRuntimeHash: pin(HOOK).runtimeHash, vaultRuntimeHash: pin(VAULT).runtimeHash }] };
  const creation = { address: FACTORY, topics: encodeEventTopics({ abi: [CREATED], eventName: "TokenCreated", args: { token: TOKEN, creator: CREATOR, poolId: POOL } }),
    data: encodeAbiParameters(CREATED_DATA, [MARKET, HOOK, VAULT, QUOTE, 300, 700]),
    blockNumber: 100n, blockHash: H(100), transactionHash: H(1000), transactionIndex: 0n, logIndex: 1n, removed: false };
  const swap = { address: PM, topics: encodeEventTopics({ abi: [SWAP], eventName: "Swap", args: { id: POOL, sender: ROUTER } }),
    data: encodeAbiParameters(SWAP_DATA, [2_000_000_000_000_000_001n, -3_000_001n, 1n << 96n, 123456789n, 0, 10000]),
    blockNumber: 101n, blockHash: H(101), transactionHash: H(1001), transactionIndex: 1n, logIndex: 2n, removed: false };
  const values = new Map();
  const set = (address, name, value, args = []) => values.set(callKey(address, name, args), value);
  for (const [name, value] of Object.entries({ poolManager: PM, quote: QUOTE, platform: PLATFORM, platformBps: 1500 })) set(FACTORY, name, value);
  set(FACTORY, "launches", [CREATOR, MARKET, HOOK, VAULT, POOL], [TOKEN]);
  set(QUOTE, "decimals", 6);
  for (const [name, value] of Object.entries({ name: "Arc Fixture", symbol: "AFX", decimals: 18 })) set(TOKEN, name, value);
  for (const [name, value] of Object.entries({ poolKey: key, poolId: POOL, token: TOKEN, quote: QUOTE, hook: HOOK, vault: VAULT,
    poolManager: PM, controller: FACTORY, seeded: true, openingUsed: true, liquidity: 123456789n, tickLower: -400000, tickUpper: 887200 })) set(MARKET, name, value);
  for (const [name, value] of Object.entries({ token: TOKEN, quote: QUOTE, vault: VAULT, market: MARKET, poolManager: PM, controller: FACTORY,
    poolId: POOL, initialized: true, buyTaxBps: 300, sellTaxBps: 700 })) set(HOOK, name, value);
  for (const [name, value] of Object.entries({ creator: CREATOR, platform: PLATFORM, platformBps: 1500, token: TOKEN, quote: QUOTE,
    controller: FACTORY, poolManager: PM, hook: HOOK, locker: MARKET })) set(VAULT, name, value);
  for (const [asset, creator, platform] of [[TOKEN, 123456789012345678901n, 123n], [QUOTE, 3000001n, 500001n]]) {
    set(VAULT, "claimable", creator, [asset, CREATOR]); set(VAULT, "claimable", platform, [asset, PLATFORM]);
    set(VAULT, "totalLiability", creator + platform, [asset]); set(PM, "balanceOf", creator + platform + 7n, [VAULT, BigInt(asset)]);
  }
  const poolSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [POOL, 6n]));
  const positionKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [MARKET, -400000, 887200, H(0)]));
  const positionSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [positionKey, H(BigInt(poolSlot) + 6n)]));
  set(PM, "extsload", H((1n << 96n) | (10000n << 208n)), [poolSlot]);
  set(PM, "extsload", H(123456789), [H(BigInt(poolSlot) + 3n)]);
  set(PM, "extsload", H(123456789), [positionSlot]);
  const calls = [];
  const state = { creations: [creation], swaps: [swap], chain: 5042n, headTimestamp: NOW - 1n };
  const client = {
    async getChainId(options) { calls.push(["chain", options]); return state.chain; },
    async getBlock(options) { calls.push(["block", options]); const number = options.blockNumber ?? 102n;
      return { number, hash: H(number), parentHash: H(number - 1n), timestamp: state.headTimestamp - (102n - number) }; },
    async getBytecode(options) { calls.push(["code", options]); return codes.get(options.address); },
    async getLogs(options) { calls.push(["logs", options]); return options.address === FACTORY ? state.creations : state.swaps; },
    async readContract(options) { calls.push(["getter", options]); const k = callKey(options.address, options.functionName, options.args);
      if (!values.has(k)) throw new Error(`Fixture missing getter ${k}`); return values.get(k); },
  };
  const source = { kind: "fixture", manifest, client };
  return { manifest, client, source, state, calls, codes, values, set, creation, swap, poolSlot, positionSlot,
    load: (extra = {}) => loadArcCandidateMarkets({ source, nowSeconds: NOW, ...extra }) };
}

async function unavailable(f, code) {
  const result = await f.load();
  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.deepEqual(result.markets, []);
  assert.equal(result.writeEnabled, false);
  if (code) assert.equal(result.error.code, code);
  return result;
}

test("unreleased real source returns an honest empty response without any client or RPC", async () => {
  const result = await loadArcCandidateMarkets({ source: { kind: "not-deployed", deployment: null } });
  assert.equal(result.status, "not-deployed"); assert.equal(result.deployment, null); assert.equal(result.writeEnabled, false); assert.deepEqual(result.markets, []);
});
test("verified fixture includes pinned identity, exact claims, actual PM position and gross swap basis", async () => {
  const f = fixture(); const result = await f.load();
  assert.equal(result.status, "fixture", JSON.stringify(result)); assert.equal(result.markets.length, 1); assert.equal(result.deploymentApproved, false);
  const market = result.markets[0];
  assert.equal(market.claims.token.creator.raw, "123456789012345678901");
  assert.equal(market.claims.token.creator.amount, "123.456789012345678901");
  assert.equal(market.claims.quote.creator.amount, "3.000001");
  assert.equal(market.claims.quote.backingRaw, "3500009");
  assert.equal(market.pool.permanentPositionLiquidityRaw, "123456789");
  assert.equal(market.swaps.grossVolume.tokenRaw, "2000000000000000001");
  assert.equal(market.swaps.grossVolume.quoteRaw, "3000001");
  assert.equal(market.swaps.swaps[0].amountBasis, "gross-pool-delta-before-afterSwap-hook");
  assert.equal(market.swaps.swaps[0].senderRouter, ROUTER);
  assert.equal("netReceived" in market.swaps.swaps[0], false);
  assert.equal(result.window.coverage, "creation-and-swap-window-only-not-full-history");
  assert.equal(result.pinnedBlock.number, "102");
  for (const [kind, call] of f.calls) if (kind === "getter" || kind === "code") assert.equal(call.blockNumber, 102n);
  assert.equal(f.calls.filter(([kind]) => kind === "chain").length, 2);
});
test("deployment manifest from a third party is rejected before reading", async () => {
  const f = fixture(); f.manifest.ownership = "third-party"; await unavailable(f, "INVALID_MANIFEST"); assert.equal(f.calls.length, 0);
});
test("wrong Arc chain is rejected", async () => { const f = fixture(); f.state.chain = 1n; await unavailable(f, "CHAIN_MISMATCH"); });
test("chain changing after reads cannot return markets", async () => {
  const f = fixture(); let reads = 0; f.client.getChainId = async () => ++reads === 1 ? 5042n : 56n;
  await unavailable(f, "CHAIN_MISMATCH");
});
test("stale and future heads are rejected", async () => {
  for (const timestamp of [NOW - 181n, NOW + 31n]) { const f = fixture(); f.state.headTimestamp = timestamp; await unavailable(f, "STALE_HEAD"); }
});
test("wrong reviewed deployment block hash is rejected", async () => {
  const f = fixture(); f.manifest.factory.deploymentBlockHash = H(999); await unavailable(f, "DEPLOYMENT_HASH_MISMATCH");
});
test("code-bearing but wrong factory runtime is rejected", async () => {
  const f = fixture(); f.codes.set(FACTORY, "0x600055"); await unavailable(f, "CODE_HASH_MISMATCH");
});
test("missing and changed own market, hook, vault and token runtime are rejected", async () => {
  for (const contract of [MARKET, HOOK, VAULT, TOKEN]) { const f = fixture(); f.codes.set(contract, "0x"); await unavailable(f, "CODE_HASH_MISMATCH"); }
});
test("wrong PoolManager or quote runtime is rejected", async () => {
  for (const contract of [PM, QUOTE]) { const f = fixture(); f.codes.set(contract, "0x600155"); await unavailable(f, "CODE_HASH_MISMATCH"); }
});
test("foreign factory event cannot be adopted", async () => {
  const f = fixture(); f.state.creations = [{ ...f.creation, address: ROUTER }]; await unavailable(f, "WRONG_FACTORY");
});
test("on-chain own launch registry must match every event identity", async () => {
  const f = fixture(); f.set(FACTORY, "launches", [CREATOR, ROUTER, HOOK, VAULT, POOL], [TOKEN]); await unavailable(f, "GETTER_MISMATCH");
});
test("unreviewed per-launch runtime evidence is not accepted", async () => {
  const f = fixture(); f.manifest.launches = []; await unavailable(f, "UNREVIEWED_LAUNCH");
});
test("complete canonical PoolKey must hash to the own registry pool", async () => {
  const f = fixture(); f.set(MARKET, "poolKey", { ...key, hooks: "0x4444444444444444444444444444444444442044" }); await unavailable(f, "POOL_MISMATCH");
});
test("vault creator, policy, source and hook tax getters are cross-checked", async () => {
  for (const [contract, field, value] of [[VAULT, "creator", PLATFORM], [VAULT, "platformBps", 2000], [VAULT, "locker", ROUTER], [HOOK, "buyTaxBps", 301]]) {
    const f = fixture(); f.set(contract, field, value); await unavailable(f, "GETTER_MISMATCH");
  }
});
test("claim sum and real PM6909 backing must reconcile", async () => {
  const sum = fixture(); sum.set(VAULT, "totalLiability", 1n, [TOKEN]); await unavailable(sum, "CLAIM_BACKING_MISMATCH");
  const backing = fixture(); backing.set(PM, "balanceOf", 0n, [VAULT, BigInt(QUOTE)]); await unavailable(backing, "CLAIM_BACKING_MISMATCH");
});
test("same creator/platform account is counted once", async () => {
  const f = fixture(); f.manifest.platform = CREATOR; f.set(FACTORY, "platform", CREATOR); f.set(VAULT, "platform", CREATOR);
  for (const [asset, amount] of [[TOKEN, 123456789012345678901n], [QUOTE, 3000001n]]) {
    f.set(VAULT, "totalLiability", amount, [asset]); f.set(PM, "balanceOf", amount, [VAULT, BigInt(asset)]);
  }
  const result = await f.load(); assert.equal(result.status, "fixture", JSON.stringify(result));
  assert.equal(result.markets[0].claims.quote.sameRecipient, true); assert.equal(result.markets[0].claims.quote.totalLiabilityRaw, "3000001");
});
test("unsafe Number amounts and negative credits are rejected", async () => {
  for (const amount of [Number.MAX_SAFE_INTEGER + 1, -1n]) { const f = fixture(); f.set(VAULT, "claimable", amount, [TOKEN, CREATOR]); await unavailable(f, "INVALID_VALUE"); }
});
test("name and symbol are strict bounded Unicode display strings", async () => {
  for (const value of ["", "A".repeat(65), "<script>", "hidden\u202Ename", "bad\u0000name"]) {
    const f = fixture(); f.set(TOKEN, "name", value); await unavailable(f, "INVALID_METADATA");
  }
  const f = fixture(); f.set(TOKEN, "symbol", "S".repeat(13)); await unavailable(f, "INVALID_METADATA");
});
test("actual permanent PM position must match the market getter", async () => {
  const f = fixture(); f.set(PM, "extsload", H(123), [f.positionSlot]); await unavailable(f, "POOL_STATE_MISMATCH");
});
test("uninitialized or noncanonical pool state cannot be shown", async () => {
  const f = fixture(); f.set(PM, "extsload", H(0), [f.poolSlot]); await unavailable(f, "POOL_STATE_MISMATCH");
});
test("duplicate canonical creation and swap logs do not double count", async () => {
  const f = fixture(); f.state.creations = [f.creation, { ...f.creation }]; f.state.swaps = [f.swap, { ...f.swap }];
  const result = await f.load(); assert.equal(result.status, "fixture", JSON.stringify(result));
  assert.equal(result.duplicateCreationCount, 1); assert.equal(result.markets.length, 1);
  assert.equal(result.markets[0].swaps.duplicateCount, 1); assert.equal(result.markets[0].swaps.grossVolume.quoteRaw, "3000001");
});
test("same token with another creation identity is a registry conflict", async () => {
  const f = fixture(); f.state.creations = [f.creation, { ...f.creation, transactionHash: H(999), logIndex: 3n }]; await unavailable(f, "REGISTRY_CONFLICT");
});
test("block parent discontinuity and log hash mismatches reject the whole snapshot", async () => {
  const f = fixture(); const original = f.client.getBlock; f.client.getBlock = async (options) => ({ ...await original(options), ...(options.blockNumber === 101n ? { parentHash: H(999) } : {}) });
  await unavailable(f, "REORG");
  const badLog = fixture(); badLog.state.swaps = [{ ...badLog.swap, blockHash: H(999) }]; await unavailable(badLog, "REORG");
});
test("reorg during final block reconciliation returns no partial markets", async () => {
  const f = fixture(); const original = f.client.getBlock; let n = 0;
  f.client.getBlock = async (options) => ({ ...await original(options), ...(options.blockNumber === 101n && ++n > 1 ? { hash: H(999) } : {}) });
  await unavailable(f, "REORG");
});
test("removed logs, out-of-range logs and foreign pools are rejected", async () => {
  for (const [change, code] of [[{ removed: true }, "REORG"], [{ blockNumber: 103n }, "OUT_OF_WINDOW"], [{ topics: [fillerTopic(), H(999), H(ROUTER)] }, "POOL_MISMATCH"]]) {
    const f = fixture(); f.state.swaps = [{ ...f.swap, ...change }]; await unavailable(f, code);
  }
});
function fillerTopic() { return keccak256(new TextEncoder().encode("irrelevant")); }
test("row bound and block-window bound reject excessive reads", async () => {
  const f = fixture(); f.state.creations = Array(ARC_MARKET_MAX_ROWS + 1).fill(f.creation); await unavailable(f, "ROW_LIMIT");
  const result = await fixture().load({ fromBlock: 99n, toBlock: 102n }); assert.equal(result.error.code, "INVALID_WINDOW");
});
test("market bound rejects oversized own-registry pages before component loading", async () => {
  const f = fixture();
  f.state.creations = Array.from({ length: 21 }, (_, index) => ({ ...f.creation,
    topics: [ARC_CREATED_TOPIC, H(0x1000 + index), f.creation.topics[2], POOL], logIndex: BigInt(index + 1) }));
  await unavailable(f, "MARKET_LIMIT");
  assert.equal(f.calls.some(([kind, call]) => kind === "getter" && call.functionName === "launches"), false);
});
test("bounded pagination reports exact next block, not complete history", async () => {
  const f = fixture();
  f.client.getBlock = async ({ blockNumber }) => {
    const number = blockNumber ?? 300n;
    return { number, hash: H(number), parentHash: H(number - 1n), timestamp: NOW - 1n - (300n - number) };
  };
  const result = await f.load();
  assert.equal(result.status, "fixture", JSON.stringify(result));
  assert.equal(result.pinnedBlock.number, "300");
  assert.equal(result.window.toBlock, "227"); assert.equal(result.window.nextFromBlock, "228");
  assert.equal(result.window.completeThroughPinnedHead, false);
  const tooWide = await f.load({ fromBlock: 100n, toBlock: 228n });
  assert.equal(tooWide.error.code, "INVALID_WINDOW");
});
test("scanned head cannot replace a different initially pinned state head", async () => {
  const f = fixture(); const original = f.client.getBlock; let numberedHeadReads = 0;
  f.client.getBlock = async (options) => ({ ...await original(options),
    ...(options.blockNumber === 102n && ++numberedHeadReads === 1 ? { hash: H(999) } : {}) });
  await unavailable(f, "REORG");
});
test("total read deadline aborts verification without partial results", async (t) => {
  const f = fixture(); let wall = 1_000_000;
  t.mock.method(Date, "now", () => wall);
  f.client.getChainId = async () => { wall += 26_000; return 5042n; };
  await unavailable(f, "READ_TIMEOUT");
});
test("malformed canonical Swap data fails without leaking raw provider contents", async () => {
  const f = fixture(); f.state.swaps = [{ ...f.swap, data: "0x01" }]; await unavailable(f, "READ_VERIFICATION_FAILED");
});
test("RPC exceptions are sanitized and no partial market survives", async () => {
  const f = fixture(); f.client.readContract = async () => { throw new Error("https://secret.example/?apikey=NEVER-LEAK private-body"); };
  const result = await unavailable(f, "READ_VERIFICATION_FAILED"); assert.equal(JSON.stringify(result).includes("NEVER-LEAK"), false);
});
test("real route has no request, environment activation, fixtures or transaction handler", async () => {
  const route = await readFile(new URL("../app/api/arc/markets/route.ts", import.meta.url), "utf8");
  assert.match(route, /kind: "not-deployed", deployment: null/); assert.match(route, /Cache-Control.*no-store/);
  assert.doesNotMatch(route, /process\.env|searchParams|export\s+(?:async\s+)?function\s+(?:POST|PUT|PATCH|DELETE)|kind:\s*"fixture"/);
});
