import capTable from "./generated/capUnits.json";
// 2026-11-07 testnet wave (contracts/ops/pad-v3.2-testnets-2026-11-07): pad v3.2 + canonical Uniswap v3/v2 we deployed
import { externalV2For, externalV4For } from "./externalVenues";
import { APP_SWAP_FEE_BPS } from "./appFee";
import { applyPadNext, PAD_NEXT } from "./padNext";
import { DEFAULT_CURVE_GRAD_TARGET, DEFAULT_CURVE_VIRTUAL_BASE, curveCustomMin, parseCurveCustom, type CurveCustomConfig } from "./curveCustom";
// Sui/Aptos MAINNET launchpads: written by the publish watcher; null (absent) until deployed.
import moveMainnetJson from "./generated/move-mainnet.json";
import { moveMainnetConfigs } from "./move/mainnet";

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
  return listed;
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
 // GeckoTerminal slug per chains-research/hyperevm-mainnet.json
  // pad v3.1 eight (chains-research-8/<key>.json geckoTerminal)
  57073: "ink",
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

const MAINNET_ANNOUNCEMENTS: UpcomingMainnet[] = [];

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
