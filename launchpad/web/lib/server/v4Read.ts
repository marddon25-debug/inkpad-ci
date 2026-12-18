import "server-only";

import { createPublicClient, defineChain, getAddress, http, type Address, type PublicClient } from "viem";
import { externalV4For } from "../externalVenues";
import { quotesFor, v4Readiness, venueChainCatalog, type LaunchpadChain, type VenueReadinessState } from "../chains";
import { v4LauncherAbi } from "../generated/v4Launcher.abi";
import { quoteAssetUsdInfo } from "./prices";
import { mapLimited } from "./cache";

const ZERO = "0x0000000000000000000000000000000000000000";
const TOTAL_SUPPLY = 1_000_000_000;
const MAX_LAUNCHES = 5000;

const tokenAbi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "metadataURI", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

const poolKeyComponents = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

const hookReadAbi = [
  {
    type: "function",
    name: "policyOf",
    stateMutability: "view",
    inputs: [{ name: "key", type: "tuple", components: poolKeyComponents }],
    outputs: [{
      name: "p",
      type: "tuple",
      components: [
        { name: "token", type: "address" },
        { name: "treasury", type: "address" },
        { name: "platform", type: "address" },
        { name: "baseTaxBps", type: "uint16" },
        { name: "launchTaxBps", type: "uint16" },
        { name: "launchTaxDuration", type: "uint32" },
        { name: "launchTaxVolume", type: "uint128" },
        { name: "platformFeeBps", type: "uint16" },
        { name: "launchTime", type: "uint64" },
        { name: "boughtVolume", type: "uint128" },
        { name: "maxBuyWindow", type: "uint32" },
        { name: "maxBuyBps", type: "uint16" },
        { name: "totalSupply", type: "uint256" },
        { name: "set", type: "bool" },
      ],
    }],
  },
  { type: "function", name: "currentTaxBps", stateMutability: "view", inputs: [{ name: "id", type: "bytes32" }], outputs: [{ type: "uint16" }] },
] as const;

const stateViewAbi = [
  {
    type: "function",
    name: "getSlot0",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes32" }],
    outputs: [{ type: "uint160" }, { type: "int24" }, { type: "uint24" }, { type: "uint24" }],
  },
] as const;

const launcherProbeAbi = [
  { type: "function", name: "poolManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "positionManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "hook", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "launchCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

type PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

type LaunchView = {
  token: Address;
  quote: Address;
  creator: Address;
  poolId: `0x${string}`;
  positionId: bigint;
  hook: Address;
  positionManager: Address;
  tickLower: number;
  tickUpper: number;
  locked: boolean;
  burned: boolean;
  unlockTime: bigint;
  key: PoolKey;
};

type Policy = {
  token: Address;
  treasury: Address;
  platform: Address;
  baseTaxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  launchTaxVolume: bigint;
  platformFeeBps: number;
  launchTime: bigint;
  boughtVolume: bigint;
  maxBuyWindow: number;
  maxBuyBps: number;
  totalSupply: bigint;
  set: boolean;
};

export interface V4LaunchSummary {
  address: string;
  name: string;
  symbol: string;
  description: string;
  sector: string;
  creator: string;
  quote: string;
  quoteSymbol: string;
  poolId: string;
  poolManager: string;
  positionManager: string;
  hook: string;
  positionId: string;
  priceBase: number;
  priceUsd: number;
  mcapBase: number;
  mcapUsd: number;
  taxBps: number;
  currentTaxBps: number;
  launchTaxBps: number;
  launchTaxLeftSec: number;
  launchTaxVolumeLeft: number;
  platformFeeBps: number;
  devHoldsBps: number;
  createdAt: number;
  lpMode: "lock" | "burn";
  unlockTime: number;
}

export interface V4ChainSnapshot {
  key: string;
  label: string;
  chainId: number;
  network: "mainnet" | "testnet";
  explorer: string;
  state: VenueReadinessState;
  reason: string;
  launcher: string;
  poolManager: string;
  positionManager: string;
  stateView: string;
  quoter: string;
  registrySource: string;
  registryReviewedAt: string;
  hook: string;
  locker: string;
  healthy: boolean;
  error: string;
  launchCount: number;
  served: number;
  launches: V4LaunchSummary[];
}

function clientFor(c: LaunchpadChain): PublicClient {
  const chain = defineChain({
    id: c.chainId,
    name: c.label,
    nativeCurrency: { name: c.nativeSymbol, symbol: c.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [c.rpcUrl] } },
  });
  return createPublicClient({
    chain,
    transport: http(c.rpcUrl, { fetchOptions: { cache: "no-store" } }),
  }) as PublicClient;
}

function parseMetadata(uri: string): { description: string; sector: string } {
  try {
    const comma = uri.indexOf(",");
    if (!uri.startsWith("data:") || comma < 0) return { description: "", sector: "meme" };
    const json = JSON.parse(uri.slice(comma + 1));
    return {
      description: String(json?.description ?? "").slice(0, 500),
      sector: String(json?.sector ?? "meme").slice(0, 40),
    };
  } catch {
    return { description: "", sector: "meme" };
  }
}

function priceFromSqrt(sqrtPriceX96: bigint, tokenIsCurrency0: boolean, quoteDecimals: number): number {
  if (sqrtPriceX96 === 0n) return 0;
  const root = Number(sqrtPriceX96) / 2 ** 96;
  const raw = root * root;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  const quotePerTokenRaw = tokenIsCurrency0 ? raw : 1 / raw;
  return quotePerTokenRaw * 10 ** (18 - quoteDecimals);
}

function quoteInfo(c: LaunchpadChain, quote: Address): { symbol: string; decimals: number } {
  const hit = quotesFor(c).find((q) => q.address.toLowerCase() === quote.toLowerCase());
  return hit ?? { symbol: c.baseSymbol, decimals: c.baseDecimals ?? 18 };
}

async function readLaunch(
  client: PublicClient,
  chain: LaunchpadChain,
  launcher: Address,
  stateView: Address,
  token: Address,
): Promise<V4LaunchSummary> {
  const view = (await client.readContract({
    address: launcher,
    abi: v4LauncherAbi,
    functionName: "getLaunch",
    args: [token],
  })) as unknown as LaunchView;
  if (!view.token || view.token.toLowerCase() === ZERO) throw new Error("launcher returned an empty launch");

  const [name, symbol, metadataURI, policy, currentTax, slot0, devBalance] = await Promise.all([
    client.readContract({ address: token, abi: tokenAbi, functionName: "name" }) as Promise<string>,
    client.readContract({ address: token, abi: tokenAbi, functionName: "symbol" }) as Promise<string>,
    client.readContract({ address: token, abi: tokenAbi, functionName: "metadataURI" }) as Promise<string>,
    client.readContract({ address: view.hook, abi: hookReadAbi, functionName: "policyOf", args: [view.key] }) as Promise<unknown>,
    client.readContract({ address: view.hook, abi: hookReadAbi, functionName: "currentTaxBps", args: [view.poolId] }) as Promise<number>,
    client.readContract({ address: stateView, abi: stateViewAbi, functionName: "getSlot0", args: [view.poolId] }) as Promise<readonly [bigint, number, number, number]>,
    client.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [view.creator] }) as Promise<bigint>,
  ]);

  const p = policy as Policy;
  if (!p.set || getAddress(p.token) !== getAddress(token)) throw new Error("hook policy is missing or bound to another token");
  const q = quoteInfo(chain, view.quote);
  const quoteUsd = await quoteAssetUsdInfo(chain.chainId, view.quote, q.symbol);
  const tokenIsCurrency0 = getAddress(view.key.currency0) === getAddress(token);
  const priceBase = priceFromSqrt(slot0[0], tokenIsCurrency0, q.decimals);
  const now = Math.floor(Date.now() / 1000);
  const launchEndsAt = Number(p.launchTime) + Number(p.launchTaxDuration);
  const volumeLeft = p.launchTaxVolume > p.boughtVolume ? p.launchTaxVolume - p.boughtVolume : 0n;
  const meta = parseMetadata(metadataURI);

  return {
    address: getAddress(token),
    name: String(name).slice(0, 96),
    symbol: String(symbol).slice(0, 32),
    description: meta.description,
    sector: meta.sector,
    creator: getAddress(view.creator),
    quote: getAddress(view.quote),
    quoteSymbol: q.symbol,
    poolId: view.poolId,
    poolManager: getAddress(externalV4For(chain.chainId)!.poolManager),
    positionManager: getAddress(view.positionManager),
    hook: getAddress(view.hook),
    positionId: view.positionId.toString(),
    priceBase,
    priceUsd: priceBase * quoteUsd.usd,
    mcapBase: priceBase * TOTAL_SUPPLY,
    mcapUsd: priceBase * TOTAL_SUPPLY * quoteUsd.usd,
    taxBps: Number(p.baseTaxBps),
    currentTaxBps: Number(currentTax),
    launchTaxBps: Number(p.launchTaxBps),
    launchTaxLeftSec: Math.max(0, launchEndsAt - now),
    launchTaxVolumeLeft: Number(volumeLeft) / 1e18,
    platformFeeBps: Number(p.platformFeeBps),
    devHoldsBps: Number((devBalance * 10000n) / (p.totalSupply || BigInt(TOTAL_SUPPLY) * 10n ** 18n)),
    createdAt: Number(p.launchTime),
    lpMode: view.burned ? "burn" : "lock",
    unlockTime: Number(view.unlockTime),
  };
}

async function readChain(chain: LaunchpadChain): Promise<V4ChainSnapshot> {
  const readiness = v4Readiness(chain);
  const external = externalV4For(chain.chainId);
  const base: V4ChainSnapshot = {
    key: chain.key,
    label: chain.label,
    chainId: chain.chainId,
    network: chain.mainnet ? "mainnet" : "testnet",
    explorer: chain.explorer ?? "",
    state: readiness.state,
    reason: readiness.reason,
    launcher: readiness.launcher,
    poolManager: external?.poolManager ?? "",
    positionManager: external?.positionManager ?? "",
    stateView: external?.stateView ?? "",
    quoter: external?.quoter ?? "",
    registrySource: external?.sourceUrl ?? "",
    registryReviewedAt: external?.reviewedAt ?? "",
    hook: "",
    locker: "",
    healthy: false,
    error: "",
    launchCount: 0,
    served: 0,
    launches: [],
  };
  if (readiness.state !== "live" || !external) return base;

  try {
    const client = clientFor(chain);
    const launcher = getAddress(readiness.launcher) as Address;
    const stateView = getAddress(external.stateView) as Address;
    const quoter = getAddress(external.quoter) as Address;
    const [launcherCode, stateViewCode, quoterCode, poolManager, positionManager, hook, locker, rawCount] = await Promise.all([
      client.getCode({ address: launcher }),
      client.getCode({ address: stateView }),
      client.getCode({ address: quoter }),
      client.readContract({ address: launcher, abi: launcherProbeAbi, functionName: "poolManager" }),
      client.readContract({ address: launcher, abi: launcherProbeAbi, functionName: "positionManager" }),
      client.readContract({ address: launcher, abi: launcherProbeAbi, functionName: "hook" }),
      client.readContract({ address: launcher, abi: launcherProbeAbi, functionName: "locker" }),
      client.readContract({ address: launcher, abi: launcherProbeAbi, functionName: "launchCount" }),
    ]);

    if (!launcherCode || launcherCode === "0x") throw new Error("launcher has no code");
    if (!stateViewCode || stateViewCode === "0x") throw new Error("canonical StateView has no code");
    if (!quoterCode || quoterCode === "0x") throw new Error("canonical Quoter has no code");
    if (getAddress(String(poolManager)) !== getAddress(external.poolManager)) throw new Error("launcher PoolManager does not match the reviewed deployment");
    if (getAddress(String(positionManager)) !== getAddress(external.positionManager)) throw new Error("launcher PositionManager does not match the reviewed deployment");

    const count = Number(rawCount);
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_LAUNCHES) throw new Error(`invalid launch count: ${String(rawCount)}`);
    const tokens = await mapLimited(Array.from({ length: count }, (_, i) => i), 8, async (i) => {
      try {
        return getAddress(await client.readContract({ address: launcher, abi: v4LauncherAbi, functionName: "allTokens", args: [BigInt(i)] })) as Address;
      } catch {
        return null;
      }
    });
    const addresses = tokens.filter((v): v is Address => v !== null);
    const rows = await mapLimited(addresses, 5, async (token) => {
      try {
        return await readLaunch(client, chain, launcher, stateView, token);
      } catch {
        return null;
      }
    });
    const launches = rows.filter((v): v is V4LaunchSummary => v !== null).reverse();

    return {
      ...base,
      hook: getAddress(String(hook)),
      locker: getAddress(String(locker)),
      healthy: true,
      launchCount: count,
      served: launches.length,
      launches,
    };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message.slice(0, 240) : "V4 read failed" };
  }
}

/** Read-only V4 discovery. Mainnets remain audit-blocked and are never contacted here. */
export async function readV4Catalog(): Promise<V4ChainSnapshot[]> {
  const chains = venueChainCatalog().filter((chain) => externalV4For(chain.chainId) || v4Readiness(chain).state === "live");
  // Local/future aliases can share a real chain id (notably `base` and `base-mainnet`).
  // The first catalog entry is the app's active deployment; showing both would make one
  // canonical network look like two independently staged V4 targets.
  const byChainId = new Map<number, LaunchpadChain>();
  for (const chain of chains) if (!byChainId.has(chain.chainId)) byChainId.set(chain.chainId, chain);
  const unique = [...byChainId.values()];
  return mapLimited(unique, 3, readChain);
}
