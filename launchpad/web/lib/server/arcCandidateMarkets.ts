import { encodeAbiParameters, encodePacked, keccak256, parseAbi, stringToHex, type Hex } from "viem";
import {
  ARC_V4_CHAIN_ID, ARC_V4_POOL_MANAGER, ARC_V4_USDC, ARC_V4_SWAP_TOPIC,
  computeArcV4PoolId, createArcV4EventDecoder, arcV4SpotPrice, formatArcV4Units,
  type ArcV4RegistryEntry, type ArcV4SwapIndex,
} from "./arcV4Events";

/** Read-only index fragments, not a launch authorization or a full-history index.
 * A future production caller must supply a reviewed OWN deployment manifest from
 * trusted server code. Never construct it from request parameters or a token directory.
 * Per-launch runtime pins include their deployed immutable values; unknown launches
 * fail closed until their own deployment evidence is reviewed. No RPC is instantiated
 * here; the only real HTTP handler currently supplies deployment:null.
 */
export const ARC_MARKET_MAX_BLOCKS = 128n;
export const ARC_MARKET_MAX_ROWS = 4_000;
export const ARC_MARKET_MAX_MARKETS = 20;
export const ARC_CREATED_TOPIC = keccak256(stringToHex("TokenCreated(address,address,bytes32,address,address,address,address,uint16,uint16)"));
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const MAX_U256 = (1n << 256n) - 1n;
const READ_ABI = parseAbi([
  "function launches(address token) view returns (address creator,address market,address hook,address vault,bytes32 poolId)",
  "function poolManager() view returns (address)", "function quote() view returns (address)",
  "function platform() view returns (address)", "function platformBps() view returns (uint16)",
  "function token() view returns (address)", "function vault() view returns (address)",
  "function hook() view returns (address)", "function hooks() view returns (address)",
  "function market() view returns (address)", "function locker() view returns (address)",
  "function controller() view returns (address)", "function creator() view returns (address)",
  "function poolId() view returns (bytes32)", "function seeded() view returns (bool)",
  "function openingUsed() view returns (bool)", "function initialized() view returns (bool)",
  "function buyTaxBps() view returns (uint16)", "function sellTaxBps() view returns (uint16)",
  "function name() view returns (string)", "function symbol() view returns (string)",
  "function decimals() view returns (uint8)", "function liquidity() view returns (uint128)",
  "function tickLower() view returns (int24)", "function tickUpper() view returns (int24)",
  "function poolKey() view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))",
  "function claimable(address asset,address account) view returns (uint256)",
  "function totalLiability(address asset) view returns (uint256)",
  "function balanceOf(address owner,uint256 id) view returns (uint256)",
  "function extsload(bytes32 slot) view returns (bytes32)",
]);

export interface ArcCodePin { address: string; runtimeHash: string }
export interface ArcCandidateManifest {
  schemaVersion: 1;
  ownership: "reviewed-own-deployment";
  chainId: 5042;
  factory: ArcCodePin & { deploymentBlock: bigint; deploymentBlockHash: string };
  poolManager: ArcCodePin;
  quote: ArcCodePin;
  platform: string;
  platformBps: number;
  /** Exact deployed code hashes: token, market, hook and vault per own token. */
  launches: readonly { token: string; tokenRuntimeHash: string; marketRuntimeHash: string; hookRuntimeHash: string; vaultRuntimeHash: string }[];
}

export interface ArcCandidateReadClient {
  getChainId(options: { signal: AbortSignal }): Promise<unknown>;
  getBlock(options: { blockNumber?: bigint; blockTag?: "latest"; signal: AbortSignal }): Promise<unknown>;
  getBytecode(options: { address: Hex; blockNumber: bigint; signal: AbortSignal }): Promise<unknown>;
  getLogs(options: { address: Hex; topics: readonly Hex[]; fromBlock: bigint; toBlock: bigint; signal: AbortSignal }): Promise<unknown>;
  readContract(options: { address: Hex; abi: typeof READ_ABI; functionName: string; args: readonly unknown[]; blockNumber: bigint; signal: AbortSignal }): Promise<unknown>;
}

export type ArcCandidateSource = { kind: "not-deployed"; deployment: null }
  | { kind: "reviewed-own-deployment" | "fixture"; manifest: ArcCandidateManifest; client: ArcCandidateReadClient };

export interface ArcCandidateClaimSnapshot {
  asset: string; decimals: 18 | 6;
  creator: { account: string; raw: string; amount: string };
  platform: { account: string; raw: string; amount: string };
  totalLiabilityRaw: string; totalLiabilityAmount: string; backingRaw: string; backingAmount: string;
  /** Same creator/platform is one account; do not sum its credit twice. */
  sameRecipient: boolean;
}

export interface ArcCandidateMarket {
  token: string; name: string; symbol: string; creator: string; market: string; hook: string; vault: string;
  poolId: string; buyTaxBps: number; sellTaxBps: number; createdBlock: string; creationTransaction: string;
  registry: ArcV4RegistryEntry;
  claims: { token: ArcCandidateClaimSnapshot; quote: ArcCandidateClaimSnapshot };
  pool: { sqrtPriceX96: string; tick: string; lpFeePips: string; protocolFeePacked: string;
    activeLiquidityRaw: string; permanentPositionLiquidityRaw: string; spotPrice: ReturnType<typeof arcV4SpotPrice> };
  swaps: ArcV4SwapIndex;
}

const COMMON = Object.freeze({ chainId: 5042 as const, writeEnabled: false as const, deploymentApproved: false as const,
  amountBasis: "gross-pool-delta-before-afterSwap-hook" as const });
export type ArcCandidateMarketsResult = typeof COMMON & (
  { status: "not-deployed"; deployment: null; markets: readonly []; reason: string }
  | { status: "unavailable"; markets: readonly []; error: { code: string; message: string } }
  | { status: "verified-read-only" | "fixture"; factory: string; markets: readonly ArcCandidateMarket[];
      pinnedBlock: { number: string; hash: string; timestamp: string };
      window: { fromBlock: string; toBlock: string; nextFromBlock: string | null; completeThroughPinnedHead: boolean;
        coverage: "creation-and-swap-window-only-not-full-history"; finality: "canonical-rpc-observation-not-finality-proof" };
      duplicateCreationCount: number }
);

class MarketReadError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
function requireValue(value: unknown, code: string, message: string): asserts value {
  if (!value) throw new MarketReadError(code, message);
}
function address(value: unknown): Hex {
  requireValue(typeof value === "string" && ADDRESS.test(value) && BigInt(value) !== 0n, "INVALID_IDENTITY", "Invalid contract or account identity");
  return value.toLowerCase() as Hex;
}
function hash(value: unknown, allowZero = false): Hex {
  requireValue(typeof value === "string" && HASH.test(value) && (allowZero || BigInt(value) !== 0n), "INVALID_IDENTITY", "Invalid block or code identity");
  return value.toLowerCase() as Hex;
}
function uint(value: unknown, bits = 256): bigint {
  requireValue(typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value))
    || (typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)), "INVALID_VALUE", "Expected an exact unsigned value");
  const result = BigInt(value as bigint | number | string);
  requireValue(result >= 0n && result < (1n << BigInt(bits)), "INVALID_VALUE", "Unsigned value exceeds its declared range");
  return result;
}
function signedTick(value: unknown): bigint {
  requireValue(typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value)), "INVALID_VALUE", "Invalid tick value");
  const result = BigInt(value as bigint | number);
  requireValue(result >= -887272n && result <= 887272n, "INVALID_VALUE", "Tick exceeds canonical bounds");
  return result;
}
function object(value: unknown): Record<string, unknown> {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value), "INVALID_VALUE", "Malformed read response");
  return value as Record<string, unknown>;
}
function equal(actual: unknown, expected: string | bigint | boolean) {
  let matches: boolean;
  if (typeof expected === "boolean") matches = actual === expected;
  else if (typeof expected === "bigint") matches = uint(actual) === expected;
  else matches = typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
  requireValue(matches, "GETTER_MISMATCH", "On-chain getters do not match the own deployment registry");
}
function label(value: unknown, maxBytes: number): string {
  requireValue(typeof value === "string" && value.trim().length > 0 && new TextEncoder().encode(value).length <= maxBytes
    && !/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(value), "INVALID_METADATA", "Token metadata is malformed or exceeds display limits");
  return value;
}
function block(value: unknown) {
  const raw = object(value);
  return { number: uint(raw.number, 64), timestamp: uint(raw.timestamp, 64), hash: hash(raw.hash), parentHash: hash(raw.parentHash, true) };
}
async function boundedMap<T, R>(items: readonly T[], limit: number, operation: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      result[index] = await operation(items[index]);
    }
  }));
  return result;
}
type Header = ReturnType<typeof block>;
type Creation = { token: Hex; creator: Hex; poolId: Hex; market: Hex; hook: Hex; vault: Hex; quote: Hex;
  buyTaxBps: number; sellTaxBps: number; blockNumber: bigint; blockHash: Hex; transactionHash: Hex; transactionIndex: bigint; logIndex: bigint; id: string };

function creation(log: unknown, factory: Hex, from: bigint, to: bigint): Creation {
  const raw = object(log);
  requireValue(address(raw.address) === factory, "WRONG_FACTORY", "A registry event came from a different factory");
  requireValue(Array.isArray(raw.topics) && raw.topics.length === 4 && raw.topics[0] === ARC_CREATED_TOPIC
    && typeof raw.data === "string" && /^0x[0-9a-fA-F]{384}$/.test(raw.data), "INVALID_REGISTRY_EVENT", "Invalid TokenCreated event encoding");
  const topic = raw.topics as unknown[];
  const wordAddress = (word: unknown): Hex => {
    const numeric = BigInt(hash(word));
    requireValue(numeric < 1n << 160n, "INVALID_REGISTRY_EVENT", "Noncanonical address padding");
    return address(`0x${numeric.toString(16).padStart(40, "0")}`);
  };
  const word = (i: number) => `0x${(raw.data as string).slice(2 + i * 64, 66 + i * 64)}`;
  const buy = BigInt(word(4)); const sell = BigInt(word(5));
  requireValue(buy <= 1000n && sell <= 1000n, "INVALID_REGISTRY_EVENT", "Unsupported launch tax configuration");
  const number = uint(raw.blockNumber, 64);
  requireValue(number >= from && number <= to, "OUT_OF_WINDOW", "Registry event lies outside the requested canonical window");
  requireValue(raw.removed === false, "REORG", "A removed registry event requires rebuilding the canonical window");
  const blockHash = hash(raw.blockHash); const transactionHash = hash(raw.transactionHash);
  const logIndex = uint(raw.logIndex, 64);
  return { token: wordAddress(topic[1]), creator: wordAddress(topic[2]), poolId: hash(topic[3]),
    market: wordAddress(word(0)), hook: wordAddress(word(1)), vault: wordAddress(word(2)), quote: wordAddress(word(3)),
    buyTaxBps: Number(buy), sellTaxBps: Number(sell), blockNumber: number, blockHash, transactionHash,
    transactionIndex: uint(raw.transactionIndex, 64), logIndex, id: `${blockHash}:${transactionHash}:${logIndex}` };
}

export async function loadArcCandidateMarkets(input: {
  source: ArcCandidateSource; nowSeconds?: bigint; fromBlock?: bigint; toBlock?: bigint;
}): Promise<ArcCandidateMarketsResult> {
  if (input.source.kind === "not-deployed") return { ...COMMON, status: "not-deployed", deployment: null, markets: [],
    reason: "No reviewed own Arc mainnet factory is deployed. This endpoint does not adopt third-party markets." };
  const abort = new AbortController();
  try {
    requireValue(input.source.kind === "reviewed-own-deployment" || input.source.kind === "fixture",
      "INVALID_MANIFEST", "An explicit own deployment source is required");
    const { manifest, client } = input.source;
    requireValue(manifest?.schemaVersion === 1 && manifest.ownership === "reviewed-own-deployment" && manifest.chainId === ARC_V4_CHAIN_ID,
      "INVALID_MANIFEST", "A reviewed own Arc deployment manifest is required");
    const factory = address(manifest.factory.address);
    requireValue(address(manifest.poolManager.address) === ARC_V4_POOL_MANAGER && address(manifest.quote.address) === ARC_V4_USDC
      && factory !== ARC_V4_POOL_MANAGER && factory !== ARC_V4_USDC,
      "INVALID_MANIFEST", "Manifest does not identify the supported Arc deployment");
    const platform = address(manifest.platform);
    requireValue(Number.isInteger(manifest.platformBps) && manifest.platformBps >= 0 && manifest.platformBps <= 2000,
      "INVALID_MANIFEST", "Unsupported platform policy");
    const deploymentBlock = uint(manifest.factory.deploymentBlock, 64);
    const deploymentHash = hash(manifest.factory.deploymentBlockHash);
    requireValue(Array.isArray(manifest.launches) && manifest.launches.length <= 10_000, "INVALID_MANIFEST", "Manifest launch evidence exceeds its bound");
    const pins = new Map<string, ArcCandidateManifest["launches"][number]>();
    for (const pin of manifest.launches) {
      const token = address(pin.token);
      requireValue(!pins.has(token), "INVALID_MANIFEST", "Duplicate token runtime evidence");
      for (const field of ["tokenRuntimeHash", "marketRuntimeHash", "hookRuntimeHash", "vaultRuntimeHash"] as const) hash(pin[field]);
      pins.set(token, pin);
    }
    const deadline = Date.now() + 25_000;
    async function read<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      requireValue(!abort.signal.aborted && Date.now() < deadline, "READ_TIMEOUT", "The bounded read window timed out");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([operation(abort.signal), new Promise<never>((_, reject) => {
          timer = setTimeout(() => { abort.abort(); reject(new MarketReadError("READ_TIMEOUT", "The bounded read window timed out")); }, Math.min(5000, deadline - Date.now()));
        })]);
      } finally { if (timer) clearTimeout(timer); }
    }
    requireValue(uint(await read((signal) => client.getChainId({ signal }))) === 5042n,
      "CHAIN_MISMATCH", "Read client is not on Arc mainnet");
    const head = block(await read((signal) => client.getBlock({ blockTag: "latest", signal })));
    const now = input.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
    requireValue(typeof now === "bigint" && head.timestamp <= now + 30n && now - head.timestamp <= 180n,
      "STALE_HEAD", "Arc's pinned head is stale or has an invalid timestamp");
    requireValue(head.number >= deploymentBlock, "INVALID_WINDOW", "Deployment lies beyond the pinned head");
    const from = input.fromBlock === undefined ? deploymentBlock : uint(input.fromBlock, 64);
    const to = input.toBlock === undefined ? (from + ARC_MARKET_MAX_BLOCKS - 1n < head.number ? from + ARC_MARKET_MAX_BLOCKS - 1n : head.number) : uint(input.toBlock, 64);
    requireValue(from >= deploymentBlock && to >= from && to <= head.number && to - from < ARC_MARKET_MAX_BLOCKS,
      "INVALID_WINDOW", "Choose a bounded range within the own deployment and pinned head");
    const headers = new Map<bigint, Header>();
    async function header(number: bigint) {
      if (!headers.has(number)) {
        const got = block(await read((signal) => client.getBlock({ blockNumber: number, signal })));
        requireValue(got.number === number, "REORG", "Provider returned a different block height");
        headers.set(number, got);
      }
      return headers.get(number)!;
    }
    requireValue((await header(deploymentBlock)).hash === deploymentHash, "DEPLOYMENT_HASH_MISMATCH", "Own deployment block no longer matches its reviewed evidence");
    let previous = from > deploymentBlock ? await header(from - 1n) : undefined;
    const heights: bigint[] = [];
    for (let number = from; number <= to; number++) heights.push(number);
    await boundedMap(heights, 6, header);
    for (let number = from; number <= to; number++) {
      const current = await header(number);
      requireValue(!previous || (current.parentHash === previous.hash && current.timestamp >= previous.timestamp), "REORG", "Block parent continuity failed");
      previous = current;
    }
    async function code(contract: string, expectedHash: string) {
      const bytes = await read((signal) => client.getBytecode({ address: address(contract), blockNumber: head.number, signal }));
      requireValue(typeof bytes === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(bytes) && bytes.length <= 49_154
        && keccak256(bytes as Hex) === hash(expectedHash), "CODE_HASH_MISMATCH", "Deployed runtime differs from reviewed own deployment evidence");
    }
    const getter = (contract: string, functionName: string, args: readonly unknown[] = []) => read((signal) => client.readContract({
      address: address(contract), abi: READ_ABI, functionName, args, blockNumber: head.number, signal,
    }));
    await Promise.all([code(factory, manifest.factory.runtimeHash), code(ARC_V4_POOL_MANAGER, manifest.poolManager.runtimeHash), code(ARC_V4_USDC, manifest.quote.runtimeHash)]);
    for (const [name, expected] of [["poolManager", ARC_V4_POOL_MANAGER], ["quote", ARC_V4_USDC], ["platform", platform], ["platformBps", BigInt(manifest.platformBps)]] as const) equal(await getter(factory, name), expected);
    equal(await getter(ARC_V4_USDC, "decimals"), 6n);
    const rawCreations = await read((signal) => client.getLogs({ address: factory, topics: [ARC_CREATED_TOPIC], fromBlock: from, toBlock: to, signal }));
    requireValue(Array.isArray(rawCreations) && rawCreations.length <= ARC_MARKET_MAX_ROWS, "ROW_LIMIT", "Registry response exceeds its row bound");
    let rows = rawCreations.length; let duplicates = 0;
    const creations = new Map<string, Creation>(); const identities = new Map<string, string>();
    const slots = new Map<string, string>();
    for (const raw of rawCreations) {
      const event = creation(raw, factory, from, to);
      requireValue((await header(event.blockNumber)).hash === event.blockHash, "REORG", "Registry log does not belong to the canonical block");
      const fingerprint = JSON.stringify(event, (_, value) => typeof value === "bigint" ? value.toString() : value);
      if (identities.has(event.id)) {
        requireValue(identities.get(event.id) === fingerprint, "REGISTRY_CONFLICT", "Conflicting duplicate registry event");
        duplicates++; continue;
      }
      const slot = `${event.blockHash}:${event.logIndex}`;
      requireValue(!creations.has(event.token) && !slots.has(slot), "REGISTRY_CONFLICT", "Registry token or log slot has conflicting identities");
      identities.set(event.id, fingerprint); slots.set(slot, event.id); creations.set(event.token, event);
    }
    requireValue(creations.size <= ARC_MARKET_MAX_MARKETS, "MARKET_LIMIT", "Registry window contains too many markets");
    const markets: ArcCandidateMarket[] = [];
    for (const event of [...creations.values()].sort((a, b) => a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex < b.logIndex ? -1 : 1)) {
      const pin = pins.get(event.token);
      requireValue(pin, "UNREVIEWED_LAUNCH", "Own launch runtime evidence has not been reviewed");
      requireValue(event.quote === ARC_V4_USDC && new Set([event.token, event.market, event.hook, event.vault, factory, ARC_V4_USDC, ARC_V4_POOL_MANAGER]).size === 7,
        "REGISTRY_CONFLICT", "Invalid or overlapping launch component identities");
      const registryTuple = await getter(factory, "launches", [event.token]);
      requireValue(Array.isArray(registryTuple) && registryTuple.length === 5, "GETTER_MISMATCH", "Malformed own factory registry getter");
      [event.creator, event.market, event.hook, event.vault, event.poolId].forEach((expected, index) => equal(registryTuple[index], expected));
      await Promise.all([code(event.token, pin.tokenRuntimeHash), code(event.market, pin.marketRuntimeHash), code(event.hook, pin.hookRuntimeHash), code(event.vault, pin.vaultRuntimeHash)]);
      const key = object(await getter(event.market, "poolKey"));
      const registry: ArcV4RegistryEntry = { currency0: address(key.currency0), currency1: address(key.currency1), fee: 10000,
        tickSpacing: 200, hooks: address(key.hooks), chainId: 5042, poolManager: ARC_V4_POOL_MANAGER,
        poolId: event.poolId, token: event.token, tokenDecimals: 18, quote: ARC_V4_USDC, quoteDecimals: 6 };
      requireValue(uint(key.fee) === 10000n && uint(key.tickSpacing) === 200n && registry.hooks === event.hook
        && computeArcV4PoolId(registry) === event.poolId, "POOL_MISMATCH", "Market PoolKey differs from its own registry identity");
      const decoder = createArcV4EventDecoder(registry);
      const checks: [string, string, string | bigint | boolean][] = [
        [event.token, "decimals", 18n], [event.market, "poolId", event.poolId], [event.market, "token", event.token],
        [event.market, "quote", ARC_V4_USDC], [event.market, "hook", event.hook], [event.market, "vault", event.vault],
        [event.market, "poolManager", ARC_V4_POOL_MANAGER], [event.market, "controller", factory], [event.market, "seeded", true], [event.market, "openingUsed", true],
        [event.hook, "token", event.token], [event.hook, "quote", ARC_V4_USDC], [event.hook, "vault", event.vault],
        [event.hook, "market", event.market], [event.hook, "controller", factory], [event.hook, "poolManager", ARC_V4_POOL_MANAGER],
        [event.hook, "poolId", event.poolId], [event.hook, "initialized", true], [event.hook, "buyTaxBps", BigInt(event.buyTaxBps)], [event.hook, "sellTaxBps", BigInt(event.sellTaxBps)],
        [event.vault, "creator", event.creator], [event.vault, "platform", platform], [event.vault, "platformBps", BigInt(manifest.platformBps)],
        [event.vault, "token", event.token], [event.vault, "quote", ARC_V4_USDC], [event.vault, "controller", factory],
        [event.vault, "poolManager", ARC_V4_POOL_MANAGER], [event.vault, "hook", event.hook], [event.vault, "locker", event.market],
      ];
      await boundedMap(checks, 6, async ([contract, name, expected]) => equal(await getter(contract, name), expected));
      const name = label(await getter(event.token, "name"), 64); const symbol = label(await getter(event.token, "symbol"), 12);
      async function claims(asset: string, decimals: 18 | 6): Promise<ArcCandidateClaimSnapshot> {
        const [creatorRaw, platformRaw, liability, backing] = await Promise.all([
          getter(event.vault, "claimable", [asset, event.creator]), getter(event.vault, "claimable", [asset, platform]),
          getter(event.vault, "totalLiability", [asset]), getter(ARC_V4_POOL_MANAGER, "balanceOf", [event.vault, BigInt(asset)]),
        ]).then((values) => values.map((value) => uint(value)));
        const same = event.creator === platform;
        requireValue((same ? creatorRaw === platformRaw && creatorRaw === liability : creatorRaw + platformRaw === liability)
          && backing >= liability, "CLAIM_BACKING_MISMATCH", "Public fee credits do not reconcile with liability and PoolManager backing");
        return { asset, decimals, creator: { account: event.creator, raw: creatorRaw.toString(), amount: formatArcV4Units(creatorRaw, decimals) },
          platform: { account: platform, raw: platformRaw.toString(), amount: formatArcV4Units(platformRaw, decimals) },
          totalLiabilityRaw: liability.toString(), totalLiabilityAmount: formatArcV4Units(liability, decimals),
          backingRaw: backing.toString(), backingAmount: formatArcV4Units(backing, decimals), sameRecipient: same };
      }
      const [tokenClaims, quoteClaims] = await Promise.all([claims(event.token, 18), claims(ARC_V4_USDC, 6)]);
      const poolSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [event.poolId, 6n]));
      const slot = BigInt(hash(await getter(ARC_V4_POOL_MANAGER, "extsload", [poolSlot]), true));
      requireValue(slot >> 232n === 0n, "POOL_STATE_MISMATCH", "Invalid canonical pool state encoding");
      const sqrt = slot & ((1n << 160n) - 1n); let tick = (slot >> 160n) & 0xffffffn;
      if (tick & 0x800000n) tick -= 1n << 24n;
      signedTick(tick);
      const protocol = (slot >> 184n) & 0xffffffn; const lpFee = (slot >> 208n) & 0xffffffn;
      requireValue(lpFee === 10000n && (protocol & 0xfffn) <= 1000n && (protocol >> 12n) <= 1000n,
        "POOL_STATE_MISMATCH", "Unexpected canonical pool fee policy");
      const storageSlot = (value: bigint) => `0x${(value & MAX_U256).toString(16).padStart(64, "0")}` as Hex;
      const active = BigInt(hash(await getter(ARC_V4_POOL_MANAGER, "extsload", [storageSlot(BigInt(poolSlot) + 3n)]), true));
      requireValue(active < 1n << 128n, "POOL_STATE_MISMATCH", "Invalid active liquidity encoding");
      const lower = signedTick(await getter(event.market, "tickLower")); const upper = signedTick(await getter(event.market, "tickUpper"));
      requireValue(lower < upper && lower % 200n === 0n && upper % 200n === 0n, "POOL_STATE_MISMATCH", "Invalid permanent position range");
      const positionKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [event.market, Number(lower), Number(upper), storageSlot(0n)]));
      const positionSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [positionKey, storageSlot(BigInt(poolSlot) + 6n)]));
      const positionWord = BigInt(hash(await getter(ARC_V4_POOL_MANAGER, "extsload", [positionSlot]), true));
      const permanent = positionWord & ((1n << 128n) - 1n);
      requireValue(permanent > 0n && permanent === uint(await getter(event.market, "liquidity"), 128), "POOL_STATE_MISMATCH", "Actual permanent PoolManager position differs from the market record");
      const swapLogs = await read((signal) => client.getLogs({ address: ARC_V4_POOL_MANAGER as Hex, topics: [ARC_V4_SWAP_TOPIC, event.poolId], fromBlock: event.blockNumber, toBlock: to, signal }));
      requireValue(Array.isArray(swapLogs) && (rows += swapLogs.length) <= ARC_MARKET_MAX_ROWS, "ROW_LIMIT", "Swap response exceeds the total row bound");
      for (const log of swapLogs) {
        const raw = object(log); const number = uint(raw.blockNumber, 64);
        requireValue(number >= event.blockNumber && number <= to, "OUT_OF_WINDOW", "Swap lies outside the own launch window");
        requireValue(address(raw.address) === ARC_V4_POOL_MANAGER && raw.removed === false && hash(raw.blockHash) === (await header(number)).hash,
          "REORG", "Swap log does not belong to the canonical block");
        requireValue(Array.isArray(raw.topics) && raw.topics[1] === event.poolId, "POOL_MISMATCH", "Swap response includes a different pool");
      }
      const swaps = decoder.index(swapLogs);
      markets.push({ token: event.token, name, symbol, creator: event.creator, market: event.market, hook: event.hook, vault: event.vault,
        poolId: event.poolId, buyTaxBps: event.buyTaxBps, sellTaxBps: event.sellTaxBps, createdBlock: event.blockNumber.toString(),
        creationTransaction: event.transactionHash, registry, claims: { token: tokenClaims, quote: quoteClaims },
        pool: { sqrtPriceX96: sqrt.toString(), tick: tick.toString(), lpFeePips: lpFee.toString(), protocolFeePacked: protocol.toString(),
          activeLiquidityRaw: active.toString(), permanentPositionLiquidityRaw: permanent.toString(), spotPrice: arcV4SpotPrice(registry, sqrt) }, swaps });
    }
    // Re-read all observed block identities, including the pinned state head and the
    // deployment anchor. A mixed-fork response never escapes as a partial success.
    requireValue(!headers.has(head.number) || headers.get(head.number)!.hash === head.hash,
      "REORG", "Pinned head differs from the scanned canonical window");
    headers.set(head.number, head);
    await boundedMap([...headers], 6, async ([number, expected]) => {
      const current = block(await read((signal) => client.getBlock({ blockNumber: number, signal })));
      requireValue(current.number === number && current.hash === expected.hash && current.parentHash === expected.parentHash,
        "REORG", "Block identity changed during registry and fee reads");
    });
    requireValue(uint(await read((signal) => client.getChainId({ signal }))) === 5042n,
      "CHAIN_MISMATCH", "Read client chain changed during the bounded read");
    requireValue((input.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000))) - head.timestamp <= 180n,
      "STALE_HEAD", "Pinned head became stale before the snapshot completed");
    return { ...COMMON, status: input.source.kind === "fixture" ? "fixture" : "verified-read-only", factory, markets,
      pinnedBlock: { number: head.number.toString(), hash: head.hash, timestamp: head.timestamp.toString() },
      window: { fromBlock: from.toString(), toBlock: to.toString(), nextFromBlock: to < head.number ? (to + 1n).toString() : null,
        completeThroughPinnedHead: to === head.number, coverage: "creation-and-swap-window-only-not-full-history", finality: "canonical-rpc-observation-not-finality-proof" },
      duplicateCreationCount: duplicates };
  } catch (error) {
    return { ...COMMON, status: "unavailable", markets: [], error: error instanceof MarketReadError
      ? { code: error.code, message: error.message }
      : { code: "READ_VERIFICATION_FAILED", message: "The Arc market snapshot could not be verified. No partial or unverified markets are shown." } };
  } finally { abort.abort(); }
}
