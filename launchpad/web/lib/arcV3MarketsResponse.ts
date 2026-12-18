import { encodePacked, keccak256, type Hex } from "viem";
import type { ArcV3MarketsResult } from "./server/arcV3Markets";
import { ARC_V3_TOTAL_SUPPLY, arcV3EncodeSqrtPrice, arcV3TickAtSqrtPrice } from "./arcV3Preparation";
import { arcCandidateSqrtPriceAtTick } from "./arcCandidatePreparation";

const FACTORY = "0xf0db7b58379503491d857db50ac9ece64c653918";
const USDC = "0x3600000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";
const COMMON = ["chainId", "version", "writeEnabled", "deploymentApproved", "coverage", "status", "markets"];
function ensure(ok: unknown): asserts ok { if (!ok) throw new Error("Arc V3 market response could not be verified."); }
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  ensure(value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  const source = value as Record<string, unknown>;
  const actual = Object.keys(source); ensure(actual.length === keys.length && actual.every(key => keys.includes(key)));
  for (const key of keys) ensure(Object.getOwnPropertyDescriptor(source, key) && "value" in Object.getOwnPropertyDescriptor(source, key)!);
  return source;
}
function uint(value: unknown, bits = 256): bigint {
  ensure(typeof value === "string" && value.length <= 78 && /^(?:0|[1-9]\d*)$/.test(value));
  const amount = BigInt(value); ensure(amount < 1n << BigInt(bits)); return amount;
}
function int(value: unknown, min: number, max: number): number { ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max); return value; }
function address(value: unknown): string { ensure(typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) && BigInt(value) > 0n); return value; }
function hash(value: unknown): string { ensure(typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) && BigInt(value) > 0n); return value; }
function label(value: unknown, max: number): string { ensure(typeof value === "string" && value.trim().length > 0 && new TextEncoder().encode(value).length <= max && !/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(value)); return value; }

/** Client boundary: no fixture, extra activation fields or approximate monetary values. */
export function parseArcV3MarketsResponse(value: unknown): ArcV3MarketsResult {
  ensure(value && typeof value === "object" && !Array.isArray(value));
  const descriptor = Object.getOwnPropertyDescriptor(value, "status"); ensure(descriptor && "value" in descriptor);
  const status = descriptor.value;
  const root = record(value, [...COMMON, ...(status === "not-deployed" ? ["deployment", "reason"] : status === "unavailable" ? ["error"] : ["deployment", "feePolicy", "pinnedBlock", "page"])]);
  ensure(root.chainId === 5042 && root.version === "v3" && root.writeEnabled === false && root.deploymentApproved === false && root.coverage === "own-launcher-registry-snapshot-only");
  ensure(Array.isArray(root.markets) && root.markets.length <= 10);
  if (status === "not-deployed") { ensure(root.deployment === null && root.markets.length === 0); label(root.reason, 500); return value as ArcV3MarketsResult; }
  if (status === "unavailable") {
    ensure(root.markets.length === 0); const error = record(root.error, ["code", "message"]);
    ensure(typeof error.code === "string" && /^[A-Z_]{1,40}$/.test(error.code)); label(error.message, 500); return value as ArcV3MarketsResult;
  }
  ensure(status === "verified-read-only");
  const d = record(root.deployment, ["launcher", "router", "locker", "factory", "quote", "launcherOwner", "lockerOwner"]);
  for (const a of Object.values(d)) address(a);
  ensure(d.factory === FACTORY && d.quote === USDC && new Set([d.launcher, d.router, d.locker, d.factory, d.quote]).size === 5);
  const p = record(root.feePolicy, ["platform", "tradeFeeBps", "tokenFeeBps", "creatorLpFeeBps", "creationFeeUsdcRaw"]);
  address(p.platform); const routerFee = int(p.tradeFeeBps, 0, 100); const tokenFee = int(p.tokenFeeBps, 0, 200); int(p.creatorLpFeeBps, 0, 10000); uint(p.creationFeeUsdcRaw);
  const block = record(root.pinnedBlock, ["number", "hash", "timestamp"]); uint(block.number, 64); hash(block.hash); const time = uint(block.timestamp, 64);
  const page = record(root.page, ["startIndex", "limit", "returned", "totalTokens", "nextIndex", "complete", "consistency"]);
  const start = uint(page.startIndex); const total = uint(page.totalTokens); const limit = int(page.limit, 1, 10); const returned = int(page.returned, 0, limit);
  ensure(start <= total && returned === root.markets.length && BigInt(returned) === (total - start < BigInt(limit) ? total - start : BigInt(limit)));
  const end = start + BigInt(returned); ensure(page.complete === (end === total) && page.nextIndex === (end === total ? null : end.toString()) && page.consistency === "pinned-snapshot-per-page-not-cross-page-finality");
  const tokens = new Set<string>(); const pools = new Set<string>();
  for (let i = 0; i < root.markets.length; i++) {
    const row = record(root.markets[i], ["registryIndex", "token", "pool", "creator", "name", "symbol", "launch", "poolState", "position", "lp", "taxes"]);
    ensure(uint(row.registryIndex) === start + BigInt(i)); const token = address(row.token); const pool = address(row.pool); address(row.creator); label(row.name, 128); label(row.symbol, 32);
    ensure(token !== pool && ![d.launcher, d.router, d.locker, d.factory, USDC].includes(token) && ![d.launcher, d.router, d.locker, d.factory, USDC].includes(pool) && !tokens.has(token) && !pools.has(pool)); tokens.add(token); pools.add(pool);
    const launch = record(row.launch, ["createdAt", "lpMode", "tickLower", "tickUpper", "startMarketCapUsdcRaw", "endMarketCapUsdcRaw", "initialBuyUsdcRaw", "originalUnlockTime"]);
    const created = uint(launch.createdAt, 64); const originalUnlock = uint(launch.originalUnlockTime, 64);
    const lower = int(launch.tickLower, -887272, 887272); const upper = int(launch.tickUpper, -887272, 887272);
    ensure(created > 0n && created <= time && lower < upper && lower % 200 === 0 && upper % 200 === 0);
    const startCap = uint(launch.startMarketCapUsdcRaw); const endCap = uint(launch.endMarketCapUsdcRaw); uint(launch.initialBuyUsdcRaw);
    ensure(startCap >= 100_000_000n && endCap > startCap && endCap <= 10_000_000_000_000_000n && (launch.lpMode === "lock" || launch.lpMode === "burn"));
    const state = record(row.poolState, ["token0", "token1", "feeTier", "tickSpacing", "sqrtPriceX96Raw", "tick", "activeLiquidityRaw", "protocolFeePacked"]);
    const token0 = address(state.token0); const token1 = address(state.token1); const forward = BigInt(token) < BigInt(USDC);
    ensure(token0 === (forward ? token : USDC) && token1 === (forward ? USDC : token) && state.feeTier === 10000 && state.tickSpacing === 200);
    const rangeStart = arcV3TickAtSqrtPrice(forward ? arcV3EncodeSqrtPrice(startCap, ARC_V3_TOTAL_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, startCap));
    const rangeEnd = arcV3TickAtSqrtPrice(forward ? arcV3EncodeSqrtPrice(endCap, ARC_V3_TOTAL_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, endCap));
    ensure(lower === Math.floor((forward ? rangeStart : rangeEnd) / 200) * 200 && upper === Math.ceil((forward ? rangeEnd : rangeStart) / 200) * 200);
    const lo = arcCandidateSqrtPriceAtTick(lower); const hi = arcCandidateSqrtPriceAtTick(upper); const q96 = 1n << 96n;
    const expectedSeed = forward ? ARC_V3_TOTAL_SUPPLY * (lo * hi / q96) / (hi - lo) : ARC_V3_TOTAL_SUPPLY * q96 / (hi - lo);
    const sqrt = uint(state.sqrtPriceX96Raw, 160); const currentTick = int(state.tick, -887272, 887272); const active = uint(state.activeLiquidityRaw, 128);
    const protocol = int(state.protocolFeePacked, 0, 255); ensure([0,4,5,6,7,8,9,10].includes(protocol & 15) && [0,4,5,6,7,8,9,10].includes(protocol >> 4));
    const sqrtTick = arcV3TickAtSqrtPrice(sqrt); ensure(currentTick === sqrtTick || (currentTick === sqrtTick - 1 && sqrt === arcCandidateSqrtPriceAtTick(sqrtTick)));
    const pos = record(row.position, ["key", "owner", "liquidityRaw", "originalSeedLiquidityRaw", "additionalLiquidityRaw", "residualAfterWithdrawal", "storedOwedTokenRaw", "storedOwedUsdcRaw", "feeSnapshotBasis"]);
    const owner = address(pos.owner); hash(pos.key); const liquidity = uint(pos.liquidityRaw, 128); const owedToken = uint(pos.storedOwedTokenRaw, 128); const owedUsdc = uint(pos.storedOwedUsdcRaw, 128);
    const seed = uint(pos.originalSeedLiquidityRaw, 128); const additional = uint(pos.additionalLiquidityRaw, 128);
    ensure(seed === expectedSeed && seed > 0n && (currentTick < lower || currentTick >= upper || active >= liquidity));
    ensure(pos.key === keccak256(encodePacked(["address", "int24", "int24"], [owner as Hex, lower, upper])) && pos.feeSnapshotBasis === "stored-position-owed-only-excludes-unpoked-growth");
    const lp = record(row.lp, ["status", "beneficiary", "unlockTime", "ownerCanExtend", "principalRecipient", "feeCollection"]);
    if (launch.lpMode === "burn") {
      ensure(originalUnlock === 0n && lp.status === "burned" && lp.beneficiary === null && lp.unlockTime === null && lp.ownerCanExtend === false && lp.principalRecipient === "inaccessible-dead-address" && lp.feeCollection === "inaccessible-burned-position" && owner === DEAD && liquidity >= seed && additional === liquidity - seed && pos.residualAfterWithdrawal === false);
    } else {
      const beneficiary = address(lp.beneficiary); const until = uint(lp.unlockTime, 64);
      ensure(owner === d.locker && beneficiary !== d.locker && originalUnlock >= created + 7_776_000n && originalUnlock <= created + 4_294_967_295n && until >= originalUnlock);
      const withdrawn = lp.status === "withdrawn";
      const residual = withdrawn && (liquidity > 0n || owedToken > 0n || owedUsdc > 0n);
      ensure(lp.status === (withdrawn ? "withdrawn" : time >= until ? "unlockable" : "locked") && lp.ownerCanExtend === !withdrawn && lp.principalRecipient === (withdrawn ? "withdrawal-complete" : "current-beneficiary-only") && lp.feeCollection === (withdrawn ? residual ? "inaccessible-after-withdrawal" : "position-withdrawn" : "permissionless-split-to-beneficiary-and-platform"));
      ensure(pos.residualAfterWithdrawal === residual && (withdrawn ? time >= until && additional === liquidity : liquidity >= seed && additional === liquidity - seed));
    }
    const tax = record(row.taxes, ["baseTaxBps", "launchTaxBps", "currentTaxBps", "tokenPlatformFeeBps", "totalTokenBuyFeeBps", "buyTreasuryBps", "buyPlatformBps", "routerTradeFeeBps", "routerSellTaxBps", "launchTime", "launchTaxDurationSeconds", "launchTaxVolumeRaw", "boughtVolumeRaw", "decayBasis", "buyPolicy", "sellPolicy"]);
    const base = int(tax.baseTaxBps, 0, 200); const initial = int(tax.launchTaxBps, 0, 3000); const current = int(tax.currentTaxBps, base, Math.max(base, initial));
    ensure((initial === 0 || initial >= base) && tax.tokenPlatformFeeBps === tokenFee && tax.totalTokenBuyFeeBps === current + tokenFee && tax.buyTreasuryBps === base && tax.buyPlatformBps === current - base + tokenFee && tax.routerTradeFeeBps === routerFee && tax.routerSellTaxBps === current);
    ensure(uint(tax.launchTime, 64) === created); const duration = uint(tax.launchTaxDurationSeconds, 32); const volume = uint(tax.launchTaxVolumeRaw, 128); const bought = uint(tax.boughtVolumeRaw);
    ensure(duration <= 604800n && (initial > base) === (duration > 0n) && volume === (initial > base ? 20_000_000n * 10n ** 18n : 0n));
    let expected = BigInt(base); const extra = BigInt(initial - base);
    if (initial > base) {
      if (time - created < duration) { const stepped = BigInt(initial) - (time - created) * ((extra + 499n) / 500n) / duration * 500n; if (stepped > expected) expected = stepped; }
      if (bought < volume) { const floor = BigInt(base) + extra * ((volume - bought) * 10n ** 18n / volume) / 10n ** 18n; if (floor > expected) expected = floor; }
    }
    ensure(BigInt(current) === expected && tax.decayBasis === "max-stepped-time-and-buy-volume" && tax.buyPolicy === "token-buy-transfer-with-exemptions" && tax.sellPolicy === "own-router-only-tax-on-post-trade-fee-quote");
  }
  return value as ArcV3MarketsResult;
}
