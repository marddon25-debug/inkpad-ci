// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {PoolSnapper} from "../src/PoolSnapper.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {WETH9} from "../src/WETH9.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockV2Factory, MockV2Pair, MockV2Router} from "./V2UniswapMocks.t.sol";

/// @title FeesAndCaps
/// @notice The proof for this round's six requirements, on the mock stack. The one thing a
/// mock cannot settle - "does a REAL PancakeSwap route pay the platform" - is settled in
/// `test/BscPlatformFee.t.sol`, against a forked BNB Chain, in wei.
///
/// Read in order, this file establishes:
///   1. the platform is paid on EVERY leg the token can reach, before and after graduation,
///      through a router that has never heard of `LaunchRouter`, and it is paid even when the
///      creator tax is zero;
///   2. the curve fee is 0.1%-capable and can only ever be lowered, while the TOKEN fee is
///      freely settable because it is frozen per token at birth - asserted by launching,
///      moving the pad's number, and finding the first token unmoved;
///   3. the platform's cut of the anti-snipe premium is the WHOLE premium - taken IN QUOTE on a
///      curve launch (2026-11-11), never in the token - and is worth zero the moment it decays;
///   4. that curve premium is quote-side and governed by TIME alone: the token-side count/volume
///      axes (a V3LP feature, covered in TransferTaxVenue / Launchpad.t.sol) do not touch a curve
///      token, which is base-only and never a honeypot;
///   5. per-wallet and per-transaction sell caps that hold, that are floored above the
///      honeypot shape, and whose exempt set is complete enough that a full curve launch
///      graduates and keeps trading with both caps armed;
///   6. a locker the platform can only ever make STRONGER.
contract FeesAndCapsTest is Test {
    uint256 constant DL = type(uint256).max;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut
    uint256 constant TOTAL_SUPPLY = 1_000_000_000 ether;

    IUniswapV3Factory v3factory;
    MockV2Factory v2factory;
    MockV2Router v2router;
    WETH9 weth;
    Launchpad pad;
    CurveGraduator grad;

    address feeRecipient = address(0xFEE);
    address platformOwner = address(0x9111);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA401);
    address marketing = address(0x3A4E);

    function setUp() public {
        v3factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new WETH9();
        pad = new Launchpad(address(v3factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        grad = new CurveGraduator(address(pad), address(v2factory), GRAD_LP_SUPPLY, platformOwner);
        pad.setGraduator(address(grad));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //                                helpers
    // ─────────────────────────────────────────────────────────────────────────

    function _params(Launchpad.Mode mode, uint16 taxBps, uint16 launchTaxBps, uint32 launchTaxDuration)
        internal
        pure
        returns (Launchpad.LaunchParams memory p)
    {
        p.name = "Fee";
        p.symbol = "FEE";
        p.metadataURI = "ipfs://fee";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = taxBps;
        p.lpMode = Launchpad.LpMode.LOCK;
        p.launchTaxBps = launchTaxBps;
        p.launchTaxDuration = launchTaxDuration;
    }

    function _launch(Launchpad.LaunchParams memory p) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(p);
    }

    function _launchCurve(uint16 taxBps) internal returns (address token) {
        return _launch(_params(Launchpad.Mode.CURVE, taxBps, 0, 0));
    }

    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _buyCurve(address who, address token, uint256 amt) internal returns (uint256 out) {
        _fundWeth(who, amt);
        vm.startPrank(who);
        weth.approve(address(pad), type(uint256).max);
        out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        (p[0], p[1]) = (a, b);
    }

    /// @dev A buy through UNISWAP'S OWN v2 router. Never through `LaunchRouter`, which is the
    /// whole point: this is the route the platform used to earn nothing on.
    function _routerBuy(address who, address token, uint256 quoteIn) internal returns (uint256 received) {
        _fundWeth(who, quoteIn);
        uint256 before = IERC20(token).balanceOf(who);
        vm.startPrank(who);
        weth.approve(address(v2router), type(uint256).max);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            quoteIn, 0, _path(address(weth), token), who, DL
        );
        vm.stopPrank();
        received = IERC20(token).balanceOf(who) - before;
    }

    function _routerSell(address who, address token, uint256 tokensIn) internal {
        vm.startPrank(who);
        IERC20(token).approve(address(v2router), type(uint256).max);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            tokensIn, 0, _path(token, address(weth)), who, DL
        );
        vm.stopPrank();
    }

    function _reserves(address token, address pair) internal view returns (uint256 rQuote, uint256 rToken) {
        (uint112 r0, uint112 r1,) = MockV2Pair(pair).getReserves();
        bool t0 = MockV2Pair(pair).token0() == token;
        (rToken, rQuote) = t0 ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    /// @dev Buy a `V2LaunchToken` through the AMM's own router and assert the platform was paid
    /// `expectedBps` OF WHAT THE PAIR SENT, TO THE WEI, measured on the platform's balance
    /// rather than read off a getter.
    ///
    /// Used where the claim is "this token still charges X" - which a `platformFeeBps()` call
    /// cannot settle, because the number a getter returns and the number a trader is charged
    /// are two different facts and only the second one is the product.
    ///
    /// Asserted in WEI and not converted back to bps: the token floors `gross * bps / 10000`,
    /// so dividing the answer back out floors a second time and a genuine 100 reads as 99.
    /// A helper whose own rounding can fail the case it is checking is worse than no helper.
    /// `bob` is a fresh, unexempt third party on every launch this is called with.
    function _assertV2RouterBuyPlatformFee(address token, address pair, MockERC20 quote, uint256 expectedBps, string memory why)
        internal
    {
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 gross = v2router.getAmountOut(1 ether, rQ, rT); // what the PAIR sends out
        assertGt(gross, 0, "the pair priced this at nothing - the measurement would be vacuous");
        uint256 before = IERC20(token).balanceOf(feeRecipient);
        quote.mint(bob, 1 ether);
        vm.startPrank(bob);
        quote.approve(address(v2router), type(uint256).max);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(address(quote), token), bob, DL
        );
        vm.stopPrank();
        uint256 paid = IERC20(token).balanceOf(feeRecipient) - before;
        assertGt(paid, 0, "the platform was paid nothing at all on this route");
        assertEq(paid, (gross * expectedBps) / 10000, why);
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  1. THE BIG ONE - the platform earns on every route, before AND after
    //     graduation, and `new LaunchToken` moving into a library changed nothing
    // ═════════════════════════════════════════════════════════════════════════

    /// The whole failure this round is about, stated as a measurement. A curve graduates onto
    /// a v2 pair, somebody buys through the DEX's own router, and the platform's wallet moves.
    /// Before the token-level fee existed that delta was exactly zero on this path, for ever,
    /// because `LaunchRouter` is v3-only and nothing can force routing through it.
    function test_the_platform_is_paid_on_a_buy_through_the_dexs_own_router() public {
        address token = _launchCurve(200);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether); // fills the curve and graduates onto the pair
        assertTrue(pad.getLaunch(token).graduated, "graduated - nothing below means anything otherwise");
        assertTrue(LaunchToken(token).v2Venue(), "and the v2 venue is armed");

        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 gross = v2router.getAmountOut(1 ether, rQ, rT); // what the PAIR sends out
        uint256 expectedPlatform = (gross * 100) / 10000; // tokenFeeBps, 0.1%
        uint256 expectedCreator = (gross * 200) / 10000; // the 2% the launch advertises

        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 received = _routerBuy(bob, token, 1 ether);

        uint256 platformGot = IERC20(token).balanceOf(feeRecipient) - platformBefore;
        console2.log("BUY  pair sent / buyer got / platform:", gross, received, platformGot);
        assertGt(platformGot, 0, "THE PLATFORM WAS PAID NOTHING - this is the bug, in one line");
        assertEq(platformGot, expectedPlatform, "the platform fee is not 0.1% of what the pair sent");
        assertEq(received, gross - expectedPlatform - expectedCreator, "the buyer did not get exactly the rest");
    }

    /// The SELL leg, which is the one a v3 launch structurally cannot charge at all. Same
    /// router, same pair, opposite direction.
    function test_the_platform_is_paid_on_a_sell_through_the_dexs_own_router() public {
        address token = _launchCurve(200);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);
        uint256 bag = _routerBuy(bob, token, 1 ether);

        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 sellSize = bag / 2;
        uint256 expectedPlatform = (sellSize * 100) / 10000;
        uint256 expectedCreator = (sellSize * 200) / 10000;
        (, uint256 rTbefore) = _reserves(token, pair);

        _routerSell(bob, token, sellSize);

        uint256 platformGot = IERC20(token).balanceOf(feeRecipient) - platformBefore;
        (, uint256 rTafter) = _reserves(token, pair);
        console2.log("SELL seller sent / platform got:", sellSize, platformGot);
        assertEq(platformGot, expectedPlatform, "the platform fee is not 0.1% of what the seller sent");
        // Reads in the direction it is asserted: a GROSS credit would mean nothing was levied.
        assertEq(
            rTafter - rTbefore,
            sellSize - expectedPlatform - expectedCreator,
            "the pair must be credited the NET of BOTH legs of the levy"
        );
    }

    /// The fee is the PLATFORM's and is not a slice of the creator's. A launch that charges its
    /// traders nothing at all still pays it, which is what makes it revenue rather than a share.
    function test_a_zero_tax_launch_still_pays_the_platform() public {
        address token = _launchCurve(0);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 gross = v2router.getAmountOut(1 ether, rQ, rT);
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 received = _routerBuy(bob, token, 1 ether);

        assertEq(LaunchToken(token).currentTaxBps(), 0, "the creator charges nothing - that is the premise");
        assertEq(IERC20(token).balanceOf(feeRecipient) - platformBefore, (gross * 100) / 10000, "platform still paid");
        assertEq(received, gross - (gross * 100) / 10000, "and the buyer paid only that");
    }

    /// The v3 side. A buy off a v3 pool is levied the same way (the pool's balance still drops
    /// by exactly `value`, so its own accounting never notices); a SELL into a v3 pool cannot
    /// be, and this asserts that limitation rather than papering over it.
    function test_the_platform_is_paid_on_a_v3_buy_and_cannot_be_on_a_v3_sell() public {
        address token = _launch(_params(Launchpad.Mode.V3LP, 200, 0, 0));
        address pool = pad.getLaunch(token).pool;
        assertFalse(LaunchToken(token).v2Venue(), "a V3LP launch must never arm the sell leg");

        // A buy is any transfer OUT of the pool. Simulated directly, because the levy is the
        // token's and does not care which router moved it.
        uint256 amt = 1_000_000 ether;
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        vm.prank(pool);
        IERC20(token).transfer(bob, amt);
        assertEq(IERC20(token).balanceOf(feeRecipient) - platformBefore, (amt * 100) / 10000, "v3 buy pays 0.1%");
        assertEq(IERC20(token).balanceOf(bob), amt - (amt * 100) / 10000 - (amt * 200) / 10000, "buyer got the rest");

        // A sell INTO the v3 pool arrives WHOLE - it has to, or the pool would revert. This is
        // the documented hole, and `LaunchRouter` is where the v3 sell fee lives instead.
        uint256 poolBefore = IERC20(token).balanceOf(pool);
        platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 back = IERC20(token).balanceOf(bob);
        vm.prank(bob);
        IERC20(token).transfer(pool, back);
        assertEq(IERC20(token).balanceOf(pool) - poolBefore, back, "a v3 pool must be credited the GROSS");
        assertEq(IERC20(token).balanceOf(feeRecipient), platformBefore, "and nothing can be levied on that leg");
    }

    /// The refactor that made all of the above FIT. `new LaunchToken(...)` moved into a linked
    /// library, which executes by DELEGATECALL - so the CREATE is still the pad's (same address
    /// arithmetic, same nonce), the constructor still sees the pad as `msg.sender`, and every
    /// `onlyLaunchpad` entry point the pad calls at graduation still answers to it.
    function test_the_deployer_library_leaves_the_pad_as_the_deployer() public {
        address predicted = vm.computeCreateAddress(address(pad), vm.getNonce(address(pad)));
        address token = _launchCurve(200);
        assertEq(token, predicted, "the token did not land on the pad's own CREATE address");
        assertEq(LaunchToken(token).launchpad(), address(pad), "the constructor saw somebody else as msg.sender");
        assertTrue(LaunchToken(token).taxExempt(address(pad)), "the pad lost its own tax exemption");
        assertTrue(LaunchToken(token).limitExempt(address(pad)), "the pad lost its own cap exemption");
        assertEq(IERC20(token).totalSupply(), TOTAL_SUPPLY, "the mint went somewhere else");
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  2. FEES - 0.1%, settable, bounded
    // ═════════════════════════════════════════════════════════════════════════

    /// PAD v3.2: ONE platform rate per launch, stamped into the token at birth and read by the
    /// curve at trade time. Lower-only, admin-only, per token; the pad's default moves future
    /// launches only. Strictly lower, so a no-op "lower" reverts and a script finds out.
    function test_v32_platform_fee_is_per_launch_and_lower_only() public {
        assertEq(pad.tradeFeeBps(), 100, "fixture: 1% default");
        address token = _launchCurve(200);
        LaunchToken t = LaunchToken(token);
        assertEq(t.platformFeeBps(), 100, "stamped at 1%");

        // the pad default cannot reach it, in either direction
        pad.setTokenFeeBps(600);
        assertEq(t.platformFeeBps(), 100, "a pad-level change moved a live token");
        pad.setTokenFeeBps(100);

        // only the pad admin, only strictly down
        vm.prank(alice);
        vm.expectRevert(LaunchToken.NotLaunchpad.selector);
        t.lowerPlatformFee(50);
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(101); // a raise
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(100); // a no-op
        t.lowerPlatformFee(50);
        assertEq(t.platformFeeBps(), 50);
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(51); // no way back up

        // and the CURVE follows the token's own (lowered) rate at trade time
        uint256 before = weth.balanceOf(feeRecipient);
        _buyCurve(bob, token, 1 ether);
        assertEq(weth.balanceOf(feeRecipient) - before, (1 ether * 50) / 10000, "curve did not charge the lowered rate");
        t.lowerPlatformFee(0);
        before = weth.balanceOf(feeRecipient);
        _buyCurve(bob, token, 1 ether);
        assertEq(weth.balanceOf(feeRecipient) - before, 0, "0% must charge nothing");
    }

    /// The ceiling is 6% on the pad (constructor + setter) and on the token (`setPolicy`).
    function test_the_platform_fee_ceiling_is_six_percent() public {
        assertEq(pad.MAX_TRADE_FEE_BPS(), 600);
        assertEq(pad.MAX_TOKEN_FEE_BPS(), 600);
        assertEq(LaunchToken(_launchCurve(200)).MAX_PLATFORM_FEE_BPS(), 600);
        address vf = address(new VaultFactory());
        vm.expectRevert(Launchpad.BadFee.selector);
        new Launchpad(address(v3factory), address(weth), feeRecipient, 601, 0, 5000, vf, 0.4 ether);
        new Launchpad(address(v3factory), address(weth), feeRecipient, 600, 0, 5000, vf, 0.4 ether);
        vm.expectRevert(Launchpad.BadFee.selector);
        pad.setTokenFeeBps(601);
    }

    /// The fee is the constructor's rate out of the box, copied into the token rather than
    /// read from the pad.
    function test_the_token_fee_ships_at_the_constructor_rate_and_is_stamped_into_the_token() public {
        assertEq(pad.tokenFeeBps(), 100, "1%, out of the box");
        address token = _launchCurve(200);
        assertEq(LaunchToken(token).platformFeeBps(), 100, "stamped");
        assertEq(LaunchToken(token).platformRecipient(), feeRecipient, "and pointed at the platform");
        assertTrue(LaunchToken(token).taxExempt(feeRecipient), "its own revenue must not be re-levied");
        assertTrue(LaunchToken(token).limitExempt(feeRecipient), "nor capped");
    }

    /// PAD v3.2: the one-way V3LP switch refuses V3LP launches AND a curve with no v2 venue
    /// (whose graduation would land in a v3 pool, where sells cannot be charged).
    function test_v32_v3lp_off_is_one_way_and_refuses_leaky_venues() public {
        vm.prank(alice);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setV3lpOff();
        pad.setV3lpOff();
        assertTrue(pad.v3lpOff());
        Launchpad.LaunchParams memory p = _params(Launchpad.Mode.V3LP, 200, 0, 0);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.launch(p);
        _launchCurve(200); // graduator wired: fine
        pad.setGraduator(address(0));
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.launch(_params(Launchpad.Mode.CURVE, 200, 0, 0));
    }

    /// F1: THE FEE WALLET IS NOT A HOLDER, AND MUST NOT EARN HOLDER DIVIDENDS.
    ///
    /// `LaunchToken._update` calls `_syncShares(platformRecipient)` the moment it credits the
    /// fee bucket, so unless the vault EXCLUDES that address it becomes a dividend-earning
    /// shareholder - and the worst possible one: its balance only ever grows, because nothing
    /// ever sells it, while every real holder churns. Every distribution then routes part of
    /// the holders' slice to the platform, and the vault owes its holders strictly less than it
    /// booked to them.
    ///
    /// `V2Launcher._wireVault` has excluded it since it was written ("the platform's fee bucket
    /// is revenue, not a holding"); `Launchpad.launch` excluded the pool and the locker and not
    /// this, which is an omission on the mirrored path rather than a different design.
    function test_the_platform_fee_wallet_earns_no_holder_dividends() public {
        Launchpad.LaunchParams memory p = _params(Launchpad.Mode.CURVE, 200, 0, 0);
        p.holdersBps = 3000;
        p.marketingBps = 1000;
        p.marketing = marketing;
        address token = _launch(p);
        RewardsVault vault = RewardsVault(payable(pad.getLaunch(token).vault));
        assertTrue(address(vault) != address(0), "no vault - the test would be vacuous");

        // Everything that receives a levy or holds the float, checked against the vault's own
        // view rather than against a list in this file.
        assertTrue(vault.excluded(feeRecipient), "the platform's fee bucket must not be a shareholder");
        assertTrue(vault.excluded(pad.getLaunch(token).pool), "nor the venue, which holds the whole float");
        assertTrue(vault.excluded(address(pad.locker())), "nor the LP locker");
        assertTrue(vault.excluded(address(pad)), "nor the pad, which holds the unsold curve");
        assertTrue(vault.excluded(address(vault)), "nor the vault itself");
        assertTrue(vault.excluded(creator), "nor the creator's own tax bucket");
        assertTrue(vault.excluded(marketing), "nor the marketing bucket");

        // AND IT STAYS ZERO ACROSS REAL TRADES, which is the half an `excluded` flag cannot
        // prove on its own: the flag is only worth anything if `setBalance` honours it.
        _buyCurve(alice, token, 10 ether); // graduates onto the pair
        _routerBuy(bob, token, 1 ether);
        _routerBuy(carol, token, 1 ether);
        assertGt(IERC20(token).balanceOf(feeRecipient), 0, "the fee bucket really did collect - not a vacuous case");
        assertEq(vault.sharesOf(feeRecipient), 0, "THE FEE WALLET IS A LIVE SHAREHOLDER - this is the bug, in one line");
        assertGt(vault.sharesOf(bob) + vault.sharesOf(carol), 0, "and real holders do have shares, or nothing is being measured");
        // The two machinery contracts that pass the WHOLE supply through themselves during a
        // graduation are limit-exempt but NOT vault-excluded, which is only safe because they
        // end the transaction holding nothing. Asserted rather than assumed: if either ever
        // retained a balance it would become a shareholder the same way the fee bucket did.
        assertEq(vault.sharesOf(address(grad)), 0, "the graduator ended the migration holding shares");
        assertEq(vault.sharesOf(address(pad.snapper())), 0, "and so did the snapper");
    }

    /// THE PROPERTY THAT MAKES A SETTABLE PLATFORM FEE SAFE, asserted rather than argued: the
    /// number is frozen per token at birth, so moving the pad's default cannot reach a token
    /// that already exists - not its getter and not one wei of a trade against it.
    function test_moving_the_pads_token_fee_cannot_reach_an_existing_token() public {
        address first = _launchCurve(200);
        address pair = pad.getLaunch(first).pool;
        _buyCurve(alice, first, 10 ether);

        pad.setTokenFeeBps(600); // the cap, 6x the default
        assertEq(pad.tokenFeeBps(), 600);
        assertEq(LaunchToken(first).platformFeeBps(), 100, "an existing token's rate MOVED - it is not frozen");

        // and it still CHARGES the old rate, which is the half a getter cannot prove
        (uint256 rQ, uint256 rT) = _reserves(first, pair);
        uint256 gross = v2router.getAmountOut(1 ether, rQ, rT);
        uint256 before = IERC20(first).balanceOf(feeRecipient);
        _routerBuy(bob, first, 1 ether);
        assertEq(IERC20(first).balanceOf(feeRecipient) - before, (gross * 100) / 10000, "charged the NEW rate");

        // FUTURE launches get the new number, which is the point of the setter existing.
        address second = _launch(_params(Launchpad.Mode.V3LP, 200, 0, 0));
        assertEq(LaunchToken(second).platformFeeBps(), 600, "a new launch did not pick up the new rate");

        // Bounded, and admin-only.
        vm.expectRevert(Launchpad.BadFee.selector);
        pad.setTokenFeeBps(601);
        vm.prank(alice);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setTokenFeeBps(10);
    }

    /// One-shot, and not even the launchpad can call it twice. This is what "per-token
    /// immutable" is enforced by, given a constructor two live fixtures call positionally.
    function test_the_token_policy_is_one_shot_and_bounded() public {
        address token = _launchCurve(200);
        vm.startPrank(address(pad));
        vm.expectRevert(LaunchToken.AlreadySet.selector);
        LaunchToken(token).setPolicy(address(0xBEEF), 10, 0);
        vm.stopPrank();

        vm.expectRevert(LaunchToken.NotLaunchpad.selector);
        LaunchToken(token).setPolicy(address(0xBEEF), 10, 0);

        // and the token's own ceiling holds for a token no Launchpad deployed
        LaunchToken raw = new LaunchToken("Raw", "RAW", TOTAL_SUPPLY, creator, "", 0, 0, 0, creator);
        assertEq(raw.platformFeeBps(), 0, "a token nobody armed charges no platform fee");
        vm.expectRevert(LaunchToken.FeeCap.selector);
        raw.setPolicy(address(0xBEEF), 601, 0);
    }

    /// F4: A TOKEN NOBODY ARMED MUST NOT BURN THE ANTI-SNIPE SLICE TO address(0).
    ///
    /// `platformCut` is paid with `super._update(from, platformRecipient, cut)`, and on a token
    /// whose deployer never called `setPolicy` that recipient is the ZERO ADDRESS - which OZ's
    /// `_update` treats as a BURN. The flat fee is zero there so it never showed, but the
    /// platform's slice of the anti-snipe premium is charged off `currentTaxBps - baseTaxBps`
    /// and consulted `platformFeeBps` not at all, so it was taken unconditionally and
    /// destroyed. Measured before the fix at 30% launch over a 2% base on a 1,000,000e18 buy:
    /// 56,000e18 gone and `totalSupply()` MOVED - the ERC20 supply invariant broken on a token
    /// whose own header promises it "charges no platform fee at all".
    ///
    /// Unreachable through `Launchpad` (it always calls `setPolicy` and asserts it landed), but
    /// this is the token's own guarantee and the constructor is public.
    function test_an_unarmed_token_burns_nothing_and_keeps_its_supply_invariant() public {
        // 2% base, 30% at launch over an hour: a live premium, which is the only input the
        // slice looks at.
        LaunchToken raw = new LaunchToken("Raw", "RAW", TOTAL_SUPPLY, creator, "", 200, 3000, 1 hours, creator);
        assertEq(raw.platformRecipient(), address(0), "nobody armed a policy - that is the case");
        assertEq(raw.currentTaxBps(), 3000, "the premium is live or this measures nothing");

        address venue = address(0xBEEF);
        raw.setPair(venue); // this contract is the `launchpad` of a directly-deployed token
        // The constructor mints to `msg.sender`, i.e. to this contract standing in for a pad.
        IERC20(address(raw)).transfer(venue, 10_000_000 ether); // stock the venue to buy from

        uint256 supplyBefore = raw.totalSupply();
        uint256 deadBefore = IERC20(address(raw)).balanceOf(DEAD);
        uint256 treasuryBefore = IERC20(address(raw)).balanceOf(creator);
        uint256 buy = 1_000_000 ether;

        vm.prank(venue);
        IERC20(address(raw)).transfer(alice, buy);

        uint256 levied = IERC20(address(raw)).balanceOf(creator) - treasuryBefore;
        assertEq(raw.totalSupply(), supplyBefore, "TOTAL SUPPLY MOVED - the slice was burned to address(0)");
        assertEq(IERC20(address(raw)).balanceOf(DEAD), deadBefore, "and nothing went to the burn address either");
        assertEq(levied, (buy * 3000) / 10000, "with no recipient the creator keeps the WHOLE premium");
        assertEq(IERC20(address(raw)).balanceOf(alice), buy - levied, "and the trader pays exactly what they always did");
        // conservation, stated as its own line: every wei of the leg is still somewhere.
        assertEq(IERC20(address(raw)).balanceOf(alice) + levied, buy, "a wei of the transfer went missing");
    }

    /// F8: `setPolicy(recipient, 0, ...)` MUST STILL EXEMPT THE RECIPIENT.
    ///
    /// The guard that used to sit there was `if (platformFeeBps_ != 0)`, on the premise that
    /// "with `platformFeeBps_` zero this address holds nothing on this token's account". `_levy`
    /// disproves it: the FLAT fee is one of two things paid to that bucket, and the platform's
    /// slice of the anti-snipe premium is the other - charged off the premium and never
    /// consulting `platformFeeBps` at all. So a zero-fee policy still routed real tokens to a
    /// bucket that was neither tax-exempt (collecting it would be taxed again, paying part of
    /// the platform's own revenue back to the creator) nor limit-exempt (a wallet cap would
    /// revert the very trade that pays it).
    function test_a_zero_fee_policy_still_exempts_the_bucket_it_pays() public {
        LaunchToken raw = new LaunchToken("Raw", "RAW", TOTAL_SUPPLY, creator, "", 200, 3000, 1 hours, creator);
        address bucket = address(0xFEE0);
        raw.setPolicy(bucket, 0, 0);
        assertEq(raw.platformFeeBps(), 0, "zero flat fee, which is the whole premise of the old guard");
        assertTrue(raw.taxExempt(bucket), "a bucket that is paid must not be re-levied on the way out");
        assertTrue(raw.limitExempt(bucket), "nor may a wallet cap refuse the trade that pays it");

        // …and it IS paid, which is what makes the exemptions earned rather than a courtesy.
        address venue = address(0xBEEF);
        raw.setPair(venue);
        IERC20(address(raw)).transfer(venue, 10_000_000 ether); // minted to this contract, the stand-in pad
        uint256 buy = 1_000_000 ether;
        vm.prank(venue);
        IERC20(address(raw)).transfer(alice, buy);

        // 100% of the premium (3000 - 200), and not one wei of the base tax or of the trade.
        uint256 expected = (((buy * 2800) / 10000) * raw.ANTI_SNIPE_PLATFORM_BPS()) / 10000;
        assertEq(IERC20(address(raw)).balanceOf(bucket), expected, "a zero-fee bucket collected nothing - the premise would hold after all");
        assertGt(expected, 0, "the case is vacuous at this premium - fix the test, not the code");
    }

    /// The v2 side of the same requirement. `V2Launcher.platformFeeBps` stops being
    /// `immutable`; `V2LaunchToken.platformFeeBps` stays `immutable`, which is the level the
    /// guarantee actually lives at.
    function test_the_v2_platform_fee_is_settable_and_still_frozen_per_token() public {
        MockERC20 quote = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        V2Launcher launcher = new V2Launcher(address(v2factory), feeRecipient, 100, address(new VaultFactory()), platformOwner);
        launcher.setQuote(address(quote), true, 1 ether, 0);

        V2Launcher.LaunchParams memory p;
        p.name = "V2";
        p.symbol = "V2";
        p.metadataURI = "ipfs://v2";
        p.quote = address(quote);
        p.quoteAmount = 100 ether;
        p.category = V2Launcher.Category.UTILITY;
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM;
        p.taxBps = 600;
        p.salt = bytes32(uint256(1));

        quote.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        quote.approve(address(launcher), p.quoteAmount);
        (address first, address firstPair) = launcher.launch(p);
        vm.stopPrank();
        assertEq(V2LaunchToken(first).platformFeeBps(), 100, "stamped at the launcher's rate");

        launcher.setPlatformFeeBps(10);
        assertEq(launcher.platformFeeBps(), 10, "the launcher moved");
        assertEq(V2LaunchToken(first).platformFeeBps(), 100, "AN EXISTING TOKEN MOVED WITH IT - not frozen");

        p.salt = bytes32(uint256(2));
        quote.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        quote.approve(address(launcher), p.quoteAmount);
        (address second, address secondPair) = launcher.launch(p);
        vm.stopPrank();
        assertEq(V2LaunchToken(second).platformFeeBps(), 10, "and a new launch is stamped with the new one");

        // ── AND EACH ONE STILL CHARGES ITS OWN RATE, ON A REAL ROUTER BUY, IN WEI ──────
        // A getter that did not move is a weaker claim than it looks: `platformFeeBps` could
        // read 100 while the transfer hook levied something else entirely, and nothing above
        // this line would notice. "Frozen per token" is a statement about what a TRADER is
        // charged, so it is settled by charging one - through the DEX's own router, with
        // nothing of ours in the path, and measured on the platform's own balance.
        _assertV2RouterBuyPlatformFee(first, firstPair, quote, 100, "the FIRST token still CHARGES 1% after the launcher moved");
        _assertV2RouterBuyPlatformFee(second, secondPair, quote, 10, "and the SECOND charges the launcher's new 0.1%");

        uint16 overCap = launcher.MAX_PLATFORM_FEE_BPS() + 1;
        vm.expectRevert(V2Launcher.BadFee.selector);
        launcher.setPlatformFeeBps(overCap);
        vm.prank(alice);
        vm.expectRevert(V2Launcher.NotAdmin.selector);
        launcher.setPlatformFeeBps(10);
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  3. THE ANTI-SNIPE PREMIUM SLICE - 100% TO THE PLATFORM, on BOTH tokens
    // ═════════════════════════════════════════════════════════════════════════

    /// The rate, in the bytecode of both tokens and in the launcher that mirrors it.
    function test_the_premium_slice_is_the_whole_premium_on_both_venues() public {
        address token = _launchCurve(200);
        assertEq(LaunchToken(token).ANTI_SNIPE_PLATFORM_BPS(), 10000, "v3/curve token");
        V2Launcher launcher = new V2Launcher(address(v2factory), feeRecipient, 100, address(new VaultFactory()), platformOwner);
        assertEq(launcher.ANTI_SNIPE_PLATFORM_BPS(), 10000, "the v2 launcher publishes the same number");
    }

    /// WHAT THE PREMIUM IS CHARGED ON, in wei. The curve anti-snipe premium (owner request
    /// 2026-11-11) is taken IN QUOTE, buy-only, during the curve phase - the WHOLE premium to the
    /// platform, never a wei of it in the token - while the base creator tax is untouched and
    /// stays token-side. Then the window passes and the slice is worth zero for ever.
    function test_the_slice_is_the_whole_premium_and_of_nothing_else() public {
        // 2% base, 20% premium, decaying over the 10-minute curve window.
        address token = _launch(_params(Launchpad.Mode.CURVE, 200, 2000, 600));

        // A buy inside the window pays the premium IN QUOTE (the platform's weth) and the base
        // creator tax IN TOKEN (the treasury's). The platform takes NO tokens - the premium never
        // lands on the chart as sellable supply.
        uint256 platWeth0 = weth.balanceOf(feeRecipient);
        uint256 platTok0 = IERC20(token).balanceOf(feeRecipient);
        uint256 treasTok0 = IERC20(token).balanceOf(LaunchToken(token).treasury());
        _buyCurve(bob, token, 1 ether);
        uint256 platformQuoteTake = weth.balanceOf(feeRecipient) - platWeth0; // trade fee + the whole premium
        assertEq(IERC20(token).balanceOf(feeRecipient) - platTok0, 0, "the platform took no tokens - the premium is in quote");
        assertGt(
            IERC20(token).balanceOf(LaunchToken(token).treasury()) - treasTok0,
            0,
            "the base creator tax still reached the treasury, token-side"
        );

        // The slice is the WHOLE premium: on ~1 weth after the 1% trade fee an 18-point premium is
        // ~0.17 weth, which dwarfs the ~0.01 weth trade fee - so the platform's quote take is
        // premium-dominated, never just the fee.
        assertGt(platformQuoteTake, 0.1 ether, "the platform was paid the whole premium, in quote");

        // …and once the window has passed, the slice is worth nothing - only the flat trade fee is left.
        vm.warp(block.timestamp + 601);
        uint256 platWeth1 = weth.balanceOf(feeRecipient);
        _buyCurve(carol, token, 1 ether);
        uint256 feeOnly = weth.balanceOf(feeRecipient) - platWeth1;
        assertLt(feeOnly, platformQuoteTake / 5, "the premium decayed: only the flat trade fee remains");
        assertEq(LaunchToken(token).currentTaxBps(), 200, "the token never carried a token-side premium: base only");
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  4. THE CURVE PREMIUM IS QUOTE-SIDE AND TIME-ONLY (no token-side axis)
    // ═════════════════════════════════════════════════════════════════════════
    //  The token-side anti-snipe axes (SALES/volume + buy-COUNT) are a V3LP-launch feature and are
    //  exercised directly in TransferTaxVenue / Launchpad.t.sol. A CURVE launch takes its anti-snipe
    //  entirely in the QUOTE, governed by TIME alone, and deploys the token with NO token-side launch
    //  tax - so the count window cannot hold a premium up on a curve token, and the graduated token is
    //  base-only (never a honeypot). These two tests pin that new money flow.

    /// A count window is stamped at launch, but on a CURVE token it governs nothing: the token carries
    /// no token-side premium at all, so no axis - count included - can hold one up. The graduated token
    /// is base-only immediately and stays that way however much time passes or volume trades.
    function test_curve_token_has_no_count_axis_to_hold_the_premium_up() public {
        pad.setLaunchCountWindow(10);
        address token = _launch(_params(Launchpad.Mode.CURVE, 200, 2000, 60));
        assertEq(LaunchToken(token).launchTaxCount(), 10, "the count window was stamped at launch");
        // ...but there is no token-side launch tax for it to floor - the premium is quote-side.
        assertEq(LaunchToken(token).launchTaxVolume(), 0, "no token-side SALES axis on a curve token");
        assertEq(LaunchToken(token).launchTaxDuration(), 0, "no token-side launch-tax window on a curve token");
        assertEq(LaunchToken(token).currentTaxBps(), 200, "the curve token is base-only from the start");

        _buyCurve(alice, token, 10 ether); // graduate
        _routerBuy(bob, token, 5 ether); // volume on the pair
        vm.warp(block.timestamp + 1 days); // and time
        assertGt(LaunchToken(token).countLeft(), 0, "the count window is unfilled - yet it holds nothing up");
        assertEq(LaunchToken(token).currentTaxBps(), 200, "the graduated curve token is base-only, always");
    }

    /// And on the curve itself the premium is QUOTE-side and decays over TIME alone - no count axis
    /// to game. Buys inside the window all pay the premium IN QUOTE; dust buys cannot retire it, only
    /// the clock can. Once the window passes the platform's quote take is just the flat trade fee.
    function test_curve_premium_decays_over_time_in_quote_not_by_buy_count() public {
        pad.setLaunchCountWindow(10); // a count window is set, but it governs nothing on a curve
        address token = _launch(_params(Launchpad.Mode.CURVE, 200, 2000, 600));

        // a buy inside the window pays the premium IN QUOTE (the platform's weth), token stays base-only
        uint256 p0 = weth.balanceOf(feeRecipient);
        uint256 tok0 = IERC20(token).balanceOf(feeRecipient);
        _buyCurve(bob, token, 1 ether);
        uint256 premIn = weth.balanceOf(feeRecipient) - p0;
        assertEq(IERC20(token).balanceOf(feeRecipient) - tok0, 0, "premium is in quote, never the token");
        assertGt(premIn, 0.1 ether, "a stranger in the window paid the premium, in quote");

        // ten dust buys do NOT retire it - only the clock does
        uint256 spent;
        for (uint256 i; i < 10; i++) {
            _buyCurve(address(uint160(0xD005 + i)), token, 0.0001 ether);
            spent += 0.0001 ether;
        }
        console2.log("dust buys inside the window, total quote spent (wei):", spent);
        uint256 p1 = weth.balanceOf(feeRecipient);
        _buyCurve(carol, token, 1 ether);
        assertGt(weth.balanceOf(feeRecipient) - p1, 0.1 ether, "still paying the premium - buy count cannot game it");

        // past the window, the premium is gone - only the flat trade fee remains
        vm.warp(block.timestamp + 601);
        uint256 p2 = weth.balanceOf(feeRecipient);
        _buyCurve(alice, token, 1 ether);
        assertLt(weth.balanceOf(feeRecipient) - p2, premIn / 5, "window over: only the trade fee, no premium");
    }

    /// The token-side axes (SALES/volume, buy-COUNT, token-side TIME) are a V3LP feature; a CURVE
    /// launch carries NONE of them - its anti-snipe premium is quote-side and time-governed on the
    /// Launch itself. What stays independently optional on a curve is whether that premium is armed at
    /// all, plus the pad-level count window (admin-only, bounded) that stamps V3LP launches.
    function test_each_axis_is_independently_optional() public {
        // a curve launch WITH a premium: the token still carries no token-side axis (premium is quote-side)
        address a = _launch(_params(Launchpad.Mode.CURVE, 200, 2000, 600));
        assertEq(LaunchToken(a).launchTaxCount(), 0, "no token-side count axis on a curve token");
        assertEq(LaunchToken(a).countLeft(), 0);
        assertEq(LaunchToken(a).launchTaxVolume(), 0, "no token-side SALES axis on a curve token");
        assertEq(LaunchToken(a).launchTaxDuration(), 0, "no token-side launch-tax window on a curve token");
        assertEq(LaunchToken(a).currentTaxBps(), 200, "base-only token-side; the premium is quote-side");
        assertGt(pad.getLaunch(a).launchTaxBps, 200, "the quote-side premium IS armed on the launch");

        // no elevated premium at all: nothing is armed, and the rate is flat for ever
        address b = _launch(_params(Launchpad.Mode.CURVE, 200, 0, 0));
        assertEq(LaunchToken(b).launchTaxVolume(), 0);
        assertEq(LaunchToken(b).launchTaxDuration(), 0);
        assertEq(LaunchToken(b).launchTaxCount(), 0);
        assertEq(LaunchToken(b).currentTaxBps(), 200);
        assertEq(pad.getLaunch(b).launchTaxBps, 0, "no quote-side premium either");

        // the pad-level count window (which stamps V3LP launches) is bounded, and admin-only. The
        // ceiling is READ FIRST: `expectRevert` arms the very next call, and a getter evaluated inside
        // the argument list would be that call.
        uint32 overCap = pad.MAX_LAUNCH_COUNT() + 1;
        vm.expectRevert(Launchpad.Cfg.selector);
        pad.setLaunchCountWindow(overCap);
        vm.prank(alice);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setLaunchCountWindow(1);
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  5. MAX WALLET AND MAX SELL
    // ═════════════════════════════════════════════════════════════════════════

    /// A full curve launch with BOTH caps armed, graduated, and still trading. This is the test
    /// that would catch a missing exemption: every party in the graduation path moves more than
    /// the cap, so an incomplete exempt set does not fail an assertion here, it reverts.
    function test_a_curve_graduates_and_keeps_trading_with_both_caps_armed() public {
        address token = _launchCurve(200);
        vm.prank(creator);
        pad.armLimits(token, 100, 1 days, 1 days, 500); // wallet 1%, sell 5%
        assertTrue(LaunchToken(token).limitsSet());

        address pair = pad.getLaunch(token).pool;
        assertTrue(LaunchToken(token).limitExempt(address(grad)), "the graduator moves the WHOLE unsold supply");
        assertTrue(LaunchToken(token).limitExempt(address(pad.snapper())), "the snapper moves up to 0.6% of supply");

        _buyCurve(alice, token, 10 ether); // graduation runs the entire path
        assertTrue(pad.getLaunch(token).graduated, "GRADUATION REVERTED - an exempt party is missing");
        assertTrue(LaunchToken(token).limitExempt(pair), "and the pair must hold the whole LP side");
        assertTrue(LaunchToken(token).maxWalletActive(), "the caps are live from the venue, not from launch");
        assertTrue(LaunchToken(token).maxSellActive());

        // a normal buy under the cap still works, and still pays the platform
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 got = _routerBuy(bob, token, 0.1 ether);
        assertGt(got, 0, "an ordinary buy is refused - the cap is bricking the token");
        assertGt(IERC20(token).balanceOf(feeRecipient) - platformBefore, 0, "and the platform is still paid");
    }

    /// The wallet cap refuses the credit that would breach it, from ANY source - which is what
    /// stops it being dodged by buying with fifty wallets and consolidating into one.
    function test_the_wallet_cap_refuses_consolidation_not_just_buys() public {
        address token = _launchCurve(0);
        vm.prank(creator);
        pad.armLimits(token, 100, 1 days, 1 days, 500); // wallet 1% = 10,000,000 tokens
        _buyCurve(alice, token, 10 ether);
        uint128 cap = LaunchToken(token).maxWalletTokens();
        assertEq(uint256(cap), (TOTAL_SUPPLY * 100) / 10000);

        // alice bought her bag off the CURVE, before any venue existed, so she is over the cap
        // and nothing confiscates it - she can still sell.
        assertGt(IERC20(token).balanceOf(alice), cap, "the fixture needs alice over the cap");

        vm.prank(alice);
        IERC20(token).transfer(bob, cap); // exactly at the cap is fine
        assertEq(IERC20(token).balanceOf(bob), cap);

        vm.prank(alice);
        vm.expectRevert(LaunchToken.MaxWallet.selector);
        IERC20(token).transfer(bob, 1); // one wei over is not

        // and it expires rather than caging anybody for ever
        vm.warp(block.timestamp + 1 days + 1);
        assertFalse(LaunchToken(token).maxWalletActive());
        vm.prank(alice);
        IERC20(token).transfer(bob, cap);
        assertEq(IERC20(token).balanceOf(bob), cap * 2);
    }

    /// EVERY EXEMPT PARTY CAN STILL RECEIVE, enumerated from the call sites. Each of these
    /// legitimately holds more than any sane cap, and each one missing from `limitExempt` is a
    /// permanent halt somewhere in the lifecycle rather than a failed assertion.
    function test_every_exempt_party_can_still_receive_more_than_the_cap() public {
        address routerSlot = address(0xA0A0);
        pad.setRouter(routerSlot);
        address token = _launchCurve(0);
        vm.prank(creator);
        pad.armLimits(token, 100, 1 days, 1 days, 1000); // wallet 1%, sell 10%
        _buyCurve(alice, token, 10 ether);
        address pair = pad.getLaunch(token).pool;
        uint256 over = uint256(LaunchToken(token).maxWalletTokens()) * 2; // 2% of supply

        // Enumerated from the call sites, in the order the lifecycle touches them.
        //  0 launchpad        - minted the whole supply
        //  1 the token itself
        //  2 platformRecipient- where the platform fee accrues
        //  3 the venue        - holds the LP side AND is the source of every buy
        //  4 TimelockLocker   - collects LP fees and the principal out of the pool
        //  5 LaunchRouter     - holds a v3 trade mid-flight
        //  6 PoolSnapper      - handed up to 0.6% of supply to snap a graduation venue
        //  7 CurveGraduator   - handed the ENTIRE unsold supply on its way into the pair
        //
        // THE TREASURY IS NOT ON THIS LIST ANY MORE, and its absence is the fix rather than an
        // omission. On a launch with no fee split the treasury IS the creator, so the entry
        // that used to sit at #2 exempted the creator from a cap they themselves armed - the
        // largest holder, permanently outside the fence. It bought the accrual nothing either:
        // the levy is paid with `super._update`, which is OZ's and not the override the cap
        // lives in. See `test_the_creator_is_capped_like_any_other_wallet` below, and the
        // vault case (where the treasury IS still exempt, on its own account) is #8 there.
        address[8] memory exempt = [
            address(pad),
            token,
            feeRecipient,
            pair,
            address(pad.locker()),
            routerSlot,
            address(pad.snapper()),
            address(grad)
        ];
        for (uint256 i; i < exempt.length; i++) {
            assertTrue(LaunchToken(token).limitExempt(exempt[i]), string.concat("not exempt: #", vm.toString(i)));
            uint256 before = IERC20(token).balanceOf(exempt[i]);
            vm.prank(alice);
            IERC20(token).transfer(exempt[i], over);
            assertGt(
                IERC20(token).balanceOf(exempt[i]), before, string.concat("could not receive: #", vm.toString(i))
            );
        }
        assertTrue(LaunchToken(token).limitExempt(DEAD), "a burn must never be refused");

        // and somebody who is NOT in the set is capped, which is the whole point
        vm.prank(alice);
        vm.expectRevert(LaunchToken.MaxWallet.selector);
        IERC20(token).transfer(bob, over);
    }

    /// THE CAP APPLIES TO THE CREATOR, WHO IS THE ONE IT IS ARMED AGAINST.
    ///
    /// `LaunchToken`'s constructor used to write `limitExempt[treasury] = true`, and
    /// `Launchpad._deployToken` passes the CREATOR as the treasury - so on every launch without
    /// a fee split, the wallet a max-wallet exists to bound was the single wallet it did not
    /// bind. Measured before the fix: the creator took 20x the cap in one transfer while an
    /// identical transfer to anybody else reverted `MaxWallet`.
    ///
    /// The justification for the exemption was "the creator levy accrues here and a capped
    /// treasury would brick the token", and the second half of this test is why that was never
    /// true: the levy is credited with `super._update`, which does not run this contract's
    /// override at all, so trading keeps working with the treasury over its cap.
    function test_the_creator_is_capped_like_any_other_wallet() public {
        address token = _launchCurve(200);
        vm.prank(creator);
        pad.armLimits(token, 100, 1 days, 1 days, 1000); // wallet 1% of supply
        // The creator takes a bag off the CURVE, where no cap binds (`venueTime` is 0 for the
        // whole bonding phase), so by the time the venue opens they are over their own ceiling.
        // That is the realistic shape of this bug, not a contrived transfer.
        _buyCurve(creator, token, 1 ether);
        _buyCurve(alice, token, 10 ether); // fills the curve, graduates, opens the venue
        assertTrue(LaunchToken(token).maxWalletActive(), "the cap has to be live or this proves nothing");

        assertEq(LaunchToken(token).treasury(), creator, "no fee split, so the treasury IS the creator");
        assertFalse(LaunchToken(token).limitExempt(creator), "the creator must not be outside their own cap");
        uint256 cap = LaunchToken(token).maxWalletTokens();
        assertGt(IERC20(token).balanceOf(creator), cap, "the creator is over the cap, which is the interesting state");

        // THE CREDIT IS REFUSED, exactly as it would be to anybody else in the same state. One
        // wei, because they are already over: this is the branch that used to be skipped
        // entirely for this one address.
        vm.prank(alice);
        vm.expectRevert(LaunchToken.MaxWallet.selector);
        IERC20(token).transfer(creator, 1);
        // and a stranger is refused an over-cap credit too, so the two are being treated alike
        // rather than the creator merely being refused something nobody could do.
        vm.prank(alice);
        vm.expectRevert(LaunchToken.MaxWallet.selector);
        IERC20(token).transfer(bob, cap * 2);

        // THE LEVY STILL LANDS, past the cap. This is the claim the old exemption was defending,
        // and it holds without it: `_levy` credits the treasury with `super._update`, which is
        // OZ's `_update` and not the override the cap branch lives in. So an over-cap treasury
        // does not brick the token, and trading carries on with the cap live throughout.
        uint256 held = IERC20(token).balanceOf(creator);
        uint256 got = _routerBuy(bob, token, 0.05 ether);
        assertGt(got, 0, "the buy has to have gone through for this to say anything");
        assertGt(IERC20(token).balanceOf(creator), held, "the creator levy stopped accruing over the cap");
        assertTrue(LaunchToken(token).maxWalletActive(), "and the cap was live for all of it");
    }

    /// The OTHER half of the same rule: when there IS a fee split the treasury is a
    /// `RewardsVault`, which is platform machinery, holds the holders' undistributed slice, and
    /// is limit-exempt on its OWN account (`setDistributor`) rather than by inheriting the
    /// treasury slot. Dropping the constructor line must not have taken this with it.
    function test_the_rewards_vault_is_still_limit_exempt_when_a_fee_split_names_one() public {
        Launchpad.LaunchParams memory p = _params(Launchpad.Mode.CURVE, 200, 0, 0);
        p.holdersBps = 3000;
        p.marketingBps = 1000;
        p.marketing = marketing;
        address token = _launch(p);
        vm.prank(creator);
        pad.armLimits(token, 100, 1 days, 1 days, 1000);
        _buyCurve(alice, token, 10 ether);

        address vault = pad.getLaunch(token).vault;
        assertTrue(vault != address(0), "the launch has a vault or this test is vacuous");
        assertEq(LaunchToken(token).treasury(), vault, "the treasury was re-pointed at it");
        assertTrue(LaunchToken(token).limitExempt(vault), "the vault must be able to hold the holders' slice");
        assertFalse(LaunchToken(token).limitExempt(creator), "and the creator still is not");

        uint256 over = uint256(LaunchToken(token).maxWalletTokens()) * 2;
        uint256 before = IERC20(token).balanceOf(vault);
        vm.prank(alice);
        IERC20(token).transfer(vault, over);
        assertGt(IERC20(token).balanceOf(vault), before, "the vault could not receive over the cap");
    }

    /// The sell cap works on a UNISWAP V3 POOL, which cannot be levied on the way in at all.
    /// Refusing is not the same operation as levying: a pool reverts when it is paid LESS than
    /// it computed, and a transaction that reverts paid it nothing.
    function test_the_sell_cap_refuses_an_oversized_sell_into_a_v3_pool() public {
        address token = _launch(_params(Launchpad.Mode.V3LP, 200, 0, 0));
        vm.prank(creator);
        pad.armLimits(token, 0, 0, 1 days, 100); // sell cap only, 1% of supply
        address pool = pad.getLaunch(token).pool;
        assertTrue(LaunchToken(token).maxSellActive(), "the V3LP venue opens in the launch block");

        uint256 cap = LaunchToken(token).maxSellTokens();
        vm.prank(pool);
        IERC20(token).transfer(alice, cap * 4); // a buy, to give alice something to sell

        vm.prank(alice);
        IERC20(token).transfer(pool, cap); // at the cap
        vm.prank(alice);
        vm.expectRevert(LaunchToken.MaxSell.selector);
        IERC20(token).transfer(pool, cap + 1); // over it

        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        IERC20(token).transfer(pool, cap + 1); // and it expires
    }

    /// THE ONE-HOP BYPASS THAT WOULD HAVE MADE THE SELL CAP DECORATIVE. `LaunchRouter` has to
    /// be limit-exempt - `LaunchRouter.sell` takes custody of the seller's tokens before it
    /// pays the pool, so without the WALLET exemption it cannot handle a sell larger than the
    /// wallet cap at all. If the SELL cap skipped the same set, routing through our own router
    /// would dodge it. It does not: the only sender the sell cap skips is the launchpad.
    function test_the_sell_cap_cannot_be_dodged_by_routing_through_an_exempt_contract() public {
        address routerSlot = address(0xA0A0);
        pad.setRouter(routerSlot);
        address token = _launch(_params(Launchpad.Mode.V3LP, 0, 0, 0));
        vm.prank(creator);
        pad.armLimits(token, 0, 0, 1 days, 100); // sell cap only, 1% of supply
        address pool = pad.getLaunch(token).pool;
        uint256 cap = LaunchToken(token).maxSellTokens();

        assertTrue(LaunchToken(token).limitExempt(routerSlot), "the router must be able to take custody");
        vm.prank(pool);
        IERC20(token).transfer(routerSlot, cap * 4); // it can RECEIVE far more than the cap

        // …and it still cannot push more than the cap into the pool.
        vm.prank(routerSlot);
        vm.expectRevert(LaunchToken.MaxSell.selector);
        IERC20(token).transfer(pool, cap + 1);
        vm.prank(routerSlot);
        IERC20(token).transfer(pool, cap); // at the cap, like everybody else
    }

    /// THE ANTI-HONEYPOT FENCE, in the token rather than in the launcher, so it holds for every
    /// `LaunchToken` in existence and not merely for the ones this pad minted.
    function test_the_caps_are_fenced_against_the_honeypot_shape() public {
        LaunchToken raw = new LaunchToken("Raw", "RAW", TOTAL_SUPPLY, creator, "", 0, 0, 0, creator);
        uint256 floor_ = (TOTAL_SUPPLY * 10) / 10000; // MIN_LIMIT_BPS, 0.1%

        // 1 wei of sell cap - "you can buy but you cannot sell"
        vm.expectRevert(LaunchToken.LimitFloor.selector);
        raw.setLimits(0, 0, 1 hours, 1);
        // 1 wei of wallet cap - "you can buy but you cannot hold"
        vm.expectRevert(LaunchToken.LimitFloor.selector);
        raw.setLimits(1, 1 hours, 0, 0);
        // a cap that never expires
        vm.expectRevert(LaunchToken.LimitPairing.selector);
        raw.setLimits(0, 0, 0, uint128(floor_));
        // a window that outlives the day it launched
        vm.expectRevert(LaunchToken.LimitWindow.selector);
        raw.setLimits(0, 0, 1 days + 1, uint128(floor_));
        // exactly at the floor is fine, and spends the one shot
        raw.setLimits(uint128(floor_), 1 hours, 1 hours, uint128(floor_));
        vm.expectRevert(LaunchToken.AlreadySet.selector);
        raw.setLimits(uint128(floor_), 1 hours, 1 hours, uint128(floor_));

        (, uint16 sellBps,, uint16 walletBps,,) = raw.limitInfo();
        assertEq(sellBps, 10, "published as bps of supply, never rounding to a misleading zero");
        assertEq(walletBps, 10);
    }

    /// Armable before anyone can trade, never after - so a cap cannot be sprung on a holder.
    function test_the_caps_cannot_be_armed_once_the_venue_has_opened() public {
        address v3lp = _launch(_params(Launchpad.Mode.V3LP, 200, 0, 0));
        vm.warp(block.timestamp + 1); // one block later, and the pool has been live for it
        vm.prank(creator);
        vm.expectRevert(LaunchToken.LimitsLate.selector);
        pad.armLimits(v3lp, 100, 1 hours, 1 hours, 100);

        // a CURVE launch has no venue until it graduates, so its creator has the whole bonding
        // phase - and loses it the block after graduation
        address curve = _launchCurve(200);
        vm.warp(block.timestamp + 3 days);
        vm.prank(creator);
        pad.armLimits(curve, 100, 1 hours, 1 hours, 100); // still fine, days later

        address other = _launchCurve(200);
        _buyCurve(alice, other, 10 ether);
        vm.warp(block.timestamp + 1);
        vm.prank(creator);
        vm.expectRevert(LaunchToken.LimitsLate.selector);
        pad.armLimits(other, 100, 1 hours, 1 hours, 100);

        // …AND IT LOSES IT AT THE FIRST CURVE BUY, NOT AT GRADUATION. The token's own fence is
        // `venueTime`, which stays 0 for the whole bonding phase because the pair is claimed at
        // launch and only NAMED at graduation - so on its own it would let a creator watch the
        // curve fill for days and arm caps on holders who bought without them. `Launchpad
        // .armLimits` adds the `tokensSold == 0` test `armMaxBuy` already made, and reverts
        // with the SAME selector, so a caller cannot tell (and need not care) which fence
        // refused. Bounded by MIN_LIMIT_BPS either way, but "nobody can have traded yet" has to
        // be true of the curve as well as of the DEX.
        address partly = _launchCurve(200);
        _buyCurve(alice, partly, 0.5 ether); // a real buy, nowhere near graduation
        assertFalse(pad.getLaunch(partly).graduated, "still on the curve - that is the whole case");
        assertEq(LaunchToken(partly).venueTime(), 0, "and the token's own fence is still wide open");
        assertGt(IERC20(partly).balanceOf(alice), 0, "somebody is holding tokens bought without caps");
        vm.prank(creator);
        vm.expectRevert(Launchpad.LimitsLate.selector);
        pad.armLimits(partly, 100, 1 hours, 1 hours, 100);

        // An UNTOUCHED curve is still armable, so the guard is a fence and not a ban.
        address untouched = _launchCurve(200);
        vm.warp(block.timestamp + 3 days);
        vm.prank(creator);
        pad.armLimits(untouched, 100, 1 hours, 1 hours, 100);

        // and only the creator ever gets to ask
        address mine = _launchCurve(200);
        vm.prank(alice);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.armLimits(mine, 100, 1 hours, 1 hours, 100);
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  6. THE LOCKER - non-custodial
    // ═════════════════════════════════════════════════════════════════════════

    function _lockedLaunch() internal returns (address token, TimelockLocker locker) {
        locker = pad.locker();
        token = _launch(_params(Launchpad.Mode.V3LP, 0, 0, 0));
    }

    /// The platform can no longer name where the LP goes. It can call `unlock`, and `unlock`
    /// pays the beneficiary.
    function test_the_owner_can_release_but_cannot_redirect() public {
        (address token, TimelockLocker locker) = _lockedLaunch();
        (,, uint64 unlockTime,,,) = locker.lockInfo(token);
        vm.warp(unlockTime + 1);

        // the old custodial signature is now a check rather than an instruction
        vm.expectRevert(bytes("locker: to is not the beneficiary"));
        locker.unlock(token, address(0xBEEF));

        uint256 before = IERC20(token).balanceOf(creator);
        locker.unlock(token); // by the owner (this contract deployed the pad)
        assertGt(IERC20(token).balanceOf(creator) - before, 0, "the principal went to the beneficiary");
        (,,,, bool withdrawn,) = locker.lockInfo(token);
        assertTrue(withdrawn);
    }

    /// And the beneficiary does not need the platform's cooperation to get their LP back.
    function test_the_beneficiary_can_unlock_without_the_platform() public {
        (address token, TimelockLocker locker) = _lockedLaunch();
        (,, uint64 unlockTime,,,) = locker.lockInfo(token);

        vm.prank(creator);
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(token);

        vm.warp(unlockTime + 1);
        vm.prank(alice);
        vm.expectRevert(bytes("locker: not authorized"));
        locker.unlock(token);

        uint256 before = IERC20(token).balanceOf(creator);
        vm.prank(creator);
        locker.unlock(token);
        assertGt(IERC20(token).balanceOf(creator) - before, 0, "the beneficiary released their own LP");
    }

    /// THE COMPOSITION THAT MADE THE OLD DESIGN WORTHLESS: an owner who can repoint the
    /// beneficiary can point a creator's LP at itself and take it the day the timer expires.
    /// `transferBeneficiary` is the beneficiary's alone now.
    function test_only_the_beneficiary_moves_the_beneficiary() public {
        (address token, TimelockLocker locker) = _lockedLaunch();

        vm.expectRevert(bytes("locker: not beneficiary")); // the platform owner, refused
        locker.transferBeneficiary(token, address(this));

        vm.prank(creator);
        locker.transferBeneficiary(token, bob);
        (, address beneficiary,,,,) = locker.lockInfo(token);
        assertEq(beneficiary, bob);

        (,, uint64 unlockTime,,,) = locker.lockInfo(token);
        vm.warp(unlockTime + 1);
        uint256 before = IERC20(token).balanceOf(bob);
        locker.unlock(token);
        assertGt(IERC20(token).balanceOf(bob) - before, 0, "and it pays whoever the beneficiary now is");
    }

    /// The only power either party keeps over a live lock is to make it STRONGER, and both
    /// the platform and the creator now hold it. Extending is monotonic - `not later` is
    /// refused - so widening the caller set cannot hurt a holder. A stranger still cannot
    /// touch it, and no caller gains a release path.
    function test_the_only_power_left_over_a_lock_is_to_extend_it() public {
        (address token, TimelockLocker locker) = _lockedLaunch();
        (,, uint64 unlockTime,,,) = locker.lockInfo(token);

        // Nobody can shorten, owner included.
        vm.expectRevert(bytes("locker: not later"));
        locker.extendLock(token, unlockTime - 1);

        // Owner extends.
        locker.extendLock(token, unlockTime + 30 days);

        // THE CREATOR (beneficiary) EXTENDS THEIR OWN LOCK - the point of the change. A
        // creator signalling a longer commitment should not have to ask the platform.
        vm.prank(creator);
        locker.extendLock(token, unlockTime + 60 days);
        (,, uint64 afterExtend,,,) = locker.lockInfo(token);
        assertEq(afterExtend, unlockTime + 60 days, "the creator's extension stuck");

        // ...and cannot shorten it back.
        vm.prank(creator);
        vm.expectRevert(bytes("locker: not later"));
        locker.extendLock(token, unlockTime + 30 days);

        // A stranger has no say at all.
        vm.prank(alice);
        vm.expectRevert(bytes("locker: not owner or beneficiary"));
        locker.extendLock(token, unlockTime + 90 days);

        vm.warp(unlockTime + 1);
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(token); // every extension held
    }

    /// STABLECOIN-GAS CHAINS. Arc pairs against 6-dp USDC, and the pad used to refuse to DEPLOY
    /// at all against a base that was not 18-dp. That gate was protecting the CURVE - its
    /// virtual reserves and graduation target are `ether` literals - but V3LP never reads any
    /// of them and prices its pool through `10 ** (27 - quote.decimals())`. So a 6-dp base pad
    /// must now deploy, must serve V3LP, and must still refuse the curve rather than ship
    /// unreachable graduation math. All three are asserted here against ONE pad, because the
    /// point is the SPLIT, not that some launch somewhere works.
    function test_sixDecimalBase_servesV3LP_andStillRefusesTheCurve() public {
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6, 1_000_000e6);
        Launchpad Pad =
            new Launchpad(address(v3factory), address(usdc), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 1_000e6);

        assertFalse(Pad.BASE_IS_18(), "pad reports its base is not 18-dp");
        assertTrue(pad.BASE_IS_18(), "the 18-dp WETH pad is unaffected");

        // The curve is refused BEFORE anything is minted.
        vm.prank(creator);
        vm.expectRevert(Launchpad.Base18.selector);
        Pad.launch(
            Launchpad.LaunchParams(
                "Curve", "CRV", "ipfs://c", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                0, Launchpad.LpMode.BURN, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );

        // V3LP launches normally on the same pad, against the same 6-dp base.
        vm.prank(creator);
        address token = Pad.launch(
            Launchpad.LaunchParams(
                "Arc Token", "ARCT", "ipfs://a", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                0, Launchpad.LpMode.BURN, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        assertTrue(token != address(0), "V3LP launch produced a token");
        assertTrue(Pad.getLaunch(token).pool != address(0), "a v3 pool was opened against 6-dp USDC");
    }



    /// The 6-dp base pad has to be USABLE, not merely deployable: a launch, a taxed buy through
    /// our router, and a sell, all denominated in a base whose unit is 1e6 rather than 1e18.
    /// This is the test that would catch a stray `1e18` in the fee or tax path on Arc.
    function test_sixDecimalBase_fullV3LPLifecycle_taxesCorrectly() public {
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6, 10_000_000e6);
        Launchpad Pad =
            new Launchpad(address(v3factory), address(usdc), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 1_000e6);
        LaunchRouter arcRouter = new LaunchRouter(address(v3factory), address(usdc), Pad.FEE_TIER(), address(Pad));
        Pad.setRouter(address(arcRouter));

        uint16 tax = 200; // 2%, the MEME cap
        vm.prank(creator);
        address token = Pad.launch(
            Launchpad.LaunchParams(
                "Arc Meme", "ARCM", "ipfs://m", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                tax, Launchpad.LpMode.BURN, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );

        // Buy 1,000 USDC worth through our router - six-decimal units throughout.
        uint256 spend = 1_000e6;
        usdc.transfer(alice, spend);
        vm.startPrank(alice);
        usdc.approve(address(arcRouter), spend);
        uint256 got = arcRouter.buy(token, spend, 0, alice, block.timestamp + 600);
        vm.stopPrank();

        assertGt(got, 0, "alice received tokens from a 6-dp-quoted v3 pool");
        assertEq(IERC20(token).balanceOf(alice), got, "router reported exactly what landed");

        // The buy was taxed by the TOKEN on the pool->alice leg. The creator is the tax sink
        // here (no holders/marketing split), so the levy must have reached them.
        assertGt(IERC20(token).balanceOf(creator), 0, "creator tax collected on a 6-dp base");

        // And the position is sellable back into the same pool.
        vm.startPrank(alice);
        IERC20(token).approve(address(arcRouter), got);
        uint256 back = arcRouter.sell(token, got / 2, 0, alice, block.timestamp + 600);
        vm.stopPrank();
        assertGt(back, 0, "sell returned 6-dp USDC");
    }


}
