/**
 * Third-party venue deployments the launchpad is allowed to build on.
 *
 * This is deliberately separate from our launcher addresses. A PoolManager or a v2
 * factory being present means a launcher can be deployed; it does not mean our launcher
 * has been deployed or audited. Keeping those two facts separate is what lets the UI and
 * ops API say "deployable" without accidentally saying "live".
 *
 * Primary sources:
 * - Uniswap v4 registry (reviewed 2026-09-09):
 *   https://github.com/Uniswap/contracts/tree/main/deployments/json
 * - Uniswap v2: https://developers.uniswap.org/docs/protocols/v2/deployments
 * - PancakeSwap v2: https://developer.pancakeswap.finance/contracts/v2/addresses
 *
 * Stable is the one exception: its v2 deployment is project-specific and was verified
 * directly on-chain (router.factory(), router.WETH(), pair count and quote metadata), as
 * documented beside the Stable chain entry in chains.ts.
 */

export type V2Protocol =
  | "uniswap-v2"
  | "pancakeswap-v2"
  | "stable-v2"
  // Uniswap-v2-ABI forks where a chain has no Uniswap v2 (pad v3.1 eight, 2026-10-15; each verified
  // on chain in contracts/ops/pad-v3.1-2026-10-09/chains-research-8: getPair/createPair/mint pairs,
  // router.factory(), getAmountsOut, 0.30%, and the fee-on-transfer swaps graduated tokens need).
  | "merchant-moe-v2"
  | "kodiak-v2"
  | "sparkdex-v2"
  | "dragonswap-v1";

export interface ExternalV2Deployment {
  protocol: V2Protocol;
  name: string;
  factory: string;
  router: string;
  swapFeeBps: number;
  sourceUrl: string;
  reviewedAt: string;
  initCodeHash?: `0x${string}`;
}

export interface ExternalV4Deployment {
  protocol: "uniswap-v4";
  name: "Uniswap v4";
  poolManager: string;
  positionManager: string;
  /** Canonical read-only lens used to resolve a PoolId into live slot0 state. */
  stateView: string;
  /** Canonical quoter for the eventual audited trade path. Read-only surfaces do not call it. */
  quoter: string;
  /** Chain-specific entry in Uniswap's official deployment registry. */
  sourceUrl: string;
  reviewedAt: string;
}

const UNISWAP_V4_REGISTRY = "https://github.com/Uniswap/contracts/blob/main/deployments/json";
const UNISWAP_V2 = "https://developers.uniswap.org/docs/protocols/v2/deployments";
const PANCAKE_V2 = "https://developer.pancakeswap.finance/contracts/v2/addresses";
const V4_REVIEWED = "2026-09-09";
const V2_REVIEWED = "2026-09-04";
const ARC_REVIEWED = "2026-09-14";

/** Canonical Uniswap v4 core/periphery deployments for every EVM chain this app serves. */
const V4_BY_CHAIN_ID: Record<number, ExternalV4Deployment> = {};

/** The selected v2 venue per chain. Selection matters where several forks coexist. */
const V2_BY_CHAIN_ID: Record<number, ExternalV2Deployment> = {
  // Pad v3.1 eight (2026-10-15, chains-research-8/<key>.json). Uniswap's own v2 where it exists
  // (canonical init hash, router.WETH() = the wrapped native):
  57073: uniV2("0xfe57a6ba1951f69ae2ed4abe23e0f095df500c04", "0xb3fb126acdd5adca2f50ac644a7a2303745f18b4"),
};

function v4(chainId: number, poolManager: string, positionManager: string, stateView: string, quoter: string, reviewedAt = V4_REVIEWED): ExternalV4Deployment {
  return {
    protocol: "uniswap-v4",
    name: "Uniswap v4",
    poolManager,
    positionManager,
    stateView,
    quoter,
    sourceUrl: `${UNISWAP_V4_REGISTRY}/${chainId}.json`,
    reviewedAt,
  };
}

function uniV2(factory: string, router: string): ExternalV2Deployment {
  return { protocol: "uniswap-v2", name: "Uniswap v2", factory, router, swapFeeBps: 30, sourceUrl: UNISWAP_V2, reviewedAt: V2_REVIEWED };
}

/** A verified Uniswap-v2-ABI fork at the standard 0.30% (pad v3.1 eight, reviewed 2026-10-15). */
function forkV2(protocol: V2Protocol, name: string, factory: string, router: string, sourceUrl: string): ExternalV2Deployment {
  return { protocol, name, factory, router, swapFeeBps: 30, sourceUrl, reviewedAt: "2026-10-15" };
}

function pancakeV2(factory: string, router: string, initCodeHash?: `0x${string}`): ExternalV2Deployment {
  return { protocol: "pancakeswap-v2", name: "PancakeSwap v2", factory, router, swapFeeBps: 25, initCodeHash, sourceUrl: PANCAKE_V2, reviewedAt: V2_REVIEWED };
}

export function externalV4For(chainId: number): ExternalV4Deployment | undefined {
  return V4_BY_CHAIN_ID[chainId];
}

export function externalV2For(chainId: number): ExternalV2Deployment | undefined {
  return V2_BY_CHAIN_ID[chainId];
}

export function supportedVenueChainIds(): number[] {
  return [...new Set([...Object.keys(V2_BY_CHAIN_ID), ...Object.keys(V4_BY_CHAIN_ID)].map(Number))].sort((a, b) => a - b);
}
