// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {IUniswapV2Pair} from "../src/v2/interfaces/IUniswapV2.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockV2Factory, MockV2Router} from "./V2UniswapMocks.t.sol";

/// Owner decisions 2026-10-17 on the direct-v2 launcher (a NEW V2Launcher deployment):
///   1. LP: exactly 90 days, PLATFORM beneficiary, every launch (other modes refused).
///   2. `platformShareBps` of the creator levy to the platform (cap 50%, live, existing launches too).
///   3. 1% of TOTAL supply to the platform at creation, stamped per launch, settable 0..100 either way.
///   4. PadFeeRouter v2Buy/v2Sell against a V2Launcher launch: app fee exact, net min-out, levy applied.
contract V2OwnerDecisionsTest is Test {
    MockV2Factory v2factory;
    MockV2Router v2router;
    MockERC20 weth;
    V2Launcher launcher;
    V2LpLocker locker;
    VaultFactory vaultFactory;
    PadFeeRouter feeRouter; // as shipped (src/PadFeeRouter.sol @ 4216351)
    PadFeeRouter fixedRouter; // the shipped router (its v2 swap sides fixed at review V2-1)

    address platform = address(0xFEE); // V2Launcher feeRecipient
    address platformOwner = address(0x0FF1CE); // locker owner
    address appFeeTo = address(0xA99); // PadFeeRouter feeRecipient
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);

    uint256 constant SUPPLY = 1_000_000_000 ether;
    uint256 constant DL = type(uint256).max;
    uint16 constant PLATFORM_BPS = 100;
    uint16 constant TAX_BPS = 600;

    event PlatformShareSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyBpsSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);

    function setUp() public {
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        vaultFactory = new VaultFactory();
        launcher = new V2Launcher(address(v2factory), platform, PLATFORM_BPS, address(vaultFactory), platformOwner);
        launcher.setQuote(address(weth), true, 1 ether, 0);
        locker = launcher.locker();
        feeRouter = new PadFeeRouter(appFeeTo, 30);
        fixedRouter = new PadFeeRouter(appFeeTo, 30);
    }

    // ── helpers ──────────────────────────────────────────────────────────────────

    function _params(uint256 salt) internal view returns (V2Launcher.LaunchParams memory p) {
        p.name = "Meme";
        p.symbol = "MEME";
        p.metadataURI = "ipfs://meme";
        p.quote = address(weth);
        p.quoteAmount = 100 ether;
        p.category = V2Launcher.Category.UTILITY;
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM; // what the web sends
        p.lockDuration = 90 days; // what the web sends (ignored)
        p.taxBps = TAX_BPS;
        p.salt = bytes32(salt);
    }

    function _launch(V2Launcher.LaunchParams memory p) internal returns (address token, address pair) {
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        (token, pair) = launcher.launch(p);
        vm.stopPrank();
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    function _reserves(address pair, address token) internal view returns (uint256 rToken, uint256 rQuote) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return IUniswapV2Pair(pair).token0() == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    /// Buy through Uniswap's own router; returns (gross pool output, what the buyer received).
    function _buy(address who, address token, address pair, uint256 quoteIn) internal returns (uint256 gross, uint256 got) {
        (uint256 rT, uint256 rQ) = _reserves(pair, token);
        gross = v2router.getAmountOut(quoteIn, rQ, rT);
        weth.mint(who, quoteIn);
        uint256 b0 = IERC20(token).balanceOf(who);
        vm.startPrank(who);
        weth.approve(address(v2router), quoteIn);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(quoteIn, 0, _path(address(weth), token), who, DL);
        vm.stopPrank();
        got = IERC20(token).balanceOf(who) - b0;
    }

    /// Expected (creator, platform) token flows of one taxed leg of `gross` at steady tax.
    function _split(uint256 gross, uint256 shareBps) internal pure returns (uint256 toCreator, uint256 toPlatform) {
        uint256 c = (gross * TAX_BPS) / 10000;
        uint256 s = (c * shareBps) / 10000;
        return (c - s, (gross * PLATFORM_BPS) / 10000 + s);
    }

    // =========================================================================
    //  1. LP: 90 DAYS, PLATFORM, ALWAYS
    // =========================================================================

    function test_web_call_mode3_works_and_locks_exactly_90_days_for_the_platform() public {
        (address token, address pair) = _launch(_params(1));
        V2Launcher.Launch memory L = launcher.getLaunch(token);
        assertTrue(L.lpMode == V2Launcher.LpMode.TIMED_PLATFORM);
        assertEq(L.unlockTime, block.timestamp + 90 days);
        (, address ben, uint256 amt, uint64 ut,,,, bool secured) = locker.lockInfo(token);
        assertEq(ben, platformOwner);
        assertEq(amt, L.lpMinted);
        assertEq(ut, L.unlockTime);
        assertTrue(secured);
        (, address holder, uint64 ut2, address ben2, bool recoverable) = launcher.lpDisposition(token);
        assertEq(holder, address(locker));
        assertEq(ut2, ut);
        assertEq(ben2, platformOwner);
        assertTrue(recoverable);

        // the other web-ish shape (lockDuration 0) lands on the same 90 days
        V2Launcher.LaunchParams memory p = _params(2);
        p.lockDuration = 0;
        (address t2,) = _launch(p);
        assertEq(launcher.getLaunch(t2).unlockTime, block.timestamp + 90 days);

        vm.warp(block.timestamp + 90 days - 1);
        vm.prank(platformOwner);
        vm.expectRevert(V2LpLocker.StillLocked.selector);
        locker.unlock(token);
        vm.warp(block.timestamp + 1);
        vm.prank(creator);
        vm.expectRevert(V2LpLocker.NotAuthorized.selector);
        locker.unlock(token);
        vm.expectEmit(true, true, true, true, address(locker));
        emit V2LpLocker.PlatformWithdrawn(token, pair, platformOwner, L.lpMinted);
        vm.prank(platformOwner);
        locker.unlock(token);
        assertEq(IERC20(pair).balanceOf(platformOwner), L.lpMinted);
    }

    function test_modes_other_than_3_are_refused() public {
        for (uint8 m; m < 3; m++) {
            V2Launcher.LaunchParams memory p = _params(10 + m);
            p.lpMode = V2Launcher.LpMode(m);
            weth.mint(creator, p.quoteAmount);
            vm.startPrank(creator);
            weth.approve(address(launcher), p.quoteAmount);
            vm.expectRevert(V2Launcher.LpModeRetired.selector);
            launcher.launch(p);
            vm.stopPrank();
        }
    }

    // =========================================================================
    //  2. PLATFORM SHARE OF THE CREATOR LEVY: 0 / 25 / 50 %, LIVE, EXISTING LAUNCHES TOO
    // =========================================================================

    function test_platform_share_0_25_50_applies_to_existing_and_new_launches() public {
        (address token, address pair) = _launch(_params(1)); // launched at share 0
        assertEq(launcher.platformShareBps(), 0, "default 0");
        assertEq(V2LaunchToken(token).platformShareBps(), 0);

        uint16[3] memory shares = [uint16(0), 2500, 5000];
        for (uint256 i; i < 3; i++) {
            if (shares[i] != 0) {
                vm.expectEmit(false, false, false, true, address(launcher));
                emit PlatformShareSet(launcher.platformShareBps(), shares[i]);
                launcher.setPlatformShareBps(shares[i]);
            }
            assertEq(V2LaunchToken(token).platformShareBps(), shares[i], "the EXISTING token reads it live");
            uint256 c0 = IERC20(token).balanceOf(creator);
            uint256 p0 = IERC20(token).balanceOf(platform);
            (uint256 gross, uint256 got) = _buy(alice, token, pair, 1 ether);
            (uint256 expC, uint256 expP) = _split(gross, shares[i]);
            assertEq(IERC20(token).balanceOf(creator) - c0, expC, "creator part less the share");
            assertEq(IERC20(token).balanceOf(platform) - p0, expP, "platform fee + share");
            assertEq(got, gross - (gross * TAX_BPS) / 10000 - (gross * PLATFORM_BPS) / 10000, "trader pays the same");
            (uint16 toT, uint16 toP,) = V2LaunchToken(token).taxSplitBps();
            assertEq(toT, uint256(TAX_BPS) - (uint256(TAX_BPS) * shares[i]) / 10000);
            assertEq(toP, uint256(PLATFORM_BPS) + (uint256(TAX_BPS) * shares[i]) / 10000);
        }

        // and a NEW launch at 50% (sell leg this time)
        (address t2, address pair2) = _launch(_params(2));
        (, uint256 got2) = _buy(alice, t2, pair2, 1 ether);
        uint256 c0b = IERC20(t2).balanceOf(creator);
        uint256 p0b = IERC20(t2).balanceOf(platform);
        vm.startPrank(alice);
        IERC20(t2).approve(address(v2router), got2);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(got2, 0, _path(t2, address(weth)), alice, DL);
        vm.stopPrank();
        (uint256 expC2, uint256 expP2) = _split(got2, 5000);
        assertEq(IERC20(t2).balanceOf(creator) - c0b, expC2, "sell leg: creator part less 50%");
        assertEq(IERC20(t2).balanceOf(platform) - p0b, expP2, "sell leg: platform fee + 50%");
    }

    function test_platform_share_cap_auth_and_back_to_zero() public {
        vm.expectRevert(V2Launcher.BadFee.selector);
        launcher.setPlatformShareBps(5001);
        vm.prank(alice);
        vm.expectRevert(V2Launcher.NotAdmin.selector);
        launcher.setPlatformShareBps(100);
        launcher.setPlatformShareBps(5000);
        launcher.setPlatformShareBps(0);
        assertEq(launcher.platformShareBps(), 0);
    }

    /// The share is of what reaches the treasury, after the creator's own burn; and with a
    /// RewardsVault as treasury the vault receives the creator levy less the share.
    function test_platform_share_composes_with_burn_and_vault() public {
        launcher.setPlatformShareBps(5000);
        V2Launcher.LaunchParams memory p = _params(3);
        p.burnBps = 5000;
        p.holdersBps = 3000;
        (address token, address pair) = _launch(p);
        address vault = launcher.getLaunch(token).vault;
        assertTrue(vault != address(0));
        uint256 p0 = IERC20(token).balanceOf(platform);
        (uint256 gross,) = _buy(alice, token, pair, 1 ether);
        uint256 levy = (gross * TAX_BPS) / 10000;
        uint256 burn = (levy * 5000) / 10000;
        uint256 share = ((levy - burn) * 5000) / 10000;
        assertEq(IERC20(token).balanceOf(address(0xdEaD)), burn, "burn first");
        assertEq(IERC20(token).balanceOf(vault), levy - burn - share, "vault = creator levy less burn less share");
        assertEq(IERC20(token).balanceOf(platform) - p0, (gross * PLATFORM_BPS) / 10000 + share);
    }

    // =========================================================================
    //  3. 1% OF TOTAL SUPPLY TO THE PLATFORM, STAMPED
    // =========================================================================

    function test_exactly_one_percent_at_creation_before_the_pair_is_seeded() public {
        assertEq(launcher.platformSupplyBps(), 100, "default 1%");
        assertEq(launcher.MAX_PLATFORM_SUPPLY_BPS(), 100);
        V2Launcher.LaunchParams memory p = _params(1);
        address predicted = launcher.predictToken(creator, p);

        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        vm.recordLogs();
        vm.expectEmit(true, true, false, true, address(launcher));
        emit PlatformSupplyTaken(predicted, platform, SUPPLY / 100, 100);
        (address token, address pair) = launcher.launch(p);
        vm.stopPrank();
        assertEq(token, predicted);

        assertEq(IERC20(token).balanceOf(platform), SUPPLY / 100, "exactly 1% of TOTAL supply");
        assertEq(launcher.platformSupplyOf(token), 100, "stamped");
        (uint256 rT,) = _reserves(pair, token);
        assertEq(rT, SUPPLY - SUPPLY / 100, "the pair got the rest");
        assertEq(IERC20(token).totalSupply(), SUPPLY, "nothing minted extra");

        // ORDER: the Transfer launcher->platform precedes the Transfer launcher->pair (the seed).
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 T = keccak256("Transfer(address,address,uint256)");
        uint256 iPlat = type(uint256).max;
        uint256 iPair = type(uint256).max;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != token || logs[i].topics[0] != T) continue;
            address from = address(uint160(uint256(logs[i].topics[1])));
            address to = address(uint160(uint256(logs[i].topics[2])));
            if (from == address(launcher) && to == platform && iPlat == type(uint256).max) iPlat = i;
            if (from == address(launcher) && to == pair && iPair == type(uint256).max) iPair = i;
        }
        assertLt(iPlat, iPair, "the platform's cut moves before the pair is seeded");
    }

    function test_rate_0_50_100_settable_both_ways_and_stamp_is_immutable() public {
        (address tA,) = _launch(_params(1)); // 1%

        vm.expectEmit(false, false, false, true, address(launcher));
        emit PlatformSupplyBpsSet(100, 50);
        launcher.setPlatformSupplyBps(50);
        (address tB, address pB) = _launch(_params(2));
        assertEq(IERC20(tB).balanceOf(platform), SUPPLY / 200, "0.5%");
        assertEq(launcher.platformSupplyOf(tB), 50);

        launcher.setPlatformSupplyBps(0);
        vm.recordLogs();
        (address tC, address pC) = _launch(_params(3));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 taken = keccak256("PlatformSupplyTaken(address,address,uint256,uint16)");
        for (uint256 i; i < logs.length; i++) assertTrue(logs[i].topics[0] != taken, "no cut, no event");
        assertEq(IERC20(tC).balanceOf(platform), 0, "0%");
        assertEq(launcher.platformSupplyOf(tC), 0);
        (uint256 rC,) = _reserves(pC, tC);
        assertEq(rC, SUPPLY, "whole supply seeded at 0%");

        launcher.setPlatformSupplyBps(100); // back UP: allowed for future launches
        (address tD,) = _launch(_params(4));
        assertEq(IERC20(tD).balanceOf(platform), SUPPLY / 100);

        // earlier launches are untouched by every later change
        assertEq(launcher.platformSupplyOf(tA), 100);
        assertEq(IERC20(tA).balanceOf(platform), SUPPLY / 100);
        assertEq(launcher.platformSupplyOf(tB), 50);
        (uint256 rB,) = _reserves(pB, tB);
        assertEq(rB, SUPPLY - SUPPLY / 200);

        vm.expectRevert(V2Launcher.BadConfig.selector);
        launcher.setPlatformSupplyBps(101);
        vm.prank(alice);
        vm.expectRevert(V2Launcher.NotAdmin.selector);
        launcher.setPlatformSupplyBps(10);
    }

    /// The platform's 1% is an ordinary holding: taxed (anti-snipe premium included),
    /// max-buy and max-sell bound it, and it is not exempt.
    function test_the_platform_gets_no_exemption() public {
        V2Launcher.LaunchParams memory p = _params(5);
        p.launchTaxBps = 3000;
        p.launchTaxDuration = 1 hours;
        p.maxBuyWindow = 1 hours;
        p.maxBuyBps = 10; // 1M tokens
        p.maxSellWindow = 1 hours;
        p.maxSellBps = 10; // 1M tokens
        (address token, address pair) = _launch(p);
        V2LaunchToken t = V2LaunchToken(token);
        assertFalse(t.taxExempt(platform), "not exempt");
        assertEq(t.balanceOf(platform), SUPPLY / 100);

        // max-sell binds the platform: its 10M bag cannot leave in one go during the window
        vm.startPrank(platform);
        IERC20(token).approve(address(v2router), type(uint256).max);
        vm.expectRevert();
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            SUPPLY / 100, 0, _path(token, address(weth)), platform, DL
        );
        // a sell under the cap pays the full anti-snipe levy like anyone's
        uint256 amt = 500_000 ether;
        uint256 creatorBefore = t.balanceOf(creator);
        uint256 pairBefore = t.balanceOf(pair);
        uint16 taxNow = t.currentTaxBps();
        assertGt(taxNow, TAX_BPS, "anti-snipe still elevated");
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(amt, 0, _path(token, address(weth)), platform, DL);
        vm.stopPrank();
        uint256 levy = (amt * taxNow) / 10000 + (amt * PLATFORM_BPS) / 10000;
        assertEq(t.balanceOf(pair) - pairBefore, amt - levy, "the pair received the amount less the full levy");
        assertEq(t.balanceOf(creator) - creatorBefore, (amt * TAX_BPS) / 10000, "the creator's base tax was paid");

        // max-buy binds the platform too
        weth.mint(platform, 100 ether);
        vm.startPrank(platform);
        weth.approve(address(v2router), 100 ether);
        vm.expectRevert();
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            50 ether, 0, _path(address(weth), token), platform, DL
        );
        vm.stopPrank();
    }

    // =========================================================================
    //  4. PadFeeRouter v2Buy / v2Sell AGAINST A V2Launcher LAUNCH
    // =========================================================================

    function test_padFeeRouter_v2_fixed_buy_and_sell_app_fee_exact_net_minout_levy_applied() public {
        launcher.setPlatformShareBps(2500);
        (address token, address pair) = _launch(_params(7));
        uint256 amountIn = 1 ether;

        // ── BUY ──
        (uint256 rT, uint256 rQ) = _reserves(pair, token);
        uint256 fee = (amountIn * 30) / 10000;
        uint256 poolOut = v2router.getAmountOut(amountIn - fee, rQ, rT);
        uint256 expOut = poolOut - (poolOut * TAX_BPS) / 10000 - (poolOut * PLATFORM_BPS) / 10000;
        (uint256 expC, uint256 expP) = _split(poolOut, 2500);
        weth.mint(alice, 2 * amountIn);
        vm.startPrank(alice);
        weth.approve(address(fixedRouter), type(uint256).max);
        vm.expectRevert(PadFeeRouter.Slippage.selector);
        fixedRouter.v2Buy(address(v2router), token, address(weth), amountIn, expOut + 1, alice, DL);
        uint256 c0 = IERC20(token).balanceOf(creator);
        uint256 p0 = IERC20(token).balanceOf(platform);
        uint256 out = fixedRouter.v2Buy(address(v2router), token, address(weth), amountIn, expOut, alice, DL);
        vm.stopPrank();
        assertEq(out, expOut, "net min-out met exactly: the token's buy levy applied");
        assertEq(IERC20(token).balanceOf(alice), expOut);
        assertEq(weth.balanceOf(appFeeTo), fee, "app fee 30 bps exact, in quote");
        assertEq(weth.balanceOf(alice), amountIn, "pulled exactly amountIn");
        assertEq(IERC20(token).balanceOf(creator) - c0, expC, "creator levy less the 25% share");
        assertEq(IERC20(token).balanceOf(platform) - p0, expP, "platform fee + share");

        // ── SELL ──
        uint256 sellIn = out / 2;
        (rT, rQ) = _reserves(pair, token);
        uint256 arrived = sellIn - (sellIn * TAX_BPS) / 10000 - (sellIn * PLATFORM_BPS) / 10000;
        uint256 gross = v2router.getAmountOut(arrived, rT, rQ);
        uint256 sfee = (gross * 30) / 10000;
        uint256 expNet = gross - sfee;
        vm.startPrank(alice);
        IERC20(token).approve(address(fixedRouter), type(uint256).max);
        vm.expectRevert(PadFeeRouter.Slippage.selector);
        fixedRouter.v2Sell(address(v2router), token, address(weth), sellIn, expNet + 1, alice, DL);
        uint256 q0 = weth.balanceOf(alice);
        uint256 net = fixedRouter.v2Sell(address(v2router), token, address(weth), sellIn, expNet, alice, DL);
        vm.stopPrank();
        assertEq(net, expNet, "net min-out on the proceeds after the sell levy");
        assertEq(weth.balanceOf(alice) - q0, expNet);
        assertEq(weth.balanceOf(appFeeTo), fee + sfee, "app fee 30 bps exact on the sell proceeds");
        assertEq(IERC20(token).balanceOf(alice), expOut - sellIn, "pulled exactly sellIn");
        assertEq(IERC20(token).balanceOf(address(fixedRouter)), 0, "router keeps no token");
        assertEq(weth.balanceOf(address(fixedRouter)), 0, "router keeps no quote");
        assertEq(fixedRouter.appFeesTaken(address(weth)), fee + sfee);
    }
}
