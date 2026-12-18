// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IUniswapV3Factory, IUniswapV3SwapCallback} from "../interfaces/IUniswapV3.sol";

/// @dev `RewardsVault`'s venue-adapter capability, declared locally and deliberately NOT
/// imported. Importing `RewardsVault.sol` for one four-line interface would pull the whole
/// vault into this compilation unit, and this adapter is meant to be deployable and auditable
/// without it - the same escape hatch `V2DividendRouter` uses for `V2Launcher` and
/// `RewardsVault` itself uses for the v4 PoolManager. The selectors are identical by
/// construction and `test/V3Dividends.t.sol` asserts that against the vault's own copy, so a
/// future edit to either declaration fails a test rather than a distribution.
interface IRewardSwapper {
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps, address recipient)
        external
        returns (uint256 amountOut);
}

/// @dev The pad this adapter is allowed to belong to, asked for one thing: which Uniswap v3
/// deployment it builds pools on. `Launchpad.factory()`.
interface IPadFactoryMin {
    function factory() external view returns (address);
}

/// @dev A v3-style pool, declared with only what this router calls, and with `slot0` cut down
/// to ITS FIRST RETURN VALUE ON PURPOSE.
///
/// THIS IS NOT TIDINESS, IT IS THE FIRST MULTI-VENUE TRAP AND IT WAS MEASURED. Uniswap v3's
/// `slot0` returns `(uint160,int24,uint16,uint16,uint16,uint8 feeProtocol,bool)`. PancakeSwap
/// v3's returns the same tuple with `uint32 feeProtocol`, because Pancake packs a separate
/// protocol fee for each token into that word. Read live at chain id 56, the PancakeSwap v3
/// TSLAB/USDT 2500 pool 0xB0f5E5400E8F0F7C242F2b7740C004f020579c41 returns
/// `0x0c800c80` (209,719,936) in that slot. Decoding that word as `uint8` does not truncate in
/// Solidity, it REVERTS: the ABI decoder validates that the high bits of a narrow integer are
/// clear. So `src/interfaces/IUniswapV3.sol`'s `IUniswapV3Pool.slot0()` - correct for Uniswap
/// and used everywhere else in this repo - cannot read a PancakeSwap pool at all.
///
/// Declaring one return value sidesteps it completely and is not a trick: the ABI decoder
/// requires the returndata to be AT LEAST the size of what is being decoded and ignores the
/// rest, so this reads the first word of either venue's tuple and validates only that word.
interface IV3PoolMin {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);

    function slot0() external view returns (uint160 sqrtPriceX96);
    function token0() external view returns (address);
    function token1() external view returns (address);
}

/// @dev PancakeSwap v3's swap callback. Same signature as Uniswap's, different NAME, which is
/// the second multi-venue trap: a Pancake pool calls `pancakeV3SwapCallback` and a router that
/// implements only Uniswap's reverts inside every Pancake swap it starts.
interface IPancakeV3SwapCallback {
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

/// @dev A venue's own QuoterV2, asked for two things: which factory it belongs to, and what
/// its own pricing says. NOTHING here moves value through it, and after this round nothing
/// calls it on a hot path either - see `swap`.
///
/// `quoteExactInputSingle` is NOT `view` and cannot be made one. It performs a REAL
/// `pool.swap` and unwinds it by reverting out of its own callback, which is the only way to
/// price a concentrated-liquidity pool exactly: there is no closed form for "what does this
/// input get" once the swap crosses initialised ticks. That is why route SELECTION is
/// non-view, and why every call site below budgets gas for it.
///
/// It is ASKED rather than reimplemented for the same reason `UniV2RewardSwapper` asks the
/// router for `getAmountOut` instead of writing 997/1000: the venue's fee, its tick spacing
/// and its tick data are the venue's, and a copy of them in the caller is a copy that is
/// wrong on the next fork.
interface IQuoterV2Min {
    function factory() external view returns (address);

    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// @title V3DividendRouter
/// @notice The venue adapter that lets a `RewardsVault` pay its holders in an asset whose
/// liquidity lives on a CONCENTRATED-LIQUIDITY venue - Uniswap v3, PancakeSwap v3, or any
/// other v3 fork on the chain. The v3 counterpart of `UniV2RewardSwapper`, implementing the
/// same `IRewardSwapper` capability the vault names, so a creator switches venue with one
/// `setSwapper` call and nothing else on the pad moves.
///
/// ── ONE ROUTER, SEVERAL VENUES, AND WHY THAT IS REACHABILITY AND NOT POLISH ─────────
/// Measured on BNB Chain at block 113,776,988, pricing 1 USDT into each curated payout asset
/// on BOTH the canonical Uniswap v3 factory 0xdB1d…61F7 and the PancakeSwap v3 factory
/// 0x0BFb…1865 (`liq` is the pool's in-range liquidity, `out` the venue's own quote):
///
///   NVDAB   uni 500   out 5,023,529,730,794,100   <- Uniswap wins, by 0.08%
///           cake 500  out 5,019,673,545,738,661
///   AAPLB   uni 500   out 3,201,669,774,804,942   <- Uniswap wins, by 0.14%
///           cake 2500 out 3,197,280,575,719,656
///   TSLAB   uni ANY   no pool with liquidity      <- UNISWAP CANNOT PAY THIS AT ALL
///           cake 2500 out 3,190,820,057,956,935
///   GOOGLB  uni 100   liq 0, quote reverts        <- ditto
///           cake 2500 out 2,755,364,251,802,613
///   MSFTB   uni ANY   no pool at all              <- ditto
///           cake 2500 out 2,104,707,578,635,603
///   METAB   uni ANY   no pool at all              <- ditto
///           cake 2500 out 1,761,254,522,385,705
///   QQQB    uni 100/500 liq 0, quotes revert      <- ditto
///           cake 100  out 1,449,898,387,844,235
///   NVDAon  uni ALL FOUR TIERS liq 0              <- ditto
///           cake 100  out 5,024,227,925,149,919
///
/// SIX of the ten tokenised equities on the curated list have NO Uniswap v3 route at all.
/// A single-venue adapter does not pay them a worse price, it pays them NOTHING: the quote
/// reverts, `_swapToReward` fails, and the round degrades to quote for ever - which is the
/// exact failure this file was written to remove. And four of those six are only reachable on
/// PancakeSwap's 2500 tier, a tier the Uniswap factory returns tick spacing 0 for, so this is
/// not one list of tiers used twice: the ladders are DIFFERENT and each is checked against its
/// own factory (Uniswap BSC enables 100/500/3000/10000, PancakeSwap BSC 100/500/2500/10000).
///
/// The routes cross venues, which is why this is ONE router and not several swappers. The
/// hop leg WBNB -> USDT is won by UNISWAP 100 (58.642 USDT per 0.1 WBNB, against Pancake
/// 100's 58.640), while TSLAB, GOOGLB, MSFTB, METAB and QQQB are only reachable on the far
/// side by PANCAKE. `RewardsVault` holds exactly one `swapper`, so a per-venue swapper would
/// have to be chosen by the vault - and a vault choosing between swappers is a scan on the
/// vault's own hot path, plus a two-leg route that no single swapper can execute because leg
/// one and leg two live on different venues. One router that owns the whole route is the only
/// shape that can execute WBNB -(Uniswap 100)-> USDT -(Pancake 2500)-> TSLAB at all.
///
/// ── THE HOP IS USDT, AND MEASURING AGAINST WBNB IS HOW THE LIST LOOKED DEAD ─────────
/// Every one of the assets above pairs against USDT. An earlier pass measured them against
/// WBNB and concluded they were illiquid; they are not, and the depth is real (NVDAB/USDT
/// carries ~$535k with $13.1M of 24h volume). `hop` is USDT on this chain.
///
/// ── FIVE TIERS, AND THE DEEPEST ONE IS NOT PREDICTABLE ──────────────────────────────
/// A v3 pair is not one pool, it is up to one pool PER FEE TIER PER VENUE, each with its own
/// price and its own book. Hardcoding a tier is the v3 version of hardcoding 997/1000, and it
/// fails the same way: silently, in the pool's favour, on every conversion. The pad's own
/// `FEE_TIER` is 3000, and the WBNB/NVDAB 3000 pool exists holding ZERO liquidity. So the
/// tier and the venue are CHOSEN BY MEASUREMENT: every enabled tier on every venue that has a
/// pool is priced at a real size through that venue's own quoter, and the largest measured
/// output wins.
///
/// ── WHAT THAT MEASUREMENT COSTS, AND WHY IT IS NO LONGER PAID PER BUY ───────────────
/// Every candidate is a REAL simulated swap. Measured on BNB Chain, one `fundHolders` on the
/// per-buy path with the scan inline cost 7,952,097 gas - about 5.7% of a whole BNB Chain
/// block, PER BUY - and the scan is not on the periodic `distribute()` path the previous
/// version of this header claimed it was: `V2DividendRouter.buy` calls
/// `RewardsVault.fundHolders` INSIDE the buy, which calls `_swapToReward` immediately. At a
/// 3,000,000 gas budget the scan starved, `InsufficientGas` was caught by the vault's
/// try/catch, and the round SILENTLY DEGRADED TO QUOTE. Pricing every candidate per
/// conversion is right for something called once a day and unusable on a hot path.
///
/// So the two halves are now separate, and only one of them is on the hot path:
///
///   SELECTION  needs DEPTH, so it needs the quoter. Runs in `refreshRoute` (permissionless)
///              or in `swap`'s self-heal when a caller happens to bring the gas for it. Its
///              output is a cached route: which pool, on which venue, at which tier.
///   EXECUTION  needs a PRICE, and a price is one `slot0`. Runs on every buy: read the cached
///              pools, read their live spot, swap, and check the recipient's balance delta
///              against that spot.
///
/// ── THE CACHE IS A TRUST SURFACE. HERE IS THE WHOLE OF IT ───────────────────────────
/// WHAT IT CAN HOLD. Only addresses that came out of a whitelisted venue's own
/// `factory.getPool(a, b, fee)`. A v3 factory's pool mapping is write-once and nobody but the
/// factory can write it, so a cached entry can never be made to name an attacker's contract,
/// a proxy, or a pool of some other pair. There is no setter and no owner: `refreshRoute` can
/// only install the winner of the measured scan it just ran.
///
/// WHO MAY REFRESH. Anyone. A refresh is a pure re-measurement; the only thing a caller
/// controls is the SIZE it measures at, and the only thing that buys them is the ranking
/// between pools at that size.
///
/// HOW IT IS INVALIDATED. Three ways, and an entry is never deleted (a delete would itself be
/// the griefing lever):
///   * age, `maxRouteAge`;
///   * size, a conversion more than `SIZE_BAND`x away from the size the route was chosen at;
///   * drift, either of the cached pools having been re-priced by more than
///     `RESCAN_DRIFT_BPS` since the scan that chose them.
/// All three make `swap` re-scan IF the caller brought the gas, and otherwise change nothing
/// about which pool is used - what they change is the BOUND, see below. `maxDriftBps` is a
/// second, wider band on the same drift, and a swap whose pool has moved past THAT refuses to
/// execute at all.
///
/// ── WHY THE BOUND IS ANCHORED AT THE PRICE THE SCAN CHOSE, AND NOT AT THE LIVE ONE ──
/// THIS IS THE ONE THING IN THIS FILE THAT WAS OUTRIGHT WRONG, and it is worth stating as a
/// measurement rather than as a principle. `swap` used to derive `expected` from the pool's
/// LIVE `slot0` and bound the fill to `expected * (1 - slippageBps)`. A bound derived from a
/// number the counterparty can move IN THE SAME TRANSACTION is not a bound: move the price,
/// and `minOut` moves with it. Staged with this repo's own deployment parameters (drift band
/// 1000 bps on the sqrt), an attacker who installs a pool priced ONE BP better than market
/// holding exactly one conversion of book wins `refreshRoute` honestly, then moves its sqrt
/// by -900 bps - inside the band - and the very next conversion pays:
///
///     clean fill       100,089,989,999,999,999,997 wei
///     sandwiched fill   82,884,520,718,999,999,996 wei
///     holders lost      17,205,469,281,000,000,001 wei = 1,719 bps of the round
///
/// and, because `maxRouteAge` is a day, pays it on every conversion for a day.
///
/// The reference therefore has to be a price the caller CANNOT move inside the transaction,
/// which means a price recorded earlier. `sqrtA`/`sqrtB` are exactly that: the spot each pool
/// held at the instant it WON its scan. So `expected` is computed from them, `slippageBps`
/// covers price impact plus delivery skim plus whatever the market has honestly done since,
/// and the two failure directions are:
///   * somebody moved the pool against the holders -> the fill misses the anchored bound and
///     the conversion REVERTS. The vault catches it and pays the round in quote. Nobody is
///     robbed and the attacker paid to move a pool for nothing.
///   * the market itself moved -> same revert, which would be a real liveness cost if it were
///     the end of the story. It is not: drift is now one of the things that makes a route
///     STALE, so a conversion that brings scan gas RE-RUNS THE AUCTION first, and an auction
///     is precisely what a moved pool cannot win. After a heal the anchor is this block's own
///     honestly-ranked price and the bound is as tight as the old one was.
///
/// That pair is the whole design: the ANCHOR makes manipulation unprofitable for the caller
/// who cannot afford a scan, and the RE-SCAN keeps the caller who can from being punished for
/// an honest market move. Neither alone is enough - an anchor without the re-scan degrades
/// every volatile pair to quote, and a re-scan without the anchor leaves the thin-gas caller
/// exactly as sandwichable as before.
///
/// WHAT A GRIEFER GETS BY RACING THE REFRESH. They can refresh at any moment with any size,
/// including a size so small that ranking by output ranks by PRICE and not by depth, which
/// can install a pool with a good spot and no book. What that buys:
///   * NOT a bad price. To win the scan a pool must genuinely out-quote every other pool at
///     the reference size, and the price it won at becomes the bound every later conversion
///     is held to. Bidding a good price is not an attack; it is the auction working.
///   * A partial fill, at worst. `_exactIn` is all-or-nothing, so a pool that cannot absorb
///     the conversion reverts, the vault catches it, and the round is paid in QUOTE - the
///     documented fallback, in which nobody loses anything. It is undone by the next refresh
///     or by the next conversion that brings scan gas.
///   * At an unbounded cost to them and a bounded one to us: every grief is a full scan
///     (millions of gas), it must be repeated after every heal, and the prize is that some
///     holders are paid in WBNB instead of NVIDIA for one round.
///
/// WHAT IS LEFT, STATED PLAINLY. This contract is still not an oracle. If the pair genuinely
/// has ONE pool and that pool's price is moved, a re-scan re-selects the same pool at the
/// moved price and the conversion executes there - exactly as a quoter-based version did,
/// because a quoter prices the same manipulated pool in the same block. What has been removed
/// is the part that was NOT physics: the cache used to let a pool that had been moved AFTER
/// winning its scan keep the win, and keep it for a day.
///
/// ── WHAT `slippageBps` MEANS HERE, AND WHY IT IS NOT `amountOutMinimum` ─────────────
/// The obvious implementation passes the bound to the pool. IT DOES NOT BIND. A v3 pool
/// reports the amount it SENT; a fee-on-transfer output, a transfer hook that skims, or a
/// permissioned asset that partially delivers all clear an `amountOutMinimum` while the
/// recipient is short, and the vault then books an entitlement it cannot pay. So the bound is
/// checked on the RECIPIENT'S OWN BALANCE, before and after, exactly as
/// `UniV2RewardSwapper` does.
///
/// The reference it is checked against is the SPOT PRICE EACH POOL HELD WHEN IT WON ITS SCAN
/// (`Route.sqrtA` / `Route.sqrtB`), not the quoter's exact simulation it used to be and not
/// the live spot it briefly was. Spot is a strict upper bound on an exact-input fill (the
/// first infinitesimal unit trades at spot net of fee, and every unit after it trades worse),
/// so the reference is sound in the direction that matters; what `slippageBps` has to cover
/// is PRICE IMPACT, delivery skim, and honest market movement since the scan. It buys an
/// execution cost that is O(1) instead of O(the stranger's tick data): the same conversion
/// that needed a 1,547,001-gas quote to bound itself needs a couple of warm storage reads
/// now - and, unlike the live-spot version, it buys a bound the caller cannot move.
///
/// ── WHAT THIS CONTRACT DELIBERATELY DOES NOT DO ─────────────────────────────────────
/// It holds nothing between transactions and has no sweep, like `LaunchRouter` and
/// `V2DividendRouter`. Every balance it touches is measured in the same call and sent onward
/// in the same call, and a swap that cannot consume its whole input REVERTS rather than
/// leaving the remainder here, where nothing could ever retrieve it. The only state it keeps
/// is the route cache, which holds no value and names nothing but pools.
contract V3DividendRouter is IRewardSwapper, IUniswapV3SwapCallback, IPancakeV3SwapCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// v3 price limits (TickMath). Swapping "to the end of the book" in one direction is what
    /// makes an exact-input swap exact - see `_exactIn`. These are also the limits QuoterV2
    /// substitutes when it is passed `sqrtPriceLimitX96 == 0`, which is what makes its quote
    /// and our execution the same swap.
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;
    uint256 internal constant Q96 = 1 << 96;

    /// @dev Headroom kept in OUR frame across a capped call, so the loop can still finish.
    uint256 internal constant QUOTE_GAS_FLOOR = 40_000;
    /// @dev The band `quoteGas` must sit in, and the two ends fail in opposite directions.
    /// Below the floor, a budget too small to price a REAL pool makes every tier "fail to
    /// price" and the router is direct-and-lucky at best - the measured floor on BNB Chain is
    /// ~80k for a deep pool and 731,962 for a thin one. Above the ceiling the cap stops
    /// bounding anything.
    uint256 internal constant MIN_QUOTE_GAS = 200_000;
    uint256 internal constant MAX_QUOTE_GAS = 5_000_000;
    uint256 internal constant MAX_TIERS = 8;
    uint256 internal constant MAX_VENUES = 4;

    /// @dev What ONE candidate is expected to cost a scan, used only to size the self-heal
    /// trigger. A measurement, not a cap (`quoteGas` is the cap).
    ///
    /// THE NUMBER THIS REPLACES WAS 250,000 AND IT WAS DERIVED FROM THE WRONG THING. It was
    /// read off the cost of the quotes that SUCCEED (79,330 to 158,175 gas on the curated
    /// list), which is not what a scan costs: a scan also pays a `getPool` per tier per venue,
    /// pays the quoter's full revert-and-parse for every dead pool it steps over, and pays it
    /// three times when a hop is configured. Measured end to end on BNB Chain, `refreshRoute`
    /// across both venues with the USDT hop costs
    ///
    ///     WBNB -> CAKE      9,438,313      (this repo's own fork test prints it)
    ///     WBNB -> NVDAB     4,029,423      (prove-v3-dividend.mjs, section 7)
    ///     WBNB -> QQQB     11,498,847      (ditto - the worst on the curated list)
    ///
    /// against a published floor of 24 * 250,000 = 6,000,000. That gap is not a rounding
    /// error, it is the difference between "an expired route is re-measured by the next funded
    /// conversion" being true and being false: a caller sweeping 8M-12M gas into `swap` used to
    /// pass the gate, burn up to 8.5M gas on a scan that could not finish, and leave the route
    /// exactly as stale as it found it.
    ///
    /// 600,000 puts the floor at 14,400,000, which is 25% clear of the worst measured scan
    /// rather than the 4% a floor of 12,000,000 would have left. Deliberately, and in the
    /// direction the two failure modes are NOT symmetric in: too high costs a heal that waits
    /// for a better-funded caller, too low costs every caller in the window the whole gas of a
    /// scan that cannot finish. `test_the_published_scan_floor_is_enough_to_finish_a_scan`,
    /// the fork's `test_the_scan_floor_covers_a_real_scan` and section 7 of
    /// `prove-v3-dividend.mjs` are what hold it there; before them, cutting this by 3x passed
    /// the whole suite.
    uint256 internal constant QUOTE_COST_ESTIMATE = 600_000;
    /// @dev Kept back from a self-heal so the conversion itself can still run afterwards.
    uint256 internal constant EXEC_RESERVE = 600_000;

    /// @dev How far a conversion's size may differ from the size its route was chosen at
    /// before the route counts as unrepresentative. 64x either way: depth ranking is stable
    /// across ordinary variation in a skim and stops being so across orders of magnitude.
    uint256 internal constant SIZE_BAND = 64;

    /// @notice Gas budget for ONE candidate quote. NOT a performance knob - a bound on a
    /// griefing vector, and the reason it is a constructor argument rather than a constant is
    /// that the honest value is a MEASUREMENT and the measurement is per chain.
    ///
    /// Anyone may `createPool` for (quote, rewardAsset) at any enabled tier on any venue and
    /// leave it in a state that is expensive to price: a v3 quote walks the tick bitmap word
    /// by word, so a thin pool on a tick spacing of 1 costs orders of magnitude more to price
    /// than a deep one. Measured on BNB Chain: WBNB/USDT quotes at ~79k-125k on both venues,
    /// the PancakeSwap TSLAon/USDT 2500 pool at 731,962, and the WBNB/NVDAB 100 pool at
    /// 1,547,001. An uncapped call is worse than any constant: under EIP-150 it takes 63/64
    /// of everything the caller had, so ONE such pool turns every future scan for that launch
    /// into a failed one. Capped, it costs one skipped candidate.
    uint256 public immutable quoteGas;

    /// @notice How long a cached route stays fresh. Expiry does not disable the route, it
    /// makes the next well-funded conversion re-measure it - see `swap`.
    uint32 public immutable maxRouteAge;

    /// @notice How far a cached pool's spot may have moved, in bps ON THE SQUARE ROOT of the
    /// price, since the scan that chose it. Sqrt space because that is what `slot0` reports
    /// and what a comparison there costs nothing; to first order a band of d on the sqrt is a
    /// band of 2d on the price.
    ///
    /// This is the only thing standing between a route that was honest when it was chosen and
    /// a pool that has been moved since, so it is deliberately not generous-by-default: it is
    /// a constructor argument in a checked band, and the honest value is a property of how
    /// volatile the pair is against how often the route is refreshed.
    uint16 public immutable maxDriftBps;
    uint16 internal constant MIN_DRIFT_BPS = 100;
    uint16 internal constant MAX_DRIFT_BPS = 5000;

    /// @notice How far a cached pool's spot may have moved, again in bps ON THE SQUARE ROOT,
    /// before the route counts as STALE and the next conversion that can afford a scan
    /// re-runs the auction.
    ///
    /// A DIFFERENT QUESTION FROM `maxDriftBps`, WHICH IS WHY IT IS A DIFFERENT NUMBER.
    /// `maxDriftBps` asks "is this route still safe to execute at all", and the answer to
    /// "no" is a revert. This asks "is this route still the one the scan would pick", and the
    /// answer to "no" is a re-measurement. It is deliberately the TIGHT one - equal to
    /// `MIN_DRIFT_BPS`, so it can never sit above the hard wall - because the whole point is
    /// that a pool moved just far enough to rob a conversion while staying inside the wall
    /// must lose its selection rather than keep it. Before this existed, `_fresh` re-scanned
    /// on AGE or SIZE only, so a caller carrying 30,000,000 gas took the same manipulated fill
    /// as one carrying 500,000.
    uint16 internal constant RESCAN_DRIFT_BPS = 100;

    /// @notice Optional intermediate asset for pairs whose depth is not against the input.
    /// Zero means direct-only. NOT decoration: on BNB Chain the deep pools for the tokenised
    /// equities, FDUSD and XAUt0 are against USDT and not against WBNB.
    ///
    /// ONE hop, deliberately, and here is exactly what that does and does not buy. It covers
    /// the path that carries the money: `RewardsVault` converts the holders' slice of the
    /// QUOTE, so the route is quote -> [hop] -> rewardAsset and one intermediate is all it can
    /// need. The path it does NOT cover is the vault's optional TOKEN side
    /// (`taxTokenToHolders`), where `tokenIn` is the launch token itself: a v3 launch has one
    /// pool, against the pad's base asset, so launchToken -> USDT does not exist and
    /// launchToken -> WBNB -> USDT -> reward is three legs. What happens there is the
    /// documented degradation, not a loss - `_swapToReward` fails, the vault measures that
    /// nothing was spent, and the token slice folds back to the creator.
    address public immutable hop;

    /// @dev One trading venue: a v3-style factory, its own quoter, and its OWN fee ladder.
    /// The ladder is per venue because the ladders genuinely differ (Uniswap BSC has 3000 and
    /// not 2500, PancakeSwap BSC has 2500 and not 3000) and every entry is checked against
    /// that venue's own `feeAmountTickSpacing` at deployment, because a tier a factory does
    /// not enable can never hold a pool.
    struct Venue {
        IUniswapV3Factory factory;
        IQuoterV2Min quoter;
        uint24[] tiers;
    }

    Venue[] private _venues;

    /// @param quoter the venue's own QuoterV2. The FACTORY IS TAKEN FROM IT rather than given
    /// separately, so the address this router prices with and the address it looks pools up in
    /// are the same address by construction.
    /// @param tiers the fee tiers to consider on this venue.
    struct VenueInit {
        address quoter;
        uint24[] tiers;
    }

    /// @dev A chosen route, and everything `swap` needs to execute it without asking a factory
    /// or a quoter anything. Four storage slots, packed in declaration order.
    ///
    /// `zeroA`/`zeroB` are stored rather than re-derived from `pool.token0()` because the
    /// direction is a function of the pool and the input, both of which are fixed in the
    /// entry, and because the entry was written from `factory.getPool(a, b, fee)` - the
    /// factory is the definition of which pool holds which pair, so the orientation recorded
    /// beside it cannot be wrong without the factory being wrong.
    struct Route {
        // slot 0
        address poolA;
        uint24 feeA;
        uint8 venueA;
        bool zeroA;
        uint40 chosenAt;
        // slot 1
        address poolB;
        uint24 feeB;
        uint8 venueB;
        bool zeroB;
        // slot 2
        uint160 sqrtA;
        uint96 refSize;
        // slot 3
        uint160 sqrtB;
    }

    /// @dev key(tokenIn, tokenOut) -> route. DIRECTIONAL: the best pool for a -> b at a given
    /// size is not the best pool for b -> a, because the two consume opposite sides of the
    /// same books.
    ///
    /// GLOBAL, not per vault. A route is a fact about the venues and not about a launch, so
    /// two launches paying the same asset share one entry and one refresh. The other side of
    /// that is that a griefed entry is griefed for both, which is why the damage a griefer can
    /// do is bounded in the contract note rather than argued away.
    mapping(bytes32 => Route) private _routes;

    /// @dev The pool authorised to be paid by a swap callback, live ONLY for the duration of
    /// one `pool.swap`. `SENTINEL` (not zero) between swaps so the slot is never cleared to
    /// zero and the write costs a warm 2,900 rather than a cold 20,000, the same trick
    /// `ReentrancyGuard` plays.
    ///
    /// WHY A SLOT AND NOT THE USUAL FACTORY CHECK. The canonical v3 callback guard
    /// (`msg.sender == factory.getPool(...)` decoded from the callback's own data) is sound
    /// only via an argument about what pools do. That argument holds, and it is not the
    /// argument this contract wants to rest on: every asset it touches is CREATOR-CHOSEN and
    /// may have transfer hooks, and this router physically holds the input between the pull
    /// and the swap. It is also the guard that makes supporting several venues free, because
    /// it does not care which factory the in-flight pool came from. `SENTINEL` is the
    /// ecrecover precompile, which has no code and can call nothing.
    address private _payee;
    address private constant SENTINEL = address(1);

    error BadVenue();
    error BadQuoteGas();
    error BadTier(uint24 fee);
    error BadSlippage();
    error BadRecipient();
    error ZeroAmount();
    error AmountTooLarge();
    error NoRoute();
    error InsufficientOutput();
    error PartialFill();
    error BadCallback();
    error InsufficientGas();
    error RouteDrifted();
    error NotSelf();

    /// @param tokenIn what the vault asked to convert.
    /// @param amountIn what this router actually RECEIVED, measured on its own balance.
    /// @param amountOut what the RECIPIENT actually received, measured on theirs. The two
    /// measured numbers are the only ones an indexer should add up.
    event Converted(
        address indexed tokenIn,
        address indexed tokenOut,
        address indexed recipient,
        uint256 amountIn,
        uint256 amountOut,
        uint256 minOut
    );

    /// @param refSize the size the scan ranked the candidates at. An entry chosen at a size
    /// nothing like the conversions using it is the one shape a permissionless refresh can be
    /// abused into, so it is emitted rather than kept private.
    event RouteRefreshed(
        address indexed tokenIn,
        address indexed tokenOut,
        address poolA,
        address poolB,
        uint8 venueA,
        uint8 venueB,
        uint256 refSize,
        uint256 quoted
    );

    /// @param venues_ one entry per venue, each with its OWN quoter and its OWN fee ladder.
    /// @param quoteGas_ the measured per-candidate quote budget for this chain. See `quoteGas`.
    /// @param probeIn_ / probeOut_ / probeAmount_ a route that MUST price at deploy time.
    constructor(
        address pad_,
        VenueInit[] memory venues_,
        address hop_,
        uint256 quoteGas_,
        uint32 maxRouteAge_,
        uint16 maxDriftBps_,
        address probeIn_,
        address probeOut_,
        uint256 probeAmount_
    ) {
        if (pad_ == address(0)) revert BadVenue();
        if (quoteGas_ < MIN_QUOTE_GAS || quoteGas_ > MAX_QUOTE_GAS) revert BadQuoteGas();
        if (maxRouteAge_ < 1 hours || maxRouteAge_ > 30 days) revert BadVenue();
        if (maxDriftBps_ < MIN_DRIFT_BPS || maxDriftBps_ > MAX_DRIFT_BPS) revert BadVenue();
        quoteGas = quoteGas_;
        maxRouteAge = maxRouteAge_;
        maxDriftBps = maxDriftBps_;
        hop = hop_;

        uint256 nv = venues_.length;
        if (nv == 0 || nv > MAX_VENUES) revert BadVenue();
        address padFactory = IPadFactoryMin(pad_).factory();
        bool sawPad;
        for (uint256 v; v < nv; v++) {
            address q = venues_[v].quoter;
            if (q == address(0)) revert BadVenue();
            // The factory is taken FROM the quoter, so an adapter pointed at PancakeSwap's
            // quoter can never be executing against Uniswap's pools, or the reverse.
            address f = IQuoterV2Min(q).factory();
            if (f == address(0)) revert BadVenue();
            for (uint256 j; j < v; j++) {
                if (address(_venues[j].factory) == f) revert BadVenue(); // one entry per venue
            }
            if (f == padFactory) sawPad = true;

            // Every tier ASKED of THAT venue's factory, never assumed and never shared. A
            // disabled tier cannot hold a pool, so carrying one would burn a `getPool` per
            // scan for ever; a duplicate would burn a whole quote. Both are deployment-time
            // typos and both stop here. This is also the check that catches the commonly
            // written BNB ladder 100/500/2500/3000/10000: Uniswap's BSC factory returns 0 for
            // 2500 and Pancake's returns 0 for 3000.
            uint24[] memory tiers = venues_[v].tiers;
            uint256 n = tiers.length;
            if (n == 0 || n > MAX_TIERS) revert BadTier(0);
            for (uint256 i; i < n; i++) {
                uint24 t = tiers[i];
                if (IUniswapV3Factory(f).feeAmountTickSpacing(t) == 0) revert BadTier(t);
                for (uint256 j; j < i; j++) {
                    if (tiers[j] == t) revert BadTier(t);
                }
            }
            _venues.push();
            Venue storage ven = _venues[v];
            ven.factory = IUniswapV3Factory(f);
            ven.quoter = IQuoterV2Min(q);
            for (uint256 i; i < n; i++) {
                ven.tiers.push(tiers[i]);
            }
        }
        // THE PAD'S OWN VENUE MUST BE ONE OF THEM. A launch's own pool lives on the factory
        // the pad builds on, and an adapter that cannot see it can never convert the token
        // side at all. Extra venues are additions to that, never a replacement for it.
        if (!sawPad) revert BadVenue();

        _payee = SENTINEL;

        // ── THE PROBE ───────────────────────────────────────────────────────────────
        // Price ONE real route, HERE, where a venue that does not answer costs nothing but a
        // failed deployment. It runs THIS CONTRACT'S OWN selection path end to end - factory
        // lookups on every venue, the tier loops, the gas cap, the partial-fill filter and the
        // quoter's revert-encoded return - and requires it to produce a non-zero number from
        // real liquidity. Leaving it unprobed pushes the discovery to the first live
        // conversion, where `RewardsVault` catches the revert and quietly degrades every
        // dividend to quote for ever.
        //
        // It also SEEDS the cache for that pair, so the probe is not thrown away and the first
        // conversion of the pad's own pairing asset has a route waiting for it.
        //
        // `_bestPool` reads `quoteGas`, an IMMUTABLE, from inside the constructor. That is
        // legal from solc 0.8.21 onward and this file is built at 0.8.35; it is called out
        // because on an older compiler the same code silently would not be, and a `quoteGas`
        // that read as zero here would give every candidate a zero-gas call, skip all of them,
        // and turn this probe into a deployment that always reverts. The fork suite deploying
        // successfully against the live pad is the standing check.
        if (probeIn_ == probeOut_ || probeAmount_ == 0) revert BadVenue();
        (Route memory r, uint256 probed) = _scan(probeIn_, probeOut_, probeAmount_);
        if (probed == 0) revert BadVenue();
        _routes[_key(probeIn_, probeOut_)] = r;
        // A hop asset that nothing routes through is a configuration error that would
        // otherwise never surface: the hop leg would simply never win, silently, and the
        // contract would behave exactly like a direct-only one.
        if (hop_ != address(0) && hop_ != probeIn_ && hop_ != probeOut_) {
            (, uint256 probedHop) = _scan(probeIn_, hop_, probeAmount_);
            if (probedHop == 0) revert BadVenue();
        }
    }

    // =====================================================================
    //                              CONVERSION
    // =====================================================================

    /// @inheritdoc IRewardSwapper
    /// @notice Convert `amountIn` of `tokenIn` (pre-approved to this router by the caller)
    /// into `tokenOut`, delivered to `recipient`.
    ///
    /// @dev THE HOT PATH, and the reason the rest of this file exists. `V2DividendRouter.buy`
    /// reaches here through `RewardsVault.fundHolders` on EVERY BUY, so what this function may
    /// cost is bounded by what an ordinary buyer's wallet will pay for, not by what a keeper
    /// calling `distribute()` once a day will. It therefore asks no factory and no quoter
    /// anything: the pools come from the cache, and the only thing read off-contract before
    /// the swap is each pool's own `slot0`.
    ///
    /// The self-heal is the one exception and it is gated on gas rather than on a role,
    /// because a role would need an owner and an owner is a thing to lose. A caller who brings
    /// enough gas to complete a full scan gets one; a caller who does not is never charged for
    /// a scan that could not finish. That gate has one consequence worth saying out loud:
    /// `eth_estimateGas` runs with the block's whole budget available, so the FIRST conversion
    /// after a route goes stale - by age, by size or by DRIFT - will both estimate and execute
    /// as a healing one, and cost a scan. That is what `script/keep-v3-route.mjs` exists to
    /// take off an ordinary buyer: a keeper polling `routeIsFresh` refreshes on a schedule, and
    /// then no buy ever pays for a scan.
    ///
    /// @return amountOut what `recipient` ACTUALLY received. Measured on their balance, never
    /// reported by a pool. `RewardsVault` re-measures this independently and trusts that, not
    /// this number - as it should, and as this contract assumes it will.
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps, address recipient)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        if (slippageBps > 10000) revert BadSlippage();
        if (amountIn == 0) revert ZeroAmount();
        // int256 is what a v3 pool takes for `amountSpecified`. Refused here rather than left
        // to wrap into a negative (an EXACT-OUTPUT swap, which would drain this router of
        // whatever it holds) and be caught downstream by the exact-fill check.
        if (amountIn > uint256(type(int256).max)) revert AmountTooLarge();
        if (tokenIn == tokenOut) revert NoRoute();
        // This contract has no sweep, so anything delivered to it is gone. `address(0)` is
        // refused for the same reason and because many ERC-20s accept it.
        if (recipient == address(0) || recipient == address(this)) revert BadRecipient();

        // MEASURED, not requested. A fee-on-transfer input delivers less than `amountIn`, and
        // every number after this line has to be a number this router can actually pay to a
        // pool.
        uint256 held = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 received = IERC20(tokenIn).balanceOf(address(this)) - held;
        if (received == 0) revert ZeroAmount();

        Route memory r = _fresh(tokenIn, tokenOut, received);
        if (r.poolA == address(0)) revert NoRoute();
        // A recipient that is one of the pools on our own route would be paid by the pool and
        // then measured against a balance the swap itself moves. Refused rather than
        // mismeasured.
        if (recipient == r.poolA || recipient == r.poolB) revert BadRecipient();

        // ── THE BOUND ───────────────────────────────────────────────────────────────
        // ANCHORED AT THE PRICE THE SCAN CHOSE, never at the live one. `sqrtA`/`sqrtB` are
        // storage written by a scan; `slot0` is whatever the last caller in this block left
        // behind. Deriving `minOut` from the second is deriving the bound from the thing being
        // bounded, and the file note carries the 1,719 bps that costs. The live price is still
        // READ, for one purpose only: to refuse outright a pool that has moved further than
        // this deployment said it would ever trade against.
        uint256 expected;
        {
            _requireNoDrift(IV3PoolMin(r.poolA).slot0(), r.sqrtA);
            expected = _spotOut(received, r.feeA, r.zeroA, r.sqrtA);
            if (r.poolB != address(0)) {
                _requireNoDrift(IV3PoolMin(r.poolB).slot0(), r.sqrtB);
                expected = _spotOut(expected, r.feeB, r.zeroB, r.sqrtB);
            }
        }
        uint256 minOut = (expected * (10000 - slippageBps)) / 10000;

        uint256 before = IERC20(tokenOut).balanceOf(recipient);
        if (r.poolB == address(0)) {
            _exactIn(r.poolA, tokenIn, received, r.zeroA, recipient);
        } else {
            // The intermediate lands HERE and is RE-MEASURED, because a hop asset that
            // delivers MORE than the first pool reported sending would otherwise leave the
            // surplus in a contract with no sweep, for ever. See `_exactIn`'s note, which also
            // corrects what an earlier version of it claimed. Fully consumed by leg two
            // (`_exactIn` is all-or-nothing), so nothing can be left behind.
            uint256 midBefore = IERC20(hop).balanceOf(address(this));
            _exactIn(r.poolA, tokenIn, received, r.zeroA, address(this));
            uint256 mid = IERC20(hop).balanceOf(address(this)) - midBefore;
            if (mid == 0) revert NoRoute();
            _exactIn(r.poolB, hop, mid, r.zeroB, recipient);
        }
        // ON THE RECIPIENT. The single most repeated defect in this repo's history is a
        // slippage bound checked against what a pool said it sent; this line is the fix.
        amountOut = IERC20(tokenOut).balanceOf(recipient) - before;
        if (amountOut < minOut) revert InsufficientOutput();
        emit Converted(tokenIn, tokenOut, recipient, received, amountOut, minOut);
    }

    // =====================================================================
    //                          ROUTE CACHE
    // =====================================================================

    /// @notice Re-measure the best route for `tokenIn -> tokenOut` at `amountIn` and store it.
    /// PERMISSIONLESS, because it cannot install anything but the winner of the scan it just
    /// ran, and because a route nobody may refresh is a route that decays with nobody able to
    /// stop it. See the contract note for the whole trust argument.
    /// @dev A STARVED SCAN REVERTS here. Installing the best of the candidates that happened
    /// to be affordable would be exactly the silent downgrade this file exists to remove.
    function refreshRoute(address tokenIn, address tokenOut, uint256 amountIn)
        external
        nonReentrant
        returns (uint256 quoted)
    {
        if (tokenIn == tokenOut || amountIn == 0) revert NoRoute();
        if (amountIn > uint256(type(int256).max)) revert AmountTooLarge();
        Route memory r;
        (r, quoted) = _scan(tokenIn, tokenOut, amountIn);
        if (quoted == 0) revert NoRoute();
        _routes[_key(tokenIn, tokenOut)] = r;
        emit RouteRefreshed(tokenIn, tokenOut, r.poolA, r.poolB, r.venueA, r.venueB, r.refSize, quoted);
    }

    /// @notice The self-heal, reachable ONLY from `swap` and only as an external call to this
    /// same contract.
    /// @dev The external hop is the point, not an accident: it puts the scan in its own frame,
    /// so a scan that runs out of gas or hits a hostile pool reverts ITS OWN storage write and
    /// nothing else, and `swap` carries on with whatever route it already had. Written as a
    /// public function with a self check rather than a `delegatecall` or an assembly call
    /// because that is the shape a reader can verify.
    function healRoute(address tokenIn, address tokenOut, uint256 amountIn) external {
        if (msg.sender != address(this)) revert NotSelf();
        (Route memory r, uint256 quoted) = _scan(tokenIn, tokenOut, amountIn);
        if (quoted == 0) revert NoRoute();
        _routes[_key(tokenIn, tokenOut)] = r;
        emit RouteRefreshed(tokenIn, tokenOut, r.poolA, r.poolB, r.venueA, r.venueB, r.refSize, quoted);
    }

    /// @notice The cached route for a pair, exactly as `swap` would use it.
    function routeOf(address tokenIn, address tokenOut) external view returns (Route memory) {
        return _routes[_key(tokenIn, tokenOut)];
    }

    /// @notice Is the cached route still one `swap` will use without wanting to re-measure?
    /// @dev A UI or a keeper reads this to decide whether to call `refreshRoute` rather than
    /// leaving the re-measurement to whichever buyer happens to arrive with the gas. It answers
    /// on all three staleness clauses - age, size and DRIFT - so a keeper polling it is exactly
    /// the thing that keeps a volatile pair's bound tight; `script/keep-v3-route.mjs` is one.
    function routeIsFresh(address tokenIn, address tokenOut, uint256 amountIn) external view returns (bool) {
        return _isFresh(_routes[_key(tokenIn, tokenOut)], amountIn);
    }

    /// @notice The gas a full scan for one pair wants, and therefore the gas a caller must
    /// bring before `swap` will re-measure anything. A number, not a promise: it is built from
    /// a measured per-candidate cost and the candidate count, and a pathological pool can still
    /// exceed it - in which case the self-heal fails in its own frame and changes nothing.
    ///
    /// IT HAS TO BE AN OVER-ESTIMATE AND NOT AN AVERAGE, which is what `QUOTE_COST_ESTIMATE`'s
    /// note is about. A floor set too high costs a heal that waits for a better-funded caller;
    /// a floor set too low costs every caller in the window between the two a full scan's worth
    /// of gas for a scan that cannot finish, and leaves the route stale afterwards.
    function scanFloor() public view returns (uint256) {
        uint256 candidates;
        for (uint256 v; v < _venues.length; v++) {
            candidates += _venues[v].tiers.length;
        }
        // Three pairs are priced when a hop is configured: direct, in -> hop, hop -> out.
        return candidates * (hop == address(0) ? 1 : 3) * QUOTE_COST_ESTIMATE;
    }

    /// @dev The cached route, re-measured first if it is missing, aged out, sized wrong or
    /// DRIFTED - and the caller brought enough gas to finish a scan.
    function _fresh(address tokenIn, address tokenOut, uint256 amountIn) private returns (Route memory r) {
        bytes32 k = _key(tokenIn, tokenOut);
        r = _routes[k];
        if (_isFresh(r, amountIn)) return r;
        if (gasleft() < scanFloor() + EXEC_RESERVE) return r; // stale but real, or empty
        // Capped so the scan cannot eat the conversion's own gas, and caught so a scan that
        // fails leaves the incumbent route exactly where it was.
        try this.healRoute{gas: gasleft() - EXEC_RESERVE}(tokenIn, tokenOut, amountIn) {
            r = _routes[k];
        } catch {}
    }

    function _isFresh(Route memory r, uint256 amountIn) private view returns (bool) {
        if (r.poolA == address(0)) return false;
        if (block.timestamp > uint256(r.chosenAt) + maxRouteAge) return false;
        // `refSize` is a uint96, so the left product cannot overflow; the right comparison is
        // written as a division because `amountIn` is only capped at `int256.max` and
        // multiplying THAT by 64 would revert on the arithmetic rather than answer the
        // question.
        uint256 ref = r.refSize;
        if (amountIn > ref * SIZE_BAND) return false;
        if (ref / SIZE_BAND > amountIn) return false;
        // DRIFT, and this is the clause that makes the bound above survive contact with a
        // volatile pair. A route whose pool has been re-priced since the scan is no longer the
        // route that scan measured - it may not even be the winner any more - so it is stale
        // in exactly the sense age and size are stale, and the same self-heal answers it.
        // Costs two `slot0` staticcalls on the hot path, against the millions a scan costs and
        // the 2,100 the swap was about to pay for the same words anyway.
        if (_moved(r.poolA, r.sqrtA)) return false;
        if (r.poolB != address(0) && _moved(r.poolB, r.sqrtB)) return false;
        return true;
    }

    /// @dev Has this pool been re-priced by more than `RESCAN_DRIFT_BPS` since it was chosen?
    /// Cross-multiplied, symmetric, and in sqrt space, exactly like `_requireNoDrift`; a pool
    /// that reports no price at all counts as moved, because a route through it is not one any
    /// scan would return.
    function _moved(address pool, uint160 chosen) private view returns (bool) {
        uint256 live = IV3PoolMin(pool).slot0();
        if (live == 0 || chosen == 0) return true;
        uint256 d = RESCAN_DRIFT_BPS;
        return live * 10000 > uint256(chosen) * (10000 + d) || live * (10000 + d) < uint256(chosen) * 10000;
    }

    function _key(address a, address b) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(a, b));
    }

    // =====================================================================
    //                              VIEWS
    // =====================================================================

    /// @notice The route a scan would pick right now, and the venue's own quote for it.
    ///
    /// NOT `view`, and it cannot be: a v3 quoter prices by simulating a real swap. Call it
    /// with `eth_call`, exactly as one calls the quoter itself. A UI showing a creator what
    /// their dividend conversion will cost should read this and not a spot price, because on a
    /// concentrated-liquidity venue a spot price is the cost of an infinitesimal trade and the
    /// cost of a real one is a different number entirely.
    /// @dev Writes nothing. `refreshRoute` is the one that installs.
    function previewRoute(address tokenIn, address tokenOut, uint256 amountIn)
        external
        returns (address poolA, address poolB, uint24 feeA, uint24 feeB, uint256 amountOut)
    {
        if (tokenIn == tokenOut || amountIn == 0) revert NoRoute();
        (Route memory r, uint256 out) = _scan(tokenIn, tokenOut, amountIn);
        return (r.poolA, r.poolB, r.feeA, r.feeB, out);
    }

    /// @notice What `swap` would require of a conversion right now: the output implied by the
    /// price the CACHED route was chosen at, and the bound that would be applied to it.
    /// Reverts exactly where `swap` would - no route, or a pool that has drifted past
    /// `maxDriftBps`.
    /// @dev Deliberately the same two lines as `swap`'s own bound, anchor included. A preview
    /// that read the live price while `swap` read the chosen one would disagree with it
    /// precisely when somebody was moving a pool, which is the one moment it is consulted.
    function previewBound(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps)
        external
        view
        returns (uint256 expected, uint256 minOut)
    {
        Route memory r = _routes[_key(tokenIn, tokenOut)];
        if (r.poolA == address(0)) revert NoRoute();
        if (slippageBps > 10000) revert BadSlippage();
        _requireNoDrift(IV3PoolMin(r.poolA).slot0(), r.sqrtA);
        expected = _spotOut(amountIn, r.feeA, r.zeroA, r.sqrtA);
        if (r.poolB != address(0)) {
            _requireNoDrift(IV3PoolMin(r.poolB).slot0(), r.sqrtB);
            expected = _spotOut(expected, r.feeB, r.zeroB, r.sqrtB);
        }
        minOut = (expected * (10000 - slippageBps)) / 10000;
    }

    function venueCount() external view returns (uint256) {
        return _venues.length;
    }

    /// @notice One venue, whole. The generated getter cannot return the nested tier array.
    function venueAt(uint256 i) external view returns (address factory, address quoter, uint24[] memory tiers) {
        Venue storage v = _venues[i];
        return (address(v.factory), address(v.quoter), v.tiers);
    }

    // =====================================================================
    //                             ROUTE SELECTION
    // =====================================================================

    /// @dev Direct against hopped, both priced across every venue, the larger measured output
    /// wins.
    ///
    /// WHY BOTH ARE ALWAYS PRICED, rather than "direct if a pool exists, else hop" as the v2
    /// adapter does. Because on v3 a direct pool existing says nothing about it being usable:
    /// the WBNB/NVDAB 3000 pool exists with zero liquidity, and every Uniswap NVDAon pool
    /// exists with zero liquidity. This repo has already paid for the other rule once -
    /// `UniV2RewardSwapper._amountOut` documents 5 bps left behind on every conversion by a
    /// fee assumed instead of asked - and a route assumed instead of measured is the same
    /// mistake with three more zeroes on it.
    ///
    /// THE GREEDY DECOMPOSITION IS EXACT, not a heuristic. The two legs are different pools,
    /// so leg one's choice cannot change leg two's book; and a v3 exact-input output is
    /// monotonically non-decreasing in its input. So the tier that maximises the intermediate
    /// also maximises the final amount, and picking each leg's best independently is picking
    /// the best hopped route.
    function _scan(address tokenIn, address tokenOut, uint256 amountIn)
        private
        returns (Route memory r, uint256 amountOut)
    {
        (r.venueA, r.poolA, r.feeA, r.zeroA, r.sqrtA, amountOut) = _bestPool(tokenIn, tokenOut, amountIn);

        address h = hop;
        if (h != address(0) && h != tokenIn && h != tokenOut) {
            (uint8 v1, address p1, uint24 f1, bool z1, uint160 s1, uint256 mid) = _bestPool(tokenIn, h, amountIn);
            if (mid != 0) {
                (uint8 v2, address p2, uint24 f2, bool z2, uint160 s2, uint256 out2) = _bestPool(h, tokenOut, mid);
                // STRICTLY greater, and the tie is not a style question. `out2 == 0` means leg
                // two priced nothing, which for a pair with no direct pool either is the tie
                // `0 >= 0`: relaxing this installs leg ONE - a `tokenIn -> hop` pool - as the
                // whole route for `tokenIn -> tokenOut`, and reports it out of `previewRoute`
                // as the route to an asset it does not touch.
                // `test_a_leg_one_that_prices_alone_is_not_a_route_to_the_far_asset` pins it.
                if (out2 > amountOut) {
                    amountOut = out2;
                    r.venueA = v1;
                    r.poolA = p1;
                    r.feeA = f1;
                    r.zeroA = z1;
                    r.sqrtA = s1;
                    r.venueB = v2;
                    r.poolB = p2;
                    r.feeB = f2;
                    r.zeroB = z2;
                    r.sqrtB = s2;
                }
            }
        }
        r.chosenAt = uint40(block.timestamp);
        r.refSize = amountIn > type(uint96).max ? type(uint96).max : uint96(amountIn);
    }

    /// @dev The best pool for one leg, chosen by pricing the CALLER'S OWN SIZE on every
    /// enabled tier of every venue that has one. Returns a zero pool and a zero quote when
    /// nothing prices, never a revert: an unrouteable asset has to reach `RewardsVault` as a
    /// failed conversion so it pays that round in quote, not as an exception nobody handles.
    ///
    /// THREE THINGS EACH CANDIDATE HAS TO SURVIVE, and each of them was observed on the fork:
    ///
    ///  1. NO POOL. `getPool` is ASKED of that venue's own factory, never derived from the
    ///     CREATE2 formula, whose init-code hash differs between v3 deployments and would be
    ///     flatly wrong for PancakeSwap, which deploys pools from a separate deployer
    ///     contract. The factory's mapping is the definition of which pools exist, nobody but
    ///     the factory can write it, and that is also what makes the address it returns safe
    ///     to authorise in a swap callback and to cache.
    ///
    ///  2. A QUOTE THAT REVERTS. An uninitialised pool, and an initialised one holding zero
    ///     liquidity, both revert inside the quoter - the second as a bare "Unexpected error"
    ///     from the quoter's own revert parser, because the pool gave it nothing to parse. All
    ///     four Uniswap NVDAon pools do exactly that. Caught and skipped, per candidate: one
    ///     dead pool must not cost a creator the tier next to it or the venue next to it.
    ///
    ///  3. A PARTIAL FILL DRESSED AS A GOOD PRICE. A v3 swap that runs out of book does not
    ///     fail; it stops at the price limit, consumes part of the input and reports the
    ///     output for that part. Taken at face value, a nearly-empty pool therefore quotes a
    ///     small number that can still WIN if every other candidate is worse, and `_exactIn`
    ///     then reverts on it. `sqrtPriceX96After` landing exactly on the extreme limit is the
    ///     venue's own statement that the book ended, so that candidate is dropped here, where
    ///     another one can still win, instead of reverting the conversion later.
    ///
    /// GAS. Each surviving candidate costs a real simulated swap. The call is CAPPED
    /// (`quoteGas`) so a pool with pathological tick data costs one skipped candidate rather
    /// than the whole scan, and the cap is checked to have been HONOURED before the call:
    /// under EIP-150 a callee receives at most 63/64 of what remains, so without this check a
    /// caller supplying thin gas would have good candidates "fail to price" and silently take
    /// a worse one. A silent downgrade is the failure mode this file exists to remove, so a
    /// starved scan reverts instead.
    function _bestPool(address a, address b, uint256 amountIn)
        private
        returns (uint8 venue, address pool, uint24 fee, bool zeroForOne, uint160 sqrtP, uint256 out)
    {
        uint256 budget = quoteGas;
        uint256 nv = _venues.length;
        for (uint256 v; v < nv; v++) {
            Venue storage ven = _venues[v];
            IUniswapV3Factory f = ven.factory;
            IQuoterV2Min q = ven.quoter;
            uint256 nt = ven.tiers.length;
            for (uint256 i; i < nt; i++) {
                uint24 t = ven.tiers[i];
                address p = f.getPool(a, b, t);
                if (p == address(0)) continue;
                if (gasleft() < budget + budget / 63 + QUOTE_GAS_FLOOR) revert InsufficientGas();
                uint256 got = _quote(q, a, b, amountIn, t, p, budget);
                if (got <= out) continue;
                out = got;
                venue = uint8(v);
                pool = p;
                fee = t;
                // Asked of the pool rather than derived from `a < b`. The factory does sort
                // its tokens, so the two agree; this repo asks anyway, and this is the answer
                // `swap` will later reuse from the cache instead of asking again.
                zeroForOne = IV3PoolMin(p).token0() == a;
                sqrtP = IV3PoolMin(p).slot0();
            }
        }
    }

    /// @dev One capped candidate quote, filtered for the truncated fill. Split out of
    /// `_bestPool` so the loop above stays inside the stack: a `try` with four return values
    /// and a struct argument is expensive in stack slots, and the failure mode is a compiler
    /// error in exactly one profile rather than a test.
    function _quote(IQuoterV2Min q, address a, address b, uint256 amountIn, uint24 t, address p, uint256 budget)
        private
        returns (uint256)
    {
        // `sqrtPriceLimitX96: 0` makes the quoter substitute the extreme limit for the
        // direction, which is the same limit `_exactIn` passes. Quote and execution are then
        // the same swap.
        try q.quoteExactInputSingle{gas: budget}(
            IQuoterV2Min.QuoteExactInputSingleParams({
                tokenIn: a,
                tokenOut: b,
                amountIn: amountIn,
                fee: t,
                sqrtPriceLimitX96: 0
            })
        ) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32, uint256) {
            bool zeroForOne = IV3PoolMin(p).token0() == a;
            if (sqrtPriceX96After == (zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1)) return 0;
            return amountOut;
        } catch {
            return 0;
        }
    }

    // =====================================================================
    //                             PRICING
    // =====================================================================

    /// @dev What one leg would return AT SPOT, net of the pool's fee. The bound's reference,
    /// and the reason a conversion no longer needs a quoter.
    ///
    /// WHY THIS IS AN UPPER BOUND AND NOT AN ESTIMATE. A v3 exact-input swap takes its fee off
    /// the input and then walks the book: the first infinitesimal unit trades at exactly the
    /// current price and every unit after it trades at a worse one, because the swap itself
    /// moves the price against the trader. So `amountIn * (1 - fee) * spot` is a quantity no
    /// fill can exceed, whatever the tick data does, and requiring the fill to land within
    /// `slippageBps` of it is a bound on price impact plus whatever the output token skims on
    /// delivery. That is a weaker statement than the exact quote it replaces, and it is the
    /// one that can be made for 2,100 gas instead of 1,547,001.
    ///
    /// Both `mulDiv`s floor, so the result is at most a couple of wei UNDER the true spot
    /// value, which loosens the bound rather than tightening it. `Math.mulDiv` reverts if the
    /// intermediate does not fit 256 bits; that needs an `amountIn` orders of magnitude beyond
    /// any conversion (the input is already capped at `int256.max`) and reverting is the right
    /// answer for it.
    function _spotOut(uint256 amountIn, uint24 fee, bool zeroForOne, uint160 sqrtP) private pure returns (uint256) {
        if (sqrtP == 0) revert NoRoute();
        uint256 net = Math.mulDiv(amountIn, 1e6 - fee, 1e6);
        // price of token1 in token0 is (sqrtP / 2**96)**2, applied in two steps because
        // sqrtP**2 does not fit in 256 bits.
        return zeroForOne
            ? Math.mulDiv(Math.mulDiv(net, sqrtP, Q96), sqrtP, Q96)
            : Math.mulDiv(Math.mulDiv(net, Q96, sqrtP), Q96, sqrtP);
    }

    /// @dev Has this pool's price moved more since the scan chose it than the deployment said
    /// it would tolerate?
    ///
    /// This is the check that separates a stale route from a poisoned one. A cached pool
    /// address cannot be swapped for an attacker's contract (the factory's mapping is
    /// write-once), so the only thing an attacker can change between the scan and the swap is
    /// the pool's PRICE - and if they may change it without limit, a route that honestly won
    /// its scan can be turned into one that pays a fraction of the market. Bounding the move
    /// against the price the pool had when it was chosen costs one storage read.
    ///
    /// The band is on the SQUARE ROOT of the price, symmetric, and enforced by cross
    /// multiplication so there is no division and no intermediate overflow: both operands are
    /// uint160 and the products fit 256 bits with room to spare.
    function _requireNoDrift(uint160 live, uint160 chosen) private view {
        if (live == 0 || chosen == 0) revert NoRoute();
        uint256 d = maxDriftBps;
        if (uint256(live) * 10000 > uint256(chosen) * (10000 + d)) revert RouteDrifted();
        if (uint256(live) * (10000 + d) < uint256(chosen) * 10000) revert RouteDrifted();
    }

    // =====================================================================
    //                             EXECUTION
    // =====================================================================

    /// @dev One exact-input hop, driven straight against the pool the cache named.
    ///
    /// NOT through `ISwapRouter.exactInputSingle`, which would be shorter. Three reasons, in
    /// the order they matter: the periphery's `amountOutMinimum` is checked against the
    /// POOL-REPORTED output and is therefore the exact bound this contract exists not to use;
    /// it would need an allowance over an asset this router is holding on the vault's behalf;
    /// and SwapRouter/SwapRouter02/PancakeSwap's SmartRouter are different contracts at
    /// different addresses with different signatures across deployments, so naming one is
    /// naming a fork - which for a multi-venue router would mean naming several. Driving the
    /// pool needs none of them, and the pool is the only thing that actually holds the money.
    ///
    /// ALL OR NOTHING. A v3 swap that runs out of book stops at the price limit, consumes part
    /// of the input and reports it. This router is stateless and has no sweep, so whatever the
    /// pool declined would stay here for ever - and worse, the VAULT has already measured that
    /// amount as spent and would book holder entitlements against money that no longer exists
    /// anywhere reachable. `_bestPool` already declines such a pool; this is the backstop that
    /// makes the property true rather than likely.
    ///
    /// WHY LEG TWO IS PAID A RE-MEASURED BALANCE AND NOT LEG ONE'S REPORTED OUTPUT, and a
    /// correction to what an earlier version of this comment claimed.
    ///
    /// IT IS NOT FOR A FEE-ON-TRANSFER HOP. That was the stated reason and it is false, which
    /// a test now pins down rather than a comment asserting it: a v3 pool settles its input
    /// with `balanceBefore + amountIn <= balanceAfter`, so an intermediate that skims on
    /// transfer cannot be the INPUT to leg two at all. Whatever number leg two is handed, the
    /// payment inside the callback arrives short and the pool refuses it ("IIA"). The
    /// re-measurement does not save that case and nothing in this contract could.
    /// `test_a_fee_on_transfer_hop_cannot_be_the_input_to_leg_two` is the proof.
    ///
    /// WHAT IT IS FOR is the other direction, which a pool DOES accept: an intermediate that
    /// delivers MORE than the pool reported sending. Rebasing and reflection tokens do exactly
    /// that, and so does anyone who transfers the hop asset to this router mid-transaction.
    /// This router is stateless and has NO SWEEP, so any surplus leg two was not told about
    /// stays here for ever, unreachable by anybody. Re-measuring consumes whatever actually
    /// arrived, so the router ends every conversion holding nothing.
    /// `test_a_hop_that_delivers_more_than_it_reported_is_fully_consumed` is that difference,
    /// and the mutation that replaces the re-measurement with leg one's returned output fails
    /// it on the router's own leftover balance.
    function _exactIn(address pool, address input, uint256 amountIn, bool zeroForOne, address to)
        private
        returns (uint256 out)
    {
        // Checked HERE and not only on the caller's argument, because leg two's input is a
        // MEASURED balance delta: a hop asset that mints on transfer could hand us more than
        // we were quoted, and a wrapped cast would turn this into an EXACT-OUTPUT swap, which
        // asks the pool to take whatever this router is holding.
        if (amountIn > uint256(type(int256).max)) revert AmountTooLarge();
        // Authorise exactly this pool, for exactly this call. See `_payee`.
        _payee = pool;
        (int256 a0, int256 a1) = IV3PoolMin(pool).swap(
            to, zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, abi.encode(input)
        );
        _payee = SENTINEL;
        // Deltas are signed from the pool's side: the leg we pay is positive.
        if (uint256(zeroForOne ? a0 : a1) != amountIn) revert PartialFill();
        out = uint256(-(zeroForOne ? a1 : a0));
    }

    /// @notice Pay the pool for the swap it is in the middle of executing.
    /// @dev `data` carries only which asset we owe, and it is OUR data: this entry point is
    /// reachable only while `_payee` names a pool we are mid-swap with, which is a window that
    /// exists only inside `_exactIn`. Outside it the slot holds `SENTINEL`, an address with no
    /// code, so no caller can match it.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external override {
        _paySwap(amount0Delta, amount1Delta, data);
    }

    /// @notice The same callback under the name PANCAKESWAP V3 POOLS CALL.
    /// @dev Not a courtesy: a Pancake v3 pool calls `pancakeV3SwapCallback` and nothing else,
    /// so a router carrying only Uniswap's name reverts inside every Pancake swap it starts -
    /// which on BNB Chain is the only way to reach six of the ten curated payout assets. Both
    /// entry points are guarded by the same `_payee` slot, and the slot names ONE pool for the
    /// duration of ONE swap, so having two doors does not widen anything: whichever door the
    /// in-flight pool knocks on, every other caller fails the same comparison.
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external override {
        _paySwap(amount0Delta, amount1Delta, data);
    }

    function _paySwap(int256 amount0Delta, int256 amount1Delta, bytes calldata data) private {
        if (msg.sender != _payee) revert BadCallback();
        address input = abi.decode(data, (address));
        uint256 owed = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        IERC20(input).safeTransfer(msg.sender, owed);
    }
}
