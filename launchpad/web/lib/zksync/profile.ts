import { getAddress, isAddress, type Address } from "viem";
import type { Deployment, QuoteAsset } from "../chains";

// Uniswap's published zkSync deployment registry. Our contracts remain separate.
// https://developers.uniswap.org/docs/protocols/v3/deployments/v3-zksync-deployments
// Every address below was re-read ON CHAIN 2026-10-15 by
// contracts/ops/pad-v3.1-zksync/research.py (zksync-mainnet.json): code present, NPM/QuoterV2/
// SwapRouter02 `factory()` = the factory and `WETH9()` = WETH, and the v3 pool init-code hash
// 0x010013f1…aeed recomputed from a live pool with zkSync's CREATE2 formula. Nothing in the app
// derives a pool or pair address from it - every contract asks `getPool` / `getPair`.
export const ZKSYNC = {
  key: "zksync-mainnet",
  chainId: 324,
  rpcUrl: "https://mainnet.era.zksync.io",
  explorer: "https://explorer.zksync.io",
  factory: "0x8FdA5a7a8dCA67BBcDd10F02Fa0649A937215422",
  weth: "0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91",
  quoter: "0x8Cb537fc92E26d8EBBb760E632c95484b6Ea3e28",
  dexRouter: "0x99c56385daBCE3E81d8499d0b8d0257aBC07E8A3",
  feeTier: 3000,
  // There is NO Uniswap v2 on zkSync Era (Uniswap's v2 deployment list has no 324 entry). Curves
  // graduate into PancakeSwap v2: router.factory() and router.WETH() read back on chain; its
  // INIT_CODE_PAIR_HASH is the zkSync bytecode hash 0x1cb01104…d657. The pad's CurveGraduator
  // pins this factory on chain 324 (zksync/sync-from-src.py, patch P2).
  v2Factory: "0xd03D8D566183F0086d8D09A84E1e30b58Dd5619d",
  v2Router: "0x5aEaF2883FBf30f3D62471154eDa3C0c1b05942d",
  // EraVM-native Multicall3 (viem's zksync chain). The canonical 0xcA11… also answers on Era, but
  // only through the EVM interpreter.
  multicall3: "0xF9cda624FBC7e059355ce98a31693d299FACd963",
} as const;

/** The pairing assets the deploy allow-lists (setQuotes, same order and cap units as
 *  contracts/ops/pad-v3.1-zksync/padv3-zksync-mainnet.env); symbol/decimals read on chain. */
export const ZKSYNC_QUOTES: QuoteAsset[] = [
  { address: "0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91", symbol: "WETH", decimals: 18 },
  { address: "0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4", symbol: "USDC", decimals: 6 },
  { address: "0x3355df6D4c9C3035724Fd0e3914dE96A5a83aaf4", symbol: "USDC.e", decimals: 6 },
  { address: "0x493257fD37EDB34451f62EDf8D2a0C418852bA4C", symbol: "USDT", decimals: 6 },
  { address: "0x5A7d6b2F92C77FAD6CCaBd7EE0624E64907Eaf3E", symbol: "ZK", decimals: 18 },
  { address: "0xBBeB516fb02a01611cBBE0453Fe3c580D7281011", symbol: "WBTC", decimals: 8 },
  { address: "0x703b52F2b28fEbcB60E1372858AF5b18849FE867", symbol: "wstETH", decimals: 18 },
  { address: "0xc1Fa6E2E8667d9bE0Ca938a54c7E0285E9Df924a", symbol: "weETH", decimals: 18 },
  { address: "0x4B9eb6c0b6ea15176BBF62841C6B2A8a398cb656", symbol: "DAI", decimals: 18 },
];

/** The rest of the pad v3.1 stack, written by contracts/ops/pad-v3.1-zksync/rewire-zk.py. Each
 *  is OPTIONAL in the manifest (a manifest from before the full stack still parses), and absent
 *  means the app hides that feature rather than guessing an address. */
export const ZKSYNC_OPTIONAL_CONTRACTS = ["curveGraduator", "curveV2Locker", "bundler", "quoter", "swapRouter", "cappedSwapRouter"] as const;
type OptionalContract = (typeof ZKSYNC_OPTIONAL_CONTRACTS)[number];

export interface ZkSyncDeployment {
  chainId: 324;
  key: "zksync-mainnet";
  fromBlock: number;
  contracts: { launchpad: Address; locker: Address; router: Address; presaleVault: Address } & Partial<Record<OptionalContract, Address>>;
  platformOwner: Address;
  feeRecipient: Address;
  minCurveVirtualBase: string;
  tradeFeeBps: number;
  /** pad v3.2 (src 75dbd09): per-launch on-chain platform fee (0..6%, lower-only), V3LP off, router unwired. */
  padV32?: boolean;
  /** The rate new launches are stamped with (pad.tokenFeeBps()), v3.2 only. */
  platformFeeBps?: number;
  creationFee: string;
  creatorLpFeeBps: number;
}

export function nonzeroAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value) || /^0x0{40}$/i.test(value)) {
    throw new Error(`${label} must be a nonzero checksummed or lowercase address`);
  }
  return getAddress(value);
}

export function uintString(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,77})$/.test(value) || BigInt(value) >= 2n ** 256n) {
    throw new Error(`${label} must be a uint256 decimal string`);
  }
  return value;
}

/** Strict public manifest: no RPC URLs, credentials, or speculative addresses. */
export function parseZkSyncDeployment(value: unknown): ZkSyncDeployment {
  if (!value || typeof value !== "object") throw new Error("Missing zkSync deployment");
  const d = value as Record<string, unknown>;
  if (d.chainId !== 324 || d.key !== ZKSYNC.key) throw new Error("Expected zkSync mainnet (324)");
  if (!Number.isSafeInteger(d.fromBlock) || Number(d.fromBlock) <= 0) throw new Error("Invalid deployment block");
  const c = d.contracts as Record<string, unknown> | undefined;
  const contracts: ZkSyncDeployment["contracts"] = {
    launchpad: nonzeroAddress(c?.launchpad, "launchpad"),
    locker: nonzeroAddress(c?.locker, "locker"),
    router: nonzeroAddress(c?.router, "router"),
    presaleVault: nonzeroAddress(c?.presaleVault, "presaleVault"),
  };
  for (const k of ZKSYNC_OPTIONAL_CONTRACTS) {
    if (c?.[k] !== undefined) contracts[k] = nonzeroAddress(c[k], k);
  }
  // The graduator and its locker come as a pair: a graduator whose LP locker the app cannot name
  // would show curve LP as unlocked.
  if (!!contracts.curveGraduator !== !!contracts.curveV2Locker) throw new Error("curveGraduator and curveV2Locker go together");
  const all = Object.values(contracts);
  if (new Set(all.map((a) => a.toLowerCase())).size !== all.length) throw new Error("Deployment contracts must be distinct");
  if (d.padV32 !== undefined && typeof d.padV32 !== "boolean") throw new Error("Invalid padV32");
  const v32 = d.padV32 === true;
  if (v32 && (!Number.isInteger(d.platformFeeBps) || Number(d.platformFeeBps) < 0 || Number(d.platformFeeBps) > 600)) throw new Error("Invalid platformFeeBps");
  for (const [field, max] of [["tradeFeeBps", v32 ? 600 : 100], ["creatorLpFeeBps", 10000]] as const) {
    if (!Number.isInteger(d[field]) || Number(d[field]) < 0 || Number(d[field]) > max) throw new Error(`Invalid ${field}`);
  }
  const min = uintString(d.minCurveVirtualBase, "minCurveVirtualBase");
  if (BigInt(min) < 10n ** 9n || BigInt(min) > 200_000_000n * 10n ** 18n || BigInt(min) % 10n ** 9n !== 0n) {
    throw new Error("Invalid custom curve floor");
  }
  return {
    chainId: 324, key: ZKSYNC.key, fromBlock: Number(d.fromBlock), contracts,
    platformOwner: nonzeroAddress(d.platformOwner, "platformOwner"),
    feeRecipient: nonzeroAddress(d.feeRecipient, "feeRecipient"),
    minCurveVirtualBase: min, creationFee: uintString(d.creationFee, "creationFee"),
    tradeFeeBps: Number(d.tradeFeeBps), creatorLpFeeBps: Number(d.creatorLpFeeBps),
    ...(v32 ? { padV32: true, platformFeeBps: Number(d.platformFeeBps) } : {}),
  };
}

export function zkSyncTarget(manifest: unknown): Deployment {
  const d = manifest == null ? null : parseZkSyncDeployment(manifest);
  const o = d?.contracts;
  return {
    key: ZKSYNC.key, chainId: ZKSYNC.chainId, mainnet: true, rpcUrl: ZKSYNC.rpcUrl,
    baseSymbol: "WETH", baseDecimals: 18, baseIsWrappedNative: true,
    fromBlock: d?.fromBlock ?? 0, feeTier: ZKSYNC.feeTier,
    contracts: {
      // The swap layer's MiniQuoterV2 once deployed; Uniswap's QuoterV2 until then.
      factory: ZKSYNC.factory, weth: ZKSYNC.weth, quoter: o?.quoter ?? ZKSYNC.quoter,
      launchpad: o?.launchpad ?? "", locker: o?.locker ?? "",
      router: o?.router ?? "", ...(o ? { presaleVault: o.presaleVault } : {}),
      // A chain fact (PancakeSwap v2), not ours: absent our V2Launcher, the v2 venue stays "not deployed".
      v2Factory: ZKSYNC.v2Factory, v2Router: ZKSYNC.v2Router,
      ...(o?.curveGraduator && o.curveV2Locker ? { curveGraduator: o.curveGraduator, curveV2Locker: o.curveV2Locker } : {}),
      ...(o?.bundler ? { bundler: o.bundler } : {}),
      ...(o?.swapRouter ? { swapRouter: o.swapRouter } : {}),
      ...(o?.cappedSwapRouter ? { cappedSwapRouter: o.cappedSwapRouter } : {}),
    },
    ...(d ? { curveCustom: { minVirtualBase: d.minCurveVirtualBase } } : {}),
    // Before the deploy only the base is offered (nothing is allow-listed anywhere yet).
    quotes: d ? ZKSYNC_QUOTES : [{ address: ZKSYNC.weth, symbol: "WETH", decimals: 18 }],
    demoTokens: [],
  };
}
