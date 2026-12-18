// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {WETH9} from "../src/WETH9.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {PoolSnapper} from "../src/PoolSnapper.sol";
import {TickMath} from "../src/libraries/TickMath.sol";
import {LiquidityMath} from "../src/libraries/LiquidityMath.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Regression tests for the pre-testnet audit fixes.
contract AuditFixesTest is Test {
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad; // 1% trade fee
    Launchpad padNoFee; // 0% trade fee (isolates curve rounding)
    LaunchRouter router;

    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address attacker = address(0xBAD);
    uint256 constant DL = type(uint256).max;
    uint160 constant MIN_SQRT_RATIO = 4295128739; // TickMath floor - the farthest a griefer can shove a price
    uint160 constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342; // ...and the ceiling

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        padNoFee = new Launchpad(address(factory), address(weth), feeRecipient, 0, 0, 5000, address(new VaultFactory()), 0.4 ether);
        padNoFee.setRouter(address(new LaunchRouter(address(factory), address(weth), padNoFee.FEE_TIER(), address(padNoFee))));
    }

    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _curve(Launchpad p, uint16 tax) internal returns (address token) {
        vm.prank(creator);
        token = p.launch(
            Launchpad.LaunchParams("Curve", "CV", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, tax, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
    }

    // ── CRITICAL: last curve buyer must be refunded the unspent base (not locked in LP) ──
    function test_graduating_buy_refunds_overpayment() public {
        address token = _curve(pad, 0);
        _fundWeth(alice, 50 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 50 ether, 0, DL); // way over the ~8-base graduation cost
        vm.stopPrank();

        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertTrue(L.graduated, "graduated");
        // Only ~8 base should have been consumed into the curve/LP, NOT ~49.5.
        assertLt(L.realBase, 8.2 ether, "realBase capped at true curve cost (no inflation)");
        assertGt(L.realBase, 7.5 ether, "realBase near graduation target");
        // Alice must have been refunded the bulk of her 50 base.
        assertGt(weth.balanceOf(alice), 41 ether, "buyer refunded the unspent base");
        // The graduation pool holds ~8 base, not the inflated amount.
        assertLt(weth.balanceOf(L.pool), 8.2 ether, "LP seeded with true base, not overpayment");
    }

    // ── HIGH: curve sell rounding must never let payouts exceed realBase ──
    function test_single_buyer_full_roundtrip_no_curve_base_revert() public {
        address token = _curve(padNoFee, 0); // zero fee isolates the rounding
        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(padNoFee), type(uint256).max);
        uint256 got = padNoFee.buy(token, 1 ether, 0, DL);
        IERC20(token).approve(address(padNoFee), type(uint256).max);
        uint256 back = padNoFee.sell(token, got, 0, DL); // full exit must not revert "curve base"
        vm.stopPrank();
        assertLe(back, 1 ether, "payout never exceeds base put in");
        assertGt(back, 0.99 ether, "seller recovers ~everything");
    }

    function test_two_buyers_both_can_fully_exit_in_order() public {
        address token = _curve(padNoFee, 0);
        _fundWeth(alice, 1 ether);
        _fundWeth(bob, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(padNoFee), type(uint256).max);
        uint256 aGot = padNoFee.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        vm.startPrank(bob);
        weth.approve(address(padNoFee), type(uint256).max);
        uint256 bGot = padNoFee.buy(token, 1 ether, 0, DL);
        vm.stopPrank();

        // Alice fully exits first...
        vm.startPrank(alice);
        IERC20(token).approve(address(padNoFee), type(uint256).max);
        padNoFee.sell(token, aGot, 0, DL);
        vm.stopPrank();
        // ...then Bob must still be able to fully exit (was the stranding bug).
        vm.startPrank(bob);
        IERC20(token).approve(address(padNoFee), type(uint256).max);
        uint256 bBack = padNoFee.sell(token, bGot, 0, DL);
        vm.stopPrank();
        assertGt(bBack, 0, "later seller not stranded");
    }

    // ── CRITICAL: graduation can't be bricked by pre-initializing the pool ──
    function test_curve_pool_created_at_launch_and_cannot_be_reinitialized() public {
        address token = _curve(pad, 0);
        address pool = pad.getLaunch(token).pool;
        assertTrue(pool != address(0), "curve pool claimed at launch (no front-run window)");

        // An attacker cannot pre-initialize / re-initialize it.
        vm.prank(attacker);
        vm.expectRevert();
        IUniswapV3Pool(pool).initialize(uint160(1 << 96));

        // Graduation still succeeds.
        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 10 ether, 0, DL);
        vm.stopPrank();
        assertTrue(pad.getLaunch(token).graduated, "graduates despite hostile attempts");
        assertGt(weth.balanceOf(pool), 0, "LP migrated into the pool");
    }

    // ── BLOCKER (A3): a free slot0 nudge must NOT be able to block graduation ──
    // The graduation pool is pre-initialized at launch and holds ZERO liquidity for the
    // whole bonding phase, so anyone can shove its slot0 anywhere for free. The nudge and
    // the graduating buy are separate txs, so the old check-and-revert handed a griefer a
    // permanent DoS by front-running every graduating buy. _graduate now snaps the price
    // back in the same tx, which leaves nothing to front-run.
    function test_graduation_self_heals_a_griefed_pool_price() public {
        // Control run: an untouched launch, to capture what a correct migration looks like.
        address clean = _curve(pad, 0);
        address cleanPool = pad.getLaunch(clean).pool;
        _fundWeth(bob, 10 ether);
        vm.startPrank(bob);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(clean, 10 ether, 0, DL);
        vm.stopPrank();
        (uint160 cleanSqrt,,,,,,) = IUniswapV3Pool(cleanPool).slot0();

        // Griefed run: same launch, but a passer-by shoves the empty pool as far off price
        // as v3 allows - the worst case a griefer can pick, and still free.
        address token = _curve(pad, 0);
        address pool = pad.getLaunch(token).pool;
        (uint160 gradSqrt,,,,,,) = IUniswapV3Pool(pool).slot0();
        _nudge(pool, MIN_SQRT_RATIO + 1);
        (uint160 moved,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertTrue(moved != gradSqrt, "griefer moved the pool price for free");

        // The graduating buy goes through anyway.
        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 10 ether, 0, DL);
        vm.stopPrank();
        assertTrue(pad.getLaunch(token).graduated, "graduated despite the nudge");

        // ...and it migrated at the deterministic ratio: same price and same reserves as
        // the control run, so nothing was mispriced or stranded by the manipulation.
        (uint160 after_,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(after_, gradSqrt, "price snapped back to the launch-time graduation price");
        // (pad v3.2 shifted every token address by one CREATE - the pad now builds its PlatformSupply - so
        // the two launches can sit on opposite sides of WETH; the sqrt price is only comparable when they
        // share an orientation, the amounts always are)
        if ((token < address(weth)) == (clean < address(weth))) assertEq(after_, cleanSqrt, "identical to an un-griefed migration");
        assertApproxEqAbs(weth.balanceOf(pool), weth.balanceOf(cleanPool), 2, "same base into the LP");
        assertApproxEqAbs(IERC20(token).balanceOf(pool), IERC20(clean).balanceOf(cleanPool), 1e8, "same tokens into the LP");
        assertGt(IERC20(token).balanceOf(pool), 189_000_000 ether, "the full reserved LP supply migrated (190M, pad v3.2)");
    }

    // Same heal in the other direction, with a nudge as small as the cheapest possible grief.
    function test_graduation_self_heals_an_upward_nudge() public {
        address token = _curve(pad, 0);
        address pool = pad.getLaunch(token).pool;
        (uint160 gradSqrt,,,,,,) = IUniswapV3Pool(pool).slot0();
        _nudge(pool, gradSqrt + 1); // 1 wei of sqrtPrice - the cheapest grief there is
        (uint160 moved,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(moved, gradSqrt + 1, "pool sits one wei off the graduation price");

        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 10 ether, 0, DL);
        vm.stopPrank();
        assertTrue(pad.getLaunch(token).graduated, "a 1-wei nudge no longer blocks graduation");
        (uint160 after_,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(after_, gradSqrt, "price snapped back");
    }

    // ─────────────────────────────────────────────────────────────────────────────
    //  PARKED LIQUIDITY: the second-order version of the same grief
    // ─────────────────────────────────────────────────────────────────────────────
    // Snapping the price back closed the free-nudge DoS, but not the one built on top of
    // it. IUniswapV3Pool.liquidity() is IN-RANGE liquidity only, so a griefer who nudges
    // the price to the tick floor and then parks liquidity in a range they left BEHIND
    // still reads as an empty pool - and the snap swap then walks into the parked position
    // and gets asked to pay. Two ways that used to end the launch permanently:
    //   * out of range at the nudged price -> the callback refused to pay -> Owed()
    //   * straddling the nudged price      -> the "is it empty" guard tripped -> PoolFunded()
    // Both cost the griefer about twenty wei and both were unrecoverable, because the nudge
    // and the graduating buy are separate txs.

    /// @dev Park value in the tick band immediately BELOW the graduation price. Whichever
    /// way the pair sorted, a range under spot holds token0, so this is what the griefer
    /// has to put up; sizing it at the graduation ratio (200M token : 8 base) makes the two
    /// orderings park the same value. Returns what it cost them.
    function _park(address pool, address token, int24 gradTick, uint256 baseEquivalent)
        internal
        returns (int24 tl, int24 tu, uint128 L, uint256 committed)
    {
        int24 spacing = IUniswapV3Pool(pool).tickSpacing();
        tu = _alignDown(gradTick, spacing);
        tl = tu - 20 * spacing; // a ~12% band, so the fill price sits just under grad
        uint256 amount0 =
            IUniswapV3Pool(pool).token0() == token ? baseEquivalent * 25_000_000 : baseEquivalent;
        L = LiquidityMath.getLiquidityForAmount0(
            TickMath.getSqrtRatioAtTick(tl), TickMath.getSqrtRatioAtTick(tu), amount0
        );
        (committed,) = IUniswapV3Pool(pool).mint(address(this), tl, tu, L, "");
    }

    /// @dev A curve launch whose pool sorted the way the caller wants, so both snap
    /// directions get exercised: pay base to buy the price back UP, pay token to sell it
    /// back DOWN. Which one a launch gets is decided by its CREATE address, i.e. a coin flip.
    function _curveOriented(bool wantTokenIsToken0) internal returns (address token, address pool) {
        for (uint256 i = 0; i < 32; i++) {
            token = _curve(pad, 0);
            pool = pad.getLaunch(token).pool;
            if ((IUniswapV3Pool(pool).token0() == token) == wantTokenIsToken0) return (token, pool);
        }
        revert("no pool with the requested ordering");
    }

    /// @dev Everything the launch raised reached the pool and it is priced at gradSqrt.
    /// Both halves matter: the price is the deterministic-mint invariant, the balances are
    /// the "nothing leaked to the griefer" one. Tolerances are the wei the sink holds back.
    function _assertMigratedIntact(address token, address pool, uint160 gradSqrt) internal view {
        (uint160 after_,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(after_, gradSqrt, "migrated at the deterministic price, not the tampered one");
        assertGe(weth.balanceOf(pool), 8 ether - 4, "the whole 8-base raise reached the pool");
        assertGe(IERC20(token).balanceOf(pool), 190_000_000 ether - 1e7, "the whole reserved LP supply reached the pool"); // pad v3.2: 190M (1% cut)
    }

    function _graduatingBuy(address token) internal {
        _fundWeth(alice, 20 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 20 ether, 0, DL);
        vm.stopPrank();
    }

    // THE VERIFIER'S EXACT ATTACK: nudge to the tick floor, park liquidity = 1 in the single
    // tick range below the graduation tick, then graduate. Cost to the griefer: 16 wei.
    function test_grief_one_wei_parked_below_grad_tick_no_longer_bricks() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            (address token, address pool) = _curveOriented(dir == 0);
            (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();

            _fundWeth(address(this), 5 ether);
            weth.approve(address(pad), type(uint256).max);
            pad.buy(token, 1 ether, 0, DL); // stock of whichever side the park needs

            _nudge(pool, MIN_SQRT_RATIO + 1);
            int24 spacing = IUniswapV3Pool(pool).tickSpacing();
            int24 tu = _alignDown(gradTick, spacing);
            IUniswapV3Pool(pool).mint(address(this), tu - spacing, tu, 1, "");
            assertEq(IUniswapV3Pool(pool).liquidity(), 0, "in-range liquidity still reads zero: an emptiness guard sees nothing");

            _graduatingBuy(token); // used to revert PoolSnapper.Owed()
            assertTrue(pad.getLaunch(token).graduated, "16 wei no longer buys a permanent brick");
            _assertMigratedIntact(token, pool, gradSqrt);
        }
    }

    // The other half of the same hole: park liquidity that STRADDLES the nudged price, so
    // the pool reports live in-range liquidity. The old emptiness guard was itself the DoS.
    function test_grief_in_range_parked_liquidity_no_longer_bricks() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            (address token, address pool) = _curveOriented(dir == 0);
            (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();

            _fundWeth(address(this), 5 ether);
            weth.approve(address(pad), type(uint256).max);
            pad.buy(token, 1 ether, 0, DL);

            _nudge(pool, TickMath.getSqrtRatioAtTick(gradTick - 600));
            int24 spacing = IUniswapV3Pool(pool).tickSpacing();
            (, int24 cur,,,,,) = IUniswapV3Pool(pool).slot0();
            int24 mid = _alignDown(cur, spacing);
            IUniswapV3Pool(pool).mint(address(this), mid - spacing, mid + 2 * spacing, 1, "");
            assertGt(IUniswapV3Pool(pool).liquidity(), 0, "live in-range liquidity: the old guard reverted here");

            _graduatingBuy(token); // used to revert PoolSnapper.PoolFunded()
            assertTrue(pad.getLaunch(token).graduated, "an in-range wei no longer buys a permanent brick");
            _assertMigratedIntact(token, pool, gradSqrt);
        }
    }

    // A park the budget CAN cover is not a block, it is inventory we take. Sized under the
    // cap so the snap walks through it, which fills the griefer at the band's price -
    // strictly worse for them than the graduation price, because the swap stops AT gradSqrt.
    function test_grief_small_parked_position_is_consumed_not_a_block() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            (address token, address pool) = _curveOriented(dir == 0);
            (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();

            _fundWeth(address(this), 10 ether);
            weth.approve(address(pad), type(uint256).max);
            pad.buy(token, 1 ether, 0, DL); // ~333M tokens: cheap ammunition early on the curve

            _nudge(pool, MIN_SQRT_RATIO + 1);
            (int24 tl, int24 tu, uint128 L, uint256 committed) = _park(pool, token, gradTick, 0.1 ether);
            assertGt(committed, 0, "the griefer had to put up real inventory");

            uint256 padBase = weth.balanceOf(address(pad));
            _graduatingBuy(token);
            assertTrue(pad.getLaunch(token).graduated, "an affordable park is a trade, not a block");
            assertEq(pad.getLaunch(token).pool, pool, "still graduated on the tier it launched with");
            _assertMigratedIntact(token, pool, gradSqrt);
            // Every wei the pad held for this launch went into the pool: the snap moved
            // money between the two LP legs, it did not leak any of it out.
            assertLe(weth.balanceOf(address(pad)), padBase, "the pad's base balance never grew at another launch's expense");

            // ...and the park was not stepped over, it was BOUGHT. Unwinding it now returns
            // the other side of the pair: the snap filled them, on the wrong side of gradSqrt
            // for them, which is the whole reason paying is safe.
            IUniswapV3Pool(pool).burn(tl, tu, L);
            (uint128 back0, uint128 back1) =
                IUniswapV3Pool(pool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
            assertLt(back0, committed, "their parked side was consumed");
            assertGt(back1, 0, "they were filled in the asset the snap paid with");
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────
    //  THE PROFITABLE VERSION OF THE SAME GRIEF, AND THE VENUE FALLBACK THAT KILLS IT
    // ─────────────────────────────────────────────────────────────────────────────
    // Paying to cross a park is only safe against the price the swap stops at. It is NOT
    // safe against the counterparty's real alternative, which is dumping the same stack
    // into the pool we are about to mint - that walks the price down, while a swap limited
    // at gradSqrt fills the whole stack AT gradSqrt with no slippage at all. Measured on
    // the verifier's 49M stack, that was worth 0.3802 base (4.75% of an 8-base raise) for
    // 0.104 base at risk, and the LP is where it came from.
    //
    // Two things close it. The budget is now small enough that the no-slippage fill is
    // worth almost nothing (the gap grows as its square - see Launchpad.SNAP_CAP_BPS), and
    // a park bigger than the budget no longer forces anything, because graduation just
    // happens on another fee tier and the position is left in a pool with no LP in it.

    // Park a stack of the LAUNCH TOKEN in the tick band immediately adjacent to the
    // graduation tick, on the side the snap has to cross. Which side that is flips with the
    // pair ordering: token0 is held ABOVE spot, token1 BELOW, so a token0 launch is nudged
    // DOWN under the band and a token1 launch is nudged UP over it. Either way the fill
    // lands within one tick spacing of gradSqrt, which is the best the attacker can do.
    function _parkTokens(address pool, address token, int24 gradTick, uint256 amount)
        internal
        returns (int24 tl, int24 tu, uint128 liq)
    {
        int24 s = IUniswapV3Pool(pool).tickSpacing();
        bool tokenIsToken0 = IUniswapV3Pool(pool).token0() == token;
        if (tokenIsToken0) {
            tu = _alignDown(gradTick, s);
            tl = tu - s;
            _nudge(pool, TickMath.getSqrtRatioAtTick(tl));
            liq = LiquidityMath.getLiquidityForAmount0(
                TickMath.getSqrtRatioAtTick(tl), TickMath.getSqrtRatioAtTick(tu), amount
            );
        } else {
            tl = _alignDown(gradTick, s) + s;
            tu = tl + s;
            _nudge(pool, TickMath.getSqrtRatioAtTick(tu));
            liq = LiquidityMath.getLiquidityForAmount1(
                TickMath.getSqrtRatioAtTick(tl), TickMath.getSqrtRatioAtTick(tu), amount
            );
        }
        IUniswapV3Pool(pool).mint(address(this), tl, tu, liq, "");
    }

    /// @dev Sell `amount` of `token` straight into `pool`. This is the honest exit and the
    /// yardstick the grief has to beat: it eats the pool's own slippage on the way down.
    function _dump(address pool, address token, uint256 amount) internal returns (uint256 baseOut) {
        bool t0 = IUniswapV3Pool(pool).token0() == token;
        (int256 a0, int256 a1) =
            IUniswapV3Pool(pool).swap(address(this), t0, int256(amount), t0 ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "");
        baseOut = uint256(-(t0 ? a1 : a0));
    }

    struct Arm {
        uint256 stack; // tokens bought off the curve as the launch's FIRST trade
        uint256 cost; // base paid for them
        uint256 out; // base walked away with
        uint256 lpBase; // base left in the pool once they are completely out of it
        address pool; // where it graduated
    }

    /// @dev One arm of the A/B. Identical launch, identical opening buy; `grief` decides
    /// whether the stack is parked in the snap's path or simply dumped after graduation.
    function _arm(bool tokenIsToken0, uint256 buyBase, bool grief) internal returns (Arm memory a) {
        (address token, address pool) = _curveOriented(tokenIsToken0);
        (, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();

        _fundWeth(address(this), buyBase);
        weth.approve(address(pad), type(uint256).max);
        uint256 before = weth.balanceOf(address(this));
        a.stack = pad.buy(token, buyBase, 0, DL);
        a.cost = before - weth.balanceOf(address(this));

        int24 tl;
        int24 tu;
        uint128 liq;
        if (grief) (tl, tu, liq) = _parkTokens(pool, token, gradTick, a.stack);

        _graduatingBuy(token);
        a.pool = pad.getLaunch(token).pool;

        uint256 loose = a.stack;
        if (grief) {
            IUniswapV3Pool(pool).burn(tl, tu, liq);
            (uint128 b0, uint128 b1) =
                IUniswapV3Pool(pool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
            a.out = tokenIsToken0 ? b1 : b0; // base the snap paid them
            loose = tokenIsToken0 ? b0 : b1; // tokens it did not take, dumped like anyone else
        }
        if (loose > 0) a.out += _dump(a.pool, token, loose);
        // Measured with the attacker completely out, because base the snap paid is still
        // sitting in the pool until they withdraw it - the pool's balance mid-way flatters
        // the grief arm by exactly the amount it is being robbed of.
        a.lpBase = weth.balanceOf(a.pool);
    }

    // THE HEADLINE A/B. For each pair ordering and a range of stack sizes spanning the
    // budget, measure what the same tokens are worth parked versus dumped. `edge` is what a
    // bot would be farming; it used to be 0.3802 base on the 49M row.
    //
    // The over-cap rows measure the SECOND version of this, which the cap did not answer at
    // all: a park too big to fill is not a trade, it is a vote on which fee tier the launch
    // graduates onto, and the attacker's own exit then pays that tier. Against a walk that
    // reached for 0.05% first, forcing the move was worth +0.003163412271231552 base to the
    // 49M park and cut the locked LP's fee income by 83% forever. Against a walk that only
    // ever moves UP (PoolSnapper.CANDIDATE_FEES) the same park pays 0.008874145972276492 base for
    // the privilege, to the pool, and the LP's income goes up rather than down. Both signs
    // are asserted below - a comment claiming this would be worth nothing on its own.
    function test_ab_parking_no_longer_beats_selling() public {
        uint256[4] memory sizes = [uint256(0.00608 ether), 0.0122 ether, 0.0246 ether, 0.10409 ether];
        for (uint256 dir = 0; dir < 2; dir++) {
            for (uint256 i = 0; i < sizes.length; i++) {
                Arm memory honest = _arm(dir == 0, sizes[i], false);
                Arm memory grief = _arm(dir == 0, sizes[i], true);
                assertEq(grief.stack, honest.stack, "both arms bought the identical stack");
                console2.log("token0?", dir == 0);
                console2.log("  stack    ", grief.stack);
                console2.log("  cost     ", grief.cost);
                console2.log("  honest   ", honest.out);
                console2.log("  grief    ", grief.out);
                console2.log("  lp honest", honest.lpBase);
                console2.log("  lp grief ", grief.lpBase);
                // Above the cap the grief arm graduates on a different fee tier, and the
                // whole residue on those rows is the attacker's own exit paying that tier's
                // fee instead of 0.3% - money the pool did or did not collect, never money
                // taken out of it. The snap itself takes nothing there: see the sibling test
                // asserting the full raise reached the LP and the park was filled with zero.
                uint24 tier = IUniswapV3Pool(grief.pool).fee();
                console2.log("  fee tier ", tier);
                if (tier != pad.FEE_TIER()) {
                    // THE F4 FIX, on the only rows that can show it. A forced move is chosen
                    // by the attacker, so it must never be able to land somewhere cheaper to
                    // trade than the tier the launch picked: that would pay them out of every
                    // future trade the LP ever sees, which is unbounded, and it did.
                    assertGt(tier, pad.FEE_TIER(), "a forced move can only ever go UP in fee");
                    assertLt(grief.out, honest.out, "forcing the move costs the attacker their own exit fee");
                    assertGt(grief.lpBase, honest.lpBase, "...and the pool is the counterparty that keeps it");
                }
                // The edge that has to be gone. It was 0.3802 base (4.75% of the raise) on
                // the 49M row; the cap now holds the worst row to ~0.0065, which is the
                // b^2/(1+b) that Launchpad.SNAP_CAP_BPS predicts, and a stack over the cap
                // earns less than nothing because graduation happens on a dearer tier.
                if (grief.out > honest.out) {
                    assertLt(grief.out - honest.out, 0.008 ether, "parking must not beat selling");
                }
                // Zero-sum check: whatever the attacker gained came out of the pool, so the
                // LP's base leg has to be short by the same amount and no more.
                assertGe(grief.lpBase + 0.008 ether, honest.lpBase, "the LP is short by the edge and nothing else");
            }
        }
    }

    // F5, PRICED. The at-cap row of the A/B is a real, repeatable edge and the venue walk
    // does nothing to it - the walk is what happens to a park too big to fill, and this is
    // the largest park that is not. So the only thing that decides whether a bot farms it
    // is whether the gas costs more than the edge. Measure the attack-only work (the nudge
    // and the park going in, the burn and collect coming out; buying the stack is what the
    // honest arm does too) and print the gas price at which it stops paying, rather than
    // leaving a reader to assume somebody checked.
    function test_the_at_cap_residual_is_priced_in_gas_not_hand_waved() public {
        (address token, address pool) = _curveOriented(false); // base is token0, so b0 is base
        (, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();
        _fundWeth(address(this), 1 ether);
        weth.approve(address(pad), type(uint256).max);
        uint256 stack = pad.buy(token, 0.01159 ether, 0, DL); // the worst row of the A/B above, x0.95 (SNAP_CAP_TOKENS is 300 bps of 190M since pad v3.2)

        uint256 g = gasleft();
        (int24 tl, int24 tu, uint128 liq) = _parkTokens(pool, token, gradTick, stack);
        uint256 gasIn = g - gasleft();

        _graduatingBuy(token);
        assertEq(pad.getLaunch(token).pool, pool, "at the cap it is a fill, not a tier move");

        g = gasleft();
        IUniswapV3Pool(pool).burn(tl, tu, liq);
        (uint128 b0, uint128 b1) =
            IUniswapV3Pool(pool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
        uint256 gasOut = g - gasleft();

        // Same arithmetic as the A/B's grief arm, against the same honest arm, so the edge
        // this prices is measured here and not copied from another test's log.
        // b1 is zero at the cap by definition: the whole park was crossed, which is the
        // thing being priced. The guard is for the size where it is not.
        uint256 out = uint256(b0) + (b1 > 0 ? _dump(pool, token, b1) : 0);
        uint256 edge = out - _arm(false, 0.01159 ether, false).out;
        uint256 gas = gasIn + gasOut;
        console2.log("at-cap edge, wei   ", edge);
        console2.log("attack-only gas in ", gasIn);
        console2.log("attack-only gas out", gasOut);
        console2.log("total              ", gas);
        console2.log("break-even gas price, gwei", edge / gas / 1 gwei);
        assertEq(edge, 7187369357311503, "the at-cap residual (pad v3.2: 190M pool side; the PoolSnapper header quotes the v3.1 6536132686249545)");
        assertGt(edge / gas, 1 gwei, "still profitable at any L2 gas price - accepted, not closed");
    }

    // The verifier's exact scenario, isolated: a 49M stack is far beyond the budget, so it
    // is not a trade we are forced into at all. Graduation moves tier, the LP takes the
    // whole raise, and the position is left sitting in a pool that will never hold an LP.
    // Which tier it moves to is the attacker's choice, so it is bounded in the only
    // direction that matters: UP. The 0.05% pool is a candidate for nobody.
    function test_grief_over_cap_park_is_refused_and_graduation_moves_tier() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            (address token, address launchPool) = _curveOriented(dir == 0);
            (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();

            _fundWeth(address(this), 1 ether);
            weth.approve(address(pad), type(uint256).max);
            uint256 stack = pad.buy(token, 0.10409 ether, 0, DL); // the verifier's 49M
            assertGt(stack, 48_000_000 ether, "~49M tokens for ~0.104 base, as measured");
            (int24 tl, int24 tu, uint128 liq) = _parkTokens(launchPool, token, gradTick, stack);

            _graduatingBuy(token);
            address pool = pad.getLaunch(token).pool;
            assertTrue(pad.getLaunch(token).graduated, "an unaffordable park is not a brick either");
            assertTrue(pool != launchPool, "graduated on a fallback tier instead of paying");
            assertGt(IUniswapV3Pool(pool).fee(), pad.FEE_TIER(), "...a DEARER tier, never a cheaper one");
            // The tier the old ordering reached for first. It exists, it is clean, it is
            // one call away - and taking it would have handed the attacker 83% of the LP's
            // fee income forever, so it is deliberately passed over.
            address cheap = factory.getPool(token, address(weth), 500);
            assertTrue(cheap == address(0) || cheap != pool, "the 0.05% tier is not a venue for anyone");
            _assertMigratedIntact(token, pool, gradSqrt);

            // Not one wei was spent on the venue we walked away from.
            (uint160 stale,,,,,,) = IUniswapV3Pool(launchPool).slot0();
            assertTrue(stale != gradSqrt, "the tampered pool was left exactly as the griefer left it");
            IUniswapV3Pool(launchPool).burn(tl, tu, liq);
            (uint128 b0, uint128 b1) =
                IUniswapV3Pool(launchPool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
            assertEq(dir == 0 ? b1 : b0, 0, "they were filled with nothing");
            assertGe(uint256(dir == 0 ? b0 : b1), stack - 1e13, "their whole stack came back, and it is just tokens");
        }
    }

    /// @dev Open a fallback tier for `token` and leave it parked hostile, exactly as the
    /// FEE_TIER pool gets parked. Needed to block a launch at all now that one tier is not
    /// the whole story.
    function _blockTier(address token, uint24 fee, uint160 gradSqrt, uint256 amount) internal returns (address pool) {
        pool = factory.createPool(token, address(weth), fee);
        IUniswapV3Pool(pool).initialize(gradSqrt);
        (, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();
        _parkTokens(pool, token, gradTick, amount);
    }

    // The residual, stated honestly: graduation IS still blockable, and the F4 fix makes it
    // cheaper to block, because a candidate list that refuses to move down in fee is a
    // shorter candidate list. On a canonical factory it is now TWO parks - the launch tier
    // and the tier above it - held over-budget at the same time, and a clean, free, already
    // on-target 0.05% pool sitting right next to them does not save the launch. That is the
    // trade being made deliberately: this state is reversible by anyone (see the rescue
    // test below), while a 0.05% graduation is reversible by nobody.
    //
    // The revert is clean - the whole tx unwinds, so the curve, its collected base and the
    // griefer's own positions are all exactly as they were, and holders can still trade the
    // curve while it is stuck.
    function test_grief_must_now_block_every_tier_and_reverts_cleanly() public {
        (address token, address launchPool) = _curveOriented(false);
        (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();

        _fundWeth(address(this), 2 ether);
        weth.approve(address(pad), type(uint256).max);
        uint256 bought = pad.buy(token, 0.5 ether, 0, DL); // ~200M tokens, split two ways
        uint256 each = bought / 3; // /3 not /2: a mint rounds the amount it pulls UP
        _parkTokens(launchPool, token, gradTick, each);
        _blockTier(token, 10000, gradSqrt, each);
        // The cheap tier, left CLEAN and initialized exactly on target: a venue the walk
        // could take for free, and refuses on purpose.
        address cheap = factory.createPool(token, address(weth), 500);
        IUniswapV3Pool(cheap).initialize(gradSqrt);
        assertEq(factory.feeAmountTickSpacing(100), 0, "the 0.01% tier does not exist on this factory");

        uint256 padBase = weth.balanceOf(address(pad));
        _fundWeth(alice, 20 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        vm.expectRevert(PoolSnapper.NoVenue.selector);
        pad.buy(token, 20 ether, 0, DL);
        vm.stopPrank();

        assertFalse(pad.getLaunch(token).graduated, "still stuck at the top of the curve");
        assertEq(weth.balanceOf(address(pad)), padBase, "not a wei moved: every attempt unwound itself");
        assertEq(IUniswapV3Pool(cheap).liquidity(), 0, "and the free 0.05% venue was never used");

        // It does not heal on its own, either: nothing here decays, and the parks stay
        // until their owner moves them. A year later it is the same revert.
        vm.warp(block.timestamp + 365 days);
        vm.prank(alice);
        vm.expectRevert(PoolSnapper.NoVenue.selector);
        pad.buy(token, 20 ether, 0, DL);

        // ...and the curve is still a working market for everyone already in it.
        IERC20(token).approve(address(pad), type(uint256).max);
        uint256 out = pad.sell(token, bought / 6, 0, DL);
        assertGt(out, 0, "holders can still exit while a griefer keeps the migration stuck");
    }

    /// @dev Exact base a FIRST trade must send to walk away with `want` tokens: invert the
    /// constant product at the launch's opening reserves, then gross the trade fee back up.
    /// Closed form rather than a search, because the curve is a pure function of reserves
    /// the view already publishes - and this is the price of ammunition, the whole cost of
    /// taking a launch hostage.
    function _curveCostOfTokens(address freshToken, uint256 want) internal view returns (uint256) {
        Launchpad.LaunchView memory v = pad.getLaunch(freshToken);
        uint256 k = v.virtualBase * v.virtualToken;
        uint256 effIn = _ceilDiv(k, v.virtualToken - want) - v.virtualBase;
        return _ceilDiv(effIn * 10000, 10000 - pad.tradeFeeBps());
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return (a + b - 1) / b;
    }

    /// @dev One hostage attempt: buy exactly enough ammunition as the launch's first trade,
    /// park `perPark` tokens in the band the snap has to cross in each of `venues` pools,
    /// and see whether graduation still goes through.
    function _hostage(uint256 perPark, uint256 venues) internal returns (bool blocked, uint256 cost) {
        (address token, address launchPool) = _curveOriented(false);
        (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();

        cost = _curveCostOfTokens(token, perPark * venues + 1 ether); // +1 token: mints round their pull UP
        _fundWeth(address(this), cost);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, cost, 0, DL);

        // Two is the whole candidate list on this factory, so there is no third park to
        // make: a stack in the 0.05% pool would be parked at nobody.
        _parkTokens(launchPool, token, gradTick, perPark);
        if (venues > 1) _blockTier(token, 10000, gradSqrt, perPark);

        _fundWeth(alice, 20 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        try pad.buy(token, 20 ether, 0, DL) {
            blocked = false;
        } catch {
            blocked = true;
        }
        vm.stopPrank();
    }

    // WHAT A BLOCK ACTUALLY COSTS, bisected rather than asserted, because PoolSnapper
    // quotes these numbers and a number nobody measured is a wish. The answer is small and
    // is NOT claimed to be a deterrent: the ammunition is bought at the bottom of the curve
    // and the parks hand it straight back when they are unwound, so this is a capital
    // lock-up and some gas, not a loss. What ends a block is the rescue in the next test,
    // and its price is set by SNAP_CAP_BPS, not by how many venues there are - which is
    // exactly why spending venues to buy "expensive to block" was a bad trade.
    function test_what_it_costs_to_hold_a_launch_hostage() public {
        // Bisect the smallest park that survives the budget. lo is always crossed (the
        // launch graduates), hi always holds, and the loop closes to 1000 tokens out of
        // millions - four orders finer than the number being reported.
        uint256 lo = 1_000_000 ether;
        uint256 hi = 12_000_000 ether;
        (bool blockedHi,) = _hostage(hi, 2);
        assertTrue(blockedHi, "the search window has to bracket the answer");
        (bool blockedLo,) = _hostage(lo, 2);
        assertFalse(blockedLo, "...from both ends");
        while (hi - lo > 1000 ether) {
            uint256 mid = (lo + hi) / 2;
            (bool blocked,) = _hostage(mid, 2);
            if (blocked) hi = mid;
            else lo = mid;
        }
        (bool atHi, uint256 cost2) = _hostage(hi, 2);
        assertTrue(atHi, "the minimum found really does block");
        (bool atLo,) = _hostage(lo, 2);
        assertFalse(atLo, "...and a thousand tokens less does not");

        // The counterfactual, so the F4 trade-off is a measurement and not an argument:
        // keeping the low tiers as last-resort venues means the same park in one or two more
        // pools, and the extra ammunition is the entire extra cost. Sized off the same park,
        // which is within a percent across tiers (a dearer tier's fee buys the snap slightly
        // fewer tokens with the same budget, so its minimum park is slightly smaller).
        address fresh = _curve(pad, 0);
        uint256 cost3 = _curveCostOfTokens(fresh, 3 * hi + 1 ether);
        uint256 cost4 = _curveCostOfTokens(fresh, 4 * hi + 1 ether);
        assertEq(cost2, _curveCostOfTokens(fresh, 2 * hi + 1 ether), "every launch opens on the same curve");

        console2.log("minimum park that blocks a venue (tokens)", hi);
        console2.log("2 venues (0.3% + 1%, this design), wei ", cost2);
        console2.log("3 venues (0.05% kept as a fallback), wei", cost3);
        console2.log("4 venues (and 0.01% where enabled), wei ", cost4);
        console2.log("bps of the 8-base raise, 2 venues       ", (cost2 * 10000) / 8 ether);
        console2.log("bps of the 8-base raise, 3 venues       ", (cost3 * 10000) / 8 ether);
        console2.log("bps of the 8-base raise, 4 venues       ", (cost4 * 10000) / 8 ether);
        // Sanity, not a threshold: blocking is cheap under every one of these designs, and
        // pretending otherwise is the exact failure this test exists to prevent.
        assertLt(cost4, 0.06 ether, "blocking is cheap - say so, do not call it a deterrent");
    }

    // ...and unlike a permanent brick, that state is cheap for ANYONE to end: buy one
    // venue's parked stack out and graduate in the same transaction, so it cannot be
    // re-parked in between. This is the load-bearing half of the F4 trade - a block is
    // reversible and a 0.05% graduation is not - so what the reversal COSTS is measured
    // here rather than asserted, at the same minimum-cost park the block test uses.
    //
    // The rescuer buys the park out at the griefer's own price and is left holding those
    // tokens; marking them at what the fresh LP will actually pay is the honest way to
    // price it. What is left over is the same b^2/(1+b) the cap bounds, because the rescuer
    // is buying exactly the fill the snap refused: roughly break-even before gas at the
    // minimum, and steeply worse against a park far above it, in which case nobody rescues
    // and the launch stays on its curve. Only the direction where the rescuer pays base is
    // exercised - it is the one where a third party needs nothing but the base asset.
    function test_a_blocked_launch_can_be_rescued_atomically_by_anyone() public {
        (address token, address launchPool) = _curveOriented(false);
        (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();

        uint256 perPark = 6_028_686 ether; // the measured minimum, see the test above
        _fundWeth(address(this), 1 ether);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, _curveCostOfTokens(token, 2 * perPark + 1 ether), 0, DL);
        (int24 tl, int24 tu, uint128 liq) = _parkTokens(launchPool, token, gradTick, perPark);
        _blockTier(token, 10000, gradSqrt, perPark);

        Rescuer r = new Rescuer(pad, weth);
        _fundWeth(address(r), 30 ether);
        r.rescue(token, launchPool, gradSqrt, 20 ether);

        assertTrue(pad.getLaunch(token).graduated, "one cleaned venue is enough");
        assertEq(pad.getLaunch(token).pool, launchPool, "and it graduated where it always meant to");
        _assertMigratedIntact(token, launchPool, gradSqrt);

        // The griefer's position is now base, not tokens: the rescuer filled them at the
        // price they were holding out for, which is why the block ends. Unwind it BEFORE
        // marking the rescue, so the rescuer is not credited with selling back into it -
        // that is the pessimistic order and the one worth quoting.
        IUniswapV3Pool(launchPool).burn(tl, tu, liq);
        (uint128 b0, uint128 b1) =
            IUniswapV3Pool(launchPool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
        assertGt(b0, 0, "the griefer left with base, from the rescuer rather than from the LP");
        assertEq(b1, 0, "and none of the stack they parked");

        uint256 recovered = r.dump(launchPool, token, r.swapTokens());
        uint256 premium = r.swapBase() - recovered;
        console2.log("rescuer paid to clean the venue, wei", r.swapBase());
        console2.log("recovered from the fresh LP, wei    ", recovered);
        console2.log("rescue premium, wei                 ", premium);
        console2.log("bps of the 8-base raise             ", (premium * 10000) / 8 ether);
        assertLt(premium, 0.02 ether, "clearing a minimum-cost block is roughly break-even before gas");
    }

    // Same heal with the tamper pushed the OTHER way: price shoved to the tick ceiling and
    // the park left just above the graduation tick, so the snap sells DOWN into it. This is
    // the direction where the favourable-price argument runs the other way round: the swap
    // still stops at gradSqrt, so everything it sells goes out ABOVE the graduation price.
    function test_grief_parked_liquidity_above_grad_tick_no_longer_bricks() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            (address token, address pool) = _curveOriented(dir == 0);
            (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(pool).slot0();

            _fundWeth(address(this), 5 ether);
            weth.approve(address(pad), type(uint256).max);
            pad.buy(token, 1 ether, 0, DL);

            _nudge(pool, MAX_SQRT_RATIO - 1);
            int24 spacing = IUniswapV3Pool(pool).tickSpacing();
            int24 tl = _alignDown(gradTick, spacing) + spacing;
            IUniswapV3Pool(pool).mint(address(this), tl, tl + spacing, 1, "");
            assertEq(IUniswapV3Pool(pool).liquidity(), 0, "out of range at the ceiling: an emptiness guard sees nothing");

            _graduatingBuy(token);
            assertTrue(pad.getLaunch(token).graduated, "an upward tamper plus a park is not a brick either");
            _assertMigratedIntact(token, pool, gradSqrt);
        }
    }

    // The snapper used to be permissionless and defended itself with "refuse any pool that
    // has liquidity". That guard read IN-RANGE liquidity, which a griefer sets to zero by
    // parking out of range, so it never defended anything - it only handed out a cheap
    // brick (see test_grief_park_in_range_liquidity_no_longer_bricks). Now that the
    // callback settles real money out of the pad's balance, the snapper cannot be a public
    // entry point at all: only the Launchpad may drive it, empty pool or funded.
    function test_snapper_is_launchpad_only() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Seed", "SD", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        address pool = pad.getLaunch(token).pool;
        PoolSnapper snapper = pad.snapper();
        assertEq(snapper.pad(), address(pad), "snapper is bound to its deployer");
        (uint160 cur,,,,,,) = IUniswapV3Pool(pool).slot0();

        bool tokenIsToken0 = IUniswapV3Pool(pool).token0() == token;
        uint160 intoRange = tokenIsToken0 ? uint160(uint256(cur) * 2) : uint160(uint256(cur) / 2);
        vm.prank(attacker);
        vm.expectRevert(PoolSnapper.NotPad.selector);
        snapper.snap(pool, intoRange, address(weth), type(uint256).max, type(uint256).max);

        // Same after a real trade has put live liquidity in range.
        _fundWeth(alice, 2 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();
        assertGt(IUniswapV3Pool(pool).liquidity(), 0, "pool now has live liquidity");
        (uint160 traded,,,,,,) = IUniswapV3Pool(pool).slot0();
        vm.prank(attacker);
        vm.expectRevert(PoolSnapper.NotPad.selector);
        snapper.snap(pool, uint160(uint256(traded) / 2), address(weth), type(uint256).max, type(uint256).max);
        (uint160 unchanged,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(unchanged, traded, "a funded pool's price is untouched");

        // The callback is equally unreachable: at rest there is no pool it will pay for,
        // which is what keeps the pad's standing base allowance inert between graduations.
        vm.prank(attacker);
        vm.expectRevert(PoolSnapper.NotSwapping.selector);
        snapper.uniswapV3SwapCallback(int256(1 ether), int256(0), "");
    }

    // ── The two callback guards, which a mutation run showed no test could see ──
    // Neither is reachable through a pool the canonical factory produced: v3's exact-input
    // accounting can never ask for more than amountSpecified (which IS the budget), and the
    // side it asks to be paid on is fixed by zeroForOne, which the snapper chose. They are
    // the bound on a pool at the other end of the call NOT honouring that - a factory
    // address is constructor-injected, and this is what keeps "at most one launch's cap"
    // true without having to trust it. Reaching them needs a pool the factory would never
    // make, hence LyingPool, and a pad that is not the Launchpad, hence SnapperHarness.
    function test_snap_callback_bounds_what_a_lying_pool_can_take() public {
        SnapperHarness h = new SnapperHarness();
        MockERC20 q = new MockERC20("Q", "Q", 18, 100 ether); // token0, and the quote
        MockERC20 t = new MockERC20("T", "T", 18, 100 ether); // token1
        q.transfer(address(h), 50 ether);
        t.transfer(address(h), 50 ether);
        h.allow(address(q));
        h.allow(address(t));
        // price above target => zeroForOne => the paying side is token0 => the budget in
        // force is maxQuote. LyingPool moves itself onto the target after the callback, so
        // if a guard does not stop the settlement, nothing else will.
        uint160 cur = uint160(2 << 96);
        uint160 target = uint160(1 << 96);

        // Control: a demand that is legal on both axes really does get paid, so the two
        // reverts below are the guards firing and not the harness failing to work.
        LyingPool ok = new LyingPool(address(q), address(t), cur, int256(0.5 ether), int256(0), 1);
        h.snap(address(ok), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 49.5 ether, "the legal settlement went through");

        // M5: over the budget, on the right asset.
        LyingPool greedy = new LyingPool(address(q), address(t), cur, int256(10 ether), int256(0), 1);
        vm.expectRevert(PoolSnapper.Owed.selector);
        h.snap(address(greedy), target, address(q), 1 ether, 1 ether);

        // M6: the wrong asset, deliberately tiny so it slips under the budget check - which
        // is exactly why this is a second guard and not a restatement of the first.
        LyingPool crossed = new LyingPool(address(q), address(t), cur, int256(0), int256(1), 1);
        vm.expectRevert(PoolSnapper.Owed.selector);
        h.snap(address(crossed), target, address(q), 1 ether, 1 ether);

        assertEq(q.balanceOf(address(h)), 49.5 ether, "neither lie moved another wei");
        assertEq(t.balanceOf(address(h)), 50 ether, "and the token side was never touched");
    }

    // F6: the budget has to bound the SNAP, not one callback. Nothing in the v3 interface
    // says a pool calls back once - it is an arbitrary contract at the other end of a CALL -
    // and against a fixed per-call ceiling five callbacks settled five budgets, 5 ether out
    // of a pad that authorised 1. Both halves are asserted: the sum is what gets capped, and
    // the cap is still tight rather than merely finite.
    function test_a_pool_that_calls_back_repeatedly_cannot_settle_more_than_once() public {
        SnapperHarness h = new SnapperHarness();
        MockERC20 q = new MockERC20("Q", "Q", 18, 100 ether);
        MockERC20 t = new MockERC20("T", "T", 18, 100 ether);
        q.transfer(address(h), 50 ether);
        h.allow(address(q));
        uint160 cur = uint160(2 << 96);
        uint160 target = uint160(1 << 96);

        // Five legal-looking demands of 1 ether each against a 1 ether budget. The whole
        // snap unwinds, so the measurable result is that nothing moved at all.
        LyingPool chatty = new LyingPool(address(q), address(t), cur, int256(1 ether), int256(0), 5);
        vm.expectRevert(PoolSnapper.Owed.selector);
        h.snap(address(chatty), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 50 ether, "five budgets is what this used to cost");

        // Tight, not just finite: four callbacks summing to exactly the budget still settle,
        // and the fifth wei over is refused. A remainder that never reached zero would pass
        // the test above by accident.
        LyingPool exact = new LyingPool(address(q), address(t), cur, int256(0.25 ether), int256(0), 4);
        h.snap(address(exact), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 49 ether, "the budget is spendable across callbacks, once");

        LyingPool overByOne = new LyingPool(address(q), address(t), cur, int256(0.25 ether + 1), int256(0), 4);
        vm.expectRevert(PoolSnapper.Owed.selector);
        h.snap(address(overByOne), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 49 ether, "one wei over the total is one wei too far");

        // ...and the remainder is per-snap state, not a leak into the next one: the same
        // harness can still spend a full budget afterwards.
        LyingPool again = new LyingPool(address(q), address(t), cur, int256(1 ether), int256(0), 1);
        h.snap(address(again), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 48 ether, "each snap gets its own budget, whole");
    }

    // ─────────────────────────────────────────────────────────────────────────────
    //  THE POSTCONDITION THE WHOLE DESIGN RESTS ON, ASSERTED ON THE MONEY
    // ─────────────────────────────────────────────────────────────────────────────
    // `snap` ends with `if (cur != target) revert NotSnapped();`. Delete that one line and
    // the suite above still went green on every test that so much as looked at a graduation
    // price, because none of them was in a position to see it: a pool the budget CAN clear
    // arrives on target by arithmetic, so the check is a formality there, and the only state
    // where it decides anything - the budget running out INSIDE somebody's parked position -
    // was reached exclusively by tests that assert which fee TIER the launch landed on.
    // Those died first and for the wrong reason, which is a red suite covering for an
    // untested invariant, not a tested one.
    //
    // What the mutant actually does, measured on the run below rather than reasoned about:
    // the snap spends its whole budget walking into the park, stops 0.5% short in sqrt terms
    // and mints there instead of reverting. The locked LP ends up holding 7.76 base instead
    // of 8 - short by 0.24, which is SNAP_CAP_BPS of the raise to the wei, i.e. the entire
    // budget spent and handed to the griefer - and 195,954,090 tokens instead of 200,000,000.
    // Every holder's LP is 2-3% thinner at a price the attacker picked, permanently, and the
    // launch reports a clean graduation.
    //
    // So this asserts the price DIRECTLY and takes no view on the tier, on purpose: a tier
    // assertion is exactly what was standing in for this one, and it would take the hit
    // first and hide the answer again.
    function test_graduation_mints_at_the_deterministic_price_when_the_budget_runs_out() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            (address token, address launchPool) = _curveOriented(dir == 0);
            (uint160 gradSqrt, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();

            _fundWeth(address(this), 1 ether);
            weth.approve(address(pad), type(uint256).max);
            // Over the cap deliberately. Under it the swap reaches the target on its own and
            // a missing postcondition is invisible; over it the budget is exhausted mid-park,
            // which is the one state the check exists for.
            uint256 stack = pad.buy(token, 0.10409 ether, 0, DL);
            (int24 tl, int24 tu, uint128 liq) = _parkTokens(launchPool, token, gradTick, stack);

            _graduatingBuy(token);

            // Wherever it landed. Read the venue back off the pad and ask IT the price
            // question, so the assertion is about the pool that actually holds the LP.
            address pool = pad.getLaunch(token).pool;
            (uint160 got,,,,,,) = IUniswapV3Pool(pool).slot0();
            assertEq(got, gradSqrt, "the LP minted at the deterministic price, not one the griefer chose");

            // The same question asked of the money, because slot0 is only half of it: a mint
            // consumes its two legs in the SPOT ratio, so the position is what a wrong price
            // actually costs. Tolerances are the wei `_sink` holds back, nothing else -
            // the mutant misses these by 2.4e17 and 4.0e24.
            (uint256 lpBase, uint256 lpTok) = _lockedLp(token);
            assertGe(lpBase, 8 ether - 1e4, "the whole raise is inside the locked position");
            assertGe(lpTok, 190_000_000 ether - 1e7, "...and the whole reserved supply with it"); // pad v3.2: 190M

            // And the other end of the same transfer: over the cap the park is refused, not
            // crossed, so there is no base on their side of it to collect. This is where the
            // 0.24 goes when the postcondition is missing.
            IUniswapV3Pool(launchPool).burn(tl, tu, liq);
            (uint128 b0, uint128 b1) =
                IUniswapV3Pool(launchPool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
            assertEq(dir == 0 ? b1 : b0, 0, "the budget bought them nothing, because it was never spent");
        }
    }

    // ── pickVenue is the entry that holds the purse, and nothing was testing its gate ──
    // The pad grants the snapper an UNBOUNDED standing allowance on base (Launchpad's
    // constructor: `base.approve(address(snapper), type(uint256).max)`), so every bound on
    // what the snapper may spend is really a bound on who may ask it to spend. `snap` has
    // its own coverage above. `pickVenue` had none: deleting its `msg.sender != pad` line
    // broke nothing in the suite, and it is the WIDER of the two doors, because pickVenue
    // reaches `snap` through `this.snap(...)` - which admits `address(this)` by design, for
    // the try/catch. The gate on pickVenue IS the gate on that branch.
    //
    // What is on the other side is not a griefing budget, it is the balance sheet: the pad
    // holds every LIVE curve's collected base in one account, and the caller of pickVenue
    // chooses the pool, the target and both budgets.
    function test_pickVenue_is_pad_only_and_nothing_else_reaches_the_standing_allowance() public {
        address token = _curve(pad, 0);
        _fundWeth(bob, 5 ether);
        vm.startPrank(bob);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 5 ether, 0, DL); // a live curve, mid-bonding: real money, no LP yet
        vm.stopPrank();
        uint256 padBase = weth.balanceOf(address(pad));
        assertGt(padBase, 4 ether, "the pad is holding a live curve's raise");

        PoolSnapper snapper = pad.snapper();
        assertEq(
            weth.allowance(address(pad), address(snapper)), type(uint256).max, "...against a standing, unbounded allowance"
        );

        // A venue of the attacker's own making, quoting base as token0 and demanding all of
        // it, then reporting itself onto the target so the postcondition has no objection.
        // Nothing downstream of the caller gate would stop this: the asset is the one the
        // budget names and the amount is inside the budget, because the attacker set both.
        LyingPool sink = new LyingPool(address(weth), token, uint160(2 << 96), int256(padBase), int256(0), 1);
        vm.prank(attacker);
        vm.expectRevert(PoolSnapper.NotPad.selector);
        snapper.pickVenue(address(sink), address(factory), token, address(weth), uint160(1 << 96), padBase, padBase);

        assertEq(weth.balanceOf(address(pad)), padBase, "not a wei of a live curve's raise left the pad");
        assertEq(weth.balanceOf(address(sink)), 0, "and the attacker's venue was paid nothing");
        // The curve is untouched by the attempt, which is the point of it reverting rather
        // than being clamped: no state to unwind afterwards.
        assertFalse(pad.getLaunch(token).graduated, "the launch is exactly where it was");
    }

    // The price encoder's two guards, which nothing reached either. Both are the difference
    // between a named revert and something strictly worse than a revert: a zero reserve does
    // NOT divide by zero here, it multiplies by zero, so `encodeSqrtPrice` RETURNS 0 - a
    // price - and the pool it seeds dies later inside TickMath under a one-letter v3 revert
    // string that names neither this contract nor the reserve that was wrong.
    function test_encode_sqrt_price_refuses_a_zero_reserve_instead_of_returning_a_zero_price() public {
        PoolSnapper snapper = pad.snapper();
        // Control: the real graduation ratio, so the reverts below are the guards firing and
        // not the call being broken. 8 base against 200M tokens is what every curve migrates at.
        assertEq(
            uint256(snapper.encodeSqrtPrice(8 ether, 200_000_000 ether)),
            uint256(15845632502852867518708790),
            "the deterministic graduation price"
        );
        vm.expectRevert(PoolSnapper.BadReserves.selector);
        snapper.encodeSqrtPrice(0, 200_000_000 ether);
        vm.expectRevert(PoolSnapper.BadReserves.selector);
        snapper.encodeSqrtPrice(8 ether, 0);
        // The ceiling on the other side, for the same reason: a ratio too big for the 160
        // bits v3 stores a price in is refused rather than truncated into a price nobody
        // chose. uint160(sqrtX96) on its own would silently keep the low 160 bits.
        vm.expectRevert(PoolSnapper.SqrtOverflow.selector);
        snapper.encodeSqrtPrice(type(uint256).max, 1);
    }

    // ── the two `+= spacing` corrections in singleSidedMint, which nothing reached ──
    // `singleSidedMint` promises a range strictly to ONE side of spot, so the other token is
    // never required: token0 above, token1 below. `_alignUp`/`_alignDown` do that on their
    // own for every tick that is not a multiple of the tier's spacing, which is 59 ticks out
    // of every 60 on the 0.3% tier - so both corrections are dead code in almost every run,
    // and deleting either one broke nothing in the suite.
    //
    // The 60th tick is not a curiosity. `initialize` is called with a price the pad computes,
    // graduation targets a fixed ratio, and `_sink` fires at whatever spot the mint left
    // behind, so "spot lands exactly on a boundary" is an ordinary outcome rather than an
    // adversarial one. Without the correction the range starts AT the tick holding spot,
    // which straddles it, and a position meant to cost one asset silently demands the other -
    // out of a Launchpad balance that belongs to other launches.
    //
    // So this pins spot exactly on a boundary and then asserts the promise on the MONEY:
    // the mint is actually performed and the other token's pool balance must not move.
    function test_single_sided_ranges_never_straddle_spot_on_a_tick_boundary() public {
        PoolSnapper snapper = pad.snapper();
        MockERC20 a = new MockERC20("A", "A", 18, 1_000_000 ether);
        MockERC20 b = new MockERC20("B", "B", 18, 1_000_000 ether);
        address pool = factory.createPool(address(a), address(b), pad.FEE_TIER());
        // Tick 0 is a multiple of the 0.3% tier's 60-tick spacing, which is the only state in
        // which either correction does anything at all.
        IUniswapV3Pool(pool).initialize(TickMath.getSqrtRatioAtTick(0));
        (, int24 cur,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(cur, int256(0), "spot sits exactly on a tick-spacing boundary");

        address t0 = IUniswapV3Pool(pool).token0();
        address t1 = IUniswapV3Pool(pool).token1();

        // token0 is the asset a range ABOVE spot holds, so the range has to start above it.
        (int24 l0, int24 u0, uint128 liq0) = snapper.singleSidedMint(pool, t0, 1_000 ether);
        assertGt(l0, cur, "a token0-only range starts strictly above spot");
        uint256 held1 = IERC20(t1).balanceOf(pool);
        IUniswapV3Pool(pool).mint(address(this), l0, u0, liq0, "");
        assertGt(IERC20(t0).balanceOf(pool), 0, "the position is real, not an empty range");
        assertEq(IERC20(t1).balanceOf(pool), held1, "and it needed not one wei of the other token");

        // ...and token1 is the asset a range BELOW spot holds. A mint does not move price, so
        // spot is still on the boundary for this half.
        (int24 l1, int24 u1, uint128 liq1) = snapper.singleSidedMint(pool, t1, 1_000 ether);
        assertLt(u1, cur, "a token1-only range ends strictly below spot");
        uint256 held0 = IERC20(t0).balanceOf(pool);
        IUniswapV3Pool(pool).mint(address(this), l1, u1, liq1, "");
        assertGt(IERC20(t1).balanceOf(pool), 0, "likewise real");
        assertEq(IERC20(t0).balanceOf(pool), held0, "...and likewise free of the other side");
    }

    // ── the two lines that put the snapper back to sleep, which nothing was watching ──
    // `snap` clears `swapPool` and `swapLeft` after the swap returns. Deleting both broke
    // nothing in the suite, and the reason the existing coverage cannot see it is precise:
    // the at-rest callback test asks a snapper that has NEVER snapped, so its state is zero
    // for a reason that has nothing to do with these lines.
    //
    // What survives without them is a standing spend authority. `swapLeft` is a REMAINDER, so
    // a snap that came in under budget leaves the difference armed, and `swapPool` leaves a
    // named address entitled to draw it - against the pad's unbounded base allowance, with no
    // snap in progress and nobody having asked for one. It is inert through a pool the
    // canonical factory built, which is exactly why it needs a pool that is not one: that is
    // the same reasoning the two callback guards are already tested under, and the same tools.
    function test_a_snap_disarms_itself_and_leaves_no_budget_behind() public {
        SnapperHarness h = new SnapperHarness();
        MockERC20 q = new MockERC20("Q", "Q", 18, 100 ether);
        MockERC20 t = new MockERC20("T", "T", 18, 100 ether);
        q.transfer(address(h), 50 ether);
        h.allow(address(q));
        uint160 cur = uint160(2 << 96);
        uint160 target = uint160(1 << 96);

        // A snap that comes in UNDER budget, which is the ordinary case: it settles a quarter
        // of what it was authorised for and leaves three quarters of a budget lying around.
        LyingPool thrifty = new LyingPool(address(q), address(t), cur, int256(0.25 ether), int256(0), 1);
        h.snap(address(thrifty), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 49.75 ether, "the snap spent a quarter of its budget");

        // The snap is over. The same pool asking again - out of band, no swap in flight - has
        // to find the door shut, not three quarters of a budget waiting for it.
        PoolSnapper bare = h.snapper(); // hoisted: an intermediate call would eat the prank
        vm.prank(address(thrifty));
        vm.expectRevert(PoolSnapper.NotSwapping.selector);
        bare.uniswapV3SwapCallback(int256(0.75 ether), int256(0), abi.encode(address(q)));
        assertEq(q.balanceOf(address(h)), 49.75 ether, "not a wei more moved after the snap ended");

        // ...and the next snap still gets a WHOLE budget, so this is the state being cleared
        // rather than the budget being consumed by the refused call.
        LyingPool next_ = new LyingPool(address(q), address(t), cur, int256(1 ether), int256(0), 1);
        h.snap(address(next_), target, address(q), 1 ether, 1 ether);
        assertEq(q.balanceOf(address(h)), 48.75 ether, "each snap is armed fresh and disarmed after");
    }

    // The whole A3 design exists because Launchpad has no room to carry a swap callback.
    function test_launchpad_still_fits_eip170() public view {
        assertLe(address(pad).code.length, 24576, "Launchpad within the EIP-170 limit");
    }

    /// @dev What the LOCKED position actually holds, in (base, token), read off the pool
    /// rather than off anything the graduation reported. Deliberately not the pool's ERC-20
    /// balances: those also contain the griefer's own parked position and the burned sink,
    /// so they cannot tell a correctly-priced LP from a robbed one. Liquidity plus the range
    /// plus spot is the position and nothing else.
    function _lockedLp(address token) internal view returns (uint256 baseAmt, uint256 tokenAmt) {
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        (uint128 L,,,,) = IUniswapV3Pool(v.pool).positions(
            keccak256(abi.encodePacked(address(pad.locker()), v.tickLower, v.tickUpper))
        );
        (uint160 cur,,,,,,) = IUniswapV3Pool(v.pool).slot0();
        uint160 a = TickMath.getSqrtRatioAtTick(v.tickLower);
        uint160 b = TickMath.getSqrtRatioAtTick(v.tickUpper);
        // Two nested mulDivs, not one: sqrtCur * sqrtUpper overflows uint256 outright on the
        // ordering where the launch token is token1 (spot ~4e32, upper ~1.5e48).
        uint256 amount0 = Math.mulDiv(Math.mulDiv(uint256(L), 1 << 96, cur), uint256(b) - cur, b);
        uint256 amount1 = Math.mulDiv(uint256(L), uint256(cur) - a, 1 << 96);
        bool tokenIsToken0 = IUniswapV3Pool(v.pool).token0() == token;
        return tokenIsToken0 ? (amount1, amount0) : (amount0, amount1);
    }

    /// @dev Push an unfunded pool's price to `target` the way a griefer would: a 1-wei
    /// swap with the target as its limit. Free, because zero liquidity owes nothing.
    function _nudge(address pool, uint160 target) internal {
        (uint160 cur,,,,,,) = IUniswapV3Pool(pool).slot0();
        IUniswapV3Pool(pool).swap(address(this), cur > target, int256(1), target, "");
    }

    // v3 swap callback so this contract can act as the griefer (zero-liquidity pool => 0 owed).
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (amount0Delta > 0) IERC20(IUniswapV3Pool(msg.sender).token0()).transfer(msg.sender, uint256(amount0Delta));
        if (amount1Delta > 0) IERC20(IUniswapV3Pool(msg.sender).token1()).transfer(msg.sender, uint256(amount1Delta));
    }

    // ...and the mint callback so it can park liquidity, which is the whole second-order attack.
    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        if (amount0Owed > 0) IERC20(IUniswapV3Pool(msg.sender).token0()).transfer(msg.sender, amount0Owed);
        if (amount1Owed > 0) IERC20(IUniswapV3Pool(msg.sender).token1()).transfer(msg.sender, amount1Owed);
    }

    function _alignDown(int24 tick, int24 spacing) internal pure returns (int24) {
        int24 r = tick % spacing;
        if (r < 0) r += spacing;
        return tick - r;
    }

    // ── MEDIUM (14): curve buy slippage must be enforced on the NET, post-tax amount ──
    // The anti-snipe premium is QUOTE-side now (owner request 2026-11-11), so the only token-side
    // cut on a curve buy is the base creator tax. A gross check would still let a buyer land under
    // the minimum they signed for; the bound must bite on the NET the buyer walks away with.
    // Measured against a TWIN opened in the same block (identical createdAt => identical decayed
    // premium), so the expected net comes out of the contract, not from re-derived curve math.
    function test_curve_buy_slippage_uses_the_post_tax_amount() public {
        address twin = _curveTaxed(200, 3000, 600); // 30% premium (quote-side), decays over 10 min
        address token = _curveTaxed(200, 3000, 600);

        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        // the reference, struck by the contract on the twin: gross returned, net lands in the wallet
        uint256 gross = pad.buy(twin, 1 ether, 0, DL);
        uint256 net = IERC20(twin).balanceOf(alice);
        assertLt(net, gross, "the base creator tax came off the gross, token-side");

        // asking for the gross as a minimum must fail: the buyer only receives `net`
        vm.expectRevert(Launchpad.Slippage.selector);
        pad.buy(token, 1 ether, gross, DL);
        // one wei above what is actually deliverable still fails (the bound is tight)
        vm.expectRevert(Launchpad.Slippage.selector);
        pad.buy(token, 1 ether, net + 1, DL);
        // asking for exactly the net succeeds, and that is what lands in the wallet
        uint256 got = pad.buy(token, 1 ether, net, DL);
        vm.stopPrank();
        assertEq(got, gross, "buy() still reports the gross curve output (presale accounting)");
        assertEq(IERC20(token).balanceOf(alice), net, "buyer received exactly the net minimum");
    }

    // ── and the SELL side of the same floor, which nothing was checking at all ──
    // `buy` has the test above and both router legs have one; `sell` had neither, so deleting
    // `if (!(baseOut >= minBaseOut)) revert Slippage();` broke nothing in the suite. What that
    // line protects is not exotic - it is the only number in the call that matches what the
    // seller receives. `baseOut` is struck AFTER the platform trade fee and AFTER the creator
    // sell tax, both of which move with configuration the seller does not control, so without
    // it a seller who signed for a minimum is paid whatever the reserves happen to say once
    // somebody else has traded in front of them.
    //
    // Measured against a TWIN launch rather than against re-derived curve arithmetic: the
    // expected number comes out of the contract, so the test cannot agree with a broken
    // formula by copying it. The twins share a block, hence a `createdAt`, hence an identical
    // decayed tax - the one input that is not a constant.
    function test_curve_sell_slippage_is_measured_on_what_the_seller_actually_receives() public {
        address twin = _curveTaxed(200, 3000, 600); // 30% premium (quote-side), so fee and base tax are both live
        address token = _curveTaxed(200, 3000, 600);

        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(twin, 1 ether, 0, DL);
        pad.buy(token, 1 ether, 0, DL);
        uint256 stack = IERC20(token).balanceOf(alice); // post-tax, i.e. what is actually sellable
        assertEq(IERC20(twin).balanceOf(alice), stack, "two identical launches, identically opened");
        IERC20(twin).approve(address(pad), type(uint256).max);
        IERC20(token).approve(address(pad), type(uint256).max);

        // The reference, struck by the contract itself on the twin.
        uint256 deliverable = pad.sell(twin, stack, 0, DL);
        assertGt(deliverable, 0, "the reference sell is a real one");

        // One wei above it must fail, or the bound is decoration rather than a bound.
        vm.expectRevert(Launchpad.Slippage.selector);
        pad.sell(token, stack, deliverable + 1, DL);

        uint256 before = weth.balanceOf(alice);
        uint256 out = pad.sell(token, stack, deliverable, DL);
        vm.stopPrank();
        assertEq(out, deliverable, "asking for exactly what is deliverable goes through");
        assertEq(
            weth.balanceOf(alice) - before, deliverable, "...and that is what reached the wallet, fee and tax already off"
        );
    }

    // The anti-snipe cap stays on the GROSS curve output on purpose - metering the net would let
    // a sniper pull a bigger slice through the same cap. The premium is QUOTE-side now, so the only
    // token-side cut is the base tax; the cap is armed strictly BETWEEN the net and the gross, so
    // only a GROSS-metered cap bites here (metering the net would let this buy through).
    function test_max_buy_cap_is_metered_on_the_gross_output() public {
        address token = _curveTaxed(200, 0, 0);
        uint256 gross = _grossBuy(token, 1 ether);
        uint256 net = gross - (gross * 200) / 10000; // base 2%, token-side

        uint256 cap = (gross + net) / 2; // between net and gross
        uint16 capBps = uint16((cap * 10000) / pad.TOTAL_SUPPLY());
        uint256 capTokens = (pad.TOTAL_SUPPLY() * capBps) / 10000;
        assertGt(gross, capTokens, "gross is over the cap");
        assertLt(net, capTokens, "net is under the cap");
        vm.prank(creator);
        pad.armMaxBuy(token, 1 hours, capBps);

        _fundWeth(alice, 5 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
    }

    // ── MEDIUM (13): un-allowlisting the canonical base must not brick launching ──
    // Every launch and every open presale's finalize used to revert BadQuote, freezing
    // contributor deposits until the 7-day refund grace.
    function test_launch_survives_the_canonical_base_being_un_allowlisted() public {
        pad.setQuote(address(weth), false);
        assertFalse(pad.quoteAllowed(address(weth)), "base is off the allowlist");

        vm.startPrank(creator);
        address curveTok = pad.launch(
            Launchpad.LaunchParams("C", "C", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        // an explicitly-named base is treated the same as the default
        address lpTok = pad.launch(
            Launchpad.LaunchParams("V", "V", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(weth), 0, 0, 0, address(0))
        );
        // ...while a genuinely unlisted quote is still rejected
        MockERC20 rand = new MockERC20("Rando", "RND", 18, 0);
        vm.expectRevert(Launchpad.BadQuote.selector);
        pad.launch(
            Launchpad.LaunchParams("R", "R", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(rand), 0, 0, 0, address(0))
        );
        vm.stopPrank();
        assertEq(pad.getLaunch(curveTok).quote, address(weth), "curve launched against the base");
        assertEq(pad.getLaunch(lpTok).quote, address(weth), "v3lp launched against the base");

        // and the curve still trades + graduates with the base off the allowlist
        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(curveTok, 10 ether, 0, DL);
        vm.stopPrank();
        assertTrue(pad.getLaunch(curveTok).graduated, "graduation unaffected");
    }

    // ── SECURITY (8): the platform owner must not be able to starve the holder slice ──
    // setExcluded used to accept owner(); excluding holders until totalShares fell under
    // MIN_ACCRUE_SHARES routed the ENTIRE holders slice to the creator on every distribute.
    function test_owner_cannot_exclude_holders_to_redirect_dividends() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, address(0x1234))
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        assertEq(vault.owner(), address(this), "this test contract is the platform owner");

        _fundWeth(alice, 5 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 3 ether, 0, alice, DL);
        vm.stopPrank();
        assertGt(vault.sharesOf(alice), 0, "alice is an eligible holder");

        // the owner can no longer pull her shares (nor re-include anything)
        vm.expectRevert(bytes("vault: auth"));
        vault.setExcluded(alice, true);
        vm.expectRevert(bytes("vault: auth"));
        vault.setExcluded(address(vault), false);
        // ...and neither can anyone else who is not the launchpad
        vm.prank(creator);
        vm.expectRevert(bytes("vault: auth"));
        vault.setExcluded(alice, true);
        assertTrue(vault.sharesOf(alice) > 0 && !vault.excluded(alice), "alice keeps her shares");

        // proof it matters: the holder slice actually accrues to her
        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, IERC20(token).balanceOf(alice) / 2, 0, alice, DL);
        vm.stopPrank();
        vault.distribute();
        assertGt(vault.withdrawableOf(alice), 0, "holders slice still reaches the holder");
    }

    /// @dev The PRE-TAX curve output for `baseIn`, replicating _curveBuy so the expected
    /// numbers below are derived, not guessed.
    function _grossBuy(address token, uint256 baseIn) internal view returns (uint256) {
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        uint256 effIn = baseIn - (baseIn * uint256(pad.tradeFeeBps())) / 10000;
        return L.virtualToken - (L.virtualBase * L.virtualToken) / (L.virtualBase + effIn);
    }

    /// @dev A curve launch carrying an elevated launch tax that decays to `baseTax`.
    function _curveTaxed(uint16 baseTax, uint16 launchTax, uint32 window) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams("Taxed", "TXD", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, baseTax, Launchpad.LpMode.LOCK, launchTax, window, address(0), 0, 0, 0, address(0))
        );
    }

    // ── LOW: rotating the vault creator/marketing must keep the dividend exclusion set in sync ──
    function test_vault_rotate_creator_marketing_syncs_exclusion() public {
        address MKT = address(0x1234);
        address newCreator = address(0xBEEF);
        address newMkt = address(0xCAFE);
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, MKT)
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        // both the creator and marketing tax buckets are excluded at launch
        assertTrue(vault.excluded(creator), "creator excluded at launch");
        assertTrue(vault.excluded(MKT), "marketing excluded at launch");

        // rotate creator: new one excluded, old one becomes an ordinary holder again.
        // setCreator/setMarketing are creator-gated (not platform-owner), so prank as the creator.
        vm.prank(creator);
        vault.setCreator(newCreator);
        assertTrue(vault.excluded(newCreator), "new creator excluded");
        assertFalse(vault.excluded(creator), "old creator re-included");

        // rotate marketing likewise (now authorized by the NEW creator)
        vm.prank(newCreator);
        vault.setMarketing(newMkt);
        assertTrue(vault.excluded(newMkt), "new marketing excluded");
        assertFalse(vault.excluded(MKT), "old marketing re-included");
    }

    // ── BLOCKER: the creator must not be able to UN-exclude the pool, the locker or the fee
    // bucket by rotating a role THROUGH one of them. ──
    //
    // `_rotateExcluded` re-includes the address leaving a role, and its "still system
    // excluded" guard was a hardcoded list of five addresses - `address(this)`, `launchpad`,
    // `DEAD`, `creator`, `marketing` - which is exactly the set the CONSTRUCTOR excludes and
    // contains none of the three the LAUNCH excludes. So two `onlyCreator` calls, both of
    // which the creator is entitled to make, permanently handed the pool a share of every
    // dividend:
    //
    //     setMarketing(pool)     // the pool is now "the marketing wallet", still excluded
    //     setMarketing(anyone)   // the pool is rotated out and RE-INCLUDED, with shares
    //                            // equal to its whole token balance
    //
    // and nothing in this contract ever excludes a pool again. On the v2 venue the pair holds
    // the entire tradeable supply, so a launch page advertising "holders 30%" would pay
    // holders a rounding error. The fix is a `systemExcluded` flag written by `setExcluded`
    // itself; this test is what says it is written, and the same shape is checked for all
    // three of the launch's own exclusions.
    function test_a_creator_cannot_un_exclude_the_pool_by_rotating_a_role_through_it() public {
        address MKT = address(0x1234);
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, MKT)
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        address pool = pad.getLaunch(token).pool;

        assertTrue(vault.excluded(pool), "the pool is excluded at launch");
        assertTrue(vault.systemExcluded(pool), "and it is excluded BY THE SYSTEM, not by a role");
        assertGt(IERC20(token).balanceOf(pool), 0, "the pool holds the tradeable supply");
        uint256 sharesBefore = vault.totalShares();

        // The two calls. Both are the creator's to make and neither is refused.
        vm.startPrank(creator);
        vault.setMarketing(pool);
        vault.setMarketing(address(0xCAFE));
        vm.stopPrank();

        assertTrue(vault.excluded(pool), "the pool is STILL excluded after being rotated through");
        assertEq(vault.sharesOf(pool), 0, "and it took no shares");
        assertEq(vault.totalShares(), sharesBefore, "so the holders' share base did not move");
    }

    /// The same, for the other two addresses the launch wires - and for the CREATOR role, whose
    /// rotation must keep working, because `systemExcluded` is deliberately not set for it.
    function test_the_launchs_own_exclusions_all_survive_a_role_rotation() public {
        address MKT = address(0x1234);
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, MKT)
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        address[3] memory wired = [pad.getLaunch(token).pool, address(pad.locker()), pad.feeRecipient()];

        // The MARKETING role, because it is the one a creator can rotate both ways: handing the
        // CREATOR role to a contract address is a one-way trip (only that address can hand it
        // back), so the marketing round trip is the reachable form of the attack.
        for (uint256 i; i < wired.length; i++) {
            assertTrue(vault.systemExcluded(wired[i]), "wired at launch");
            vm.startPrank(creator);
            vault.setMarketing(wired[i]);
            vault.setMarketing(MKT);
            vm.stopPrank();
            assertTrue(vault.excluded(wired[i]), "and still excluded after a round trip through the marketing role");
            assertEq(vault.sharesOf(wired[i]), 0);
        }
        // ORDINARY ROTATION STILL WORKS. The wallet leaving a role is meant to become a plain
        // holder again; only the system exclusions are permanent.
        vm.prank(creator);
        vault.setMarketing(address(0xCAFE));
        assertFalse(vault.excluded(MKT), "the old marketing wallet is an ordinary holder again");
        assertFalse(vault.systemExcluded(MKT));
    }

    // ── SECURITY: the platform admin (vault Ownable owner) must NOT be able to redirect the
    // creator's tax stream (setSplit(0,0)+setCreator) - those are creator-gated now. ──
    function test_platform_admin_cannot_seize_creator_tax() public {
        address MKT = address(0x1234);
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, MKT)
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        // this test contract is the Launchpad admin == the vault Ownable owner, but NOT the creator
        vm.expectRevert(bytes("vault: not creator"));
        vault.setSplit(0, 0);
        vm.expectRevert(bytes("vault: not creator"));
        vault.setCreator(address(this));
        // the creator can change their own split
        vm.prank(creator);
        vault.setSplit(1000, 1000);
        assertEq(vault.holdersBps(), 1000);
    }

    // ── LOW: an elevated launch tax with a zero window must be rejected ──
    function test_launch_tax_without_window_reverts() public {
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.LtDur.selector);
        pad.launch(Launchpad.LaunchParams("A", "A", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 0, address(0), 0, 0, 0, address(0)));
        // window set but tax not elevated -> also rejected
        vm.expectRevert(Launchpad.LtDur.selector);
        pad.launch(Launchpad.LaunchParams("B", "B", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 100, 3600, address(0), 0, 0, 0, address(0)));
        // consistent config is fine
        address ok = pad.launch(Launchpad.LaunchParams("C", "C", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 3600, address(0), 0, 0, 0, address(0)));
        assertEq(LaunchToken(ok).currentTaxBps(), 2000, "elevated tax actually applies");
        vm.stopPrank();
    }

    // ── MEDIUM: router.buy slippage is enforced on the NET (post-tax) amount ──
    function test_router_buy_slippage_uses_net_received() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Tax", "TX", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        // find the pre-tax pool output via a no-minimum probe
        _fundWeth(alice, 2 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 net = router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();
        uint256 poolOut = net + IERC20(token).balanceOf(creator);
        assertGt(poolOut, net, "tax was taken");

        // A second identical buy with minOut set to the PRE-TAX amount must revert,
        // because the buyer only nets ~94% - the old code let this through.
        _fundWeth(bob, 2 ether);
        vm.startPrank(bob);
        weth.approve(address(router), type(uint256).max);
        vm.expectRevert(bytes("slippage"));
        router.buy(token, 1 ether, poolOut, bob, DL);
        vm.stopPrank();
    }

    // ── the router's SELL floor and its deadline, neither of which anything reached ──
    // The buy side has a test for each of these ideas and the sell side had neither, so
    // deleting `require(baseOut >= minBaseOut, "slippage")` broke nothing in the suite - and
    // neither did deleting the router's `require(block.timestamp <= deadline, "expired")`,
    // because the only deadline test here exercises the CURVE's copy on the Launchpad, which
    // is a different line in a different contract.
    //
    // `baseOut` is struck after the platform fee AND the token's sell tax, the two components
    // a seller does not control, so it is the only figure in the call that means what a caller
    // takes `minBaseOut` to mean. The reference below is taken FROM the router rather than
    // re-derived, so the test cannot agree with a broken formula by copying it.
    function test_router_sell_floor_and_deadline_bind_the_numbers_the_caller_signed() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Tax", "TX", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        _fundWeth(alice, 5 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 3 ether, 0, alice, DL);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 chunk = IERC20(token).balanceOf(alice) / 4;

        // The quote: what this size fetched a moment ago, net of fee and tax.
        uint256 quoted = router.sell(token, chunk, 0, alice, DL);
        assertGt(quoted, 0, "the reference sell is a real one");

        // ...and the book has now moved against the next seller of the same size, which is
        // exactly the state a sandwich manufactures on purpose. Signing for `quoted` must not
        // execute against it.
        vm.expectRevert(bytes("slippage"));
        router.sell(token, chunk, quoted, alice, DL);

        uint256 got = router.sell(token, chunk, 0, alice, DL);
        assertLt(got, quoted, "the second sell really did fetch less, so the floor was not decoration");

        // Both router legs carry their own deadline, and neither was being read.
        vm.warp(1000);
        vm.expectRevert(bytes("expired"));
        router.buy(token, 1 ether, 0, alice, 999);
        vm.expectRevert(bytes("expired"));
        router.sell(token, chunk, 0, alice, 999);
        vm.stopPrank();
    }

    // ── deadline enforcement ──
    function test_expired_deadline_reverts() public {
        address token = _curve(pad, 0);
        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        vm.warp(1000);
        vm.expectRevert(Launchpad.Expired.selector);
        pad.buy(token, 1 ether, 0, 999);
        vm.stopPrank();
    }

    // ── FEATURE: V3-LP can pair against a non-base quote (USDC) ──
    function test_v3lp_pairs_with_usdc_quote_and_trades() public {
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6, 0);
        pad.setQuote(address(usdc), true);

        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("UsdcTok", "UT", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(usdc), 0, 0, 0, address(0))
        );
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertEq(L.quote, address(usdc), "quote recorded as USDC");
        assertEq(factory.getPool(token, address(usdc), pad.FEE_TIER()), L.pool, "pool is token/USDC");
        assertEq(router.poolFor(token), L.pool, "router resolves the USDC pool");
        assertEq(weth.balanceOf(L.pool), 0, "no WETH in a USDC-paired pool");

        // buy with USDC, then sell back for USDC - proceeds are in USDC, not WETH
        usdc.mint(alice, 1_000_000_000); // 1,000 USDC (6dp)
        vm.startPrank(alice);
        usdc.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 100_000_000, 0, alice, DL); // 100 USDC
        assertGt(got, 0, "bought token with USDC");
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 back = router.sell(token, got, 0, alice, DL);
        vm.stopPrank();
        assertGt(back, 0, "sold token back for USDC");
        assertGt(usdc.balanceOf(alice), 0, "received USDC proceeds");
    }

    function test_curve_rejects_non_base_quote() public {
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6, 0);
        pad.setQuote(address(usdc), true);
        vm.prank(creator);
        vm.expectRevert(Launchpad.BaseOnly.selector);
        pad.launch(Launchpad.LaunchParams("C", "C", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(usdc), 0, 0, 0, address(0)));
    }

    function test_disallowed_quote_reverts() public {
        MockERC20 rand = new MockERC20("Rando", "RND", 18, 0);
        vm.prank(creator);
        vm.expectRevert(Launchpad.BadQuote.selector);
        pad.launch(Launchpad.LaunchParams("D", "D", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(rand), 0, 0, 0, address(0)));
    }

    // ── FEATURE: fee split (creator/holders/marketing) + claim-based dividends ──
    function test_fee_split_dividends_and_push() public {
        address MKT = address(0x1234);
        vm.prank(creator);
        // 6% tax, split: 40% holders, 20% marketing, 40% creator (of the tax)
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, MKT)
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        assertTrue(address(vault) != address(0), "vault deployed for split launch");

        // alice + bob buy → become dividend holders; buy tax (token) accrues to the vault
        _fundWeth(alice, 5 ether);
        _fundWeth(bob, 5 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 3 ether, 0, alice, DL);
        vm.stopPrank();
        vm.startPrank(bob);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 2 ether, 0, bob, DL);
        vm.stopPrank();
        assertGt(vault.sharesOf(alice), 0, "alice is a holder");
        assertGt(vault.sharesOf(bob), 0, "bob is a holder");
        assertEq(vault.sharesOf(token), 0, "excluded addrs hold no shares");

        // a sell generates QUOTE sell-tax to the vault
        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, IERC20(token).balanceOf(alice) / 2, 0, alice, DL);
        vm.stopPrank();

        uint256 mktTokBefore = IERC20(token).balanceOf(MKT);
        uint256 mktWethBefore = weth.balanceOf(MKT);
        vault.distribute(); // permissionless split
        assertGt(IERC20(token).balanceOf(MKT), mktTokBefore, "marketing got the token (buy-tax) cut");
        assertGt(weth.balanceOf(MKT), mktWethBefore, "marketing got the quote (sell-tax) cut");

        // holders can claim their pro-rata QUOTE dividends
        uint256 bobDiv = vault.withdrawableOf(bob);
        assertGt(bobDiv, 0, "bob accrued quote dividends");
        uint256 bobWethBefore = weth.balanceOf(bob);
        vm.prank(bob);
        vault.claim();
        assertEq(weth.balanceOf(bob), bobWethBefore + bobDiv, "bob claimed exactly his dividends");

        // owner (this test == platform owner) can push extra quote to holders ("split the MW")
        vm.deal(address(this), 1 ether);
        weth.deposit{value: 1 ether}();
        weth.approve(address(vault), 1 ether);
        uint256 aliceBefore = vault.withdrawableOf(alice);
        vault.pushToHolders(1 ether);
        assertGt(vault.withdrawableOf(alice), aliceBefore, "push-to-holders raised dividends");

        // split config is owner-only
        vm.prank(alice);
        vm.expectRevert();
        vault.setSplit(1000, 1000);
    }

    // ── the tier migration's vault exclusion, which nothing was checking ──
    // When graduation walks off the launch tier, everything keyed on the pool address has to
    // follow it. Most of those records are re-derived downstream from `L.pool`; the
    // RewardsVault's exclusion set is the one that is NOT. It is written once, at launch, for
    // the pool the launch OPENED on, and deleting the migration's `setExcluded(pool, true)`
    // broke nothing in the suite.
    //
    // What that leaves is not a bookkeeping wart. The graduated pool holds the ENTIRE locked
    // LP, which is 200M of a 1,000M supply - more than every real holder put together at any
    // plausible distribution - and an unexcluded address with shares draws holder dividends
    // pro rata. So the pool would quietly become the largest dividend recipient in the token,
    // permanently, paid out of the quote that belongs to the holders. The exclusion is the
    // only thing between those two states, so this asserts the flag AND the share count.
    function test_a_tier_migration_carries_the_vault_exclusion_to_the_new_pool() public {
        address MKT = address(0x1234);
        vm.prank(creator);
        // 40% holders / 20% marketing: the split is what makes a vault exist at all.
        address token = pad.launch(
            Launchpad.LaunchParams("Div", "DIV", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 4000, 2000, MKT)
        );
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        assertTrue(address(vault) != address(0), "a split launch gets a vault");
        address launchPool = pad.getLaunch(token).pool;
        assertTrue(vault.excluded(launchPool), "the launch-time pool is excluded at launch");

        // Force the migration the same way the sibling tests do: a park too big to fill.
        (, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();
        _fundWeth(address(this), 1 ether);
        weth.approve(address(pad), type(uint256).max);
        uint256 stack = pad.buy(token, 0.10409 ether, 0, DL);
        _parkTokens(launchPool, token, gradTick, stack);
        _graduatingBuy(token);

        address pool = pad.getLaunch(token).pool;
        assertTrue(pool != launchPool, "the launch moved tier, which is the state under test");
        assertTrue(vault.excluded(pool), "...and the exclusion moved with it");
        assertEq(vault.sharesOf(pool), 0, "the pool earns no holder dividends on the LP it holds");
        // The size of what was at stake, so this is not merely a flag being asserted. The LP is
        // 200M tokens against a share base of everyone who actually bought, so an unexcluded
        // pool would draw a fifth of every dividend the token ever pays, to nobody, forever.
        uint256 lp = IERC20(token).balanceOf(pool);
        assertGt(lp, 189_000_000 ether, "the new pool holds the whole locked LP (190M, pad v3.2)");
        assertGe((lp * 10000) / (vault.totalShares() + lp), 2000, "which is over 20% of every dividend");
    }

    // ── FEATURE: platform takes 1%/trade on pool trades (router) ──
    function test_platform_fee_on_router_trades() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Plat", "PLT", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        uint256 feeBefore = weth.balanceOf(feeRecipient);
        _fundWeth(alice, 2 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 1 ether, 0, alice, DL); // 1% of 1 WETH → platform
        vm.stopPrank();
        assertApproxEqRel(weth.balanceOf(feeRecipient) - feeBefore, 0.01 ether, 0.001e18, "platform got ~1% of the buy");
    }

    // ── FEATURE: LP timelock - min 3 months, owner-only unlock/extend/transfer ──
    function test_timelock_min_lock_and_owner_only_unlock() public {
        // this test contract deployed `pad`, so it IS the platform owner of the locker
        TimelockLocker locker = pad.locker();
        assertEq(locker.owner(), address(this), "deployer is platform owner");

        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("Locked", "LK", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        (, , uint64 unlockTime, bool exists, , bool unlockable) = locker.lockInfo(token);
        assertTrue(exists, "position locked");
        assertGe(unlockTime, block.timestamp + locker.MIN_LOCK(), "lock floored to 3 months");
        assertFalse(unlockable, "not unlockable yet");

        // fees are claimable any time (generate some, then collect)
        _fundWeth(alice, 3 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 2 ether, 0, alice, DL);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, got, 0, alice, DL);
        vm.stopPrank();
        locker.collectFees(token); // no revert, principal untouched

        // A STRANGER CAN DO NONE OF THE THREE, and each refusal is now named rather than
        // caught by a bare `expectRevert()` - a generic catch here would have gone on passing
        // when `unlock` changed shape underneath it, which is exactly what it did.
        vm.startPrank(alice);
        vm.expectRevert(bytes("locker: not authorized"));
        locker.unlock(token);
        vm.expectRevert();
        locker.extendLock(token, unlockTime + 1 days);
        vm.expectRevert(bytes("locker: not beneficiary"));
        locker.transferBeneficiary(token, alice);
        vm.stopPrank();

        // even the owner cannot unlock before the timelock
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(token);

        // What each party may do PRE-unlock, and they are different lists. `extendLock` is the
        // owner's and can only push the date further out; `transferBeneficiary` is the
        // BENEFICIARY'S ALONE - the platform cannot move where a lock pays.
        locker.extendLock(token, unlockTime + 30 days);
        vm.prank(creator);
        locker.transferBeneficiary(token, bob);

        // THE RECIPIENT IS A PROPERTY OF THE LOCK, NOT AN ARGUMENT. After the (extended) lock
        // the owner may release it, and it pays whoever the beneficiary is - bob, per the
        // transfer above. The old custodial call is refused rather than obeyed, which is the
        // whole of the change: "the platform picks where the LP goes" is dead on both entry
        // points, and this asserts it on the surviving one instead of assuming it.
        vm.warp(unlockTime + 30 days + 1);
        vm.expectRevert(bytes("locker: to is not the beneficiary"));
        locker.unlock(token, address(0xBEEF));

        uint256 bobT = IERC20(token).balanceOf(bob);
        uint256 bobQ = weth.balanceOf(bob);
        (uint256 a0, uint256 a1) = locker.unlock(token);
        assertTrue(a0 > 0 || a1 > 0, "principal withdrawn");
        assertTrue(
            IERC20(token).balanceOf(bob) > bobT || weth.balanceOf(bob) > bobQ,
            "principal went to the BENEFICIARY, not to an address the caller named"
        );
        assertEq(IERC20(token).balanceOf(address(0xBEEF)), 0, "and nothing reached the address the owner asked for");
        (, , , , bool withdrawn, ) = locker.lockInfo(token);
        assertTrue(withdrawn, "marked withdrawn");
    }

    /// Principal withdrawal is not a trade. The locker collects through its own existing
    /// exemption, then pays the recorded beneficiary; neither creator nor transferee gets
    /// a standing tax exemption. The two runs prove recipient rights and equal FULL payouts.
    function test_unlockingV3PrincipalPaysFullAmountWithoutCreatingTradingExemptions() public {
        TimelockLocker locker = pad.locker();
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "UnlockLevy", "ULV", "u",
                Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK,
                0, 0, address(0), 0, 3000, 2000, address(0xBEA5)
            )
        );
        address vault = pad.getLaunch(token).vault;
        assertTrue(vault != address(0), "a vault, so the levy is owed to somebody other than the creator");
        assertFalse(LaunchToken(token).taxExempt(creator), "the creator is exempt - R4-2 has been reverted");

        // Trade against it so the locked position holds both sides, then run the clock out.
        _fundWeth(alice, 3 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 2 ether, 0, alice, DL);
        vm.stopPrank();
        (,, uint64 unlockTime,,,) = locker.lockInfo(token);
        vm.warp(unlockTime + 1);
        locker.collectFees(token); // genuine swap fees keep their existing split
        assertEq(locker.PRINCIPAL_ROUTING_VERSION(), 2);

        // TWO RUNS FROM THE SAME STATE. `unlock` no longer takes a recipient, so "unlock to a
        // stranger" is now spelled by MOVING the beneficiary - which is the only way the
        // destination can change at all, and it is the beneficiary's own call to make. The
        // claim under test is unchanged: the levy does not care who is being paid.
        uint256 snap = vm.snapshotState();
        uint256 vault0 = IERC20(token).balanceOf(vault);
        uint256 plat0 = IERC20(token).balanceOf(feeRecipient);
        uint256 creator0 = IERC20(token).balanceOf(creator);
        (uint256 c0, uint256 c1) = locker.unlock(token); // beneficiary is still the creator
        bool tokenIs0 = IUniswapV3Pool(pad.getLaunch(token).pool).token0() == token;
        uint256 creatorPrincipal = tokenIs0 ? c0 : c1;
        uint256 creatorGot = IERC20(token).balanceOf(creator) - creator0;
        uint256 creatorLevy = IERC20(token).balanceOf(vault) - vault0;
        uint256 creatorPlatform = IERC20(token).balanceOf(feeRecipient) - plat0;
        assertFalse(LaunchToken(token).taxExempt(creator));

        vm.revertToState(snap);
        vault0 = IERC20(token).balanceOf(vault);
        plat0 = IERC20(token).balanceOf(feeRecipient);
        vm.prank(creator);
        locker.transferBeneficiary(token, address(0xBEEF));
        (uint256 s0, uint256 s1) = locker.unlock(token);
        uint256 strangerPrincipal = tokenIs0 ? s0 : s1;
        uint256 strangerGot = IERC20(token).balanceOf(address(0xBEEF));
        uint256 strangerLevy = IERC20(token).balanceOf(vault) - vault0;
        uint256 strangerPlatform = IERC20(token).balanceOf(feeRecipient) - plat0;
        assertFalse(LaunchToken(token).taxExempt(address(0xBEEF)));
        assertGt(creatorPrincipal, 0, "exercise a real principal withdrawal");
        assertEq(creatorGot, creatorPrincipal, "creator receives every principal token");
        assertEq(strangerGot, strangerPrincipal, "transferred beneficiary receives every principal token");
        assertEq(creatorGot, strangerGot, "recipient identity does not change principal accounting");
        assertEq(creatorLevy, 0, "principal is not trading revenue for the rewards vault");
        assertEq(strangerLevy, 0);
        assertEq(creatorPlatform, 0, "principal is not platform trading revenue");
        assertEq(strangerPlatform, 0);
        assertEq(IERC20(token).balanceOf(address(locker)), 0, "no principal stranded in locker");
    }

    // ─────────────────────────────────────────────────────────────────────────────
    //  F1: THE ROUTER HAS TO FOLLOW THE VENUE WALK, NOT A FEE TIER
    // ─────────────────────────────────────────────────────────────────────────────
    // Moving graduation onto a fallback tier made the launch-time pool abandonable, and
    // the router still resolved its pool as getPool(token, quote, feeTier) - the address
    // the launch walked AWAY from. Once the griefer withdraws their park that pool is
    // empty, and an exact-input swap into an empty pool does not revert: it consumes
    // nothing and reports it. buy() handed back 0 tokens and left the base in the router
    // with no way out; sell() returned 0 base and kept the whole stack. With a real minOut
    // it merely reverted, which is the same token being untradeable for every ordinary
    // user. The venue now comes from the pad's own record, so both halves are gone.

    function test_router_follows_a_tier_migration_and_strands_nothing() public {
        for (uint256 dir = 0; dir < 2; dir++) {
            address victim = address(uint160(0xF1F10000 + dir)); // fresh per direction: balances are asserted absolutely
            (address token, address launchPool) = _curveOriented(dir == 0);
            (, int24 gradTick,,,,,) = IUniswapV3Pool(launchPool).slot0();

            // The verifier's over-cap park: too big to be worth filling, so graduation
            // refuses the trade and takes the launch to another tier entirely.
            _fundWeth(address(this), 1 ether);
            weth.approve(address(pad), type(uint256).max);
            uint256 stack = pad.buy(token, 0.10409 ether, 0, DL);
            (int24 tl, int24 tu, uint128 liq) = _parkTokens(launchPool, token, gradTick, stack);
            _graduatingBuy(token);

            address venue = pad.getLaunch(token).pool;
            assertTrue(venue != launchPool, "the launch graduated onto a fallback tier");
            assertEq(
                factory.getPool(token, address(weth), pad.FEE_TIER()),
                launchPool,
                "the fee-tier derivation still names the pool the launch abandoned"
            );
            assertEq(router.poolFor(token), venue, "the router resolves the pad's record instead");
            assertEq(LaunchToken(token).pair(), venue, "and the token names the same venue");

            // The griefer takes their park back. THIS is the state the old derivation
            // confiscated a trade in: a real, initialized, completely empty pool.
            IUniswapV3Pool(launchPool).burn(tl, tu, liq);
            IUniswapV3Pool(launchPool).collect(address(this), tl, tu, type(uint128).max, type(uint128).max);
            assertEq(IUniswapV3Pool(launchPool).liquidity(), 0, "the abandoned pool holds nothing");
            uint256 staleWeth = weth.balanceOf(launchPool);
            uint256 staleTok = IERC20(token).balanceOf(launchPool);

            // BUY: real tokens, and the base has to show up in the CURRENT venue. The
            // 0.99 is exact on purpose - it is the whole post-fee input, so it doubles as
            // the proof that the swap was filled in full rather than partly consumed.
            uint256 venueWeth = weth.balanceOf(venue);
            _fundWeth(victim, 1 ether);
            vm.startPrank(victim);
            weth.approve(address(router), type(uint256).max);
            uint256 got = router.buy(token, 1 ether, 0, victim, DL);
            vm.stopPrank();
            assertGt(got, 0, "the buy filled");
            assertEq(IERC20(token).balanceOf(victim), got, "the tokens landed on the buyer");
            assertEq(weth.balanceOf(venue), venueWeth + 0.99 ether, "paid for out of the current venue");

            // SELL: the round trip pays out in base, again from the current venue.
            vm.startPrank(victim);
            IERC20(token).approve(address(router), type(uint256).max);
            uint256 back = router.sell(token, got, 0, victim, DL);
            vm.stopPrank();
            assertGt(back, 0, "the sell paid out");
            assertEq(weth.balanceOf(victim), back, "the base landed on the seller");
            assertEq(IERC20(token).balanceOf(victim), 0, "and the stack really left them");

            // Nothing stuck on either leg, and the abandoned pool was never touched.
            assertEq(weth.balanceOf(address(router)), 0, "no base stranded in the router");
            assertEq(IERC20(token).balanceOf(address(router)), 0, "no tokens stranded in the router");
            assertEq(weth.balanceOf(launchPool), staleWeth, "the abandoned pool was paid nothing");
            assertEq(IERC20(token).balanceOf(launchPool), staleTok, "...and took nothing");
        }
    }

    // A curve's graduation venue is claimed and priced at LAUNCH, so "getPool returned an
    // address" never meant "there is a market here". Nothing is minted into it until
    // graduation, so a trade fills with zero - the same confiscation, reachable on every
    // curve in its bonding phase. The router refuses instead of finding out.
    function test_router_refuses_a_curve_that_has_not_graduated() public {
        address token = _curve(pad, 0);
        address gradPool = pad.getLaunch(token).pool;
        assertTrue(gradPool != address(0), "the venue is claimed at launch");
        assertEq(LaunchToken(token).pair(), address(0), "but the token has no live venue yet");
        assertEq(IUniswapV3Pool(gradPool).liquidity(), 0, "and there is nothing in it to trade against");

        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        vm.expectRevert(bytes("no pool"));
        router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();
        assertEq(weth.balanceOf(alice), 1 ether, "the base never left the buyer");
    }

    // ...and the same refusal for a token the pad never launched, even when a pool for it
    // exists at exactly the tier the old derivation would have picked. "Whatever is at the
    // derived address" is not a venue this router will pay.
    function test_router_refuses_a_token_this_pad_never_launched() public {
        MockERC20 rogue = new MockERC20("Rogue", "RG", 18, 1_000 ether);
        address rp = factory.createPool(address(rogue), address(weth), pad.FEE_TIER());
        IUniswapV3Pool(rp).initialize(1 << 96);
        assertTrue(rp != address(0), "a pool does exist at the derived address");
        assertEq(router.poolFor(address(rogue)), address(0), "the pad has no record of it");

        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        vm.expectRevert(bytes("no pool"));
        router.buy(address(rogue), 1 ether, 0, alice, DL);
        vm.stopPrank();
    }

    // The swap callback is an open entry point, so its `data` is attacker-written. It can
    // only name WHICH launch to authenticate against: getting paid means BEING that
    // launch's recorded venue, and the pad records nothing but v3 factory pools, which is
    // an address space no attacker can deploy into.
    function test_forged_swap_callback_cannot_be_paid() public {
        (address token,) = _curveOriented(false);
        _graduatingBuy(token);
        address venue = pad.getLaunch(token).pool;
        assertTrue(venue != address(0), "graduated");

        // Give the callback something worth stealing. (The router never holds funds
        // between trades - that is what the full-fill rule buys - so this is a donation.)
        _fundWeth(address(this), 1 ether);
        weth.transfer(address(router), 1 ether);

        // Naming the real launch does not help: this contract is not its venue.
        vm.expectRevert(bytes("callback: bad pool"));
        router.uniswapV3SwapCallback(int256(1 ether), int256(0), abi.encode(token, address(weth)));
        // Naming a token with no record at all is the degenerate version of the same lie.
        vm.expectRevert(bytes("callback: bad pool"));
        router.uniswapV3SwapCallback(int256(1 ether), int256(0), abi.encode(address(0xDEAD), address(weth)));
        assertEq(weth.balanceOf(address(router)), 1 ether, "nothing left the router");
    }

    // The last line, proven directly: even if a record ever named a venue with no
    // liquidity, an exact-input swap that fills with ZERO must revert rather than keep the
    // input. Only a stub can produce that state now that the router refuses anything the
    // real pad has not recorded, which is the point - the guard is what makes the
    // confiscation impossible instead of merely unreachable.
    function test_a_venue_that_fills_with_nothing_reverts_instead_of_keeping_the_input() public {
        StaleToken stale = new StaleToken();
        address emptyPool = factory.createPool(address(stale), address(weth), pad.FEE_TIER());
        IUniswapV3Pool(emptyPool).initialize(1 << 96);
        stale.setPair(emptyPool);
        LaunchRouter r = new LaunchRouter(
            address(factory), address(weth), pad.FEE_TIER(), address(new StalePad(address(weth), emptyPool))
        );
        assertEq(r.poolFor(address(stale)), emptyPool, "the stub records a venue with nothing in it");

        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(r), type(uint256).max);
        vm.expectRevert(bytes("partial fill"));
        r.buy(address(stale), 1 ether, 0, alice, DL); // used to return 0 and keep the WETH
        vm.stopPrank();
        assertEq(weth.balanceOf(alice), 1 ether, "the buyer still has every wei");
        assertEq(weth.balanceOf(address(r)), 0, "and the router kept none of it");
    }
}

/// @dev A third party ending a blocked graduation. Buying one venue's parked stack out and
/// triggering the migration have to land in ONE transaction, or the griefer simply re-parks
/// in between - which is the whole reason this is a contract and not two calls from an EOA.
contract Rescuer is IUniswapV3SwapCallback {
    Launchpad internal immutable pad;
    WETH9 internal immutable weth;
    uint160 internal constant MIN_SQRT = 4295128739;
    uint160 internal constant MAX_SQRT = 1461446703485210103287273052203988822378723970342;

    // The rescue leg on its own, so its economics can be priced without the ordinary
    // market buy that rides along with it.
    uint256 public swapBase; // base paid to clean the venue
    uint256 public swapTokens; // what cleaning it left us holding

    constructor(Launchpad p, WETH9 w) {
        pad = p;
        weth = w;
    }

    function rescue(address token, address pool, uint160 gradSqrt, uint256 buyBase) external {
        (uint160 cur,,,,,,) = IUniswapV3Pool(pool).slot0();
        // Take the parked position off them at their own price. Unprofitable by exactly the
        // gap SNAP_CAP_BPS is sized to keep small, which is what makes this worth doing.
        (int256 a0, int256 a1) =
            IUniswapV3Pool(pool).swap(address(this), cur > gradSqrt, int256(buyBase), gradSqrt, "");
        bool tokenIsToken0 = IUniswapV3Pool(pool).token0() == token;
        swapBase = uint256(tokenIsToken0 ? a1 : a0);
        swapTokens = uint256(-(tokenIsToken0 ? a0 : a1));
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, buyBase, 0, type(uint256).max);
    }

    /// @dev Mark the rescued tokens at what the graduated LP will actually pay for them.
    function dump(address pool, address token, uint256 amount) external returns (uint256 baseOut) {
        bool t0 = IUniswapV3Pool(pool).token0() == token;
        (int256 a0, int256 a1) =
            IUniswapV3Pool(pool).swap(address(this), t0, int256(amount), t0 ? MIN_SQRT + 1 : MAX_SQRT - 1, "");
        baseOut = uint256(-(t0 ? a1 : a0));
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata) external override {
        if (a0 > 0) IERC20(IUniswapV3Pool(msg.sender).token0()).transfer(msg.sender, uint256(a0));
        if (a1 > 0) IERC20(IUniswapV3Pool(msg.sender).token1()).transfer(msg.sender, uint256(a1));
    }
}

/// @dev Stands in for the Launchpad so a bare PoolSnapper can be driven directly - it binds
/// `pad` to whoever deploys it. The callback guards are unreachable from the real pad by
/// construction, so this is the only way to put a hostile pool in front of them.
contract SnapperHarness {
    PoolSnapper public immutable snapper;

    constructor() {
        snapper = new PoolSnapper();
    }

    function allow(address token) external {
        IERC20(token).approve(address(snapper), type(uint256).max);
    }

    function snap(address pool, uint160 target, address quote, uint256 maxQuote, uint256 maxToken)
        external
        returns (int256)
    {
        return snapper.snap(pool, target, quote, maxQuote, maxToken);
    }
}

/// @dev A pool that does not honour v3's swap accounting: it demands whatever it was built
/// to demand, then reports itself onto the target so nothing downstream objects. Everything
/// that stops it has to be a guard in the callback.
contract LyingPool {
    address public token0;
    address public token1;
    uint160 public price;
    int256 internal d0;
    int256 internal d1;
    // How many times one swap calls back. v3 calls back once; nothing in the interface says
    // it must, and a ceiling checked per call is not a ceiling on the swap.
    uint256 internal calls;

    constructor(address t0, address t1, uint160 p, int256 a0, int256 a1, uint256 n) {
        token0 = t0;
        token1 = t1;
        price = p;
        d0 = a0;
        d1 = a1;
        calls = n;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (price, 0, 0, 0, 0, 0, true);
    }

    function swap(address, bool, int256, uint160 limit, bytes calldata data) external returns (int256, int256) {
        for (uint256 i; i < calls; ++i) {
            IUniswapV3SwapCallback(msg.sender).uniswapV3SwapCallback(d0, d1, data);
        }
        price = limit;
        return (d0, d1);
    }
}

/// @dev A launchpad and a token that AGREE on a venue holding nothing, which is the state
/// the abandoned-tier bug put real launches into. It takes a stub to reach it now that the
/// router only trades what the real pad recorded, and that is exactly why it is worth
/// building: it puts the full-fill guard on its own, with nothing else standing in front.
contract StalePad {
    address internal immutable q;
    address internal immutable p;

    constructor(address quote_, address pool_) {
        q = quote_;
        p = pool_;
    }

    function quoteOf(address) external view returns (address) {
        return q;
    }

    function poolOf(address) external view returns (address) {
        return p;
    }

    function feeRecipient() external view returns (address) {
        return address(this);
    }

    // Zero, so the amount that reaches the swap is the amount the buyer signed for and the
    // "not one wei kept" assertion needs no arithmetic.
    function tradeFeeBps() external pure returns (uint16) {
        return 0;
    }
}

/// @dev The token half of the same stub: enough LaunchToken surface for the router to
/// resolve and settle a trade, with a `pair` the test points wherever it likes.
contract StaleToken is MockERC20 {
    address public pair;

    constructor() MockERC20("Stale", "STL", 18, 1_000_000 ether) {}

    function setPair(address p) external {
        pair = p;
    }

    function currentTaxBps() external pure returns (uint16) {
        return 0;
    }

    function treasury() external view returns (address) {
        return address(this);
    }
}
