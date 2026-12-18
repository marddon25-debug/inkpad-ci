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
const V4_BY_CHAIN_ID: Record<number, ExternalV4Deployment> = {
  1: v4(1, "0x000000000004444c5dc75cb358380d2e3de08a90", "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e", "0x7ffe42c4a5deea5b0fec41c94c136cf115597227", "0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203"),
  56: v4(56, "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df", "0x7a4a5c919ae2541aed11041a1aeee68f1287f95b", "0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4", "0x9f75dd27d6664c475b90e105573e550ff69437b0"),
  143: v4(143, "0x188d586ddcf52439676ca21a244753fa19f9ea8e", "0x5b7ec4a94ff9bedb700fb82ab09d5846972f4016", "0x77395f3b2e73ae90843717371294fa97cc419d64", "0xa222dd357a9076d1091ed6aa2e16c9742dd26891"),
  1301: v4(1301, "0x00b036b58a818b1bc34d502d3fe730db729e62ac", "0xf969aee60879c54baaed9f3ed26147db216fd664", "0xc199f1072a74d4e905aba1a84d9a45e2546b6222", "0x56dcd40a3f2d466f48e7f48bdbe5cc9b92ae4472"),
  4663: v4(4663, "0x8366a39cc670b4001a1121b8f6a443a643e40951", "0x58daec3116aae6d93017baaea7749052e8a04fa7", "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b", "0x8dc178efb8111bb0973dd9d722ebeff267c98f94"),
  5042: v4(5042, "0x8366a39cc670b4001a1121b8f6a443a643e40951", "0x6049c9a0e26405c0985f9e3685c87d0ae917f82b", "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b", "0x8dc178efb8111bb0973dd9d722ebeff267c98f94", ARC_REVIEWED),
  8453: v4(8453, "0x498581ff718922c3f8e6a244956af099b2652b2b", "0x7c5f5a4bbd8fd63184577525326123b519429bdc", "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71", "0x0d5e0f971ed27fbff6c2837bf31316121532048d"),
  84532: v4(84532, "0x05e73354cfdd6745c338b50bcfdfa3aa6fa03408", "0x4b2c77d209d3405f41a037ec6c77f7f5b8e2ca80", "0x571291b572ed32ce6751a2cb2486ebee8defb9b4", "0x4a6513c898fe1b2d0e78d3b0e0a4a151589b1cba"),
  11155111: v4(11155111, "0xe03a1074c86cfedd5c142c4f04f1a1536e203543", "0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4", "0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c", "0x61b3f2011a92d183c7dbadbda940a7555ccf9227"),
  421614: v4(421614, "0xfb3e0c6f74eb1a21cc1da29aec80d2dfe6c9a317", "0xac631556d3d4019c95769033b5e719dd77124bac", "0x9d467fa9062b6e9b1a46e26007ad82db116c67cb", "0x7de51022d70a725b508085468052e25e22b5c4c9"),
};

/** The selected v2 venue per chain. Selection matters where several forks coexist. */
const V2_BY_CHAIN_ID: Record<number, ExternalV2Deployment> = {
  1: uniV2("0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f", "0x7a250d5630b4cf539739df2c5dacb4c659f2488d"),
  56: pancakeV2(
    "0xca143ce32fe78f1f7019d7d551a6402fc5350c73",
    "0x10ed43c718714eb63d5aa57b78b54704e256024e",
    "0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5",
  ),
  97: pancakeV2(
    "0x6725f303b657a9451d8ba641348b6761a6cc7a17",
    "0xd99d1c33f9fc3444f8101754abc46c52416550d1",
    "0xd0d4c4cd0848c93cb4fd1f498d7013ee6bfb25783ea21593d5834f5d250ece66",
  ),
  143: uniV2("0x182a927119d56008d921126764bf884221b10f59", "0x4b2ab38dbf28d31d467aa8993f6c2585981d6804"),
  988: {
    protocol: "stable-v2",
    name: "Stable v2",
    factory: "0x25d2d657f539f2bb16ec82773cbe5ee49ddd3c69",
    router: "0xa571dc7c4f2369f1ca24d3a7e8a35c07ff52bfc0",
    swapFeeBps: 30,
    sourceUrl: "https://stablescan.xyz/address/0x25D2d657F539F2bB16eC82773cBE5ee49ddD3c69",
    reviewedAt: V2_REVIEWED,
  },
  4663: pancakeV2("0x02a84c1b3bbd7401a5f7fa98a384ebc70bb5749e", "0x8cfe327cec66d1c090dd72bd0ff11d690c33a2eb"),
  // Arc. Real, and re-verified on-chain 2026-09-16: the factory answers feeTo/feeToSetter and
  // holds 274 pairs, allPairs(0) is a genuine "UNI-V2" pair, and router.factory() points back
  // here. Do NOT delete this entry on the assumption Arc has no v2 - the CANONICAL Ethereum v2
  // addresses are absent on Arc, which is a different fact and an easy one to confuse.
  //
  // One caveat that matters before anyone deploys a V2Launcher here: router.WETH() is
  // 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f, a 53-byte stub that reverts 0xea3559ef on every
  // call, symbol()/decimals()/totalSupply() included. Arc's gas token is USDC, so there is no
  // wrapped-native to point at and every ...ETH... path on this router is dead. Only the pure
  // token-to-token entry points are usable. Pairs against the real USDC base (0x3600...) do
  // exist but were all empty at review time.
  5042: {
    protocol: "uniswap-v2",
    name: "Uniswap v2",
    factory: "0x89e5db8b5aa49aa85ac63f691524311aeb649eba",
    router: "0x1f7d7550b1b028f7571e69a784071f0205fd2efa",
    swapFeeBps: 30,
    sourceUrl: `${UNISWAP_V4_REGISTRY}/5042.json`,
    reviewedAt: ARC_REVIEWED,
  },
  // Arbitrum, OP, Polygon and Avalanche: Uniswap's own v2 deployments, verified on-chain 2026-09-27
  // (router.factory() and router.WETH() match; canonical pair init hash) in chains-research/*.json.
  10: uniV2("0x0c3c1c532f1e39edf36be9fe0be1410313e074bf", "0x4a7b5da61326a6379179b40d00f57e5bbdc962c2"),
  137: uniV2("0x9e5a52f57b3038f1b8eee45f28b3c1967e22799c", "0xedf6066a2b290c185783862c7f4776a2c8077ad1"),
  42161: uniV2("0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9", "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24"),
  43114: uniV2("0x9e5a52f57b3038f1b8eee45f28b3c1967e22799c", "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24"),
  8453: uniV2("0x8909dc15e40173ff4699343b6eb8132c65e18ec6", "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24"),
  11155111: uniV2("0xf62c03e08ada871a0beb309762e260a7a6a880e6", "0xee567fe1712faf6149d80da1e6934e354124cfe3"),
  // Pad v3.1 eight (2026-10-15, chains-research-8/<key>.json). Uniswap's own v2 where it exists
  // (canonical init hash, router.WETH() = the wrapped native):
  57073: uniV2("0xfe57a6ba1951f69ae2ed4abe23e0f095df500c04", "0xb3fb126acdd5adca2f50ac644a7a2303745f18b4"), // Ink
  130: uniV2("0x1f98400000000000000000000000000000000002", "0x284f11109359a7e1306c3e447ef14d38400063ff"), // Unichain
  480: uniV2("0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f", "0x541ab7c31a119441ef3575f6973277de0ef460bd"), // World Chain
  196: uniV2("0xdf38f24fe153761634be942f9d859f3dba857e95", "0x182a927119d56008d921126764bf884221b10f59"), // X Layer
  // ...and the main Uniswap-v2-ABI fork elsewhere (own init hashes; nothing here computes a pair):
  5000: forkV2("merchant-moe-v2", "Merchant Moe v2", "0x5bef015ca9424a7c07b68490616a4c1f094bedec", "0xeaee7ee68874218c3558b40063c42b82d3e7232a", "https://docs.merchantmoe.com"),
  80094: forkV2("kodiak-v2", "Kodiak v2", "0x5e705e184d233ff2a7cb1553793464a9d0c3028f", "0xd91dd58387ccd9b66b390ae2d7c66dbd46bc6022", "https://documentation.kodiak.finance"),
  14: forkV2("sparkdex-v2", "SparkDEX v2", "0x16b619b04c961e8f4f06c10b42fdabb328980a89", "0x4a1e5a90e9943467fad1acea1e7f0e5e88472a1e", "https://docs.sparkdex.ai"),
  1329: forkV2("dragonswap-v1", "DragonSwap v1", "0x71f6b49ae1558357bbb5a6074f1143c46cbca03d", "0xa4cf2f53d1195addde9e4d3aca54f556895712f2", "https://docs.dragonswap.app"),
  // zkSync Era (pad v3.1 zkSync, 2026-10-15): no Uniswap v2 there; PancakeSwap v2 is the v2-ABI venue.
  // router.factory()/WETH() read on chain; the hash is the factory's own INIT_CODE_PAIR_HASH (a zkSync
  // bytecode hash - preflight compares it, nothing computes a pair from it). contracts/ops/pad-v3.1-zksync.
  324: pancakeV2("0xd03d8d566183f0086d8d09a84e1e30b58dd5619d", "0x5aeaf2883fbf30f3d62471154eda3c0c1b05942d", "0x1cb011040b91cd937ddff2327f17c9690653b05b6506e830baadf2493468d657"),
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
