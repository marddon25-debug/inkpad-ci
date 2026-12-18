import { arcV4SpotPrice, computeArcV4PoolId, formatArcV4Units,
  ARC_V4_POOL_MANAGER, ARC_V4_USDC, type ArcV4RegistryEntry, type ArcV4Price } from "./server/arcV4Events";
import type { ArcCandidateMarketsResult, ArcCandidateMarket, ArcCandidateClaimSnapshot } from "./server/arcCandidateMarkets";

/** Client-side shape/arithmetic verification only, not independent chain evidence.
 * No RPC, environment, signing, fixtures or release activation is reachable here.
 * Unknown fields fail closed so a future release/write flag cannot slip through an
 * older read-only UI. Return detached objects, never an unchecked JSON type assertion.
 */
export type ArcCandidateMarketsResponse = ArcCandidateMarketsResult & {
  status: "not-deployed" | "unavailable" | "verified-read-only";
};
const BASIS = "gross-pool-delta-before-afterSwap-hook";
const MAX_ROWS = 4000;
const COMMON = { chainId: 5042 as const, writeEnabled: false as const, deploymentApproved: false as const, amountBasis: BASIS as typeof BASIS };
type Obj = Record<string, unknown>;

export class ArcCandidateResponseError extends Error {
  constructor() { super("The Arc response is malformed or violates the read-only snapshot boundary."); this.name = "ArcCandidateResponseError"; }
}
function check(value: unknown): asserts value { if (!value) throw new ArcCandidateResponseError(); }
function obj(value: unknown, keys: readonly string[]): Obj {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  const own = Object.keys(value);
  check(own.length === keys.length && own.every((key) => keys.includes(key)));
  return value as Obj;
}
function text(value: unknown, bytes: number): string {
  check(typeof value === "string" && value.trim().length > 0 && value.length <= bytes
    && new TextEncoder().encode(value).length <= bytes && !/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(value));
  return value;
}
function address(value: unknown): string {
  check(typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) && BigInt(value) !== 0n);
  return value;
}
function hash(value: unknown): string {
  check(typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) && BigInt(value) !== 0n);
  return value;
}
function uint(value: unknown, bits = 256): string {
  check(typeof value === "string" && value.length <= Math.ceil(bits * Math.LOG10E * Math.LN2)
    && /^(?:0|[1-9][0-9]*)$/.test(value));
  check(BigInt(value) < 1n << BigInt(bits));
  return value;
}
function sint(value: unknown, bits: number): string {
  check(typeof value === "string" && value.length <= 1 + Math.ceil(bits * Math.LOG10E * Math.LN2)
    && /^(?:0|-?[1-9][0-9]*)$/.test(value));
  const n = BigInt(value); const half = 1n << BigInt(bits - 1);
  check(n >= -half && n < half);
  return value;
}
function count(value: unknown, max: number): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max);
  return value;
}
function bool(value: unknown): boolean { check(typeof value === "boolean"); return value; }
function array(value: unknown, max: number): unknown[] { check(Array.isArray(value) && value.length <= max); return value; }
function exact(value: unknown, expected: unknown) { check(value === expected); }
function units(value: unknown, raw: string, decimals: number): string {
  check(typeof value === "string" && value.length <= 100);
  exact(value, formatArcV4Units(BigInt(raw), decimals));
  return value;
}
function price(value: unknown, registry: ArcV4RegistryEntry, sqrt: string): ArcV4Price {
  const p = obj(value, ["quotePerToken", "numerator", "denominator", "fractionalDigits", "rounding", "truncated"]);
  text(p.quotePerToken, 200); uint(p.numerator, 512); check(BigInt(uint(p.denominator, 512)) > 0n);
  const precision = count(p.fractionalDigits, 80); exact(p.rounding, "down"); bool(p.truncated);
  const expected = arcV4SpotPrice(registry, BigInt(sqrt), precision);
  for (const key of Object.keys(expected) as (keyof ArcV4Price)[]) exact(p[key], expected[key]);
  return expected;
}
function registry(value: unknown, token: string, hook: string, poolId: string): ArcV4RegistryEntry {
  const r = obj(value, ["currency0", "currency1", "fee", "tickSpacing", "hooks", "chainId", "poolManager", "poolId", "token", "tokenDecimals", "quote", "quoteDecimals"]);
  exact(r.chainId, 5042); exact(r.poolManager, ARC_V4_POOL_MANAGER); exact(r.quote, ARC_V4_USDC);
  exact(r.token, token); exact(r.hooks, hook); exact(r.poolId, poolId); exact(r.tokenDecimals, 18); exact(r.quoteDecimals, 6);
  exact(r.fee, 10000); exact(r.tickSpacing, 200);
  const currency0 = address(r.currency0); const currency1 = address(r.currency1);
  check(BigInt(currency0) < BigInt(currency1));
  check((currency0 === token && currency1 === ARC_V4_USDC) || (currency1 === token && currency0 === ARC_V4_USDC));
  const result: ArcV4RegistryEntry = { currency0, currency1, fee: 10000, tickSpacing: 200, hooks: hook, chainId: 5042,
    poolManager: ARC_V4_POOL_MANAGER, poolId, token, tokenDecimals: 18, quote: ARC_V4_USDC, quoteDecimals: 6 };
  exact(computeArcV4PoolId(result), poolId);
  return result;
}
function claims(value: unknown, asset: string, decimals: 18 | 6, creator: string): ArcCandidateClaimSnapshot {
  const c = obj(value, ["asset", "decimals", "creator", "platform", "totalLiabilityRaw", "totalLiabilityAmount", "backingRaw", "backingAmount", "sameRecipient"]);
  exact(c.asset, asset); exact(c.decimals, decimals);
  const a = obj(c.creator, ["account", "raw", "amount"]); const b = obj(c.platform, ["account", "raw", "amount"]);
  exact(address(a.account), creator); const platform = address(b.account);
  const ar = uint(a.raw); const br = uint(b.raw); const total = uint(c.totalLiabilityRaw); const backing = uint(c.backingRaw);
  const same = bool(c.sameRecipient); exact(same, creator === platform);
  if (same) { exact(ar, br); exact(total, ar); } else exact(BigInt(total), BigInt(ar) + BigInt(br));
  check(BigInt(backing) >= BigInt(total));
  return { asset, decimals, creator: { account: creator, raw: ar, amount: units(a.amount, ar, decimals) },
    platform: { account: platform, raw: br, amount: units(b.amount, br, decimals) }, totalLiabilityRaw: total,
    totalLiabilityAmount: units(c.totalLiabilityAmount, total, decimals), backingRaw: backing,
    backingAmount: units(c.backingAmount, backing, decimals), sameRecipient: same };
}

type Window = { from: bigint; to: bigint; head: bigint; headHash: string };
function swaps(value: unknown, r: ArcV4RegistryEntry, created: bigint, window: Window): ArcCandidateMarket["swaps"] {
  const index = obj(value, ["swaps", "removedEventIds", "ignoredCount", "duplicateCount", "eventCount", "grossVolume"]);
  const entries = array(index.swaps, MAX_ROWS); exact(array(index.removedEventIds, 0).length, 0);
  exact(count(index.eventCount, MAX_ROWS), entries.length);
  const ignoredCount = count(index.ignoredCount, MAX_ROWS); const duplicateCount = count(index.duplicateCount, MAX_ROWS);
  check(entries.length + ignoredCount + duplicateCount <= MAX_ROWS);
  const seen = new Set<string>(); const positions = new Map<string, string>(); const blocks = new Map<string, string>();
  const logSlots = new Set<string>(); const transactions = new Map<string, string>(); const heights = new Map<string, string>();
  let previous: [bigint, bigint, bigint] | undefined;
  let buyToken = 0n; let buyQuote = 0n; let sellToken = 0n; let sellQuote = 0n;
  const parsed = entries.map((entry) => {
    const e = obj(entry, ["eventId", "chainId", "poolManager", "poolId", "blockNumber", "blockHash", "transactionHash", "transactionIndex", "logIndex", "removed", "senderRouter", "side", "token", "quote", "tokenDecimals", "quoteDecimals", "amountBasis", "amount0Raw", "amount1Raw", "tokenDeltaRaw", "quoteDeltaRaw", "grossTokenRaw", "grossQuoteRaw", "grossTokenAmount", "grossQuoteAmount", "sqrtPriceX96", "liquidity", "tick", "swapFeePips", "spotPrice"]);
    exact(e.chainId, 5042); exact(e.poolManager, ARC_V4_POOL_MANAGER); exact(e.poolId, r.poolId);
    exact(e.token, r.token); exact(e.quote, ARC_V4_USDC); exact(e.tokenDecimals, 18); exact(e.quoteDecimals, 6);
    exact(e.removed, false); exact(e.amountBasis, BASIS);
    const blockNumber = uint(e.blockNumber, 64); const transactionIndex = uint(e.transactionIndex, 64); const logIndex = uint(e.logIndex, 64);
    const blockHash = hash(e.blockHash); const transactionHash = hash(e.transactionHash); const senderRouter = address(e.senderRouter);
    check(BigInt(blockNumber) >= created && BigInt(blockNumber) >= window.from && BigInt(blockNumber) <= window.to);
    if (BigInt(blockNumber) === window.head) exact(blockHash, window.headHash);
    const eventId = text(e.eventId, 300);
    exact(eventId, `5042:${ARC_V4_POOL_MANAGER}:${r.poolId}:${blockHash}:${transactionHash}:${logIndex}`);
    check(!seen.has(eventId)); seen.add(eventId);
    check(!blocks.has(blockNumber) || blocks.get(blockNumber) === blockHash); blocks.set(blockNumber, blockHash);
    check(!heights.has(blockHash) || heights.get(blockHash) === blockNumber); heights.set(blockHash, blockNumber);
    const transactionSlot = `${blockHash}:${transactionIndex}`;
    check(!positions.has(transactionSlot) || positions.get(transactionSlot) === transactionHash); positions.set(transactionSlot, transactionHash);
    check(!transactions.has(transactionHash) || transactions.get(transactionHash) === transactionSlot); transactions.set(transactionHash, transactionSlot);
    const logSlot = `${blockHash}:${logIndex}`; check(!logSlots.has(logSlot)); logSlots.add(logSlot);
    const order: [bigint, bigint, bigint] = [BigInt(blockNumber), BigInt(transactionIndex), BigInt(logIndex)];
    check(!previous || order[0] > previous[0] || (order[0] === previous[0] && (order[1] > previous[1] || (order[1] === previous[1] && order[2] > previous[2]))));
    previous = order;
    const amount0Raw = sint(e.amount0Raw, 128); const amount1Raw = sint(e.amount1Raw, 128);
    const tokenDeltaRaw = sint(e.tokenDeltaRaw, 128); const quoteDeltaRaw = sint(e.quoteDeltaRaw, 128);
    exact(tokenDeltaRaw, r.token === r.currency0 ? amount0Raw : amount1Raw);
    exact(quoteDeltaRaw, r.token === r.currency0 ? amount1Raw : amount0Raw);
    const tokenDelta = BigInt(tokenDeltaRaw); const quoteDelta = BigInt(quoteDeltaRaw);
    check(tokenDelta !== 0n && quoteDelta !== 0n && (tokenDelta > 0n) !== (quoteDelta > 0n));
    const side = tokenDelta > 0n ? "buy" as const : "sell" as const; exact(e.side, side);
    const grossTokenRaw = uint(e.grossTokenRaw, 128); const grossQuoteRaw = uint(e.grossQuoteRaw, 128);
    exact(BigInt(grossTokenRaw), tokenDelta < 0n ? -tokenDelta : tokenDelta);
    exact(BigInt(grossQuoteRaw), quoteDelta < 0n ? -quoteDelta : quoteDelta);
    const sqrtPriceX96 = uint(e.sqrtPriceX96, 160); const liquidity = uint(e.liquidity, 128); const tick = sint(e.tick, 24);
    check(BigInt(tick) >= -887272n && BigInt(tick) <= 887272n);
    const swapFeePips = uint(e.swapFeePips, 24); check(BigInt(swapFeePips) >= 10000n && BigInt(swapFeePips) <= 1_000_000n);
    if (side === "buy") { buyToken += BigInt(grossTokenRaw); buyQuote += BigInt(grossQuoteRaw); }
    else { sellToken += BigInt(grossTokenRaw); sellQuote += BigInt(grossQuoteRaw); }
    return { eventId, chainId: 5042 as const, poolManager: ARC_V4_POOL_MANAGER, poolId: r.poolId, blockNumber, blockHash,
      transactionHash, transactionIndex, logIndex, removed: false, senderRouter, side, token: r.token, quote: ARC_V4_USDC,
      tokenDecimals: 18 as const, quoteDecimals: 6 as const, amountBasis: BASIS as typeof BASIS,
      amount0Raw, amount1Raw, tokenDeltaRaw, quoteDeltaRaw, grossTokenRaw, grossQuoteRaw,
      grossTokenAmount: units(e.grossTokenAmount, grossTokenRaw, 18), grossQuoteAmount: units(e.grossQuoteAmount, grossQuoteRaw, 6),
      sqrtPriceX96, liquidity, tick, swapFeePips, spotPrice: price(e.spotPrice, r, sqrtPriceX96) };
  });
  const total = obj(index.grossVolume, ["tokenRaw", "quoteRaw", "buyTokenRaw", "buyQuoteRaw", "sellTokenRaw", "sellQuoteRaw"]);
  const grossVolume = { tokenRaw: (buyToken + sellToken).toString(), quoteRaw: (buyQuote + sellQuote).toString(),
    buyTokenRaw: buyToken.toString(), buyQuoteRaw: buyQuote.toString(), sellTokenRaw: sellToken.toString(), sellQuoteRaw: sellQuote.toString() };
  for (const [key, expected] of Object.entries(grossVolume)) exact(uint(total[key]), expected);
  return { swaps: parsed, removedEventIds: [], ignoredCount, duplicateCount, eventCount: parsed.length, grossVolume };
}

/** Throws one sanitized error; never returns fixtures or partially checked balances. */
export function parseArcCandidateMarketsResponse(value: unknown): ArcCandidateMarketsResponse {
  try {
    check(value !== null && typeof value === "object" && !Array.isArray(value));
    const raw = value as Obj;
    exact(raw.chainId, 5042); exact(raw.writeEnabled, false); exact(raw.deploymentApproved, false); exact(raw.amountBasis, BASIS);
    const commonKeys = ["chainId", "writeEnabled", "deploymentApproved", "amountBasis", "status", "markets"];
    if (raw.status === "not-deployed") {
      obj(raw, [...commonKeys, "deployment", "reason"]); exact(raw.deployment, null); array(raw.markets, 0);
      return { ...COMMON, status: "not-deployed", deployment: null, reason: text(raw.reason, 512), markets: [] };
    }
    if (raw.status === "unavailable") {
      obj(raw, [...commonKeys, "error"]); array(raw.markets, 0); const error = obj(raw.error, ["code", "message"]);
      check(typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code));
      return { ...COMMON, status: "unavailable", markets: [], error: { code: error.code, message: text(error.message, 512) } };
    }
    exact(raw.status, "verified-read-only"); obj(raw, [...commonKeys, "factory", "pinnedBlock", "window", "duplicateCreationCount"]);
    const factory = address(raw.factory); check(factory !== ARC_V4_POOL_MANAGER && factory !== ARC_V4_USDC);
    const pinned = obj(raw.pinnedBlock, ["number", "hash", "timestamp"]);
    const number = uint(pinned.number, 64); const pinnedHash = hash(pinned.hash); const timestamp = uint(pinned.timestamp, 64);
    const w = obj(raw.window, ["fromBlock", "toBlock", "nextFromBlock", "completeThroughPinnedHead", "coverage", "finality"]);
    const fromBlock = uint(w.fromBlock, 64); const toBlock = uint(w.toBlock, 64); const from = BigInt(fromBlock); const to = BigInt(toBlock); const head = BigInt(number);
    check(from <= to && to <= head && to - from < 128n);
    exact(w.coverage, "creation-and-swap-window-only-not-full-history"); exact(w.finality, "canonical-rpc-observation-not-finality-proof");
    exact(w.completeThroughPinnedHead, to === head);
    if (to === head) exact(w.nextFromBlock, null); else exact(uint(w.nextFromBlock, 64), (to + 1n).toString());
    const duplicateCreationCount = count(raw.duplicateCreationCount, MAX_ROWS);
    let rowCount = duplicateCreationCount;
    const tokens = new Set<string>(); const pools = new Set<string>(); const components = new Set<string>();
    const blockHashes = new Map<string, string>(); const logSlots = new Set<string>();
    let platformAccount: string | undefined;
    const markets = array(raw.markets, 20).map((value): ArcCandidateMarket => {
      const m = obj(value, ["token", "name", "symbol", "creator", "market", "hook", "vault", "poolId", "buyTaxBps", "sellTaxBps", "createdBlock", "creationTransaction", "registry", "claims", "pool", "swaps"]);
      const token = address(m.token); const creator = address(m.creator); const market = address(m.market); const hook = address(m.hook); const vault = address(m.vault); const poolId = hash(m.poolId);
      check(!tokens.has(token) && !pools.has(poolId)); tokens.add(token); pools.add(poolId);
      for (const component of [token, market, hook, vault]) {
        check(![factory, ARC_V4_USDC, ARC_V4_POOL_MANAGER].includes(component) && !components.has(component)); components.add(component);
      }
      const createdBlock = uint(m.createdBlock, 64); check(BigInt(createdBlock) >= from && BigInt(createdBlock) <= to);
      const r = registry(m.registry, token, hook, poolId);
      const c = obj(m.claims, ["token", "quote"]); const tokenClaims = claims(c.token, token, 18, creator); const quoteClaims = claims(c.quote, ARC_V4_USDC, 6, creator);
      exact(tokenClaims.platform.account, quoteClaims.platform.account);
      if (platformAccount !== undefined) exact(tokenClaims.platform.account, platformAccount);
      else platformAccount = tokenClaims.platform.account;
      const p = obj(m.pool, ["sqrtPriceX96", "tick", "lpFeePips", "protocolFeePacked", "activeLiquidityRaw", "permanentPositionLiquidityRaw", "spotPrice"]);
      const sqrtPriceX96 = uint(p.sqrtPriceX96, 160); const tick = sint(p.tick, 24); check(BigInt(tick) >= -887272n && BigInt(tick) <= 887272n);
      exact(p.lpFeePips, "10000"); const protocolFeePacked = uint(p.protocolFeePacked, 24); const protocol = BigInt(protocolFeePacked);
      check((protocol & 0xfffn) <= 1000n && (protocol >> 12n) <= 1000n);
      const permanentPositionLiquidityRaw = uint(p.permanentPositionLiquidityRaw, 128); check(BigInt(permanentPositionLiquidityRaw) > 0n);
      const parsedSwaps = swaps(m.swaps, r, BigInt(createdBlock), { from, to, head, headHash: pinnedHash });
      for (const event of parsedSwaps.swaps) {
        check(!blockHashes.has(event.blockNumber) || blockHashes.get(event.blockNumber) === event.blockHash);
        blockHashes.set(event.blockNumber, event.blockHash);
        const slot = `${event.blockHash}:${event.logIndex}`; check(!logSlots.has(slot)); logSlots.add(slot);
      }
      rowCount += 1 + parsedSwaps.eventCount + parsedSwaps.ignoredCount + parsedSwaps.duplicateCount; check(rowCount <= MAX_ROWS);
      return { token, name: text(m.name, 64), symbol: text(m.symbol, 12), creator, market, hook, vault, poolId,
        buyTaxBps: count(m.buyTaxBps, 1000), sellTaxBps: count(m.sellTaxBps, 1000), createdBlock, creationTransaction: hash(m.creationTransaction), registry: r,
        claims: { token: tokenClaims, quote: quoteClaims }, pool: { sqrtPriceX96, tick, lpFeePips: "10000", protocolFeePacked,
          activeLiquidityRaw: uint(p.activeLiquidityRaw, 128), permanentPositionLiquidityRaw, spotPrice: price(p.spotPrice, r, sqrtPriceX96) }, swaps: parsedSwaps };
    });
    return { ...COMMON, status: "verified-read-only", factory, markets, duplicateCreationCount,
      pinnedBlock: { number, hash: pinnedHash, timestamp }, window: { fromBlock, toBlock,
        nextFromBlock: to === head ? null : (to + 1n).toString(), completeThroughPinnedHead: to === head,
        coverage: "creation-and-swap-window-only-not-full-history", finality: "canonical-rpc-observation-not-finality-proof" } };
  } catch { throw new ArcCandidateResponseError(); }
}
