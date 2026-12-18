// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcV4LauncherDyn} from "../src/arc/v2/ArcV4LauncherDyn.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// No import of src/v4 or lib/v4-core: the venue, hook and PoolManager are deployed from their artifacts and driven
// through ABI-identical interfaces, as test/ArcV4LauncherSplit.t.sol does.
//   FOUNDRY_PROFILE=execnew forge test --match-contract ArcV4LauncherDynTest

interface IPMD {
    function unlock(bytes calldata data) external returns (bytes memory);
    function initialize(ArcPoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
}

interface IVenueTD {
    function setHook(address h) external;
    function keyOf(address token) external view returns (ArcPoolKey memory);
    function setFeeRouter(address r) external;
    function feeRouter() external view returns (address);
    function unlockTimeOf(address token) external view returns (uint64);
    function unlockLiquidity(address token) external returns (uint256, uint256);
}

interface IHookTD {
    function flagsOk() external view returns (bool);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
    function buyFeeBps(address token) external view returns (uint256, uint256);
    function sellFeeBps(address token) external view returns (uint256, uint256);
    function totalFeeBps(address token) external view returns (uint256, uint256);
    function feeConfigOf(address token) external view returns (uint16, uint16, uint16, uint16, bool);
    function accruedOf(address token, address cur) external view returns (uint128, uint128);
    function lowerPlatformFees(address token, uint16 buyBps, uint16 sellBps) external;
    function MAX_TOTAL_FEE_BPS_SIDE() external view returns (uint16);
}

contract ArcV4LauncherDynTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044));
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant MKT = address(0x3A3A);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);
    address internal constant DAVE = address(0xDA7E);
    address internal constant ERIN = address(0xE710);
    address internal constant TREASURY = address(0xFEE);
    uint256 internal constant SUPPLY = 1_000_000_000 ether;
    uint256 internal constant T0 = 1_790_000_000;

    IPMD internal pm;
    IERC20 internal usdc;
    ArcV4LauncherDyn internal launcher;
    IVenueTD internal venue;
    IHookTD internal hook;
    PadFeeRouter internal router;
    bool internal cancun;

    modifier needsCancun() {
        vm.skip(!cancun);
        _;
    }

    function setUp() public {
        vm.etch(address(0xC4C4), hex"600160005d00");
        (cancun,) = address(0xC4C4).call("");
        if (!cancun) return;
        vm.chainId(5042);
        vm.warp(T0);
        MockERC20 q = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(q).code);
        usdc = IERC20(ARC_USDC);
        pm = IPMD(deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this))));
        launcher = new ArcV4LauncherDyn(ARC_USDC, TREASURY, 100, 0, address(new ArcSplitVault()));
        venue = IVenueTD(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), address(pm))));
        vm.etch(HOOK, deployCode("ArcDynFeeHook.sol:ArcDynFeeHook", abi.encode(address(pm), address(venue), TREASURY)).code);
        hook = IHookTD(HOOK);
        venue.setHook(HOOK);
        router = new PadFeeRouter(TREASURY, 30);
        venue.setFeeRouter(address(router));
        launcher.wireVenue(address(venue));
        address[6] memory w = [CREATOR, ALICE, BOB, CAROL, DAVE, ERIN];
        for (uint256 i; i < w.length; ++i) {
            deal(ARC_USDC, w[i], 100_000e6, true);
        }
    }

    function _p(uint16 cbuy, uint16 csell, uint16 h, uint16 c, uint16 m)
        internal
        pure
        returns (ArcV4LauncherDyn.LaunchParams memory)
    {
        return ArcV4LauncherDyn.LaunchParams("Dyn", "DYN", "ipfs://x", cbuy, csell, 5_000e6, h, c, m, MKT);
    }

    function _launch(uint16 cbuy, uint16 csell, uint16 h, uint16 c, uint16 m, uint256 buy)
        internal
        returns (address token, ArcSplitVault v)
    {
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), buy);
        (token,) = launcher.launch(_p(cbuy, csell, h, c, m), buy, buy == 0 ? 0 : 1, block.timestamp + 1 hours);
        vm.stopPrank();
        v = ArcSplitVault(launcher.vaultOf(token));
    }

    function _buy(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        usdc.approve(address(router), amt);
        out = router.v4Buy(address(venue), token, amt, 1, who, type(uint256).max);
        vm.stopPrank();
    }

    function _sell(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(address(venue), amt);
        out = router.v4Sell(address(venue), token, amt, 1, who, type(uint256).max);
        vm.stopPrank();
    }

    // ── 1. separate buy/sell fees ──────────────────────────────────────────────────────

    function test_separateBuySellFees_getters_and_directionalMath() public needsCancun {
        // platform default 100/100; creator buy 600, sell 200.
        (address token,) = _launch(600, 200, 5_000, 3_000, 2_000, 0);
        (uint256 pb, uint256 cb) = hook.buyFeeBps(token);
        (uint256 ps, uint256 cs) = hook.sellFeeBps(token);
        assertEq(pb, 100);
        assertEq(cb, 600);
        assertEq(ps, 100);
        assertEq(cs, 200);
        (uint256 tb, uint256 tsell) = hook.totalFeeBps(token);
        assertEq(tb, 700, "buy total 7%");
        assertEq(tsell, 300, "sell total 3%");

        // BUY: the token-side fee splits platform:creator = 100:600 (platformShareBps 0).
        uint256 a = _buy(ALICE, token, 4_000e6);
        (uint128 bpPlat, uint128 bpCre) = hook.accruedOf(token, token);
        assertGt(bpPlat, 0);
        assertApproxEqRel(uint256(bpCre), uint256(bpPlat) * 6, 1e15, "buy: creator 6x platform (600:100)");

        // SELL: the USDC-side fee splits platform:creator = 100:200.
        _sell(ALICE, token, a / 2);
        (uint128 spPlat, uint128 spCre) = hook.accruedOf(token, ARC_USDC);
        assertGt(spPlat, 0);
        assertApproxEqRel(uint256(spCre), uint256(spPlat) * 2, 1e15, "sell: creator 2x platform (200:100)");
    }

    // ── 2. the 10%/side cap, enforced at launch and in the hook ─────────────────────────

    function test_cap_enforcedAtLaunch_bothSides() public needsCancun {
        // default platform 100; creator buy 901 -> 1001 > 1000 -> revert.
        vm.startPrank(CREATOR);
        vm.expectRevert(ArcV4LauncherDyn.BadFee.selector);
        launcher.launch(_p(901, 100, 5_000, 3_000, 2_000), 0, 0, block.timestamp + 1);
        // sell side over the cap too.
        vm.expectRevert(ArcV4LauncherDyn.BadFee.selector);
        launcher.launch(_p(100, 901, 5_000, 3_000, 2_000), 0, 0, block.timestamp + 1);
        vm.stopPrank();
    }

    function test_cap_boundary_exactly10Percent_tradesBothSides() public needsCancun {
        launcher.setDefaultPlatformFee(400, 400); // platform at its practical max
        (address token,) = _launch(600, 600, 10_000, 0, 0, 0); // creator 600 each -> 1000/side total
        (uint256 tb, uint256 ts) = hook.totalFeeBps(token);
        assertEq(tb, 1000);
        assertEq(ts, 1000);
        // both directions still trade at the 10% cap
        uint256 a = _buy(ALICE, token, 3_000e6);
        assertGt(a, 0, "a 10% buy still delivers tokens");
        uint256 got = _sell(ALICE, token, a / 2);
        assertGt(got, 0, "a 10% sell still delivers USDC");
    }

    // ── 3. trap-resistance: a max-fee sell always returns > 0 to the seller ──────────────

    function test_maxFeeSell_neverTrapsTheSeller() public needsCancun {
        launcher.setDefaultPlatformFee(400, 400);
        (address token,) = _launch(600, 600, 5_000, 3_000, 2_000, 0); // 10% both sides
        uint256 a = _buy(ALICE, token, 5_000e6);
        uint256 u0 = usdc.balanceOf(ALICE);
        uint256 got = _sell(ALICE, token, a); // sell everything at the 10% ceiling
        assertGt(got, 0, "seller receives > 0 at the max sell fee");
        assertEq(usdc.balanceOf(ALICE) - u0, got);
    }

    // ── 4. FIXED AT LAUNCH: no path raises a live token's fee ────────────────────────────

    function test_noFeeRaisePath_creatorHasNoSetter() public needsCancun {
        (address token,) = _launch(200, 200, 5_000, 3_000, 2_000, 0);
        // There is no creator-fee setter on the hook at all: a raw call to a plausible selector reverts.
        bytes memory callRaise = abi.encodeWithSignature("setCreatorFees(address,uint16,uint16)", token, uint16(600), uint16(600));
        (bool ok,) = HOOK.call(callRaise);
        assertFalse(ok, "no setCreatorFees exists -> call fails");
        bytes memory callSetP = abi.encodeWithSignature("setPlatformFees(address,uint16,uint16)", token, uint16(400), uint16(400));
        (ok,) = HOOK.call(callSetP);
        assertFalse(ok, "no raising setPlatformFees exists -> call fails");
    }

    function test_platformFee_lowerOnly_adminGated() public needsCancun {
        (address token,) = _launch(200, 200, 5_000, 3_000, 2_000, 0); // platform 100/100
        // a RAISE reverts
        vm.expectRevert(abi.encodeWithSignature("NotLower()"));
        hook.lowerPlatformFees(token, 200, 100);
        // a non-admin cannot lower
        vm.prank(CREATOR);
        vm.expectRevert(abi.encodeWithSignature("NotAdmin()"));
        hook.lowerPlatformFees(token, 50, 50);
        // the admin (launcher owner = this test) lowers it
        hook.lowerPlatformFees(token, 50, 25);
        (uint256 pb,) = hook.buyFeeBps(token);
        (uint256 ps,) = hook.sellFeeBps(token);
        assertEq(pb, 50);
        assertEq(ps, 25);
        // a no-op (equal) reverts; creator tax untouched
        vm.expectRevert(abi.encodeWithSignature("NotLower()"));
        hook.lowerPlatformFees(token, 50, 25);
        (, uint256 cb) = hook.buyFeeBps(token);
        assertEq(cb, 200, "creator tax immutable through a platform lowering");
    }

    // ── 5. dashboard: default fee + creation fee affect only FUTURE launches ─────────────

    function test_defaultPlatformFee_onlyFutureLaunches() public needsCancun {
        (address token1,) = _launch(100, 100, 5_000, 3_000, 2_000, 0); // stamped at 100/100
        launcher.setDefaultPlatformFee(300, 400);
        (address token2,) = _launch(100, 100, 5_000, 3_000, 2_000, 0);
        (uint256 p1b,) = hook.buyFeeBps(token1);
        (uint256 p1s,) = hook.sellFeeBps(token1);
        assertEq(p1b, 100, "existing token untouched");
        assertEq(p1s, 100, "existing token untouched");
        (uint256 p2b,) = hook.buyFeeBps(token2);
        (uint256 p2s,) = hook.sellFeeBps(token2);
        assertEq(p2b, 300, "new token gets the new default");
        assertEq(p2s, 400);
        // owner-gated + capped
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setDefaultPlatformFee(100, 100);
        vm.expectRevert(ArcV4LauncherDyn.BadFee.selector);
        launcher.setDefaultPlatformFee(1001, 100);
    }

    function test_creationFeeUsdc_setter_onlyFutureLaunches() public needsCancun {
        uint256 f0 = usdc.balanceOf(TREASURY);
        _launch(100, 100, 5_000, 3_000, 2_000, 0); // creationFee 0 at construction
        assertEq(usdc.balanceOf(TREASURY) - f0, 0, "no creation fee yet");
        launcher.setCreationFeeUsdc(5e6);
        assertEq(launcher.creationFeeUsdc(), 5e6);
        uint256 f1 = usdc.balanceOf(TREASURY);
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 5e6);
        launcher.launch(_p(100, 100, 5_000, 3_000, 2_000), 0, 0, block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(usdc.balanceOf(TREASURY) - f1, 5e6, "new launch pays the creation fee");
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setCreationFeeUsdc(1e6);
    }

    // ── 6. the split still pays holders/creator/marketing correctly ──────────────────────

    function test_splitMath_usdcSide_afterTrades() public needsCancun {
        (address token, ArcSplitVault v) = _launch(200, 200, 5_000, 3_000, 2_000, 0);
        uint256 a = _buy(ALICE, token, 4_000e6);
        _buy(BOB, token, 2_000e6);
        v.distribute();
        uint256 c0 = usdc.balanceOf(CREATOR);
        uint256 m0 = usdc.balanceOf(MKT);
        uint256 vBefore = usdc.balanceOf(address(v));
        _sell(ALICE, token, a / 4);
        uint256 cut = usdc.balanceOf(address(v)) - vBefore;
        assertGt(cut, 0);
        v.distribute();
        assertEq(usdc.balanceOf(MKT) - m0, (cut * 2_000) / 10_000, "marketing 20%");
        uint256 hol = (cut * 5_000) / 10_000;
        assertEq(usdc.balanceOf(CREATOR) - c0, cut - (cut * 2_000) / 10_000 - hol, "creator 30% (+ rounding)");
        assertEq(v.reserved(0), hol, "holders 50% reserved");
        uint256 aa = usdc.balanceOf(ALICE);
        vm.prank(ALICE);
        v.claim();
        assertGt(usdc.balanceOf(ALICE), aa, "holder claims dividends");
    }

    // ── 7. atomic launch + bundle ────────────────────────────────────────────────────────

    function test_launchAndBundle_proRataDisperse_oneBuyerManyRecipients() public needsCancun {
        address[] memory rcpt = new address[](5);
        rcpt[0] = ALICE; rcpt[1] = BOB; rcpt[2] = CAROL; rcpt[3] = DAVE; rcpt[4] = ERIN;
        uint256[] memory amts = new uint256[](5);
        amts[0] = 1_000e6; amts[1] = 2_000e6; amts[2] = 500e6; amts[3] = 1_500e6; amts[4] = 1_000e6;
        uint256[] memory mins = new uint256[](5);
        uint256 sum;
        for (uint256 i; i < 5; ++i) sum += amts[i];

        ArcV4LauncherDyn.Allocation[] memory none = new ArcV4LauncherDyn.Allocation[](0);
        ArcV4LauncherDyn.AllocationPermit memory permit;

        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), sum);
        (address token, uint256 totalOut) =
            launcher.launchAndBundle(_p(200, 200, 5_000, 3_000, 2_000), none, permit, rcpt, amts, mins, block.timestamp + 1 hours);
        vm.stopPrank();

        assertGt(totalOut, 0);
        // the launcher kept nothing: every bought token was dispersed
        assertEq(IERC20(token).balanceOf(address(launcher)), 0, "launcher holds nothing after the bundle");
        uint256 seen;
        uint256[5] memory bals = [
            IERC20(token).balanceOf(ALICE),
            IERC20(token).balanceOf(BOB),
            IERC20(token).balanceOf(CAROL),
            IERC20(token).balanceOf(DAVE),
            IERC20(token).balanceOf(ERIN)
        ];
        for (uint256 i; i < 5; ++i) seen += bals[i];
        assertEq(seen, totalOut, "recipients hold exactly the bought total");
        // pro-rata: Bob (2000) ~ 2x Alice (1000)
        assertApproxEqRel(bals[1], bals[0] * 2, 1e12, "Bob ~ 2x Alice");
        // the pool opened at the intended mcap (1% supply to platform, 90-day lock)
        assertEq(IERC20(token).balanceOf(TREASURY), SUPPLY / 100, "1% supply to the platform");
        assertEq(venue.unlockTimeOf(token), T0 + 90 days, "LP locked 90 days");
    }

    function test_launchAndBundle_validation() public needsCancun {
        ArcV4LauncherDyn.Allocation[] memory none = new ArcV4LauncherDyn.Allocation[](0);
        ArcV4LauncherDyn.AllocationPermit memory permit;
        address[] memory r1 = new address[](1);
        r1[0] = ALICE;
        uint256[] memory a2 = new uint256[](2);
        uint256[] memory m1 = new uint256[](1);
        vm.startPrank(CREATOR);
        // length mismatch
        vm.expectRevert(ArcV4LauncherDyn.BadBundle.selector);
        launcher.launchAndBundle(_p(200, 200, 5_000, 3_000, 2_000), none, permit, r1, a2, m1, block.timestamp + 1 hours);
        // zero amount
        uint256[] memory a1 = new uint256[](1);
        a1[0] = 0;
        vm.expectRevert(ArcV4LauncherDyn.BadBundle.selector);
        launcher.launchAndBundle(_p(200, 200, 5_000, 3_000, 2_000), none, permit, r1, a1, m1, block.timestamp + 1 hours);
        // empty
        address[] memory r0 = new address[](0);
        uint256[] memory a0 = new uint256[](0);
        vm.expectRevert(ArcV4LauncherDyn.BadBundle.selector);
        launcher.launchAndBundle(_p(200, 200, 5_000, 3_000, 2_000), none, permit, r0, a0, a0, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function test_launchAndBundle_minOutPerRecipientEnforced() public needsCancun {
        address[] memory rcpt = new address[](2);
        rcpt[0] = ALICE; rcpt[1] = BOB;
        uint256[] memory amts = new uint256[](2);
        amts[0] = 1_000e6; amts[1] = 1_000e6;
        uint256[] memory mins = new uint256[](2);
        mins[0] = type(uint128).max; // impossible floor
        mins[1] = 1;
        ArcV4LauncherDyn.Allocation[] memory none = new ArcV4LauncherDyn.Allocation[](0);
        ArcV4LauncherDyn.AllocationPermit memory permit;
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 2_000e6);
        vm.expectRevert(ArcV4LauncherDyn.Slippage.selector);
        launcher.launchAndBundle(_p(200, 200, 5_000, 3_000, 2_000), none, permit, rcpt, amts, mins, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    // ── 8. platform rules unchanged (1% supply, 90-day lock, A-1 pre-init) ───────────────

    function test_platformRulesUnchanged_onePercent_lock_A1() public needsCancun {
        uint256 tr0 = usdc.balanceOf(TREASURY);
        (address token,) = _launch(200, 200, 5_000, 3_000, 2_000, 1_000e6);
        assertEq(IERC20(token).balanceOf(TREASURY), SUPPLY / 100, "1% of supply to the platform");
        assertEq(venue.unlockTimeOf(token), T0 + 90 days, "LP locked 90 days");
        assertEq(usdc.balanceOf(TREASURY) - tr0, 3e6, "0.3% app fee on the opening buy, atomic");
        assertGt(hook.escrowedOf(TREASURY, uint256(uint160(token))), 0, "platform fee on the opening buy");
        // A-1: nobody but the venue initializes a pool on the hook
        MockERC20 x = new MockERC20("X", "X", 18, 0);
        (address c0, address c1) = address(x) < ARC_USDC ? (address(x), ARC_USDC) : (ARC_USDC, address(x));
        vm.expectRevert();
        pm.initialize(ArcPoolKey(c0, c1, 0, 60, HOOK), 1 << 96);
        vm.warp(T0 + 90 days);
        vm.prank(TREASURY);
        venue.unlockLiquidity(token);
    }
}
