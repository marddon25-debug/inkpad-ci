// UniPad mirrors on Arc (contracts/src/mirror, design contracts/mirror/MIRROR_CCIP_V2.md): a
// MirrorToken per asset ("UniTSLA"), identical to the real token (same decimals, same dividend /
// split multiplier) and 1:1 in RAW units with the real token locked in a UniPad vault on its home
// chain: Solana (direct CCIP lane), Robinhood Chain or BNB Chain (CCIP via a relay on Base). A MirrorDesk swaps
// USDC <-> mirror instantly against an operator-signed quote.
//
// DATA ONLY, client-safe. A chain with no deployment here has no mirrors, and every surface that
// uses them (Claim as stock, /stocks/arc trading, launch pairing/rewards) renders nothing there.

import catalog from "@/lib/generated/mirrors.json";
import testnetDeploy from "@/lib/generated/mirrors-testnet.json";
import mainnetDeploy from "@/lib/generated/mirrors-mainnet.json";

export type MirrorCategory = "stock" | "etf" | "stable" | "crypto";
/** Where the real token and its reserve live. */
export type MirrorSource = "solana" | "robinhood" | "bsc";
/** The EVM reserve chains (each: vault there -> its own relay on Base -> its own hub on Arc), and the
 *  KyberSwap market each restocks in, priced in a dollar stable. */
export const MIRROR_EVM_SOURCES = {
  robinhood: { chainId: 4663, kyber: "robinhood", dollar: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", dollarDecimals: 6, chainKey: "robinhood", rpc: "https://rpc.mainnet.chain.robinhood.com" },
  bsc: { chainId: 56, kyber: "bsc", dollar: "0x55d398326f99059fF775485246999027B3197955", dollarDecimals: 18, chainKey: "bsc-mainnet", rpc: "https://bsc-dataseed.bnbchain.org" },
} as const satisfies Record<Exclude<MirrorSource, "solana">, { chainId: number; kyber: string; dollar: string; dollarDecimals: number; chainKey: string; rpc: string }>;
export type MirrorEvmSource = keyof typeof MIRROR_EVM_SOURCES;
export const isEvmSource = (s: MirrorSource): s is MirrorEvmSource => s !== "solana";
/** Mainnet lists only the most liquid Uni stocks (owner 2026-10-29: "focus on the top, most liquid
 *  ones"). Measured: <= 0.6% round trip at $5k on Robinhood Chain AND the pool within 2% of the real
 *  market (CNBC). The rest stay deployed but unlisted (delisted from the Express, fast mint off). */
export const MIRROR_FOCUS = ["TSLA", "NVDA", "AAPL", "MSFT", "GOOGL", "META", "SPY", "QQQ", "MSTR", "CRCL", "COIN", "PLTR", "MU", "TSM", "COST", "SGOV"] as const;
/** Owner 2026-10-31 ("add more stocks ... gold and some other good liquid stocks"): the Robinhood tokens with real
 *  depth (measured round trip: AMZN 0.16% at $1k / 0.49% at $10k ... F 0.80% / 2.9%; no gold token exists on
 *  Robinhood Chain, silver and oil do). Listed AFTER the focus set, in this order, so every live token keeps its
 *  address (hub nonces). The site shows them once listed: MIRROR_SHOWN. Owner 2026-11-01 ("more stocks, silver and gold
 *  and other commodities"): BE TTWO RBLX SNDK RDDT appended (round trip 0.74-1.24% at $1k, 2.1-3.2% at $10k); nothing
 *  else on Robinhood Chain clears that bar, and it still has no gold token. */
export const MIRROR_ADDED = ["AMZN", "INTC", "AMD", "GME", "USO", "SLV", "BABA", "AVGO", "NFLX", "LLY", "F", "BE", "TTWO", "RBLX", "SNDK", "RDDT"] as const;

/** One asset UniPad mirrors (lib/generated/mirrors.json, built and checked by
 *  scripts/mirrors-catalog.mjs): the real token, its logo, and whether holders are restricted. */
export interface MirrorAsset {
  /** The real asset's ticker (TSLA, MSTR, USDT, SOL ...). */
  symbol: string;
  /** The mirror's ERC-20 symbol and name on Arc: UniTSLA, "Uni Tesla". */
  mirrorSymbol: string;
  mirrorName: string;
  name: string;
  category: MirrorCategory;
  /** No issuer holder restriction (stablecoins, crypto): the desk needs no attestation. */
  open: boolean;
  source: MirrorSource;
  /** The real token on its home chain (mainnet): a Solana mint or a Robinhood Chain address. */
  underlying: string;
  decimals: number;
  /** Solana token program (null for EVM tokens). */
  tokenProgram: string | null;
  icon: string | null;
  issuer: string | null;
  /** The real token carries a dividend/split multiplier (Token-2022 scaled UI / uiMultiplier()); the
   *  mirror syncs the same one, so shares = raw x multiplier on both. */
  scaled: boolean;
}

export const MIRROR_ASSETS: MirrorAsset[] = (catalog as { assets: MirrorAsset[] }).assets;
/** Another chain's backing for a ticker whose catalog row is a Solana token: a Robinhood Stock Token or a
 *  BNB Chain bStocks token (one Uni token per ticker either way: a deployment picks one backing, the
 *  deepest, and records it as `source`). */
export const MIRROR_ALTERNATES: MirrorAsset[] = (catalog as { alternates?: MirrorAsset[] }).alternates ?? [];
export const MIRRORS_VERIFIED_AT: string = (catalog as { verifiedAt: string }).verifiedAt;
export const MIRROR_SOURCE_LABEL: Record<MirrorSource, string> = { solana: "Solana", robinhood: "Robinhood Chain", bsc: "BNB Chain" };
export const MIRROR_SOURCE_SHORT: Record<MirrorSource, string> = { solana: "Solana", robinhood: "Robinhood", bsc: "BNB" };
/** Where each source's live price comes from (the market the desk restocks in). */
export const MIRROR_SOURCE_VENUE: Record<MirrorSource, string> = { solana: "Jupiter", robinhood: "KyberSwap", bsc: "KyberSwap" };
export const MIRROR_SOURCE_CHAIN_KEY: Record<MirrorSource, string> = { solana: "solana", robinhood: "robinhood", bsc: "bsc-mainnet" };

/** A listed mirror on one network: the catalog asset plus where it lives there. */
export interface MirrorStock extends MirrorAsset {
  /** MirrorToken on Arc. */
  token: `0x${string}`;
  /** The hub that mints it (one per source chain). */
  hub: `0x${string}`;
  /** The token locked in the vault on this network (= underlying on mainnet; a test token on testnet). */
  vaultToken: string;
  /** The mainnet token the desk prices against (always the real one). */
  priceToken: string;
}

export interface MirrorReserve {
  /** solana: cluster + vault program; an EVM source: chain id + vault contract (+ rpc). */
  cluster?: "mainnet" | "devnet";
  program?: string;
  chainId?: number;
  vault?: string;
  rpc?: string;
}

export interface MirrorDeployment {
  chainId: number;
  hubs: Partial<Record<MirrorSource, `0x${string}`>>;
  desk: `0x${string}`;
  /** Arc's USDC ERC-20 interface (6 dp). */
  usdc: `0x${string}`;
  testnet: boolean;
  reserves: Partial<Record<MirrorSource, MirrorReserve>>;
  stocks: MirrorStock[];
  /** MirrorOracle: every mirror's on-chain USD price (desk v5 fills only within its band). */
  oracle: `0x${string}` | null;
  /** MirrorPegKeeper: holds the Uni/USDC Uniswap v4 pools to the oracle price. */
  keeper: `0x${string}` | null;
  poolManager: `0x${string}` | null;
  /** MirrorExpress: instant buy/sell at the on-chain price from what trades left (no pool); null = not in this file. */
  express: `0x${string}` | null;
  /** The on-demand buy route: MirrorCourier on Arc and MirrorBuyRouter on Robinhood Chain (null = not in this file). */
  courier: `0x${string}` | null;
  buyRouter: `0x${string}` | null;
  sellRouter: `0x${string}` | null;
  /** v6 buy route: MirrorQueueRouter on Robinhood Chain (the bridge call only enqueues) + MirrorBatchCourier on Arc
   *  (one vault deposit per stock per executed batch, split per buyer). null = v5 (buyRouter + courier). */
  queueRouter: `0x${string}` | null;
  batchCourier: `0x${string}` | null;
}

interface DeployFile {
  /** Planned but not yet confirmed on chain (lib/mirrorsDeploy.ts writes it ahead of the deploy). */
  pending?: boolean;
  chainId: number;
  hubs: Partial<Record<MirrorSource, string>>;
  desk: string;
  usdc: string;
  oracle?: string;
  keeper?: string;
  poolManager?: string;
  express?: string;
  courier?: string;
  buyRouter?: string;
  sellRouter?: string;
  queueRouter?: string;
  batchCourier?: string;
  reserves: Partial<Record<MirrorSource, MirrorReserve>>;
  /** `source` is the backing this deployment chose (absent = the catalog row's own). */
  assets: Record<string, { token: string; underlying: string; source?: MirrorSource }>;
}

function fromDeployFile(d: DeployFile, testnet: boolean): MirrorDeployment {
  return {
    chainId: d.chainId,
    hubs: d.hubs as MirrorDeployment["hubs"],
    desk: d.desk as `0x${string}`,
    usdc: d.usdc as `0x${string}`,
    testnet,
    reserves: d.reserves,
    oracle: (d.oracle as `0x${string}` | undefined) ?? null,
    keeper: (d.keeper as `0x${string}` | undefined) ?? null,
    poolManager: (d.poolManager as `0x${string}` | undefined) ?? null,
    express: (d.express as `0x${string}` | undefined) ?? null,
    courier: (d.courier as `0x${string}` | undefined) ?? null,
    buyRouter: (d.buyRouter as `0x${string}` | undefined) ?? null,
    sellRouter: (d.sellRouter as `0x${string}` | undefined) ?? null,
    queueRouter: (d.queueRouter as `0x${string}` | undefined) ?? null,
    batchCourier: (d.batchCourier as `0x${string}` | undefined) ?? null,
    stocks: MIRROR_ASSETS.flatMap((primary) => {
      const f = d.assets[primary.symbol];
      if (!f) return [];
      if (!testnet && !(MIRROR_FOCUS as readonly string[]).includes(primary.symbol)) return [];
      const a = f.source && f.source !== primary.source ? MIRROR_ALTERNATES.find((x) => x.symbol === primary.symbol && x.source === f.source) : primary;
      if (!a || !d.hubs[a.source]) return [];
      return [{
        ...a,
        token: f.token as `0x${string}`,
        hub: d.hubs[a.source] as `0x${string}`,
        vaultToken: f.underlying,
        priceToken: a.underlying,
      }];
    }),
  };
}

// Arc testnet <-> Solana devnet + Robinhood testnet (via Base Sepolia), deployed by
// contracts/solana/mirror_vault/scripts/devnet-list.mjs and contracts/script/mirror-evm-testnet.mjs.
// Test tokens with the real ones' decimals, priced as the real tokens. Listed only in builds with
// NEXT_PUBLIC_MIRRORS_TESTNET=1.
// Arc mainnet: listed as soon as the owner's deploy writes lib/generated/mirrors-mainnet.json (no flag).
const DEPLOYMENTS: MirrorDeployment[] = [
  ...((mainnetDeploy as unknown as Partial<DeployFile>).hubs && !(mainnetDeploy as unknown as Partial<DeployFile>).pending ? [fromDeployFile(mainnetDeploy as unknown as DeployFile, false)] : []),
  ...(process.env.NEXT_PUBLIC_MIRRORS_TESTNET === "1" && (testnetDeploy as unknown as Partial<DeployFile>).hubs
    ? [fromDeployFile(testnetDeploy as unknown as DeployFile, true)]
    : []),
];

export function mirrorDeploymentFor(chainId: number): MirrorDeployment | null {
  return DEPLOYMENTS.find((d) => d.chainId === chainId) ?? null;
}

/** Every network with mirrors in this build (Arc mainnet first once it has them). */
export function mirrorDeployments(): MirrorDeployment[] {
  return DEPLOYMENTS;
}

export function mirrorStock(chainId: number, token: string): MirrorStock | null {
  return mirrorDeploymentFor(chainId)?.stocks.find((s) => s.token.toLowerCase() === token.toLowerCase()) ?? null;
}

/** Mirrors usable as a launch PAIRING asset or a holder REWARD asset on `chainId`: plain ERC-20s
 *  with a live desk price. Empty where no mirrors are deployed. */
export function mirrorPairingAssets(chainId: number): { address: `0x${string}`; symbol: string; name: string; decimals: number; icon: string | null; category: MirrorCategory }[] {
  return (mirrorDeploymentFor(chainId)?.stocks ?? []).map((s) => ({ address: s.token, symbol: s.mirrorSymbol, name: s.mirrorName, decimals: s.decimals, icon: s.icon, category: s.category }));
}

/** Arc mainnet's retired v1 Uni stock tokens (hub v5), once the site runs v2: ticker by v1 address. Still recognised so
 *  pair tokens launched against v1 (test9 = UniTSLA v1, TEST2 = UniNVDA v1) keep their name, logo and decimals. */
const LEGACY_V1 = new Map(Object.entries((mainnetDeploy as unknown as { legacy?: { hubs: { robinhood: string }; assets: Record<string, string> } }).legacy?.assets ?? {}).map(([sym, a]) => [a.toLowerCase(), sym]));
const LEGACY_V1_HUB = (mainnetDeploy as unknown as { legacy?: { hubs: { robinhood: string } } }).legacy?.hubs.robinhood ?? null;

/** The mirror at `address` in any deployment of this build (addresses are unique across chains), v1 Uni stocks included. */
export function mirrorByAddress(address: string): (MirrorStock & { chainId: number }) | null {
  const a = address.toLowerCase();
  for (const d of DEPLOYMENTS) {
    const s = d.stocks.find((x) => x.token.toLowerCase() === a);
    if (s) return { ...s, chainId: d.chainId };
  }
  const sym = LEGACY_V1.get(a);
  const d = sym ? DEPLOYMENTS.find((x) => !x.testnet) : null;
  const s = d?.stocks.find((x) => x.symbol === sym);
  return s && d && LEGACY_V1_HUB ? { ...s, token: address as `0x${string}`, hub: LEGACY_V1_HUB as `0x${string}`, chainId: d.chainId } : null;
}

/** Mirrors as PAIRING (quote) assets for the pad on `chainId`, in lib/chains.ts QuoteAsset shape.
 *  Offered only where the pad's own `quoteAllowed` says yes (lib/client/quoteEligibility.ts reads
 *  it), so listing them here can never produce a launch the pad refuses; the owner allows them
 *  from /owner. Proven on a fork of Arc mainnet against the real pad v3 (contracts
 *  test/MirrorPairArcFork.t.sol): launch, router buy/sell and holder rewards, all in the mirror. */
export function mirrorQuoteAssets(chainId: number): { address: string; symbol: string; decimals: number }[] {
  return (mirrorDeploymentFor(chainId)?.stocks ?? []).map((s) => ({ address: s.token, symbol: s.mirrorSymbol, decimals: s.decimals }));
}

export const MIRROR_CATEGORY_LABEL: Record<MirrorCategory, string> = { stock: "Stock", etf: "ETF", stable: "Stablecoin", crypto: "Crypto" };

/** The desk's EIP-712 quote (MirrorDesk.QUOTE_TYPEHASH, domain "UniPad Mirror Desk" v1). */
export const MIRROR_QUOTE_TYPES = {
  Quote: [
    { name: "user", type: "address" },
    { name: "token", type: "address" },
    { name: "buy", type: "bool" },
    { name: "mirrorAmount", type: "uint256" },
    { name: "usdcAmount", type: "uint256" },
    { name: "feeBps", type: "uint16" },
    { name: "expiry", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

export const mirrorDeskDomain = (chainId: number, desk: `0x${string}`) =>
  ({ name: "UniPad Mirror Desk", version: "1", chainId, verifyingContract: desk }) as const;

/** Plain words for a desk revert (the error names in mirrorDeskAbi). */
export const MIRROR_DESK_ERRORS: Record<string, string> = {
  NotAttested: "Confirm the eligibility statement first.",
  Expired: "The price expired before the swap landed. Try again for a fresh price.",
  WrongUser: "That price was quoted for another wallet.",
  AlreadyFilled: "That price was already used. Try again for a fresh one.",
  BadSignature: "The desk didn't sign that price.",
  NotListed: "That mirror isn't listed.",
  DeskHalted: "The desk is paused.",
  FeeChanged: "The desk's fee changed after you were quoted. Try again for a fresh price.",
  ZeroAmount: "Amount too small.",
  TransferBlocked: "This mirror is paused, or this wallet is frozen by the issuer controls.",
  ERC20InsufficientBalance: "Not enough balance for that amount.",
  ERC20InsufficientAllowance: "The approval is lower than the amount.",
  SafeERC20FailedOperation: "A token transfer failed.",
  OffPrice: "That price is too far from the on-chain price right now. Try again for a fresh price.",
  NoPrice: "The on-chain price for this mirror is stale or paused, so the desk won't trade it right now.",
  RateLimited: "The desk has reached its trading limit for this mirror for now. Try a smaller amount or later.",
};

/** The USDC leg (before the desk's fee) that a buy of `gross` USDC total can carry: the desk
 *  pulls usdcAmount + fee, fee = usdcAmount * feeBps / 10_000 rounded down. */
export function usdcLegForBudget(gross: bigint, feeBps: number): bigint {
  if (gross <= 0n) return 0n;
  const fits = (l: bigint) => l + (l * BigInt(feeBps)) / 10_000n <= gross;
  let leg = (gross * 10_000n) / (10_000n + BigInt(feeBps));
  // The fee rounds down, so the exact answer can sit a unit or two either side: settle on the
  // largest leg that still fits the budget.
  while (!fits(leg)) leg -= 1n;
  while (fits(leg + 1n)) leg += 1n;
  return leg;
}

export const mirrorDeskAbi = [
  { type: "function", name: "attested", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "attest", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "feeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "halted", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "quoteSigner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "open", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "bool" }] },
  // desk v5: the oracle band and the USDC limits
  { type: "function", name: "bandBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "fairUsdc", stateMutability: "view", inputs: [{ name: "token", type: "address" }, { name: "mirrorAmount", type: "uint256" }], outputs: [{ name: "usdcAmount", type: "uint256" }, { name: "fresh", type: "bool" }] },
  { type: "function", name: "tradable", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "error", name: "OffPrice", inputs: [{ name: "usdcAmount", type: "uint256" }, { name: "fairUsdc", type: "uint256" }] },
  { type: "error", name: "RateLimited", inputs: [{ name: "available", type: "uint256" }] },
  // Every MirrorDesk / MirrorToken / OZ ERC-20 error, so a revert reads as words, not a selector.
  ...(["OnlyOwner", "NotAttested", "Expired", "WrongUser", "AlreadyFilled", "BadSignature", "NotListed", "DeskHalted", "FeeTooHigh", "ZeroAmount", "FeeChanged", "OnlyHub", "NoPrice", "BadBand"] as const).map(
    (name) => ({ type: "error", name, inputs: [] }) as const,
  ),
  { type: "error", name: "TransferBlocked", inputs: [{ name: "from", type: "address" }, { name: "to", type: "address" }] },
  { type: "error", name: "ERC20InsufficientBalance", inputs: [{ name: "sender", type: "address" }, { name: "balance", type: "uint256" }, { name: "needed", type: "uint256" }] },
  { type: "error", name: "ERC20InsufficientAllowance", inputs: [{ name: "spender", type: "address" }, { name: "allowance", type: "uint256" }, { name: "needed", type: "uint256" }] },
  { type: "error", name: "SafeERC20FailedOperation", inputs: [{ name: "token", type: "address" }] },
  {
    type: "function",
    name: "quoteHash",
    stateMutability: "view",
    inputs: [
      {
        name: "q",
        type: "tuple",
        components: [
          { name: "user", type: "address" },
          { name: "token", type: "address" },
          { name: "buy", type: "bool" },
          { name: "mirrorAmount", type: "uint256" },
          { name: "usdcAmount", type: "uint256" },
          { name: "feeBps", type: "uint16" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
        ],
      },
    ],
    outputs: [{ type: "bytes32" }],
  },
  {
    type: "function",
    name: "fill",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "q",
        type: "tuple",
        components: [
          { name: "user", type: "address" },
          { name: "token", type: "address" },
          { name: "buy", type: "bool" },
          { name: "mirrorAmount", type: "uint256" },
          { name: "usdcAmount", type: "uint256" },
          { name: "feeBps", type: "uint16" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
        ],
      },
      { name: "sig", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

/** MirrorOracle reads (contracts/src/mirror/MirrorOracle.sol): 1e8 USD per whole RAW token. */
export const mirrorOracleAbi = [
  { type: "function", name: "priceOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ name: "price", type: "uint256" }, { name: "updatedAt", type: "uint256" }, { name: "fresh", type: "bool" }] },
  { type: "function", name: "feedOf", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "push", stateMutability: "nonpayable", inputs: [{ name: "tokens", type: "address[]" }, { name: "prices", type: "uint128[]" }, { name: "times", type: "uint64[]" }], outputs: [] },
] as const;

/** MirrorPegKeeper reads (contracts/src/v4/MirrorPegKeeper.sol). */
export const mirrorKeeperAbi = [
  { type: "function", name: "deviationBps", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "int256" }] },
  { type: "function", name: "triggerBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "rebalance", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }], outputs: [{ name: "usdcAmount", type: "uint256" }, { name: "tokenAmount", type: "uint256" }] },
  {
    type: "function",
    name: "marketOf",
    stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [
      {
        name: "key",
        type: "tuple",
        components: [
          { name: "currency0", type: "address" },
          { name: "currency1", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "tickSpacing", type: "int24" },
          { name: "hooks", type: "address" },
        ],
      },
      { name: "tokenIs0", type: "bool" },
      { name: "listed", type: "bool" },
    ],
  },
] as const;
