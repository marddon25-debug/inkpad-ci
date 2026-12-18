// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "./interfaces/IUniswapV3.sol";
import {TickMath} from "./libraries/TickMath.sol";
import {LiquidityMath} from "./libraries/LiquidityMath.sol";

/// @title PoolSnapper
/// @notice The Launchpad's graduation-venue picker, swap callback, sqrt-price encoder and
/// position sizing. All of it is here rather than inline for one reason: the Launchpad is
/// the contract pressed against EIP-170, and none of this touches its funds or its state.
///
/// Any of this exists because a v3 pool that has been initialized but never funded has a
/// FREELY pushable spot price: with zero liquidity every swap step moves the price to the
/// caller's limit while computing amountIn = amountOut = 0, so the swap owes nothing. The
/// Launchpad opens its graduation pool at launch and only mints into it at graduation,
/// which leaves that whole window open. Minting at a tampered price would misprice the
/// locked LP, and a check-and-revert is worse than useless: the nudge and the graduating
/// buy are separate txs, so a griefer front-runs every graduating buy forever.
///
/// Snapping the price back in the SAME tx as the mint closes that window, but on its own
/// it opens a worse one, because paying to cross parked liquidity is NOT the free lunch an
/// earlier version of this comment claimed. Each wei does cross on the favourable side of
/// the graduation price - but "favourable versus gradSqrt" is not the counterparty's
/// alternative. Theirs is selling into the pool we are about to mint, which walks the
/// price down as they go, and a swap that stops dead at gradSqrt fills their whole stack
/// at gradSqrt with no slippage at all. A/B measured on an identical 49M-token stack: dump
/// into the finished LP, 1.5705 base; park it in the snap's path, 1.9507 base. The 0.3802
/// difference was a repeatable, invisible 4.75% tax on every graduation, paid by the
/// holders whose LP ended that much thinner.
///
/// So the fill is bounded twice over. `pickVenue` refuses to be a forced buyer at all when
/// any candidate fee tier is still clean, which turns "park a stack in the one pool" into
/// "hold the launch tier and every tier above it hostile at once, and get nothing for it if
/// we can still afford one of them". And what does get filled is capped at
/// Launchpad.SNAP_CAP_BPS of the launch's own money, which is small precisely because the
/// leak grows as its SQUARE.
///
/// Bounded is not zero, and the residual is a measured number rather than a hope. A park
/// sized exactly AT the cap is still filled, still with no slippage, and still beats
/// dumping the same stack: 0.006536132686249545 base on an 8-base raise, 0.0817% of it,
/// repeatable per launch. It takes 300,407 gas of attack-only work (nudge and park in,
/// burn and collect out), so it breaks even at 21 gwei and clears a profit under that on
/// L1 and at every gas price an L2 charges. Nothing in the venue walk touches that number
/// - the walk is what happens when a park is too big to fill, and this is the largest park
/// that is not - and the only knob that moves it is SNAP_CAP_BPS, where it is already
/// priced at b^2/(1+b). It is accepted, not closed.
///
/// Trust surface: `pickVenue` is callable only by the Launchpad that deployed this and
/// `snap` only by the pad or by pickVenue's own try/catch (a permissionless one would be a
/// lever on the pad's standing base allowance), it holds no funds of its own between calls,
/// and the callback pays only the pool it is mid-swap with, only up to the budget the pad
/// set for that one snap, summed across every callback that snap makes.
contract PoolSnapper is IUniswapV3SwapCallback {
    using SafeERC20 for IERC20;

    /// Only the Launchpad may drive a snap.
    error NotPad();
    /// Every candidate fee tier was parked hostile beyond the budget. Nothing was spent:
    /// each attempt is its own external call and a failed one unwinds itself.
    error NoVenue();
    /// Something other than the pool this contract is mid-swap with tried to be paid.
    /// At rest that is EVERY caller, which is what keeps the pad's allowance inert.
    error NotSwapping();
    /// A swap step wanted more than this snap has left of the budget the pad authorised, or
    /// wanted it in the asset the other side's budget was for.
    error Owed();
    /// The pool did not land exactly on the target: the budget ran out inside somebody's
    /// parked position before the price got home. Reverting here is what keeps graduation
    /// deterministic, and it costs the launch nothing because the whole tx unwinds.
    error NotSnapped();
    error BadReserves();
    error SqrtOverflow();

    /// The Launchpad, captured at construction (it deploys us from its own constructor).
    address public immutable pad;

    // Live only for the duration of one `snap`. Zero at rest, which is what makes the
    // callback unreachable from outside a snap: no pool can match `address(0)`.
    address private swapPool;
    // What is LEFT of this snap's budget, not what one callback may take. A pool that calls
    // back N times against a per-call ceiling settles N budgets; measured at 5 ether against
    // a 1 ether budget before this was a running total.
    uint256 private swapLeft;

    // Candidate graduation venues, packed 24 bits each, ASCENDING. They are the canonical
    // Uniswap fee tiers including the one a launch normally opens on: a candidate whose fee
    // equals the launch tier IS `preferred`, already tried as i == 0, and filtering by fee
    // rather than by hardcoding "every tier except ours" is what keeps this list correct if
    // the pad's FEE_TIER ever moves. 100 postdates some deployed factories, so an unlisted
    // tier is skipped rather than created (see pickVenue).
    //
    // The walk never moves DOWN in fee, and that is arithmetic, not taste. Which fallback a
    // launch lands on is chosen by whoever paid to deny it the tier it wanted, so the only
    // question that matters is what the move pays THEM. A park too big to cross is handed
    // back untouched, so their whole position ends up exiting through the venue their own
    // grief selected, and the fee on that exit is the entire P&L of the move:
    //     edge = (launchFee - fallbackFee) x their exit proceeds
    // Ordered 0.05% first, as this list was, one park on the 0.3% tier moved the 49M-token
    // stack onto 0.05% and paid +0.003163412271231552 base for it (measured A/B, and the
    // same edge is available to every later seller in the token). Ordered upward it is the
    // same formula with the sign flipped: the identical park now moves that stack onto 1%
    // and COSTS 0.008874145972276492 base, which lands in the pool as fees. The griefer
    // went from being paid 0.040% of the raise to paying 0.111% of it, to a counterparty
    // that is the LP they were trying to rob.
    //
    // The permanent half is worse than the one-off and is what actually settles this. A
    // demotion to 0.05% cuts the fee income of the locked LP - creator take, holder
    // dividends, all of it - by 83% on ALL FUTURE VOLUME, which is unbounded next to the
    // ~0.0065 base one-off the SNAP_CAP_BPS cap was tuned against. Forcing that outcome
    // cost one park. So the low tiers were never venues worth having: reaching them is
    // cheap for an attacker, and holding them costs the attacker nothing that the LP does
    // not lose many times over.
    //
    // What refusing them costs is stated in pickVenue, because it is not free: with fewer
    // candidates a launch is blocked by fewer simultaneous parks. That trade is taken on
    // purpose. A block is reversible by anyone, at a price the cap sets; a 0.05% pool is
    // reversible by nobody, ever.
    //
    // It cannot cut the list to nothing, either, which is the one way this could have been
    // a false economy. The v3 factory enables 500/3000/10000 in its own CONSTRUCTOR, so on
    // any factory where the pad's 0.3% launch tier exists at all - it has to, or the pad
    // could not open its launch pool - the 1% fallback exists too. The floor is two venues,
    // never one, without depending on governance having enabled anything.
    uint256 private constant CANDIDATE_FEES = 100 | (500 << 24) | (3000 << 48) | (10000 << 72);
    uint256 private constant CANDIDATE_COUNT = 4;

    constructor() {
        pad = msg.sender;
    }

    /// @notice Pick the pool a graduating launch mints into and leave its price EXACTLY on
    /// `target`. Tries `preferred` (the pool the pad opened at launch) first, then the
    /// DEARER fee tiers in ascending order, and returns the first venue it can put on
    /// `target` - free if that venue is clean, otherwise by snapping it within budget.
    /// @return pool the venue; the caller must record it, because it is no longer
    /// derivable from (token, quote, FEE_TIER).
    /// @return quoteDelta the SIGNED change in the pad's `quote` balance across the whole
    /// walk (0 unless a venue had to be snapped).
    ///
    /// @dev The order is what makes this cheap. An untampered launch matches on the first
    /// candidate after a single slot0 read, so the normal path pays a staticcall and
    /// nothing else; the deploy-a-pool branch and the extra tiers only ever run for a
    /// launch somebody spent money trying to brick.
    ///
    /// Two states end the walk for free, and the difference matters. A pool already ON
    /// `target` is clean by observation. A pool that is UNINITIALIZED is clean by
    /// construction: v3 refuses a mint before initialize, so a pool opened here provably
    /// carries nobody's position, and it is opened, priced and minted into inside one
    /// transaction, which leaves no window to park in.
    ///
    /// What this costs, measured, since a comment must not claim a deterrent the
    /// arithmetic does not support. Blocking a launch outright means holding EVERY
    /// candidate over-budget at the same time. The minimum park is 6,028,686 tokens (the
    /// cap plus rounding, bisected), so on a canonical factory - the 0.3% launch tier plus
    /// 1% - a block is two parks and 0.024655613360470607 base of curve-bought ammunition,
    /// 0.308% of the 8-base raise. Keeping the low tiers as a last resort would have made
    /// it three parks (0.037210487227488614 base, 0.465%) or four where the 0.01% tier is
    /// enabled (0.049920480558931647 base, 0.624%). NONE of those is a deterrent: the
    /// ammunition is bought at the bottom of the curve and comes back the moment the parks
    /// are unwound, so it is a capital lock-up and some gas, not a loss. Refusing the low
    /// tiers therefore made blocking 34% cheaper here, and half as cheap again where the
    /// 0.01% tier is enabled, while buying nothing that was protecting anything - what those
    /// venues actually priced was the permanent 0.05% demotion, at one more cheap park (see
    /// CANDIDATE_FEES).
    ///
    /// The block that is left does not self-heal: the parks hold it, and they sit there
    /// until their owner moves them (still NoVenue after 365 days). It does end the moment
    /// ANY third party wants it to, in one transaction and without permission: buy one
    /// candidate's park out and graduate in the same call, so it cannot be re-parked in
    /// between. At the minimum-cost configuration that rescue is roughly break-even before
    /// gas - measured at 0.006593675533745429 base, 0.082% of the raise, marking the
    /// rescued tokens at what the fresh LP pays after the griefer has taken their base out
    /// - and it is that small for the same reason the cap is: the rescuer is buying exactly
    /// the b^2/(1+b) fill the snap refused. Against a park far over the minimum it is not
    /// break-even, nobody rescues, and the launch stays on its curve, which keeps trading
    /// for everyone already in it. That is the residual, stated plainly.
    function pickVenue(
        address preferred,
        address factory,
        address token,
        address quote,
        uint160 target,
        uint256 maxQuote,
        uint256 maxToken
    ) external returns (address pool, int256 quoteDelta) {
        if (msg.sender != pad) revert NotPad();
        uint24 launchFee;
        for (uint256 i; i <= CANDIDATE_COUNT; ++i) {
            if (i == 0) {
                pool = preferred;
            } else {
                // Lazily, so an untampered launch never pays for it: only a launch that has
                // already failed on its own tier can reach a fallback. Zero is a safe "not
                // read yet" sentinel because a v3 pool's fee is never zero - the factory
                // only ever built one at a tier with a non-zero tick spacing.
                if (launchFee == 0) launchFee = IUniswapV3Pool(preferred).fee();
                uint24 fee = uint24((CANDIDATE_FEES >> ((i - 1) * 24)) & 0xFFFFFF);
                // The never-demote rule. `<=` also drops the launch tier itself, which is
                // `preferred` and was tried as i == 0.
                if (fee <= launchFee) continue;
                if (IUniswapV3Factory(factory).feeAmountTickSpacing(fee) == 0) continue;
                pool = IUniswapV3Factory(factory).getPool(token, quote, fee);
                if (pool == address(0)) pool = IUniswapV3Factory(factory).createPool(token, quote, fee);
            }
            (uint160 cur,,,,,,) = IUniswapV3Pool(pool).slot0();
            if (cur == 0) {
                IUniswapV3Pool(pool).initialize(target);
                return (pool, 0);
            }
            if (cur == target) return (pool, 0);
            // Tampered. try/catch because a venue we cannot afford has to cost us NOTHING:
            // the sub-call reverting unwinds its spend AND its price move, so the next tier
            // is judged from the balance sheet we walked in with. Reaching for the next
            // tier rather than paying more is the whole defence - an attacker who parks
            // enough to matter prices themselves out of the fill entirely.
            try this.snap(pool, target, quote, maxQuote, maxToken) returns (int256 d) {
                return (pool, d);
            } catch {}
        }
        revert NoVenue();
    }

    /// @notice Force `pool`'s spot price to exactly `target`, spending at most the caller's
    /// budget out of the pad's balance. No-op when the price is already there, so the pad
    /// can invoke it unconditionally.
    /// @param quote the pad's base asset, used only to pick which of the two budgets
    /// applies: the swap's input side is whichever token the price direction demands.
    /// @return quoteDelta the SIGNED change in the pad's `quote` balance (negative when we
    /// paid base, positive when we were paid base). The pad folds this straight into the
    /// launch's LP allocation, which is how the spend stays isolated to one launch.
    ///
    /// @dev `address(this)` is admitted alongside the pad so pickVenue can wrap each
    /// attempt in try/catch, which needs a real external call to get its own revert frame.
    /// It widens nothing: a hostile pool re-entering here mid-callback arrives as the POOL,
    /// and pickVenue - the only thing that can produce a self-call - is itself pad-only.
    function snap(address pool, uint160 target, address quote, uint256 maxQuote, uint256 maxToken)
        external
        returns (int256 quoteDelta)
    {
        if (msg.sender != pad && msg.sender != address(this)) revert NotPad();
        // No "is this pool empty" precondition, deliberately. In-range liquidity is a
        // number the griefer sets, so asserting on it only ever gave them a second brick
        // to pull. What is actually load-bearing is asserted instead: the price ends on
        // `target` (below) and the spend cannot exceed `budget` (in the callback).
        (uint160 cur,,,,,,) = IUniswapV3Pool(pool).slot0();
        if (cur == target) return 0;
        // zeroForOne sells token0 and therefore lowers price = token1/token0.
        bool zeroForOne = cur > target;
        address t0 = IUniswapV3Pool(pool).token0();
        address paying = zeroForOne ? t0 : IUniswapV3Pool(pool).token1();
        uint256 budget = paying == quote ? maxQuote : maxToken;

        swapPool = pool;
        swapLeft = budget;
        // EXACT INPUT of `budget`: v3 keeps stepping while input remains AND the price has
        // not hit the limit, so an empty pool consumes nothing and walks all the way home,
        // while a funded stretch consumes real input and can only ever consume `budget` of
        // it (core subtracts amountIn + fee from the remainder each step). That single
        // number is therefore the whole cost bound - there is no second place to leak.
        // The paying asset rides along in `data` so the callback can refuse to spend one
        // side's budget on the other. Only we ever set it (the callback is shut unless we
        // are mid-swap), so it needs no authentication of its own.
        // int256(budget): a negative amountSpecified means exact OUTPUT to v3, so this cast
        // has to stay positive. Only the pad reaches here, and both budgets it passes are a
        // fraction of a launch's LP legs, i.e. eighteen-decimal amounts nowhere near 2^255.
        // A ZERO budget still swaps 1 wei: v3 rejects amountSpecified == 0 ('AS'), and a pool with
        // no liquidity on the path moves to `target` for free. Without this, anyone could pre-create
        // the next token's pools at a wrong price on every tier and brick V3LP launches (review F1,
        // 2026-10-09). `swapLeft` stays `budget`, so a move that costs anything still reverts Owed.
        (int256 d0, int256 d1) =
            IUniswapV3Pool(pool).swap(pad, zeroForOne, int256(budget == 0 ? 1 : budget), target, abi.encode(paying));
        swapPool = address(0);
        swapLeft = 0;

        (cur,,,,,,) = IUniswapV3Pool(pool).slot0();
        if (cur != target) revert NotSnapped();
        // Pool-side deltas: positive means the pool took it from us.
        quoteDelta = -(t0 == quote ? d0 : d1);
    }

    /// @dev Settles the swap from the pad's balance. Four things bound it: only a pool we
    /// are mid-swap with can get here, only the asset that snap priced a budget for can be
    /// paid, only up to what is LEFT of that budget, and the pad's allowance is a further
    /// ceiling.
    ///
    /// Be precise about what the middle two are for, because a mutation run caught this
    /// comment overselling them. Through a pool the canonical factory built they cannot
    /// fire: v3's exact-input accounting never asks for more than amountSpecified, which IS
    /// the budget, and the side it asks on is fixed by the zeroForOne we chose. They are
    /// the bound on a pool that does NOT honour that - the factory is constructor-injected,
    /// and these two lines are what make "at most one launch's cap, in one named asset"
    /// true of this contract rather than of something it was handed. Both are exercised
    /// against a pool that lies, in AuditFixes.test_snap_callback_bounds_what_a_lying_pool_can_take.
    ///
    /// The decrement is the third of them and it is what makes "one launch's cap" a bound
    /// on the SNAP rather than on one callback. Nothing says a pool may only call back once
    /// - it is an arbitrary contract at the other end of a CALL - and against a fixed
    /// ceiling a pool that called back five times took five budgets (measured: 5 ether
    /// settled against a 1 ether budget). Spending against the remainder makes the sum of
    /// every callback in one snap the thing that is capped, and it costs no extra storage:
    /// the slot already had to be written and cleared per snap.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data)
        external
        override
    {
        _swapCallback(amount0Delta, amount1Delta, data);
    }

    /// PancakeSwap v3 pools call `pancakeV3SwapCallback`; a snap that has to cross a Pancake v3
    /// pool (a curve graduating onto a Pancake-family v3 venue) lands here. Same body, same
    /// guards - the mid-swap pool is authenticated by address, not by the callback name.
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _swapCallback(amount0Delta, amount1Delta, data);
    }

    function _swapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) internal {
        address pool = swapPool;
        if (msg.sender != pool) revert NotSwapping();
        uint256 owed;
        address asset;
        if (amount0Delta > 0) {
            owed = uint256(amount0Delta);
            asset = IUniswapV3Pool(pool).token0();
        } else if (amount1Delta > 0) {
            owed = uint256(amount1Delta);
            asset = IUniswapV3Pool(pool).token1();
        } else {
            return; // the free case: an empty pool costs nothing to move
        }
        uint256 left = swapLeft;
        if (owed > left || asset != abi.decode(data, (address))) revert Owed();
        swapLeft = left - owed;
        IERC20(asset).safeTransferFrom(pad, pool, owed);
    }

    // =========================================================================
    //                        POSITION SIZING (pure v3 math)
    // =========================================================================
    // These three live here for the same reason the callback does: TickMath's packed
    // constant ladder and LiquidityMath's 512-bit mulDiv inline into well over a kilobyte
    // at the Launchpad's four call sites, and the Launchpad has no kilobyte to spare.
    // They read the pool and nothing else, hold no privileges, and are safe to expose.

    /// @notice Ticks and liquidity for a position that holds ONLY `asset`: a range placed
    /// strictly to one side of spot, so the other token is never required. token0 sits
    /// ABOVE the price (it is bought as the price rises), token1 BELOW.
    function singleSidedMint(address pool, address asset, uint256 amount)
        external
        view
        returns (int24 tickLower, int24 tickUpper, uint128 liq)
    {
        bool isToken0 = IUniswapV3Pool(pool).token0() == asset;
        int24 spacing = IUniswapV3Pool(pool).tickSpacing();
        (, int24 cur,,,,,) = IUniswapV3Pool(pool).slot0();
        int24 maxU = _alignDown(TickMath.MAX_TICK, spacing);
        if (isToken0) {
            tickLower = _alignUp(cur, spacing);
            if (tickLower <= cur) tickLower += spacing;
            tickUpper = maxU;
        } else {
            tickUpper = _alignDown(cur, spacing);
            if (tickUpper >= cur) tickUpper -= spacing;
            tickLower = -maxU;
        }
        uint160 sqrtLower = TickMath.getSqrtRatioAtTick(tickLower);
        uint160 sqrtUpper = TickMath.getSqrtRatioAtTick(tickUpper);
        liq = isToken0
            ? LiquidityMath.getLiquidityForAmount0(sqrtLower, sqrtUpper, amount)
            : LiquidityMath.getLiquidityForAmount1(sqrtLower, sqrtUpper, amount);
    }

    /// @notice Ticks and liquidity for a full-range two-sided position at the pool's
    /// CURRENT price. The caller is responsible for that price being the one it wants:
    /// the ratio this consumes is set by spot, which is the whole reason `snap` exists.
    function fullRangeMint(address pool, uint256 amount0, uint256 amount1)
        external
        view
        returns (int24 tickLower, int24 tickUpper, uint128 liq)
    {
        tickUpper = _alignDown(TickMath.MAX_TICK, IUniswapV3Pool(pool).tickSpacing());
        tickLower = -tickUpper;
        (uint160 sqrtCur,,,,,,) = IUniswapV3Pool(pool).slot0();
        liq = LiquidityMath.getLiquidityForAmounts(
            sqrtCur, TickMath.getSqrtRatioAtTick(tickLower), TickMath.getSqrtRatioAtTick(tickUpper), amount0, amount1
        );
    }

    function _alignDown(int24 tick, int24 spacing) private pure returns (int24) {
        int24 r = tick % spacing;
        if (r < 0) r += spacing;
        return tick - r;
    }

    function _alignUp(int24 tick, int24 spacing) private pure returns (int24) {
        return _alignDown(tick, spacing) + (tick % spacing == 0 ? int24(0) : spacing);
    }

    /// @notice Open (or adopt) the (token, quote, fee) pool and leave it initialized at the
    /// price implied by `quoteAmt` of quote against `tokenAmt` of token, in whichever token
    /// order the pool actually uses.
    ///
    /// @dev Here for the same size reason as everything else in this section, and it is the
    /// bigger half of it: the factory lookup, the create, the token0 comparison, the slot0
    /// read and the conditional initialize inlined at BOTH of the Launchpad's pool-opening
    /// call sites, and the pad is the contract with no kilobyte to spare. It holds no
    /// privilege and grants none - `createPool` and `initialize` are permissionless on Uniswap
    /// itself, so a caller reaching this can do nothing here it could not do by calling the
    /// factory directly, and the pad's protection against a pool somebody else priced is
    /// `pickVenue`, not the privacy of this function.
    ///
    /// Initialize only IF NEEDED: a pool that already carries a price is adopted rather than
    /// fought, so a pre-created pool can never make a launch revert.
    ///
    /// @return pool the venue.
    /// @return startSqrt the price it now sits at, which is the price this call encoded only
    /// when the pool was fresh - a caller that needs the price to be theirs must check it.
    function openPool(address factory, address token, address quote, uint24 fee, uint256 quoteAmt, uint256 tokenAmt)
        external
        returns (address pool, uint160 startSqrt)
    {
        pool = IUniswapV3Factory(factory).getPool(token, quote, fee);
        if (pool == address(0)) pool = IUniswapV3Factory(factory).createPool(token, quote, fee);
        bool tokenIsToken0 = IUniswapV3Pool(pool).token0() == token;
        startSqrt = _encodeSqrtPrice(
            tokenIsToken0 ? quoteAmt : tokenAmt, tokenIsToken0 ? tokenAmt : quoteAmt
        );
        (uint160 existing,,,,,,) = IUniswapV3Pool(pool).slot0();
        if (existing == 0) IUniswapV3Pool(pool).initialize(startSqrt);
    }

    /// @notice sqrtPriceX96 = sqrt(reserve1/reserve0) * 2^96.
    /// @dev Lives here rather than in the Launchpad purely for size: Math.mulDiv's 512-bit
    /// path plus Math.sqrt inline into several hundred bytes at the two call sites.
    function encodeSqrtPrice(uint256 reserve1, uint256 reserve0) external pure returns (uint160) {
        return _encodeSqrtPrice(reserve1, reserve0);
    }

    function _encodeSqrtPrice(uint256 reserve1, uint256 reserve0) internal pure returns (uint160) {
        if (!(reserve0 > 0 && reserve1 > 0)) revert BadReserves();
        uint256 sqrtX96;
        // Full precision while reserve1*2^192 fits in uint256 (ratio <= 2^64). For
        // extreme ratios (e.g. a 6-dp quote paired with an 18-dp token) fall back to
        // sqrt-separately, which can't overflow at our reference/seed magnitudes.
        if (reserve0 <= (type(uint256).max >> 64) && reserve1 <= (reserve0 << 64)) {
            sqrtX96 = Math.sqrt(Math.mulDiv(reserve1, 1 << 192, reserve0));
        } else {
            sqrtX96 = (Math.sqrt(reserve1) * (1 << 96)) / Math.sqrt(reserve0);
        }
        if (!(sqrtX96 <= type(uint160).max)) revert SqrtOverflow();
        return uint160(sqrtX96);
    }
}
