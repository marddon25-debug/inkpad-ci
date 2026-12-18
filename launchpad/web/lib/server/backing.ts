import "server-only";
import { decodeFunctionResult, encodeFunctionData, formatUnits, type Address, type Hex } from "viem";
import { clientsFor } from "./client";
import { MULTICALL3, swrCache } from "./cache";
import { payoutAssetsFor, isCurated, type PayoutAsset, type PayoutCategory } from "../payoutAssets";
import { requireChain } from "../chains";

/**
 * WHAT IT COSTS TO BUY THE PAYOUT ASSET, measured live.
 *
 * The V2DividendRouter skims `quoteSkimBps` off a buyer's incoming quote (WBNB on BSC) and
 * hands it to the vault, which converts that quote into the creator's chosen payout asset.
 * The launch token is never sold to fund a payout. So the ONLY cost between a buyer's skim
 * and a holder's dividend is the price impact of that conversion - and it comes straight out
 * of what holders receive.
 *
 * That number is invisible at pick time and enormous at pay time. On BNB Chain the tokenised
 * equities are almost all concentrated-range positions: measured 2026-08-01, METAB costs
 * 0.18% at 0.05 BNB, 3.6% at 1 BNB and 48% at 2 BNB; TSLAon costs 0.18% at 1 BNB and 29% at
 * 2. A single-point measurement would have called both of them free. That is why this module
 * returns a CURVE and not a number, and why the size that matters is the caller's, not ours.
 *
 * ── THE ASSET IT IS PRICED AGAINST IS NOT ALWAYS THE PAIRING ASSET ──────────────────────
 * The conversion starts in the quote (WBNB on BSC) because that is what the skim arrives in,
 * but almost nothing on this chain has its depth against WBNB. Measured 2026-08-03 at block
 * 113,787,782: every one of the ten curated tokenised equities, plus FDUSD, DAI, ETH and
 * XAUt0, quotes best through USDT. An earlier pass that priced them against WBNB alone
 * concluded they were dead - NVDAB, whose USDT pool carries ~$535k and did $13.1M of volume
 * in 24h, was reported as having no route at all. So a hop through USDT is not a refinement
 * here, it is the route, and the venue on the far side of it differs per asset: NVDAB and
 * AAPLB are deepest on UNISWAP v3, and TSLAB / GOOGLB / METAB / MSFTB / QQQB / NVDAon are
 * reachable only on PANCAKESWAP. A probe that knows one venue, or only WBNB, gets the wrong
 * answer for half the list.
 *
 * Three rules the implementation does not bend:
 *  - the quote comes from the VENUE'S OWN QUOTER (PancakeSwap's v2 router getAmountsOut, the
 *    v3 QuoterV2), never from reserves. A fork's fee is 25 bps here and 30 bps elsewhere, and
 *    a reserve-derived number would be silently wrong on whichever chain we guessed wrong;
 *  - an asset whose price cannot be READ is `unknown`, never `free`. An RPC failure and an
 *    empty pool are different facts and are reported as different facts;
 *  - the measurement timestamp travels with the answer, because a cached cost presented as
 *    live is the same lie as no cost at all.
 */

// ─────────────────────────────────────────────────────────────────────────────────────────
//  VENUES
// ─────────────────────────────────────────────────────────────────────────────────────────
// Only chains whose quoters were called live appear here. A chain that is absent gets its
// asset list back with every cost `null` and an honest reason, because inventing a router
// address for an unverified chain is how a conversion ends up quoted against a ghost venue
// (BSC_MAINNET.md: Ethereum's Uniswap v2 factory address ALSO holds code on BNB Chain, with
// 1,082 pairs nobody trades).

interface V3Venue {
  label: string;
  quoter: Address;
  /**
   * The venue's own factory, ASKED for `getPool` before anything is quoted.
   *
   * This is the same first step `V3DividendRouter._bestPool` takes ("if (p == address(0))
   * continue"), and here it is also the difference between a measurement that finishes and
   * one that does not. A v3 quote is a real simulated swap that walks the tick bitmap, and on
   * a public node the heavy ones cost hundreds of milliseconds each; a `getPool` is one
   * SLOAD. Measured on this list: sixteen (venue, tier, direct-or-hopped) candidates per
   * asset, of which METAB has ONE live pool and NVDAB six. Quoting the empty fifteen cost
   * 130s of round one and 142s of round two, for answers that are all "no pool".
   *
   * An UNREAD `getPool` does not prune. Pruning on a failed read would silently drop the
   * route the dividend takes and report a worse one as the best - the exact class of error
   * this module refuses everywhere else. Unread means "quote it and find out".
   */
  factory: Address;
  /**
   * Fee tiers this venue actually enables - AND THE TWO VENUES DO NOT SHARE A LADDER.
   *
   * Measured 2026-08-03 at BSC block 113,787,782 by calling `feeAmountTickSpacing` on each
   * factory for all five candidate tiers:
   *
   *   Uniswap v3    0xdB1d…61F7   100 -> 1   500 -> 10   2500 -> 0    3000 -> 60   10000 -> 200
   *   PancakeSwap v3 0x0BFb…1865  100 -> 1   500 -> 10   2500 -> 50   3000 -> 0    10000 -> 200
   *
   * So Uniswap enables FOUR (100/500/3000/10000) and PancakeSwap enables FOUR
   * (100/500/2500/10000), and each returns 0 - "not enabled" - for the other's odd one out.
   * A tier a factory does not enable can never hold a pool, so a shared five-long list is not
   * a harmless superset: it spends a probe per asset per size on a pool that cannot exist.
   *
   * The comment this replaces claimed the Uniswap factory enabled all five and that this had
   * been "verified". It had not: `feeAmountTickSpacing(2500)` on that factory answers 0. That
   * is also `V3DividendRouter`'s own finding - it checks every tier against its own venue's
   * factory at deployment and REVERTS `BadTier(2500)` if handed Pancake's ladder for Uniswap.
   *
   * Missing a tier that IS enabled hides a pool, which is the expensive direction: four of
   * the curated equities (TSLAB, GOOGLB, METAB, SPYon) are reachable only on PancakeSwap's
   * 2500, a tier Uniswap does not have at all.
   */
  fees: number[];
}

/**
 * THE ADAPTERS THE VAULT CAN ACTUALLY EXECUTE THROUGH. Plural, and that is the correction
 * this round makes.
 *
 * `RewardsVault._swapToReward` hands the holders' slice to whatever `IRewardSwapper` the
 * creator wired, and this repo now ships TWO of them:
 *
 *   `UniV2RewardSwapper` (VaultFactory.sol) does exactly one thing - `factory.getPair(base,
 *   token)` and drive that pair if it exists, otherwise `base -> hop -> token` across two v2
 *   pairs, otherwise `revert NoRoute()`. It does not shop and it knows one venue.
 *
 *   `V3DividendRouter` (src/v3) knows a LIST of concentrated-liquidity venues, each with its
 *   own factory, own quoter and own fee ladder, and it CHOOSES by measurement: every enabled
 *   tier on every venue that has a pool is priced at the caller's size and the largest output
 *   wins, direct or through one hop. Its legs may sit on DIFFERENT venues, which is the shape
 *   no single-venue swapper can execute at all.
 *
 * Neither is wired by the pad: `V2Launcher._wireVault` deliberately sets no swapper, and
 * `RewardsVault.setSwapper` is creator-owned. So the honest statement about any payout asset
 * is not "the vault reaches it" but "an adapter this pad ships reaches it, once the creator
 * points their vault at that adapter" - and WHICH adapter is the part a creator has to know,
 * because the two reach different sets.
 *
 * How different, measured 2026-08-03 at BSC block 113,787,782, converting 0.05 WBNB:
 *
 *              best executable route              via the v2 adapter alone
 *   NVDAB      Uniswap v3 0.05% via USDT    0 bps   NO PancakeSwap v2 pair at all
 *   AAPLB      Uniswap v3 0.05% via USDT    0 bps   NO pair
 *   QQQB       PancakeSwap v3 0.01% via USDT 0 bps  NO pair
 *   METAB      PancakeSwap v3 0.25% via USDT 1 bps  NO pair
 *   MSFTB      PancakeSwap v3 1% via USDT    6 bps  NO pair
 *   TSLAB      PancakeSwap v3 0.25% via USDT 7 bps  2,677 bps
 *   NVDAon     PancakeSwap v3 0.01% via USDT 7 bps  9,772 bps
 *   SPYon      PancakeSwap v3 0.25% via USDT 20 bps 6,319 bps
 *   GOOGLon    PancakeSwap v3 1% via USDT   25 bps  4,274 bps
 *   FDUSD      PancakeSwap v3 0.01% via USDT 0 bps  7,937 bps
 *
 * The previous version of this module knew only the v2 adapter and therefore reported every
 * one of those rows as unpayable or ruinous. That was a true statement about ONE adapter and
 * a false statement about the market: NVDAB/USDT carries ~$535k of liquidity and did $13.1M
 * of volume in 24h. Refusing it as "no route" is the error this list exists to stop.
 */
interface V2Adapter {
  /** Named, because every refusal this module writes has to say WHOSE pair was missing. */
  label: string;
  /** How a creator obtains one, in the row that tells them to. */
  how: string;
  /** The v2 factory the adapter is constructed from - it takes it FROM the router, so this is
   *  the same deployment the router below belongs to, and `getPair` is asked, never derived
   *  from an init-code hash (which differs on every fork). */
  factory: Address;
  /** The adapter's `hop`, i.e. the single intermediate it may use when there is no direct
   *  pair. Wired per adapter deployment; on BSC the sane choice is the venue's own hop asset
   *  below, so it is not restated. */
  hopIsVenueHop: true;
}

/**
 * `V3DividendRouter`, described by what it can REACH rather than by an address, because there
 * is no live deployment of it on this chain yet and inventing one would be the ghost-venue
 * mistake in a new costume.
 *
 * It reaches every venue in `BackingVenue.v3` (that is the list `DeployV3Dividends.s.sol`
 * takes, checked tier by tier against each venue's own factory) and hops through
 * `BackingVenue.hop`. Nothing here is a separate address list, so the two cannot drift.
 */
interface V3Adapter {
  label: string;
  how: string;
}

interface BackingVenue {
  label: string;
  /** Uniswap-v2-style router. `getAmountsOut` is in IUniswapV2Router01, so every fork ships
   *  it AND ships it with its own fee baked in, which is the point of asking the router. */
  v2Router?: Address;
  /** The adapters this pad ships for this chain. BOTH absent = nothing on this chain can
   *  convert a skim, whatever the quoters say. */
  payV2?: V2Adapter;
  payV3?: V3Adapter;
  v3: V3Venue[];
  /**
   * Mid asset for two-hop routes. It is not optional decoration: on BSC the deep pools for
   * FDUSD, DAI, XAUt0 and every tokenised equity are against USDT, not against WBNB. Direct
   * WBNB routes priced FDUSD at 1.25% and XAUt0 at 0.83% while the USDT hop prices them at
   * 0.08% and 0.20%, so a hop-blind measurement does not merely lose precision, it condemns
   * good assets.
   */
  hop?: { address: Address; symbol: string; feeIn: number };
  /** Default ladder, as DECIMAL STRINGS in whole units of the chain's base asset. Strings so
   *  a rung survives the trip to base units exactly - see toWei. */
  sizes: string[];
  /** Which rung is the headline when the caller does not pass `size`. */
  defaultSize: string;
}

const BACKING_VENUES: Record<string, BackingVenue> = {
  // Every address verified live at chain id 56 on 2026-08-01 over the keyless public RPC:
  //   PancakeSwap v2 router 0x10ED…24E4 - code present, router.factory() = the Pancake v2
  //     factory chains.ts carries, router.WETH() = WBNB (BSC_MAINNET.md §2).
  //   PancakeSwap v3 QuoterV2 0xB048…5997 - quoteExactInputSingle(1 WBNB -> USDT, 500)
  //     returned 578.0950, and the Pancake v3 factory answers getPool for 100/500/2500/10000.
  //   Uniswap v3 QuoterV2 0x78D7…B077 - the same probe returned 578.1692 against the
  //     canonical BSC v3 factory chains.ts already carries. Two independent venues agreeing
  //     to 0.013% is also the sanity check that neither quoter is a fork with a hidden fee.
  // Both v3 venues are queried because they disagree by asset: XAUt0's depth is entirely on
  // Pancake v3 0.05% (the v2 pair is 40% mispriced - $58 of WBNB buys 0.0102 oz there versus
  // 0.0143 oz through v3), while several stables quote best on Uniswap's 0.01% pool.
  "bsc-mainnet": {
    label: "PancakeSwap + Uniswap v3 (BNB Chain)",
    v2Router: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
    // PancakeSwap's v2 factory, which is what `router.factory()` answers and therefore what a
    // `UniV2RewardSwapper` built on that router asks for its pairs.
    payV2: {
      label: "PancakeSwap v2",
      how: "VaultFactory.createV2Swapper(PancakeSwap v2 router, WBNB), then setSwapper",
      factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73",
      hopIsVenueHop: true,
    },
    payV3: { label: "V3DividendRouter", how: "deploy V3DividendRouter (both v3 venues, hop USDT), then setSwapper" },
    v3: [
      // Ladders MEASURED per factory - see V3Venue.fees. They are not the same list.
      {
        label: "PancakeSwap v3",
        quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
        factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
        fees: [100, 500, 2500, 10000],
      },
      {
        label: "Uniswap v3",
        quoter: "0x78D78E420Da98ad378D7799bE8f4AF69033EB077",
        factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7",
        fees: [100, 500, 3000, 10000],
      },
    ],
    // WBNB -> USDT on the 0.01% tier is the deepest leg on the chain (0.01% impact out to
    // 25 BNB), so it adds essentially nothing to the hop's measured cost.
    hop: { address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT", feeIn: 100 },
    // ~$29 / $145 / $580 / $1,450 / $5,800 at 2026-08-01 prices. The top rungs exist to
    // expose the cliff, not because anyone converts 10 BNB at once: every asset above was
    // still reading under 1% at the rung immediately before it fell off a wall.
    sizes: ["0.05", "0.25", "1", "2.5", "10"],
    // ── THE HEADLINE SIZE, AND WHY IT IS THIS ONE ────────────────────────────────────────
    // It is not a guess about buyer behaviour. It is the size of ONE conversion at this pad's
    // own configuration ceiling, read off the contracts:
    //   • the dividend is converted PER BUY, inside the hot path - `V2DividendRouter.buy`
    //     skims the quote and calls `RewardsVault.fundHolders`, which calls `_swapToReward`
    //     immediately. Nothing batches, so a conversion is never bigger than one buy's skim;
    //   • `V2Launcher.MAX_QUOTE_SKIM_BPS` caps that skim at 500 bps.
    // So a 1 BNB buy at the maximum skim converts 0.05 BNB, and no configuration this pad
    // will launch converts more than 5% of whatever a single buyer sends. 0.05 is therefore
    // the largest conversion a normal-sized buy can produce, which is the number a creator
    // needs: bigger buyers scale it linearly, and the rungs above show exactly how that goes.
    //
    // The previous default was 0.25 BNB - five times the conversion a 1 BNB buy makes, and a
    // size no launch below the cap ever converts. Overstating the size overstates the cost and
    // condemns pools that would have been fine; understating it is the direction that gets a
    // creator hurt, so the cap, not the median, is what this is anchored to.
    defaultSize: "0.05",
  },
  // Monad. Uniswap v2 (the chain's deeper v2 venue, 21k pairs) - the SAME brand as the pad's
  // Uniswap v3, so a dividend converts through Uniswap end to end. No v3 pricing leg yet (no
  // V3DividendRouter deployed on Monad), so `v3` is empty and payV3 is absent; the v2 adapter is
  // what clears the "no adapter" refusal. Router 0x4B2a…6804.factory() == 0x182a…0f59, verified.
  "monad-mainnet": {
    label: "Uniswap v2 (Monad)",
    v2Router: "0x4B2ab38DBF28D31D467aA8993f6c2585981D6804",
    payV2: {
      label: "Uniswap v2",
      how: "VaultFactory.createV2Swapper(Uniswap v2 router, WMON), then setSwapper",
      factory: "0x182a927119D56008d921126764bF884221b10f59",
      hopIsVenueHop: true,
    },
    v3: [],
    // USDC is the deepest mid on Monad; the two-hop routes price against it, not against WMON.
    hop: { address: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", symbol: "USDC", feeIn: 100 },
    sizes: ["0.05", "0.25", "1"],
    defaultSize: "0.05",
  },
  // BNB testnet. v2 only, and that is not an omission: Uniswap/Pancake v3 is not deployed on
  // chain 97 at all (chains.ts carries an empty v3 factory for it). Router verified live on
  // 2026-08-01: factory() = 0x6725…7a17 and WETH() = the testnet WBNB, both matching
  // chains.ts. No hop asset, because there is no testnet stable with a real pair - offering
  // one would measure a faucet token's fake pool and report it as depth.
  "bnb-testnet": {
    label: "PancakeSwap v2 (testnet)",
    v2Router: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1",
    payV2: {
      label: "PancakeSwap v2",
      how: "VaultFactory.createV2Swapper(PancakeSwap v2 testnet router, WBNB), then setSwapper",
      factory: "0x6725F303b657a9451d8BA641348b6761A6CC7a17",
      hopIsVenueHop: true,
    },
    // No `payV3`: there is no v3 deployment on chain 97 for the router to be pointed at, so
    // offering the adapter here would name venues that do not exist.
    v3: [],
    sizes: ["0.05", "0.25", "1"],
    defaultSize: "0.05", // same derivation as mainnet: one buy at MAX_QUOTE_SKIM_BPS
  },
};

// ─────────────────────────────────────────────────────────────────────────────────────────
//  ABIs
// ─────────────────────────────────────────────────────────────────────────────────────────
const V2_ROUTER_ABI = [
  { type: "function", name: "getAmountsOut", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address[]" }], outputs: [{ type: "uint256[]" }] },
] as const;

// `getPair` is ASKED rather than derived, for the same reason `UniV2RewardSwapper._route`
// asks it: the periphery's CREATE2 `pairFor` needs an init-code hash that is different on
// every fork, and a wrong hash answers with a plausible address that holds no code. The
// adapter's route is a function of these two answers and nothing else, so this module reads
// exactly what the adapter reads.
const V2_FACTORY_ABI = [
  { type: "function", name: "getPair", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "address" }] },
] as const;

// The pair's own reserves, which for a v2 pool ARE the depth: `UniV2RewardSwapper._step`
// prices every conversion off exactly this call. Reported to the picker as a real number of
// base units, because on this venue - unlike a v3 range - a reserve is not a proxy for depth,
// it is the depth. `token0` is NOT read: the factory sorts, so token0 is the lower address.
// `getPool` on a v3 factory, asked for the same reason `getPair` is asked of a v2 one: the
// CREATE2 address depends on an init-code hash that differs between v3 deployments (and
// PancakeSwap deploys pools from a separate deployer contract entirely), so a derived address
// is a plausible-looking address holding no code. The factory's mapping IS the definition of
// which pools exist.
const V3_FACTORY_ABI = [
  {
    type: "function",
    name: "getPool",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }],
    outputs: [{ type: "address" }],
  },
] as const;

const V2_PAIR_ABI = [
  {
    type: "function",
    name: "getReserves",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }],
  },
] as const;

const ERC20_META_ABI = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

// QuoterV2 declares `quoteExactInput` NONPAYABLE on-chain (it drives a real swap and unwinds
// it through a revert), and it is declared `view` here because this module only ever reaches
// it through eth_call - directly or inside Multicall3.aggregate3 - where nothing can persist.
// viem's multicall types reject non-view entries, and mislabelling it here is cheaper than
// hand-rolling the encode/decode for every route.
const V3_QUOTER_ABI = [
  {
    type: "function",
    name: "quoteExactInput",
    stateMutability: "view",
    inputs: [{ type: "bytes" }, { type: "uint256" }],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96AfterList", type: "uint160[]" },
      { name: "initializedTicksCrossedList", type: "uint32[]" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

// aggregate3 is called DIRECTLY rather than through viem's `multicall`, and that is a
// correctness decision, not a style one. viem's multicall with `allowFailure: true` catches a
// NETWORK error and reports it as `{ status: 'failure' }` on every leg of the chunk
// (node_modules/viem/_esm/actions/public/multicall.js: `if (result.status === 'rejected')`),
// which is byte-identical to "the quoter reverted". Consuming that turns one RPC hiccup into
// "this asset has no market" for a whole batch - measured on BNB Chain, it silently reported
// BTCB, ETH, CAKE and DAI as unroutable. Calling aggregate3 ourselves keeps the two apart: a
// transport error THROWS, and `success: false` can only mean the leg itself reverted.
// `view` for the same reason as the quoter above - Multicall3 declares it payable, and this
// module only ever reaches it through eth_call.
const MULTICALL3_ABI = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "view",
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      {
        name: "returnData",
        type: "tuple[]",
        components: [
          { name: "success", type: "bool" },
          { name: "returnData", type: "bytes" },
        ],
      },
    ],
  },
] as const;

// ─────────────────────────────────────────────────────────────────────────────────────────
//  ROUTES
// ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * `shape` is what makes a route comparable to the ADAPTER'S choice rather than merely to the
 * other routes. `UniV2RewardSwapper` does not shop: it takes the direct pair when one exists
 * and the hop only when one does not, so "the best route" and "the route the vault will take"
 * are different questions and only the second one is a fact about a creator's dividend.
 * `V3DividendRouter` DOES shop, across every venue and tier it knows, so for that adapter the
 * two questions coincide - which is why the two adapters need different filters below.
 *
 * ── WHY `v3hop` IS ITS OWN KIND AND NOT A LONGER PACKED PATH ────────────────────────────
 * A packed `quoteExactInput([base, hop, token], [feeIn, feeOut])` goes through ONE quoter,
 * and a quoter only knows its own factory. So a packed path can price a two-leg route only
 * when BOTH legs live on the same venue - and the route that actually carries the money on
 * this chain does not: the deepest base -> USDT pool is Uniswap's 0.01% while TSLAB, GOOGLB,
 * MSFTB, METAB and QQQB are reachable on the far side only through PancakeSwap. That is
 * exactly the route `V3DividendRouter._scan` builds, by pricing leg one on every venue,
 * taking the winner's OUTPUT as the input to leg two, and pricing leg two on every venue.
 *
 * So a `v3hop` route is priced with `amountIn` = the measured mid, while the size it is
 * SCORED at stays the base amount that produced that mid (`Probe.baseIn`). Modelling it as a
 * packed same-venue path instead would not be an approximation, it would price a different
 * route: it forces both legs onto one venue and drops the only route six of the ten curated
 * equities have.
 */
type Route =
  | { kind: "v2"; shape: "direct" | "hop"; label: string; router: Address; path: Address[] }
  | { kind: "v3"; shape: "v3"; label: string; quoter: Address; path: Hex }
  /** Leg TWO of a hop, priced on the mid that leg one produced. `label` is completed at
   *  render time with the leg-one winner, because leg one is shared by every asset. */
  | { kind: "v3hop"; shape: "v3hop"; label: string; quoter: Address; path: Hex };

/** Uniswap-v3 packed path: token(20) | fee(3) | token(20) | ... Single-hop is just the
 *  three-element form, so one encoder covers both and there is one decode shape to get
 *  right instead of two. */
function packV3Path(tokens: Address[], fees: number[]): Hex {
  let out = "0x";
  tokens.forEach((t, i) => {
    out += t.slice(2).toLowerCase();
    if (i < fees.length) out += fees[i].toString(16).padStart(6, "0");
  });
  return out as Hex;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Whether a (venue, tier) pool EXISTS for a pair. `true` = the factory named one, `false` =
 * it answered the zero address, and MISSING = we could not ask. Missing must behave like
 * `true`: see `V3Venue.factory`.
 */
type PoolSet = (v: V3Venue, fee: number, a: Address, b: Address) => boolean;

/** Every way this chain can buy `token` with `base`, direct and via the hop asset. */
function routesFor(venue: BackingVenue, base: Address, token: Address, has: PoolSet): Route[] {
  const routes: Route[] = [];
  const hop = venue.hop && !eq(venue.hop.address, token) && !eq(venue.hop.address, base) ? venue.hop : undefined;

  if (venue.v2Router) {
    routes.push({ kind: "v2", shape: "direct", label: "v2", router: venue.v2Router, path: [base, token] });
    if (hop) routes.push({ kind: "v2", shape: "hop", label: `v2 via ${hop.symbol}`, router: venue.v2Router, path: [base, hop.address, token] });
  }
  for (const v of venue.v3) {
    for (const fee of v.fees) {
      if (!has(v, fee, base, token)) continue;
      routes.push({ kind: "v3", shape: "v3", label: `${v.label} ${fee / 10000}%`, quoter: v.quoter, path: packV3Path([base, token], [fee]) });
    }
    // Leg TWO only. Which tier holds a given equity is not predictable - NVDAon lives on
    // PancakeSwap's 0.01%, MSFTB on its 1%, TSLAB / GOOGLB / METAB / SPYon on its 0.25%,
    // NVDAB and AAPLB on Uniswap's 0.05% - so every tier of every venue is swept. Leg ONE is
    // shopped once for the whole request (`legOneFor`), because it is the same trade for
    // every asset and its winner may be on the OTHER venue.
    if (hop) {
      for (const fee of v.fees) {
        if (!has(v, fee, hop.address, token)) continue;
        routes.push({
          kind: "v3hop",
          shape: "v3hop",
          label: `${v.label} ${fee / 10000}%`,
          quoter: v.quoter,
          path: packV3Path([hop.address, token], [fee]),
        });
      }
    }
  }
  return routes;
}

/** Every way this chain can trade `base` for the hop asset - leg one, shared by every asset
 *  and shopped across BOTH venues, exactly as `V3DividendRouter._bestPool` does it. The v2
 *  router is included because the v2 ADAPTER's hop route needs the same first leg, and it is
 *  priced there as one packed path; this set is the v3 adapter's. */
function legOneRoutes(venue: BackingVenue, base: Address, hop: Address, has: PoolSet): Route[] {
  const routes: Route[] = [];
  for (const v of venue.v3) {
    for (const fee of v.fees) {
      if (!has(v, fee, base, hop)) continue;
      routes.push({ kind: "v3", shape: "v3", label: `${v.label} ${fee / 10000}%`, quoter: v.quoter, path: packV3Path([base, hop], [fee]) });
    }
  }
  return routes;
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  QUOTING
// ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * One (route, size) probe. `out === null` means WE could not read it - never "empty pool".
 *
 * `amountIn` is what the QUOTER is called with; `baseIn` is the base-asset amount the answer
 * is SCORED against. They are the same for every route except `v3hop`, where the quoter is
 * called with the mid that leg one produced and the score still belongs to the base amount
 * that produced it. Keeping them as two fields is what lets a cross-venue two-leg route sit
 * in the same size bucket, and the same cost formula, as a direct one.
 */
interface Probe {
  route: Route;
  amountIn: bigint;
  baseIn: bigint;
  out: bigint | null;
}

// Multicall3.aggregate3 performs plain CALLs, so a reverting quoter leg is just
// `success: false` rather than a failed batch - which is what makes one round trip able to
// carry a whole asset's route fan-out. 48 legs was measured against this chain's public node
// with every leg a two-hop tick-crossing v3 quote (the heaviest shape we ever send).
const BATCH = 48;
const RETRY_PAUSE_MS = 250;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fill in `out` for every probe.
 *
 * A batch can fail for two unrelated reasons and they need opposite remedies: a public node
 * rate-limiting us (wait and re-ask the same batch) and a batch too heavy for the node's
 * eth_call gas ceiling (halve it). Doing one and not the other leaves probes `null`, and a
 * `null` here is expensive - the caller has to treat the whole measurement as unknown rather
 * than quietly rank an asset over an incomplete set of routes.
 */
async function runProbes(client: ReturnType<typeof clientsFor>["publicClient"], all: Probe[]): Promise<void> {
  // A probe with nothing to send is one whose leg one produced nothing (`out` already 0n =
  // no route) or was never read (`out` still null = unknown). Both verdicts were settled by
  // the caller and both are destroyed by asking a quoter for a zero-input quote, which
  // answers 0 and would file "we could not read leg one" under "this asset has no market".
  const probes = all.filter((p) => p.amountIn > 0n);
  const queue: { chunk: Probe[]; attempt: number }[] = [];
  for (let i = 0; i < probes.length; i += BATCH) queue.push({ chunk: probes.slice(i, i + BATCH), attempt: 0 });
  // Bounded so a node that fails everything cannot turn one request into an unbounded retry
  // storm; the exhausted remainder simply stays `null` (unknown), which is the safe state.
  let budget = queue.length * 4 + 8;

  while (queue.length && budget-- > 0) {
    const { chunk, attempt } = queue.shift()!;
    const calls = chunk.map((p) => ({
      target: p.route.kind === "v2" ? p.route.router : p.route.quoter,
      allowFailure: true,
      callData:
        p.route.kind === "v2"
          ? encodeFunctionData({ abi: V2_ROUTER_ABI, functionName: "getAmountsOut", args: [p.amountIn, p.route.path] })
          : encodeFunctionData({ abi: V3_QUOTER_ABI, functionName: "quoteExactInput", args: [p.route.path, p.amountIn] }),
    }));

    let results: readonly { success: boolean; returnData: Hex }[];
    try {
      results = (await client.readContract({
        address: MULTICALL3,
        abi: MULTICALL3_ABI,
        functionName: "aggregate3",
        args: [calls],
      })) as readonly { success: boolean; returnData: Hex }[];
    } catch {
      if (attempt === 0) {
        await sleep(RETRY_PAUSE_MS); // rate limit: the same batch usually lands on the retry
        queue.unshift({ chunk, attempt: 1 });
      } else if (chunk.length > 1) {
        const half = Math.ceil(chunk.length / 2); // too heavy: halve until it fits
        queue.unshift({ chunk: chunk.slice(0, half), attempt: 0 }, { chunk: chunk.slice(half), attempt: 0 });
      }
      // A single leg that still fails is left `null` on purpose. Writing 0n would turn "the
      // node did not answer" into "this asset has no market", which reads as a fact about
      // the asset and is the one wrong answer that cannot be walked back.
      continue;
    }

    chunk.forEach((p, k) => {
      const r = results[k];
      // `success: false` here can only be the leg reverting: an absent fee tier, or a pool
      // too shallow to fill this size. Both are genuine "no route at this size".
      if (!r || !r.success || r.returnData === "0x") {
        p.out = 0n;
        return;
      }
      try {
        if (p.route.kind === "v2") {
          const amounts = decodeFunctionResult({ abi: V2_ROUTER_ABI, functionName: "getAmountsOut", data: r.returnData }) as readonly bigint[];
          p.out = amounts.length ? amounts[amounts.length - 1] : 0n;
        } else {
          const tuple = decodeFunctionResult({ abi: V3_QUOTER_ABI, functionName: "quoteExactInput", data: r.returnData }) as readonly [bigint, ...unknown[]];
          p.out = tuple[0];
        }
      } catch {
        p.out = 0n; // answered with something that is not a quote - same as answering no
      }
    });
  }
}

/**
 * The same aggregate3 discipline as `runProbes`, for the plain reads that decide the
 * ADAPTER'S route: `getPair`, `getReserves`, `symbol`/`decimals`.
 *
 * `undefined` = the node did not answer, `null` = the leg reverted. Two different facts and
 * they must stay two different facts here for the same reason they do in `runProbes`: a
 * `getPair` we could not read is not "no pair", and turning it into one would report an
 * outage as "this asset can never be paid".
 */
async function readMany(
  client: ReturnType<typeof clientsFor>["publicClient"],
  calls: { target: Address; callData: Hex }[],
): Promise<(Hex | null | undefined)[]> {
  const out: (Hex | null | undefined)[] = new Array(calls.length).fill(undefined);
  const queue: { from: number; to: number; attempt: number }[] = [];
  for (let i = 0; i < calls.length; i += BATCH) queue.push({ from: i, to: Math.min(i + BATCH, calls.length), attempt: 0 });
  let budget = queue.length * 4 + 8;

  while (queue.length && budget-- > 0) {
    const { from, to, attempt } = queue.shift()!;
    const slice = calls.slice(from, to).map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }));
    let results: readonly { success: boolean; returnData: Hex }[];
    try {
      results = (await client.readContract({
        address: MULTICALL3,
        abi: MULTICALL3_ABI,
        functionName: "aggregate3",
        args: [slice],
      })) as readonly { success: boolean; returnData: Hex }[];
    } catch {
      if (attempt === 0) {
        await sleep(RETRY_PAUSE_MS);
        queue.unshift({ from, to, attempt: 1 });
      } else if (to - from > 1) {
        const mid = from + Math.ceil((to - from) / 2);
        queue.unshift({ from, to: mid, attempt: 0 }, { from: mid, to, attempt: 0 });
      }
      continue; // stays `undefined` = unread, which is the safe state
    }
    for (let k = from; k < to; k++) {
      const r = results[k - from];
      out[k] = !r || !r.success || r.returnData === "0x" ? null : r.returnData;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  RESULT SHAPE
// ─────────────────────────────────────────────────────────────────────────────────────────
/** `unpayable` is NOT a thin pool. It is "no route the vault's own adapter can take", which
 *  no amount of liquidity elsewhere can fix. Kept distinct from `unavailable` because the two
 *  need opposite advice: one says wait for the pool to fill, the other says never. */
export type BackingBand = "free" | "cheap" | "moderate" | "expensive" | "unavailable" | "unpayable" | "unknown";

/** Band cuts, in bps of the holders' dividend. These are display groupings, not policy: the
 *  number itself is always shown, so a creator is never asked to trust the bucket. */
const BAND_FREE = 25;
const BAND_CHEAP = 100;
const BAND_MODERATE = 300;

/**
 * THE FLOOR. An asset whose executable conversion loses this much of the dividend is not
 * selectable, and the picker says why rather than showing a red number a creator can talk
 * themselves past.
 *
 * 500 bps, and it is derived rather than picked to taste:
 *
 *  • 500 is `V2Launcher.MAX_QUOTE_SKIM_BPS` - the largest slice of a buy this pad will ever
 *    route to holders. A conversion that loses 5% is losing, on every single buy, the entire
 *    dividend of a launch configured at the cap. Past that line the pool is not charging the
 *    dividend a fee, it is eating a whole other launch's worth of it.
 *  • It is also where the measurements stop being ambiguous. Priced across every adapter this
 *    pad ships at the conversion size, BNB Chain on 2026-08-03 (block 113,787,782) still
 *    splits cleanly either side of it - the multi-venue rework moved rows across the line but
 *    did not put any ON it. Under 100 bps: the stables, the bluechips, XAUt0, and now AAPLB,
 *    NVDAB, QQQB, METAB, MSFTB, TSLAB, NVDAon, SPYon and GOOGLon, all through the v3 adapter
 *    via USDT. Between 100 and 500: GOOGLB at 176. Above 500: MSTRx at 1,780, TSLAx at 5,591,
 *    SPYx which nothing quotes at all, and TSLAon at 1,259 - the one row whose best route IS
 *    the PancakeSwap v2 pair, which is why it stays refused whichever adapter is wired.
 *  • And it is a floor a pool can climb back over without a redeploy: the next measurement
 *    says so, because it is a measurement and not a list.
 *
 * The previous floor was 2000 bps. Nothing on BNB Chain that a creator would actually pick
 * was anywhere near it: at 20% the gate only ever caught TSLAx and MSTRx, whose pools are
 * worth a few dollars, and waved through every equity in between.
 */
const BAND_UNAVAILABLE = 500;

/** What a "deep enough to ignore" row has to clear, used to describe capacity in the picker:
 *  the largest rung the executable route still fills under 1% is the honest depth number,
 *  because it is stated in the units a creator converts in. */
export const CAPACITY_CAP_BPS = BAND_CHEAP;

function bandOf(costBps: number | null): BackingBand {
  if (costBps === null) return "unknown";
  if (costBps >= BAND_UNAVAILABLE) return "unavailable";
  if (costBps < BAND_FREE) return "free";
  if (costBps < BAND_CHEAP) return "cheap";
  if (costBps < BAND_MODERATE) return "moderate";
  return "expensive";
}

export interface BackingPoint {
  /** Trade size in whole units of the chain's base asset, e.g. "1" BNB. */
  sizeBase: string;
  sizeWei: string;
  /** Price impact in bps at this size, or null when it could not be read. */
  costBps: number | null;
}

export interface BackingAsset {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  category: PayoutCategory;
  /** True when the issuer of this exact address was verified, not just its ABI. */
  curated: boolean;
  /** Issuer allowlist on transfer - the picker renders a warning on it, so it has to be on
   *  the wire. Absent, the client's `permissioned === true` read is false for every asset
   *  whatever the truth is, and the warning becomes unreachable rather than merely unused. */
  permissioned: boolean;
  available: boolean;
  /** Set whenever `available` is false. Always says WHICH failure it was. */
  reason?: string;
  /**
   * What one conversion at the headline size costs the holders, in bps, ON THE ROUTE THE
   * VAULT'S ADAPTER WILL TAKE. null = unknown, which is never the same as 0.
   *
   * It is the WORSE of two real losses, because both come out of the same dividend and a
   * creator should be shown the bigger one:
   *   • price impact of the executable route against its own small-probe spot;
   *   • how far short the executable route falls of the best fill available anywhere at the
   *     same size. Impact alone cannot see a stale pool - XAUt0's PancakeSwap v2 pair is ~40%
   *     off the v3 price, and a conversion through it reads as ~0% impact while handing
   *     holders two thirds of an ounce of gold for the price of one.
   */
  costBps: number | null;
  band: BackingBand;
  /** Ladder on the EXECUTABLE route, cheapest size first, so the UI can show where the cliff
   *  is and derive how much this asset can absorb per conversion. */
  curve: BackingPoint[];
  /** Venue + path the headline number was measured on, naming BOTH legs when there are two
   *  and naming both venues when the legs are on different ones ("Uniswap v3 0.01% -> USDT ->
   *  PancakeSwap v3 0.25%"). The conversion has to route the same way for the number to hold,
   *  so it is reported rather than hidden. */
  route?: string;
  /** WHICH ADAPTER that route belongs to, because the two reach different sets and a creator
   *  has to wire the right one. "v2" = `UniV2RewardSwapper`, "v3" = `V3DividendRouter`,
   *  "none" = the pairing asset, which needs no adapter at all. */
  adapter?: "v2" | "v3" | "none";
  /** What the creator has to do to make that adapter this vault's swapper. The pad wires
   *  none, so this is never "nothing" for a converted asset, and saying so is the difference
   *  between a payout asset that works and one that quietly pays in the quote for ever. */
  adapterHow?: string;
  /**
   * Base-asset side of the pool the adapter would drive, in whole units - the LP depth, read
   * off the same `getReserves` the adapter prices with. Only set for a single direct pair,
   * where it is exact and complete. `null` = we could not read it; ABSENT = the route is
   * two-legged, so no single number is the depth.
   */
  depthBase?: number | null;
  /** The best fill anywhere at the headline size, in bps against the same reference, and the
   *  route that produced it. Present only when it is NOT the executable route - i.e. only when
   *  there is depth the vault cannot reach, which is a fact a creator is owed. */
  observedCostBps?: number | null;
  observedRoute?: string;
  /** Base-asset cost of one whole unit at the headline size. A creator who knows what a
   *  share is worth can spot a stale pool with it - low impact around a wrong mid is still
   *  a bad trade, and impact alone cannot see that. */
  unitPriceBase?: number;
  note?: string;
}

export interface BackingResult {
  chain: string;
  chainLabel: string;
  /** The asset the skim arrives in - what every cost below is denominated against. */
  baseSymbol: string;
  baseDecimals: number;
  /** Headline size the list is sorted by. */
  sizeBase: string;
  sizeWei: string;
  sizes: string[];
  venue?: string;
  /** The venues the pad's adapters can execute on, named so the picker can say whose depth
   *  the numbers describe. Absent = this chain has none, so nothing is selectable. */
  payableVenue?: string;
  /** The cost floor, in bps, so the client renders the number the server actually gated on
   *  rather than a second copy of it that can drift. */
  floorBps: number;
  /** ms epoch of the measurement itself, NOT of this response. The UI says "measured live"
   *  only because it can show this. */
  measuredAt: number;
  /** Set when the chain has no verified venue, in which case every cost is null. */
  unpriceableReason?: string;
  assets: BackingAsset[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  MEASUREMENT
// ─────────────────────────────────────────────────────────────────────────────────────────
// The spot rate is read from a probe small enough to carry no impact of its own. It is a
// RATIO of two quoter answers, so the quoter's own truncation shows up in it: XAUt0 is
// 6-decimal, and at a 0.001 BNB probe it returns 142 raw units, where one unit of rounding
// is 0.7% - enough to print a NEGATIVE cost for an asset that is genuinely free to buy
// (measured: -0.51% at 142 units, -0.02% at 1,427, -0.006% at 7,136).
//
// Truncation always biases the reference rate DOWN, which biases the reported cost DOWN too,
// so this is the dangerous direction and cannot be waved through. The probe is therefore
// escalated until the reference carries enough raw units to be trusted. Escalation only ever
// fires for coarse-decimal assets: an 18-decimal token returns >1e12 units from a $0.03
// probe no matter what it is worth.
const REF_DIVISORS = [1000n, 40n, 2n];
/** Below this the reference is rounding noise: 2,000 units caps the induced error near 5 bps,
 *  a fifth of the "free" band, so a free asset can never be pushed out of it by rounding. */
const MIN_REF_UNITS = 2000n;

/** cost = 1 - (out/size) / (refOut/refSize), in bps, floored at 0.
 *  Cross-route rounding can make a large probe look microscopically better than the spot
 *  reference; a negative price impact is not a thing, and printing one would undermine every
 *  honest number next to it. */
function costBps(out: bigint, size: bigint, refOut: bigint, refSize: bigint): number | null {
  if (out <= 0n || refOut <= 0n || size <= 0n || refSize <= 0n) return null;
  const ideal = (refOut * size) / refSize;
  if (ideal <= 0n) return null;
  const bps = Number(((ideal - out) * 10000n) / ideal);
  return Math.max(0, bps);
}

/**
 * Best (largest) output across routes, plus whether the comparison was over a COMPLETE set.
 *
 * `complete` is load-bearing, not diagnostic. Ranking over a partial set is not a smaller
 * error, it is a different number: FDUSD's direct WBNB pool costs 59% at 1 BNB and its USDT
 * hop costs 0.08%, so losing the hop leg to one unanswered call does not blur the answer, it
 * replaces it. Both sides of the cost ratio understate the truth when a route is missing
 * (a smaller reference rate makes the impact look SMALLER), so an incomplete read is
 * reported as unknown rather than as the best of what happened to come back.
 */
function bestOf(probes: Probe[], keep?: (r: Route) => boolean): { out: bigint; route: Route; complete: boolean } | null {
  let best: { out: bigint; route: Route } | null = null;
  let complete = true;
  for (const p of probes) {
    if (keep && !keep(p.route)) continue;
    if (p.out === null) {
      complete = false;
      continue;
    }
    if (p.out <= 0n) continue;
    if (!best || p.out > best.out) best = { out: p.out, route: p.route };
  }
  return best ? { ...best, complete } : null;
}

/**
 * WHICH ROUTE THE VAULT'S OWN ADAPTER WOULD TAKE, resolved by making the two calls the
 * adapter makes. Not "the cheapest route" - `UniV2RewardSwapper._route` does not compare
 * anything. It takes the direct pair the moment `getPair` returns one, and only falls back to
 * the hop when that answer is the zero address. So an asset with a 0.013 WBNB direct pair and
 * a deep hop route converts through the 0.013 WBNB pair, every time, for ever. FDUSD is
 * exactly that shape on BNB Chain today.
 */
type PayRoute =
  | { kind: "direct"; pair: Address }
  | { kind: "hop" }
  | { kind: "none" }
  /** The factory did not answer. NOT "no pair": see the module header. */
  | { kind: "unread" };

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

/** The probes belonging to the V2 adapter's branch. At most one route matches; `none`/`unread`
 *  match nothing, which is what makes an unknown branch score as unknown rather than as the
 *  best of the routes that happen to exist. */
function payFilter(pr: PayRoute): (r: Route) => boolean {
  if (pr.kind === "direct") return (r) => r.shape === "direct";
  if (pr.kind === "hop") return (r) => r.shape === "hop";
  return () => false;
}

/**
 * The probes belonging to the V3 adapter's branch: every v3 route, direct or hopped, on every
 * venue and tier.
 *
 * It is a BEST-OF and not a branch, and that is not a simplification - it is what
 * `V3DividendRouter._scan` does. It prices the caller's own size on every enabled tier of
 * every venue that has a pool, takes the largest, then prices the hop the same way and takes
 * the hop only if it beats the direct. So for this adapter "the cheapest route" and "the route
 * the vault will take" are the same question, where for the v2 adapter they are not.
 */
const v3Filter = (r: Route) => r.kind === "v3" || r.kind === "v3hop";

/** decode an address out of a 32-byte word, or null when the leg reverted / went unread. */
function decodeAddr(data: Hex | null | undefined): Address | null | undefined {
  if (data === undefined) return undefined;
  if (data === null) return null;
  try {
    return decodeFunctionResult({ abi: V2_FACTORY_ABI, functionName: "getPair", data }) as Address;
  } catch {
    return null;
  }
}

// Temporary instrumentation hook: BACKING_TRACE=1 prints per-round wall time and probe counts
// to the server log. Off by default and free when off.
const TRACE = process.env.BACKING_TRACE === "1";
const trace = (t0: number, what: string, n?: number) => {
  if (TRACE) console.error(`[backing] ${what}${n === undefined ? "" : ` n=${n}`} ${Date.now() - t0}ms`);
};

async function compute(key: string): Promise<BackingResult> {
  const t0 = Date.now();
  const [chainKey, sizeWeiStr, extra] = key.split("|");
  const chain = requireChain(chainKey);
  const c = clientsFor(chain.key);
  const base = c.addr.weth as Address;
  const baseDecimals = c.baseDecimals;
  const venue = BACKING_VENUES[chain.key];
  const curatedAssets = payoutAssetsFor(chain);

  // ── THE CUSTOM ADDRESS GOES THROUGH THIS SAME PATH, and that is the point of `extra`. ──
  // A creator typing an address into the escape hatch is making the identical, permanent
  // choice as one clicking a row, so it has to clear the identical gate. It used to clear a
  // different and much weaker one - `checkDividendToken` asked whether a v2 pair EXISTED and
  // said so in as many words ("Nothing measured its depth"), which let a creator paste the
  // address of a pool holding a few dollars and launch on it.
  //
  // Uncurated on purpose: the issuer behind this address has NOT been verified the way the
  // list has, only its market. Both facts travel to the picker.
  const assets: PayoutAsset[] = [...curatedAssets];
  let extraMeta: { symbol: string; decimals: number } | null = null;
  let extraBad = "";
  if (extra && /^0x[0-9a-fA-F]{40}$/.test(extra) && !curatedAssets.some((a) => eq(a.address, extra))) {
    const meta = await readMany(c.publicClient, [
      { target: extra as Address, callData: encodeFunctionData({ abi: ERC20_META_ABI, functionName: "symbol" }) },
      { target: extra as Address, callData: encodeFunctionData({ abi: ERC20_META_ABI, functionName: "decimals" }) },
    ]);
    // decimals() is the one that has to answer - it is arithmetic, not a label - and the same
    // three-way split applies: unread is not "no contract" and is not "not an ERC-20".
    if (meta[1] === undefined) extraBad = "Could not be read right now - the node did not answer.";
    else if (meta[1] === null) extraBad = "That contract does not answer decimals(), so it is not a usable ERC-20.";
    else {
      let dec = -1;
      try {
        dec = Number(decodeFunctionResult({ abi: ERC20_META_ABI, functionName: "decimals", data: meta[1] }));
      } catch {
        dec = -1;
      }
      // Mirrors V2Launcher's own QuoteDecimals guard: past 27 the dividend-per-share maths
      // overflows long before anyone claims.
      if (!Number.isInteger(dec) || dec < 0 || dec > 27) extraBad = "That token reports an unusable number of decimals.";
      else {
        let sym = "";
        try {
          sym = meta[0] ? String(decodeFunctionResult({ abi: ERC20_META_ABI, functionName: "symbol", data: meta[0] })).trim().slice(0, 12) : "";
        } catch {
          sym = "";
        }
        extraMeta = { symbol: sym || `${extra.slice(0, 6)}…`, decimals: dec };
        assets.push({
          address: extra,
          symbol: extraMeta.symbol,
          // No name is invented for an address nobody has checked. See payoutAssets.ts.
          name: extraMeta.symbol,
          decimals: dec,
          category: "unverified",
        });
      }
    }
  }
  /** Appended to the custom row only, so a refusal above still reaches the caller as a row. */
  const extraRow = (): BackingAsset[] =>
    extra && /^0x[0-9a-fA-F]{40}$/.test(extra) && extraBad
      ? [
          {
            address: extra,
            symbol: `${extra.slice(0, 6)}…`,
            name: "",
            decimals: 0,
            category: "unverified",
            curated: false,
            permissioned: false,
            available: false,
            costBps: null,
            band: "unknown",
            curve: [],
            reason: extraBad,
          },
        ]
      : [];

  const headline = BigInt(sizeWeiStr);
  const shell = (a: PayoutAsset): BackingAsset => ({
    address: a.address,
    symbol: a.symbol,
    name: a.name,
    decimals: a.decimals,
    category: a.category,
    curated: isCurated(chain.key, a.address),
    permissioned: a.permissioned === true,
    available: false,
    costBps: null,
    band: "unknown",
    curve: [],
    note: a.note,
  });

  // A chain with no verified venue - or one whose wrapped base is not deployed, so there is
  // nothing for a route to start from - gets the list back with every cost null and an honest
  // reason. We cannot price it, so we will not imply that we can.
  if (!venue || !/^0x[0-9a-fA-F]{40}$/.test(base)) {
    const reason = !venue
      ? `${chain.label} has no verified pricing venue yet, so conversion cost cannot be measured.`
      : `${chain.label} has no wrapped ${c.nativeSymbol} configured, so there is nothing to price against.`;
    return {
      chain: chain.key,
      chainLabel: chain.label,
      baseSymbol: c.baseSymbol,
      baseDecimals,
      sizeBase: formatUnits(headline, baseDecimals),
      sizeWei: headline.toString(),
      sizes: [],
      floorBps: BAND_UNAVAILABLE,
      measuredAt: Date.now(),
      unpriceableReason: reason,
      assets: [...assets.map((a) => ({ ...shell(a), reason })), ...extraRow()],
    };
  }

  // A chain that can be PRICED but not PAID ON is a real shape and it is not the same failure.
  // Every quoter here could answer perfectly and the dividend would still never convert,
  // because `RewardsVault` has no adapter it could route through. Saying "priced" and leaving
  // the rest implied is how a creator ends up choosing between numbers that all mean nothing.
  const canV2 = Boolean(venue.payV2 && venue.v2Router);
  const canV3 = Boolean(venue.payV3 && venue.v3.length);
  if (!canV2 && !canV3) {
    const reason = `${chain.label} has no venue an adapter this pad ships can trade on, so a payout asset cannot be converted here.`;
    return {
      chain: chain.key,
      chainLabel: chain.label,
      baseSymbol: c.baseSymbol,
      baseDecimals,
      sizeBase: formatUnits(headline, baseDecimals),
      sizeWei: headline.toString(),
      sizes: [],
      venue: venue.label,
      floorBps: BAND_UNAVAILABLE,
      measuredAt: Date.now(),
      unpriceableReason: reason,
      assets: [...assets.map((a) => ({ ...shell(a), reason })), ...extraRow()],
    };
  }

  // Ladder = the chain's rungs plus the caller's size, deduped and ascending, so the caller's
  // number always sits in a curve that brackets it.
  const ladder = [...new Set([...venue.sizes.map((s) => toWei(s, baseDecimals)), headline].map(String))]
    .map(BigInt)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .filter((s) => s > 0n);
  const smallest = ladder[0];

  // Assets that need no conversion at all (the pairing asset is the vault's own quote) are
  // answered without touching the chain - and they are the only rows that are truly free.
  const priced = assets.filter((a) => !eq(a.address, base));
  const nativeRows = assets
    .filter((a) => eq(a.address, base))
    .map<BackingAsset>((a) => ({
      ...shell(a),
      available: true,
      costBps: 0,
      band: "free",
      route: "no conversion",
      adapter: "none",
      curve: ladder.map((s) => ({ sizeBase: formatUnits(s, baseDecimals), sizeWei: s.toString(), costBps: 0 })),
      note: [a.note, "Already the pairing asset - the skim is paid straight through."].filter(Boolean).join(" "),
    }));

  const hopAddr = venue.hop?.address;

  // ── Round -1: WHICH POOLS EXIST. One SLOAD per (venue, tier, pair), before any quoting. ──
  //
  // The same first step `V3DividendRouter._bestPool` takes, and the only reason the request
  // finishes in a usable time: a v3 quote is a simulated swap that walks the tick bitmap, and
  // asking one of an empty tier costs the same round trip as asking one of a real pool. On
  // this list that is sixteen candidates per asset of which most assets have one or two.
  //
  // FAIL-OPEN, deliberately and in the one direction that is safe: a pool the factory did not
  // answer for is KEPT and quoted. Dropping it would silently remove a route the dividend
  // might take, which raises the reported cost and can hide the winner - the exact failure
  // every other three-way read in this file exists to prevent.
  const poolKeys: { v: V3Venue; fee: number; a: Address; b: Address }[] = [];
  if (canV3) {
    const pairs: [Address, Address][] = [];
    for (const a of priced) pairs.push([base, a.address as Address]);
    if (hopAddr) {
      for (const a of priced) pairs.push([hopAddr, a.address as Address]);
      pairs.push([base, hopAddr]);
    }
    for (const v of venue.v3) for (const fee of v.fees) for (const [x, y] of pairs) poolKeys.push({ v, fee, a: x, b: y });
  }
  const poolRaw = await readMany(
    c.publicClient,
    poolKeys.map((k) => ({
      target: k.v.factory,
      callData: encodeFunctionData({ abi: V3_FACTORY_ABI, functionName: "getPool", args: [k.a, k.b, k.fee] }),
    })),
  );
  trace(t0, "round-1 getPool", poolKeys.length);
  /** key -> false ONLY when the factory positively answered the zero address. */
  const noPool = new Set<string>();
  const pk = (v: V3Venue, fee: number, a: string, b: string) =>
    `${v.quoter}|${fee}|${[a.toLowerCase(), b.toLowerCase()].sort().join("|")}`;
  poolKeys.forEach((k, i) => {
    const d = poolRaw[i];
    if (d === undefined) return; // unread: keep it, and quote it
    let addr: string | null = null;
    if (d !== null) {
      try {
        addr = decodeFunctionResult({ abi: V3_FACTORY_ABI, functionName: "getPool", data: d }) as string;
      } catch {
        addr = null;
      }
    }
    // A reverting `getPool` is not a fact about the pool either - it is a factory that did not
    // behave like a factory - so it is treated as unread and quoted rather than pruned.
    if (addr && addr !== ZERO_ADDR) return;
    if (addr === ZERO_ADDR) noPool.add(pk(k.v, k.fee, k.a, k.b));
  });
  const hasPool: PoolSet = (v, fee, a, b) => !noPool.has(pk(v, fee, a, b));

  const routeMap = new Map<string, Route[]>();
  for (const a of priced) routeMap.set(a.address, routesFor(venue, base, a.address as Address, hasPool));

  // ── Round 0: THE ADAPTER'S OWN ROUTE LOOKUP, asked exactly as the adapter asks it. ──
  // `getPair(base, token)` decides everything: non-zero and the conversion drives that pair,
  // zero and it needs BOTH hop legs or it reverts `NoRoute()`. Run alongside the leg-one scan
  // rather than before it - the two answers are independent and this keeps the round trip
  // count flat.
  const pairFactory = venue.payV2?.factory;
  const pairCalls: { target: Address; callData: Hex }[] = [];
  if (pairFactory) {
    const pairOf = (a: Address, b: Address) => ({
      target: pairFactory,
      callData: encodeFunctionData({ abi: V2_FACTORY_ABI, functionName: "getPair", args: [a, b] }),
    });
    for (const a of priced) pairCalls.push(pairOf(base, a.address as Address));
    if (hopAddr) {
      for (const a of priced) pairCalls.push(pairOf(hopAddr, a.address as Address));
      pairCalls.push(pairOf(base, hopAddr)); // the shared first leg of every hop route
    }
  }

  // ── Round 0b: LEG ONE OF THE V3 HOP, base -> hop, shopped across BOTH venues. ──
  //
  // Shared by every asset, because it is the same trade for every asset - and it has to be
  // resolved BEFORE the per-asset probes, because leg two is priced on the amount leg one
  // produces. That is the ordering `V3DividendRouter._scan` has, and it is the reason this
  // cannot be folded into a packed two-hop path: the winner may be on the OTHER venue from
  // leg two, and one quoter cannot price a route that leaves its own factory.
  //
  // Every size the request will ever score at is priced here, including the reference size
  // and the two escalation sizes, so no later round ever has to go back for a mid.
  const refSize0 = smallest / REF_DIVISORS[0] > 0n ? smallest / REF_DIVISORS[0] : 1n;
  const escalationSizes = REF_DIVISORS.slice(1).map((d) => (smallest / d > 0n ? smallest / d : 1n));
  const probeSizes = [...new Set([...ladder, refSize0, ...escalationSizes].map(String))].map(BigInt);
  const legOne = canV3 && hopAddr ? legOneRoutes(venue, base, hopAddr, hasPool) : [];
  const legOneProbes: Probe[] = [];
  for (const s of probeSizes) for (const route of legOne) legOneProbes.push({ route, amountIn: s, baseIn: s, out: null });

  const [, pairRaw] = await Promise.all([
    runProbes(c.publicClient, legOneProbes),
    readMany(c.publicClient, pairCalls),
  ]);
  trace(t0, "round0 legOne+pairs", legOneProbes.length + pairCalls.length);

  /**
   * The mid leg two is priced on, per base size. `null` = leg one went unread at this size,
   * which must stay distinct from `0n` (leg one has no route): the first makes every hopped
   * route for every asset UNKNOWN, the second makes them all genuinely absent. Collapsing the
   * two would turn one unanswered call into "no equity on this chain is payable".
   */
  const midOf = new Map<string, { out: bigint; label: string } | null>();
  for (const s of probeSizes) {
    const mine = legOneProbes.filter((p) => p.baseIn === s);
    if (!mine.length) {
      // No v3 venue or no hop asset, so there is no hopped v3 route to price at all. `0n`, not
      // null: this is a settled fact about the configuration, not a failed read.
      midOf.set(s.toString(), { out: 0n, label: "" });
      continue;
    }
    const best = bestOf(mine);
    // `complete` matters here more than anywhere: leg one is the SAME trade for every asset,
    // so ranking it over a partial set biases every hopped row on the page in one direction.
    if (best && best.complete) midOf.set(s.toString(), { out: best.out, label: best.route.label });
    // Every leg-one probe answered and none of them quoted: the hop genuinely has no first
    // leg at this size.
    else if (!best && mine.every((p) => p.out !== null)) midOf.set(s.toString(), { out: 0n, label: "" });
    // Anything else is an unread leg one, and an unread leg one is unknown - never "no route".
    else midOf.set(s.toString(), null);
  }
  /** Build the probe set for one asset at one base size, filling hop legs from `midOf`. */
  const probesAt = (routes: Route[], s: bigint): Probe[] =>
    routes.map<Probe>((route) => {
      if (route.kind !== "v3hop") return { route, amountIn: s, baseIn: s, out: null };
      const mid = midOf.get(s.toString());
      // mid === undefined can only mean this size was never in `probeSizes`, which is a
      // programming error rather than a market fact; treated as unread for safety.
      if (mid === null || mid === undefined) return { route, amountIn: 0n, baseIn: s, out: null };
      return { route, amountIn: mid.out, baseIn: s, out: mid.out > 0n ? null : 0n };
    });

  // ── Round 1: does a route exist at all? Probed at the SMALLEST rung, because a route that
  // cannot fill the smallest rung cannot fill any of them, and this prunes ~10 dead tiers per
  // asset before the expensive rounds. ──
  const round1: Probe[] = [];
  for (const a of priced) round1.push(...probesAt(routeMap.get(a.address)!, smallest));
  await runProbes(c.publicClient, round1);
  trace(t0, "round1", round1.length);

  const n = priced.length;
  const baseHop = hopAddr ? decodeAddr(pairRaw[2 * n]) : null;
  /** Resolve the adapter's branch for one asset. Every `undefined` short-circuits to `unread`:
   *  a factory that did not answer cannot be read as "there is no pair". */
  const payRouteOf = (idx: number): PayRoute => {
    const direct = decodeAddr(pairRaw[idx]);
    if (direct === undefined) return { kind: "unread" };
    if (direct && direct !== ZERO_ADDR) return { kind: "direct", pair: direct };
    if (!hopAddr) return { kind: "none" };
    // The hop is only reachable when BOTH legs exist. `base -> hop` is shared, so one unread
    // answer there makes every hop-dependent asset unread rather than unpayable.
    if (baseHop === undefined) return { kind: "unread" };
    if (!baseHop || baseHop === ZERO_ADDR) return { kind: "none" };
    const hopLeg = decodeAddr(pairRaw[n + idx]);
    if (hopLeg === undefined) return { kind: "unread" };
    return hopLeg && hopLeg !== ZERO_ADDR ? { kind: "hop" } : { kind: "none" };
  };
  // The hop asset itself needs no special case: its direct pair is the first thing asked for,
  // and `routesFor` already declines to build a hop route through itself.
  const payRoutes = new Map<string, PayRoute>();
  priced.forEach((a, k) => payRoutes.set(a.address, payRouteOf(k)));

  // ── The LP depth behind the executable route, for the direct case where it is one number. ──
  // Read off `getReserves`, which is the same call `UniV2RewardSwapper._step` prices with, so
  // this is not an estimate of the pool the vault uses - it is the pool the vault uses.
  const depthTargets: { address: string; pair: Address }[] = [];
  for (const a of priced) {
    const pr = payRoutes.get(a.address)!;
    if (pr.kind === "direct") depthTargets.push({ address: a.address, pair: pr.pair });
  }
  trace(t0, "pre-depth");
  const reserveRaw = await readMany(
    c.publicClient,
    depthTargets.map((t) => ({ target: t.pair, callData: encodeFunctionData({ abi: V2_PAIR_ABI, functionName: "getReserves" }) })),
  );
  /** base-side reserve in whole units; null = unread, undefined = no single-pair route. */
  const depthOf = new Map<string, number | null>();
  depthTargets.forEach((t, k) => {
    const d = reserveRaw[k];
    // `undefined` (unread) and a reverting leg both mean we do not have the number. Neither is
    // "the pool is empty": an empty pair still answers `getReserves` with two zeros, and that
    // answer decodes below into a real 0.
    if (d === undefined || d === null) {
      depthOf.set(t.address, null);
      return;
    }
    try {
      const [r0, r1] = decodeFunctionResult({ abi: V2_PAIR_ABI, functionName: "getReserves", data: d }) as readonly [bigint, bigint, number];
      // The factory sorts on creation, so token0 is the numerically lower address. Derived
      // rather than read back: it is a guarantee of `createPair`, not a per-pair setting.
      const baseIs0 = base.toLowerCase() < t.address.toLowerCase();
      depthOf.set(t.address, Number(formatUnits(baseIs0 ? r0 : r1, baseDecimals)));
    } catch {
      depthOf.set(t.address, null);
    }
  });

  // Keep the best few, not all of them. A deep asset answers on a dozen tiers and quoting
  // every one at every rung is ~2,000 legs a request. Pruning is SAFE in one direction only,
  // which is why it is allowed here: dropping a route can only lower the best output and so
  // RAISE the reported cost, never hide one. Keeping more than the winner still matters -
  // a tight-range v3 position is the best tier until it is exhausted and a wider one takes
  // over, and that hand-off is exactly where the cliff shows up.
  //
  // THE ONE ROUTE PRUNING MAY NOT TOUCH is the v2 pair the adapter would drive. Its whole
  // safety argument is "dropping a route can only raise the reported cost", and that holds
  // for the routes we are merely SHOPPING. The executable route is not one of them: it is the
  // answer. Ranked on output it is often last - a 0.013 WBNB pair loses to four v3 tiers every
  // time - so rank-based pruning would drop precisely the route the dividend has to take and
  // leave the row scored on liquidity the vault cannot reach.
  //
  // The v3 routes ARE safe to rank-prune, and for a reason that is specific rather than
  // convenient: the v3 adapter picks by measured output, so the route it would take IS the
  // top-ranked one. Pruning below the winner can only remove routes it would never have
  // chosen, and keeping four keeps the hand-off between a tight tier and a wider one visible
  // where the cliff actually is.
  const KEEP_ROUTES = 4;
  const live = new Map<string, Probe[]>();
  let i = 0;
  for (const a of priced) {
    const nRoutes = routeMap.get(a.address)!.length;
    const mine = round1.slice(i, i + nRoutes);
    // Both v2 legs are pinned, not just the branch resolved above: when the factory read went
    // unread we do not yet know which branch it is, and a request that recovers must not find
    // the evidence already thrown away. There are at most two of them.
    const pinned = mine.filter((p) => p.route.kind === "v2");
    // Unread legs are kept regardless of rank: they have not been ruled out, and round 2 is
    // their second chance.
    const unread = mine.filter((p) => p.out === null && !pinned.includes(p));
    const ranked = mine
      .filter((p) => (p.out ?? 0n) > 0n && !pinned.includes(p))
      .sort((x, y) => (y.out! > x.out! ? 1 : y.out! < x.out! ? -1 : 0))
      .slice(0, KEEP_ROUTES);
    live.set(a.address, [...pinned, ...ranked, ...unread]);
    i += nRoutes;
  }

  // ── Round 2: the reference rate plus every remaining rung, on surviving routes only. ──
  const rest = ladder.filter((s) => s !== smallest);
  const round2: Probe[] = [];
  const refIdx = new Map<string, Probe[]>();
  const sizeIdx = new Map<string, Map<string, Probe[]>>();
  for (const a of priced) {
    const routes = live.get(a.address)!.map((p) => p.route);
    const refs = probesAt(routes, refSize0);
    refIdx.set(a.address, refs);
    round2.push(...refs);
    const bySize = new Map<string, Probe[]>();
    // The smallest rung was already measured in round 1, so reuse those answers rather than
    // pay for them twice - EXCEPT the legs round 1 never got a reply for, which are re-asked
    // here. Without the re-ask a single round-1 hiccup would leave the smallest rung
    // permanently unknown, and that rung is the headline whenever a creator asks for a small
    // conversion.
    const round1Read = live.get(a.address)!.filter((p) => p.out !== null);
    const retry = probesAt(
      live
        .get(a.address)!
        .filter((p) => p.out === null)
        .map((p) => p.route),
      smallest,
    );
    round2.push(...retry);
    bySize.set(smallest.toString(), [...round1Read, ...retry]);
    for (const s of rest) {
      const ps = probesAt(routes, s);
      bySize.set(s.toString(), ps);
      round2.push(...ps);
    }
    sizeIdx.set(a.address, bySize);
  }
  await runProbes(c.publicClient, round2);
  trace(t0, "round2", round2.length);

  // ── Round 3: escalate the reference for coarse-decimal assets only. Usually empty. ──
  const escalated = new Map<string, Probe[]>();
  const round3: Probe[] = [];
  for (const a of priced) {
    const best = bestOf(refIdx.get(a.address)!);
    if (best && best.out >= MIN_REF_UNITS) continue;
    if (!live.get(a.address)!.length) continue; // no route: nothing to refine
    const ps: Probe[] = [];
    for (const amt of escalationSizes) ps.push(...probesAt(live.get(a.address)!.map((p) => p.route), amt));
    escalated.set(a.address, ps);
    round3.push(...ps);
  }
  if (round3.length) await runProbes(c.publicClient, round3);
  trace(t0, "round3", round3.length);

  const measuredAt = Date.now();

  const UNREADABLE = "Could not be priced right now - the node did not answer.";

  const rows: BackingAsset[] = priced.map((a) => {
    const row = shell(a);
    const liveRoutes = live.get(a.address)!;
    const pr = payRoutes.get(a.address)!;
    // Every probe this asset owns, across all three rounds. "Unreadable" has to be judged on
    // ALL of them: a transport failure in one chunk must not be reported as a fact about the
    // asset while another chunk answered fine.
    const mine = [...liveRoutes, ...(refIdx.get(a.address) ?? []), ...(escalated.get(a.address) ?? [])];
    for (const ps of sizeIdx.get(a.address)?.values() ?? []) mine.push(...ps);
    const allUnread = mine.length > 0 && mine.every((p) => p.out === null);

    // ── THE ROUTE GATE COMES FIRST, and it is now asked of BOTH adapters, because "unpayable"
    // is a statement about every adapter this pad ships and not about one of them. Asking it
    // of the v2 adapter alone is exactly how a row with $535k of USDT-paired liquidity and
    // $13.1M of 24h volume was reported as having no route at all.
    //
    // The v2 half is answered by a factory read that either succeeded or did not, and that
    // read outranks anything a quoter said about v2. The v3 half has no equivalent lookup:
    // `V3DividendRouter` asks every venue's factory for every tier and then PRICES the
    // survivors, so "can it reach this asset" is only answerable from the quotes themselves.
    const v3Live = canV3 && mine.some((p) => v3Filter(p.route) && (p.out ?? 0n) > 0n);
    const v3Unread = canV3 && mine.some((p) => v3Filter(p.route) && p.out === null);
    if (pr.kind === "none" && !v3Live && !v3Unread) {
      // NEITHER adapter has a route, and that verdict was read rather than assumed. Name the
      // venue the depth is on when there is one - though after this round there is almost
      // never one left, because the v3 adapter reaches every venue this module prices.
      const elsewhere = bestOf(sizeIdx.get(a.address)?.get(headline.toString()) ?? []);
      return {
        ...row,
        band: "unpayable",
        reason:
          `No route on any venue an adapter this pad ships can trade on${venue.payV2 ? ` - no ${venue.payV2.label} pair` : ""}${
            canV3 ? `, and no v3 pool with liquidity on ${venue.v3.map((v) => v.label).join(" or ")}` : ""
          }, so every conversion would fail.` + (elsewhere ? ` There is depth on ${elsewhere.route.label}, which no shipped adapter reaches.` : ""),
        observedCostBps: null,
        observedRoute: elsewhere?.route.label,
      };
    }
    if (pr.kind === "unread" && !v3Live) {
      // We do not know which pool the conversion would use and nothing else quoted. That is
      // our outage, and it is emphatically not "no route".
      return { ...row, reason: UNREADABLE };
    }
    if (allUnread) {
      // Fail closed. We asked and got nothing back; that is our failure, not the asset's.
      return { ...row, reason: UNREADABLE };
    }
    if (!mine.some((p) => (p.out ?? 0n) > 0n)) {
      // A route EXISTS (the gate above proved at least one adapter has one) and nothing on
      // this chain quoted anything - so it is empty rather than absent, and it says the
      // emptier thing. "No route from WBNB" would send a creator looking for a pool that is
      // already there.
      return {
        ...row,
        band: "unavailable",
        reason: "Every pool an adapter this pad ships could use is empty, so nothing can be converted into it.",
      };
    }

    // Pick the reference: the smallest probe whose winner clears the precision floor, and
    // which was read over every live route (see bestOf - an incomplete reference biases every
    // cost below it DOWNWARD, which is the direction that gets a creator hurt).
    let ref: { out: bigint; size: bigint } | null = null;
    let coarse = false;
    const first = bestOf(refIdx.get(a.address)!);
    if (first?.complete && first.out >= MIN_REF_UNITS) {
      ref = { out: first.out, size: refSize0 };
    } else {
      // Distinguish the two causes now, while the evidence is still here: a reference that
      // READ but landed under the floor is the asset's decimals; one that did not read is our
      // outage. They escalate the same way and they explain themselves differently.
      coarse = first !== null && first.complete;
      const ladderUp = escalated.get(a.address) ?? [];
      for (const d of REF_DIVISORS.slice(1)) {
        const amt = smallest / d > 0n ? smallest / d : 1n;
        const best = bestOf(ladderUp.filter((p) => p.amountIn === amt));
        if (best?.complete && best.out >= MIN_REF_UNITS) {
          ref = { out: best.out, size: amt };
          break;
        }
      }
      if (!ref) {
        const refsRead = [...(refIdx.get(a.address) ?? []), ...(escalated.get(a.address) ?? [])];
        const anyRead = refsRead.length > 0 && refsRead.every((p) => p.out !== null);
        return {
          ...row,
          reason: anyRead
            ? `Cannot be measured precisely enough against ${c.baseSymbol} (only ${a.decimals} decimals).`
            : UNREADABLE,
        };
      }
    }

    const bySize = sizeIdx.get(a.address)!;
    /** `keep` selects WHICH question is being asked at this size: one adapter's route, or the
     *  whole market. Same probes, same reference, different answers. */
    const at = (s: bigint, keep?: (r: Route) => boolean) => {
      const best = bestOf(bySize.get(s.toString()) ?? [], keep);
      // `!complete` is deliberately indistinguishable from "no route" in the OUTPUT (both are
      // null = unknown) and deliberately distinct from "0 bps". The one thing a partial read
      // must never do is print a number.
      return best?.complete ? best : null;
    };

    /**
     * THE TWO ADAPTERS, SCORED SEPARATELY AND THEN COMPARED, because a creator wires ONE of
     * them and the row has to describe the one they should wire.
     *
     * Not "the best route": the best route is only executable if some adapter takes it. The v2
     * adapter's route is its BRANCH (`payFilter`, direct-or-hop, no shopping); the v3
     * adapter's is its best-of, because that is what its scan does. Comparing the two winners
     * is therefore comparing two executable outcomes, which is the only comparison worth
     * putting in front of someone making a permanent choice.
     */
    const adapters: { key: "v2" | "v3"; how: string; keep: (r: Route) => boolean }[] = [];
    if (canV2 && (pr.kind === "direct" || pr.kind === "hop")) adapters.push({ key: "v2", how: venue.payV2!.how, keep: payFilter(pr) });
    if (canV3) adapters.push({ key: "v3", how: venue.payV3!.how, keep: v3Filter });

    /** The winning adapter AT THIS SIZE, by measured output. */
    const winnerAt = (s: bigint) => {
      let win: { out: bigint; route: Route; key: "v2" | "v3"; how: string } | null = null;
      for (const ad of adapters) {
        const b = at(s, ad.keep);
        if (b && (!win || b.out > win.out)) win = { out: b.out, route: b.route, key: ad.key, how: ad.how };
      }
      return win;
    };

    const notes: string[] = [];
    if (a.note) notes.push(a.note);
    if (coarse) notes.push(`Only ${a.decimals} decimals - the reference rate uses a larger probe, so this can read a few bps low.`);
    const note = () => notes.join(" ") || undefined;

    /** Route label, with BOTH legs named when there are two - and both VENUES named when the
     *  legs are on different ones, which on this chain is the normal case for an equity. */
    const label = (r: Route, s: bigint) => {
      if (r.kind !== "v3hop") return r.label;
      const mid = midOf.get(s.toString());
      const hopSym = venue.hop?.symbol ?? "hop";
      return mid && mid.label ? `${mid.label} -> ${hopSym} -> ${r.label}` : `via ${hopSym} -> ${r.label}`;
    };

    // The market's answer, kept whatever the executable route does, because "there IS depth,
    // just not where an adapter can reach it" is worth saying on the rows where it is still
    // true - the v2 adapter's refusal to shop is the one that still produces them.
    const obsBest = at(headline);
    const obs = obsBest ? costBps(obsBest.out, headline, ref.out, ref.size) : null;
    const observed = obsBest && obs !== null ? { costBps: obs, route: label(obsBest.route, headline) } : null;

    const headBest = winnerAt(headline);
    // The curve follows the adapter the headline named. A creator wires ONE adapter, so a
    // ladder that silently switched adapters between rungs would describe a conversion nobody
    // can perform.
    const headKeep = headBest ? adapters.find((ad) => ad.key === headBest.key)!.keep : undefined;
    const curve: BackingPoint[] = ladder.map((s) => {
      const best = headKeep ? at(s, headKeep) : null;
      return {
        sizeBase: formatUnits(s, baseDecimals),
        sizeWei: s.toString(),
        costBps: best ? costBps(best.out, s, ref!.out, ref!.size) : null,
      };
    });

    const head = headBest ? costBps(headBest.out, headline, ref.out, ref.size) : null;
    const band = head === null ? "unknown" : bandOf(head);
    const unitPriceBase = headBest && headBest.out > 0n
      ? Number(formatUnits(headline, baseDecimals)) / Number(formatUnits(headBest.out, a.decimals))
      : undefined;
    // Depth is only a single number for a single v2 pair, and only when THAT is the route the
    // headline named. A v3 winner leaves it absent rather than borrowing the v2 pair's
    // reserves, which would be a number about a pool the conversion does not touch.
    const depthBase = headBest?.key === "v2" && pr.kind === "direct" ? (depthOf.get(a.address) ?? null) : undefined;
    const headLabel = headBest ? label(headBest.route, headline) : undefined;
    // Only reported when it is a DIFFERENT answer. Repeating the executable number in a second
    // column labelled "elsewhere" would suggest a choice that is not there.
    const contrast = observed && observed.route !== headLabel ? observed : null;

    if (head === null) {
      // Either every adapter's pool could not fill this size, or their legs went unread. The
      // second is our failure and the first is the asset's, and they do not say the same thing.
      const partial = (bySize.get(headline.toString()) ?? []).some((p) => adapters.some((ad) => ad.keep(p.route)) && p.out === null);
      return {
        ...row,
        curve,
        observedCostBps: contrast?.costBps ?? null,
        observedRoute: contrast?.route,
        // A pool that EXISTS and cannot fill the size was measured, and its band says so.
        // Leaving it `unknown` would file a read answer under "we did not look", which sends a
        // creator off to retry something that will keep giving the same correct answer.
        band: partial ? "unknown" : "unavailable",
        reason: partial
          ? UNREADABLE
          : `No adapter this pad ships can fill ${formatUnits(headline, baseDecimals)} ${c.baseSymbol} into it.`,
        note: note(),
      };
    }
    return {
      ...row,
      available: band !== "unavailable",
      reason:
        band === "unavailable"
          ? `Converting ${formatUnits(headline, baseDecimals)} ${c.baseSymbol} on the best route any shipped adapter has loses ${(head / 100).toFixed(1)}% of the dividend.`
          : undefined,
      costBps: head,
      band,
      curve,
      route: headLabel,
      adapter: headBest!.key,
      adapterHow: headBest!.how,
      depthBase,
      observedCostBps: contrast?.costBps ?? null,
      observedRoute: contrast?.route,
      unitPriceBase,
      note: note(),
    };
  });

  // Cheapest first; priced-but-refused next, then the rows with no number at all. A row that
  // could not be measured must never sit above one that earned its place - and `unpayable`
  // sinks with the unknowns rather than with the expensive ones, because it is not a price.
  const rank = (r: BackingAsset) => (r.available && r.costBps !== null ? 0 : r.costBps !== null ? 1 : 2);
  const all = [...nativeRows, ...rows].sort((x, y) => rank(x) - rank(y) || (x.costBps ?? 0) - (y.costBps ?? 0) || x.symbol.localeCompare(y.symbol));

  return {
    chain: chain.key,
    chainLabel: chain.label,
    baseSymbol: c.baseSymbol,
    baseDecimals,
    sizeBase: formatUnits(headline, baseDecimals),
    sizeWei: headline.toString(),
    sizes: ladder.map((s) => formatUnits(s, baseDecimals)),
    venue: venue.label,
    // Every venue a shipped adapter can execute on, not just the v2 one. The picker prints
    // this as "whose depth these numbers describe", and printing one name while pricing three
    // is the same category of lie as printing a stale cost.
    payableVenue: [canV2 ? venue.payV2!.label : "", ...(canV3 ? venue.v3.map((v) => v.label) : [])].filter(Boolean).join(" + "),
    floorBps: BAND_UNAVAILABLE,
    measuredAt,
    assets: [...all, ...extraRow()],
  };
}

/** Decimal string -> base units. String in, string out, no float anywhere: `0.05` cannot be
 *  represented in binary, so a Number round trip turns the 0.05 BNB rung into
 *  50000000000000003 wei and prints "0.050000000000000003" as a trade size. */
function toWei(whole: string, decimals: number): bigint {
  const [i = "0", f = ""] = whole.trim().split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
}

/**
 * Cached read. 45s fresh / 3min stale is the honesty budget: concentrated-range positions can
 * be consumed inside a block, so anything longer would be presenting a dead pool as live, and
 * anything shorter would put ~30 multicalls behind every keystroke in the picker's search box.
 *
 * `serveStaleOnError` stays OFF (the default). A cost that cannot be refreshed must surface as
 * a failure the caller can see, not as a confident old number - this list is read once, at the
 * moment a creator makes a choice they cannot take back.
 */
const backingCache = swrCache(compute, { fresh: 45_000, stale: 180_000, max: 64 });

const MAX_SIZE_BASE = 10_000; // a probe bigger than this is not a dividend, it is a DoS

/** Round to 3 significant figures so an attacker cannot mint unbounded cache keys (and so
 *  "0.2500001" and "0.25" are the same measurement). */
function quantise(wei: bigint): bigint {
  if (wei <= 0n) return 0n;
  const digits = wei.toString().length;
  if (digits <= 3) return wei;
  const scale = 10n ** BigInt(digits - 3);
  return (wei / scale) * scale;
}

/**
 * Priced payout-asset list for a chain at a given trade size.
 * @param sizeBase trade size in WHOLE units of the chain's base asset ("0.05" = 0.05 BNB).
 *                 Omit to get the chain's own derived default - one buy at this pad's skim
 *                 ceiling. Pass a size only when the caller knows better than that.
 * @param token    an extra address to price alongside the list, for the custom escape hatch.
 *                 It is measured and gated exactly like a listed asset, and marked uncurated.
 */
export async function backingFor(
  chainKey: string | null | undefined,
  sizeBase?: string | null,
  token?: string | null,
): Promise<BackingResult> {
  const chain = requireChain(chainKey);
  const decimals = clientsFor(chain.key).baseDecimals;
  const venue = BACKING_VENUES[chain.key];

  // Parsed as a DECIMAL STRING, not a Number: the value ends up as base units and a float
  // round trip loses the last digits of anything with 18 of them. The regex is the whole
  // validation - a size that is not a plain decimal is not clamped into range, it is ignored
  // in favour of the chain's default, because guessing what "1e9" or "-3" meant is worse.
  const raw = (sizeBase ?? "").trim();
  const valid = /^\d{1,10}(\.\d{1,18})?$/.test(raw) && Number(raw) > 0;
  const chosen = !valid ? (venue?.defaultSize ?? "1") : Number(raw) > MAX_SIZE_BASE ? String(MAX_SIZE_BASE) : raw;
  const wei = quantise(toWei(chosen, decimals));
  if (wei <= 0n) throw Object.assign(new Error("size is too small to price"), { status: 400 });

  // Lower-cased so one address cannot occupy several cache slots by checksum casing. An
  // address that is not an address is dropped rather than passed through: `compute` would
  // ignore it anyway, and a key that varies on junk is a key an attacker can mint.
  const t = (token ?? "").trim().toLowerCase();
  const extra = /^0x[0-9a-f]{40}$/.test(t) ? t : "";
  return backingCache(`${chain.key}|${wei}|${extra}`);
}

/** Test/ops hook - the picker never calls this. Drops EVERY entry rather than one chain's,
 *  because a key is `chain|size` and a caller holding only the chain cannot name them all. */
export function invalidateBacking(): void {
  backingCache.invalidate();
}
