import { encodePacked, keccak256, parseAbi, type Hex } from "viem";
import { ARC_V3_TOTAL_SUPPLY, arcV3EncodeSqrtPrice, arcV3TickAtSqrtPrice } from "../arcV3Preparation";
import { arcCandidateSqrtPriceAtTick } from "../arcCandidatePreparation";

/** Read-only own-registry pages, not a persistent index, quote, audit or release approval.
 * Supply reviewed deployment evidence from trusted server code, never request parameters.
 * No RPC client is created here and the not-deployed source performs no reads. */
export const ARC_V3_MARKET_CHAIN_ID = 5042;
export const ARC_V3_MARKET_USDC = "0x3600000000000000000000000000000000000000";
export const ARC_V3_MARKET_FACTORY = "0xf0db7b58379503491d857db50ac9ece64c653918";
export const ARC_V3_MARKET_MAX_PAGE = 10;
const DEAD = "0x000000000000000000000000000000000000dead";
const ZERO = "0x0000000000000000000000000000000000000000";
const MIN_LOCK = 7_776_000n;
const MIN_SQRT = 4_295_128_739n;
const MAX_SQRT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342n;
const Q96 = 1n << 96n;
const U128 = (1n << 128n) - 1n;

// Getter signatures match ArcV3Launcher, LaunchRouter, LaunchToken, TimelockLocker and
// canonical V3 core. There are intentionally no transaction methods in this ABI.
export const ARC_V3_MARKET_READ_ABI = parseAbi([
  "function factory() view returns (address)", "function usdc() view returns (address)",
  "function router() view returns (address)", "function locker() view returns (address)",
  "function owner() view returns (address)", "function pendingOwner() view returns (address)",
  "function FEE_TIER() view returns (uint24)", "function feeRecipient() view returns (address)",
  "function tradeFeeBps() view returns (uint16)", "function tokenFeeBps() view returns (uint16)",
  "function creationFeeUsdc() view returns (uint256)", "function MIN_LOCK() view returns (uint256)",
  "function tokenCount() view returns (uint256)", "function allTokens(uint256) view returns (address)",
  "function getLaunch(address) view returns ((address creator,address pool,uint8 lpMode,address quote,int24 tickLower,int24 tickUpper,uint64 unlockTime,uint64 createdAt,uint256 startMarketCapUsdc,uint256 endMarketCapUsdc,uint256 initialBuyUsdc,uint16 allocatedBps))",
  "function poolOf(address) view returns (address)", "function quoteOf(address) view returns (address)",
  "function isOurPool(address) view returns (bool)",
  "function base() view returns (address)", "function feeTier() view returns (uint24)",
  "function launchpad() view returns (address)", "function platformRecipient() view returns (address)",
  "function platformFeeBps() view returns (uint16)", "function SELL_TAX_POLICY_VERSION() view returns (uint256)",
  "function poolFor(address) view returns (address)", "function quoteFor(address) view returns (address)",
  "function protocolFeeRecipient() view returns (address)", "function creatorFeeBps() view returns (uint16)",
  "function PRINCIPAL_ROUTING_VERSION() view returns (uint256)",
  "function lockInfo(address) view returns (address pool,address creator,uint64 unlockTime,bool exists,bool withdrawn,bool unlockable)",
  "function positionOf(address) view returns (address pool,int24 tickLower,int24 tickUpper,address creator,uint64 unlockTime,bool exists,bool withdrawn)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
  "function getPool(address,address,uint24) view returns (address)",
  "function token0() view returns (address)", "function token1() view returns (address)",
  "function fee() view returns (uint24)", "function tickSpacing() view returns (int24)",
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function positions(bytes32) view returns (uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128,uint128 tokensOwed0,uint128 tokensOwed1)",
  "function name() view returns (string)", "function symbol() view returns (string)",
  "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)",
  "function creator() view returns (address)", "function treasury() view returns (address)",
  "function pair() view returns (address)", "function distributor() view returns (address)",
  "function baseTaxBps() view returns (uint16)", "function launchTaxBps() view returns (uint16)",
  "function launchTaxDuration() view returns (uint32)", "function launchTaxVolume() view returns (uint128)",
  "function launchTime() view returns (uint64)", "function boughtVolume() view returns (uint256)",
  "function launchTaxCount() view returns (uint32)", "function currentTaxBps() view returns (uint16)",
  "function totalFeeBps() view returns (uint16)", "function ANTI_SNIPE_PLATFORM_BPS() view returns (uint16)",
  "function taxSplitBps() view returns (uint16 toTreasury,uint16 toPlatform)",
  "function taxExempt(address) view returns (bool)",
  "function v2Venue() view returns (bool)",
  "function maxWalletTokens() view returns (uint128)", "function maxSellTokens() view returns (uint128)",
  "function maxWalletWindow() view returns (uint32)", "function maxSellWindow() view returns (uint32)",
]);

export interface ArcV3RuntimePin { address: string; runtimeHash: string }
export interface ArcV3OwnManifest {
  schemaVersion: 1;
  ownership: "reviewed-own-deployment";
  chainId: 5042;
  launcher: ArcV3RuntimePin & { deploymentBlock: bigint; deploymentBlockHash: string };
  router: ArcV3RuntimePin;
  locker: ArcV3RuntimePin;
  factory: ArcV3RuntimePin;
  quote: ArcV3RuntimePin;
  launcherOwner: string;
  lockerOwner: string;
  /** Pending governance changes are also explicitly pinned, including zero. */
  launcherPendingOwner: string;
  lockerPendingOwner: string;
  policy: { platform: string; tradeFeeBps: number; tokenFeeBps: number; creatorLpFeeBps: number;
    creationFeeUsdcRaw: bigint; feeTier: 10000; tickSpacing: 200; sellTaxPolicyVersion: 2; principalRoutingVersion: 2 };
  /** Runtime hashes include each deployed token/pool's immutable values. */
  launches: readonly { registryIndex: bigint; token: string; tokenRuntimeHash: string; pool: string;
    poolRuntimeHash: string; creator: string; baseTaxBps: number; launchTaxBps: number; launchTaxDurationSeconds: bigint }[];
}

export interface ArcV3ReadClient {
  /** Must execute raw eth_chainId; do not return configured client.chain.id. */
  request(input: { method: "eth_chainId"; params: readonly []; signal: AbortSignal }): Promise<unknown>;
  getBlock(input: { blockNumber?: bigint; blockTag?: "latest"; signal: AbortSignal }): Promise<unknown>;
  getBytecode(input: { address: Hex; blockNumber: bigint; signal: AbortSignal }): Promise<unknown>;
  readContract(input: { address: Hex; abi: typeof ARC_V3_MARKET_READ_ABI; functionName: string;
    args: readonly unknown[]; blockNumber: bigint; signal: AbortSignal }): Promise<unknown>;
}
export type ArcV3MarketSource = { kind: "not-deployed"; deployment: null }
  | { kind: "reviewed-own-deployment" | "fixture"; manifest: ArcV3OwnManifest; client: ArcV3ReadClient };

export interface ArcV3MarketSnapshot {
  registryIndex: string; token: string; pool: string; creator: string; name: string; symbol: string;
  launch: { createdAt: string; lpMode: "lock" | "burn"; tickLower: number; tickUpper: number;
    startMarketCapUsdcRaw: string; endMarketCapUsdcRaw: string; initialBuyUsdcRaw: string; originalUnlockTime: string };
  poolState: { token0: string; token1: string; feeTier: 10000; tickSpacing: 200;
    sqrtPriceX96Raw: string; tick: number; activeLiquidityRaw: string; protocolFeePacked: number };
  position: { key: string; owner: string; liquidityRaw: string; originalSeedLiquidityRaw: string; additionalLiquidityRaw: string; residualAfterWithdrawal: boolean;
    storedOwedTokenRaw: string; storedOwedUsdcRaw: string;
    feeSnapshotBasis: "stored-position-owed-only-excludes-unpoked-growth" };
  lp: { status: "locked" | "unlockable" | "withdrawn" | "burned"; beneficiary: string | null; unlockTime: string | null;
    ownerCanExtend: boolean; principalRecipient: "current-beneficiary-only" | "inaccessible-dead-address" | "withdrawal-complete";
    feeCollection: "permissionless-split-to-beneficiary-and-platform" | "inaccessible-burned-position" | "position-withdrawn" | "inaccessible-after-withdrawal" };
  taxes: { baseTaxBps: number; launchTaxBps: number; currentTaxBps: number; tokenPlatformFeeBps: number;
    totalTokenBuyFeeBps: number; buyTreasuryBps: number; buyPlatformBps: number; routerTradeFeeBps: number;
    routerSellTaxBps: number; launchTime: string; launchTaxDurationSeconds: string; launchTaxVolumeRaw: string; boughtVolumeRaw: string;
    decayBasis: "max-stepped-time-and-buy-volume"; buyPolicy: "token-buy-transfer-with-exemptions";
    sellPolicy: "own-router-only-tax-on-post-trade-fee-quote" };
}

const COMMON = { chainId: 5042 as const, version: "v3" as const, writeEnabled: false as const,
  deploymentApproved: false as const, coverage: "own-launcher-registry-snapshot-only" as const };
export type ArcV3MarketsResult = typeof COMMON & (
  { status: "not-deployed"; deployment: null; markets: readonly []; reason: string }
  | { status: "unavailable"; markets: readonly []; error: { code: string; message: string } }
  | { status: "verified-read-only" | "fixture"; markets: readonly ArcV3MarketSnapshot[];
    deployment: { launcher: string; router: string; locker: string; factory: string; quote: string; launcherOwner: string; lockerOwner: string };
    feePolicy: { platform: string; tradeFeeBps: number; tokenFeeBps: number; creatorLpFeeBps: number; creationFeeUsdcRaw: string };
    pinnedBlock: { number: string; hash: string; timestamp: string };
    page: { startIndex: string; limit: number; returned: number; totalTokens: string; nextIndex: string | null;
      complete: boolean; consistency: "pinned-snapshot-per-page-not-cross-page-finality" } }
);

class SnapshotError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
function check(value: unknown, code = "INCONSISTENT_READ", message = "Arc V3 records do not agree with the reviewed deployment."): asserts value {
  if (!value) throw new SnapshotError(code, message);
}
function addr(value: unknown, zero = false): Hex {
  check(typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value) && (zero || BigInt(value) !== 0n), "INVALID_IDENTITY");
  return value.toLowerCase() as Hex;
}
function hash(value: unknown): Hex {
  check(typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value) && BigInt(value) !== 0n, "INVALID_IDENTITY");
  return value.toLowerCase() as Hex;
}
function exact(value: unknown, bits = 256): bigint {
  check(typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value)) || (typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)), "INVALID_AMOUNT");
  const result = BigInt(value as bigint | number | string);
  check(result >= 0n && result < 1n << BigInt(bits), "INVALID_AMOUNT"); return result;
}
function tick(value: unknown): number {
  check(typeof value === "number" && Number.isInteger(value) && value >= -887272 && value <= 887272, "INVALID_TICK"); return value;
}
function obj(value: unknown): Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "INVALID_SHAPE"); return value as Record<string, unknown>;
}
function tuple(value: unknown, names: readonly string[]): unknown[] {
  if (Array.isArray(value)) { check(value.length === names.length, "INVALID_SHAPE"); return value; }
  const source = obj(value); return names.map(name => { check(Object.hasOwn(source, name), "INVALID_SHAPE"); return source[name]; });
}
function text(value: unknown, bytes: number): string {
  check(typeof value === "string" && value.trim().length > 0 && new TextEncoder().encode(value).length <= bytes && !/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(value), "INVALID_METADATA"); return value;
}
function header(value: unknown) {
  const b = obj(value); return { number: exact(b.number, 64), timestamp: exact(b.timestamp, 64), hash: hash(b.hash) };
}
function fee(value: unknown, max: number): number { const n = exact(value, 16); check(n <= BigInt(max), "INVALID_POLICY"); return Number(n); }
function sourceRange(start: bigint, end: bigint, token0: boolean) {
  const rawStart = arcV3TickAtSqrtPrice(token0 ? arcV3EncodeSqrtPrice(start, ARC_V3_TOTAL_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, start));
  const rawEnd = arcV3TickAtSqrtPrice(token0 ? arcV3EncodeSqrtPrice(end, ARC_V3_TOTAL_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, end));
  const lower = Math.floor((token0 ? rawStart : rawEnd) / 200) * 200;
  const upper = Math.ceil((token0 ? rawEnd : rawStart) / 200) * 200;
  check(lower >= -887272 && upper <= 887272 && lower < upper, "INVALID_RANGE");
  const lo = arcCandidateSqrtPriceAtTick(lower); const hi = arcCandidateSqrtPriceAtTick(upper);
  const liquidity = token0 ? ARC_V3_TOTAL_SUPPLY * (lo * hi / Q96) / (hi - lo) : ARC_V3_TOTAL_SUPPLY * Q96 / (hi - lo);
  check(liquidity > 0n && liquidity <= U128, "INVALID_RANGE"); return { lower, upper, liquidity };
}

/** No persistence, transactions or discovery outside the reviewed own launcher. */
export async function loadArcV3Markets(input: {
  source: ArcV3MarketSource; startIndex?: bigint; limit?: number; nowSeconds?: bigint; timeoutMs?: number;
}): Promise<ArcV3MarketsResult> {
  if (input.source.kind === "not-deployed") return { ...COMMON, status: "not-deployed", deployment: null, markets: [], reason: "Our Arc V3 launcher is not deployed. No third-party pools or simulated launches are substituted." };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = input.timeoutMs ?? 20_000;
    check(Number.isInteger(timeout) && timeout > 0 && timeout <= 20_000, "INVALID_REQUEST");
    const work = async (): Promise<ArcV3MarketsResult> => {
      check(input.source.kind === "reviewed-own-deployment" || input.source.kind === "fixture", "INVALID_SOURCE");
      const { manifest: m, client } = input.source;
      check(m?.schemaVersion === 1 && m.ownership === "reviewed-own-deployment" && m.chainId === 5042, "INVALID_MANIFEST");
      const launcher = addr(m.launcher.address); const router = addr(m.router.address); const locker = addr(m.locker.address);
      const factory = addr(m.factory.address); const quote = addr(m.quote.address);
      check(factory === ARC_V3_MARKET_FACTORY && quote === ARC_V3_MARKET_USDC && new Set([launcher, router, locker, factory, quote]).size === 5, "INVALID_MANIFEST");
      const launcherOwner = addr(m.launcherOwner); const lockerOwner = addr(m.lockerOwner);
      const launcherPending = addr(m.launcherPendingOwner, true); const lockerPending = addr(m.lockerPendingOwner, true);
      const p = m.policy; const platform = addr(p.platform);
      const tradeFee = fee(p.tradeFeeBps, 100); const tokenFee = fee(p.tokenFeeBps, 200); const lpFee = fee(p.creatorLpFeeBps, 10000);
      const creationFee = exact(p.creationFeeUsdcRaw); const deployNumber = exact(m.launcher.deploymentBlock, 64); const deployHash = hash(m.launcher.deploymentBlockHash);
      check(p.feeTier === 10000 && p.tickSpacing === 200 && p.sellTaxPolicyVersion === 2 && p.principalRoutingVersion === 2, "INVALID_POLICY");
      const start = exact(input.startIndex ?? 0n); const limit = input.limit ?? ARC_V3_MARKET_MAX_PAGE;
      check(Number.isInteger(limit) && limit > 0 && limit <= ARC_V3_MARKET_MAX_PAGE, "INVALID_REQUEST");
      const pins = new Map<string, ArcV3OwnManifest["launches"][number]>(); const tokens = new Set<string>(); const pools = new Set<string>();
      check(Array.isArray(m.launches) && m.launches.length <= 10_000, "INVALID_MANIFEST");
      for (const item of m.launches) {
        const index = exact(item.registryIndex).toString(); const token = addr(item.token); const pool = addr(item.pool); addr(item.creator);
        check(!pins.has(index) && !tokens.has(token) && !pools.has(pool) && token !== pool && ![launcher, router, locker, factory, quote].includes(token) && ![launcher, router, locker, factory, quote].includes(pool), "INVALID_MANIFEST");
        hash(item.tokenRuntimeHash); hash(item.poolRuntimeHash);
        const base = fee(item.baseTaxBps, 200); const launchTax = fee(item.launchTaxBps, 3000); const duration = exact(item.launchTaxDurationSeconds, 32);
        check((launchTax === 0 || launchTax >= base) && (launchTax > base) === (duration > 0n) && duration <= 604800n, "INVALID_POLICY");
        pins.set(index, item); tokens.add(token); pools.add(pool);
      }
      const signal = controller.signal;
      const active = () => check(!signal.aborted, "TIMEOUT", "Arc V3 snapshot timed out. No stale markets are being shown.");
      const identity = async () => { active(); const id = await client.request({ method: "eth_chainId", params: [], signal }); check(typeof id === "string" && /^0x[0-9a-f]+$/i.test(id) && BigInt(id) === 5042n, "WRONG_CHAIN"); };
      await identity();
      const b = header(await client.getBlock({ blockTag: "latest", signal })); const now = input.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
      check(typeof now === "bigint" && now >= 0n && b.timestamp <= now + 30n && b.timestamp + 180n >= now && b.number >= deployNumber, "STALE_HEAD");
      const deployed = header(await client.getBlock({ blockNumber: deployNumber, signal }));
      check(deployed.number === deployNumber && deployed.hash === deployHash && deployed.timestamp <= b.timestamp, "DEPLOYMENT_REORG");
      const read = (address: Hex, functionName: string, args: readonly unknown[] = []) => { active(); return client.readContract({ address, abi: ARC_V3_MARKET_READ_ABI, functionName, args, blockNumber: b.number, signal }); };
      const eq = async (address: Hex, fn: string, expected: string | bigint | boolean, args: readonly unknown[] = []) => {
        const value = await read(address, fn, args);
        check(typeof expected === "boolean" ? value === expected : typeof expected === "bigint" ? exact(value) === expected : addr(value, expected === ZERO) === expected, "GETTER_MISMATCH");
      };
      const pin = async (item: ArcV3RuntimePin) => {
        active(); const code = await client.getBytecode({ address: addr(item.address), blockNumber: b.number, signal });
        check(typeof code === "string" && /^0x(?:[0-9a-f]{2})+$/i.test(code) && keccak256(code as Hex) === hash(item.runtimeHash), "RUNTIME_MISMATCH");
      };
      await Promise.all([m.launcher, m.router, m.locker, m.factory, m.quote].map(pin));
      await Promise.all([
        eq(launcher, "factory", factory), eq(launcher, "usdc", quote), eq(launcher, "router", router), eq(launcher, "locker", locker),
        eq(launcher, "owner", launcherOwner), eq(launcher, "pendingOwner", launcherPending), eq(launcher, "FEE_TIER", 10000n),
        eq(launcher, "MIN_LOCK", MIN_LOCK), eq(launcher, "feeRecipient", platform), eq(launcher, "tradeFeeBps", BigInt(tradeFee)), eq(launcher, "tokenFeeBps", BigInt(tokenFee)), eq(launcher, "creationFeeUsdc", creationFee),
        eq(router, "factory", factory), eq(router, "base", quote), eq(router, "feeTier", 10000n), eq(router, "launchpad", launcher), eq(router, "platformRecipient", platform), eq(router, "platformFeeBps", BigInt(tradeFee)), eq(router, "SELL_TAX_POLICY_VERSION", 2n),
        eq(locker, "launchpad", launcher), eq(locker, "owner", lockerOwner), eq(locker, "pendingOwner", lockerPending), eq(locker, "protocolFeeRecipient", platform), eq(locker, "creatorFeeBps", BigInt(lpFee)), eq(locker, "MIN_LOCK", MIN_LOCK), eq(locker, "PRINCIPAL_ROUTING_VERSION", 2n),
        eq(quote, "decimals", 6n), eq(factory, "feeAmountTickSpacing", 200n, [10000]),
      ]);
      const total = exact(await read(launcher, "tokenCount")); check(start <= total, "INVALID_PAGE");
      const end = start + BigInt(limit) < total ? start + BigInt(limit) : total;
      const markets: ArcV3MarketSnapshot[] = [];
      // Sequential markets bound RPC fan-out; getters within one market are grouped.
      for (let index = start; index < end; index++) {
        active(); const evidence = pins.get(index.toString()); check(evidence, "UNREVIEWED_LAUNCH", "An own launch lacks reviewed runtime evidence; no partial page is shown.");
        const token = addr(await read(launcher, "allTokens", [index])); const pool = addr(evidence.pool); const creator = addr(evidence.creator);
        check(token === addr(evidence.token), "REGISTRY_MISMATCH");
        await Promise.all([pin({ address: token, runtimeHash: evidence.tokenRuntimeHash }), pin({ address: pool, runtimeHash: evidence.poolRuntimeHash })]);
        const launch = obj(await read(launcher, "getLaunch", [token]));
        const mode = exact(launch.lpMode, 8); check(mode <= 1n && addr(launch.creator) === creator && addr(launch.pool) === pool, "REGISTRY_MISMATCH");
        const created = exact(launch.createdAt, 64); const originalUnlock = exact(launch.unlockTime, 64);
        check(created > 0n && created >= deployed.timestamp && created <= b.timestamp && (mode === 1n ? originalUnlock === 0n : originalUnlock >= created + MIN_LOCK && originalUnlock <= created + 4_294_967_295n), "INVALID_LAUNCH");
        const startCap = exact(launch.startMarketCapUsdc); const endCap = exact(launch.endMarketCapUsdc); const opening = exact(launch.initialBuyUsdc);
        check(startCap >= 100_000_000n && endCap > startCap && endCap <= 10_000_000_000_000_000n, "INVALID_RANGE");
        const tokenIs0 = BigInt(token) < BigInt(quote); const token0 = tokenIs0 ? token : quote; const token1 = tokenIs0 ? quote : token;
        const range = sourceRange(startCap, endCap, tokenIs0); const lower = tick(launch.tickLower); const upper = tick(launch.tickUpper);
        check(lower === range.lower && upper === range.upper, "RANGE_MISMATCH");
        await Promise.all([
          eq(factory, "getPool", pool, [token, quote, 10000]), eq(launcher, "poolOf", pool, [token]), eq(launcher, "quoteOf", quote, [token]), eq(launcher, "isOurPool", true, [pool]),
          eq(router, "poolFor", pool, [token]), eq(router, "quoteFor", quote, [token]),
          eq(pool, "factory", factory), eq(pool, "token0", token0), eq(pool, "token1", token1), eq(pool, "fee", 10000n), eq(pool, "tickSpacing", 200n),
          eq(token, "creator", creator), eq(token, "treasury", creator), eq(token, "launchpad", launcher), eq(token, "pair", pool), eq(token, "distributor", ZERO), eq(token, "v2Venue", false),
          eq(token, "decimals", 18n), eq(token, "totalSupply", ARC_V3_TOTAL_SUPPLY), eq(token, "platformRecipient", platform), eq(token, "platformFeeBps", BigInt(tokenFee)), eq(token, "ANTI_SNIPE_PLATFORM_BPS", 10000n),
          eq(token, "taxExempt", true, [locker]), eq(token, "taxExempt", true, [router]), eq(token, "taxExempt", true, [launcher]), eq(token, "taxExempt", true, [platform]),
          ...["maxWalletTokens", "maxSellTokens", "maxWalletWindow", "maxSellWindow", "launchTaxCount"].map(fn => eq(token, fn, 0n)),
        ]);
        const owner = mode === 0n ? locker : DEAD;
        const key = keccak256(encodePacked(["address", "int24", "int24"], [owner as Hex, lower, upper]));
        const [nameValue, symbolValue, slotValue, activeValue, positionValue, lockValue, lockerPositionValue, baseValue, launchTaxValue, currentValue, durationValue, volumeValue, boughtValue, timeValue, totalFeeValue, splitValue] = await Promise.all([
          read(token, "name"), read(token, "symbol"), read(pool, "slot0"), read(pool, "liquidity"), read(pool, "positions", [key]), read(locker, "lockInfo", [token]), read(locker, "positionOf", [token]),
          read(token, "baseTaxBps"), read(token, "launchTaxBps"), read(token, "currentTaxBps"), read(token, "launchTaxDuration"), read(token, "launchTaxVolume"), read(token, "boughtVolume"), read(token, "launchTime"), read(token, "totalFeeBps"), read(token, "taxSplitBps"),
        ]);
        const slot = tuple(slotValue, ["sqrtPriceX96", "tick", "observationIndex", "observationCardinality", "observationCardinalityNext", "feeProtocol", "unlocked"]);
        const sqrt = exact(slot[0], 160); const currentTick = tick(slot[1]); const activeLiquidity = exact(activeValue, 128); const feeProtocol = Number(exact(slot[5], 8));
        check(sqrt >= MIN_SQRT && sqrt < MAX_SQRT && slot[6] === true, "INVALID_POOL");
        const sqrtTick = arcV3TickAtSqrtPrice(sqrt);
        check(currentTick === sqrtTick || (currentTick === sqrtTick - 1 && sqrt === arcCandidateSqrtPriceAtTick(sqrtTick)), "INVALID_POOL");
        check([0, 4, 5, 6, 7, 8, 9, 10].includes(feeProtocol & 15) && [0, 4, 5, 6, 7, 8, 9, 10].includes(feeProtocol >> 4), "INVALID_POOL");
        const pos = tuple(positionValue, ["liquidity", "feeGrowthInside0LastX128", "feeGrowthInside1LastX128", "tokensOwed0", "tokensOwed1"]);
        const liquidity = exact(pos[0], 128); exact(pos[1]); exact(pos[2]); const owed0 = exact(pos[3], 128); const owed1 = exact(pos[4], 128);
        const lock = tuple(lockValue, ["pool", "creator", "unlockTime", "exists", "withdrawn", "unlockable"]);
        const lpRecord = tuple(lockerPositionValue, ["pool", "tickLower", "tickUpper", "creator", "unlockTime", "exists", "withdrawn"]);
        let lp: ArcV3MarketSnapshot["lp"];
        if (mode === 1n) {
          check(addr(lock[0], true) === ZERO && addr(lock[1], true) === ZERO && exact(lock[2], 64) === 0n && lock[3] === false && lock[4] === false && lock[5] === false, "LP_MISMATCH");
          check(addr(lpRecord[0], true) === ZERO && tick(lpRecord[1]) === 0 && tick(lpRecord[2]) === 0 && addr(lpRecord[3], true) === ZERO && exact(lpRecord[4], 64) === 0n && lpRecord[5] === false && lpRecord[6] === false && liquidity >= range.liquidity, "LP_MISMATCH");
          lp = { status: "burned", beneficiary: null, unlockTime: null, ownerCanExtend: false, principalRecipient: "inaccessible-dead-address", feeCollection: "inaccessible-burned-position" };
        } else {
          const beneficiary = addr(lock[1]); const until = exact(lock[2], 64); const withdrawn = lock[4];
          check(beneficiary !== locker && addr(lock[0]) === pool && lock[3] === true && typeof withdrawn === "boolean" && until >= originalUnlock && lock[5] === (!withdrawn && b.timestamp >= until), "LP_MISMATCH");
          check(addr(lpRecord[0]) === pool && tick(lpRecord[1]) === lower && tick(lpRecord[2]) === upper && addr(lpRecord[3]) === beneficiary && exact(lpRecord[4], 64) === until && lpRecord[5] === true && lpRecord[6] === withdrawn, "LP_MISMATCH");
          check(withdrawn ? b.timestamp >= until : liquidity >= range.liquidity, "LP_MISMATCH");
          const residual = withdrawn && (liquidity > 0n || owed0 > 0n || owed1 > 0n);
          lp = { status: withdrawn ? "withdrawn" : b.timestamp >= until ? "unlockable" : "locked", beneficiary, unlockTime: until.toString(), ownerCanExtend: !withdrawn,
            principalRecipient: withdrawn ? "withdrawal-complete" : "current-beneficiary-only", feeCollection: withdrawn ? residual ? "inaccessible-after-withdrawal" : "position-withdrawn" : "permissionless-split-to-beneficiary-and-platform" };
        }
        // V3 mint is permissionless: another LP may add to this exact owner's position.
        // It must not make the original seed disappear, or fabricate active liquidity.
        check(currentTick < lower || currentTick >= upper || activeLiquidity >= liquidity, "ACTIVE_LIQUIDITY_MISMATCH");
        const base = fee(baseValue, 200); const launchTax = fee(launchTaxValue, 3000); const current = fee(currentValue, 3000);
        const duration = exact(durationValue, 32); const volume = exact(volumeValue, 128); const bought = exact(boughtValue); const launchTime = exact(timeValue, 64);
        check(base === evidence.baseTaxBps && launchTax === evidence.launchTaxBps && duration === evidence.launchTaxDurationSeconds && launchTime === created && volume === (launchTax > base ? ARC_V3_TOTAL_SUPPLY * 200n / 10000n : 0n), "TAX_MISMATCH");
        let expectedTax = BigInt(base); const extra = BigInt(launchTax) - BigInt(base);
        if (launchTax > base) {
          const elapsed = b.timestamp - launchTime;
          if (duration > 0n && elapsed < duration) { const stepped = BigInt(launchTax) - elapsed * ((extra + 499n) / 500n) / duration * 500n; if (stepped > expectedTax) expectedTax = stepped; }
          if (volume > 0n && bought < volume) { const floor = BigInt(base) + extra * ((volume - bought) * 10n ** 18n / volume) / 10n ** 18n; if (floor > expectedTax) expectedTax = floor; }
        }
        const split = tuple(splitValue, ["toTreasury", "toPlatform"]); const creatorSplit = fee(split[0], 3000); const platformSplit = fee(split[1], 3200);
        check(BigInt(current) === expectedTax && exact(totalFeeValue, 16) === BigInt(current + tokenFee) && creatorSplit === base && platformSplit === current - base + tokenFee, "TAX_MISMATCH");
        markets.push({ registryIndex: index.toString(), token, pool, creator, name: text(nameValue, 128), symbol: text(symbolValue, 32),
          launch: { createdAt: created.toString(), lpMode: mode === 0n ? "lock" : "burn", tickLower: lower, tickUpper: upper, startMarketCapUsdcRaw: startCap.toString(), endMarketCapUsdcRaw: endCap.toString(), initialBuyUsdcRaw: opening.toString(), originalUnlockTime: originalUnlock.toString() },
          poolState: { token0, token1, feeTier: 10000, tickSpacing: 200, sqrtPriceX96Raw: sqrt.toString(), tick: currentTick, activeLiquidityRaw: activeLiquidity.toString(), protocolFeePacked: feeProtocol },
          position: { key, owner, liquidityRaw: liquidity.toString(), originalSeedLiquidityRaw: range.liquidity.toString(), additionalLiquidityRaw: (lp.status === "withdrawn" ? liquidity : liquidity - range.liquidity).toString(), residualAfterWithdrawal: lp.status === "withdrawn" && (liquidity > 0n || owed0 > 0n || owed1 > 0n), storedOwedTokenRaw: (tokenIs0 ? owed0 : owed1).toString(), storedOwedUsdcRaw: (tokenIs0 ? owed1 : owed0).toString(), feeSnapshotBasis: "stored-position-owed-only-excludes-unpoked-growth" }, lp,
          taxes: { baseTaxBps: base, launchTaxBps: launchTax, currentTaxBps: current, tokenPlatformFeeBps: tokenFee, totalTokenBuyFeeBps: current + tokenFee, buyTreasuryBps: creatorSplit, buyPlatformBps: platformSplit, routerTradeFeeBps: tradeFee, routerSellTaxBps: current, launchTime: launchTime.toString(), launchTaxDurationSeconds: duration.toString(), launchTaxVolumeRaw: volume.toString(), boughtVolumeRaw: bought.toString(), decayBasis: "max-stepped-time-and-buy-volume", buyPolicy: "token-buy-transfer-with-exemptions", sellPolicy: "own-router-only-tax-on-post-trade-fee-quote" },
        });
      }
      active(); await identity();
      const [last, deployedAgain] = await Promise.all([client.getBlock({ blockNumber: b.number, signal }), client.getBlock({ blockNumber: deployNumber, signal })]);
      const endBlock = header(last); const deployEnd = header(deployedAgain);
      check(endBlock.number === b.number && endBlock.hash === b.hash && endBlock.timestamp === b.timestamp && deployEnd.number === deployNumber && deployEnd.hash === deployHash && deployEnd.timestamp === deployed.timestamp, "REORG");
      return { ...COMMON, status: input.source.kind === "fixture" ? "fixture" : "verified-read-only", markets,
        deployment: { launcher, router, locker, factory, quote, launcherOwner, lockerOwner },
        feePolicy: { platform, tradeFeeBps: tradeFee, tokenFeeBps: tokenFee, creatorLpFeeBps: lpFee, creationFeeUsdcRaw: creationFee.toString() },
        pinnedBlock: { number: b.number.toString(), hash: b.hash, timestamp: b.timestamp.toString() },
        page: { startIndex: start.toString(), limit, returned: markets.length, totalTokens: total.toString(), nextIndex: end < total ? end.toString() : null, complete: end === total, consistency: "pinned-snapshot-per-page-not-cross-page-finality" },
      };
    };
    return await Promise.race([work(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new SnapshotError("TIMEOUT", "Arc V3 snapshot timed out. No stale markets are being shown.")); }, timeout); })]);
  } catch (error) {
    return { ...COMMON, status: "unavailable", markets: [], error: error instanceof SnapshotError ? { code: error.code, message: error.message } : { code: "READ_FAILED", message: "Arc V3 snapshot could not be verified. No partial or cached markets are shown." } };
  } finally { if (timer) clearTimeout(timer); controller.abort(); }
}
