// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract LaunchpadTest is Test {
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchRouter router;
    TimelockLocker locker;

    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        // 1% curve trade fee, no creation fee, creator gets 50% of LP fees
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        locker = pad.locker();
    }

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant DL = type(uint256).max; // never-expiring deadline for tests

    function _liqOf(address pool, address owner, int24 tl, int24 tu) internal view returns (uint128 liq) {
        (liq,,,,) = IUniswapV3Pool(pool).positions(keccak256(abi.encodePacked(owner, tl, tu)));
    }

    // fund `who` with `amt` wrapped base
    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _positionLiquidity(address pool, int24 tl, int24 tu) internal view returns (uint128 liq) {
        bytes32 key = keccak256(abi.encodePacked(address(locker), tl, tu));
        (liq,,,,) = IUniswapV3Pool(pool).positions(key);
    }

    /// HOW A TAXED LEG SPLITS, mirroring `LaunchToken._levy` statement for statement.
    ///
    /// Every "the creator got exactly N%" assertion in this file used to read
    /// `poolOut = buyer + creator` and check the creator against `N%` of it. That premise
    /// died when the platform fee moved ONTO THE TOKEN: a taxed leg now has THREE
    /// destinations, `poolOut` was short by the platform's cut, and the assertion failed by
    /// the size of a fee rather than by the size of a bug. The two floors are taken
    /// independently (not one floor of the sum) and the anti-snipe slice is MOVED between the
    /// buckets rather than added, so both details are reproduced here - a helper that rounded
    /// differently would drift a wei at a time and be blamed on the contract.
    ///
    /// `taxBps` is passed in rather than read here because the rate is read PRE-trade by
    /// `_update` and both decay axes advance during the trade: a helper that asked the token
    /// afterwards would sometimes be asking about a different rate than the one charged.
    function _levySplit(address token, uint256 value, uint256 taxBps)
        internal
        view
        returns (uint256 toCreator, uint256 toPlatform)
    {
        LaunchToken t = LaunchToken(token);
        toCreator = (value * taxBps) / 10000;
        toPlatform = (value * t.platformFeeBps()) / 10000;
        uint256 premium = taxBps - t.baseTaxBps();
        if (premium != 0) {
            uint256 slice = (((value * premium) / 10000) * t.ANTI_SNIPE_PLATFORM_BPS()) / 10000;
            toCreator -= slice;
            toPlatform += slice;
        }
    }

    // ---------------------------------------------------------------------
    //                            V3LP  (Noxa model)
    // ---------------------------------------------------------------------

    function test_V3LP_launch_isSingleSided_and_locked() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("NoxaCoin", "NOXA", "ipfs://meta", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));

        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertTrue(L.pool != address(0), "pool created");

        // SINGLE-SIDED: the pool holds (nearly) all the token supply and ZERO base
        uint256 poolTok = IERC20(token).balanceOf(L.pool);
        uint256 poolBase = weth.balanceOf(L.pool);
        console2.log("pool token balance:", poolTok);
        console2.log("pool base  balance:", poolBase);
        assertEq(poolBase, 0, "no base seeded (single-sided)");
        assertGt(poolTok, (pad.TOTAL_SUPPLY() * 98) / 100, ">98% of supply in the pool (1% is the platform's, pad v3.2)");

        // the LP position is owned by the LOCKER and is non-zero (locked)
        uint128 liq = _positionLiquidity(L.pool, L.tickLower, L.tickUpper);
        assertGt(liq, 0, "LP position exists");
        console2.log("locked liquidity:", liq);

        // launchpad kept ~nothing
        assertLt(IERC20(token).balanceOf(address(pad)), pad.TOTAL_SUPPLY() / 100, "pad drained into LP");
    }

    function test_V3LP_tradeable_immediately_via_router() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("Insta", "INSTA", "ipfs://x", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));

        // Alice buys with 1 base
        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();
        assertGt(got, 0, "bought token from block-1 pool");
        assertEq(IERC20(token).balanceOf(alice), got, "alice holds token");
        console2.log("alice bought:", got);

        // Alice sells half back
        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 baseBack = router.sell(token, got / 2, 0, alice, DL);
        vm.stopPrank();
        assertGt(baseBack, 0, "sold token back for base");
        console2.log("alice got base back:", baseBack);
    }

    function test_locker_collectsFees_withoutUnlockingPrincipal() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("FeeTok", "FEE", "ipfs://f", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        Launchpad.LaunchView memory L = pad.getLaunch(token);

        uint128 liqBefore = _positionLiquidity(L.pool, L.tickLower, L.tickUpper);

        // generate swap fees: buy then sell
        _fundWeth(alice, 5 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 5 ether, 0, alice, DL);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, got, 0, alice, DL);
        vm.stopPrank();

        // collecting fees must NOT reduce principal liquidity
        pad.locker().collectFees(token);
        uint128 liqAfter = _positionLiquidity(L.pool, L.tickLower, L.tickUpper);
        assertEq(liqAfter, liqBefore, "principal liquidity unchanged after fee collection");

        // fees actually flowed to creator + protocol
        uint256 creatorFees = weth.balanceOf(creator) + IERC20(token).balanceOf(creator);
        uint256 protoFees = weth.balanceOf(feeRecipient) + IERC20(token).balanceOf(feeRecipient);
        console2.log("creator LP fees:", creatorFees);
        console2.log("protocol LP fees:", protoFees);
        assertGt(creatorFees + protoFees, 0, "some fees distributed");

        // ANTI-RUG: the locker has no code path to remove principal. Prove it by
        // showing liquidity is still fully there after everything.
        assertGt(liqAfter, 0, "LP still locked");
    }

    // ---------------------------------------------------------------------
    //                         CURVE  (pump.fun model)
    // ---------------------------------------------------------------------

    function test_curve_buy_raisesPrice_and_sell_works() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("CurveCoin", "CURVE", "ipfs://c", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));

        // first small buy
        _fundWeth(alice, 3 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        uint256 out1 = pad.buy(token, 1 ether, 0, DL);
        uint256 out2 = pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        // second identical buy should yield FEWER tokens (price went up)
        assertGt(out1, 0, "first buy");
        assertLt(out2, out1, "price rose: second buy yields less");
        console2.log("buy1:", out1);
        console2.log("buy2:", out2);

        // sell some back
        vm.startPrank(alice);
        IERC20(token).approve(address(pad), type(uint256).max);
        uint256 baseBack = pad.sell(token, out2, 0, DL);
        vm.stopPrank();
        assertGt(baseBack, 0, "sold back to curve");
        console2.log("sold for base:", baseBack);

        // still on the curve (not graduated)
        assertFalse(pad.getLaunch(token).graduated, "still on curve");
    }

    function test_launchAndBuy_atomic_bundle_walks_price() public {
        address r1 = makeAddr("bnd1");
        address r2 = makeAddr("bnd2");
        address r3 = makeAddr("bnd3");
        address[] memory recips = new address[](3);
        recips[0] = r1;
        recips[1] = r2;
        recips[2] = r3;
        uint256[] memory amts = new uint256[](3);
        amts[0] = 1 ether;
        amts[1] = 1 ether;
        amts[2] = 1 ether;

        _fundWeth(creator, 5 ether);
        vm.startPrank(creator);
        weth.approve(address(pad), type(uint256).max);
        address token = pad.launchAndBuy(
            Launchpad.LaunchParams("Bundle", "BND", "ipfs://b", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)),
            recips, amts, DL
        );
        vm.stopPrank();

        uint256 b1 = IERC20(token).balanceOf(r1);
        uint256 b2 = IERC20(token).balanceOf(r2);
        uint256 b3 = IERC20(token).balanceOf(r3);
        // each wallet bought, in ONE tx, and the price walked up so later wallets got less
        assertGt(b1, 0, "r1 got tokens");
        assertLt(b2, b1, "price walked: r2 < r1");
        assertLt(b3, b2, "price walked: r3 < r2");
        assertFalse(pad.getLaunch(token).graduated, "still on curve after a small bundle");
    }

    /// The anti-snipe premium is aimed at STRANGERS sniping the opening blocks, not at the
    /// creator seeding their own book inside the launch transaction. An opening-bundle leg must
    /// therefore pay the BASE tax only, while an ordinary buy in the same launch window - same
    /// token, same block, same size - still pays the elevated rate. Asserting both halves
    /// against the same launch is what makes this a test of the exemption rather than a test
    /// that the tax happens to be low.
    function test_launchAndBuy_openingBundle_is_exempt_from_snipe_premium() public {
        uint16 baseTax = 200; // 2% = MEME_TAX_CAP, the most a meme launch may charge
        uint16 launchTax = 2000; // 20% while the anti-snipe window is open (<= MAX_LAUNCH_TAX)
        address bundled = makeAddr("bundledWallet");
        address sniper = makeAddr("sniperWallet");

        address[] memory recips = new address[](1);
        recips[0] = bundled;
        uint256[] memory amts = new uint256[](1);
        amts[0] = 1 ether;

        _fundWeth(creator, 5 ether);
        vm.startPrank(creator);
        weth.approve(address(pad), type(uint256).max);
        address token = pad.launchAndBuy(
            Launchpad.LaunchParams(
                "Snipe", "SNP", "ipfs://s", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                baseTax, Launchpad.LpMode.LOCK, launchTax, 600, address(0), 0, 0, 0, address(0)
            ),
            recips, amts, DL
        );
        vm.stopPrank();

        // The anti-snipe premium is taken IN QUOTE (weth), never in the token. The opening bundle is exempt, so
        // it paid no premium at all; a stranger in the same window pays the premium on the quote they spend.
        uint256 platTokAfterBundle = IERC20(token).balanceOf(pad.feeRecipient());
        uint256 platWethBeforeSniper = weth.balanceOf(pad.feeRecipient());

        // Same token, same block, same 1 ether - but a stranger, through the ordinary path.
        _fundWeth(sniper, 2 ether);
        vm.startPrank(sniper);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();

        uint256 platWethFromSniper = weth.balanceOf(pad.feeRecipient()) - platWethBeforeSniper;
        uint256 platTokFromSniper = IERC20(token).balanceOf(pad.feeRecipient()) - platTokAfterBundle;

        // A ~20% premium on ~1 weth lands IN QUOTE: the platform's weth gain dwarfs the small trade fee.
        assertEq(platTokAfterBundle, 0, "opening bundle paid NO snipe premium (none in the token)");
        assertGt(platWethFromSniper, 0.1 ether, "the stranger's buy DID pay the premium, IN QUOTE");
        assertEq(platTokFromSniper, 0, "the premium is in quote, never in the token");

        // The exemption covers the PREMIUM only. With holdersBps and marketingBps both 0 the
        // base creator tax goes straight to the creator, so it must still have been collected.
        assertGt(IERC20(token).balanceOf(bundled), 0, "bundled wallet holds tokens");
        assertGt(IERC20(token).balanceOf(creator), 0, "base creator tax still collected");
    }

    // ── Curve anti-snipe premium taken in QUOTE + exemption whitelist (owner request 2026-11-11) ──

    function _curveLaunch(uint16 baseTax, uint16 premiumBps, uint32 dur) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "Q", "Q", "ipfs://q", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                baseTax, Launchpad.LpMode.LOCK, premiumBps, dur, address(0), 0, 0, 0, address(0)
            )
        );
    }

    function test_curve_premium_up_to_99_9pct_is_taken_in_quote_not_token() public {
        address token = _curveLaunch(200, 9990, 600); // 99.9% premium over 10 minutes
        address buyer = makeAddr("qbuyer");
        _fundWeth(buyer, 10 ether);
        uint256 platW0 = weth.balanceOf(feeRecipient);
        uint256 platT0 = IERC20(token).balanceOf(feeRecipient);
        vm.startPrank(buyer);
        weth.approve(address(pad), type(uint256).max);
        uint256 got = pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        assertGt(got, 0, "a max-premium buy still delivers some tokens (not a revert)");
        assertGt(weth.balanceOf(feeRecipient) - platW0, 0.9 ether, "~99.9% premium landed IN QUOTE");
        assertEq(IERC20(token).balanceOf(feeRecipient) - platT0, 0, "nothing of the premium is in the token");
    }

    function test_v3lp_launch_tax_still_capped_at_30pct() public {
        // A V3LP launch's tax is TOKEN-side and must stay <= 30%: the 99.9% curve cap does not apply to it.
        vm.prank(creator);
        vm.expectRevert(Launchpad.LtMax.selector);
        pad.launch(
            Launchpad.LaunchParams(
                "V", "V", "ipfs://v", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                200, Launchpad.LpMode.LOCK, 9990, 600, address(0), 0, 0, 0, address(0)
            )
        );
    }

    function test_curve_window_capped_at_10_minutes() public {
        vm.prank(creator);
        vm.expectRevert(Launchpad.LtWin.selector);
        pad.launch(
            Launchpad.LaunchParams(
                "W", "W", "ipfs://w", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                200, Launchpad.LpMode.LOCK, 3000, 601, address(0), 0, 0, 0, address(0)
            )
        );
    }

    function test_premium_exempt_wallet_pays_no_premium() public {
        address token = _curveLaunch(200, 5000, 600); // 50% premium window
        address vip = makeAddr("vip");
        address stranger = makeAddr("stranger");
        address[] memory who = new address[](1);
        who[0] = vip;
        vm.prank(creator);
        pad.setPremiumExempt(token, who, true); // staged before trading
        assertTrue(pad.premiumExempt(token, vip));
        assertEq(pad.premiumExemptCount(token), 1);

        _fundWeth(vip, 2 ether);
        _fundWeth(stranger, 2 ether);
        uint256 p0 = weth.balanceOf(feeRecipient);
        vm.startPrank(vip);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        uint256 vipToPlat = weth.balanceOf(feeRecipient) - p0; // fee only, no premium

        uint256 p1 = weth.balanceOf(feeRecipient);
        vm.startPrank(stranger);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        uint256 strangerToPlat = weth.balanceOf(feeRecipient) - p1; // fee + premium

        assertLt(vipToPlat, strangerToPlat, "the exempt VIP paid no premium; the stranger did");
        assertApproxEqRel(vipToPlat, 0.01 ether, 0.05e18, "VIP paid ~the 1% trade fee only");
    }

    function test_premium_exempt_adds_frozen_once_trading_starts() public {
        address token = _curveLaunch(200, 5000, 600);
        address late = makeAddr("late");
        address[] memory who = new address[](1);
        who[0] = late;
        _fundWeth(alice, 2 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 1 ether, 0, DL); // trading started
        vm.stopPrank();
        vm.prank(creator);
        vm.expectRevert(Launchpad.ExemptLate.selector);
        pad.setPremiumExempt(token, who, true); // adds are frozen now
        vm.prank(creator);
        pad.setPremiumExempt(token, who, false); // removal (shrink) is still allowed, no revert
    }

    function test_curve_sell_pays_no_premium_only_base() public {
        address token = _curveLaunch(200, 5000, 600); // 50% premium window, still open
        address trader = makeAddr("seller");
        _fundWeth(trader, 5 ether);
        vm.startPrank(trader);
        weth.approve(address(pad), type(uint256).max);
        uint256 got = pad.buy(token, 1 ether, 0, DL);
        IERC20(token).approve(address(pad), type(uint256).max);
        // buy() reports the GROSS curve output; the base creator tax came off token-side, so what the
        // seller actually holds (and can sell back) is the net - sell that, not the gross.
        uint256 held = IERC20(token).balanceOf(trader);
        assertLt(held, got, "the base creator tax came off the buy, token-side");
        uint256 w0 = weth.balanceOf(feeRecipient);
        uint256 out = pad.sell(token, held, 0, DL);
        vm.stopPrank();
        // The sell paid only the base 2% tax + 1% fee to the platform - NOT the 50% window premium.
        assertLt(weth.balanceOf(feeRecipient) - w0, out / 5, "sells carry no anti-snipe premium");
    }

    function test_launchAndBuy_graduation_midbundle_skips_rest() public {
        address r1 = makeAddr("grd1");
        address r2 = makeAddr("grd2");
        address[] memory recips = new address[](2);
        recips[0] = r1;
        recips[1] = r2;
        uint256[] memory amts = new uint256[](2);
        amts[0] = 20 ether; // first leg fills the curve (graduation target is 8 base)
        amts[1] = 5 ether;

        _fundWeth(creator, 30 ether);
        vm.startPrank(creator);
        weth.approve(address(pad), type(uint256).max);
        uint256 balBefore = weth.balanceOf(creator);
        address token = pad.launchAndBuy(
            Launchpad.LaunchParams("Grad", "GRD", "ipfs://g", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)),
            recips, amts, DL
        );
        uint256 spent = balBefore - weth.balanceOf(creator);
        vm.stopPrank();

        assertTrue(pad.getLaunch(token).graduated, "curve filled + graduated mid-bundle");
        assertGt(IERC20(token).balanceOf(r1), 0, "r1 bought");
        assertEq(IERC20(token).balanceOf(r2), 0, "r2's leg skipped after graduation");
        // the graduating leg refunds its unspent base; r2's 5 ether was never pulled
        assertLt(spent, 15 ether, "excess + the skipped leg were not spent");
    }

    function test_curve_graduates_into_locked_pool_and_disables_curve() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("GradCoin", "GRAD", "ipfs://g", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));

        // one big buy over the graduation target
        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 10 ether, 0, DL);
        vm.stopPrank();

        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertTrue(L.graduated, "graduated");
        assertTrue(L.pool != address(0), "graduation pool created");

        // graduation pool is two-sided (holds BOTH token and base) and locked
        uint256 poolTok = IERC20(token).balanceOf(L.pool);
        uint256 poolBase = weth.balanceOf(L.pool);
        console2.log("grad pool token:", poolTok);
        console2.log("grad pool base :", poolBase);
        assertGt(poolTok, 0, "LP has tokens");
        assertGt(poolBase, 0, "LP has base (migrated)");
        uint128 liq = _positionLiquidity(L.pool, L.tickLower, L.tickUpper);
        assertGt(liq, 0, "graduation LP locked");

        // curve trading is now disabled
        _fundWeth(bob, 1 ether);
        vm.startPrank(bob);
        weth.approve(address(pad), type(uint256).max);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();

        // but the graduated token trades on the real pool via the router
        vm.startPrank(bob);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, bob, DL);
        vm.stopPrank();
        assertGt(got, 0, "graduated token trades on v3");
        console2.log("bob bought post-graduation:", got);
    }

    /// @dev Curve progress in bps, computed off the getLaunch view (the on-chain
    /// graduationProgressBps helper was dropped to fit the size limit; the web +
    /// this test derive it identically from realBase vs the 8-base target).
    function _progressBps(address token) internal view returns (uint256) {
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        if (v.mode != Launchpad.Mode.CURVE || v.graduated) return 10000;
        uint256 bps = (v.realBase * 10000) / pad.GRAD_BASE_TARGET();
        return bps > 10000 ? 10000 : bps;
    }

    function test_curve_graduationProgress_reportsBps() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("ProgCoin", "PROG", "ipfs://p", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        assertEq(_progressBps(token), 0, "starts at 0%");

        _fundWeth(alice, 4 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, 4 ether, 0, DL); // ~half of the 8-base target
        vm.stopPrank();

        uint256 bps = _progressBps(token);
        console2.log("progress bps after 4 base:", bps);
        assertGt(bps, 4000, "~half-way");
        assertLt(bps, 6000, "~half-way");
    }

    // ---------------------------------------------------------------------
    //                       CATEGORY / TAX / LP DISPOSITION
    // ---------------------------------------------------------------------

    function test_tax_caps_enforced_by_category() public {
        vm.startPrank(creator);
        // meme cap = 2%
        vm.expectRevert(Launchpad.TaxCap.selector);
        pad.launch(Launchpad.LaunchParams("M", "M", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 201, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        // utility cap = 6%
        vm.expectRevert(Launchpad.TaxCap.selector);
        pad.launch(Launchpad.LaunchParams("U", "U", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 601, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        // at the caps: fine
        pad.launch(Launchpad.LaunchParams("Mok", "MOK", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        pad.launch(Launchpad.LaunchParams("Uok", "UOK", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        vm.stopPrank();
    }

    function test_v3lp_buy_and_sell_tax_goes_to_creator_and_swaps_survive() public {
        vm.prank(creator);
        // 2% meme tax, V3-LP, locked
        address token = pad.launch(Launchpad.LaunchParams("Taxed", "TAX", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));

        _fundWeth(alice, 3 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 2 ether, 0, alice, DL); // NET tokens received (post-tax)
        vm.stopPrank();

        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 creatorTax = IERC20(token).balanceOf(creator);
        // THREE destinations, not two. The token's own platform fee comes out of the same leg,
        // so the pool's pre-tax output is the sum of all three and not of the first two.
        uint256 platformCut = IERC20(token).balanceOf(feeRecipient);
        uint256 poolOut = aliceBal + creatorTax + platformCut;
        console2.log("pool sent (pre-tax):", poolOut);
        console2.log("alice got (net):", aliceBal);
        console2.log("creator buy-tax:", creatorTax);
        console2.log("platform per-leg fee:", platformCut);
        // BUY TAX: creator got exactly 2% of the pool output; router returned the net
        (uint256 expCreator, uint256 expPlatform) = _levySplit(token, poolOut, 200);
        assertEq(creatorTax, expCreator, "creator got 2% buy tax");
        assertEq(creatorTax, (poolOut * 200) / 10000, "which, with no premium, is a plain 2%");
        assertEq(platformCut, expPlatform, "and the platform got its per-leg fee off the same leg");
        assertEq(platformCut, (poolOut * pad.tokenFeeBps()) / 10000, "at the pad's token fee, in tokens");
        assertEq(got, aliceBal, "router.buy returns net tokens received");
        assertGt(aliceBal, 0, "buyer received tokens (swap survived tax)");

        // SELL TAX: sell back through the router, creator earns base
        uint256 creatorBaseBefore = weth.balanceOf(creator);
        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, aliceBal, 0, alice, DL);
        vm.stopPrank();
        uint256 creatorSellTax = weth.balanceOf(creator) - creatorBaseBefore;
        console2.log("creator sell-tax (base):", creatorSellTax);
        assertGt(creatorSellTax, 0, "creator earned sell tax in base");
    }

    function test_curve_tax_to_creator() public {
        vm.prank(creator);
        // 5% utility tax on a curve
        address token = pad.launch(Launchpad.LaunchParams("Util", "UTL", "u", Launchpad.Mode.CURVE, Launchpad.Category.UTILITY, 500, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));

        _fundWeth(alice, 3 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        uint256 got = pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();

        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 creatorTax = IERC20(token).balanceOf(creator);
        // curve buy tax: creator got 5% of tokensOut (tokens)
        assertEq(creatorTax, (got * 500) / 10000, "creator got 5% curve buy tax");
        assertEq(aliceBal, got - creatorTax, "buyer got the rest");

        // curve sell tax accrues base to the creator
        uint256 creatorBaseBefore = weth.balanceOf(creator);
        vm.startPrank(alice);
        IERC20(token).approve(address(pad), type(uint256).max);
        pad.sell(token, aliceBal, 0, DL);
        vm.stopPrank();
        assertGt(weth.balanceOf(creator) - creatorBaseBefore, 0, "creator earned curve sell tax in base");
    }

    function test_burn_disposition_LP_owned_by_dead_not_locker() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("Burned", "BURN", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.BURN, 0, 0, address(0), 0, 0, 0, address(0)));
        Launchpad.LaunchView memory L = pad.getLaunch(token);

        // LP position is owned by the DEAD address, not the locker
        assertGt(_liqOf(L.pool, DEAD, L.tickLower, L.tickUpper), 0, "LP burned to dead address");
        assertEq(_liqOf(L.pool, address(locker), L.tickLower, L.tickUpper), 0, "locker holds nothing");

        // and the locker has no record of it (nobody can ever claim/pull it)
        (,,,,, bool exists,) = locker.positionOf(token);
        assertFalse(exists, "not registered in locker");

        // still tradeable
        _fundWeth(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        assertGt(router.buy(token, 1 ether, 0, alice, DL), 0, "burned-LP token still trades");
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------
    //                       LAUNCH TAX (advanced, max 20%)
    // ---------------------------------------------------------------------

    function test_utility_6pct_tax_buy_survives_v3() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("Util6", "U6", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        _fundWeth(alice, 2 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();
        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 tax = IERC20(token).balanceOf(creator);
        uint256 platformCut = IERC20(token).balanceOf(feeRecipient);
        uint256 poolOut = aliceBal + tax + platformCut; // three destinations, see _levySplit
        assertGt(aliceBal, 0, "6% tax buy survived on v3");
        (uint256 expCreator, uint256 expPlatform) = _levySplit(token, poolOut, 600);
        assertEq(tax, expCreator, "creator got exactly 6%");
        assertEq(tax, (poolOut * 600) / 10000, "a plain 6%, because this launch has no premium");
        assertEq(platformCut, expPlatform, "and the platform its per-leg fee, out of the same leg");
        assertEq(got, aliceBal, "router.buy returns net tokens received");
    }

    function test_launch_tax_20pct_decays_to_base() public {
        vm.prank(creator);
        // base 1% meme + 20% launch tax decaying over 1 hour
        address token = pad.launch(Launchpad.LaunchParams("Snipe", "SNP", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 3600, address(0), 0, 0, 0, address(0)));
        assertEq(LaunchToken(token).currentTaxBps(), 2000, "starts at 20%");

        // buy at t0 -> ~20% tax, swap survives
                // SIZED TO THE OPENING CAP, not to a number. `currentTaxBps` is the MAX of the time
        // and sales axes, so every time-axis assertion below first needs the SALES axis
        // filled - which means absorbing >= 2% of supply. These buys were 1-5 ether back when
        // every pool opened at a ~1-unit fully-diluted cap, where that was most of the supply.
        // Pools now open at DEFAULT_OPEN_MCAP (5,000), so filling the same 2% costs about the
        // same order as the cap itself. The property under test did not change; the amount of
        // money it takes to reach it did.
        _fundWeth(alice, 6000 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 5000 ether, 0, alice, DL); // net received
        vm.stopPrank();
        uint256 poolOut = IERC20(token).balanceOf(alice) + IERC20(token).balanceOf(creator)
            + IERC20(token).balanceOf(feeRecipient);
        assertGt(IERC20(token).balanceOf(alice), 0, "20% tax buy survived on v3");
        assertEq(got, IERC20(token).balanceOf(alice), "router.buy returns net received");
        // 20% IS STILL WHAT THE TRADER PAYS, and it is no longer all the creator's. This launch
        // carries a premium (2000 over a 100 base), and `_levy` moves
        // `ANTI_SNIPE_PLATFORM_BPS` of that premium from the creator's bucket to the
        // platform's - a transfer BETWEEN buckets, not a third charge. So the two are asserted
        // separately and then together, which is the only phrasing that can tell "the split
        // moved" apart from "the trader was charged more".
        (uint256 expCreator, uint256 expPlatform) = _levySplit(token, poolOut, 2000);
        assertEq(IERC20(token).balanceOf(creator), expCreator, "~20% at launch, less the premium slice");
        assertEq(IERC20(token).balanceOf(feeRecipient), expPlatform, "per-leg fee plus that slice");
        assertLt(expCreator, (poolOut * 2000) / 10000, "the slice really did leave the creator's bucket");
        assertEq(
            expCreator + expPlatform,
            (poolOut * 2000) / 10000 + (poolOut * pad.tokenFeeBps()) / 10000,
            "and together they are the levy and nothing more"
        );

        // halfway through the 1h window (extra=1900 → 4 steps of 5%, 900s each): step index
        // 2 → 20% - 2*5% = 10%. (Alice's buy filled the sales window, so only the timer governs.)
        vm.warp(block.timestamp + 1800);
        assertEq(LaunchToken(token).currentTaxBps(), 1000, "stepped to 10% at halfway");

        // after the window -> base 1%
        vm.warp(block.timestamp + 3600);
        assertEq(LaunchToken(token).currentTaxBps(), 100, "decayed to base 1%");
    }

    /// The "tax timer": the launch tax steps DOWN 5% at a time over equal slices of the
    /// window - e.g. 25% → 20% → 15% → 10% → 5% → base. (Sales window filled first so only
    /// the time axis governs.)
    function test_launch_tax_steps_down_over_time() public {
        vm.prank(creator);
        // 1% base + 25% launch tax over 6000s: extra=2400 → 5 steps of 5%, 1200s each.
        address token = pad.launch(Launchpad.LaunchParams("Step", "STEP", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2500, 6000, address(0), 0, 0, 0, address(0)));
        LaunchToken t = LaunchToken(token);
        // fill the 2% sales window so the stepped TIME axis alone decides the tax
                // SIZED TO THE OPENING CAP, not to a number. `currentTaxBps` is the MAX of the time
        // and sales axes, so every time-axis assertion below first needs the SALES axis
        // filled - which means absorbing >= 2% of supply. These buys were 1-5 ether back when
        // every pool opened at a ~1-unit fully-diluted cap, where that was most of the supply.
        // Pools now open at DEFAULT_OPEN_MCAP (5,000), so filling the same 2% costs about the
        // same order as the cap itself. The property under test did not change; the amount of
        // money it takes to reach it did.
        _fundWeth(alice, 6000 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 5000 ether, 0, alice, DL);
        vm.stopPrank();

        // Warp to launchTime + a point INSIDE each 1200s slice; the tax steps 5% per slice.
        uint256 L = t.launchTime();
        assertEq(t.currentTaxBps(), 2500, "slice0 25%"); // elapsed 0
        vm.warp(L + 600); assertEq(t.currentTaxBps(), 2500, "slice0 25%"); // [0,1200)
        vm.warp(L + 1800); assertEq(t.currentTaxBps(), 2000, "slice1 20%"); // [1200,2400)
        vm.warp(L + 3000); assertEq(t.currentTaxBps(), 1500, "slice2 15%"); // [2400,3600)
        vm.warp(L + 4200); assertEq(t.currentTaxBps(), 1000, "slice3 10%"); // [3600,4800)
        vm.warp(L + 5400); assertEq(t.currentTaxBps(), 500, "slice4 5%"); // [4800,6000)
        vm.warp(L + 6100); assertEq(t.currentTaxBps(), 100, "after window: base 1%"); // >=6000
    }

    /// Advanced anti-snipe: the SALES axis holds the launch tax at full rate even after
    /// the TIME window elapses, until real volume is absorbed. A bot can't just wait out
    /// a short timer - it must first buy through 2% of supply at the elevated tax.
    function test_antiSnipe_salesAxis_holds_tax_after_time_window() public {
        vm.prank(creator);
        // 1% base + 20% launch tax over a SHORT 60s time window
        address token = pad.launch(Launchpad.LaunchParams("SnipeV", "SNPV", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 60, address(0), 0, 0, 0, address(0)));
        LaunchToken t = LaunchToken(token);

        // sales window self-derives to 2% of supply; full tax at t0
        assertEq(t.launchTaxVolume(), (t.totalSupply() * 200) / 10000, "sales window = 2% of supply");
        assertEq(t.currentTaxBps(), 2000, "full launch tax at t0");

        // Warp PAST the 60s time window. Time axis is exhausted, but NO volume has been
        // bought, so the SALES axis keeps the tax at the full launch rate.
        vm.warp(block.timestamp + 3600);
        assertEq(t.currentTaxBps(), 2000, "SALES axis holds tax after time elapses");

        (uint16 cur,, uint16 launch, uint256 timeLeft, uint256 volLeft) = t.antiSnipe();
        assertEq(cur, 2000, "current == launch while sales axis full");
        assertEq(launch, 2000, "launch tax reported");
        assertEq(timeLeft, 0, "time axis elapsed");
        assertEq(volLeft, t.launchTaxVolume(), "sales axis untouched");
    }

    /// ...and once the sales window is absorbed, the tax falls to the base rate.
    function test_antiSnipe_salesAxis_decays_with_volume() public {
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams("SnipeD", "SNPD", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 60, address(0), 0, 0, 0, address(0)));
        LaunchToken t = LaunchToken(token);
        vm.warp(block.timestamp + 3600); // time axis done; sales axis holds at 2000
        assertEq(t.currentTaxBps(), 2000, "held by sales axis pre-volume");

        // A buy that absorbs >= 2% of supply fills the sales window -> tax at base.
                // SIZED TO THE OPENING CAP, not to a number. `currentTaxBps` is the MAX of the time
        // and sales axes, so every time-axis assertion below first needs the SALES axis
        // filled - which means absorbing >= 2% of supply. These buys were 1-5 ether back when
        // every pool opened at a ~1-unit fully-diluted cap, where that was most of the supply.
        // Pools now open at DEFAULT_OPEN_MCAP (5,000), so filling the same 2% costs about the
        // same order as the cap itself. The property under test did not change; the amount of
        // money it takes to reach it did.
        _fundWeth(alice, 6000 ether);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        router.buy(token, 5000 ether, 0, alice, DL);
        vm.stopPrank();
        assertGt(t.boughtVolume(), 0, "buy volume metered on-chain");
        assertEq(t.currentTaxBps(), 100, "sales axis filled -> tax at base");
    }

    function test_launch_tax_caps_enforced() public {
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.LtMax.selector);
        pad.launch(Launchpad.LaunchParams("A", "A", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 3001, 600, address(0), 0, 0, 0, address(0)));
        vm.expectRevert(Launchpad.LtBase.selector);
        pad.launch(Launchpad.LaunchParams("B", "B", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 50, 600, address(0), 0, 0, 0, address(0)));
        vm.expectRevert(Launchpad.LtWin.selector);
        pad.launch(Launchpad.LaunchParams("C", "C", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 8 days, address(0), 0, 0, 0, address(0)));
        // exactly at the 20% cap: fine
        pad.launch(Launchpad.LaunchParams("D", "D", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 1 days, address(0), 0, 0, 0, address(0)));
        vm.stopPrank();
    }
}
