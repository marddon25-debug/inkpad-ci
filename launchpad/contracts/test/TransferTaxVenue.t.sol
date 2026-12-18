// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice THE ONE RULE `LaunchToken._update` IS, ON ITS OWN.
///
///     if (p != address(0) && (from == p || (to == p && v2Venue)) && !taxExempt[from] && !taxExempt[to])
///
/// A leg is levied when the venue is on exactly one end of it - EXCEPT the leg INTO a v3 pool,
/// which never is. That asymmetry is not a detail: it is the single fact the whole
/// `feeOnTransferLegs` field is derived from ("none" on a curve, "buy" on v3, "both" on v2), it
/// is why the app's v3 sell tax has to live in `LaunchRouter` instead, and it is why a v3 pool
/// does not revert every sell. Everything the product SAYS about what a trade costs on which
/// venue is downstream of these four cells.
///
/// It had one test. Mutating `(to == p && v2Venue)` to `(to == p)` - taxing the leg into a v3
/// pool - failed exactly 1 of 317, because the two tokens that a v3 sell normally passes
/// through (`LaunchRouter`, the launchpad) are both tax-exempt, so every routed path in the
/// suite was blind to it. The uncovered case is the one that matters most: a seller who routes
/// AROUND this app, straight at the pool, the way every aggregator does.
///
/// So this file covers the rule twice, deliberately at two different altitudes:
///
///   PART A - the matrix, directly. Four cells (v3/v2 x buy/sell) plus the three ways a leg can
///     fall outside the rule entirely, asserted on the token alone with a venue that is just an
///     address. No pool, no router, no graduation: nothing between the assertion and the branch.
///
///   PART B - the consequence, on a REAL Uniswap v3 pool, taken by a stranger with no
///     exemption. This is the half a unit test cannot state: a short credit does not "leak" on
///     v3, it makes `swap` revert on its own input check, and the venue is gone. Part B fails by
///     REVERTING, which is what a mainnet holder would experience.
contract TransferTaxVenueTest is Test {
    uint256 constant SUPPLY = 1_000_000_000 ether;
    uint16 constant RATE = 200; // 2%, the MEME cap
    uint256 constant DL = type(uint256).max;

    // Venue stand-ins for PART A. The token does not inspect its venue - `pair` is an address
    // and the branch is an address comparison - so a plain address is the HONEST fixture here:
    // it leaves the pool's own behaviour out of a test about the token's.
    address constant V3POOL = address(0x3333);
    address constant V2PAIR = address(0x2222);

    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address feeRecipient = address(0xFEE);

    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        pad.setRouter(address(new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad))));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  PART A - the matrix
    // ─────────────────────────────────────────────────────────────────────────

    /// A token whose launchpad is THIS TEST, which is the only way to reach `setPair` /
    /// `setV2Pair` (both `onlyLaunchpad`) without building a graduation around them. The
    /// constructor mints the supply to its launchpad and exempts it, so seeding a venue or a
    /// trader below is untaxed and every levy measured afterwards is the one under test.
    function _token(uint16 launchTaxBps, uint32 launchTaxDuration) internal returns (LaunchToken t) {
        t = new LaunchToken("Rule", "RULE", SUPPLY, creator, "ipfs://rule", RATE, launchTaxBps, launchTaxDuration, creator);
        assertEq(t.launchpad(), address(this), "this test is the launchpad, or nothing below can be set up");
        assertEq(t.treasury(), creator, "no vault wired - the levy lands on the creator, where it can be counted");
        assertFalse(t.taxExempt(creator), "the treasury is NOT exempt (see the constructor); the fixtures rely on it");
    }

    function _seed(LaunchToken t, address who, uint256 amt) internal {
        uint256 before = t.balanceOf(who);
        t.transfer(who, amt); // from the launchpad, which is exempt - nothing is levied here
        assertEq(t.balanceOf(who) - before, amt, "seeding must not be levied, or the fixture is not the fixture");
    }

    /// Move `amt` and report BOTH numbers, always: what the recipient was credited and what the
    /// treasury took. Asserting one without the other is how "the levy is right" and "the
    /// counterparty got the rest" drift apart - `_update` writes them in two statements.
    function _move(LaunchToken t, address from, address to, uint256 amt)
        internal
        returns (uint256 credited, uint256 levied)
    {
        address treasury = t.treasury();
        assertTrue(to != treasury && from != treasury, "a fixture that trades with the treasury cannot measure the treasury");
        uint256 toBefore = t.balanceOf(to);
        uint256 tBefore = t.balanceOf(treasury);
        vm.prank(from);
        t.transfer(to, amt);
        credited = t.balanceOf(to) - toBefore;
        levied = t.balanceOf(treasury) - tBefore;
        assertEq(credited + levied, amt, "the leg conserves: whatever was not levied was credited");
    }

    /// THE FOUR CELLS. Both directions, both venues, one test, so the ASYMMETRY is visible as a
    /// difference between two lines rather than spread over two files.
    ///
    /// This is the direct kill for `(to == p && v2Venue)` -> `(to == p)`: cell 2 says the pool
    /// must be credited the gross, and under that mutation it is credited the net.
    function test_the_venue_and_the_direction_together_decide_the_levy() public {
        uint256 amt = 1_000_000 ether;
        uint256 levy = (amt * RATE) / 10000;
        assertGt(levy, 0, "the measurement is vacuous at this size/rate - fix the test, not the code");

        // ── a v3 POOL: `setPair` names the venue and leaves `v2Venue` false ──
        LaunchToken v3 = _token(0, 0);
        v3.setPair(V3POOL);
        assertEq(v3.pair(), V3POOL, "the venue is named");
        assertFalse(v3.v2Venue(), "`setPair` must never arm the sell leg - it is not that function");
        _seed(v3, V3POOL, 10 * amt);
        _seed(v3, alice, 10 * amt);

        // (1) v3 BUY - the leg OUT of the pool. Levied on every venue.
        (uint256 credited, uint256 levied) = _move(v3, V3POOL, bob, amt);
        assertEq(levied, levy, "v3 BUY: the leg out of a v3 pool is levied at the configured rate");
        assertEq(credited, amt - levy, "v3 BUY: and the buyer is credited the NET, which is why v3 is fee-on-transfer on buys");

        // (2) v3 SELL - the leg INTO the pool. NEVER levied. Part B is what this costs if it is.
        (credited, levied) = _move(v3, alice, V3POOL, amt);
        assertEq(levied, 0, "v3 SELL: the leg INTO a v3 pool must not be levied");
        assertEq(credited, amt, "v3 SELL: the pool must be credited the GROSS - a net credit reverts its own swap");

        // ── a v2 PAIR: `setV2Pair` names the venue AND arms the sell leg, in one statement ──
        LaunchToken v2 = _token(0, 0);
        v2.setV2Pair(V2PAIR);
        assertEq(v2.pair(), V2PAIR, "the venue is named");
        assertTrue(v2.v2Venue(), "`setV2Pair` arms the sell leg - without it cells 3-4 measure nothing");
        _seed(v2, V2PAIR, 10 * amt);
        _seed(v2, alice, 10 * amt);

        // (3) v2 BUY - the same leg as (1), and it answers the same. The venue changes the SELL
        // side and nothing else, which is the half of the rule an over-eager fix would break.
        (credited, levied) = _move(v2, V2PAIR, bob, amt);
        assertEq(levied, levy, "v2 BUY: the leg out of a v2 pair is levied at the same rate");
        assertEq(credited, amt - levy, "v2 BUY: and the buyer is credited the net");

        // (4) v2 SELL - the leg INTO the pair. Levied, which is the whole point of `v2Venue`
        // and the reason a graduated launch is fee-on-transfer on BOTH legs.
        (credited, levied) = _move(v2, alice, V2PAIR, amt);
        assertEq(levied, levy, "v2 SELL: the leg INTO a v2 pair IS levied - this is what `v2Venue` buys");
        assertEq(credited, amt - levy, "v2 SELL: the pair is credited the NET, and prices the swap off it");
    }

    /// THE THREE WAYS A LEG FALLS OUTSIDE THE RULE. Each one is a term of the condition, and a
    /// mutation that drops any of them leaves the other cells above unchanged.
    function test_a_leg_with_no_venue_on_it_is_never_levied_on_either_venue() public {
        uint256 amt = 1_000_000 ether;

        // (a) NO VENUE AT ALL - `pair == address(0)`, which is precisely a launch still on the
        //     bonding curve. The launchpad charges the curve's own legs; an ordinary transfer
        //     between two holders is untaxed, and `feeOnTransferLegs: "none"` says so.
        LaunchToken curve = _token(0, 0);
        assertEq(curve.pair(), address(0), "a pre-graduation launch has no venue");
        _seed(curve, alice, 10 * amt);
        (uint256 credited, uint256 levied) = _move(curve, alice, bob, amt);
        assertEq(levied, 0, "no venue: nothing is levied");
        assertEq(credited, amt, "no venue: the whole transfer arrives");
        // and not even a transfer to the address the venue WILL be is taxed before it is one
        (credited, levied) = _move(curve, alice, V2PAIR, amt);
        assertEq(levied, 0, "no venue: an address that is not yet the pair is not the pair");

        // (b) NEITHER END IS THE VENUE, on both armed shapes. A holder paying a holder is not a
        //     trade, and a token that levied it would be taxing wallets rather than a market.
        LaunchToken v3 = _token(0, 0);
        v3.setPair(V3POOL);
        _seed(v3, V3POOL, 10 * amt);
        _seed(v3, alice, 10 * amt);
        (credited, levied) = _move(v3, alice, bob, amt);
        assertEq(levied, 0, "v3: a holder-to-holder transfer is not a trade");
        assertEq(credited, amt, "v3: and arrives whole");

        LaunchToken v2 = _token(0, 0);
        v2.setV2Pair(V2PAIR);
        _seed(v2, V2PAIR, 10 * amt);
        _seed(v2, alice, 10 * amt);
        (credited, levied) = _move(v2, alice, bob, amt);
        assertEq(levied, 0, "v2: a holder-to-holder transfer is not a trade either - arming the sell leg did not change that");
        assertEq(credited, amt, "v2: and arrives whole");

        // (c) AN EXEMPT END, in both directions on both venues. The exempt set is what lets the
        //     locker collect fees out of the pool and the launchpad seed a venue; it has to
        //     work on the leg INTO a v2 pair too, or a graduation would tax its own seeding.
        v3.setExempt(alice, true);
        (credited, levied) = _move(v3, V3POOL, alice, amt);
        assertEq(levied, 0, "v3 BUY to an exempt recipient is not levied");
        (credited, levied) = _move(v3, alice, V3POOL, amt);
        assertEq(levied, 0, "v3 SELL from an exempt sender is not levied (it never was)");

        v2.setExempt(alice, true);
        (credited, levied) = _move(v2, V2PAIR, alice, amt);
        assertEq(levied, 0, "v2 BUY to an exempt recipient is not levied");
        (credited, levied) = _move(v2, alice, V2PAIR, amt);
        assertEq(levied, 0, "v2 SELL from an exempt sender is not levied");
        assertEq(credited, amt, "and the pair is credited the gross, exactly as the seeding path needs");
    }

    /// THE SALES AXIS READS THE SAME RULE FROM THE OTHER SIDE. `boughtVolume` is advanced by
    /// `from == p` alone - a SELL must never advance it, on either venue, or a wash trader
    /// retires the anti-snipe premium for the price of a round trip. On v3 the sell leg does not
    /// even enter the branch; on v2 it enters it and must still be ignored, which is the case
    /// that can rot silently.
    function test_only_a_buy_advances_the_sales_axis_on_either_venue() public {
        uint256 amt = 1_000_000 ether;

        LaunchToken v2 = _token(3000, 1 hours); // an elevated launch tax is what creates the axis
        assertGt(v2.launchTaxVolume(), 0, "the SALES axis is armed, or this test measures nothing");
        v2.setV2Pair(V2PAIR);
        _seed(v2, V2PAIR, 10 * amt);
        _seed(v2, alice, 10 * amt);

        _move(v2, V2PAIR, bob, amt);
        uint256 afterBuy = v2.boughtVolume();
        assertEq(afterBuy, amt, "v2: the buy advanced the axis by what was bought");
        _move(v2, alice, V2PAIR, amt);
        assertEq(v2.boughtVolume(), afterBuy, "v2: a LEVIED sell must not advance the axis");
        _move(v2, alice, bob, amt);
        assertEq(v2.boughtVolume(), afterBuy, "v2: nor an ordinary transfer");

        LaunchToken v3 = _token(3000, 1 hours);
        v3.setPair(V3POOL);
        _seed(v3, V3POOL, 10 * amt);
        _seed(v3, alice, 10 * amt);

        _move(v3, V3POOL, bob, amt);
        afterBuy = v3.boughtVolume();
        assertEq(afterBuy, amt, "v3: the buy advanced the axis");
        _move(v3, alice, V3POOL, amt);
        assertEq(v3.boughtVolume(), afterBuy, "v3: an UNLEVIED sell must not advance it either");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  PART B - the consequence, on a real Uniswap v3 pool
    // ─────────────────────────────────────────────────────────────────────────

    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    /// A curve bought out into a real, two-sided, real-price v3 pool. No graduator is wired, so
    /// `_graduate` takes the v3 path - the one every V3LP launch and every non-BNB graduation
    /// lands on.
    function _graduatedOntoV3() internal returns (address token, address pool) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "V3Coin", "V3C", "ipfs://v3", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                RATE, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 10 ether, 0, DL); // GRAD_BASE_TARGET is 8 ether - this crosses it
        vm.stopPrank();
        assertTrue(pad.getLaunch(token).graduated, "the curve graduated");
        pool = pad.getLaunch(token).pool;
        assertGt(IERC20(token).balanceOf(pool), 0, "the pool holds the token side");
        assertGt(weth.balanceOf(pool), 0, "and the quote side - a one-sided pool cannot be sold into");
    }

    /// THE CASE THE SUITE HAD NO COVERAGE OF, AND THE REASON IT HAD NONE: every v3 sell path in
    /// the suite passes through `LaunchRouter` or the launchpad, and BOTH are tax-exempt, so the
    /// sell branch is never even reached. A stranger swapping straight against the pool - which
    /// is what 1inch, Uniswap's own `SwapRouter02`, and every aggregator do - is not exempt.
    ///
    /// Two legs, one pool, one transaction each, and the assertion on the SELL is that it
    /// happens AT ALL: v3-core checks `balanceBefore + amountIn <= balanceAfter` on the input
    /// token and reverts `IIA` otherwise. A levy on that leg is not a leak of 2%, it is every
    /// sell on the venue reverting forever.
    function test_a_stranger_selling_straight_into_a_real_v3_pool_is_not_levied_and_does_not_revert() public {
        (address token, address pool) = _graduatedOntoV3();
        LaunchToken t = LaunchToken(token);
        address treasury = t.treasury();
        assertFalse(t.v2Venue(), "a v3 graduation must never arm the sell leg");
        assertEq(t.pair(), pool, "and the pool IS the venue, so the BUY leg is armed");
        assertEq(t.currentTaxBps(), RATE, "no launch tax in the way of the measurement");

        PoolTaker taker = new PoolTaker();
        assertFalse(t.taxExempt(address(taker)), "the taker is a stranger - no exemption, which is the whole point");

        // ── THE BUY LEG. The pool is credited the quote it priced; the taker is credited the
        // token output MINUS the levy; the pool never notices, because it only checks its INPUT.
        // This is the shortfall a zero-tolerance `amountOutMinimum` does not catch, in wei.
        _fundWeth(address(taker), 1 ether);
        uint256 treasuryBefore = IERC20(token).balanceOf(treasury);
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 poolQuoteBefore = weth.balanceOf(pool);
        (uint256 quoteIn, uint256 grossOut) = taker.buy(pool, token, address(weth), 1 ether);
        // TWO CUTS, NOT ONE. `_levy` takes the creator tax and the token's own platform fee off
        // the same leg, each floored independently, so "short by the levy" is short by the sum
        // of both. Netting only `RATE` here is the same arithmetic error the app's v2/v3 quote
        // path carried, and it fails the same way: a number under the true shortfall.
        uint256 creatorLevy = (grossOut * RATE) / 10000;
        uint256 platformLevy = (grossOut * pad.tokenFeeBps()) / 10000;
        uint256 buyLevy = creatorLevy + platformLevy;
        assertGt(creatorLevy, 0, "the buy measurement is vacuous - fix the test, not the code");
        assertGt(platformLevy, 0, "and the platform half of it is live too, or this proves half a thing");
        console2.log("v3 BUY  pool-reported out / recipient / short by:", grossOut, IERC20(token).balanceOf(address(taker)), buyLevy);
        assertEq(weth.balanceOf(pool) - poolQuoteBefore, quoteIn, "BUY: the pool was credited exactly the quote it priced");
        assertEq(IERC20(token).balanceOf(address(taker)), grossOut - buyLevy, "BUY: the recipient is short by the levy, and nothing reverted");
        assertEq(IERC20(token).balanceOf(treasury) - treasuryBefore, creatorLevy, "BUY: and the creator's half is the configured rate on the pool's own output");
        assertEq(IERC20(token).balanceOf(feeRecipient) - platformBefore, platformLevy, "BUY: and the platform's half is the pad's token fee on the same output");

        // ── THE SELL LEG, from the same stranger, straight back into the same pool. It must
        // arrive WHOLE. If it does not, this line reverts with v3-core's `IIA` and the venue is
        // gone for every seller who does not route through this app.
        uint256 bag = IERC20(token).balanceOf(address(taker));
        assertGt(bag, 0, "the taker has something to sell");
        treasuryBefore = IERC20(token).balanceOf(treasury);
        uint256 poolTokenBefore = IERC20(token).balanceOf(pool);
        (uint256 tokenIn, uint256 quoteOut) = taker.sell(pool, token, address(weth), bag);
        console2.log("v3 SELL pool-priced in / pool credited / levied:", tokenIn, IERC20(token).balanceOf(pool) - poolTokenBefore, IERC20(token).balanceOf(treasury) - treasuryBefore);
        assertEq(IERC20(token).balanceOf(pool) - poolTokenBefore, tokenIn, "SELL: the pool must be credited the EXACT input it priced the swap off");
        assertEq(IERC20(token).balanceOf(treasury), treasuryBefore, "SELL: nothing may be levied on the leg into a v3 pool");
        assertEq(IERC20(token).balanceOf(feeRecipient), platformBefore + platformLevy, "SELL: and that holds for the platform's bucket as well, not just the creator's");
        assertGt(quoteOut, 0, "SELL: and the seller was actually paid");
    }
}

/// @dev A third party with no relationship to this launchpad, swapping directly against the
/// pool and settling the callback out of its own balance. Nothing here is privileged and
/// nothing here is exempt, which is the only property the tests above need from it.
contract PoolTaker is IUniswapV3SwapCallback {
    uint160 internal constant MIN_SQRT = 4295128739;
    uint160 internal constant MAX_SQRT = 1461446703485210103287273052203988822378723970342;

    /// @return paidIn what the POOL says it took in (its own accounting, not ours)
    /// @return out what the POOL says it sent out (gross - the recipient may receive less)
    function sell(address pool, address token, address quote, uint256 amount)
        external
        returns (uint256 paidIn, uint256 out)
    {
        bool t0 = IUniswapV3Pool(pool).token0() == token;
        quote; // the quote side is derived from the pool, so a mismatch cannot be passed in
        (int256 a0, int256 a1) =
            IUniswapV3Pool(pool).swap(address(this), t0, int256(amount), t0 ? MIN_SQRT + 1 : MAX_SQRT - 1, "");
        paidIn = uint256(t0 ? a0 : a1);
        out = uint256(-(t0 ? a1 : a0));
    }

    function buy(address pool, address token, address quote, uint256 quoteIn)
        external
        returns (uint256 paidIn, uint256 out)
    {
        bool t0 = IUniswapV3Pool(pool).token0() == token;
        quote;
        (int256 a0, int256 a1) =
            IUniswapV3Pool(pool).swap(address(this), !t0, int256(quoteIn), !t0 ? MIN_SQRT + 1 : MAX_SQRT - 1, "");
        paidIn = uint256(t0 ? a1 : a0);
        out = uint256(-(t0 ? a0 : a1));
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata) external override {
        if (a0 > 0) IERC20(IUniswapV3Pool(msg.sender).token0()).transfer(msg.sender, uint256(a0));
        if (a1 > 0) IERC20(IUniswapV3Pool(msg.sender).token1()).transfer(msg.sender, uint256(a1));
    }
}
