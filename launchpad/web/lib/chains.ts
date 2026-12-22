import base from "./generated/base.json";
import robinhood from "./generated/robinhood.json";
import arc from "./generated/arc.json";
import arcTestnet from "./generated/arc-testnet.json";
import { mirrorQuoteAssets } from "./mirrors";
import capTable from "./generated/capUnits.json";
import ethereumSepolia from "./generated/ethereum-sepolia.json";
import baseSepolia from "./generated/base-sepolia.json";
import robinhoodTestnet from "./generated/robinhood-testnet.json";
import opSepolia from "./generated/op-sepolia.json";
import unichainSepolia from "./generated/unichain-sepolia.json";
import arbitrumSepolia from "./generated/arbitrum-sepolia.json";
// 2026-11-07 testnet wave (contracts/ops/pad-v3.2-testnets-2026-11-07): pad v3.2 + canonical Uniswap v3/v2 we deployed
import giwaTestnet from "./generated/giwa-testnet.json";
import litvmTestnet from "./generated/litvm-testnet.json";
import bnbl1Devnet from "./generated/bnbl1-devnet.json";
import nvnmTestnet from "./generated/nvnm-testnet.json";
import ostiaDevnet from "./generated/ostia-devnet.json";
import { externalV2For, externalV4For } from "./externalVenues";
import { APP_SWAP_FEE_BPS } from "./appFee";
import { applyPadNext, PAD_NEXT } from "./padNext";
import { DEFAULT_CURVE_GRAD_TARGET, DEFAULT_CURVE_VIRTUAL_BASE, curveCustomMin, parseCurveCustom, type CurveCustomConfig } from "./curveCustom";
// Sui/Aptos MAINNET launchpads: written by the publish watcher; null (absent) until deployed.
import moveMainnetJson from "./generated/move-mainnet.json";
import { moveMainnetConfigs } from "./move/mainnet";
import zkSyncManifest from "./generated/zksync-mainnet.json";
import { ZKSYNC, zkSyncTarget } from "./zksync/profile";

// The launchpad targets Base, Robinhood Chain, and Arc. Each entry is backed by
// a deployment, but the generated Arc entry is a LOCAL rehearsal that borrows the
// testnet chain id; its localhost contracts do not exist on Arc's public testnet.
// Public network support only becomes live after its own deployment JSON is written.
export interface Deployment {
  chainId: number;
  key: string;
  rpcUrl: string;
  // True when this chainId is a REAL network where value is real. Value-handling paths
  // (launch, trade) use it to refuse the shared server dev wallet: a token deployed from
  // the server EOA has the platform as creator, so the user could never own the token,
  // its fee stream, or its locked LP. Declared in META (the generated deployment JSON
  // has no such field), optional here so the `as Deployment` casts below still compile.
  mainnet?: boolean;
  baseSymbol: string; // the WRAPPED base asset symbol (WETH / USDC)
  baseDecimals?: number; // decimals of the base asset (18 today; sourced from the deploy)
  // Set ONLY where it has been verified that the chain has no Uniswap-v2-style DEX at all.
  // It turns the v2 venue's disabled copy from "not deployed yet" into "cannot be", which is
  // a claim about someone else's chain - so it must never be inferred from a missing
  // `v2Factory` entry. A chain we simply have not looked at says "not yet" and is right.
  noV2?: boolean;
  // FALSE where the base asset is NOT the wrapped form of the gas token. Both LaunchBundler
  // entry points are `payable` and wrap what you send via `IWrappedNative(base).deposit{value}`,
  // which is right on WETH/WMON/WBNB chains and impossible on Arc: there the gas token IS the
  // base (Circle USDC at 0x3600...), which has no deposit(). Verified on chain - the call
  // reverts "Blocked address". Defaults to true so no existing chain changes behaviour.
  baseIsWrappedNative?: boolean;
  fromBlock: number; // event scan start (fork block on Base; ~0 on fresh chains)
  feeTier: number;
  // Each OPTIONAL and absence-is-meaningful (the UI disables the venue rather than starting a
  // flow that can't finish): `v4Launcher` = our Uniswap-v4+TaxHook venue; `v2Launcher` = our
  // Uniswap-v2 venue; `v2Factory`/`v2Router` = the CHAIN'S OWN v2 (not ours). Two v2 failure modes
  // the UI distinguishes: no `v2Factory` = chain has no v2 at all (e.g. Plasma); `v2Factory` but no
  // `v2Launcher` = exists, not deployed. `v2Factory` is never derived from an init-code hash (BSC=
  // Pancake, others=Uniswap fork; hashes differ) - V2Launcher takes it as a ctor arg.
  contracts: {
    factory: string;
    weth: string;
    launchpad: string;
    locker: string;
    router: string;
    presaleVault?: string;
    // LaunchBundler (contracts/src/LaunchBundler.sol): optional paid multi-wallet opening bundle
    // for CURVE launches. Absent = the create page hides the bundle option on this chain.
    bundler?: string;
    // THE DEX, not the launchpad. `swapRouter` is our ArcSwapRouter (any token, any enabled
    // tier, platform fee off the input); `quoter` is the chain's own Uniswap QuoterV2, which
    // we only read. Kept apart from `router` deliberately: LaunchRouter authenticates a pool
    // by asking the pad `poolOf(token)` and therefore cannot trade anything we did not launch.
    swapRouter?: string;
    quoter?: string;
    // CappedSwapRouter: the SAME router with one extra rule - it reverts any trade that moves
    // the pool more than 5%, measured from the pool's own pre-trade sqrtPrice against what
    // actually landed. Deliberately NOT the default venue: on a fresh launch the pool is
    // single-sided and thin, so a 5% cap would refuse nearly every opening buy. It exists for
    // pools that must not depeg from an off-chain reference - the tokenized-stock mirrors -
    // where a 5% band is the product, not a safety rail.
    cappedSwapRouter?: string;
    /** HoodPool DLMM - the Meteora-shaped venue: a bin AMM where liquidity sits in discrete
     *  price bins (no slippage at all inside a bin) with a volatility-scaled dynamic fee, plus
     *  a dynamic bonding curve that graduates into it. All four are required together; a
     *  factory without a router makes pools nobody can trade. `dlmmMaxBinsPerSide` is the
     *  chain's gas budget, not a taste: graduation mints every bin in ONE transaction, and Arc
     *  refuses any transaction above 2**24 gas. */
    dlmmFactory?: string;
    dlmmRouter?: string;
    dlmmQuoter?: string;
    dlmmLaunchpad?: string;
    dlmmMaxBinsPerSide?: number;
    /** v3 fee tiers this chain's factory actually enables, cheapest first. Omitted = the
     *  common four. A tier the factory does not enable can never hold a pool, so quoting it
     *  spends a call per size on something that cannot exist; missing a tier that IS enabled
     *  hides real liquidity, which is the expensive direction. */
    feeTiers?: number[];
    // PRIOR launchpad deployments on this same chain, kept so tokens launched by a pad we
    // have since replaced (e.g. the BSC redeploy from Uniswap-v3 to PancakeSwap-v3) do not
    // vanish from the feed and the token page. The read layer enumerates `allTokens` from
    // these too and resolves each token's `getLaunch` against whichever pad actually owns it.
    // Newest launches live on `launchpad`; these are read-only history.
    legacyLaunchpads?: string[];
    v4Launcher?: string;
    // Dedicated Arc-native-USDC launch path - a prototype, kept separate and NOT aliased to
    // `launchpad`/`router`.
    //
    // The reason it existed no longer holds: the generic pad gained an immutable `BASE_IS_18`
    // and runs V3LP-only against a 6-decimal base, which is what Arc mainnet now uses (pad v2,
    // 0x059A7842…). The stale version of this comment claimed the generic pad "assumes an
    // 18-decimal wrapped base", and the client guard that enforced that assumption blocked
    // EVERY Arc launch until 2026-09-16. Left here because the prototype is still referenced
    // by its own client and tests, not because the generic pad cannot serve Arc.
    arcV3Launcher?: string;
    arcV3Router?: string;
    /** ArcV4Launcher (Uniswap v4, LP locked forever, on-chain platform fee). Its venue, hook and
     *  PoolManager are read from the launcher itself. Env: NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET. */
    arcV4Launcher?: string;
    v2Launcher?: string;
    v2Factory?: string;
    v2Router?: string;
    // CurveGraduator (+ its V2LpLocker) a curve graduates through; set when DeployMainnet gets a
    // V2_FACTORY. Presence = "this chain's curves graduate onto a v2 PAIR" (fee-on-transfer both
    // legs), statable before launch; per-token truth is getLaunch(token).gradV2.
    // ⚠ BSC: the JSON lacks it (DeployMainnet writes JSON, then DeployBSC wires the graduator) -
    // set NEXT_PUBLIC_CURVE_GRADUATOR_BSC_MAINNET. See curveGraduatorFor().
    curveGraduator?: string;
    curveV2Locker?: string;
    // OUR V2DividendRouter (constructed against `v2Router` as pricer + `v2Launcher`), not the
    // chain's periphery. Absent = no buy-side quote skim on this chain.
    // See v2DividendRouterFor() below.
    v2DividendRouter?: string;
    // PadFeeRouter (pad v3.2 DeployMainnet writes it as `contracts.padFeeRouter`): the app fee taken
    // atomically in the trade. Env: NEXT_PUBLIC_PAD_FEE_ROUTER_<KEY>. See padFeeRouterFor().
    padFeeRouter?: string;
    // The pad's PlatformSupply (also read live from `pad.platformSupply()`); informational here.
    platformSupply?: string;
    // Bundler / presale vault of REPLACED pads, by lower-case pad address. Written only by the pad switch
    // (lib/padNext.ts); read through lib/padTools.ts. Absent on every chain that has had no switch.
    padTools?: Record<string, { bundler?: string; presaleVault?: string }>;
  };
  quotes?: QuoteAsset[]; // LP pairing options
  /**
   * PRESENT ONLY WHERE THE CURRENT PAD HAS `launchCurve` - a creator-chosen starting virtual
   * base (see lib/curveCustom.ts). `minVirtualBase` is that pad's `MIN_CURVE_VIRTUAL_BASE()`,
   * wei of base, as a decimal string. Written by the deploy rewire (the deploy plan JSON calls
   * it `minCurveVirtualBase`, and a generated deployment carrying that top-level field is read
   * as this one). Absent = the pad predates custom curves: nothing asks it for `curveOf`, every
   * curve on it is the default 2 / 8 one, and the /dev EVM panel does not list the chain.
   * Legacy pads (`contracts.legacyLaunchpads`) never have it, whatever this says.
   */
  curveCustom?: CurveCustomConfig;
  // An optional narrower list for the direct V2 venue. A quote can be useful for V3 while
  // lacking the V2 exit market required for holder dividends, so V2 must not blindly inherit
  // every chain-wide quote.
  v2Quotes?: QuoteAsset[];
  demoTokens: string[];
}

export type QuoteAsset = {
  address: string;
  symbol: string;
  decimals: number;
  /** Largest USDC trade that stays inside CappedSwapRouter's 5% cap, as measured when this
   *  entry was written. A SNAPSHOT used for ordering and for a first paint - depth moves, so
   *  anything that acts on it re-measures live. `null` = the chain's own base asset, where
   *  the question does not arise. `undefined` = never measured, which is not the same as
   *  zero and must not render as "thin". */
  maxImpactUsd?: number | null;
};

/** The pairing (quote) assets a chain offers, always including the base as first.
 *  Takes a bare `Deployment` (LaunchpadChain extends it) so the preflight checker can call
 *  it for a mainnet target that has no META/label attached yet. */
export function quotesFor(c: Deployment): QuoteAsset[] {
  const listed = c.quotes && c.quotes.length
    ? c.quotes.filter((q) => !blocklistableQuoteHidden(c, q))
    : [{ address: c.contracts.weth, symbol: c.baseSymbol, decimals: c.baseDecimals ?? 18 }];
  // Uni mirrors (UniTSLA…) on a chain that has them: offered where the pad allows each one.
  const have = new Set(listed.map((q) => q.address.toLowerCase()));
  return [...listed, ...mirrorQuoteAssets(c.chainId).filter((q) => !have.has(q.address.toLowerCase()))];
}

/** zkSync v2: LaunchRouter pays its fee and tax in the quote INLINE, so a fee or tax receiver
 *  blocklisted by USDC/USDT would make every sell through our router revert (direct pool sells
 *  still work). Until the escrow fix ships there, new launches do not pair against those. */
function blocklistableQuoteHidden(c: Deployment, q: QuoteAsset): boolean {
  return c.chainId === 324 && /^USD[CT]/i.test(q.symbol);
}

/** The quotes that are both allow-listed on V2Launcher and safe for V2 dividends. */
export function v2QuotesFor(c: Deployment): QuoteAsset[] {
  if (c.v2Quotes && c.v2Quotes.length) return c.v2Quotes;
  return quotesFor(c);
}

/** A non-EVM (Move) launchpad - Sui or Aptos. These chains are read through
 *  lib/server/moveRead.ts (their own JSON-RPC), never the EVM/viem path. */
export interface MoveConfig {
  vm: "sui" | "aptos";
  network: string; // devnet | testnet | mainnet
  rpcUrl: string; // aptos: fullnode REST base (.../v1) | sui: a JSON-RPC endpoint the wallet SDK can use
  graphqlUrl?: string; // sui: public fullnode JSON-RPC is deprecated; reads go via GraphQL
  explorer: string; // object/account explorer base (no trailing slash)
  explorerSuffix?: string; // e.g. "?network=testnet"
  // Server-side read endpoints, tried in order. Browsers use rpcUrl. Aptos Labs meters by public
  // IP and Vercel's egress IPs are shared with everyone else's functions, so the server reads
  // elsewhere first and falls back to Aptos Labs.
  readRpcUrls?: string[];
  module: string; // "launchpad"
  decimals: number; // launched tokens: 6 on both launchpads
  nativeDecimals: number; // SUI=9 / APT=8
  // ── the UniPad multi-token launchpads (contracts/{aptos,sui}/pad_launch) ──
  // Aptos: the module account, and the registry object that owns every market
  moduleAddress?: string;
  registryAddress?: string;
  // Sui: the published package and the shared Launchpad object
  packageId?: string;
  launchpadObject?: string;
  // Sui: the latest UPGRADED package version. Calls of functions added by an upgrade target it;
  // types (Market, Trade) keep the original packageId.
  latestPackageId?: string;
  // ── the retired single-token demo curve (kept optional so an old config still parses) ──
  coinType?: string;
  curveObject?: string;
  tokenName?: string;
  tokenSymbol?: string;
  curve?: { base_price: number; slope: number; scale: number; fee_bps: number };
  // ── optional, added for the mainnet launchpads (absent = previous behaviour) ──
  // Aptos: which launchpad ABI the module speaks. "v3" adds create_v3, quote_buy_for, launch
  // rules and bundles; absent = "v2".
  aptosAbi?: "v2" | "v3";
  // Aptos: the indexer GraphQL endpoint (default https://api.<network>.aptoslabs.com/v1/graphql).
  indexerUrl?: string;
  // Aptos: earlier launchpad modules on this network whose markets stay readable and tradable
  // after the network moves to a new module address (the feed merges them).
  legacy?: { moduleAddress: string; registryAddress?: string; aptosAbi: "v2" }[];
  // Sui: the shared Launchpad's initial shared version, when the deploy record carries it.
  launchpadInitialSharedVersion?: string;
}

export interface LaunchpadChain extends Deployment {
  label: string;
  color: string; // primary accent (matches the chain's brand)
  accent2: string; // secondary accent for gradients/glow
  nativeSymbol: string; // the NATIVE coin symbol (what getBalance returns)
  kind?: "evm" | "move"; // "move" = Sui/Aptos, read via lib/server/moveRead (no viem/wagmi)
  move?: MoveConfig; // present iff kind === "move"
  explorer?: string;
  // Blockscout instance base URL (no trailing slash). Blockscout gives KEYLESS
  // full-history eth_getLogs (via /api/eth-rpc) + token holders + first-tx (wallet age)
  // REST APIs - the data source for the real chart, holders, and holder ages, since the
  // free public RPCs refuse archive getLogs. Absent → those features degrade gracefully.
  blockscout?: string;
  logStep?: number; // max block span per eth_getLogs call on this chain's RPC
  logRpcUrl?: string; // separate RPC just for log sweeps (bigger getLogs window than the main RPC)
  logConcurrency?: number; // max parallel eth_getLogs windows (default 8; lower for a rate-limited log RPC)
  note: string;
  dex: string;
}

type Meta = { label: string; color: string; accent2: string; nativeSymbol: string; explorer?: string; blockscout?: string; logStep?: number; logRpcUrl?: string; logConcurrency?: number; note: string; dex: string; mainnet: boolean };

const META: Record<string, Meta> = {
  "zksync-mainnet": {
    label: "ZKsync Era", color: "#627eea", accent2: "#22d3ee", nativeSymbol: "ETH",
    // mainnet.era.zksync.io caps getLogs by RESULT count (10,000), not by range: a 500k-block
    // address-filtered window answered, and 10k blocks of WETH (the busiest log source) returned
    // 7,439 (measured 2026-10-15). 9,000 matches the other chains.
    // Blockscout indexes Era at the head (2026-10-16: /api/eth-rpc answers chainId 0x144, a
    // full-history getLogs of the pad in ~1 s, token holders/counters and txlist), so the chart,
    // tape, holders, wallet ages, presale counts and full approvals read it as on Base.
    explorer: ZKSYNC.explorer, blockscout: "https://zksync.blockscout.com", logStep: 9000,
    note: "ZKsync Era · ETH gas · mainnet chainId 324", dex: "Uniswap v3 + PancakeSwap v2", mainnet: true,
  },
  base: {
    label: "Base",
    color: "#3b82f6", // Coinbase blue
    accent2: "#22d3ee", // cyan
    nativeSymbol: "ETH",
    explorer: "https://basescan.org",
    blockscout: "https://base.blockscout.com",
    logStep: 9000,
    note: "Coinbase L2 · ETH gas",
    dex: "Uniswap v3",
    mainnet: true, // chainId 8453 - a connected wallet here broadcasts to REAL Base
  },
  robinhood: {
    label: "Robinhood Chain",
    color: "#22c55e", // Robinhood green
    accent2: "#5eead4", // teal-mint
    nativeSymbol: "ETH",
    explorer: "https://robinhoodchain.blockscout.com",
    blockscout: "https://robinhoodchain.blockscout.com",
    logStep: 9000,
    note: "Arbitrum Orbit L2 · ETH gas · mainnet chainId 4663",
    dex: "Uniswap v3",
    mainnet: true, // chainId 4663 is Robinhood Chain mainnet
  },
  "robinhood-testnet": {
    label: "Robinhood Testnet",
    color: "#22c55e",
    accent2: "#5eead4",
    nativeSymbol: "ETH",
    explorer: "https://explorer.testnet.chain.robinhood.com",
    blockscout: "https://explorer.testnet.chain.robinhood.com",
    logStep: 9000,
    note: "Robinhood testnet · ETH gas · chainId 46630",
    dex: "self-hosted Uniswap v3-core",
    mainnet: false,
  },
  arc: {
    label: "Arc local rehearsal",
    color: "#a855f7", // violet
    accent2: "#22d3ee", // cyan (aurora)
    nativeSymbol: "USDC",
    // Deliberately no explorer: generated/arc.json points at localhost contracts.
    // Linking those addresses to Arc's public explorer would imply a deployment that
    // does not exist. Official testnet identifiers are tracked by the mainnet guard below.
    logStep: 9000,
    note: "Local Arc-shaped rehearsal · no public deployment",
    dex: "self-hosted Uniswap v3-core",
    mainnet: false,
  },
  "arc-testnet": {
    label: "Arc Testnet",
    color: "#6542F4",
    accent2: "#38bdf8",
    nativeSymbol: "USDC",
    explorer: "https://testnet.arcscan.app",
    logStep: 9000,
    note: "Public Arc testnet · USDC gas · 0xVault deployment pending",
    dex: "Network live · launch venues pending",
    mainnet: false,
  },
  // GIWA Sepolia (Upbit/Dunamu OP Stack L2, chain 91342). No Uniswap there: the canonical Uniswap v3 factory
  // (owner 0xdead) and v2 factory + Router02 (feeToSetter 0xdead) are ours, deployed 2026-11-07 with pad v3.2
  // (curves graduate onto the v2 pair with the on-chain levy). Hidden on production: testnet, so only builds
  // that name it in NEXT_PUBLIC_CHAINS serve it.
  "giwa-testnet": {
    label: "GIWA Sepolia",
    color: "#0A3CFF", // Upbit blue
    accent2: "#60a5fa",
    nativeSymbol: "ETH",
    explorer: "https://sepolia-explorer.giwa.io",
    blockscout: "https://sepolia-explorer.giwa.io",
    logStep: 9000,
    note: "Upbit's GIWA testnet · ETH gas · test funds only",
    dex: "Uniswap v2 + v3 (canonical, UniPad-deployed)",
    mainnet: false,
  },
  // LitVM LiteForge (Litecoin's EVM L2, Arbitrum Orbit settling to Sepolia, zkLTC gas, chain 4441). Same 2026-11-07
  // stack as GIWA: canonical Uniswap v3/v2 we deployed + pad v3.2; base is our WzkLTC (src/WNative.sol), the chain
  // ships no wrapped zkLTC. Hidden on production (testnet). Endpoints moved from Caldera to Zeeve on 2026-11-11 (state kept).
  "litvm-testnet": {
    label: "LitVM LiteForge",
    color: "#345D9D", // Litecoin blue
    accent2: "#93c5fd",
    nativeSymbol: "zkLTC",
    explorer: "https://explorer.testnet.liteforge.zeeve.net",
    blockscout: "https://explorer.testnet.liteforge.zeeve.net",
    logStep: 9000,
    note: "Litecoin's EVM L2 testnet · zkLTC gas · test funds only",
    dex: "Uniswap v2 + v3 (canonical, UniPad-deployed)",
    mainnet: false,
  },
  // BNB Chain's New L1 devnet (chain 1105; public devnet since 2026-10-29, BNB gas bridged from BSC Testnet). Same
  // stack as GIWA, live 2026-11-11: canonical Uniswap v3/v2 we deployed + pad v3.2 on our WBNB (src/WNative.sol).
  // Measured: eth_getLogs refuses more than 1,000 blocks and blocks are 200 ms, so logStep 900 = 3 minutes of chain
  // per window (a day of history is ~480 windows); base fee is pinned to 0 and a zero tip is refused (wallets read
  // eth_maxPriorityFeePerGas, 0.001 gwei). The devnet resets without notice. Hidden on production (testnet).
  "bnbl1-devnet": {
    label: "BNB New L1 Devnet",
    color: "#F0B90B", // BNB yellow
    accent2: "#fde68a",
    nativeSymbol: "BNB",
    explorer: "https://3c88a668d99f13eb2b89.com", // newL1Trace, the explorer BNB Chain's own docs link
    logStep: 900,
    note: "BNB Chain's new L1 devnet · BNB gas · test funds only",
    dex: "Uniswap v2 + v3 (canonical, UniPad-deployed)",
    mainnet: false,
  },
  // NVNM Chain testnet (Inveniam's L1, chain 787111 nvnm-testnet-1: Cosmos-EVM, gas = mantraUSD "mUSD", 18 decimals).
  // Same stack as GIWA, live 2026-11-11 on our WmUSD (src/WNative.sol). It mirrors NVNM's first-generation mainnet
  // (chain 1611). The team's NEXT testnet (787223, no native coin) is a different stack and is NOT this entry.
  // eth_getLogs allows a 10,000-block distance. Hidden on production (testnet).
  "nvnm-testnet": {
    label: "NVNM Testnet",
    color: "#7C5CFF",
    accent2: "#c4b5fd",
    nativeSymbol: "mUSD",
    explorer: "https://explorer.evm.testnet.nvnmchain.io",
    blockscout: "https://explorer.evm.testnet.nvnmchain.io",
    logStep: 9000,
    note: "NVNM Chain testnet · mUSD gas · test funds only",
    dex: "Uniswap v2 + v3 (canonical, UniPad-deployed)",
    mainnet: false,
  },
  // Rome Ostia DevNet (Rome Protocol's zk-EVM for Canton, chain 770101, reth, gas = Test ROME). Same stack as GIWA,
  // live 2026-11-11 on our WtROME (src/WNative.sol); the chain has no helper contracts at all (no Multicall3,
  // Permit2 or CREATE2 deployer). A devnet: expect resets. Curve floor is 10 tROME (the faucet pays 1 a day).
  // Hidden on production (testnet).
  "ostia-devnet": {
    label: "Rome Ostia DevNet",
    color: "#E0533D",
    accent2: "#fdba74",
    nativeSymbol: "tROME",
    explorer: "https://ostia.devnet.romeprotocol.xyz",
    logStep: 9000,
    note: "Rome Protocol's Canton zk-EVM devnet · tROME gas · test funds only",
    dex: "Uniswap v2 + v3 (canonical, UniPad-deployed)",
    mainnet: false,
  },
  "base-sepolia": {
    label: "Base Sepolia",
    color: "#3b82f6", // Coinbase blue
    accent2: "#22d3ee", // cyan
    nativeSymbol: "ETH",
    explorer: "https://sepolia.basescan.org",
    blockscout: "https://base-sepolia.blockscout.com",
    logStep: 9000,
    note: "Base testnet · public · ETH gas",
    dex: "Base Sepolia Uniswap v3",
    mainnet: false,
  },
  "ethereum-sepolia": {
    label: "Ethereum Sepolia",
    color: "#627eea", // Ethereum periwinkle
    accent2: "#22d3ee", // cyan
    nativeSymbol: "ETH",
    explorer: "https://sepolia.etherscan.io",
    blockscout: "https://eth-sepolia.blockscout.com",
    logStep: 9000,
    note: "Ethereum testnet · public · ETH gas",
    dex: "Sepolia Uniswap v3",
    mainnet: false,
  },
  "op-sepolia": {
    label: "OP Sepolia",
    color: "#ff0420", // Optimism red
    accent2: "#ff6b7a",
    nativeSymbol: "ETH",
    explorer: "https://testnet-explorer.optimism.io",
    blockscout: "https://testnet-explorer.optimism.io",
    logStep: 9000,
    note: "Optimism testnet · OP Stack · ETH gas",
    dex: "self-hosted Uniswap v3-core",
    mainnet: false,
  },
  "unichain-sepolia": {
    label: "Unichain Sepolia",
    color: "#ff007a", // Uniswap pink
    accent2: "#f472b6",
    nativeSymbol: "ETH",
    explorer: "https://unichain-sepolia.blockscout.com",
    blockscout: "https://unichain-sepolia.blockscout.com",
    logStep: 9000,
    note: "Uniswap's L2 testnet · OP Stack · ETH gas",
    dex: "self-hosted Uniswap v3-core",
    mainnet: false,
  },
  "arbitrum-sepolia": {
    label: "Arbitrum Sepolia",
    color: "#28a0f0", // Arbitrum blue
    accent2: "#7dd3fc",
    nativeSymbol: "ETH",
    explorer: "https://sepolia.arbiscan.io",
    blockscout: "https://arbitrum-sepolia.blockscout.com",
    logStep: 9000,
    note: "Arbitrum testnet · Nitro · ETH gas",
    dex: "self-hosted Uniswap v3-core",
    mainnet: false,
  },
  "bnb-testnet": {
    label: "BNB Testnet",
    color: "#F0B90B",
    accent2: "#fde68a",
    nativeSymbol: "tBNB",
    explorer: "https://testnet.bscscan.com",
    logStep: 900,
    note: "BNB testnet · PancakeSwap v2 rehearsal",
    dex: "PancakeSwap v2 (testnet)",
    mainnet: false,
  },
  // ── REAL MAINNETS (launch targets, NOT yet deployed) ───────────────────────────────
  // These carry no launchpad/locker/router address. See MAINNET_TARGETS below.
  "arc-mainnet": {
    label: "Arc",
    color: "#acc6e9",
    accent2: "#416d91",
    // USDC IS the gas token on Arc. The native 18-dp balance and the 0x3600 ERC-20 view at
    // 6 dp are one balance, exactly 1e12 apart.
    nativeSymbol: "USDC",
    // Owner's pick 2026-10-30. Like arc-scan.org it puts bots through a Cloudflare check (people pass
    // it), so nothing here FETCHES it: it is the link people click.
    // Etherscan's Arc explorer (api.etherscan.io/v2/chainlist: "Arc Mainnet", 5042, active); /address, /token, /tx
    // like Blockscout. API reads stay on Circle's Blockscout (explorer.arc.io).
    explorer: "https://arc.etherscan.io",
    // LOG SWEEPS GO TO THE PUBLIC ENDPOINT, NOT THE KEYED ONE. Re-measured 2026-09-16 against
    // the keyed dRPC endpoint we use for normal reads: eth_getLogs succeeds at a 100-block
    // span and is REFUSED at 128, every time, with the message "ranges over 10000 blocks are
    // not supported on free plan". That message is wrong by two orders of magnitude, and
    // believing it is what broke the trade tape - a 9000-block step failed on every call, and
    // the route reports a failed scan and an empty history identically ({trades: []}), so the
    // token page said "No trades yet" for tokens that had traded.
    //
    // https://rpc.arc-scan.org answered a 4,000-block span then, but is DEAD since 2026-10-15
    // (Cloudflare 530 / 1033). Re-measured 2026-10-16: https://rpc.mainnet.arc.io answers a
    // 5,000-block span (refuses 10,000) and returns the pad's historical logs (block 21,174,437).
    logRpcUrl: "https://rpc.mainnet.arc.io",
    // Re-measured 2026-10-16: rpc.mainnet.arc.io serves exactly 10,000 blocks inclusive
    // (from..from+9999) and refuses 10,001 ("requested range too large"). A window here is
    // [lo, lo+logStep], i.e. logStep+1 blocks, so 9000 = 9,001 blocks with headroom - a third of
    // the calls the old 3000 cost on a 5M-block history.
    logStep: 9000,
    // It also RATE-LIMITS getLogs per IP (-32005 "rate limit exceeded" inside HTTP 200): 8 in
    // parallel = 9 of 48 answered, 2-wide mostly refused, one at a time 250 ms apart 40 of 40.
    // The default 8/12-wide sweeps lost most windows silently, which is how a traded token's tape
    // came back [] ("No trades yet"). 1 = every Arc log sweep in the process shares ONE paced slot
    // (lib/server/logSweep.ts logGate); getCode/getBlock/eth_call are not limited and stay parallel.
    logConcurrency: 1,
    note: "Circle L1 · USDC gas · REAL FUNDS",
    dex: "Uniswap v3",
    mainnet: true,
  },
  "base-mainnet": {
    label: "Base",
    color: "#0052FF", // Base blue (brand)
    accent2: "#22d3ee",
    nativeSymbol: "ETH",
    explorer: "https://basescan.org",
    blockscout: "https://base.blockscout.com", // verified: /api/eth-rpc answers 200
    logStep: 9000,
    note: "Coinbase L2 · ETH gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "ethereum-mainnet": {
    label: "Ethereum",
    color: "#627eea",
    accent2: "#a5b4fc",
    nativeSymbol: "ETH",
    explorer: "https://etherscan.io",
    blockscout: "https://eth.blockscout.com", // verified: /api/eth-rpc answers 200
    logStep: 9000,
    note: "L1 · ETH gas · REAL FUNDS · expensive",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "bsc-mainnet": {
    label: "BNB Chain",
    color: "#F0B90B",
    accent2: "#fde68a",
    nativeSymbol: "BNB",
    explorer: "https://bscscan.com",
    // No public Blockscout for BSC (bsc.blockscout.com 404s) and the public RPC caps getLogs
    // at ~10 blocks. drpc's BSC endpoint serves ~5000-block filtered getLogs keyless, so route
    // log scans there (clientsFor() picks logRpcUrl for the logClient). logStep 900 stays under
    // drpc's free window.
    logRpcUrl: "https://bsc.drpc.org",
    logStep: 900,
    note: "BNB L1 · BNB gas · REAL FUNDS",
    dex: "PancakeSwap v3 + PancakeSwap v2",
    mainnet: true,
  },
  // Neither of the two below carries a `blockscout` URL, and that is a fact rather than an
  // omission: plasmascan.to and stablescan.xyz are both Etherscan-family explorers (StableScan
  // is built by Etherscan), and /api/v2/stats - the Blockscout v2 REST probe - answers 302 on
  // both while the real Blockscout hosts (plasma.blockscout.com, stable.blockscout.com) 404.
  // So the keyless-archive-getLogs data source does not exist here and the chart / holders /
  // wallet-age features degrade, exactly as documented on `blockscout` above.
  "plasma-mainnet": {
    label: "Plasma",
    color: "#00e58a", // Plasma green
    accent2: "#22d3ee",
    nativeSymbol: "XPL",
    explorer: "https://plasmascan.to",
    logStep: 9000,
    note: "Tether-aligned stablecoin L1 · XPL gas · REAL FUNDS",
    dex: "Uniswap v3 only",
    mainnet: true,
  },
  "stable-mainnet": {
    label: "Stable",
    color: "#26a17b", // Tether green
    accent2: "#5eead4",
    nativeSymbol: "USDT0", // gas IS the stablecoin here - see the target entry below
    explorer: "https://stablescan.xyz",
    logStep: 9000,
    note: "USDT0-gas L1 · REAL FUNDS · v2 only, see notes",
    dex: "Stable v2 only",
    mainnet: true,
  },
  "monad-mainnet": {
    label: "Monad",
    color: "#836EF9", // Monad brand purple
    accent2: "#b3a4ff",
    nativeSymbol: "MON",
    explorer: "https://monadscan.com",
    // rpc.monad.xyz caps eth_getLogs at 100 blocks, and Monad's fast blocks put an old token's
    // trades 100k+ blocks behind head - too many 100-block windows to sweep in budget. drpc
    // serves 900-block filtered getLogs (archive), 9x fewer windows, so log sweeps use it.
    logRpcUrl: "https://monad.drpc.org",
    logStep: 899, // drpc serves up to a ~900-block getLogs window; +1 for the inclusive toBlock
    note: "Monad L1 · 10k TPS · MON gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  // ── Pad v3 targets added 2026-09-27 (facts: contracts/ops/pad-v3-2026-09-26/chains-research) ──
  "arbitrum-one": {
    label: "Arbitrum",
    color: "#28a0f0", // Arbitrum blue
    accent2: "#7dd3fc",
    nativeSymbol: "ETH",
    explorer: "https://arbiscan.io",
    blockscout: "https://arbitrum.blockscout.com",
    logStep: 9000, // arb1.arbitrum.io answers 10k-block filtered getLogs (measured)
    note: "Arbitrum One · Nitro L2 · ETH gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "op-mainnet": {
    label: "OP Mainnet",
    color: "#ff0420", // Optimism red
    accent2: "#ff6b7a",
    nativeSymbol: "ETH",
    explorer: "https://optimistic.etherscan.io",
    blockscout: "https://explorer.optimism.io",
    logStep: 9000,
    note: "OP Stack L2 · ETH gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "polygon-mainnet": {
    label: "Polygon",
    color: "#8247E5", // Polygon purple
    accent2: "#c4b5fd",
    nativeSymbol: "POL",
    explorer: "https://polygonscan.com",
    blockscout: "https://polygon.blockscout.com",
    logStep: 9000, // publicnode serves 10k-block getLogs; polygon-rpc.com is dead (401)
    note: "Polygon PoS · POL gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "avalanche-mainnet": {
    label: "Avalanche",
    color: "#E84142", // Avalanche red
    accent2: "#fca5a5",
    nativeSymbol: "AVAX",
    explorer: "https://snowtrace.io",
    logStep: 9000, // no Blockscout; publicnode serves 10k-block getLogs
    note: "Avalanche C-Chain · AVAX gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "elysium-mainnet": {
    label: "Elysium",
    color: "#34B7DD", // Elysium's brand teal (components/elysium/elysiumTheme.module.css)
    accent2: "#6FCDE8",
    nativeSymbol: "HYPE",
    // no public explorer yet (2026-11-03); logs come from the one public node: <= 10,000 blocks per getLogs
    logStep: 9000,
    logConcurrency: 2,
    note: "Kinetiq's Hyperliquid L2 · HYPE gas · REAL FUNDS",
    dex: "Uniswap v4",
    mainnet: true,
  },
  "hyperevm-mainnet": {
    label: "HyperEVM",
    color: "#97fce4", // Hyperliquid mint
    accent2: "#5eead4",
    nativeSymbol: "HYPE",
    explorer: "https://hyperevmscan.io",
    // The official RPC caps getLogs at 1,000 blocks and rate-limits after ~200 calls;
    // rpc.purroofgroup.com served 10k-block windows (measured 2026-09-27).
    logRpcUrl: "https://rpc.purroofgroup.com",
    logStep: 9000,
    note: "Hyperliquid's EVM · HYPE gas · launches need big blocks · REAL FUNDS",
    dex: "Project X v3",
    mainnet: true,
  },
  // ── Pad v3.1 targets added 2026-10-15 (facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8) ──
  "ink-mainnet": {
    label: "Ink",
    color: "#7132F5", // Ink purple
    accent2: "#b49cfb",
    nativeSymbol: "ETH",
    explorer: "https://explorer.inkonchain.com",
    // (no `blockscout`: since 2026-12-22 the explorer's API answers a server with a browser check, HTTP 403. History is read
    //  from the log RPC below, holders and launch times too: lib/inkpad/server/heldBy.ts)
    // rpc-gel caps getLogs at 1,000 blocks; rpc-qnd (QuickNode) serves 10k at 20 req/s (measured 2026-10-12)
    logRpcUrl: "https://rpc-qnd.inkonchain.com",
    logStep: 9000,
    note: "Kraken's OP Stack L2 · ETH gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "unichain-mainnet": {
    label: "Unichain",
    color: "#F50DB4", // Unichain pink
    accent2: "#f9a8d4",
    nativeSymbol: "ETH",
    explorer: "https://uniscan.xyz",
    blockscout: "https://unichain.blockscout.com",
    // Blockscout's /api/eth-rpc truncates getLogs at 1,000 results; the official RPC serves 10k-block windows
    logRpcUrl: "https://mainnet.unichain.org",
    logStep: 9000,
    note: "Uniswap's OP Stack L2 · ETH gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "worldchain-mainnet": {
    label: "World Chain",
    color: "#000000", // World black
    accent2: "#a3a3a3",
    nativeSymbol: "ETH",
    explorer: "https://worldscan.org",
    blockscout: "https://worldchain-mainnet.explorer.alchemy.com",
    // the official Alchemy public RPC caps getLogs at 100 blocks; Tenderly serves 10k (measured 2026-10-12)
    logRpcUrl: "https://worldchain-mainnet.gateway.tenderly.co",
    logStep: 9000,
    note: "World's OP Stack L2 · ETH gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "xlayer-mainnet": {
    label: "X Layer",
    color: "#000000", // X Layer black
    accent2: "#d4d4d4",
    nativeSymbol: "OKB",
    explorer: "https://www.oklink.com/xlayer",
    logStep: 99, // both official endpoints refuse getLogs over 100 blocks (measured 2026-10-15)
    note: "OKX's OP Stack L2 · OKB gas · REAL FUNDS",
    dex: "Uniswap v3 + Uniswap v2",
    mainnet: true,
  },
  "mantle-mainnet": {
    label: "Mantle",
    color: "#008F6A", // Mantle green
    accent2: "#65d6b4",
    nativeSymbol: "MNT",
    explorer: "https://mantlescan.xyz",
    blockscout: "https://explorer.mantle.xyz",
    logStep: 9000, // rpc.mantle.xyz serves 10k-block getLogs (measured 2026-10-15)
    note: "Mantle L2 · MNT gas · REAL FUNDS",
    dex: "Uniswap v3 (Oku) + Merchant Moe v2",
    mainnet: true,
  },
  "berachain-mainnet": {
    label: "Berachain",
    color: "#814625", // Berachain brown
    accent2: "#f5a35c",
    nativeSymbol: "BERA",
    explorer: "https://berascan.com",
    logStep: 9000, // rpc.berachain.com serves 10k-block getLogs (measured 2026-10-15)
    note: "Berachain L1 · BERA gas · REAL FUNDS",
    dex: "Kodiak v3 + Kodiak v2",
    mainnet: true,
  },
  "flare-mainnet": {
    label: "Flare",
    color: "#E62058", // Flare pink
    accent2: "#f9a8c0",
    nativeSymbol: "FLR",
    explorer: "https://flarescan.com",
    blockscout: "https://flare-explorer.flare.network",
    // the official node prunes state; Ankr's keyless endpoint keeps history and serves 10k-block getLogs (measured 2026-10-15)
    logRpcUrl: "https://rpc.ankr.com/flare",
    logStep: 9000,
    note: "Flare L1 · FLR gas · REAL FUNDS",
    dex: "SparkDEX v3.1 + SparkDEX v2",
    mainnet: true,
  },
  "sei-mainnet": {
    label: "Sei",
    color: "#9E1F19", // Sei red
    accent2: "#f87171",
    nativeSymbol: "SEI",
    explorer: "https://seiscan.io",
    logStep: 1999, // every public Sei EVM endpoint caps getLogs at 2,000 blocks (measured 2026-10-15)
    note: "Sei EVM · SEI gas · 12.5M block gas · REAL FUNDS",
    dex: "Uniswap v3 (Oku) + DragonSwap v1",
    mainnet: true,
  },
};

// ─────────────────────────────────────────────────────────────────────────────────────
//  MAINNET LAUNCH TARGETS
// ─────────────────────────────────────────────────────────────────────────────────────
// Declared inline (not from generated/*.json): until DeployMainnet.s.sol writes the JSON,
// launchpad/locker/router are "" and isDeployed() is false, keeping these out of the app.
// Every address was verified 2026-07-31 two ways - against its cited source and live on-chain
// (getCode non-empty; tokens' symbol()/decimals() match). A wrong mainnet WETH loses real money;
// DeployMainnet re-checks on-chain and reverts if any moved. `fromBlock` is a recent block
// (accidental-enable guard); the deploy script overwrites it.
const MAINNET_TARGETS: Deployment[] = [
  zkSyncTarget(zkSyncManifest.deployment),
  {
    chainId: 5042,
    key: "arc-mainnet",
    // Circle's Arc. The public endpoint is intermittent (it answered eth_chainId from its own
    // gateway config while 503-ing every node method through 2026-09-15); override with a
    // dedicated provider via NEXT_PUBLIC_RPC_ARC_MAINNET. Note such an override is INLINED
    // into the browser bundle, so never put a provider key in it that is not domain-locked.
    // rpc.arc-scan.org is DEAD (530 since 2026-10-15); Circle's own endpoint is the default.
    rpcUrl: "https://rpc.mainnet.arc.io",
    mainnet: true,
    // THE BASE IS 6-DP USDC, NOT AN 18-DP WRAPPED NATIVE. That makes this pad V3LP-ONLY:
    // `Launchpad.BASE_IS_18` is false here, so `_doLaunch` refuses Mode.CURVE (the curve's
    // virtual reserves and graduation target are `ether` literals). `hasCurve()` mirrors that
    // so the create form never offers a venue the contract would revert.
    baseSymbol: "USDC",
    baseDecimals: 6,
    // The gas token IS this asset; there is no wrapper, so the bundler's native path cannot work.
    baseIsWrappedNative: false,
    // The OLDEST pad's deploy block (v1, 21157597), not the newest - the feed sweep starts
    // here, so anything earlier is invisible however it is listed above.
    fromBlock: 21157597, // set to the block our pad lands in, once it is deployed
    // Read on-chain 2026-09-16: feeAmountTickSpacing(3000) = 60 on this factory, so
    // Launchpad's constant FEE_TIER of 3000 is enabled here and the constructor check passes.
    // (Argus uses the 10000 tier, spacing 200, which is also enabled.)
    feeTier: 3000,
    contracts: {
      // Canonical Uniswap v3 factory on Arc - 24,535 bytes on-chain, owner 0xbCA30b54…
      factory: "0xf0dB7B58379503491D857dB50ac9ece64c653918",
      // Arc USDC: the gas token AND the pairing asset. Verified on-chain: symbol() "USDC",
      // decimals() 6. It occupies the `weth` slot because that slot means "the base asset".
      weth: "0x3600000000000000000000000000000000000000",
      // PAD V3, deployed 2026-09-16. Fixes THE OPENING PRICE: every pool before this opened
      // at a ~$1 fully-diluted cap (measured on chain: 1 USDC bought 44.9% of supply), because
      // the price was hardcoded at ~1e-9 quote per token. v3 prices from a market cap -
      // DEFAULT_OPEN_MCAP 5,000, creator-settable 100..10,000,000 - and adds `launchAt`, which
      // sets that cap, optionally arms a buy-only allowlist, and takes the creator's opening
      // buy in the SAME transaction. Selector 0x8d4058ac is in this bytecode and not in v2's.
      //
      // Superseded: PAD V2 (0x059A7842…) added `launchAndBuyV3` - the atomic launch + opening buy
      // that closes the front-run window a bot exploited on the v1 canary (it took 86% of
      // 5 USDC three blocks after the pool opened). Verified on chain: the selector 0xbf2d994c
      // is present in this bytecode and ABSENT from v1.
      //
      // PAD V1 (0x7d8089cb…, router 0x47c00317…, locker 0x0Cd3acfc…, bundler 0x38e4908A…) is
      // still live and still works; the three CANARY test tokens live on it. The app points at
      // exactly ONE pad, so those tokens are not in this feed. Do not point it at both: the
      // indexer keys launches by pad and would have to know about each.
      launchpad: "0xc6f9a1B6836787710CB86d949e9e67b2558E56C1",
      locker: "0x5A36d3F7DEE0B1a3cF03A675A18750fb1D6ebC41",
      router: "0x4727213D5280B57E3eAE6D1eFF981737A7d695f9",
      // Multi-wallet opening bundle, same as BSC/Monad/Robinhood. Its own deploy
      // (script/DeployBundler.s.sol) - DeployMainnet does not create it.
      bundler: "0xf44C3E3C66358465A32F141979608D71d7821551",
      // EVERY Arc pad, oldest last. Three exist because two economics bugs each needed a new
      // immutable deploy: v1 and v2 both opened pools at a ~$1 fully-diluted cap (the price
      // was a compile-time constant), and v2 added atomic launch+buy. Their tokens are real,
      // still trade, and were vanishing from the feed the moment the app repointed - the feed
      // sweep and the per-token pad resolver both read this list, so listing them here brings
      // the whole history back. `launchpad` above stays the ONLY pad new launches go to.
      legacyLaunchpads: [
        "0x059A7842fa9a7167b9a4488be93DCf563c7aa897", // v2 - block 21165937
        "0x7d8089cb104325656f28D40aEa8CF309866Bf167", // v1 - block 21157597
      ],
      // Arc's own Uniswap QuoterV2. Read on chain 2026-09-16: 8,273 bytes, and
      // quoteExactInputSingle answers on the 3000 tier (500/10000 revert where no pool exists,
      // which is the expected shape, not a fault).
      quoter: "0x7dfd4f31be6814d2906bde155c3e1b146eac1468",
      // ArcSwapRouter - the 0.5% DEX. Deployed and verified on chain 2026-09-16: 2,557 bytes,
      // factory() is Arc's v3 factory, feeBps() 50, MAX_FEE_BPS 100. The fee and its recipient
      // are immutable; there is no setter.
      swapRouter: "0xd3cC2Eb49a5bD3498E16458662394268bd865411",
      // CappedSwapRouter - 0.5% fee, plus a 5% max price impact. Deployed and verified
      // (Sourcify exact_match, creation and runtime) on chain 2026-09-20 at block 21864202:
      // 3,405 bytes, MAX_IMPACT_BPS() reads 500 on chain, factory()/feeRecipient()/feeBps()
      // identical to swapRouter above. The cap is a constant with no setter.
      cappedSwapRouter: "0x927AD86dAEb89738101cb955d5744Adf78FED076",
      // HoodPool DLMM, deployed and read back on chain 2026-09-20. Bin-step presets
      // [1, 5, 25, 100, 200]; USDC allow-listed as the quote asset; owner is the deployer.
      // The router carries wnative = address(0) DELIBERATELY - Arc's 0x3600 USDC is a 6-dp
      // ERC-20 view of the native balance, not a WETH9, so there is nothing to wrap and the
      // native convenience paths are disabled rather than left to call a missing deposit().
      dlmmFactory: "0xC32954c20d256ED603e20E23E4a35238EbAFA66F",
      dlmmRouter: "0x22C822585746B55689bfca3D98e53e5643f41061",
      dlmmQuoter: "0xDfC38D7DF91895f24D0C4910D06f2F907a2630Ff",
      dlmmLaunchpad: "0x00427dE8fA16FF283b83F56090DdC941F4b4f99B",
      // 100, not 200: 2*100+1 = 201 bins is the most that fits Arc's 2**24 per-tx gas cap.
      dlmmMaxBinsPerSide: 100,
    },
    // PAIRING ASSETS ON ARC. USDC stays first and stays the default - it is the gas token and
    // carries 9,101 of the chain's 9,365 v3 pools. The rest were found by enumerating every
    // PoolCreated event on Arc's v3 factory and keeping the tokens that sit in three or more
    // pools, then measuring each one's real depth. `maxImpactUsd` is the largest trade that
    // stays inside CappedSwapRouter's 5% cap **IN THE WORSE OF THE TWO DIRECTIONS**, measured
    // 2026-09-21 by binary search against the chain's own quoter. A snapshot for ordering; the
    // create page re-measures live rather than trusting it.
    //
    // WHY THE WORSE DIRECTION, AND NOT THE BUY SIDE. The first version of this list measured
    // only USDC -> asset, and that number is worthless on a one-sided pool. The bridged USDC
    // at 0xc2caf921... measured $1,645,996 of "depth" that way and is the deepest thing on the
    // chain by that metric - while its pool holds 2.91 native USDC against 42,454,660 bridged,
    // so selling 100 of them back returns $2.88. You could put a million in and never get it
    // out. It is NOT listed here for that reason. The asymmetry is not rare either: OPENAI
    // takes $90 in and gives $6 back, SPY $22 in and $4 out, TSLA $16 in and $4 out. A pairing
    // asset is a thing your holders have to be able to LEAVE through.
    //
    // WHY THE EQUITY TICKERS ARE HERE AND WHAT IS AND IS NOT CLAIMED. Investigated 2026-09-21.
    //
    // VERIFIED: each is a real deployed ERC-20 with a live v3 pool against USDC and a
    // share-like supply, and all 13 pass a live transfer test (eth_call `transfer` from their
    // own pool: 13/13 OK, 13/13 `paused() == false`). They trade.
    //
    // NOT VERIFIED, AND NOT CLAIMED ANYWHERE IN THE UI: that any share, unit or asset sits
    // behind them. There is no attestation, no issuer() and no redemption path on chain.
    //
    // WHAT IS KNOWN AND IS UNCOMFORTABLE: all ten equity-named tokens are owned by ONE
    // externally-owned account, 0xb053C334D151374fC19f784EBd543B73701ddfD8 (zero code, so a
    // single private key), and every one of them has a working pause() that key can flip.
    // That address appears in nothing Circle or Arc publishes; there is no Arc registry
    // endorsing them. Circle's own EURC and cirBTC are structurally different - shared
    // implementation, different owners from each other and from this family.
    //
    // ALSO: arcstocks.app runs a SEPARATE set of stock tokens on Arc (NVDA.arc, AAPL.arc)
    // with a real proof-of-reserve page. Zero of its contracts overlap with the list below.
    // Matching a ticker is not matching an asset; these were chosen by address.
    //
    // A creator pairing against one of these is pairing against that contract, not against
    // the company. The create page says so.
    quotes: [
      { address: "0x3600000000000000000000000000000000000000", symbol: "USDC", decimals: 6, maxImpactUsd: null },
      { address: "0x171a4217b86a807a64eb94757db6849fb4bdbaa0", symbol: "cirBTC", decimals: 8, maxImpactUsd: 564919 },
      { address: "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1", symbol: "EURC", decimals: 6, maxImpactUsd: 15174 },
      { address: "0x2ba0f44bdfc17fba30eda9cdbecb908ca45b043b", symbol: "CRCL", decimals: 18, maxImpactUsd: 14779 },
      { address: "0x6505506540dc99f7366316b10e9cf1a584cbd42a", symbol: "NVDA", decimals: 18, maxImpactUsd: 8280 },
      { address: "0xac7896a01a4efd2a647fb1c94a6f1ffef8901488", symbol: "AAPL", decimals: 18, maxImpactUsd: 1545 },
      // TWO CONTRACTS ON ARC CALL THEMSELVES WETH. This is the deeper one ($694 inside the
      // 5% cap); `0xd02d2b38...` is also symbol WETH, also 18dp, and carries $76. The first
      // version of this list shipped the thin one, picked by pool COUNT from a scan that was
      // only 57% finished. Depth, measured, is the tiebreak - and where two assets share a
      // symbol the address is the identity, which is what the test below enforces.
      { address: "0x128cc466b61f542da60c70e3aa11c10e19b84edb", symbol: "WETH", decimals: 18, maxImpactUsd: 1311 },
      { address: "0x0056ed10ea5a504a2cc9bec93aa5fa8258bba0c7", symbol: "AMC", decimals: 18, maxImpactUsd: 348 },
      { address: "0x2b1ca431a12a3f2af63e69c809e743ac766096b8", symbol: "ANTHROPIC", decimals: 18, maxImpactUsd: 201 },
      { address: "0x41b386e03928c70d635606c210717c19dcfc984d", symbol: "GME", decimals: 18, maxImpactUsd: 88 },
      { address: "0xe0e0f32b188198dd6bc49f7091fe6b52aef9f20f", symbol: "SPCX", decimals: 18, maxImpactUsd: 26 },
      { address: "0x9e451f78194ff93e23e0a46668b8e97b568b3d5e", symbol: "OPENAI", decimals: 18, maxImpactUsd: 6 },
      { address: "0x0c3282e55885bb1e8341f8c36da7b16e4f559993", symbol: "SPY", decimals: 18, maxImpactUsd: 4 },
      { address: "0x4d1efa7f5629f89fbdd7950b5ef73403a350ad59", symbol: "TSLA", decimals: 18, maxImpactUsd: 4 },
    ],
    // No seeded demo tokens on a real-funds chain; the feed fills from actual launches.
    demoTokens: [],
  },
  {
    chainId: 8453,
    key: "base-mainnet",
    // Canonical Base RPC. publicnode 403s archive-classed calls ("personal token" wall) -
    // it broke the deploy's own receipt polling. Override with a paid archive endpoint via
    // NEXT_PUBLIC_RPC_BASE_MAINNET - the DAO snapshot guarantee needs archive state.
    rpcUrl: "https://mainnet.base.org",
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    // Pad v3's DeployMainnet run (2026-09-27; the launchpad's creation tx is in block 51862141).
    // The 2026-08-22 pad below never launched a token, so no history lies before this block.
    fromBlock: 51862136,
    feeTier: 3000, // must equal Launchpad.FEE_TIER (3000); tier is enabled on this factory
    contracts: {
      // Uniswap v3 factory - developers.uniswap.org v3 Base deployments; on-chain:
      // feeAmountTickSpacing(3000) = 60, feeAmountTickSpacing(10000) = 200
      factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
      // WETH9 - OP Stack canonical predeploy; on-chain symbol() = "WETH", decimals() = 18
      weth: "0x4200000000000000000000000000000000000006",
      // Pad v3, deployed 2026-09-27 12:53 UTC (block 51862141) via DeployMainnet from 0xa627…4444 after a
      // full rehearsal on a Base fork. Read back on-chain: FEE_TIER() -> 3000, factory() -> the
      // Uniswap v3 factory above, router()/locker()/graduator() -> below, admin() and
      // feeRecipient() -> the deployer EOA; presaleVault.launchpad() and bundler.pad() -> this pad.
      launchpad: "0xc589e49fdda6b67896a9cf9A2856CE5a00cfAA9b",
      // CappedSwapRouter: refuses > 5% price impact
      cappedSwapRouter: "0xF678caE009b9df8ab327eb1d145b42b81Cd3f361",
      // ArcSwapRouter (swap layer)
      swapRouter: "0x67156C7440F5D77700973c339072b44D77871cdd",
      // MiniQuoterV2 (swap layer)
      quoter: "0xb8885D217fF9785b2B03c940Cc795a9A24bBEd4B",
      // The pad this one replaced (deployed 2026-08-22, block 50307312; it never launched a token). Kept so any read of it resolves.
      legacyLaunchpads: ["0xD12334077e0f44EF4A467794AaC1cf38312E7e67"],
      bundler: "0x826dC2574381A8470B429bB75a327E452d7BE4BC",
      locker: "0x67AFA2E24493c993f1BE7Fd8d88596A6072b77Ac",
      router: "0x8b1511B512B74512746Ba46359c2E77ce132109e",
      presaleVault: "0x5b81E573320E77471CdEeb82FA20b5B8De155a9D",
      // Curve graduation venue: a Base bonding curve graduates into a Uniswap v2 PAIR via
      // this CurveGraduator (factory() = the v2Factory below); its V2LpLocker holds the LP.
      curveGraduator: "0x25F3ae0FbafCEc8caB79973Eb244723FB157f549",
      curveV2Locker: "0x00A0F7B4f6EA4DBdbFD2022b8B2B746eD2F136B1",
      // Uniswap v2 on Base - developers.uniswap.org v2 deployments. On-chain 2026-07-31:
      // factory.allPairsLength() = 3,039,523, and Router02.factory() returns this same
      // factory while Router02.WETH() returns the WETH9 above. Both directions check out.
      v2Factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6",
      v2Router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
    },
    // Every entry is allow-listed on the pad (setQuote) AND has a real GeckoTerminal-priced
    // pool - symbol+decimals verified on-chain 2026-08-23. Base first (the curve pairs in it).
    quotes: [
      { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
      { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 },
      { address: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42", symbol: "EURC", decimals: 6 },
      { address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", symbol: "USDT", decimals: 6 },
      { address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", symbol: "DAI", decimals: 18 },
      { address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", symbol: "cbBTC", decimals: 8 },
      { address: "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", symbol: "wstETH", decimals: 18 },
      { address: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", symbol: "cbETH", decimals: 18 },
      { address: "0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A", symbol: "weETH", decimals: 18 },
      { address: "0xB6fe221Fe9EeF5aBa221c348bA20A1Bf5e73624c", symbol: "rETH", decimals: 18 },
      { address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", symbol: "AERO", decimals: 18 },
    ],
    // V2 dividends need a liquid exit pair against WETH. The wider asset list above
    // remains available on V3; new direct-pair launchers allow-list this safer subset.
    v2Quotes: [
      { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
      { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 },
      { address: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42", symbol: "EURC", decimals: 6 },
      { address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", symbol: "USDT", decimals: 6 },
    ],
    demoTokens: [],
  },
  {
    chainId: 1,
    key: "ethereum-mainnet",
    rpcUrl: "https://ethereum-rpc.publicnode.com", // override with a paid archive RPC
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    fromBlock: 25653291, // head at 2026-07-31; the deploy script replaces this
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory - developers.uniswap.org v3 Ethereum deployments; on-chain:
      // feeAmountTickSpacing(3000) = 60
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      // Canonical WETH9 - on-chain symbol() = "WETH", decimals() = 18
      weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      launchpad: "",
      locker: "",
      router: "",
      // Uniswap v2 - docs.uniswap.org v2 factory. On-chain 2026-07-31:
      // factory.allPairsLength() = 516,810 and Router02.factory() returns this factory.
      v2Factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
      v2Router: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
    },
    quotes: [
      { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", symbol: "WETH", decimals: 18 },
      // Circle USDC - developers.circle.com; on-chain "USDC"/6
      { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 },
      // Tether USD - on-chain "USDT"/6
      { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", decimals: 6 },
    ],
    v2Quotes: [
      { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", symbol: "WETH", decimals: 18 },
      { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 },
      { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", decimals: 6 },
    ],
    demoTokens: [],
  },
  {
    chainId: 56,
    key: "bsc-mainnet",
    rpcUrl: "https://bsc-rpc.publicnode.com", // override with a paid archive RPC
    mainnet: true,
    baseSymbol: "WBNB", // the WRAPPED base is WBNB here, not WETH
    baseDecimals: 18,
    // The block the PancakeSwap-V3 DeployMainnet landed in. Log sweeps start here rather than
    // at genesis: BNB Chain has no public Blockscout and the keyless archive caps eth_getLogs
    // at a 10-block range, so an earlier fromBlock is thousands of wasted requests, not history.
    fromBlock: 114609809,
    // 0.25%, because THIS pad opens on PANCAKESWAP v3 (which enables 2500, never 3000). The pad
    // auto-detected it from the factory at construction; on-chain FEE_TIER() == 2500.
    feeTier: 2500,
    contracts: {
      // PancakeSwap v3 factory on BNB Chain. On-chain feeAmountTickSpacing(2500) = 50, and
      // feeAmountTickSpacing(3000) = 0 - which is why the pad picks 0.25% here. This is where
      // BNB Chain's v3 liquidity actually is (Uniswap v3 on BSC is thinly used).
      factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
      // WBNB - on-chain symbol() = "WBNB", decimals() = 18 (satisfies the 18dp base rule)
      weth: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
      // PAD V3, deployed 2026-09-26 (block 124047323) via DeployMainnet with the Pancake v3
      // factory and V2_FACTORY = Pancake v2 (the graduator below). launchAt: the creator sets the
      // opening cap, the opening buy lands in the same transaction, and each pairing asset has its
      // own opening-cap unit (lib/capUnits.ts). Read back on chain: FEE_TIER() -> 2500,
      // feeRecipient() -> the Safe 0x276BFF...6005 (IMMUTABLE, unchanged), all 16 pairing assets
      // allowed. Rehearsed on a BSC fork first (a 10 WBNB open and a $5,000 USDT open landed
      // exactly; a curve graduated onto a Pancake v2 pair). The 2026-08-07 pad is legacy below.
      // EIP-55 checksummed (cast to-check-sum-address): viem REFUSES a mis-cased address rather
      // than normalising it, and apiFail turns that into a bare "read failed" in production.
      launchpad: "0xe359a4d558543FbFb3e7fa3767d57E612BBaf3B8",
      // The graduator's V2LpLocker, which holds graduated curve LP.
      curveV2Locker: "0x243c8C8fd4B63de360EB1FDfC7145cBB44F3edB0",
      bundler: "0x2a4D0AA92e7Bc3226FD5AaaC5D369097256677EE", // LaunchBundler (curve + V3LP opening bundle)
      // PresaleVault (allowlisted launches), deployed with the PancakeSwap-V3 stack. On-chain
      // MAX_RESERVED_BPS() == 2500 (matches the wired testnet vaults). Wiring it enables the
      // "Allowlist first buyers" flow on BSC; without it the create page hides that control.
      presaleVault: "0xDDC7a1086bed656cC4C092802E5d78Ad5431AF40",
      // The pad's non-custodial TimelockLocker (deployed by the pad in its constructor). unlock
      // pays only the creator; the platform can extend the date, never withdraw or redirect.
      locker: "0xf209aa95E6a6d8f1620c4bC060512cD0485b4E7B",
      router: "0x462f51C081f4Ad191594C1083E8f7C4f39FcFa3C",
      // PANCAKESWAP v2 - developer.pancakeswap.finance v2 addresses. The curve graduation venue:
      // a BSC bonding curve graduates into a Pancake v2 PAIR (deeper retail liquidity than v3),
      // via the CurveGraduator below whose factory() is this factory.
      v2Factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73",
      v2Router: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
      // PANCAKESWAP v3 ENABLES 0.25%, NOT 0.3%. Read off the factory 2026-09-21:
      // feeAmountTickSpacing answers for 100/500/2500/10000 and returns 0 for 3000. Uniswap
      // v3 is the mirror image - 100/500/3000/10000, no 2500. The old hardcoded Arc tiers
      // would have quoted a 0.3% pool that CANNOT EXIST here and skipped the 0.25% one that
      // holds the liquidity, so every BSC quote would have missed the real market.
      feeTiers: [100, 500, 2500, 10000],
      // Swap layer, deployed 2026-09-21 and read back on chain. BSC is PANCAKESWAP v3, and
      // these contracts implement `pancakeV3SwapCallback` alongside the Uniswap name - the
      // Arc/Robinhood deployments predate that and would revert on every swap here. Verified:
      // 0.01 WBNB -> 7.978 USDT through the quoter on the 0.01% tier (BNB ~$798).
      quoter: "0xa73f3940Ee3fc3f42B342e356Ae2c814416455a1",
      swapRouter: "0x895fd1e7B00e22B24e0d0222B0c42D5Bac9AD07f",
      cappedSwapRouter: "0x5Ba433Ca7B31086F99aD0e5d8E39dE75F43d7a8b",
      // The pad's on-chain graduator() - a fresh CurveGraduator on this pad, factory() = the
      // Pancake v2 factory above, pad() = this launchpad. Its own V2LpLocker holds graduated
      // curve LP. Pure display/gating; the launch tx reads graduator() from the pad regardless.
      curveGraduator: "0xb6961c195B507A9d0f2aF515DeAE96BA120Cc675",
      // The PRIOR Uniswap-v3 launchpad, replaced by the PancakeSwap-v3 one above. Kept so
      // tokens launched on it (the first launch, $0XVAULT) still appear and open. Read-only.
      legacyLaunchpads: ["0x25F3ae0FbafCEc8caB79973Eb244723FB157f549", "0xdDd7c201eF0DBe900E017531fd049c138Ce254B2"],
    },
    // Allow-listed on the pad (setQuote) + GT-priced pool, verified on-chain 2026-08-23.
    // Binance-Peg stables on BSC are 18-DECIMAL, not 6.
    quotes: [
      { address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", symbol: "WBNB", decimals: 18 },
      { address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT", decimals: 18 },
      { address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", symbol: "USD1", decimals: 18 },
      { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", symbol: "USDC", decimals: 18 },
      { address: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", symbol: "BUSD", decimals: 18 },
      { address: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3", symbol: "DAI", decimals: 18 },
      { address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", symbol: "BTCB", decimals: 18 },
      // "Cake", not "CAKE": the contract's own symbol() (read 2026-09-21), which is what every
      // wallet and explorer shows next to this address.
      { address: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", symbol: "Cake", decimals: 18 },
      { address: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", symbol: "ETH", decimals: 18 },
      { address: "0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE", symbol: "XRP", decimals: 18 },
      { address: "0xF8A0BF9cF54Bb92F17374d9e9A321E6a111a51bD", symbol: "LINK", decimals: 18 },
      { address: "0x3EE2200Efb3400fAbB9AacF31297cBdD1d435D47", symbol: "ADA", decimals: 18 },
      { address: "0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63", symbol: "XVS", decimals: 18 },
      { address: "0x7083609fCE4d1d8Dc0C979AAb8c869Ea2C873402", symbol: "DOT", decimals: 18 },
      { address: "0x4338665CBB7B2485A8855A139b75D5e34AB0DB94", symbol: "LTC", decimals: 18 },
      { address: "0xCC42724C6683B7E57334c4E856f4c9965ED682bD", symbol: "MATIC", decimals: 18 },
    ],
    v2Quotes: [
      { address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", symbol: "WBNB", decimals: 18 },
      { address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT", decimals: 18 },
      { address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", symbol: "USD1", decimals: 18 },
      { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", symbol: "USDC", decimals: 18 },
    ],
    demoTokens: [],
  },
  {
    chainId: 143,
    key: "monad-mainnet",
    rpcUrl: "https://rpc.monad.xyz",
    mainnet: true,
    baseSymbol: "WMON",
    baseDecimals: 18,
    fromBlock: 94015762, // the block DeployMainnet landed in
    feeTier: 3000, // Monad's Uniswap v3 enables 3000; the pad auto-detected it (on-chain FEE_TIER() == 3000)
    contracts: {
      // Uniswap v3 factory on Monad - developers.uniswap.org Monad deployments; on-chain
      // feeAmountTickSpacing(3000) = 60. Monad's canonical v3, where its v3 liquidity lives.
      factory: "0x204FAca1764B154221e35c0d20aBb3c525710498",
      // WMON - on-chain symbol() = "WMON", decimals() = 18 (satisfies the 18dp base rule)
      weth: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A",
      // PAD V3, deployed 2026-09-26 (block 108039842) via DeployMainnet with V2_FACTORY = Uniswap
      // v2 (the graduator below). launchAt with per-asset opening-cap units: WMON's unit is 50 MON,
      // so the floor is 5,000 MON (~$130) instead of 100 MON ($2.58). feeRecipient() -> the
      // deployer EOA. The bonding curve is OFF on Monad (curveTooCheap: its fixed 2-WMON open is
      // cents), though the contract still carries it. The 2026-08-07 pad is legacy below.
      launchpad: "0x6c784D7ff32A840EA79345691e190De62dDe0670",
      // The pad this one replaced (2026-09-25). Read-only history: its tokens stay in the feed.
      legacyLaunchpads: ["0xD12334077e0f44EF4A467794AaC1cf38312E7e67"],
      locker: "0x193FA501f2D55b1C4feFd924c83E9834bbE007fc",
      router: "0xE3fd0b99c8D38aCAF850f133E7F945469e234C8A",
      bundler: "0x4b8ea933A3Ba283d2A3B1fcB2368b961D502A83f", // LaunchBundler (curve + V3LP opening bundle)
      // PresaleVault (allowlisted launches), deployed with the Monad stack (same addr as
      // Robinhood - deterministic). On-chain MAX_RESERVED_BPS() == 2500. Enables the allowlist.
      presaleVault: "0x188B2f018e5401085e28532962Fcd8c054556dA0",
      // UNISWAP v2 on Monad - the SAME brand as the Uniswap-v3 launchpad this pad runs on, and
      // Monad's deeper v2 venue (on-chain factory.allPairsLength() = 21,253 vs PancakeSwap's
      // 13,051; router.factory() returns this factory). The curve graduation venue: a Monad
      // bonding curve migrates into a Uniswap v2 PAIR via the CurveGraduator below (its
      // factory() is this factory, pad() the pad - both verified on-chain 2026-08-08).
      v2Factory: "0x182a927119D56008d921126764bF884221b10f59",
      v2Router: "0x4B2ab38DBF28D31D467aA8993f6c2585981D6804",
      curveGraduator: "0xa73f3940Ee3fc3f42B342e356Ae2c814416455a1",
      curveV2Locker: "0xD246F061Ec4647Fd2e4C82c2044C1150eAF93236",
      // The v2 LAUNCH venue (direct Uniswap-v2 pair + the per-token dividendToken) and the router
      // that funds custom-token dividends - what powers the "pay holders in any coin" picker.
      // Redeployed 2026-09-26 from current source: ANTI_SNIPE_PLATFORM_BPS 10000 (the 2026-08
      // launcher read 2000, which this build refuses), minimum opening liquidity ~$100 in each of
      // WMON (4,000), USDC and USDT0 (100) instead of 1 MON. The old one had no launches.
      v2Launcher: "0x462f51C081f4Ad191594C1083E8f7C4f39FcFa3C",
      v2DividendRouter: "0x7820C1DEcEFE7F5D3770b67dbe8e14a9ff2B7222",
      // Swap layer, deployed 2026-09-21 (Uniswap v3 factory, 24,535 bytes - same as Arc's and
      // Robinhood's). Verified: 1 WMON -> 0.025377 AUSD through the quoter on the 0.01% tier.
      // Monad MAINNET is chain 143; 10143 is the testnet.
      quoter: "0xa7aCAa7E65321d8cfBB69edDdDa5A6d754c3818c",
      swapRouter: "0x581AD6788Ff96648A87eC4E8aaF6af552Eb1A695",
      cappedSwapRouter: "0xFF23baF60287ca152e14DD2D3b135847624fcf25",
    },
    // Allow-listed on the pad (setQuote) + GT-priced pool, verified on-chain 2026-08-23.
    quotes: [
      { address: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A", symbol: "WMON", decimals: 18 },
      // AUSD's v3 market is DUST: measured 2026-09-21, 1.32 AUSD against 51.4 WMON in the best
      // pool, and 0.995 WMON (~$0.03) already costs 1.94% of impact. The snapshot says so, so the
      // chip reads red and the live depth check has a number to agree with, rather than the asset
      // being presented as a normal pairing choice.
      { address: "0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a", symbol: "AUSD", decimals: 6, maxImpactUsd: 0 },
      { address: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", symbol: "USDC", decimals: 6 },
      { address: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", symbol: "USDT0", decimals: 6 },
      { address: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c", symbol: "WBTC", decimals: 8 },
      { address: "0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242", symbol: "WETH", decimals: 18 },
      { address: "0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b", symbol: "cbBTC", decimals: 8 },
      { address: "0xecAc9C5F704e954931349Da37F60E39f515c11c1", symbol: "LBTC", decimals: 8 },
      { address: "0x0a332311633C0625f63CFc51EE33fC49826E0a3C", symbol: "APR", decimals: 18 },
      { address: "0xF59D81cd43f620E722E07f9Cb3f6E41B031017a3", symbol: "Cake", decimals: 18 },
      { address: "0x0c65A0BC65a5D819235B71F554D210D3F80E0852", symbol: "aprMON", decimals: 18 },
    ],
    // The remaining V3 quotes either lack a usable Monad Uniswap-V2 exit market or cannot
    // complete the required Foundry fork rehearsal (AUSD currently collides with an
    // unactivated low-address opcode in the local EVM). Do not allow-list what we cannot prove.
    v2Quotes: [
      { address: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A", symbol: "WMON", decimals: 18 },
      { address: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", symbol: "USDC", decimals: 6 },
      { address: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", symbol: "USDT0", decimals: 6 },
    ],
    demoTokens: [],
  },
  {
    // BNB TESTNET - the rehearsal for bsc-mainnet. Same venue family (PancakeSwap v2),
    // same 18-decimal quote shape, free gas. Deploy here FIRST: a launch, a taxed buy and
    // a taxed sell through Pancake's own router prove the whole path for the price of a
    // faucet drip, and every mistake found here is one not made with real money.
    chainId: 97,
    key: "bnb-testnet",
    // Re-probed 2026-08-31: PublicNode serves the one-hour historical contract state the
    // governance snapshot path needs; BNB's public dataseed returns missing-trie-node.
    rpcUrl: "https://bsc-testnet-rpc.publicnode.com",
    mainnet: false,
    baseSymbol: "WBNB",
    baseDecimals: 18,
    fromBlock: 128113617,
    feeTier: 0, // no v3 venue on BNB testnet; V2 has no fee-tier parameter
    contracts: {
      // Uniswap v3 is NOT deployed on BSC testnet, so the v3 venue is unavailable here.
      // That is fine: v2 is the venue this rehearsal exists to prove.
      factory: "",
      // WBNB testnet - on-chain decimals() = 18, and the Pancake router's own WETH()
      // returns exactly this address (checked, not copied from a list).
      weth: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd",
      launchpad: "",
      locker: "",
      router: "",
      // PancakeSwap v2 TESTNET. Verified on-chain: router.factory() returns this factory,
      // and the factory reports 363,010 pairs, so it is the live one and not a stale fork.
      v2Factory: "0x6725F303b657a9451d8BA641348b6761A6CC7a17",
      v2Router: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1",
      // Deployed and read back on-chain 2026-08-30 from the isolated testnet signer.
      // The launcher owns its V2LpLocker at 0x5388…105A and uses the fresh VaultFactory
      // at 0x2b68…8cda; both are discoverable from the launcher.
      v2Launcher: "0x6fC752d3cc6477642D9f04599A0A1D3a3009923F",
      v2DividendRouter: "0x4aE3bB62b81Cd1d4d224165478E2754975BFEf1D",
    },
    quotes: [
      { address: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", symbol: "WBNB", decimals: 18 },
    ],
    v2Quotes: [
      { address: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", symbol: "WBNB", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── ARBITRUM ONE (chainId 42161) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs deployments); block.number inside the EVM is Ethereum's here - the pad uses timestamps only.
  {
    chainId: 42161,
    key: "arbitrum-one",
    rpcUrl: "https://arb1.arbitrum.io/rpc",
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    fromBlock: 509437081, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      // Wrapped native: symbol() = "WETH", decimals() = 18 (read on chain).
      weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2: factory and router verified on-chain in chains-research/arbitrum-one.json (router.factory()
      // and router.WETH() match). A curve launched here graduates into this v2 PAIR.
      v2Factory: "0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9",
      v2Router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3-2026-09-27-six-chains/padv3-arbitrum-one.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", symbol: "WETH", decimals: 18 },
      { address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", symbol: "USDC", decimals: 6 },
      { address: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", symbol: "WBTC", decimals: 8 },
      { address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", symbol: "USDT0", decimals: 6 },
      { address: "0x5979D7b546E38E414F7E9822514be443A4800529", symbol: "wstETH", decimals: 18 },
      { address: "0x912CE59144191C1204E64559FE8253a0e49E6548", symbol: "ARB", decimals: 18 },
      { address: "0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a", symbol: "GMX", decimals: 18 },
      { address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", symbol: "cbBTC", decimals: 8 },
      { address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", symbol: "DAI", decimals: 18 },
      { address: "0xf97f4df75117a78c1A5a0DBb814Af92458539FB4", symbol: "LINK", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── OP MAINNET (chainId 10) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs deployments). 2^24 per-tx gas cap: the biggest pad tx is 8.15M.
  {
    chainId: 10,
    key: "op-mainnet",
    rpcUrl: "https://mainnet.optimism.io",
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    fromBlock: 157463000, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      // Wrapped native: symbol() = "WETH", decimals() = 18 (read on chain).
      weth: "0x4200000000000000000000000000000000000006",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2: factory and router verified on-chain in chains-research/op-mainnet.json (router.factory()
      // and router.WETH() match). A curve launched here graduates into this v2 PAIR.
      v2Factory: "0x0c3c1c532F1e39EdF36BE9Fe0bE1410313E074Bf",
      v2Router: "0x4A7b5Da61326A6379179b40d00F57E5bbDC962c2",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3-2026-09-27-six-chains/padv3-op-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
      { address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", symbol: "USDC", decimals: 6 },
      { address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", symbol: "USDT", decimals: 6 },
      { address: "0x01bFF41798a0BcF287b996046Ca68b395DbC1071", symbol: "USDT0", decimals: 6 },
      { address: "0x68f180fcCe6836688e9084f035309E29Bf0A2095", symbol: "WBTC", decimals: 8 },
      { address: "0x9560e827aF36c94D2Ac33a39bCE1Fe78631088Db", symbol: "VELO", decimals: 18 },
      { address: "0x4200000000000000000000000000000000000042", symbol: "OP", decimals: 18 },
      { address: "0x1F32b1c2345538c0c6f582fCB022739c4A194Ebb", symbol: "wstETH", decimals: 18 },
      { address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", symbol: "DAI", decimals: 18 },
      { address: "0x350a791Bfc2C21F9Ed5d10980Dad2e2638ffa7f6", symbol: "LINK", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── POLYGON POS (chainId 137) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs deployments). Live sends need a >= 25 gwei priority fee.
  {
    chainId: 137,
    key: "polygon-mainnet",
    rpcUrl: "https://polygon-bor-rpc.publicnode.com",
    mainnet: true,
    baseSymbol: "WPOL",
    baseDecimals: 18,
    fromBlock: 94546425, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      // Wrapped native: symbol() = "WPOL", decimals() = 18 (read on chain).
      weth: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2: factory and router verified on-chain in chains-research/polygon-mainnet.json (router.factory()
      // and router.WETH() match). A curve launched here graduates into this v2 PAIR.
      v2Factory: "0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C",
      v2Router: "0xedf6066a2b290C185783862C7F4776A2C8077AD1",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3-2026-09-27-six-chains/padv3-polygon-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", symbol: "WPOL", decimals: 18 },
      { address: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", symbol: "DAI", decimals: 18 },
      { address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", symbol: "USDT0", decimals: 6 },
      { address: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", symbol: "WETH", decimals: 18 },
      { address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", symbol: "USDC", decimals: 6 },
      { address: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6", symbol: "WBTC", decimals: 8 },
      { address: "0xD6DF932A45C0f255f85145f286eA0b292B21C90B", symbol: "AAVE", decimals: 18 },
      { address: "0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39", symbol: "LINK", decimals: 18 },
      { address: "0xB5C064F955D8e7F38fE0460C556a72987494eE17", symbol: "QUICK", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── AVALANCHE C-CHAIN (chainId 43114) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs-supported). No Osaka opcodes (the repo compiles for cancun).
  {
    chainId: 43114,
    key: "avalanche-mainnet",
    rpcUrl: "https://avalanche-c-chain-rpc.publicnode.com",
    mainnet: true,
    baseSymbol: "WAVAX",
    baseDecimals: 18,
    fromBlock: 96268574, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD",
      // Wrapped native: symbol() = "WAVAX", decimals() = 18 (read on chain).
      weth: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2: factory and router verified on-chain in chains-research/avalanche-mainnet.json (router.factory()
      // and router.WETH() match). A curve launched here graduates into this v2 PAIR.
      v2Factory: "0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C",
      v2Router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3-2026-09-27-six-chains/padv3-avalanche-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", symbol: "WAVAX", decimals: 18 },
      { address: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", symbol: "USDC", decimals: 6 },
      { address: "0x152b9d0FdC40C096757F570A51E494bd4b943E50", symbol: "BTC.b", decimals: 8 },
      { address: "0x49D5c2BdFfac6CE2BFdB6640F4F80f226bc10bAB", symbol: "WETH.e", decimals: 18 },
      { address: "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", symbol: "USDt", decimals: 6 },
      { address: "0x2b2C81e08f1Af8835a78Bb2A90AE924ACE0eA4bE", symbol: "sAVAX", decimals: 18 },
      { address: "0x6e84a6216eA6dACC71eE8E6b0a5B7322EEbC0fDd", symbol: "JOE", decimals: 18 },
      { address: "0xC891EB4cbdEFf6e073e859e987815Ed1505c2ACD", symbol: "EURC", decimals: 6 },
      { address: "0x50b7545627a5162F82A992c33b87aDc75187B218", symbol: "WBTC.e", decimals: 8 },
      { address: "0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a", symbol: "AUSD", decimals: 6 },
    ],
    demoTokens: [],
  },
  // ─── HYPEREVM (HYPERLIQUID) (chainId 999) ───────────────────────────────────────
  // Project X v3 (a Uniswap v3 fork, standard callbacks; its pool init hash is NOT Uniswap's, and every contract here asks factory.getPool). Every launch (~7.6M gas) needs a 30M big block, so the creator must have big blocks on.
  {
    chainId: 999,
    key: "hyperevm-mainnet",
    rpcUrl: "https://rpc.hyperliquid.xyz/evm",
    mainnet: true,
    baseSymbol: "WHYPE",
    baseDecimals: 18,
    noV2: true, // verified in the research file: no reviewed Uniswap-v2-ABI venue here
    fromBlock: 47039392, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Project X (Uniswap v3 fork) factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072",
      // Wrapped native: symbol() = "WHYPE", decimals() = 18 (read on chain).
      weth: "0x5555555555555555555555555555555555555555",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3-2026-09-27-six-chains/padv3-hyperevm-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x5555555555555555555555555555555555555555", symbol: "WHYPE", decimals: 18 },
      { address: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", symbol: "USDC", decimals: 6 },
      { address: "0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463", symbol: "UBTC", decimals: 8 },
      { address: "0xfD739d4e423301CE9385c1fb8850539D657C296D", symbol: "kHYPE", decimals: 18 },
      { address: "0xBe6727B535545C67d5cAa73dEa54865B92CF7907", symbol: "UETH", decimals: 18 },
      { address: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", symbol: "USDT0", decimals: 6 },
      { address: "0x068f321Fa8Fb9f0D135f290Ef6a3e2813e1c8A29", symbol: "USOL", decimals: 9 },
    ],
    demoTokens: [],
  },
  // ─── PLASMA (Tether's stablecoin L1, chainId 9745) ──────────────────────────────────
  // Uniswap v3 per plasma.org docs; verified on-chain 2026-07-31.
  // NO v2 venue here (verified: SwapRouter02.factoryV2() == 0, and getCode empty at the
  // canonical Uniswap/Pancake v2 factories) - so `v2Factory` is deliberately absent and an
  // unavoidable sell tax is not achievable on this chain.
  {
    chainId: 9745,
    key: "plasma-mainnet",
    rpcUrl: "https://rpc.plasma.to", // the docs call this "rate limited and not for production"
    mainnet: true,
    baseSymbol: "WXPL",
    baseDecimals: 18,
    noV2: true, // verified three ways - see the block comment above

    fromBlock: 28575462, // head at 2026-07-31; the deploy script replaces this
    feeTier: 3000,
    contracts: {
      // Uniswap v3 core factory. On-chain: feeAmountTickSpacing(3000) = 60,
      // feeAmountTickSpacing(10000) = 200, and SwapRouter02.factory() returns this address.
      factory: "0xcb2436774C3e191c85056d248EF4260ce5f27A9D",
      // WXPL, read straight off SwapRouter02.WETH9() rather than copied from a token list.
      // On-chain: name() = "Wrapped XPL", symbol() = "WXPL", decimals() = 18 (so it satisfies
      // Launchpad's `Base18` requirement), totalSupply() ~= 1.96e26.
      weth: "0x6100E367285b01F48D07953803A2d8dCA5D19873",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // v2Factory / v2Router deliberately omitted - see the block comment above.
    },
    // Allow-listed by the deploy (padv3-plasma-mainnet.env): WXPL first, then the pools GeckoTerminal prices.
    quotes: [
      { address: "0x6100E367285b01F48D07953803A2d8dCA5D19873", symbol: "WXPL", decimals: 18 },
      { address: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", symbol: "USDT0", decimals: 6 },
      { address: "0x0B2b2B2076d95dda7817e785989fE353fe955ef9", symbol: "sUSDai", decimals: 18 },
      { address: "0xb77E872A68C62CfC0dFb02C067Ecc3DA23B4bbf3", symbol: "GHO", decimals: 18 },
      { address: "0x2d661C89D812261039AF9764eceaAee884f5F67F", symbol: "USDC", decimals: 6 },
      { address: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34", symbol: "USDe", decimals: 18 },
      { address: "0x6695c0f8706C5ACe3Bdf8995073179cCA47926dc", symbol: "yzUSD", decimals: 18 },
      { address: "0x211Cc4DD073734dA055fbF44a2b4667d5E5fE5d2", symbol: "sUSDe", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── STABLE (USDT0-gas L1, chainId 988) ─────────────────────────────────────────────
  // Uniswap v3 per docs.stable.xyz; verified on-chain 2026-07-31.
  // V2-ONLY TARGET, no wrapped native: gas IS USDT0 (18dp native / 6dp ERC-20, one balance),
  // so both routers' "WETH9" is a revert-only stub (never seed against it). The v3 launchpad
  // constructor reverts Base18() on the 6dp base, so only the v2 venue works here. `weth` below
  // is the USDT0 ERC-20 (the canonical base field); the native-wrap path must never run here.
  {
    chainId: 988,
    key: "stable-mainnet",
    rpcUrl: "https://rpc.stable.xyz", // public endpoint, rate limited to 1000 req / 10s / IP
    mainnet: true,
    baseSymbol: "USDT0",
    baseDecimals: 6, // SIX. Anything here that assumes an 18-dp base is wrong on this chain.
    fromBlock: 33821004, // head at 2026-07-31; the deploy script replaces this
    feeTier: 3000,
    contracts: {
      // Uniswap v3 core factory. On-chain: feeAmountTickSpacing(3000) = 60, (10000) = 200,
      // owner() = 0x5055…6e6D (the same address as the v2 factory's feeToSetter, consistent
      // with the single Protofire deployment the docs describe). Recorded for completeness -
      // see the Base18 note above for why the v3 launchpad still cannot go here.
      factory: "0x88F0a512eF09175D456bc9547f914f48C013E4aA",
      // NOT a wrapped native. This is the USDT0 ERC-20 and the chain's only real base asset.
      // Cross-verified two ways: docs.usdt0.to lists it for Stable, and on-chain name() and
      // symbol() are both "USDT0" with decimals() = 6. It is also the hub of the v2 book -
      // 54 of the factory's 57 pairs have it on one side.
      weth: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
      launchpad: "", // not deployed - and see the Base18 note: it cannot be
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2, canonical. On-chain: allPairsLength() = 57, feeToSetter() = 0x5055…6e6D,
      // and BOTH routers agree the factory is this one - UniswapV2Router02.factory() and
      // SwapRouter02.factoryV2() each return it. Router02.WETH() returns the revert-stub
      // above, which is exactly why V2Launcher seeds the pair directly instead of going
      // through the periphery router.
      v2Factory: "0x25D2d657F539F2bB16eC82773cBE5ee49ddD3c69",
      v2Router: "0xa571dc7c4f2369F1cA24D3a7E8a35c07Ff52bfC0",
    },
    quotes: [{ address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", symbol: "USDT0", decimals: 6 }],
    v2Quotes: [{ address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", symbol: "USDT0", decimals: 6 }],
    demoTokens: [],
  },
  // ── Pad v3.1 on eight more chains (2026-10-15): hidden until deployed (launchpad ""), then
  // contracts/ops/pad-v3.1-2026-10-09/rewire.py fills them. ──
  // ─── INK (chainId 57073) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Protofire deploy adopted by Uniswap Labs: Uniswap/contracts deployments/json/57073.json; canonical init hashes). Both thin - Ink's depth sits on v4 and Velodrome Slipstream. 2^24 per-tx gas cap.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/ink-mainnet.json
  {
    chainId: 57073,
    key: "ink-mainnet",
    rpcUrl: "https://rpc-gel.inkonchain.com",
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    fromBlock: 64125669, // the pad v3.1 Launchpad's creation block (receipt), set by pad-v3.1 rewire.py
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x640887A9ba3A9C53Ed27D0F7e8246A4F933f3424",
      // Wrapped native: symbol() = "WETH", decimals() = 18 (read on chain).
      weth: "0x4200000000000000000000000000000000000006",
      launchpad: "0xD920a16306B13b6C745B0bb61bDd24f3956305F2",
      locker: "0xa47af08e34887953badA08D62BB06dE653753090",
      router: "0xABA58478EccDEeD0d2399684fD45d9724173E8Ff",
      // CappedSwapRouter: refuses > 5% price impact
      cappedSwapRouter: "0x2831aE4E6d1F9671342a58764ed500602Cabf4C1",
      // ArcSwapRouter (swap layer)
      swapRouter: "0x38e4908A931a125F50F71B34fE3db8Ce178A846E",
      // MiniQuoterV2 (swap layer)
      quoter: "0xaf19350Db132e9Eb2D14D6dB0524BB4dd0198F4B",
      // LaunchBundler (paid multi-wallet opening bundle) bound to this pad
      bundler: "0x9E793700F03960629E9Ac008621223E2C941a438",
      // PresaleVault bound to this pad
      presaleVault: "0x24b5bCB1791e5f5356e4F4C614F5731820373FBC",
      // PlatformSupply: the platform's share of each new token's supply
      platformSupply: "0x172A6db57dd4B1c42F3644C210A1E41520203588",
      // PadFeeRouter: the app fee taken in the trade's own transaction
      padFeeRouter: "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F",
      // Uniswap v2: router.factory() and router.WETH() match on-chain. A curve launched here graduates into this v2 PAIR (nearly empty today).
      v2Factory: "0xfe57A6BA1951F69aE2Ed4abe23e0f095DF500C04",
      v2Router: "0xB3FB126ACDd5AdCA2f50Ac644a7a2303745f18b4",
    },
    // The pad's MIN_CURVE_VIRTUAL_BASE (wei of base, ~$1,000 on 2026-10-09): the least starting virtual base
    // a creator may pick for a custom curve (launchCurve); it graduates at 4x that. Immutable on the pad.
    curveCustom: { minVirtualBase: "410000000000000000" },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-ink-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
      { address: "0x0200C29006150606B650577BBE7B6248F58470c1", symbol: "USDT0", decimals: 6 },
      { address: "0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98", symbol: "kBTC", decimals: 8 },
      { address: "0x2D270e6886d130D724215A266106e6832161EAEd", symbol: "USDC", decimals: 6 },
      { address: "0xe343167631d89B6Ffc58B88d6b7fB0228795491D", symbol: "USDG", decimals: 6 },
      { address: "0xfc421aD3C883Bf9E7C4f42dE845C4e4405799e73", symbol: "GHO", decimals: 18 },
      { address: "0xAd09Cd20e513E4d8cB78036F77Ab9AfdE8555929", symbol: "kHYPE", decimals: 18 },
      { address: "0x1217BfE6c773EEC6cc4A38b5Dc45B92292B6E189", symbol: "oUSDT", decimals: 6 },
      { address: "0xF1815bd50389c46847f0Bda824eC8da914045D14", symbol: "USDC.e", decimals: 6 },
    ],
    demoTokens: [],
  },
  // ─── UNICHAIN (chainId 130) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs deployments, canonical init hashes). 2^24 per-tx gas cap (Superchain Osaka): the biggest pad tx is ~11M.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/unichain-mainnet.json
  {
    chainId: 130,
    key: "unichain-mainnet",
    rpcUrl: "https://mainnet.unichain.org",
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    fromBlock: 61077834, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory (Labs): feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x1F98400000000000000000000000000000000003",
      // Wrapped native: symbol() = "WETH", decimals() = 18 (read on chain).
      weth: "0x4200000000000000000000000000000000000006",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2 (Labs): router.factory() and router.WETH() match on-chain. Nearly empty today: a curve launched here graduates into a fresh v2 PAIR.
      v2Factory: "0x1F98400000000000000000000000000000000002",
      v2Router: "0x284F11109359a7e1306C3e447ef14D38400063FF",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-unichain-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
      { address: "0x078D782b760474a361dDA0AF3839290b0EF57AD6", symbol: "USDC", decimals: 6 },
      { address: "0x9151434b16b9763660705744891fA906F660EcC5", symbol: "USDT0", decimals: 6 },
      { address: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c", symbol: "WBTC", decimals: 8 },
      { address: "0x15D0e0c55a3E7eE67152aD7E89acf164253Ff68d", symbol: "HYPE", decimals: 18 },
      { address: "0x8f187aA05619a017077f5308904739877ce9eA21", symbol: "UNI", decimals: 18 },
      { address: "0xbdE8A5331E8Ac4831cf8ea9e42e229219EafaB97", symbol: "SOL", decimals: 9 },
      { address: "0x7DCC39B4d1C53CB31e1aBc0e358b43987FEF80f7", symbol: "weETH", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── WORLD CHAIN (chainId 480) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs deployments). 2^24 per-tx gas cap. No real USDT here (the tokens called USDT/USDT0 are spam): USDC is the only dollar quote.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/worldchain-mainnet.json
  {
    chainId: 480,
    key: "worldchain-mainnet",
    rpcUrl: "https://worldchain-mainnet.g.alchemy.com/public",
    mainnet: true,
    baseSymbol: "WETH",
    baseDecimals: 18,
    fromBlock: 36245278, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory (Labs): feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x7a5028BDa40e7B173C278C5342087826455ea25a",
      // Wrapped native: symbol() = "WETH", decimals() = 18 (read on chain).
      weth: "0x4200000000000000000000000000000000000006",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2 (Labs, same address as on Ethereum): router.factory() and router.WETH() match on-chain. Nearly empty: curves graduate into a fresh v2 PAIR.
      v2Factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
      v2Router: "0x541aB7c31A119441eF3575F6973277DE0eF460bd",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-worldchain-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
      { address: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1", symbol: "USDC", decimals: 6 },
      { address: "0x2cFc85d8E48F8EAB294be644d9E25C3030863003", symbol: "WLD", decimals: 18 },
      { address: "0x1C60ba0A0eD1019e8Eb035E6daF4155A5cE2380B", symbol: "EURC", decimals: 6 },
      { address: "0x03C7054BCB39f7b2e5B2c7AcB37583e32D70Cfa3", symbol: "WBTC", decimals: 8 },
    ],
    demoTokens: [],
  },
  // ─── X LAYER (chainId 196) ───────────────────────────────────────
  // Uniswap v3 + Uniswap v2 (Labs deployments: Uniswap/contracts deployments/json/196.json). X Layer is OP Stack now (Isthmus), OKB gas, 210M block gas, no per-tx cap.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/xlayer-mainnet.json
  {
    chainId: 196,
    key: "xlayer-mainnet",
    rpcUrl: "https://rpc.xlayer.tech",
    mainnet: true,
    baseSymbol: "WOKB",
    baseDecimals: 18,
    fromBlock: 73322103, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory (Labs): feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x4B2ab38DBF28D31D467aA8993f6c2585981D6804",
      // Wrapped native: symbol() = "WOKB", decimals() = 18 (read on chain).
      weth: "0xe538905cf8410324e03A5A23C1c177a474D59b2b",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Uniswap v2 (Labs): router.factory() and router.WETH() = WOKB on-chain, canonical init hash. A curve launched here graduates into this v2 PAIR.
      v2Factory: "0xDf38F24fE153761634Be942F9d859f3DBA857E95",
      v2Router: "0x182a927119D56008d921126764bF884221b10f59",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-xlayer-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0xe538905cf8410324e03A5A23C1c177a474D59b2b", symbol: "WOKB", decimals: 18 },
      { address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", symbol: "USDT0", decimals: 6 },
      { address: "0xB6CEceAB302E2E4948951eE7843FC24E92933061", symbol: "USDC", decimals: 6 },
      { address: "0x4ae46a509F6b1D9056937BA4500cb143933D2dc8", symbol: "USDG", decimals: 6 },
      { address: "0xE7B000003A45145decf8a28FC755aD5eC5EA025A", symbol: "xETH", decimals: 18 },
      { address: "0xb7C00000bcDEeF966b20B3D884B98E64d2b06b4f", symbol: "xBTC", decimals: 8 },
      { address: "0x505000008DE8748DBd4422ff4687a4FC9bEba15b", symbol: "xSOL", decimals: 9 },
      { address: "0x1E4a5963aBFD975d8c9021ce480b42188849D41d", symbol: "USDT", decimals: 6 },
    ],
    demoTokens: [],
  },
  // ─── MANTLE (chainId 5000) ───────────────────────────────────────
  // Uniswap v3 deployed by Oku (canonical bytecode, standard callbacks). The deeper Agni / FusionX / Butter pools call RENAMED mint callbacks the pad cannot answer. Curves graduate into Merchant Moe v2 (Uniswap-v2 ABI, 0.30%).
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/mantle-mainnet.json
  {
    chainId: 5000,
    key: "mantle-mainnet",
    rpcUrl: "https://rpc.mantle.xyz",
    mainnet: true,
    baseSymbol: "WMNT",
    baseDecimals: 18,
    fromBlock: 101980870, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory (Oku deployment): feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x0d922Fb1Bc191F64970ac40376643808b4B74Df9",
      // Wrapped native: symbol() = "WMNT", decimals() = 18 (read on chain).
      weth: "0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Merchant Moe v2 (MoeFactory / MoeRouter): router.factory() matches; the router names WMNT wNative() (WETH() reverts), which nothing here calls. Pairs are clones (own init hash). A curve launched here graduates into a Moe PAIR.
      v2Factory: "0x5bEf015CA9424A7C07B68490616a4C1F094BEdEc",
      v2Router: "0xeaEE7EE68874218c3558b40063c42B82D3E7232a",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-mantle-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8", symbol: "WMNT", decimals: 18 },
      { address: "0x09Bc4E0D864854c6aFB6eB9A9cdF58aC190D0dF9", symbol: "USDC", decimals: 6 },
      { address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", symbol: "USDT0", decimals: 6 },
      { address: "0x201EBa5CC46D216Ce6DC03F6a759e8E766e956aE", symbol: "USDT", decimals: 6 },
      { address: "0xdEAddEaDdeadDEadDEADDEAddEADDEAddead1111", symbol: "WETH", decimals: 18 },
      { address: "0xcDA86A272531e8640cD7F1a92c01839911B90bb0", symbol: "mETH", decimals: 18 },
      { address: "0xC96dE26018A54D51c097160568752c4E3BD6C364", symbol: "FBTC", decimals: 8 },
      { address: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34", symbol: "USDe", decimals: 18 },
      { address: "0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a", symbol: "AUSD", decimals: 6 },
    ],
    demoTokens: [],
  },
  // ─── BERACHAIN (chainId 80094) ───────────────────────────────────────
  // Kodiak v3 (Uniswap v3 fork, standard callbacks, own pool init hash - every contract asks factory.getPool) + Kodiak v2. 2^24 per-tx gas cap.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/berachain-mainnet.json
  {
    chainId: 80094,
    key: "berachain-mainnet",
    rpcUrl: "https://rpc.berachain.com",
    mainnet: true,
    baseSymbol: "WBERA",
    baseDecimals: 18,
    fromBlock: 27539059, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Kodiak v3 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0xD84CBf0B02636E7f53dB9E5e45A616E05d710990",
      // Wrapped native: symbol() = "WBERA", decimals() = 18 (read on chain).
      weth: "0x6969696969696969696969696969696969696969",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // Kodiak v2: router.factory() and router.WETH() = WBERA on-chain. A curve launched here graduates into this v2 PAIR.
      v2Factory: "0x5e705e184D233FF2A7cb1553793464a9d0C3028F",
      v2Router: "0xd91dd58387Ccd9B66B390ae2d7c66dBD46BC6022",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-berachain-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x6969696969696969696969696969696969696969", symbol: "WBERA", decimals: 18 },
      { address: "0xFCBD14DC51f0A4d49d5E53C2E0950e0bC26d0Dce", symbol: "BUSD", decimals: 18 },
      { address: "0x549943e04f40284185054145c6E4e9568C1D3241", symbol: "USDC.e", decimals: 6 },
      { address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", symbol: "USDT0", decimals: 6 },
      { address: "0x2F6F07CDcf3588944Bf4C42aC74ff24bF56e7590", symbol: "WETH", decimals: 18 },
      { address: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c", symbol: "WBTC", decimals: 8 },
      { address: "0x1cE0a25D13CE4d52071aE7e02Cf1F6606F4C79d3", symbol: "NECT", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── FLARE (chainId 14) ───────────────────────────────────────
  // SparkDEX v3.1 (Uniswap v3 fork, standard callbacks). Enosys v3, deeper, calls a renamed mint callback the pad cannot answer. Curves graduate into SparkDEX v2 (faithful Uniswap v2 fork); BlazeSwap, deeper, has no fee-on-transfer swap on its router.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/flare-mainnet.json
  {
    chainId: 14,
    key: "flare-mainnet",
    rpcUrl: "https://flare-api.flare.network/ext/C/rpc",
    mainnet: true,
    baseSymbol: "WFLR",
    baseDecimals: 18,
    fromBlock: 72191787, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // SparkDEX v3.1 factory: feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x8A2578d23d4C532cC9A98FaD91C0523f5efDE652",
      // Wrapped native: symbol() = "WFLR", decimals() = 18 (read on chain).
      weth: "0x1D80c49BbBCd1C0911346656B529DF9E5c2F783d",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // SparkDEX v2: router.factory() and router.WETH() = WFLR on-chain, fee-on-transfer swaps present. A curve launched here graduates into this v2 PAIR.
      v2Factory: "0x16b619B04c961E8f4F06C10B42FDAbb328980A89",
      v2Router: "0x4a1E5A90e9943467FAd1acea1E7F0e5e88472a1e",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-flare-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0x1D80c49BbBCd1C0911346656B529DF9E5c2F783d", symbol: "WFLR", decimals: 18 },
      { address: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", symbol: "USDT0", decimals: 6 },
      { address: "0xFbDa5F676cB37624f28265A144A48B0d6e87d3b6", symbol: "USDC.e", decimals: 6 },
      { address: "0xAd552A648C74D49E10027AB8a618A3ad4901c5bE", symbol: "FXRP", decimals: 6 },
      { address: "0x1502FA4be69d526124D453619276FacCab275d3D", symbol: "WETH", decimals: 18 },
    ],
    demoTokens: [],
  },
  // ─── SEI (chainId 1329) ───────────────────────────────────────
  // Uniswap v3 deployed by Oku (canonical, standard callbacks). DragonSwap v2, the deep CL venue, calls dragonswapV2MintCallback, which the pad cannot answer. Curves graduate into DragonSwap v1 (Uniswap-v2 ABI). Block gas limit 12.5M.
  // Facts: contracts/ops/pad-v3.1-2026-10-09/chains-research-8/sei-mainnet.json
  {
    chainId: 1329,
    key: "sei-mainnet",
    rpcUrl: "https://evm-rpc.sei-apis.com",
    mainnet: true,
    baseSymbol: "WSEI",
    baseDecimals: 18,
    fromBlock: 237788238, // head when researched; the deploy's receipt block replaces it
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory (Oku deployment): feeAmountTickSpacing(3000) = 60 on-chain.
      factory: "0x75FC67473A91335B5b8F8821277262a13B38c9b3",
      // Wrapped native: symbol() = "WSEI", decimals() = 18 (read on chain).
      weth: "0xE30feDd158A2e3b13e9badaeABaFc5516e95e8C7",
      launchpad: "", // not deployed
      locker: "", // not deployed
      router: "", // not deployed
      // DragonSwap v1: router.factory() matches; the router names WSEI WSEI() (WETH() reverts), which nothing here calls. A curve launched here graduates into a DragonSwap PAIR.
      v2Factory: "0x71f6b49ae1558357bBb5A6074f1143c46cBcA03d",
      v2Router: "0xa4cF2F53D1195aDDdE9e4D3aCa54f556895712f2",
    },
    // Every entry is allow-listed on the pad by the deploy (setQuotes, same order and units as
    // contracts/ops/pad-v3.1-2026-10-09/padv3-sei-mainnet.env); pools priced on GeckoTerminal.
    quotes: [
      { address: "0xE30feDd158A2e3b13e9badaeABaFc5516e95e8C7", symbol: "WSEI", decimals: 18 },
      { address: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", symbol: "USDC", decimals: 6 },
      { address: "0x9151434b16b9763660705744891fA906F660EcC5", symbol: "USDT0", decimals: 6 },
      { address: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c", symbol: "WBTC", decimals: 8 },
    ],
    demoTokens: [],
  },
  // ─── ELYSIUM (Kinetiq's Hyperliquid L2, chainId 99901) ─────────────────────────────────────
  // Arbitrum Orbit settling to HyperEVM, HYPE gas. NO public sequencer: a signed tx is delivered through HyperEVM's
  // Inbox (sendL2Message(0x04 ++ raw)); the one public node, boxa's, relays eth_sendRawTransaction that way and is the
  // wallet's RPC here. It answers no CORS, so this site's pages read Elysium through /api/elysium/rpc
  // (lib/elysium/rpcProxy.ts, wired in lib/wagmi.ts). Pad v3.2 with the v4 venue: curves graduate into a PadFeeHook
  // pool on the PoolManager below. Facts and the canonical-bytecode checks: contracts/ops/pad-v3.2-elysium-2026-11-03.
  {
    chainId: 99901,
    key: "elysium-mainnet",
    rpcUrl: "https://rpc-live.boxa.club",
    mainnet: true,
    baseSymbol: "WHYPE",
    baseDecimals: 18,
    fromBlock: 302466, // the Launchpad's creation receipt (pad v3.2, 2026-11)
    feeTier: 3000,
    contracts: {
      // Uniswap v3 factory, runtime byte-identical to Ethereum's 0x1F98…F984 (its own address masked): the pad
      // constructor reads feeAmountTickSpacing(3000) = 60 here; a v3.2 pad opens no v3 pool.
      factory: "0x809ff79945fffbf9b8df33bb3b62872ceb2efaf1",
      // WHYPE: symbol() = "WHYPE", decimals() = 18, native balance == totalSupply (read on chain 2026-11-03).
      weth: "0xba876237b0f021a6c6d852d6c26e107997cc5e81",
      launchpad: "0x24b5bCB1791e5f5356e4F4C614F5731820373FBC",
      locker: "0xD925d8c163107eEDe6c2262256ba4313B8dCa872",
      router: "0x7d8089cb104325656f28D40aEa8CF309866Bf167", // PadV4Venue (pad.router() == pad.graduator())
      presaleVault: "0x2831aE4E6d1F9671342a58764ed500602Cabf4C1",
      bundler: "0xe322BB16b826fCdB114A731d56161301b073A94d",
      padFeeRouter: "0x9E793700F03960629E9Ac008621223E2C941a438",
      platformSupply: "0x8e1d16eE453378Af1A0371C7ef506900E01528A0",
      swapRouter: "0xE47Fa7919aaF6FEFe5C5B2860a06D577D3e63F1c",
      quoter: "0x40b4033d2CFbc28c714A7f44EBdD69784Bb2e9D8",
      cappedSwapRouter: "0x93FF9ad5719cD2C29131d97B719A685e9eE30525",
    },
    curveCustom: { minVirtualBase: "12000000000000000000" },
    // WHYPE (curves + direct), then the direct-v4 pairs the pad admin allows on /owner/elyspad (setQuotes): /create offers
    // each only once pad.quoteAllowed() says so (its V3LP list is filtered by the live allowlist), so listing ahead is safe.
    quotes: [
      { address: "0xba876237b0f021a6c6d852d6c26e107997cc5e81", symbol: "WHYPE", decimals: 18 },
      { address: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", symbol: "USDC", decimals: 6 },
      { address: "0x9B87f84c2b3efF93B0868C0A0A1ceA2C2694C227", symbol: "UniTSLA", decimals: 18 },
      { address: "0xACCb92Da7dC535A1af8eA742A83a505eA5Cf1eEd", symbol: "UniNVDA", decimals: 18 },
      { address: "0x0635655281458C3Ea89a5a2a6d0C8E5bAB43C81F", symbol: "UniAAPL", decimals: 18 },
      { address: "0xf412e5A2AA0286eB116e0E72860B7532E3CAf239", symbol: "UniMSFT", decimals: 18 },
      { address: "0xf3c8B343DF32df715D82C19aeE843481b0344446", symbol: "UniGOOGL", decimals: 18 },
      { address: "0x189E4E3ea44d537FABdcd55cd32B024D939b3B1B", symbol: "UniMETA", decimals: 18 },
      { address: "0xaF67b3Ff3D2EF352951CFB7A8745c656932f65e6", symbol: "UniMSTR", decimals: 18 },
      { address: "0xE687202A953a1756D98c90ae3E6AcB42E2d4CD0e", symbol: "UniSPY", decimals: 18 },
      { address: "0x0594247D97a738d15821526D78006c86Bd8c6883", symbol: "UniQQQ", decimals: 18 },
      { address: "0xa67b65CD4BCB068Cf7a053F30fDF00b502caEa74", symbol: "UniMU", decimals: 18 },
    ],
    demoTokens: [],
  },
];

/** Keys of the chains we intend to launch on for real. Ordered cheapest-first: Base is the
 *  realistic first target (GMGN indexes it and gas is ~1000x cheaper than L1). */
export const MAINNET_TARGET_KEYS = MAINNET_TARGETS.filter((d) => d.mainnet === true).map((d) => d.key);

/** The full config for a mainnet target, deployed or not. The preflight endpoint and the
 *  deploy runbook read this; CHAINS deliberately does NOT contain undeployed targets. */
export function mainnetTarget(key: string): Deployment | undefined {
  return MAINNET_TARGETS.find((d) => d.key === key);
}

/** Display metadata for a key that may not be in CHAINS yet (an undeployed target). */
export function chainMeta(key: string): { label: string; color: string; explorer?: string } | undefined {
  const m = META[key];
  return m ? { label: m.label, color: m.color, explorer: m.explorer } : undefined;
}

// GeckoTerminal network slug per EVM chainId - the key for its keyless chart embed and its
// trades API. GeckoTerminal indexes every live DEX pool on these mainnets, which is how the
// chart and the trade tape get real history on chains whose only keyless archive RPC caps
// eth_getLogs too tightly to sweep (BNB Chain most of all). A chain absent here just has no
// GT integration and falls back to the on-chain scan.
const GT_NETWORK: Record<number, string> = {
  1: "eth",
  56: "bsc",
  8453: "base",
  137: "polygon_pos",
  42161: "arbitrum",
  10: "optimism",
  43114: "avax",
  143: "monad", // GeckoTerminal indexes Monad under this slug - the chart + trade tape come from here
  4663: "robinhood", // Robinhood Chain - GT prices the tokenized stocks (SPY etc.) + graduated pools here
  9745: "plasma", // GeckoTerminal slug per chains-research/plasma-mainnet.json
  999: "hyperevm", // GeckoTerminal slug per chains-research/hyperevm-mainnet.json
  // pad v3.1 eight (chains-research-8/<key>.json geckoTerminal)
  57073: "ink",
  130: "unichain",
  480: "world-chain",
  196: "x-layer",
  5000: "mantle",
  80094: "berachain",
  14: "flare",
  1329: "sei-evm",
  324: "zksync", // zkSync Era (GT /networks/zksync answers the ZK token, checked 2026-10-16)
  // Arc mainnet: GT indexes the pad's v3 pools (checked 2026-10-16: PAD's pool answered its trade
  // from 25 min before, which production's tape - an Arc getLogs sweep that came back empty - lacked).
  // This feeds the token page's chart candles and the tape's GT supplement (lib/server/read.ts).
  5042: "arc",
};
export function geckoTerminalNetwork(chainId: number): string | undefined {
  return GT_NETWORK[chainId];
}

// Chain set is env-filterable so the hosted (Vercel) build can serve ONLY the public
// chain(s) - e.g. NEXT_PUBLIC_CHAINS="base-sepolia" - instead of the localhost-backed
// dev chains. Unset (local dev) → all deployments load. A key with no deployment JSON
// (or filtered out) simply doesn't appear.
const CHAIN_KEYS = (process.env.NEXT_PUBLIC_CHAINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ALL_DEPLOYMENTS: Deployment[] = [
  base as Deployment,
  robinhood as Deployment,
  arc as Deployment,
  arcTestnet as Deployment,
  ethereumSepolia as Deployment,
  baseSepolia as Deployment,
  robinhoodTestnet as Deployment,
  opSepolia as Deployment,
  unichainSepolia as Deployment,
  arbitrumSepolia as Deployment,
  giwaTestnet as Deployment,
  litvmTestnet as Deployment,
  bnbl1Devnet as Deployment,
  nvnmTestnet as Deployment,
  ostiaDevnet as Deployment,
  ...MAINNET_TARGETS,
];

/** Arc public-testnet identity. These values are valid for tests and invalid for mainnet. */
export const ARC_TESTNET_IDENTIFIERS = {
  chainId: 5042002,
  // Arc moved its primary testnet host from .network to .io. Reject both so an
  // operator cannot promote either the current or legacy testnet identity.
  rpcUrls: ["https://rpc.testnet.arc.io", "https://rpc.testnet.arc.network"],
  explorer: "https://testnet.arcscan.app",
} as const;

function hostnameOf(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Promotion guard for the future Arc target. Kept independent of deployment status so a
 * copied testnet identity fails the build before any wallet or deploy script can see it.
 */
export function arcMainnetIdentityErrors(
  candidate: Pick<Deployment, "key" | "chainId" | "rpcUrl" | "mainnet">,
  explorer?: string,
): string[] {
  if (candidate.key !== "arc-mainnet") return [];
  const errors: string[] = [];
  if (candidate.mainnet !== true) errors.push("mainnet flag is not true");
  if (candidate.chainId === ARC_TESTNET_IDENTIFIERS.chainId) errors.push("chain id is Arc Testnet's 5042002");
  if (ARC_TESTNET_IDENTIFIERS.rpcUrls.some((url) => hostnameOf(candidate.rpcUrl) === hostnameOf(url))) {
    errors.push("RPC host is Arc Testnet");
  }
  if (explorer && hostnameOf(explorer) === hostnameOf(ARC_TESTNET_IDENTIFIERS.explorer)) errors.push("explorer host is Arc Testnet");
  return errors;
}

/** A 20-byte hex address that isn't the zero address. */
function isAddr(a: string | undefined | null): boolean {
  const s = (a ?? "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0+$/.test(s);
}

export const ARC_MAINNET_CHAIN_ID = 5042;
export const ARC_MAINNET_USDC = "0x3600000000000000000000000000000000000000";
export const ARC_MAINNET_V3_FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
export const ARC_MAINNET_V3_FEE_TIER = 10_000;

export interface ArcV3Deployment {
  chainId: typeof ARC_MAINNET_CHAIN_ID;
  launcher: string;
  router: string;
  factory: typeof ARC_MAINNET_V3_FACTORY;
  usdc: typeof ARC_MAINNET_USDC;
  feeTier: typeof ARC_MAINNET_V3_FEE_TIER;
}

/** Resolve the dedicated Arc launch stack only when the complete chain identity and both of
 *  our deployment addresses agree. This deliberately does not fall back to the generic v3
 *  launcher, whose 18-decimal wrapped-base invariant is incompatible with Arc USDC. */
export function arcV3DeploymentFor(c: Deployment): ArcV3Deployment | null {
  const launcher = (c.contracts.arcV3Launcher ?? "").trim();
  const router = (c.contracts.arcV3Router ?? "").trim();
  const identityMatches =
    c.key === "arc-mainnet" &&
    c.mainnet === true &&
    c.chainId === ARC_MAINNET_CHAIN_ID &&
    c.baseDecimals === 6 &&
    c.contracts.factory.toLowerCase() === ARC_MAINNET_V3_FACTORY.toLowerCase() &&
    c.contracts.weth.toLowerCase() === ARC_MAINNET_USDC.toLowerCase();
  if (!identityMatches || !isAddr(launcher) || !isAddr(router)) return null;
  return {
    chainId: ARC_MAINNET_CHAIN_ID,
    launcher,
    router,
    factory: ARC_MAINNET_V3_FACTORY,
    usdc: ARC_MAINNET_USDC,
    feeTier: ARC_MAINNET_V3_FEE_TIER,
  };
}

export function hasArcV3(c: Deployment): boolean {
  return arcV3DeploymentFor(c) !== null;
}

/** The ArcV4Launcher address when configured for this chain (Arc mainnet identity checked as for
 *  v3), else null. Supersedes ArcV3Launcher: where both are set, launches go to v4. */
export function arcV4LauncherFor(c: Deployment): string | null {
  const launcher = (c.contracts.arcV4Launcher ?? "").trim();
  const identityMatches =
    c.key === "arc-mainnet" &&
    c.mainnet === true &&
    c.chainId === ARC_MAINNET_CHAIN_ID &&
    c.baseDecimals === 6 &&
    c.contracts.weth.toLowerCase() === ARC_MAINNET_USDC.toLowerCase();
  return identityMatches && isAddr(launcher) ? launcher : null;
}

/** Anti-snipe Arc launcher (contracts/src/arc/v2/ArcV4LauncherAS.sol + ArcDynFeeHookAS.sol), live ALONGSIDE the
 *  Dyn launcher. Off unless NEXT_PUBLIC_ARC_AS is exactly "1" (literal refs so Next inlines them). With it on, NEW
 *  Arc launches go through AS; tokens of BOTH launchers keep reading/trading. NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET
 *  keeps meaning "the Dyn launcher". */
export const ARC_AS_ON = process.env.NEXT_PUBLIC_ARC_AS === "1";
export const ARC_AS_LAUNCHER_MAINNET_DEFAULT = "0x39A8F2ca509596e60C10bE200c98a87E4484A52e";
const ARC_AS_LAUNCHER_ENV = process.env.NEXT_PUBLIC_ARC_AS_LAUNCHER_MAINNET;

/** The 90-DAY CLAIM WINDOW AS launcher (same ArcV4LauncherAS code; each launch's dividend vault is
 *  ArcSplitVaultExpiry), deployed 2026-10-24 by ops/arc-asx-2026-10-24. With it set, NEW launches go through it;
 *  the first AS launcher's tokens keep reading/trading under their original vault terms. */
export const ARC_ASX_LAUNCHER_MAINNET_DEFAULT = "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40";
const ARC_ASX_LAUNCHER_ENV = process.env.NEXT_PUBLIC_ARC_ASX_LAUNCHER_MAINNET;

function isArcMainnetUsdc(c: Deployment): boolean {
  return c.key === "arc-mainnet" && c.mainnet === true && c.chainId === ARC_MAINNET_CHAIN_ID && c.baseDecimals === 6 &&
    c.contracts.weth.toLowerCase() === ARC_MAINNET_USDC.toLowerCase();
}

/** Every AS-code launcher, NEWEST first: [90-day ASX?, first AS]. Empty when the flag is off or `c` is not Arc. */
export function arcAsLaunchersFor(c: Deployment): string[] {
  if (!ARC_AS_ON || !isArcMainnetUsdc(c)) return [];
  const asx = (ARC_ASX_LAUNCHER_ENV ?? "").trim() || ARC_ASX_LAUNCHER_MAINNET_DEFAULT;
  const as = (ARC_AS_LAUNCHER_ENV ?? "").trim() || ARC_AS_LAUNCHER_MAINNET_DEFAULT;
  return [asx, as].filter((a, i, l) => isAddr(a) && l.findIndex((x) => x.toLowerCase() === a.toLowerCase()) === i);
}

/** The AS launcher NEW launches use (the newest), when the flag is on and `c` is Arc mainnet, else null. */
export function arcAsLauncherFor(c: Deployment): string | null {
  return arcAsLaunchersFor(c)[0] ?? null;
}

/** The PER-LAUNCH-QUOTE Arc launcher (contracts/src/arc/v2/ArcV4LauncherPair.sol: AS + a launch may pair with an
 *  allow-listed Uni stock such as UniTSLA). Off unless NEXT_PUBLIC_ARC_PAIR_LAUNCHER names its address (literal ref so
 *  Next inlines it). With it set, a NON-USDC Arc launch goes through it; USDC launches keep their launcher. */
const ARC_PAIR_LAUNCHER_ENV = process.env.NEXT_PUBLIC_ARC_PAIR_LAUNCHER;
/** The address the owner registered from /owner (lib/client/arcContractsClient.ts sets it on its registry read), so a
 *  browser deploy goes live with no rebuild. The build-time env wins when both are set. */
let arcPairLauncherRuntime = "";
export function setArcPairLauncherRuntime(a: string): void {
  if (isAddr(a)) arcPairLauncherRuntime = a;
}
/** The pair launcher the owner deployed on Arc mainnet from /owner (2026-11-02). The server knows it with no env var;
 *  NEXT_PUBLIC_ARC_PAIR_LAUNCHER (or the /owner registry, browser side) overrides it. */
export const ARC_PAIR_LAUNCHER_MAINNET_DEFAULT = "0x58d8Bc87215010AB1693C3e96506f133F44190E9";
export function arcPairLauncherFor(c: Deployment): string | null {
  const env = (ARC_PAIR_LAUNCHER_ENV ?? "").trim();
  const a = isAddr(env) ? env : arcPairLauncherRuntime || ARC_PAIR_LAUNCHER_MAINNET_DEFAULT;
  return isArcMainnetUsdc(c) && isAddr(a) ? a : null;
}

/** The CLEAN launcher (ArcV4LauncherClean): mints a scanner-plain immutable token (no transfer hook / owner / setters /
 *  limits) so MetaMask/Blockaid stop flagging it; the anti-snipe fee + creator/marketing split live on the hook, the LP
 *  locks 90 days then goes to the platform. DORMANT until the owner deploys it from /owner (the card AUTO-REGISTERS the
 *  address, which arcContractsClient feeds to the runtime setter below) - there is NO hardcoded default, so new launches
 *  switch over with no env var and no redeploy. NEXT_PUBLIC_ARC_CLEAN_LAUNCHER is an optional build-time override. */
const ARC_CLEAN_LAUNCHER_ENV = process.env.NEXT_PUBLIC_ARC_CLEAN_LAUNCHER;
// LIVE for USDC launches (owner decision 2026-11-03, reversing the 2026-11-02 pair-only scoping): Quick Intel flagged
// $UNIPAD (a USDC LaunchToken launch) for its allowlist / exempt / setter functions, so EVERY new launch - USDC AND
// stock pairs - must use the scanner-plain immutable UniPadToken. This gate is TRUE and the clean launch client exists
// (launchClean in lib/client/arcV4DynLaunch.ts), so arcNewLaunchLauncherFor prefers the clean USDC launcher. It stays
// DORMANT until the owner deploys + registers it from /owner (arcCleanLauncherFor returns null until then -> new USDC
// launches fall back to the ASX launcher), so flipping this is safe before the deploy.
const ARC_CLEAN_CLIENT_READY = true;
let arcCleanLauncherRuntime = "";
export function setArcCleanLauncherRuntime(a: string): void {
  if (isAddr(a)) arcCleanLauncherRuntime = a;
}
export function arcCleanLauncherFor(c: Deployment): string | null {
  if (!ARC_CLEAN_CLIENT_READY) return null; // dormant until the launch client exists (see above)
  const env = (ARC_CLEAN_LAUNCHER_ENV ?? "").trim();
  const a = isAddr(env) ? env : arcCleanLauncherRuntime;
  return isArcMainnetUsdc(c) && isAddr(a) ? a : null;
}
/** True when `launcher` is the clean launcher (same ABI as AS minus the allowlist args). */
export function isArcCleanLauncher(c: Deployment, launcher: string | null | undefined): boolean {
  const clean = arcCleanLauncherFor(c);
  return !!clean && !!launcher && clean.toLowerCase() === launcher.toLowerCase();
}

/** EVERY Arc launcher whose tokens this build reads/trades: [Pair?, ASX?, AS?, Dyn?] (deduped, newest first). */
/** Retired UniPad Arc launchers whose tokens still trade: read-only history (pages, Discover, trades), never used for a
 *  new launch. The first ArcV4Launcher (10-field getLaunch, 4 tokens) and the Dyn launcher. */
// The first ArcV4Launcher, the Dyn launcher, and the ORIGINAL pair launcher (0x58d8...90E9, LaunchToken tokens). The
// pair launcher moves here once the scanner-clean pair launcher (ArcV4LauncherPairClean) registers as the pair launcher:
// its live tokens (read via the 12-field getLaunch + pair-quote handling in arcLauncherRead) keep trading and showing.
export const ARC_LEGACY_LAUNCHERS_MAINNET = ["0x401761735b64b70e64424dc833615873b6ff4ccc", "0x99c09120d75a822b5dcdf1341d2400bc3ea5db34", "0x58d8bc87215010ab1693c3e96506f133f44190e9"];
export function arcLaunchersFor(c: Deployment): string[] {
  const out: string[] = [];
  const legacy = isArcMainnetUsdc(c) ? ARC_LEGACY_LAUNCHERS_MAINNET : [];
  for (const a of [arcCleanLauncherFor(c), arcPairLauncherFor(c), ...arcAsLaunchersFor(c), arcV4LauncherFor(c), ...legacy]) {
    if (a && !out.some((x) => x.toLowerCase() === a.toLowerCase())) out.push(a);
  }
  return out;
}

/** The launcher NEW Arc USDC launches go through: the scanner-plain CLEAN launcher once deployed+registered (so the
 *  launched token can't be flagged by Quick Intel - no allowlist / exempt / setters), else the AS launcher when its
 *  flag is on, else the Dyn/v4 launcher. arcCleanLauncherFor is null until the owner deploys the clean launcher, so
 *  this falls back safely until then. Stock pairs route through the clean PAIR launcher (arcPairLauncherFor). */
export function arcNewLaunchLauncherFor(c: Deployment): string | null {
  return arcCleanLauncherFor(c) ?? arcAsLauncherFor(c) ?? arcV4LauncherFor(c);
}

/** True when `launcher` is one of the AS-code launchers (same ABI and EIP-712 domain name). */
export function isArcAsLauncher(c: Deployment, launcher: string | null | undefined): boolean {
  return !!launcher && arcAsLaunchersFor(c).some((a) => a.toLowerCase() === launcher.toLowerCase());
}

export function hasArcV4(c: Deployment): boolean {
  return arcV4LauncherFor(c) !== null;
}

/** NEW Arc mainnet launches go through ArcV4Launcher and nothing else. The live Arc pad v3
 *  (0xc6f9…56C1, and v1/v2 before it) carries the unfixed pre-initialised-pool CRITICAL A-1 (a
 *  1 USDC back-run took 99.90% of a launch on a fork of real Arc state), so it takes no new
 *  launches, and neither does any other Arc venue (DLMM, v2, the v3 prototype launcher):
 *  - "v4":     NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET is configured; the create flow uses only it.
 *  - "paused": it is not; the create flow refuses every new Arc launch.
 *  Existing Arc tokens keep trading, locking, claiming and reading exactly as before. null = not Arc. */
export type ArcLaunchGate = "v4" | "paused" | null;
export function arcLaunchGate(c: Deployment): ArcLaunchGate {
  if (c.key !== "arc-mainnet" && c.chainId !== ARC_MAINNET_CHAIN_ID) return null;
  return hasArcV4(c) ? "v4" : "paused";
}
export const ARC_LAUNCHES_PAUSED =
  "Arc launches are paused until the new launcher is live. Existing Arc tokens keep trading as usual.";
export const ARC_V4_ONLY =
  "New Arc launches open a Uniswap v4 pool through the Arc launcher only. Choose the instant pool under Advanced → Market type.";

/** The Arc launcher that holds allocations and verifies permits: ArcV4Launcher only. The server
 *  signs under the "ArcV4Launcher" EIP-712 domain, so falling back to the (never deployed,
 *  superseded) ArcV3Launcher handed out permits that contract always rejects (audit C-4). */
export function arcAllocLauncherFor(c: Deployment): string | null {
  // New launches' launcher: AS when NEXT_PUBLIC_ARC_AS=1 (signs under its own "ArcV4LauncherAS" domain), else Dyn/v4.
  return arcNewLaunchLauncherFor(c);
}

/** True when the v3/curve stack is complete on this chain. Keep this separate from
 *  `isDeployed`: BNB testnet is deliberately a V2-only rehearsal chain, and treating a
 *  missing v3 pad as "nothing is deployed" disabled its perfectly live V2Launcher. */
export function hasV3(c: { contracts: Deployment["contracts"]; kind?: "evm" | "move" }): boolean {
  if (c.kind === "move") return false;
  return isAddr(c.contracts.launchpad) && isAddr(c.contracts.locker) && isAddr(c.contracts.router);
}

/** True when at least one launch venue belonging to this app actually exists on-chain.
 *  A chain may intentionally be V2-only or V4-only; those are live deployments, not
 *  half-configured v3 deployments. Venue-specific write paths still gate on `hasV3`,
 *  `hasV2`, or `hasV4` before selecting their contract. */
export function isDeployed(c: { contracts: Deployment["contracts"]; kind?: "evm" | "move" }): boolean {
  if (c.kind === "move") return true; // Move chains carry no EVM contracts; their deploy lives in `move`
  const v2 = isAddr(c.contracts.v2Factory) && isAddr(c.contracts.v2Launcher);
  const v4 = isAddr(c.contracts.v4Launcher);
  // The complete Arc-specific stack is a live venue too, but never infer it from a single
  // address: its resolver additionally verifies the chain identity and canonical base/factory.
  const arcV3 = "key" in c && "chainId" in c && (hasArcV3(c as Deployment) || hasArcV4(c as Deployment));
  return hasV3(c) || arcV3 || v2 || v4;
}

// Never let a filter match nothing: a NEXT_PUBLIC_CHAINS typo (or Vercel scrubbing it to
// "[SENSITIVE]") would empty CHAINS and white-screen every page - so degrade to the full set.
// The bare-domain fallback serves ONLY production-live chains (deployed + real mainnet +
// non-localhost RPC); undeployed targets and local/testnet forks appear only when named explicitly.
const deployedAll = ALL_DEPLOYMENTS.filter(
  (d) => isDeployed(d) && META[d.key]?.mainnet === true && !/localhost|127\.0\.0\.1/i.test(d.rpcUrl ?? ""),
);
// The env var's ORDER is the switcher's order: NEXT_PUBLIC_CHAINS="robinhood,base-mainnet,…"
// puts mainnets first without touching code. Unfiltered builds keep the source-array order.
const filtered = ALL_DEPLOYMENTS.filter((d) => CHAIN_KEYS.includes(d.key)).sort(
  (a, b) => CHAIN_KEYS.indexOf(a.key) - CHAIN_KEYS.indexOf(b.key),
);
const selected: Deployment[] = CHAIN_KEYS.length && filtered.length ? filtered : deployedAll;
// Two entries may not claim the same chainId: wagmi de-dupes by id, so the loser silently
// stops being switchable and every write on it targets the winner's contracts. The local
// Base fork (`base`, chainId 8453) and the real `base-mainnet` collide by construction -
// narrow NEXT_PUBLIC_CHAINS rather than shipping both.
const seenChainId = new Map<number, string>();
const DEPLOYMENTS: Deployment[] = selected.filter((d) => {
  const held = seenChainId.get(d.chainId);
  if (held) {
    console.warn(`[chains] "${d.key}" dropped: chainId ${d.chainId} is already served by "${held}". Narrow NEXT_PUBLIC_CHAINS.`);
    return false;
  }
  seenChainId.set(d.chainId, d.key);
  return true;
});
if (CHAIN_KEYS.length) {
  // Literal move keys: MOVE_CHAINS is declared further down the file, so reading it here
  // would hit the temporal dead zone at module load (same trap as ANNOUNCED's META note).
  const moveKeys = ["sui", "aptos", "sui-mainnet", "aptos-mainnet"];
  const unknown = CHAIN_KEYS.filter((k) => !ALL_DEPLOYMENTS.some((d) => d.key === k) && !moveKeys.includes(k));
  if (unknown.length) {
    console.warn(
      `[chains] NEXT_PUBLIC_CHAINS names ${unknown.length} key(s) with no deployment: ${unknown.join(", ")}.` +
        (filtered.length ? "" : " No key matched - falling back to the deployed chains."),
    );
  }
  const pending = filtered.filter((d) => !isDeployed(d)).map((d) => d.key);
  if (pending.length) {
    console.warn(`[chains] serving UNDEPLOYED chain(s): ${pending.join(", ")}. Launch/trade must stay disabled there.`);
  }
}

// Per-chain RPC override. The deployment JSON ships a default RPC, but for production
// (especially mainnets) you'll want a dedicated provider (Alchemy/Infura/QuickNode) for
// reliability + archive logs. Set NEXT_PUBLIC_RPC_<KEY> to override. Refs are literal so
// Next.js inlines them at build time. (RPC URLs aren't secret - the browser wallet uses
// them too - but keep provider keys domain-restricted.)
const RPC_ENV: Record<string, string | undefined> = {
  "elysium-mainnet": process.env.NEXT_PUBLIC_RPC_ELYSIUM_MAINNET,
  "zksync-mainnet": process.env.NEXT_PUBLIC_RPC_ZKSYNC_MAINNET,
  base: process.env.NEXT_PUBLIC_RPC_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_RPC_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_RPC_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_RPC_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_RPC_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_RPC_ARC,
  "arc-testnet": process.env.NEXT_PUBLIC_RPC_ARC_TESTNET,
  // Inert until a verified Arc deployment is promoted into MAINNET_TARGETS. An RPC
  // setting alone can never make the scheduled chain selectable.
  "arc-mainnet": process.env.NEXT_PUBLIC_RPC_ARC_MAINNET,
  "op-sepolia": process.env.NEXT_PUBLIC_RPC_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_RPC_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_RPC_ARBITRUM_SEPOLIA,
  // Mainnets ship a public fallback so the config is complete, but production MUST point
  // these at a paid ARCHIVE endpoint - the DAO vote weight reads balances at a snapshot
  // block, and a pruned node silently degrades that to live balances (see MAINNET_AUDIT
  // §2.2). /api/preflight probes this and fails until it holds.
  "base-mainnet": process.env.NEXT_PUBLIC_RPC_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_RPC_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_RPC_BSC_MAINNET,
  "bnb-testnet": process.env.NEXT_PUBLIC_RPC_BNB_TESTNET,
  // Both ship the chain's own public endpoint, and both publish a rate limit low enough that
  // a busy page will hit it. Point these at a dedicated provider before serving either.
  "plasma-mainnet": process.env.NEXT_PUBLIC_RPC_PLASMA_MAINNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_RPC_STABLE_MAINNET,
  "arbitrum-one": process.env.NEXT_PUBLIC_RPC_ARBITRUM_ONE,
  "op-mainnet": process.env.NEXT_PUBLIC_RPC_OP_MAINNET,
  "polygon-mainnet": process.env.NEXT_PUBLIC_RPC_POLYGON_MAINNET,
  "avalanche-mainnet": process.env.NEXT_PUBLIC_RPC_AVALANCHE_MAINNET,
  "hyperevm-mainnet": process.env.NEXT_PUBLIC_RPC_HYPEREVM_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_RPC_MONAD_MAINNET,
  "ink-mainnet": process.env.NEXT_PUBLIC_RPC_INK_MAINNET,
  "unichain-mainnet": process.env.NEXT_PUBLIC_RPC_UNICHAIN_MAINNET,
  "worldchain-mainnet": process.env.NEXT_PUBLIC_RPC_WORLDCHAIN_MAINNET,
  "xlayer-mainnet": process.env.NEXT_PUBLIC_RPC_XLAYER_MAINNET,
  "mantle-mainnet": process.env.NEXT_PUBLIC_RPC_MANTLE_MAINNET,
  "berachain-mainnet": process.env.NEXT_PUBLIC_RPC_BERACHAIN_MAINNET,
  "flare-mainnet": process.env.NEXT_PUBLIC_RPC_FLARE_MAINNET,
  "sei-mainnet": process.env.NEXT_PUBLIC_RPC_SEI_MAINNET,
};

// Per-chain V4Launcher override, same pattern as RPC_ENV. The deployment JSON is written
// by the contracts workflow; this lets the v4 venue be switched on for a chain with one
// env var the moment the launcher is deployed, without regenerating anything.
// Literal refs so Next.js can inline them at build time.
const V4_ENV: Record<string, string | undefined> = {
  base: process.env.NEXT_PUBLIC_V4_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_V4_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_V4_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_V4_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_V4_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_V4_ARC,
  "arc-testnet": process.env.NEXT_PUBLIC_V4_ARC_TESTNET,
  "arc-mainnet": process.env.NEXT_PUBLIC_V4_ARC_MAINNET,
  "op-sepolia": process.env.NEXT_PUBLIC_V4_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_V4_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_V4_ARBITRUM_SEPOLIA,
  "base-mainnet": process.env.NEXT_PUBLIC_V4_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_V4_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_V4_BSC_MAINNET,
  "plasma-mainnet": process.env.NEXT_PUBLIC_V4_PLASMA_MAINNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_V4_STABLE_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_V4_MONAD_MAINNET,
};

// Arc's dedicated launcher stays separate from the generic v3 address map. These values are
// inert while `arc-mainnet` remains outside MAINNET_TARGETS/CHAINS; reserving them now makes
// eventual activation a verified deployment/config promotion rather than a client rewrite.
const ARC_V3_LAUNCHER_ENV: Record<string, string | undefined> = {
  "arc-mainnet": process.env.NEXT_PUBLIC_ARC_V3_LAUNCHER_MAINNET,
};
const ARC_V3_ROUTER_ENV: Record<string, string | undefined> = {
  "arc-mainnet": process.env.NEXT_PUBLIC_ARC_V3_ROUTER_MAINNET,
};
const ARC_V4_LAUNCHER_ENV: Record<string, string | undefined> = {
  "arc-mainnet": process.env.NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET,
};

// Per-chain V2Launcher override (contracts/src/v2/V2Launcher.sol), same pattern as V4_ENV.
// Setting one of these is the ONLY thing that turns the v2 venue on for a chain: the create
// page reads hasV2() and shows the option disabled everywhere else. Literal refs so Next.js
// can inline them at build time.
//
// Note there is no NEXT_PUBLIC_V2_PLASMA_MAINNET on purpose. Plasma has no v2 factory (see
// the MAINNET_TARGETS comment), so there is nothing for a launcher to be deployed against,
// and v2LauncherFor() refuses an address on a chain with no `v2Factory` rather than letting
// an env var re-enable a venue the chain does not have.
const V2_ENV: Record<string, string | undefined> = {
  base: process.env.NEXT_PUBLIC_V2_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_V2_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_V2_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_V2_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_V2_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_V2_ARC,
  "arc-testnet": process.env.NEXT_PUBLIC_V2_ARC_TESTNET,
  "arc-mainnet": process.env.NEXT_PUBLIC_V2_ARC_MAINNET,
  "op-sepolia": process.env.NEXT_PUBLIC_V2_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_V2_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_V2_ARBITRUM_SEPOLIA,
  "base-mainnet": process.env.NEXT_PUBLIC_V2_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_V2_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_V2_BSC_MAINNET,
  "bnb-testnet": process.env.NEXT_PUBLIC_V2_BNB_TESTNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_V2_STABLE_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_V2_MONAD_MAINNET,
};

// Per-chain V2DividendRouter override (contracts/src/v2/V2DividendRouter.sol), same pattern
// as V2_ENV. This is the trade path that funds holder dividends WITHOUT selling the launch
// token: it takes the launch's `quoteSkimBps` off a buyer's incoming quote and hands it
// straight to the RewardsVault. Setting one is what makes a buy-side skim collectable at
// all, so a launch that configures a skim on a chain with no router here would bake an
// immutable promise into the token that nothing can keep.
//
// A buy sent straight to PancakeSwap/Uniswap pays NO skim - only something in the path can
// take a cut of the quote, and on a raw pair swap the only thing in the path is the pair.
// Every surface that offers the skim has to say that out loud.
//
// No Plasma entry, for the same reason as V2_ENV: no v2 factory there, so no launcher, so
// nothing for a router to be constructed against.
const V2_DIVIDEND_ROUTER_ENV: Record<string, string | undefined> = {
  base: process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ARC,
  "arc-testnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ARC_TESTNET,
  "arc-mainnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ARC_MAINNET,
  "op-sepolia": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ARBITRUM_SEPOLIA,
  "base-mainnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_BSC_MAINNET,
  "bnb-testnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_BNB_TESTNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_STABLE_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_MONAD_MAINNET,
};

// Per-chain CurveGraduator override, same pattern as V2_ENV, and on BNB Chain it is not
// optional: `DeployMainnet` writes the deployment JSON and `DeployBSC` deploys the graduator
// afterwards, so the JSON that ships is always one step behind on that chain. Setting this is
// what lets the create page tell a creator, before they sign, that their curve graduates onto
// PancakeSwap and becomes fee-on-transfer there. Literal refs so Next.js inlines them.
const CURVE_GRADUATOR_ENV: Record<string, string | undefined> = {
  base: process.env.NEXT_PUBLIC_CURVE_GRADUATOR_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ARC,
  "arc-testnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ARC_TESTNET,
  "arc-mainnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ARC_MAINNET,
  "op-sepolia": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ARBITRUM_SEPOLIA,
  "base-mainnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_BSC_MAINNET,
  "bnb-testnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_BNB_TESTNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_CURVE_GRADUATOR_STABLE_MAINNET,
};

// Per-chain PadFeeRouter (contracts/src/PadFeeRouter.sol, one per chain from pad v3.2's DeployMainnet:
// manifest PAD_<CHAIN>_padFeeRouter / deployment JSON `contracts.padFeeRouter`). Setting one routes the
// app's trades on that chain through it (one signature, on-chain `appFeeBps`). Unset, no bytecode, or a
// fee recipient that is not the pad's / launcher's = today's post-trade transfer. On a Uniswap-v4 chain
// the venue's own `feeRouter()` is read on chain and wins for v4 trades. Literal refs so Next inlines them.
const PAD_FEE_ROUTER_ENV: Record<string, string | undefined> = {
  "elysium-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_ELYSIUM_MAINNET,
  "base-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_BSC_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_MONAD_MAINNET,
  "arbitrum-one": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_ARBITRUM_ONE,
  "op-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_OP_MAINNET,
  "polygon-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_POLYGON_MAINNET,
  "avalanche-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_AVALANCHE_MAINNET,
  "hyperevm-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_HYPEREVM_MAINNET,
  "plasma-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_PLASMA_MAINNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_STABLE_MAINNET,
  "ink-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_INK_MAINNET,
  "unichain-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_UNICHAIN_MAINNET,
  "worldchain-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_WORLDCHAIN_MAINNET,
  "xlayer-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_XLAYER_MAINNET,
  "mantle-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_MANTLE_MAINNET,
  "berachain-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_BERACHAIN_MAINNET,
  "flare-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_FLARE_MAINNET,
  "sei-mainnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_SEI_MAINNET,
  robinhood: process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_ROBINHOOD,
  "bnb-testnet": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_BNB_TESTNET,
  "base-sepolia": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_PAD_FEE_ROUTER_ETHEREUM_SEPOLIA,
};

// Per-chain v2 factory override. Only needed on a chain whose v2 factory is NOT in the
// deployment JSON - a local Anvil fork, or a chain that gains a v2 fork later. Never set
// this to "some address that looks like a factory": V2Launcher takes the factory in its
// CONSTRUCTOR, so the launcher already knows the real one and lib/client/exec.ts reads it
// back off the launcher for anything that must be right. This map only decides whether the
// UI believes the chain HAS a v2 at all.
const V2_FACTORY_ENV: Record<string, string | undefined> = {
  base: process.env.NEXT_PUBLIC_V2_FACTORY_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_V2_FACTORY_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_V2_FACTORY_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_V2_FACTORY_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_V2_FACTORY_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_V2_FACTORY_ARC,
  "arc-testnet": process.env.NEXT_PUBLIC_V2_FACTORY_ARC_TESTNET,
  "arc-mainnet": process.env.NEXT_PUBLIC_V2_FACTORY_ARC_MAINNET,
  "op-sepolia": process.env.NEXT_PUBLIC_V2_FACTORY_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_V2_FACTORY_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_V2_FACTORY_ARBITRUM_SEPOLIA,
  "base-mainnet": process.env.NEXT_PUBLIC_V2_FACTORY_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_V2_FACTORY_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_V2_FACTORY_BSC_MAINNET,
  "bnb-testnet": process.env.NEXT_PUBLIC_V2_FACTORY_BNB_TESTNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_V2_FACTORY_STABLE_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_V2_FACTORY_MONAD_MAINNET,
};

/** The RPC the app would use for a key, INCLUDING any NEXT_PUBLIC_RPC_* override. Resolves
 *  for UNDEPLOYED targets too, which is why it reads ALL_DEPLOYMENTS and not CHAINS - the
 *  preflight endpoint has to probe a chain the app is not serving yet. "" if unknown. */
export function rpcUrlFor(key: string): string {
  const override = RPC_ENV[key]?.trim();
  if (override) return override;
  return ALL_DEPLOYMENTS.find((d) => d.key === key)?.rpcUrl ?? "";
}

// ── Move (non-EVM) launchpad chains: Sui + Aptos ──────────────────────────────
// Deployed & verified live (contracts/{sui,aptos}/ignite_launch/deployment.json). They carry
// no EVM contracts; the read layer branches on `kind === "move"` into lib/server/moveRead.ts.
// The empty EVM `contracts` + chainId 0 are inert placeholders - the interactive EVM surfaces
// (create/trade) gate on `kind` and never touch them.
const MOVE_EVM_STUB = {
  chainId: 0,
  mainnet: false,
  fromBlock: 0,
  feeTier: 0,
  contracts: { factory: "", weth: "", launchpad: "", locker: "", router: "" },
  demoTokens: [] as string[],
};

function moveChain(key: string, meta: Meta, move: MoveConfig): LaunchpadChain {
  return {
    ...MOVE_EVM_STUB,
    key,
    kind: "move",
    move,
    rpcUrl: move.rpcUrl,
    baseSymbol: move.nativeDecimals === 9 ? "SUI" : "APT",
    baseDecimals: move.nativeDecimals,
    ...meta,
  };
}

/** The Sui/Aptos MAINNET launchpad chains a move-mainnet.json describes: each one only when its
 *  entry is present and well-formed (lib/move/mainnet.ts), else it does not exist in the app.
 *  `mainnet: true` turns on every real-funds surface (USD figures, real-funds warnings). */
export function moveMainnetChains(json: unknown): LaunchpadChain[] {
  const { sui, aptos } = moveMainnetConfigs(json);
  const out: LaunchpadChain[] = [];
  if (sui) {
    out.push(moveChain("sui-mainnet", {
      label: "Sui", color: "#4da2ff", accent2: "#7cc4ff", nativeSymbol: "SUI", explorer: "https://suiscan.xyz/mainnet",
      note: "UniPad launchpad on Sui mainnet", dex: "UniPad curve + locked pool", mainnet: true,
    }, sui));
  }
  if (aptos) {
    out.push(moveChain("aptos-mainnet", {
      label: "Aptos", color: "#06b6a4", accent2: "#22d3ee", nativeSymbol: "APT", explorer: "https://explorer.aptoslabs.com",
      note: "UniPad launchpad on Aptos mainnet", dex: "UniPad curve + locked pool", mainnet: true,
    }, aptos));
  }
  return out;
}

// The UniPad Aptos test launchpads. DEVNET is the live one: contracts/aptos/pad_launch_v3 (the
// mainnet candidate: create_v3 rules + bundled legs, bundle_buy, rewards routes), IMMUTABLE,
// published 2026-10-27 (tx 0x88d51ada...0dd1, devnet chain id 225) from CLI profile
// unipad-v3-devnet, test curve 0.35 APT virtual (graduates at ~0.99 APT), 0.01 APT create and
// graduation fees. The v2 TESTNET package (0x5b2f...b90c) was wiped by a testnet reset (the
// account is empty since; the faucet needs a sign-in, so a testnet republish waits on funding).
export const APTOS_DEPLOYMENTS: Record<"testnet" | "devnet", MoveConfig> = {
  testnet: {
    vm: "aptos",
    network: "testnet",
    rpcUrl: "https://api.testnet.aptoslabs.com/v1",
    readRpcUrls: ["https://rpc.sentio.xyz/aptos-testnet/v1", "https://api.testnet.aptoslabs.com/v1"],
    explorer: "https://explorer.aptoslabs.com",
    explorerSuffix: "?network=testnet",
    moduleAddress: "0x5b2fef8c2667489fd4aaf3bdde083cb0f0f46c890f37c32ed9822c534dfcb90c",
    registryAddress: "0xff5b0a769c3daca982f734fce98eec756a72a122920abe400c295555a87b76f0",
    module: "launchpad",
    decimals: 6,
    nativeDecimals: 8,
  },
  devnet: {
    vm: "aptos",
    network: "devnet",
    rpcUrl: "https://api.devnet.aptoslabs.com/v1",
    explorer: "https://explorer.aptoslabs.com",
    explorerSuffix: "?network=devnet",
    // 2026-10-29 republish (0.5% supply cut paid at create; profile unipad-v3c-devnet, kept alive by
    // contracts/aptos/pad_launch_v3/scripts/devnet_heal.py). Replaces 0x3ef9...382f (held 1% cut).
    moduleAddress: "0x5297b324e6fac5a70cdd2fd10f2cb6ee0da2f60e1f87545afc5118439c899bfa",
    registryAddress: "0x253c2ee5ad995692d85eb0de6158407bd4e0f4aa42e130e0a6aed6135fa05ac0",
    aptosAbi: "v3",
    module: "launchpad",
    decimals: 6,
    nativeDecimals: 8,
  },
};
const APTOS: MoveConfig = APTOS_DEPLOYMENTS.devnet;

const MOVE_CHAINS: LaunchpadChain[] = [
  // The UniPad multi-token launchpads (contracts/sui/pad_launch, contracts/aptos/pad_launch):
  // anyone creates a fixed-supply token that trades on a virtual-reserve bonding curve and, on
  // sell-out, graduates into a built-in pool whose liquidity has no withdrawal path. Both are on
  // test networks until the mainnet publish; `mainnet: false` keeps every real-funds surface off.
  moveChain(
    "sui",
    { label: "Sui Testnet", color: "#4da2ff", accent2: "#7cc4ff", nativeSymbol: "SUI", explorer: "https://suiscan.xyz/testnet", note: "UniPad launchpad on Sui testnet", dex: "UniPad curve + locked pool", mainnet: false },
    {
      vm: "sui",
      network: "testnet",
      // dapp-kit still speaks JSON-RPC. Mysten's public fullnodes dropped it (-32601), and Suiscan's
      // testnet node lost its index store ("Index store not available": no getCoins, so no buy or sell
      // could be built), measured 2026-09-30. publicnode serves every index method, with CORS.
      rpcUrl: "https://sui-testnet-rpc.publicnode.com",
      graphqlUrl: "https://graphql.testnet.sui.io/graphql",
      explorer: "https://suiscan.xyz/testnet",
      // Release 4 (2026-10-29): a FRESH publish of the current source (fee split, platform share,
      // community rewards, 0.5% supply cut paid to the treasury at create), same testnet terms as r3.
      // Replaces r3 (original 0xd24b...1687, latest 0xc579...97aa, Launchpad 0xb51e...9714); see
      // contracts/sui/pad_launch/frontend.json `supersedes` / `release4`.
      packageId: "0x3c1051a0962c9b424c3652f06feec79103e91daf7ac165f45c59a74b41409c29",
      latestPackageId: "0x3c1051a0962c9b424c3652f06feec79103e91daf7ac165f45c59a74b41409c29",
      launchpadObject: "0x5be3f0cb073ce97e2c363b1090ca09e66caaace16b7548480eeab6f006024c7c",
      module: "launchpad",
      decimals: 6,
      nativeDecimals: 9,
    },
  ),
  moveChain(
    "aptos",
    { label: `Aptos ${APTOS.network === "testnet" ? "Testnet" : "Devnet"}`, color: "#06b6a4", accent2: "#22d3ee", nativeSymbol: "APT", explorer: "https://explorer.aptoslabs.com", note: `UniPad launchpad on Aptos ${APTOS.network}`, dex: "UniPad curve + locked pool", mainnet: false },
    APTOS,
  ),
  // Sui/Aptos MAINNET ("sui-mainnet"/"aptos-mainnet"): present only once move-mainnet.json holds
  // a well-formed deployment. The terminal's own keys of the same name keep serving ANY mainnet
  // token (lib/terminalMove.ts); every terminal branch checks isMoveTerminalChain first.
  ...moveMainnetChains(moveMainnetJson),
];

// ── Solana (non-EVM, non-Move): the UniPad Solana program ─────────────────────────────────────
// contracts/solana/pad_launch, a native program (no Anchor). Deliberately NOT in CHAINS: every
// consumer of CHAINS treats `kind !== "move"` as EVM (viem/wagmi, server reads), and Solana has
// its own wallet (Wallet Standard, lib/sol/wallet.ts), its own reads (lib/sol/padSol.ts) and its
// own surfaces: the /dev Solana tab and /token/<mint>?chain=<key>. A chain shows up on those only
// when `solanaLive` (deployed AND a program id), so the global chain pickers never list it.
export interface SolanaConfig {
  key: string;
  label: string;
  network: "devnet" | "testnet" | "mainnet" | "localnet";
  /** Wallet Standard chain id the wallet signs for. */
  walletChain: `solana:${string}`;
  /** The deployed program id ("" = none). */
  programId: string;
  /** Browser RPC (JSON-RPC over HTTPS, CORS-enabled). */
  rpcUrl: string;
  explorer: string; // base, no trailing slash
  explorerSuffix: string; // e.g. "?cluster=devnet"
  decimals: number; // launched tokens: 6
  nativeDecimals: number; // SOL: 9
  nativeSymbol: "SOL";
  color: string;
  accent2: string;
  mainnet: boolean;
  /** Flip to true once the program is deployed at `programId` AND InitializeConfig has run. */
  deployed: boolean;
}

const SOLANA_META = { nativeSymbol: "SOL" as const, decimals: 6, nativeDecimals: 9, color: "#9945ff", accent2: "#14f195" };

// A local validator for development (solana-test-validator with the program at the devnet id):
// present only when NEXT_PUBLIC_SOLANA_LOCALNET_RPC names a loopback URL, so no deployed build has it.
const SOLANA_LOCALNET_RPC = (process.env.NEXT_PUBLIC_SOLANA_LOCALNET_RPC ?? "").trim();

export const SOLANA_CHAINS: SolanaConfig[] = [
  {
    ...SOLANA_META,
    key: "solana-devnet",
    label: "Solana Devnet",
    network: "devnet",
    walletChain: "solana:devnet",
    // Public id of the devnet program keypair (contracts/solana/.devnet). NOT deployed yet: the
    // devnet faucet was blocked. Set `deployed: true` after `solana program deploy` and the
    // upgrade authority's InitializeConfig; nothing Solana appears in the app until then.
    programId: "ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx",
    rpcUrl: "https://api.devnet.solana.com",
    explorer: "https://explorer.solana.com",
    explorerSuffix: "?cluster=devnet",
    mainnet: false,
    deployed: false,
  },
  {
    ...SOLANA_META,
    key: "solana-mainnet",
    label: "Solana",
    network: "mainnet",
    walletChain: "solana:mainnet",
    // Same program keypair as devnet (one id on every cluster). NOT deployed: the owner deploys,
    // runs InitializeConfig (treasury = owner wallet), then flips `deployed: true` here. Runbook:
    // contracts/solana/MAINNET.md. Swap rpcUrl for a keyed CORS RPC before real traffic.
    programId: "ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx",
    rpcUrl: "https://solana-rpc.publicnode.com",
    explorer: "https://explorer.solana.com",
    explorerSuffix: "",
    mainnet: true,
    deployed: false,
  },
  ...(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/i.test(SOLANA_LOCALNET_RPC)
    ? [{
      ...SOLANA_META,
      key: "solana-localnet",
      label: "Solana Localnet",
      network: "localnet" as const,
      walletChain: "solana:localnet" as const,
      programId: "ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx",
      rpcUrl: SOLANA_LOCALNET_RPC,
      explorer: "https://explorer.solana.com",
      explorerSuffix: `?cluster=custom&customUrl=${encodeURIComponent(SOLANA_LOCALNET_RPC)}`,
      mainnet: false,
      deployed: true,
    }]
    : []),
];

/** A base58 Solana address shape (32-44 chars of the bitcoin alphabet). */
export function isSolanaAddressShape(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}

/** Deployed and has a program id: the only condition under which any Solana surface is offered. */
export function solanaLive(c: SolanaConfig | undefined | null): boolean {
  return !!c && c.deployed === true && isSolanaAddressShape(c.programId);
}

/** Every configured Solana chain by key, live or not (pages say "being deployed" for the latter). */
export function solanaChain(key: string | null | undefined): SolanaConfig | undefined {
  return SOLANA_CHAINS.find((c) => c.key === key);
}

/** The Solana chains the app offers right now. */
export const SOLANA_LIVE: SolanaConfig[] = SOLANA_CHAINS.filter((c) => solanaLive(c));

export function solanaExplorerUrl(c: SolanaConfig, kind: "address" | "tx", id: string): string {
  return `${c.explorer}/${kind}/${id}${c.explorerSuffix}`;
}

// ── Stellar (Soroban, non-EVM): the UniPad Stellar pad ───────────────────────────────────────
// contracts/stellar/pad_launch. Kept OUT of CHAINS for the same reason as Solana: its own
// wallet (Stellar Wallets Kit, lib/stellar/wallet.ts), reads (lib/stellar/*) and surfaces
// (/stellar, /token/<C…>?chain=<key>), offered only where `stellarLive`.
export interface StellarConfig {
  key: string;
  label: string;
  network: "testnet" | "mainnet";
  /** Network passphrase the wallet must sign for. */
  passphrase: string;
  /** The pad contract (C… strkey, "" = none). */
  padId: string;
  /** The native XLM Stellar Asset Contract. */
  xlmSac: string;
  soroswapRouter: string;
  soroswapFactory: string;
  /** Soroban RPC (JSON-RPC over HTTPS, CORS-enabled). */
  rpcUrl: string;
  explorer: string; // stellar.expert base, no trailing slash
  decimals: number; // launched tokens: 7
  nativeDecimals: number; // XLM: 7
  nativeSymbol: "XLM";
  color: string;
  accent2: string;
  mainnet: boolean;
  deployed: boolean;
}

/** A contract strkey shape (C + 55 base32 chars). */
export function isStellarContractShape(s: string | null | undefined): boolean {
  return typeof s === "string" && /^C[A-Z2-7]{55}$/.test(s);
}

const STELLAR_META = { nativeSymbol: "XLM" as const, decimals: 7, nativeDecimals: 7, color: "#7d00ff", accent2: "#00b4ff" };
const stellarRpc = (env: string | undefined, fallback: string) => {
  const v = (env ?? "").trim();
  return /^https:\/\/[^\s]+$/i.test(v) ? v : fallback;
};
// Off until a mainnet pad id is configured (and valid).
const STELLAR_MAINNET_PAD = (process.env.NEXT_PUBLIC_STELLAR_MAINNET_PAD ?? "").trim();

export const STELLAR_CHAINS: StellarConfig[] = [
  {
    ...STELLAR_META,
    key: "stellar-testnet",
    label: "Stellar Testnet",
    network: "testnet",
    passphrase: "Test SDF Network ; September 2015",
    padId: "CCIOJXWH3HLI6WE3IWEU3AYN3LESKHOW47XM5EDWE3ZTHDSDRUPU5JOT",
    xlmSac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    soroswapRouter: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD",
    soroswapFactory: "CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY",
    rpcUrl: stellarRpc(process.env.NEXT_PUBLIC_STELLAR_TESTNET_RPC, "https://soroban-testnet.stellar.org"),
    explorer: "https://stellar.expert/explorer/testnet",
    mainnet: false,
    deployed: true,
  },
  {
    ...STELLAR_META,
    key: "stellar-mainnet",
    label: "Stellar",
    network: "mainnet",
    passphrase: "Public Global Stellar Network ; September 2015",
    padId: STELLAR_MAINNET_PAD,
    xlmSac: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
    soroswapRouter: "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH",
    soroswapFactory: "CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2",
    // Alternatives that answered: soroban-rpc.mainnet.stellar.gateway.fm, rpc.lightsail.network.
    rpcUrl: stellarRpc(process.env.NEXT_PUBLIC_STELLAR_MAINNET_RPC, "https://mainnet.sorobanrpc.com"),
    explorer: "https://stellar.expert/explorer/public",
    mainnet: true,
    deployed: isStellarContractShape(STELLAR_MAINNET_PAD),
  },
];

/** Deployed and has a pad id: the only condition under which any Stellar surface is offered. */
export function stellarLive(c: StellarConfig | undefined | null): boolean {
  return !!c && c.deployed === true && isStellarContractShape(c.padId);
}

/** Every configured Stellar chain by key, live or not. */
export function stellarChain(key: string | null | undefined): StellarConfig | undefined {
  return STELLAR_CHAINS.find((c) => c.key === key);
}

/** The Stellar chains the app offers right now. */
export const STELLAR_LIVE: StellarConfig[] = STELLAR_CHAINS.filter((c) => stellarLive(c));

export function stellarExplorerUrl(c: StellarConfig, kind: "contract" | "tx" | "account", id: string): string {
  return `${c.explorer}/${kind}/${id}`;
}

function hydrateDeployment(d0: Deployment): LaunchpadChain {
  // Applied FIRST, as if the deploy rewire had edited the chain's own entry. No entry = the same object back.
  const d = applyPadNext(d0, PAD_NEXT[d0.key]);
  const switchedPad = d !== d0 && d.contracts.launchpad !== d0.contracts.launchpad;
  const rpcUrl = (RPC_ENV[d.key] && RPC_ENV[d.key]!.trim()) || d.rpcUrl;
  const identityErrors = arcMainnetIdentityErrors({ ...d, rpcUrl }, META[d.key]?.explorer);
  if (identityErrors.length) {
    throw new Error(`[chains] unsafe Arc mainnet configuration: ${identityErrors.join("; ")}. Use official mainnet values.`);
  }
  // A malformed value reads as absent (no custom curves), never as a guessed floor.
  const curveCustom = parseCurveCustom(d.curveCustom) ?? parseCurveCustom((d as { minCurveVirtualBase?: unknown }).minCurveVirtualBase);
  return {
    ...d,
    kind: "evm" as const,
    rpcUrl,
    curveCustom,
    contracts: {
      ...d.contracts,
      v4Launcher: (V4_ENV[d.key] && V4_ENV[d.key]!.trim()) || d.contracts.v4Launcher,
      arcV3Launcher: (ARC_V3_LAUNCHER_ENV[d.key] && ARC_V3_LAUNCHER_ENV[d.key]!.trim()) || d.contracts.arcV3Launcher,
      arcV3Router: (ARC_V3_ROUTER_ENV[d.key] && ARC_V3_ROUTER_ENV[d.key]!.trim()) || d.contracts.arcV3Router,
      arcV4Launcher: (ARC_V4_LAUNCHER_ENV[d.key] && ARC_V4_LAUNCHER_ENV[d.key]!.trim()) || d.contracts.arcV4Launcher,
      v2Launcher: (V2_ENV[d.key] && V2_ENV[d.key]!.trim()) || d.contracts.v2Launcher,
      // A verified third-party venue is a deployment prerequisite, not a claim that OUR
      // launcher is live. Populate the prerequisite here so every consumer agrees which
      // fork this chain uses; hasV2() still requires a V2Launcher address below.
      v2Factory: (V2_FACTORY_ENV[d.key] && V2_FACTORY_ENV[d.key]!.trim()) || d.contracts.v2Factory || externalV2For(d.chainId)?.factory,
      v2Router: d.contracts.v2Router || externalV2For(d.chainId)?.router,
      v2DividendRouter: (V2_DIVIDEND_ROUTER_ENV[d.key] && V2_DIVIDEND_ROUTER_ENV[d.key]!.trim()) || d.contracts.v2DividendRouter,
      // The env override names the graduator of the pad the config was WRITTEN with; a switched pad brings its own.
      curveGraduator: switchedPad ? d.contracts.curveGraduator : (CURVE_GRADUATOR_ENV[d.key] && CURVE_GRADUATOR_ENV[d.key]!.trim()) || d.contracts.curveGraduator,
      padFeeRouter: (PAD_FEE_ROUTER_ENV[d.key] && PAD_FEE_ROUTER_ENV[d.key]!.trim()) || d.contracts.padFeeRouter,
    },
    ...META[d.key],
  };
}

export const CHAINS: LaunchpadChain[] = [
  ...DEPLOYMENTS.map(hydrateDeployment),
  // Move chains obey the same filter as EVM ones: NEXT_PUBLIC_CHAINS="bsc-mainnet" must not
  // still surface the Sui/Aptos demo curves in the switcher. Unset (local dev) → both load,
  // matching the EVM fallback. Name "sui"/"aptos" in the env var to serve them.
  ...(CHAIN_KEYS.length ? MOVE_CHAINS.filter((m) => CHAIN_KEYS.includes(m.key)) : MOVE_CHAINS),
];

/** Every configured chain, including networks filtered out of this frontend build. Used by
 *  the venue-readiness API and deployment tooling; value paths must continue to use CHAINS. */
export function venueChainCatalog(): LaunchpadChain[] {
  return [...ALL_DEPLOYMENTS.map(hydrateDeployment), ...MOVE_CHAINS];
}

/**
 * Networks visible in the roadmap but deliberately absent from the switcher.
 *
 * Configured targets have verified public network/venue data but no 0xVault launcher yet.
 * Scheduled targets still lack an activated 0xVault deployment. Both
 * stay non-selectable: a Create page without a verified destination can only fail or, worse,
 * point a wallet at the wrong chain.
 */
export interface AnnouncedChain {
  key: string;
  label: string;
  color: string;
  nativeSymbol: string;
  /** what a user should understand is missing */
  status: string;
  /** verified venues, or an explicit note that venue details are still pending */
  venue: string;
  /** The NETWORK's own mainnet date (ISO), when it has published one. Never a claim about
   *  our deployment - `status` and the "not deployed" chip carry that, separately. */
  launchDate?: string;
}

/**
 * Public mainnets awaiting an activated 0xVault deployment.
 *
 * Arc's public third-party RPC now serves chain 5042 and current venue bytecode. Arc remains
 * outside MAINNET_TARGETS because our contracts have not completed audit, deployment and
 * canary checks. A public read endpoint alone does not prove broadcast capability or our
 * contract readiness. Never reuse Arc Testnet's identifiers for this mainnet slot.
 * Reviewed against Circle/Arc, Uniswap and Argus's published RPC on 2026-09-15.
 */
export interface UpcomingMainnet extends AnnouncedChain {
  launchDate: string;
  /** Published network identity; not itself an activated 0xVault deployment. */
  expectedChainId: number;
  sourceUrl: string;
  technicalSourceUrl: string;
  /** Historical public infrastructure observation, not a live health or write-access claim. */
  rpcEvidence: { url: string; sourceUrl: string; checkedAt: string; batch: false; scope: string };
  blockers: readonly string[];
  /** Venue compatibility with our reviewed contracts, before their mainnet activation. */
  compatibility: {
    v2: { state: "code-ready" | "network-blocked"; reason: string };
    v3: { state: "code-ready" | "adapter-required"; reason: string };
    v4: { state: "audit-blocked" | "adapter-required"; reason: string };
  };
  /** Public testnet identifiers that must never be pasted into the mainnet slot. */
  forbiddenTestnet: { chainId: number; rpcUrls: readonly string[]; explorer: string };
  /** Reserved public configuration names for the eventual activation. */
  operatorEnv: {
    rpc: string;
    v3Launcher: string;
    v3Router: string;
    v2Factory: string;
    v2Launcher: string;
    v2DividendRouter: string;
    curveGraduator: string;
    v4Launcher: string;
  };
  prerequisites: {
    v3: { factory: string; usdc: string; feeTier: number; sourceUrl: string; reviewedAt: string };
    v2: { factory: string; router: string; sourceUrl: string; reviewedAt: string };
    v4: { poolManager: string; positionManager: string; stateView: string; quoter: string; sourceUrl: string; reviewedAt: string };
  };
}

const ARC_MAINNET_V2 = externalV2For(ARC_MAINNET_CHAIN_ID)!;
const ARC_MAINNET_V4 = externalV4For(ARC_MAINNET_CHAIN_ID)!;

const MAINNET_ANNOUNCEMENTS: UpcomingMainnet[] = [
  {
    key: "arc-mainnet",
    label: "Arc Mainnet",
    color: "#a855f7",
    nativeSymbol: "USDC",
    launchDate: "2026-09-16",
    expectedChainId: ARC_MAINNET_CHAIN_ID,
    status: "Mainnet RPC found · 0xVault deployment pending",
    venue: "Uniswap V2 / V3 / V4 infrastructure available",
    sourceUrl: "https://www.circle.com/pressroom/circle-announces-founding-validator-cohort-and-major-integrations-for-arc-ahead-of-september-16-mainnet-launch",
    technicalSourceUrl: "https://docs.arc.io/arc/concepts/stablecoin-native-model",
    rpcEvidence: {
      url: "https://rpc.arc-scan.org",
      sourceUrl: "https://arguspad.io/argus-v4.json",
      checkedAt: "2026-09-15",
      batch: false,
      scope: "Chain 5042, current blocks and venue bytecode observed through Argus's published third-party RPC. Requests are intermittent; recheck before use. Transaction submission was not tested.",
    },
    blockers: [
      "reliable RPC access and deployment simulation at a current Arc mainnet block",
      "funded deployer and confirmed platform-owner and fee-recipient addresses",
      "external audit of the Arc V3 launcher, launch token, router, and locker",
      "0xVault Arc launcher deployment, ownership acceptance, and capped canary launch",
      "V4 native-payout redesign and external audit",
    ],
    compatibility: {
      v2: {
        state: "code-ready",
        reason: "Uniswap's registry publishes the Arc V2 factory/router and V2Launcher accepts 6-decimal USDC. Public mainnet reads are available; our V2 launcher still needs deployment verification and a canary.",
      },
      v3: {
        state: "code-ready",
        reason: "The experimental ArcV3Launcher uses 6-decimal USDC and bounded token-only V3 liquidity with an atomic opening buy. Local tests pass; external audit and mainnet deployment remain. This range differs from the original ARGUS token, and parity with Argus's current V4 platform is not implemented.",
      },
      v4: {
        state: "adapter-required",
        reason: "Uniswap's Arc V4 stack is deployed and Argus publishes working V4 portals. Our TaxHook requires a WETH9-compatible fallback, while Arc provides no wrapper. Our quote settlement and payout path must be adapted and audited.",
      },
    },
    forbiddenTestnet: ARC_TESTNET_IDENTIFIERS,
    operatorEnv: {
      rpc: "NEXT_PUBLIC_RPC_ARC_MAINNET",
      v3Launcher: "NEXT_PUBLIC_ARC_V3_LAUNCHER_MAINNET",
      v3Router: "NEXT_PUBLIC_ARC_V3_ROUTER_MAINNET",
      v2Factory: "NEXT_PUBLIC_V2_FACTORY_ARC_MAINNET",
      v2Launcher: "NEXT_PUBLIC_V2_ARC_MAINNET",
      v2DividendRouter: "NEXT_PUBLIC_V2_DIVIDEND_ROUTER_ARC_MAINNET",
      curveGraduator: "NEXT_PUBLIC_CURVE_GRADUATOR_ARC_MAINNET",
      v4Launcher: "NEXT_PUBLIC_V4_ARC_MAINNET",
    },
    prerequisites: {
      v3: {
        factory: ARC_MAINNET_V3_FACTORY,
        usdc: ARC_MAINNET_USDC,
        feeTier: ARC_MAINNET_V3_FEE_TIER,
        sourceUrl: "https://github.com/Uniswap/contracts/blob/main/deployments/json/5042.json",
        reviewedAt: "2026-09-15",
      },
      v2: {
        factory: ARC_MAINNET_V2.factory,
        router: ARC_MAINNET_V2.router,
        sourceUrl: ARC_MAINNET_V2.sourceUrl,
        reviewedAt: ARC_MAINNET_V2.reviewedAt,
      },
      v4: {
        poolManager: ARC_MAINNET_V4.poolManager,
        positionManager: ARC_MAINNET_V4.positionManager,
        stateView: ARC_MAINNET_V4.stateView,
        quoter: ARC_MAINNET_V4.quoter,
        sourceUrl: ARC_MAINNET_V4.sourceUrl,
        reviewedAt: ARC_MAINNET_V4.reviewedAt,
      },
    },
  },
];

// Historical announcements stop being upcoming when the deployment catalog already
// contains that chain's core launchpad. This only corrects directory/preflight identity:
// it does not release V4 or the separate Arc V3 prototype, nor enable a trading venue.
export const UPCOMING_MAINNETS: UpcomingMainnet[] = MAINNET_ANNOUNCEMENTS.filter(
  (announcement) => !ALL_DEPLOYMENTS.some((deployment) => deployment.key === announcement.key && isDeployed(deployment)),
);

const CONFIGURED_ANNOUNCED: AnnouncedChain[] = MAINNET_TARGETS.filter(
  // Mainnet-only: "coming soon" is a promise to the public directory, and a staging
  // testnet (bnb-testnet) is not one we are making there.
  (t) => !isDeployed(t) && META[t.key]?.mainnet === true,
).map((t) => {
  const m = META[t.key];
  const v2 = t.contracts.v2Factory ? (externalV2For(t.chainId)?.name ?? "V2 venue") : "";
  // Stable records a v3 factory for completeness, but its 6-decimal USDT0 base cannot pass
  // the current V3 launchpad's Base18 requirement. Do not advertise a route we cannot deploy.
  const v3 = t.contracts.factory && t.key !== "stable-mainnet" ? v3DexLabel(t) : "";
  return {
    key: t.key,
    label: m?.label ?? t.key,
    color: m?.color ?? "#888",
    nativeSymbol: t.baseSymbol.replace(/^W/, ""),
    status: "Contracts not deployed yet",
    venue: [v2, v3].filter(Boolean).join(" + ") || "venue pending",
  };
});

// A chain that has a real MAINNET_TARGETS entry is already described by CONFIGURED_ANNOUNCED;
// keeping its UPCOMING_MAINNETS announcement too would list it twice in the directory. The
// configured entry wins because it carries the verified on-chain identity.
export const ANNOUNCED: AnnouncedChain[] = [
  ...CONFIGURED_ANNOUNCED,
  ...UPCOMING_MAINNETS.filter((u) => !CONFIGURED_ANNOUNCED.some((c) => c.key === u.key)),
];

export type VenueReadinessState = "live" | "deployable" | "audit-blocked" | "unsupported";

export interface VenueReadiness {
  venue: "v2" | "v4";
  state: VenueReadinessState;
  label: string;
  reason: string;
  launcher: string;
  sourceUrl?: string;
  prerequisites?: Record<string, string>;
}

/**
 * Deliberate release fuse. Mainnet launchers can be configured ahead of an audit without
 * making the create form reachable. Flip this only in the audited release that closes the
 * findings in V4_HOOK_FROZEN.md; an env var is intentionally not enough to bypass it.
 */
export const V4_MAINNET_RELEASED = false;

function configuredV4Launcher(c: LaunchpadChain): string {
  const a = (c.contracts.v4Launcher ?? "").trim();
  return isAddr(a) ? a : "";
}

/** Readiness of the complete v4 launch path, not merely the third-party PoolManager. */
export function v4Readiness(c: LaunchpadChain): VenueReadiness {
  if (c.kind === "move") {
    return { venue: "v4", state: "unsupported", label: "V4", reason: "V4 is EVM-only.", launcher: "" };
  }
  const launcher = configuredV4Launcher(c);
  const external = externalV4For(c.chainId);
  const details = external
    ? {
        sourceUrl: external.sourceUrl,
        prerequisites: {
          poolManager: external.poolManager,
          positionManager: external.positionManager,
          stateView: external.stateView,
          quoter: external.quoter,
        },
      }
    : {};

  if (c.mainnet === true) {
    if (!external) {
      return { venue: "v4", state: "unsupported", label: "V4", reason: `No canonical Uniswap v4 deployment is verified on ${c.label}.`, launcher: "" };
    }
    if (!V4_MAINNET_RELEASED) {
      return {
        venue: "v4",
        state: "audit-blocked",
        label: external.name,
        reason: "Mainnet is blocked by unresolved TaxHook findings and the external audit gate.",
        launcher,
        ...details,
      };
    }
  }

  if (launcher) {
    return { venue: "v4", state: "live", label: external?.name ?? "V4", reason: "Launcher deployed.", launcher, ...details };
  }
  if (external) {
    return { venue: "v4", state: "deployable", label: external.name, reason: `PoolManager verified; deploy V4Launcher on ${c.label}.`, launcher: "", ...details };
  }
  return { venue: "v4", state: "unsupported", label: "V4", reason: `No verified v4 PoolManager on ${c.label}.`, launcher: "" };
}

/** The launchable v4 address. Audit-blocked mainnets deliberately return an empty value. */
export function v4LauncherFor(c: LaunchpadChain): string {
  const readiness = v4Readiness(c);
  return readiness.state === "live" ? readiness.launcher : "";
}

/** True when the v4 + tax-hook venue can actually be launched on this chain. */
export function hasV4(c: LaunchpadChain): boolean {
  return v4LauncherFor(c) !== "";
}

export function v4UnavailableReason(c: LaunchpadChain): string {
  const readiness = v4Readiness(c);
  return readiness.state === "live" ? "" : readiness.reason;
}

/** The chain's OWN Uniswap-v2 / PancakeSwap-v2 factory, or "" when the chain has none.
 *  This is the fact that decides whether a v2 venue is even possible here; it is not
 *  something we deploy. */
export function v2FactoryFor(c: LaunchpadChain): string {
  const a = (c.contracts.v2Factory ?? "").trim();
  return isAddr(a) ? a : "";
}

/** Our V2Launcher on this chain, or "" when the v2 venue is not available.
 *  Returns "" when the chain has no v2 factory even if a launcher address is configured:
 *  a launcher cannot exist without a factory to have been constructed against, so an
 *  address in that position is a config error, and treating it as live would send a
 *  creator's opening liquidity into a launch that reverts. */
export function v2LauncherFor(c: LaunchpadChain): string {
  if (!v2FactoryFor(c)) return "";
  const a = (c.contracts.v2Launcher ?? "").trim();
  return isAddr(a) ? a : "";
}

/** True when a token can actually be launched on a v2 pair on this chain. */
/**
 * Can this chain run a BONDING CURVE? Mirrors `Launchpad.BASE_IS_18`. The curve's virtual
 * reserves and graduation target are 18-dp `ether` literals, so a pad whose base is not 18-dp
 * (a stablecoin-gas chain such as Arc, which pairs against 6-dp USDC) is deployed V3LP-ONLY and
 * `_doLaunch` reverts `Base18()` on a curve launch. Gating the picker on the chain's own
 * declared decimals keeps the UI from offering a mode the contract will refuse.
 */
/**
 * ARC-ONLY LAUNCHING. When `NEXT_PUBLIC_LAUNCH_ONLY_CHAIN` names a chain, /create offers that
 * chain and no other; every other served chain stays fully usable for TRADING, lock viewing
 * and dividend claims, so existing holders on Robinhood / BSC / Monad are never stranded by a
 * change of product focus.
 *
 * GUARDED ON `isDeployed`, and that guard is the whole point: setting this to a chain whose
 * contracts are not live yet would leave nobody able to launch anywhere. Until Arc's pad is
 * deployed this returns null and the form behaves exactly as before, so the variable can be
 * set ahead of go-live without arming a trap.
 */
export function launchOnlyChain(): LaunchpadChain | null {
  const key = (process.env.NEXT_PUBLIC_LAUNCH_ONLY_CHAIN ?? "").trim();
  if (!key) return null;
  const c = CHAINS.find((x) => x.key === key);
  return c && isDeployed(c) ? c : null;
}

/** THE CURVE IS PRICED IN WHOLE UNITS OF THE BASE, and so is only a market where the base is
 *  worth something. Launchpad.sol: CURVE_VIRTUAL_BASE = 2 ether opens a curve at 2 base units of
 *  fully diluted value, GRAD_BASE_TARGET = 8 ether graduates it once 8 have been raised (near 50
 *  units of FDV). At 2026-09-25 prices that is a $5,400 open on Robinhood and $1,550 on BNB
 *  Chain - and $0.05 on Monad, graduating after $0.21. The constants are immutable in the
 *  deployed bytecode, so where they price the curve at pocket change the venue is off. */
const CURVE_OPEN_BASE_UNITS = Number(DEFAULT_CURVE_VIRTUAL_BASE / 10n ** 18n); // 2
const CURVE_GRAD_BASE_UNITS = Number(DEFAULT_CURVE_GRAD_TARGET / 10n ** 18n); // 8
const CURVE_MIN_OPEN_FDV_USD = 1_000;
function basePriceUsd(c: Pick<Deployment, "key" | "contracts">): number | null {
  const row = (capTable as { chains: Record<string, Record<string, { priceUsd?: number }>> }).chains[c.key]?.[c.contracts.weth.toLowerCase()];
  return typeof row?.priceUsd === "number" && row.priceUsd > 0 ? row.priceUsd : null;
}
/** True where the fixed curve would open below CURVE_MIN_OPEN_FDV_USD. Unknown price = false:
 *  only a measured price may switch a venue off. */
export function curveTooCheap(c: Pick<Deployment, "key" | "contracts">): boolean {
  const p = basePriceUsd(c);
  return p !== null && p * CURVE_OPEN_BASE_UNITS < CURVE_MIN_OPEN_FDV_USD;
}
export function hasCurve(c: LaunchpadChain): boolean {
  return hasV3(c) && (c.baseDecimals ?? 18) === 18 && !curveTooCheap(c);
}

/** True where the chain's CURRENT pad takes `launchCurve` (a creator-chosen starting virtual
 *  base, `Deployment.curveCustom`). Deliberately independent of `curveTooCheap`: that rule is
 *  about the DEFAULT curve's fixed 2-unit open, and a custom curve opens wherever the creator
 *  puts it, at or above the pad's floor - so Monad offers curve launches here even though its
 *  default curve stays off. `hasCurve` keeps answering for the default curve (the create page
 *  launches through `launch`). */
export function hasCustomCurve(c: LaunchpadChain): boolean {
  return c.kind !== "move" && hasV3(c) && (c.baseDecimals ?? 18) === 18 && curveCustomMin(c) !== null;
}

/** Why the bonding curve is off, in one line the UI can render verbatim. "" when it is on.
 *  The two causes are different facts and a creator deserves the right one. A missing pad is
 *  a deployment gap that closes; a base asset that is not 18-decimal is permanent. The curve's
 *  reserve constants are 18-decimal `ether` literals in Launchpad.sol, which is exactly why
 *  the contract sets BASE_IS_18 = false and reverts Base18() for any mode other than V3LP on
 *  a 6-decimal base like Arc's USDC. Reporting that as "not deployed on Arc" promises a venue
 *  that is never arriving, and sends the creator back to check again tomorrow. */
export function curveUnavailableReason(c: LaunchpadChain): string {
  if (hasCurve(c)) return "";
  if (!hasV3(c)) return `Launcher not deployed on ${c.label}.`;
  if ((c.baseDecimals ?? 18) !== 18) {
    return `${c.label} pairs in ${c.baseSymbol} (${c.baseDecimals ?? 18} decimals) and the curve prices in 18-decimal units, so it cannot run here. Launch to a v3 pool instead.`;
  }
  const p = basePriceUsd(c) ?? 0;
  const usd = (n: number) => (n < 1 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString("en-US")}`);
  const base = `The bonding curve opens at ${CURVE_OPEN_BASE_UNITS} ${c.baseSymbol} of fully diluted value and graduates once ${CURVE_GRAD_BASE_UNITS} ${c.baseSymbol} is raised - about ${usd(p * CURVE_OPEN_BASE_UNITS)} and ${usd(p * CURVE_GRAD_BASE_UNITS)} at ${c.baseSymbol}'s price. That is not a market, so the curve is off on ${c.label}.`;
  return hasCustomCurve(c)
    ? `${base} Launch a curve with your own starting liquidity on the Pro launch page (/dev), or launch to a v3 pool, where you set the opening price.`
    : `${base} Launch to a v3 pool, where you set the opening price.`;
}

export function hasV2(c: LaunchpadChain): boolean {
  return v2LauncherFor(c) !== "";
}

/** Readiness of the direct-pair path. The third-party factory can be ready while ours is not. */
export function v2Readiness(c: LaunchpadChain): VenueReadiness {
  if (c.kind === "move") {
    return { venue: "v2", state: "unsupported", label: "V2", reason: "V2 pairs are EVM-only.", launcher: "" };
  }
  const launcher = v2LauncherFor(c);
  const external = externalV2For(c.chainId);
  const factory = v2FactoryFor(c);
  const router = isAddr(c.contracts.v2Router) ? c.contracts.v2Router! : external?.router ?? "";
  const label = external?.name ?? "V2 pair";
  const details = factory
    ? {
        sourceUrl: external?.sourceUrl,
        prerequisites: { factory, ...(router ? { router } : {}) },
      }
    : {};

  if (launcher) return { venue: "v2", state: "live", label, reason: "Launcher deployed.", launcher, ...details };
  if (factory) {
    return {
      venue: "v2",
      state: "deployable",
      label,
      reason: router
        ? `${label} is verified; deploy V2Launcher on ${c.label}.`
        : `Factory verified; configure its router before enabling the complete V2 path on ${c.label}.`,
      launcher: "",
      ...details,
    };
  }
  if (v2Impossible(c)) {
    return { venue: "v2", state: "unsupported", label: "V2 pair", reason: `${c.label} has no compatible v2 DEX.`, launcher: "" };
  }
  return { venue: "v2", state: "unsupported", label: "V2 pair", reason: `No verified v2 factory/router is configured on ${c.label}.`, launcher: "" };
}

/** Our V2DividendRouter on this chain, or "" when trades are not routed through us here.
 *
 *  Gated on the launcher for the same reason v2LauncherFor() is gated on the factory, and
 *  it is not a style rule: the router's constructor takes `(launcher, pricer)` and reverts
 *  unless `pricer.factory() == launcher.factory()`, so a router address on a chain with no
 *  launcher of ours cannot be a router for our launches. Treating one as live would send a
 *  buyer's quote to a contract that reverts `UnknownLaunch` on every token we made. */
export function v2DividendRouterFor(c: LaunchpadChain): string {
  if (!v2LauncherFor(c)) return "";
  const a = (c.contracts.v2DividendRouter ?? "").trim();
  return isAddr(a) ? a : "";
}

/** The CurveGraduator wired onto this chain's pad, or "" when a bonding curve here still
 *  graduates into a Uniswap v3 pool. Gated on the v2 factory for the same reason
 *  v2LauncherFor() is: a graduator is CONSTRUCTED against a factory, so an address on a chain
 *  with no v2 cannot be one, and believing it would make the create page promise a venue that
 *  does not exist. */
export function curveGraduatorFor(c: LaunchpadChain): string {
  if (!v2FactoryFor(c)) return "";
  const a = (c.contracts.curveGraduator ?? "").trim();
  return isAddr(a) ? a : "";
}

/** True when a bonding curve launched on this chain graduates onto a v2 PAIR rather than a
 *  v3 pool - which also means the token charges its tax on BOTH legs from that moment on.
 *  Chain-level and forward-looking; `getLaunch(token).gradV2` is the per-token truth. */
export function curveGraduatesToV2(c: LaunchpadChain): boolean {
  return curveGraduatorFor(c) !== "";
}

/** The chain's configured PadFeeRouter (NEXT_PUBLIC_PAD_FEE_ROUTER_<KEY>, else the deployment's
 *  `contracts.padFeeRouter`), or "" when none. A CONFIGURATION, not a proof: lib/client/feeRouter.ts
 *  checks its bytecode, rate and fee recipient on chain before any trade uses it. */
export function padFeeRouterFor(c: { contracts: { padFeeRouter?: string } }): string {
  const a = (c.contracts.padFeeRouter ?? "").trim();
  return isAddr(a) ? a : "";
}

/** The platform's fee on a bundled buy, in bps of the bundle size: the app's own swap fee
 *  (APP_SWAP_FEE_BPS, 0.3%, lib/appFee.ts), passed as `feeBps` to LaunchBundler, whose
 *  MAX_FEE_BPS (500) on-chain is the hard ceiling. Was 1% until 2026-10-16. */
export const BUNDLE_FEE_BPS = APP_SWAP_FEE_BPS;

/** The LaunchBundler on this chain, or "" if it cannot actually be used here.
 *
 *  A deployed address is NOT sufficient. Both entry points are payable and wrap the native
 *  the caller sends into the base asset with `IWrappedNative(base).deposit{value: ...}`. That
 *  holds only where the base is the WRAPPED gas token. On Arc the gas token IS the base
 *  (Circle USDC), which exposes no deposit(), so every bundle reverts - and it reverts at the
 *  wallet, after the user has configured the wallets and signed. The bundler IS deployed on
 *  Arc (0x38e4908A...), which is exactly why the address alone cannot be the test. */
/** Our ArcSwapRouter on this chain, or "" when general swapping is not available here.
 *  Both halves are required: a router to send the trade through and the chain's own quoter to
 *  price it. Quoting client-side off slot0 instead would be faster still and wrong on anything
 *  but a tiny trade, because it ignores the ticks the swap actually crosses. */
export function swapRouterFor(c: LaunchpadChain): string {
  const r = (c.contracts.swapRouter ?? "").trim();
  const q = (c.contracts.quoter ?? "").trim();
  return isAddr(r) && isAddr(q) ? r : "";
}

/** The chain's Uniswap QuoterV2. Read-only, and theirs, not ours. */
export function quoterFor(c: LaunchpadChain): string {
  const a = (c.contracts.quoter ?? "").trim();
  return isAddr(a) ? a : "";
}

/** Is the DLMM venue usable here? ALL FOUR pieces, not just the factory.
 *
 *  A factory alone can mint a pool that no router can trade and no quoter can price, and the
 *  failure would land on the first person who tried to buy rather than on us. The existing
 *  `hasV3`/`bundlerFor` checks are written the same way for the same reason. */
function dlmmParts(c: Deployment): { name: string; addr: string }[] {
  const k = c.contracts;
  return [
    { name: "dlmmFactory", addr: (k.dlmmFactory ?? "").trim() },
    { name: "dlmmRouter", addr: (k.dlmmRouter ?? "").trim() },
    { name: "dlmmQuoter", addr: (k.dlmmQuoter ?? "").trim() },
    { name: "dlmmLaunchpad", addr: (k.dlmmLaunchpad ?? "").trim() },
  ];
}

/** DLMM launchpads that must not take new launches. The first HoodLaunchpad on each chain
 *  (deployed 2026-09-20) keyed referral fees by referrer only and paid them in whatever token
 *  the claimer named, so units earned in a worthless quote could drain the USDC/WETH of every
 *  honest launch; it also accepted configs whose quote the factory would never let graduate.
 *  Both hold nothing and have no launches (launchCount() == 0, read 2026-09-21). The venue stays
 *  off while one of these is configured and comes back on its own when the fixed one is wired. */
const RETIRED_DLMM_LAUNCHPADS = new Set([
  "0x29760384023991e77eb4ad4c7439def2b590c5b7", // Arc
  "0x5871cd08e4f12dd655c007510f2a7ecbb54274a0", // Robinhood
]);
function dlmmRetired(c: Deployment): boolean {
  return RETIRED_DLMM_LAUNCHPADS.has((c.contracts.dlmmLaunchpad ?? "").trim().toLowerCase());
}

export function hasDlmm(c: Deployment): boolean {
  return dlmmParts(c).every((p) => isAddr(p.addr)) && !dlmmRetired(c);
}

/** Why the DLMM venue is off here, in words a creator can act on. Empty string = available. */
export function dlmmUnavailableReason(c: Deployment): string {
  if (hasDlmm(c)) return "";
  if (dlmmRetired(c)) {
    return "The DLMM launchpad here is being replaced by a fixed version, so new DLMM launches are paused until it is live.";
  }
  const missing = dlmmParts(c).filter((p) => !isAddr(p.addr));
  // `Deployment` carries no label - the preflight checker calls this for a target that has
  // no META attached yet - so the caller supplies the chain name if it wants one.
  if (missing.length === 4) return "The DLMM venue is not deployed on this chain.";
  // A PARTIAL deployment is the dangerous state, so it is named rather than folded into
  // "not deployed" - someone has to go and finish it, and they need to know which half.
  return `The DLMM venue is only half deployed here (missing ${missing.map((p) => p.name).join(", ")}).`;
}

/** The DLMM contracts, or null where the venue is not fully deployed. Never a partial object:
 *  a caller that got three of four addresses would fail somewhere downstream instead of here. */
export function dlmmFor(
  c: Deployment,
): { factory: string; router: string; quoter: string; launchpad: string; maxBinsPerSide: number } | null {
  if (!hasDlmm(c)) return null;
  const k = c.contracts;
  return {
    factory: (k.dlmmFactory ?? "").trim(),
    router: (k.dlmmRouter ?? "").trim(),
    quoter: (k.dlmmQuoter ?? "").trim(),
    launchpad: (k.dlmmLaunchpad ?? "").trim(),
    // Default low rather than high: too few bins is a narrower opening range, too many is a
    // graduation transaction that exceeds the chain's gas cap and reverts after the sale.
    maxBinsPerSide: k.dlmmMaxBinsPerSide ?? 50,
  };
}

/** The impact-capped router on this chain, or "" where there is none. Same shape as
 *  swapRouterFor - a quoter is still required, because the cap constrains the trade but the
 *  UI still has to price it. Callers must opt in; nothing routes here by default. */
export function cappedSwapRouterFor(c: LaunchpadChain): string {
  const r = (c.contracts.cappedSwapRouter ?? "").trim();
  const q = (c.contracts.quoter ?? "").trim();
  return isAddr(r) && isAddr(q) ? r : "";
}

/** CappedSwapRouter.MAX_IMPACT_BPS. A Solidity `constant`, so this mirror can never drift the
 *  way a settable value would - but it is still a mirror, and venue-availability.test.mjs parses the
 *  contract and fails if the two disagree. */
export const MAX_IMPACT_BPS = 500;

/** The tiers a stock Uniswap v3 factory enables. Verified identical on Arc AND Robinhood
 *  Chain by calling `feeAmountTickSpacing` for each (2026-09-21): 100/1, 500/10, 3000/60,
 *  10000/200, with 2500 and 5000 absent on both. A 0.5% POOL therefore does not exist on
 *  either, which is why the platform's 0.5% is our own fee on the input, not a tier. */
export const DEFAULT_V3_FEE_TIERS = [100, 500, 3000, 10000] as const;

/** @deprecated The name says Arc; the value was never Arc-specific. Use `feeTiersFor(chain)`,
 *  which asks the chain rather than assuming. Kept so existing imports keep compiling. */
export const ARC_FEE_TIERS = DEFAULT_V3_FEE_TIERS;

/** The fee tiers to quote on THIS chain.
 *
 *  Arc and Robinhood happen to enable the same four, which is precisely why this needed
 *  extracting: quoting hardcoded Arc tiers on Robinhood produced correct answers by
 *  coincidence, and the third chain would have been the one to find out. */
export function feeTiersFor(c: Deployment): readonly number[] {
  const t = c.contracts.feeTiers;
  return t && t.length > 0 ? t : DEFAULT_V3_FEE_TIERS;
}

/** ArcSwapRouter's / CappedSwapRouter's IMMUTABLE platform fee, in bps of the input. Mirrors the
 *  deploy argument and is read back on chain before every swap (lib/client/arcSwap.ts refuses a
 *  router whose `feeBps()` differs). It is NOT the app's 0.3% (APP_SWAP_FEE_BPS): the deployed
 *  routers on Arc/Base/BSC/Monad were built at 50 bps with no setter, so this number can only
 *  become APP_SWAP_FEE_BPS by deploying new routers with feeBps 30 and re-pointing swapRouter /
 *  cappedSwapRouter at them. The app adds nothing on top of it (no 0.8% double charge). */
export const SWAP_FEE_BPS = 50;

export function bundlerFor(c: LaunchpadChain): string {
  const a = (c.contracts.bundler ?? "").trim();
  if (!isAddr(a)) return "";
  return c.baseIsWrappedNative === false ? "" : a;
}

/** True when a launch on this chain can charge the buy-side quote skim and have something
 *  actually collect it. The skim rate is immutable on the token, so this is the gate that
 *  stops a creator baking in a dividend nothing can pay. */
export function hasV2DividendRouter(c: LaunchpadChain): boolean {
  return v2DividendRouterFor(c) !== "";
}

/** Venue branding follows the verified deployment rather than a chain-id guess. PancakeSwap
 *  now publishes V2 on Robinhood Chain as well as BNB Chain; a hard-coded BSC-only branch
 *  would silently call it Uniswap while using Pancake's factory. */
const isPancakeChain = (c: LaunchpadChain): boolean => externalV2For(c.chainId)?.protocol === "pancakeswap-v2";

/** What this chain's v2 venue is CALLED, for copy that has to name it ("a buy sent straight
 *  to PancakeSwap pays no skim"). DISPLAY ONLY: no address is ever derived from this string. */
export function v2DexName(c: LaunchpadChain): string {
  const venue = externalV2For(c.chainId);
  if (venue?.protocol === "pancakeswap-v2") return "PancakeSwap";
  if (venue?.protocol === "stable-v2") return "Stable v2";
  // A Uniswap-v2-ABI fork (Merchant Moe, Kodiak, SparkDEX, DragonSwap: pad v3.1, 2026-10-15) is
  // named for what it is, not as Uniswap.
  if (venue && venue.protocol !== "uniswap-v2") return venue.name;
  return "Uniswap v2";
}

/** The same venue with the protocol version spelled out, for a field a HUMAN reads next to a
 *  v3 one ("PancakeSwap v2" beside "Uniswap v3 (canonical)"). `v2DexName` alone is ambiguous
 *  on BSC, where PancakeSwap also runs a v3. DISPLAY ONLY. */
export function v2DexLabel(c: LaunchpadChain): string {
  return externalV2For(c.chainId)?.name ?? (isPancakeChain(c) ? "PancakeSwap v2" : "Uniswap v2");
}

/** The v3 venue actually wired to the chain's factory. BNB Chain uses PancakeSwap v3;
 *  the canonical deployments use Uniswap v3; isolated rehearsals use our self-hosted
 *  Uniswap-v3 core. DISPLAY ONLY: routing still comes entirely from contract addresses. */
export function v3DexLabel(c: Pick<Deployment, "chainId" | "key" | "contracts">): string {
  if (!isAddr(c.contracts.factory)) return "V3";
  if (c.chainId === 56) return "PancakeSwap v3";
  // Uniswap-v3 forks the pad v3.1 eight use (2026-10-15); Mantle and Sei run Oku's canonical
  // Uniswap v3 bytecode, so they keep the Uniswap label.
  if (c.chainId === 80094) return "Kodiak v3";
  if (c.chainId === 14) return "SparkDEX v3.1";
  if (["robinhood-testnet", "arc", "op-sepolia", "unichain-sepolia", "arbitrum-sepolia"].includes(c.key)) {
    return "Self-hosted Uniswap v3";
  }
  return "Uniswap v3";
}

/** The MACHINE id for this chain's v2 venue - the lowercase, hyphenated form an aggregator
 *  or a token list carries in a `dex` field, alongside "uniswap-v3".
 *
 *  This exists because a crawler cannot read prose. Every human-facing surface has been
 *  taught that a graduated bonding curve on BNB Chain trades on a PancakeSwap PAIR, but
 *  `/api/token-info` and `/api/tokenlist` published `dex: "uniswap-v3"` with the chain's v3
 *  fee tier for exactly that pair - and a decoder acting on that calls `slot0()` on an
 *  address that only answers `getReserves()`. Measured on a BNB Chain fork in
 *  contracts/script/prove-feed-shape.mjs. DISPLAY-INDEPENDENT: no address is derived from it. */
export function v2DexId(c: LaunchpadChain): string {
  return externalV2For(c.chainId)?.protocol ?? (isPancakeChain(c) ? "pancakeswap-v2" : "uniswap-v2");
}

/** Why the buy-side dividend skim cannot be offered, in one line the UI renders verbatim.
 *  "" when it can. Distinguishes the two causes because they are different promises: no v2
 *  venue at all is a fact about the chain, no router yet is a fact about our deploy. */
export function v2SkimUnavailableReason(c: LaunchpadChain): string {
  if (hasV2DividendRouter(c)) return "";
  if (!hasV2(c)) return v2UnavailableReason(c);
  return `The dividend router is not deployed on ${c.label} yet, so a skim would collect nothing.`;
}

/** True when the v2 venue can never come to this chain, because the chain has no Uniswap-v2
 *  style DEX to build it on. Reads the explicit `noV2` marker and nothing else: a missing
 *  `v2Factory` means "not configured here", which is not the same claim. */
export function v2Impossible(c: LaunchpadChain): boolean {
  return c.noV2 === true;
}

/** Why the v2 venue is off, in one line the UI can render verbatim. "" when it is on.
 *  The two cases are genuinely different and a creator deserves to know which one they are
 *  looking at: "no v2 exists on this chain" is permanent, "not deployed yet" is not. */
export function v2UnavailableReason(c: LaunchpadChain): string {
  const readiness = v2Readiness(c);
  return readiness.state === "live" ? "" : readiness.reason;
}

// A dividend token OTHER than the pairing asset needs something to convert the tax the
// vault collects (which arrives as the quote) into the token holders are paid in. That
// converter is a deployed address, so its absence is what gates the custom option - the
// same shape as v4Launcher above, and for the same reason: never offer a creator a setting
// that would silently do nothing. Unset everywhere until the dividend venue is deployed,
// which is what keeps DividendPicker locked to the quote asset today.
const DIVIDEND_ENV: Record<string, string | undefined> = {
  base: process.env.NEXT_PUBLIC_DIVIDEND_VENUE_BASE,
  "base-sepolia": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_BASE_SEPOLIA,
  "ethereum-sepolia": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_ETHEREUM_SEPOLIA,
  robinhood: process.env.NEXT_PUBLIC_DIVIDEND_VENUE_ROBINHOOD,
  "robinhood-testnet": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_ROBINHOOD_TESTNET,
  arc: process.env.NEXT_PUBLIC_DIVIDEND_VENUE_ARC,
  "op-sepolia": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_OP_SEPOLIA,
  "unichain-sepolia": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_UNICHAIN_SEPOLIA,
  "arbitrum-sepolia": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_ARBITRUM_SEPOLIA,
  "base-mainnet": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_BASE_MAINNET,
  "ethereum-mainnet": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_ETHEREUM_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_BSC_MAINNET,
  "stable-mainnet": process.env.NEXT_PUBLIC_DIVIDEND_VENUE_STABLE_MAINNET,
};

/** The converter that lets dividends be paid in something other than the pairing asset,
 *  or "" when they can only be paid in the quote. v2-only by construction: the swap that
 *  makes it work is a v2 swap, so a chain with no v2 can never have one. */
export function dividendVenueFor(c: LaunchpadChain): string {
  if (!hasV2(c)) return "";
  // Env override first (lets a deploy flip it on before the address is baked into the config),
  // then the deployed `v2DividendRouter` in the chain config. Its VALUE is only ever a boolean
  // gate here - never sent on-chain - so the router address is the natural thing to point at.
  const a = (DIVIDEND_ENV[c.key] ?? c.contracts.v2DividendRouter ?? "").trim();
  return isAddr(a) ? a : "";
}

/** True when a creator may choose the ERC-20 holders are paid dividends in. */
export function hasCustomDividends(c: LaunchpadChain): boolean {
  return dividendVenueFor(c) !== "";
}

/** Chains this build serves that have NO launchpad deployed. Empty unless an operator has
 *  explicitly enabled a mainnet target ahead of the deploy. */
export const PENDING_CHAINS: LaunchpadChain[] = CHAINS.filter((c) => !isDeployed(c));

/** One line the UI can render verbatim wherever a launch/trade surface would otherwise
 *  point at an address that does not exist. */
export function notDeployedReason(c: LaunchpadChain): string {
  return `${c.label} is configured but no launch venue is deployed there yet.`;
}

// Default to the first DEPLOYED chain: a target that is configured-but-undeployed must
// never become the landing chain, or the home page renders a launchpad that isn't there.
export const DEFAULT_CHAIN = (CHAINS.find(isDeployed) ?? CHAINS[0])?.key ?? "base";

// Full metadata for bridge-only chains (chains the app can switch/read on but which carry
// no launchpad deployment): chainId + rpc (so wagmi can switch + read), native symbol,
// brand colour, and whether it's mainnet. The real-asset bridge's own chain list lives in
// lib/generated/lifiChains.ts; these entries also give those chains labels/colours here.
export interface BridgeChain {
  chainId: number;
  label: string;
  color: string;
  rpc: string;
  native: string; // gas token symbol
  mainnet: boolean;
}
export const BRIDGE_CHAINS: Record<string, BridgeChain> = {
  // Launchpad testnets that are also bridge sources - declared here too so the bridge
  // resolves their chainId/rpc even if NEXT_PUBLIC_CHAINS is narrowed (CHAINS is env-filtered).
  "ethereum-sepolia": { chainId: 11155111, label: "Ethereum Sepolia", color: "#627eea", rpc: "https://ethereum-sepolia-rpc.publicnode.com", native: "ETH", mainnet: false },
  "base-sepolia": { chainId: 84532, label: "Base Sepolia", color: "#0052FF", rpc: "https://base-sepolia-rpc.publicnode.com", native: "ETH", mainnet: false },
  "op-sepolia": { chainId: 11155420, label: "OP Sepolia", color: "#ff0420", rpc: "https://sepolia.optimism.io", native: "ETH", mainnet: false },
  "arbitrum-sepolia": { chainId: 421614, label: "Arbitrum Sepolia", color: "#28a0f0", rpc: "https://sepolia-rollup.arbitrum.io/rpc", native: "ETH", mainnet: false },
  // live bridge-only testnets
  "mode-sepolia": { chainId: 919, label: "Mode Sepolia", color: "#DFFE00", rpc: "https://sepolia.mode.network", native: "ETH", mainnet: false },
  "zora-sepolia": { chainId: 999999999, label: "Zora Sepolia", color: "#4281D3", rpc: "https://sepolia.rpc.zora.energy", native: "ETH", mainnet: false },
  // "soon" testnets (endpoint verified; OFT not yet deployed)
  "bnb-testnet": { chainId: 97, label: "BNB Testnet", color: "#F0B90B", rpc: "https://bsc-testnet-rpc.publicnode.com", native: "tBNB", mainnet: false },
  "avalanche-fuji": { chainId: 43113, label: "Avalanche Fuji", color: "#E84142", rpc: "https://api.avax-test.network/ext/bc/C/rpc", native: "AVAX", mainnet: false },
  "scroll-sepolia": { chainId: 534351, label: "Scroll Sepolia", color: "#EBC28E", rpc: "https://sepolia-rpc.scroll.io", native: "ETH", mainnet: false },
  "blast-sepolia": { chainId: 168587773, label: "Blast Sepolia", color: "#FCFC03", rpc: "https://sepolia.blast.io", native: "ETH", mainnet: false },
  "linea-sepolia": { chainId: 59141, label: "Linea Sepolia", color: "#E9ECF3", rpc: "https://rpc.sepolia.linea.build", native: "ETH", mainnet: false },
  // EVM MAINNETS (real chains) - live once their OFT is funded + deployed + peered
  ethereum: { chainId: 1, label: "Ethereum", color: "#627eea", rpc: "https://ethereum-rpc.publicnode.com", native: "ETH", mainnet: true },
  optimism: { chainId: 10, label: "OP Mainnet", color: "#ff0420", rpc: "https://optimism-rpc.publicnode.com", native: "ETH", mainnet: true },
  avalanche: { chainId: 43114, label: "Avalanche", color: "#E84142", rpc: "https://avalanche-c-chain-rpc.publicnode.com", native: "AVAX", mainnet: true },
  bsc: { chainId: 56, label: "BNB Chain", color: "#F0B90B", rpc: "https://bsc-rpc.publicnode.com", native: "BNB", mainnet: true },
  "arbitrum-one": { chainId: 42161, label: "Arbitrum One", color: "#28a0f0", rpc: "https://arbitrum-one-rpc.publicnode.com", native: "ETH", mainnet: true },
  polygon: { chainId: 137, label: "Polygon", color: "#8247E5", rpc: "https://polygon-bor-rpc.publicnode.com", native: "POL", mainnet: true },
  base: { chainId: 8453, label: "Base", color: "#0052FF", rpc: "https://base-rpc.publicnode.com", native: "ETH", mainnet: true },
};
/** Display label for any bridge chain (launchpad chain or bridge-only). */
export function bridgeLabel(k: string): string {
  return CHAINS.find((c) => c.key === k)?.label ?? BRIDGE_CHAINS[k]?.label ?? k;
}
/** Brand accent for any bridge chain. */
export function bridgeColor(k: string): string {
  return CHAINS.find((c) => c.key === k)?.color ?? BRIDGE_CHAINS[k]?.color ?? "#3b82f6";
}
/** chainId for any bridge chain (launchpad or bridge-only). 0 if unknown. */
export function bridgeChainId(k: string): number {
  return CHAINS.find((c) => c.key === k)?.chainId ?? BRIDGE_CHAINS[k]?.chainId ?? 0;
}
/** Native gas symbol for any bridge chain. */
export function bridgeNative(k: string): string {
  return CHAINS.find((c) => c.key === k)?.nativeSymbol ?? BRIDGE_CHAINS[k]?.native ?? "ETH";
}
/** True if the bridge chain is a mainnet. Launchpad chains are all testnets here. */
export function bridgeIsMainnet(k: string): boolean {
  return BRIDGE_CHAINS[k]?.mainnet ?? false;
}
/** Lenient resolver - falls back to the default chain (for read/UI/theming).
 *  The trailing CHAINS[0] is the last resort: a bad key must degrade to *some* chain
 *  rather than hand every caller `undefined` and blow up the whole page at render. */
export function getChain(key: string | null | undefined): LaunchpadChain {
  return CHAINS.find((c) => c.key === key) ?? CHAINS.find((c) => c.key === DEFAULT_CHAIN) ?? CHAINS[0];
}

/** True when the chain runs on a local dev node (Anvil / a forked mainnet on 127.0.0.1).
 *  There the server dev wallet is harmless: nothing it deploys is worth anything. */
export function isLocalChain(c: LaunchpadChain): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(c.rpcUrl);
}

/** True when a value-handling action (launch, trade) MUST be signed by the user's own
 *  wallet. The unconnected fallback signs with a SHARED SERVER key, so the resulting
 *  token/position belongs to the platform, not the user - acceptable only on a local
 *  dev node. Anything reachable by a real wallet (public testnet included, since those
 *  tokens are the ones people show off) requires a connection. `mainnet` wins over the
 *  local-RPC check: Base/Robinhood are served from a local fork today but carry the REAL
 *  chainId, so a connected wallet on them signs against the real network. */
export function requiresConnectedWallet(c: LaunchpadChain): boolean {
  return c.mainnet === true || !isLocalChain(c);
}

/** Strict resolver for value-handling paths - a mistyped chain must NOT silently
 *  fall back to Base and move funds on the wrong network. */
export function requireChain(key: string | null | undefined): LaunchpadChain {
  const k = (key ?? DEFAULT_CHAIN).trim();
  const c = CHAINS.find((x) => x.key === k);
  if (!c) throw Object.assign(new Error(`unknown chain: ${k}`), { status: 400 });
  return c;
}

/** requireChain + "and our contracts are actually there". Use this on every path that
 *  writes - launch, trade, lock - so a configured-but-undeployed mainnet returns an honest
 *  400 instead of encoding a call to the empty address and letting the wallet guess. */
export function requireDeployedChain(key: string | null | undefined): LaunchpadChain {
  const c = requireChain(key);
  if (!isDeployed(c)) throw Object.assign(new Error(notDeployedReason(c)), { status: 400 });
  return c;
}

// ── Tron (TVM): the UniPad Tron pad ───────────────────────────────────────────────────────────
// contracts/tron (TronLaunchpad + TronLaunchToken). Deliberately NOT in CHAINS, like Solana:
// every consumer of CHAINS treats a non-Move chain as EVM. Tron has its own addresses (T…),
// reads (TronGrid, lib/tron/grid.ts), wallet (TronLink) and surfaces (the /dev Tron tab and
// /token/<T-address>?chain=<key>), offered only while `tronLive` holds (deployed AND a pad).
// The config and its env overrides (NEXT_PUBLIC_TRON_{NILE,MAINNET}_PAD …) live in
// lib/tron/deployments.ts; this re-export is the app-wide entry point.
export { TRON_CHAINS, TRON_LIVE, tronChain, tronExplorerUrl, tronLive, type TronConfig } from "./tron/deployments";

// ── NEAR: the UniPad NEAR pad ─────────────────────────────────────────────────────────────────
// contracts/near/pad_launch: a factory F; each token is the sub-account `<symbol>.F`, BOTH the
// NEP-141 token and its bonding curve. Deliberately NOT in CHAINS, like Solana: every consumer of
// CHAINS treats a non-Move chain as EVM. NEAR has its own reads (lib/near/rpc.ts), wallets
// (@near-wallet-selector, lib/near/wallet.ts) and surfaces (/near, /near/create, /near/<token>),
// offered only while `nearLive` holds (deployed AND a factory account).
export interface NearConfig {
  key: "near-testnet" | "near-mainnet";
  label: string;
  network: "testnet" | "mainnet";
  /** The UniPad factory account ("" = none). */
  factory: string;
  /** JSON-RPC endpoints, tried in order (all CORS-enabled). */
  rpcUrls: string[];
  /** FastNEAR transactions API (keyless indexer for the trade history). */
  txApi: string;
  wnear: string;
  refExchange: string;
  /** Ref Finance app base (pool page = `${refApp}/pool/<id>`). */
  refApp: string;
  explorer: string; // base, no trailing slash
  decimals: number; // launched tokens: 6
  nativeDecimals: number; // NEAR: 24
  nativeSymbol: "NEAR";
  color: string;
  accent2: string;
  mainnet: boolean;
  /** Flip to true once the factory is deployed, initialised and its keys deleted. */
  deployed: boolean;
  /** Older factories on the same network whose markets are still listed and tradable. */
  legacyFactories?: string[];
}

const NEAR_META = { nativeSymbol: "NEAR" as const, decimals: 6, nativeDecimals: 24, color: "#00ec97", accent2: "#9797ff" };

export const NEAR_CHAINS: NearConfig[] = [
  {
    ...NEAR_META,
    key: "near-testnet",
    label: "NEAR Testnet",
    network: "testnet",
    // Live 2026-10-15 (contracts 7f94654): min = default virtual NEAR = 1 NEAR, fee 1% split 50/50.
    // pad-near-t1 is the first testnet factory; its market arcn.* graduated into Ref pool 2799.
    // pad-near-r3 (contracts 21896d3) adds the owner's creator-rewards powers (receiver /
    // community snapshot); r2 and t1 markets have no rewards() view.
    factory: "pad-near-fee4.testnet",
    legacyFactories: ["pad-near-fee3.testnet", "pad-near-fee2.testnet", "pad-near-fee1.testnet", "pad-near-r3.testnet", "pad-near-r2.testnet", "pad-near-t1.testnet"],
    rpcUrls: ["https://rpc.testnet.fastnear.com", "https://test.rpc.fastnear.com", "https://rpc.testnet.near.org"],
    txApi: "https://tx.test.fastnear.com",
    wnear: "wrap.testnet",
    refExchange: "ref-finance-101.testnet",
    refApp: "https://testnet.ref.finance",
    explorer: "https://testnet.nearblocks.io",
    mainnet: false,
    deployed: true,
  },
  {
    ...NEAR_META,
    key: "near-mainnet",
    label: "NEAR",
    network: "mainnet",
    // Will be "pad.near" once funded and deployed; nothing mainnet is offered until then.
    factory: "",
    rpcUrls: ["https://rpc.mainnet.fastnear.com", "https://free.rpc.fastnear.com", "https://rpc.mainnet.near.org"],
    txApi: "https://tx.main.fastnear.com",
    wnear: "wrap.near",
    refExchange: "v2.ref-finance.near",
    refApp: "https://app.ref.finance",
    explorer: "https://nearblocks.io",
    mainnet: true,
    deployed: false,
  },
];

/** A valid NEAR account id (2-64 chars of lowercase a-z, 0-9 and `-_.` separators). */
export function isNearAccountId(s: string): boolean {
  return s.length >= 2 && s.length <= 64 && /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(s);
}

/** Deployed and has a factory: the only condition under which any NEAR surface is offered. */
export function nearLive(c: NearConfig | undefined | null): boolean {
  return !!c && c.deployed === true && isNearAccountId(c.factory);
}

/** Every configured NEAR chain by key, live or not (pages say "being deployed" for the latter). */
export function nearChain(key: string | null | undefined): NearConfig | undefined {
  return NEAR_CHAINS.find((c) => c.key === key);
}

/** Every factory of a chain whose markets the app lists: the current one first, then legacy. */
export function nearFactories(c: NearConfig): string[] {
  return [c.factory, ...(c.legacyFactories ?? [])].filter((f) => isNearAccountId(f));
}

/** An account that can be a market of one of `c`'s factories (`<prefix>.<factory>`). */
export function isNearMarketAccount(c: NearConfig, token: string): boolean {
  return isNearAccountId(token) && nearFactories(c).some((f) => token.endsWith(`.${f}`) && !token.slice(0, -f.length - 1).includes("."));
}

/** The NEAR chains the app offers right now. */
export const NEAR_LIVE: NearConfig[] = NEAR_CHAINS.filter((c) => nearLive(c));

export function nearExplorerUrl(c: NearConfig, kind: "address" | "tx", id: string): string {
  return `${c.explorer}/${kind === "tx" ? "txns" : "address"}/${encodeURIComponent(id)}`;
}

// ── Starknet: STARKPad ────────────────────────────────────────────────────────────────────────
// Starknet's launchpad is STARKPad (/starknet, cairo/starkpad, LIVE on mainnet). NOT in CHAINS, like
// Solana/NEAR/Stellar/Tron: its own wallets, reads and pages. Pickers, /chains, /dev, the terminal
// and the portfolio list STARKNET_LIVE as links into STARKPad. Config: lib/starknet/deployments.ts.
export { STARKNET_CHAINS, STARKNET_LIVE, starknetChain, starknetLive, starknetTokenHref, type StarknetConfig } from "./starknet/deployments";
