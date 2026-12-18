import { encodeAbiParameters, keccak256, stringToHex, type Hex } from "viem";

/** Pure, undeployed-candidate indexing primitives. No RPC, registry discovery, storage,
 * environment, signing, or release-approval side effects. The caller must obtain the
 * entry from its independently verified OWN launch registry, never URL-supplied metadata
 * or a third-party token directory. Matching an event does not establish registry ownership.
 *
 * Canonical sources: Uniswap/v4-core src/interfaces/IPoolManager.sol (Swap),
 * src/PoolManager.sol (_swap), and src/types/PoolId.sol. BOTH id and sender are indexed;
 * six data words remain. Swap is emitted BEFORE afterSwap changes the caller's delta.
 */
export const ARC_V4_CHAIN_ID = 5042;
export const ARC_V4_POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
export const ARC_V4_USDC = "0x3600000000000000000000000000000000000000";
export const ARC_V4_SWAP_TOPIC = keccak256(stringToHex("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"));
export const ARC_V4_MIN_SQRT_PRICE = 4295128739n;
export const ARC_V4_MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
export const ARC_V4_MAX_LOGS = 20_000;
const Q192 = 1n << 192n;
const U256 = 1n << 256n;
const MAX_U64 = (1n << 64n) - 1n;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;

export interface ArcV4PoolKey {
  currency0: string;
  currency1: string;
  fee: 10000;
  tickSpacing: 200;
  hooks: string;
}

export interface ArcV4RegistryEntry extends ArcV4PoolKey {
  chainId: 5042;
  poolManager: string;
  poolId: string;
  token: string;
  tokenDecimals: 18;
  quote: string;
  quoteDecimals: 6;
}

export interface ArcV4Price {
  /** Post-swap USDC/token spot ratio, truncated down at the requested precision. */
  quotePerToken: string;
  /** Reduced, exact human-unit ratio. Use this pair if truncation is inappropriate. */
  numerator: string;
  denominator: string;
  fractionalDigits: number;
  rounding: "down";
  truncated: boolean;
}

export interface ArcV4SwapEvent {
  eventId: string;
  chainId: 5042;
  poolManager: string;
  poolId: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  removed: boolean;
  /** msg.sender at PoolManager.swap: router/settler, NOT the user's wallet. */
  senderRouter: string;
  side: "buy" | "sell";
  token: string;
  quote: string;
  tokenDecimals: 18;
  quoteDecimals: 6;
  amountBasis: "gross-pool-delta-before-afterSwap-hook";
  /** Signed swapper-side pool deltas. Positive is received; negative is owed. */
  amount0Raw: string;
  amount1Raw: string;
  tokenDeltaRaw: string;
  quoteDeltaRaw: string;
  grossTokenRaw: string;
  grossQuoteRaw: string;
  grossTokenAmount: string;
  grossQuoteAmount: string;
  sqrtPriceX96: string;
  liquidity: string;
  tick: string;
  /** Actual event fee, including any PoolManager protocol fee; not the hook's tax. */
  swapFeePips: string;
  spotPrice: ArcV4Price;
}

export interface ArcV4SwapIndex {
  swaps: readonly ArcV4SwapEvent[];
  removedEventIds: readonly string[];
  ignoredCount: number;
  duplicateCount: number;
  eventCount: number;
  grossVolume: Readonly<{
    tokenRaw: string;
    quoteRaw: string;
    buyTokenRaw: string;
    buyQuoteRaw: string;
    sellTokenRaw: string;
    sellQuoteRaw: string;
  }>;
}

export class ArcV4EventError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ArcV4EventError";
    this.code = code;
  }
}

function requireValue(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new ArcV4EventError(code, message);
}

function address(value: unknown, label: string): Hex {
  requireValue(typeof value === "string" && ADDRESS.test(value), "INVALID_ADDRESS", `${label} must be a 20-byte address`);
  return value.toLowerCase() as Hex;
}

function hash(value: unknown, label: string): Hex {
  requireValue(typeof value === "string" && WORD.test(value) && BigInt(value) !== 0n,
    "INVALID_IDENTITY", `${label} must be a nonzero 32-byte hash`);
  return value.toLowerCase() as Hex;
}

function normalizeKey(key: ArcV4PoolKey): ArcV4PoolKey & { currency0: Hex; currency1: Hex; hooks: Hex } {
  requireValue(key && typeof key === "object", "INVALID_REGISTRY_ENTRY", "An explicit own-registry pool key is required");
  const currency0 = address(key.currency0, "currency0");
  const currency1 = address(key.currency1, "currency1");
  const hooks = address(key.hooks, "hooks");
  requireValue(currency0 !== ZERO_ADDRESS && BigInt(currency0) < BigInt(currency1),
    "INVALID_POOL_KEY", "Currencies must be non-native, distinct and sorted");
  requireValue(key.fee === 10000 && key.tickSpacing === 200, "INVALID_POOL_KEY", "Candidate pool requires fee 10000 and tick spacing 200");
  requireValue((BigInt(hooks) & 0x3fffn) === 0x2044n, "INVALID_POOL_KEY", "Candidate hook permission bits must be 0x2044");
  return { currency0, currency1, fee: 10000, tickSpacing: 200, hooks };
}

/** Solidity keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)). */
export function computeArcV4PoolId(key: ArcV4PoolKey): Hex {
  const normalized = normalizeKey(key);
  return keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [normalized.currency0, normalized.currency1, normalized.fee, normalized.tickSpacing, normalized.hooks],
  ));
}

function normalizeEntry(entry: ArcV4RegistryEntry): Readonly<ArcV4RegistryEntry> {
  const key = normalizeKey(entry);
  const poolManager = address(entry.poolManager, "poolManager");
  const token = address(entry.token, "token");
  const quote = address(entry.quote, "quote");
  requireValue(entry.chainId === ARC_V4_CHAIN_ID && poolManager === ARC_V4_POOL_MANAGER,
    "INVALID_REGISTRY_ENTRY", "Registry entry must use canonical Arc mainnet PoolManager");
  requireValue(quote === ARC_V4_USDC && entry.quoteDecimals === 6 && entry.tokenDecimals === 18,
    "INVALID_REGISTRY_ENTRY", "Candidate supports only token18/ERC20 Arc USDC6; no native or wrapper fallback");
  requireValue(token !== quote && token !== ZERO_ADDRESS
    && ((token === key.currency0 && quote === key.currency1) || (token === key.currency1 && quote === key.currency0)),
    "INVALID_REGISTRY_ENTRY", "Registry token/quote do not match the pool currencies");
  const poolId = hash(entry.poolId, "poolId");
  requireValue(poolId === computeArcV4PoolId(key), "POOL_ID_MISMATCH", "Registry poolId does not hash to its complete PoolKey");
  return Object.freeze({ ...key, chainId: 5042, poolManager, token, quote, tokenDecimals: 18, quoteDecimals: 6, poolId });
}

function quantity(value: unknown, label: string): bigint {
  let result: bigint;
  if (typeof value === "bigint") result = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) result = BigInt(value);
  else {
    requireValue(typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value),
      "INVALID_IDENTITY", `${label} must be an exact RPC quantity or safe integer`);
    result = BigInt(value);
  }
  requireValue(result >= 0n && result <= MAX_U64, "INVALID_IDENTITY", `${label} is outside uint64`);
  return result;
}

function unsignedWord(word: string, bits: bigint, label: string): bigint {
  const value = BigInt(`0x${word}`);
  requireValue(value < (1n << bits), "INVALID_ABI_WORD", `${label} has nonzero padding or exceeds uint${bits}`);
  return value;
}

function signedWord(word: string, bits: bigint, label: string): bigint {
  const raw = BigInt(`0x${word}`);
  const value = raw >= (1n << 255n) ? raw - U256 : raw;
  const half = 1n << (bits - 1n);
  requireValue(value >= -half && value < half, "INVALID_ABI_WORD", `${label} must be a canonically sign-extended int${bits}`);
  return value;
}

function precision(value: number): number {
  requireValue(Number.isInteger(value) && value >= 0 && value <= 80, "INVALID_PRECISION", "Price precision must be an integer between 0 and 80");
  return value;
}

/** Exact finite formatting for base-unit integers; never uses floating-point amounts. */
export function formatArcV4Units(value: bigint, decimals: number): string {
  requireValue(typeof value === "bigint", "INVALID_AMOUNT", "Amount must be a bigint");
  requireValue(Number.isInteger(decimals) && decimals >= 0 && decimals <= 18, "INVALID_PRECISION", "Amount decimals must be between 0 and 18");
  const sign = value < 0n ? "-" : "";
  const absolute = value < 0n ? -value : value;
  if (decimals === 0) return `${sign}${absolute}`;
  const scale = 10n ** BigInt(decimals);
  const fraction = (absolute % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${sign}${absolute / scale}${fraction ? `.${fraction}` : ""}`;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function spotPrice(sqrtPriceX96: bigint, tokenIsCurrency0: boolean, fractionalDigits: number): ArcV4Price {
  requireValue(sqrtPriceX96 >= ARC_V4_MIN_SQRT_PRICE && sqrtPriceX96 < ARC_V4_MAX_SQRT_PRICE,
    "INVALID_PRICE", "sqrtPriceX96 is outside the canonical [MIN, MAX) interval");
  const square = sqrtPriceX96 * sqrtPriceX96;
  // Human USDC/token = raw quote/token * 10^18 / 10^6 for BOTH orderings.
  let numerator = (tokenIsCurrency0 ? square : Q192) * 10n ** 18n;
  let denominator = (tokenIsCurrency0 ? Q192 : square) * 10n ** 6n;
  const divisor = gcd(numerator, denominator);
  numerator /= divisor;
  denominator /= divisor;
  const factor = 10n ** BigInt(fractionalDigits);
  const scaled = numerator * factor;
  const rounded = scaled / denominator;
  const fraction = fractionalDigits === 0 ? "" : (rounded % factor).toString().padStart(fractionalDigits, "0").replace(/0+$/, "");
  return Object.freeze({ quotePerToken: `${rounded / factor}${fraction ? `.${fraction}` : ""}`,
    numerator: numerator.toString(), denominator: denominator.toString(), fractionalDigits,
    rounding: "down", truncated: scaled % denominator !== 0n });
}

/** Validates the complete registry entry before interpreting its price orientation. */
export function arcV4SpotPrice(entry: ArcV4RegistryEntry, sqrtPriceX96: bigint, fractionalDigits = 30): ArcV4Price {
  const normalized = normalizeEntry(entry);
  requireValue(typeof sqrtPriceX96 === "bigint", "INVALID_PRICE", "sqrtPriceX96 must be a bigint");
  return spotPrice(sqrtPriceX96, normalized.token === normalized.currency0, precision(fractionalDigits));
}

function decode(log: unknown, entry: Readonly<ArcV4RegistryEntry>, fractionalDigits: number): ArcV4SwapEvent | null {
  requireValue(log !== null && typeof log === "object" && !Array.isArray(log), "INVALID_LOG", "Log must be an object");
  const raw = log as Record<string, unknown>;
  // Scope emitter FIRST. Arbitrary lookalike events at another contract are never indexed.
  if (address(raw.address, "log emitter") !== entry.poolManager) return null;
  requireValue(Array.isArray(raw.topics), "INVALID_LOG", "Log topics must be an array");
  if (typeof raw.topics[0] !== "string" || raw.topics[0].toLowerCase() !== ARC_V4_SWAP_TOPIC) return null;
  // Scope the expected OWN registry pool before inspecting unrelated Swap payloads.
  requireValue(typeof raw.topics[1] === "string" && WORD.test(raw.topics[1]), "INVALID_LOG", "Swap poolId topic must be bytes32");
  if (raw.topics[1].toLowerCase() !== entry.poolId) return null;
  requireValue(raw.topics.length === 3 && typeof raw.topics[2] === "string" && WORD.test(raw.topics[2]),
    "INVALID_LOG", "Canonical Swap requires indexed id AND sender (three topics)");
  const sender = unsignedWord(raw.topics[2].slice(2), 160n, "senderRouter");
  requireValue(sender !== 0n, "INVALID_LOG", "senderRouter cannot be zero");
  const senderRouter = `0x${sender.toString(16).padStart(40, "0")}`;
  requireValue(typeof raw.data === "string" && /^0x[0-9a-fA-F]{384}$/.test(raw.data),
    "INVALID_LOG", "Canonical Swap data must contain exactly six ABI words");
  const word = (index: number) => (raw.data as string).slice(2 + index * 64, 2 + (index + 1) * 64);
  const amount0 = signedWord(word(0), 128n, "amount0");
  const amount1 = signedWord(word(1), 128n, "amount1");
  requireValue(amount0 !== 0n && amount1 !== 0n && (amount0 > 0n) !== (amount1 > 0n),
    "INVALID_LEGS", "A counted swap must have nonzero, opposite-sign pool legs");
  const sqrtPriceX96 = unsignedWord(word(2), 160n, "sqrtPriceX96");
  const liquidity = unsignedWord(word(3), 128n, "liquidity");
  const tick = signedWord(word(4), 24n, "tick");
  requireValue(tick >= -887272n && tick <= 887272n, "INVALID_TICK", "tick exceeds canonical TickMath bounds");
  const fee = unsignedWord(word(5), 24n, "fee");
  requireValue(fee >= 10000n && fee <= 1_000_000n, "INVALID_FEE", "Swap fee is outside candidate LP/canonical swap fee bounds");
  const price = spotPrice(sqrtPriceX96, entry.token === entry.currency0, fractionalDigits);
  const blockNumber = quantity(raw.blockNumber, "blockNumber").toString();
  const transactionIndex = quantity(raw.transactionIndex, "transactionIndex").toString();
  const logIndex = quantity(raw.logIndex, "logIndex").toString();
  const blockHash = hash(raw.blockHash, "blockHash");
  const transactionHash = hash(raw.transactionHash, "transactionHash");
  requireValue(typeof raw.removed === "boolean", "INVALID_IDENTITY", "Confirmed log must explicitly state removed status");
  const tokenDelta = entry.token === entry.currency0 ? amount0 : amount1;
  const quoteDelta = entry.token === entry.currency0 ? amount1 : amount0;
  const tokenAbsolute = tokenDelta < 0n ? -tokenDelta : tokenDelta;
  const quoteAbsolute = quoteDelta < 0n ? -quoteDelta : quoteDelta;
  return Object.freeze({
    eventId: `${entry.chainId}:${entry.poolManager}:${entry.poolId}:${blockHash}:${transactionHash}:${logIndex}`,
    chainId: 5042, poolManager: entry.poolManager, poolId: entry.poolId,
    blockNumber, blockHash, transactionHash, transactionIndex, logIndex, removed: raw.removed,
    senderRouter, side: tokenDelta > 0n ? "buy" : "sell", token: entry.token, quote: entry.quote,
    tokenDecimals: 18, quoteDecimals: 6, amountBasis: "gross-pool-delta-before-afterSwap-hook",
    amount0Raw: amount0.toString(), amount1Raw: amount1.toString(), tokenDeltaRaw: tokenDelta.toString(),
    quoteDeltaRaw: quoteDelta.toString(), grossTokenRaw: tokenAbsolute.toString(), grossQuoteRaw: quoteAbsolute.toString(),
    grossTokenAmount: formatArcV4Units(tokenAbsolute, 18), grossQuoteAmount: formatArcV4Units(quoteAbsolute, 6),
    sqrtPriceX96: sqrtPriceX96.toString(), liquidity: liquidity.toString(), tick: tick.toString(),
    swapFeePips: fee.toString(), spotPrice: price,
  });
}

function index(logs: readonly unknown[], entry: Readonly<ArcV4RegistryEntry>, fractionalDigits: number): ArcV4SwapIndex {
  requireValue(Array.isArray(logs) && logs.length <= ARC_V4_MAX_LOGS, "INVALID_LOG_WINDOW", `Provide at most ${ARC_V4_MAX_LOGS} logs per canonical window`);
  const records = new Map<string, { event: ArcV4SwapEvent; fingerprint: string }>();
  let ignoredCount = 0;
  let duplicateCount = 0;
  for (const log of logs) {
    const event = decode(log, entry, fractionalDigits);
    if (!event) { ignoredCount++; continue; }
    const fingerprint = JSON.stringify({ ...event, removed: false });
    const previous = records.get(event.eventId);
    if (previous) {
      requireValue(previous.fingerprint === fingerprint, "CONFLICTING_EVENT", "Same log identity has conflicting event content");
      duplicateCount++;
      // Removal wins regardless of provider delivery order; duplicates cannot resurrect it.
      if (event.removed) records.set(event.eventId, { event, fingerprint });
    } else records.set(event.eventId, { event, fingerprint });
  }
  const swaps: ArcV4SwapEvent[] = [];
  const removedEventIds: string[] = [];
  const blocks = new Map<string, string>();
  const blockNumbers = new Map<string, string>();
  const transactions = new Map<string, string>();
  const transactionSlots = new Map<string, string>();
  const slots = new Set<string>();
  let buyToken = 0n; let buyQuote = 0n; let sellToken = 0n; let sellQuote = 0n;
  for (const { event } of records.values()) {
    if (event.removed) { removedEventIds.push(event.eventId); continue; }
    requireValue(!blocks.has(event.blockNumber) || blocks.get(event.blockNumber) === event.blockHash,
      "CONFLICTING_FORK", "Multiple active block hashes at one height; replay removals or rebuild the canonical window");
    requireValue(!blockNumbers.has(event.blockHash) || blockNumbers.get(event.blockHash) === event.blockNumber,
      "CONFLICTING_EVENT", "Same block hash appears at different heights");
    const transactionSlot = `${event.blockHash}:${event.transactionIndex}`;
    requireValue(!transactions.has(event.transactionHash) || transactions.get(event.transactionHash) === transactionSlot,
      "CONFLICTING_FORK", "Transaction appears in multiple active block/index positions; canonicality is unresolved");
    requireValue(!transactionSlots.has(transactionSlot) || transactionSlots.get(transactionSlot) === event.transactionHash,
      "CONFLICTING_EVENT", "Block transaction index is claimed by different transaction hashes");
    const slot = `${event.blockHash}:${event.logIndex}`;
    requireValue(!slots.has(slot), "CONFLICTING_EVENT", "Block log index is claimed by different transactions");
    blocks.set(event.blockNumber, event.blockHash);
    blockNumbers.set(event.blockHash, event.blockNumber);
    transactions.set(event.transactionHash, transactionSlot);
    transactionSlots.set(transactionSlot, event.transactionHash);
    slots.add(slot);
    swaps.push(event);
    if (event.side === "buy") { buyToken += BigInt(event.grossTokenRaw); buyQuote += BigInt(event.grossQuoteRaw); }
    else { sellToken += BigInt(event.grossTokenRaw); sellQuote += BigInt(event.grossQuoteRaw); }
  }
  swaps.sort((a, b) => {
    for (const key of ["blockNumber", "transactionIndex", "logIndex"] as const) {
      if (BigInt(a[key]) < BigInt(b[key])) return -1;
      if (BigInt(a[key]) > BigInt(b[key])) return 1;
    }
    return 0;
  });
  return Object.freeze({ swaps: Object.freeze(swaps), removedEventIds: Object.freeze(removedEventIds.sort()),
    ignoredCount, duplicateCount, eventCount: swaps.length,
    grossVolume: Object.freeze({ tokenRaw: (buyToken + sellToken).toString(), quoteRaw: (buyQuote + sellQuote).toString(),
      buyTokenRaw: buyToken.toString(), buyQuoteRaw: buyQuote.toString(), sellTokenRaw: sellToken.toString(), sellQuoteRaw: sellQuote.toString() }),
  });
}

/** decode returns null for other emitters/pools/events; malformed matching swaps throw.
 * index consumes a complete raw-log window, not an additive counter. Keep removed
 * tombstones when replaying incremental logs, or rebuild from a verified canonical range.
 * An RPC without removed notifications requires caller-side block-hash reconciliation;
 * no pure decoder can prove chain canonicality, registry ownership or finality itself.
 */
export function createArcV4EventDecoder(entry: ArcV4RegistryEntry, options: { fractionalDigits?: number } = {}) {
  const normalized = normalizeEntry(entry);
  const fractionalDigits = precision(options.fractionalDigits ?? 30);
  return Object.freeze({
    entry: normalized,
    decode: (log: unknown) => decode(log, normalized, fractionalDigits),
    index: (logs: readonly unknown[]) => index(logs, normalized, fractionalDigits),
  });
}
