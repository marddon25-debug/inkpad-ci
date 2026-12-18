// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcV4LauncherAS} from "../src/arc/v2/ArcV4LauncherAS.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// No import of src/v4 or lib/v4-core: the venue, hook and PoolManager are deployed from their artifacts and driven
// through ABI-identical interfaces, as test/ArcV4LauncherDyn.t.sol does.
//   FOUNDRY_PROFILE=execnew forge test --match-contract ArcV4LauncherASTest

interface IPMA {
    function unlock(bytes calldata data) external returns (bytes memory);
    function initialize(ArcPoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
}

interface IVenueTA {
    function setHook(address h) external;
    function keyOf(address token) external view returns (ArcPoolKey memory);
    function setFeeRouter(address r) external;
    function feeRouter() external view returns (address);
    function unlockTimeOf(address token) external view returns (uint64);
    function unlockLiquidity(address token) external returns (uint256, uint256);
}

interface IHookTA {
    function flagsOk() external view returns (bool);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
    function buyFeeBps(address token) external view returns (uint256, uint256);
    function sellFeeBps(address token) external view returns (uint256, uint256);
    function totalFeeBps(address token) external view returns (uint256, uint256);
    function accruedOf(address token, address cur) external view returns (uint128, uint128);
    function lowerPlatformFees(address token, uint16 buyBps, uint16 sellBps) external;
    function MAX_TOTAL_FEE_BPS_SIDE() external view returns (uint16);
    function MAX_OPENING_PREMIUM_BPS() external view returns (uint16);
    function MAX_OPENING_TOTAL_BPS() external view returns (uint16);
    function currentOpeningPremiumBps(address token) external view returns (uint256);
    function currentBuyFeeBps(address token) external view returns (uint256, uint256, uint256, uint256);
    function openingScheduleOf(address token)
        external
        view
        returns (uint16, uint32, uint64, uint64, uint256, bool);
}

contract ArcV4LauncherASTest is Test {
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

    IPMA internal pm;
    IERC20 internal usdc;
    ArcV4LauncherAS internal launcher;
    IVenueTA internal venue;
    IHookTA internal hook;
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
        pm = IPMA(deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this))));
        launcher = new ArcV4LauncherAS(ARC_USDC, TREASURY, 100, 0, address(new ArcSplitVault()));
        venue = IVenueTA(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), address(pm))));
        vm.etch(HOOK, deployCode("ArcDynFeeHookAS.sol:ArcDynFeeHookAS", abi.encode(address(pm), address(venue), TREASURY)).code);
        hook = IHookTA(HOOK);
        venue.setHook(HOOK);
        router = new PadFeeRouter(TREASURY, 30);
        venue.setFeeRouter(address(router));
        launcher.wireVenue(address(venue));
        address[7] memory w = [CREATOR, ALICE, BOB, CAROL, DAVE, ERIN, address(this)];
        for (uint256 i; i < w.length; ++i) {
            deal(ARC_USDC, w[i], 1_000_000e6, true);
        }
    }

    // base params: anti-snipe uses the owner DEFAULT (premium/window 0 => default), no min buy, no allowlist.
    function _p(uint16 cbuy, uint16 csell, uint16 h, uint16 c, uint16 m)
        internal
        pure
        returns (ArcV4LauncherAS.LaunchParams memory)
    {
        return ArcV4LauncherAS.LaunchParams("AS", "AS", "ipfs://x", cbuy, csell, 5_000e6, h, c, m, MKT, 0, 0, 0, false, 0);
    }

    function _pOpen(uint16 cbuy, uint16 csell, uint16 prem, uint32 win)
        internal
        pure
        returns (ArcV4LauncherAS.LaunchParams memory p)
    {
        p = ArcV4LauncherAS.LaunchParams("AS", "AS", "ipfs://x", cbuy, csell, 5_000e6, 5_000, 3_000, 2_000, MKT, prem, win, 0, false, 0);
    }

    function _launch(uint16 cbuy, uint16 csell, uint16 h, uint16 c, uint16 m, uint256 buy)
        internal
        returns (address token)
    {
        address[] memory none = new address[](0);
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), buy + launcher.creationFeeUsdc());
        (token,) = launcher.launch(_p(cbuy, csell, h, c, m), buy, buy == 0 ? 0 : 1, block.timestamp + 1 hours, none);
        vm.stopPrank();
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

    // ══════════════════════ ANTI-SNIPE: the decaying opening premium ══════════════════════

    // 1. THE CORE PROOF: a block-0 buy-then-immediate-sell in the window LOSES MONEY, and loses MATERIALLY MORE than
    //    the identical round trip after the window - the extra loss IS the anti-snipe premium, paid to the platform.
    function test_antisnipe_block0SnipeIsUnprofitable() public needsCancun {
        uint256 inUsdc = 5_000e6;

        // (a) BLOCK-0 SNIPE: first buyer in the window pays base buy fee + full 30% premium, then dumps immediately.
        address snipeTok = _launch(0, 0, 10_000, 0, 0, 0);
        assertEq(hook.currentOpeningPremiumBps(snipeTok), 3_000, "block-0 premium is the full 30%");
        uint256 u0 = usdc.balanceOf(ALICE);
        uint256 sGot = _buy(ALICE, snipeTok, inUsdc);
        uint256 sBack = _sell(ALICE, snipeTok, sGot); // same block / window
        assertEq(u0 - usdc.balanceOf(ALICE), inUsdc - sBack, "net USDC lost on the snipe round trip");
        assertLt(sBack, inUsdc, "a block-0 snipe loses money");
        (uint128 plat,) = hook.accruedOf(snipeTok, snipeTok);
        assertGt(plat, 0, "the premium reached the platform");

        // (b) THE SAME ROUND TRIP AFTER THE WINDOW: only the base fees, no premium.
        address baseTok = _launch(0, 0, 10_000, 0, 0, 0);
        vm.warp(T0 + 301);
        assertEq(hook.currentOpeningPremiumBps(baseTok), 0, "premium is exactly 0 after the window");
        (,,, uint256 totalBps) = hook.currentBuyFeeBps(baseTok);
        assertEq(totalBps, 100, "after the window the buy fee is just the 1% base platform fee");
        uint256 b0 = usdc.balanceOf(BOB);
        uint256 bGot = _buy(BOB, baseTok, inUsdc);
        uint256 bBack = _sell(BOB, baseTok, bGot);
        assertEq(b0 - usdc.balanceOf(BOB), inUsdc - bBack, "net USDC lost on the post-window round trip");
        assertGt(bBack, (inUsdc * 90) / 100, "a post-window round trip recovers > 90% (no premium)");

        // THE PREMIUM IS WHAT MAKES THE SNIPE LOSE: the in-window loss is many times the post-window loss.
        uint256 snipeLoss = inUsdc - sBack;
        uint256 baseLoss = inUsdc - bBack;
        assertGt(snipeLoss, baseLoss * 3, "the opening premium multiplies the round-trip cost (anti-snipe bites)");
    }

    // 3. The premium decays linearly to exactly 0, and the getters disclose it.
    function test_antisnipe_premiumDecaysLinearly_getters() public needsCancun {
        address token = _launch(0, 0, 10_000, 0, 0, 0);
        (uint16 startBps, uint32 window, uint64 lt, uint64 endTime, uint256 nowBps, bool active) =
            hook.openingScheduleOf(token);
        assertEq(startBps, 3_000);
        assertEq(window, 300);
        assertEq(lt, T0);
        assertEq(endTime, T0 + 300);
        assertEq(nowBps, 3_000, "at open: full premium");
        assertTrue(active);

        vm.warp(T0 + 150); // halfway
        assertApproxEqAbs(hook.currentOpeningPremiumBps(token), 1_500, 20, "~half premium at the midpoint");
        vm.warp(T0 + 299);
        assertApproxEqAbs(hook.currentOpeningPremiumBps(token), 10, 10, "near 0 at the end");
        vm.warp(T0 + 300);
        assertEq(hook.currentOpeningPremiumBps(token), 0, "exactly 0 at the window end");
        vm.warp(T0 + 10_000);
        assertEq(hook.currentOpeningPremiumBps(token), 0, "stays 0 forever after");
    }

    // 4. The premium goes to the PLATFORM ONLY, never the creator.
    function test_antisnipe_premiumToPlatformOnly() public needsCancun {
        // creator buy 600 bps, platform 100 bps, platformShareBps 0 (locker default).
        address token = _launch(600, 0, 5_000, 3_000, 2_000, 0);
        _buy(ALICE, token, 5_000e6); // in-window buy: platform gets 100 + 3000 premium; creator gets 600
        (uint128 plat, uint128 cre) = hook.accruedOf(token, token);
        assertGt(cre, 0, "creator still gets its base tax");
        // platform (3100 bps) : creator (600 bps) ~ 31:6
        assertApproxEqRel(uint256(plat) * 6, uint256(cre) * 31, 2e16, "premium accrues to platform, not creator");
    }

    // 5. The creator's recommended SEED buy is EXEMPT from the premium (armed only after it).
    function test_antisnipe_seedBuyExempt() public needsCancun {
        vm.recordLogs();
        address token = _launch(0, 0, 10_000, 0, 0, 5_000e6); // seed buy of 5000 USDC to the creator
        // no OpeningPremiumTaken during the launch tx (the seed is exempt)
        Vm.Log[] memory logs = vm.getRecordedLogs();
        // OpeningPremiumTaken(PoolId indexed id, address indexed token, Currency currency, uint256 premiumBps, uint256 amount)
        // PoolId -> bytes32, Currency -> address in the canonical signature.
        bytes32 sig = keccak256("OpeningPremiumTaken(bytes32,address,address,uint256,uint256)");
        bool premiumDuringSeed;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length != 0 && logs[i].topics[0] == sig) premiumDuringSeed = true;
        }
        assertFalse(premiumDuringSeed, "seed buy pays no opening premium");
        // but the window IS now armed and active for everyone else
        assertEq(hook.currentOpeningPremiumBps(token), 3_000, "window armed after the seed");
    }

    // 6. A buy at the MAX opening fee still delivers > 0 tokens (the 60% total cap never bricks a buy).
    function test_antisnipe_maxOpeningFee_neverBricksABuy() public needsCancun {
        launcher.setDefaultOpeningSchedule(5_000, 300); // 50% premium
        launcher.setDefaultPlatformFee(400, 400);
        address token = _launch(600, 600, 10_000, 0, 0, 0); // base buy 1000 + premium 5000 = 6000 (the cap)
        (,,, uint256 totalBps) = hook.currentBuyFeeBps(token);
        assertEq(totalBps, 6_000, "combined buy fee clamped to the 60% opening cap");
        uint256 got = _buy(ALICE, token, 5_000e6);
        assertGt(got, 0, "a buy at the 60% ceiling still delivers tokens");
    }

    // 7. The opening schedule is FIXED at launch: no path raises it; decaying to base is the only movement.
    function test_antisnipe_scheduleIsImmutable_noRaise() public needsCancun {
        address token = _launch(0, 0, 10_000, 0, 0, 0);
        // no arm-again path
        bytes memory reArm = abi.encodeWithSignature("armOpening(address)", token);
        (bool ok,) = HOOK.call(reArm);
        assertFalse(ok, "armOpening cannot be called twice / by a non-launcher");
        // no setter raises the premium
        bytes memory raise = abi.encodeWithSignature("setOpeningPremium(address,uint16)", token, uint16(5000));
        (ok,) = HOOK.call(raise);
        assertFalse(ok, "there is no opening-premium raise setter");
    }

    // 8. Owner default opening schedule applies only to FUTURE launches; a creator may override within caps.
    function test_antisnipe_defaultAndOverride() public needsCancun {
        address a = _launch(0, 0, 10_000, 0, 0, 0); // default 3000/300
        (uint16 sa,,,,,) = hook.openingScheduleOf(a);
        assertEq(sa, 3_000);
        launcher.setDefaultOpeningSchedule(2_000, 120);
        address b = _launch(0, 0, 10_000, 0, 0, 0);
        (uint16 sb, uint32 wb,,,,) = hook.openingScheduleOf(b);
        assertEq(sb, 2_000, "new default for future launches");
        assertEq(wb, 120);
        (uint16 saAfter,,,,,) = hook.openingScheduleOf(a);
        assertEq(saAfter, 3_000, "existing token's schedule untouched");

        // creator override within caps
        address[] memory none = new address[](0);
        vm.prank(CREATOR);
        (address c,) = launcher.launch(_pOpen(0, 0, 4_000, 600), 0, 0, block.timestamp + 1 hours, none);
        (uint16 sc, uint32 wc,,,,) = hook.openingScheduleOf(c);
        assertEq(sc, 4_000, "creator override premium");
        assertEq(wc, 600);

        // override over the cap reverts
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherAS.BadOpening.selector);
        launcher.launch(_pOpen(0, 0, 5_001, 300), 0, 0, block.timestamp + 1 hours, none);
        // window too short reverts
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherAS.BadOpening.selector);
        launcher.launch(_pOpen(0, 0, 3_000, 10), 0, 0, block.timestamp + 1 hours, none);

        // owner-gated
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setDefaultOpeningSchedule(100, 60);
    }

    // ══════════════════════ ALLOWLIST WINDOW (opt-in, default OFF) ══════════════════════

    function test_allowlist_gatesBuys_sellsAlwaysOpen() public needsCancun {
        address[] memory list = new address[](1);
        list[0] = ALICE;
        vm.startPrank(CREATOR);
        // allowlist window 1 hour, ALICE allowlisted; premium default still applies.
        ArcV4LauncherAS.LaunchParams memory p =
            ArcV4LauncherAS.LaunchParams("AS", "AS", "ipfs://x", 0, 0, 5_000e6, 10_000, 0, 0, MKT, 0, 0, 0, true, 3600);
        (address token,) = launcher.launch(p, 0, 0, block.timestamp + 1 hours, list);
        vm.stopPrank();

        // non-allowlisted BOB cannot buy during the window
        vm.startPrank(BOB);
        usdc.approve(address(router), 1_000e6);
        vm.expectRevert();
        router.v4Buy(address(venue), token, 1_000e6, 1, BOB, type(uint256).max);
        vm.stopPrank();

        // allowlisted ALICE can buy, and can always sell
        uint256 got = _buy(ALICE, token, 2_000e6);
        assertGt(got, 0, "allowlisted buyer gets in");
        uint256 back = _sell(ALICE, token, got / 2);
        assertGt(back, 0, "a holder can always sell during the allowlist window");

        // after the window anyone can buy
        vm.warp(T0 + 3601);
        uint256 bobGot = _buy(BOB, token, 1_000e6);
        assertGt(bobGot, 0, "after the allowlist window anyone buys");
    }

    function test_allowlist_defaultOff() public needsCancun {
        address token = _launch(0, 0, 10_000, 0, 0, 0);
        assertEq(LaunchToken(token).allowlistUntil(), 0, "no allowlist by default");
        uint256 got = _buy(BOB, token, 1_000e6); // anyone buys immediately
        assertGt(got, 0);
    }

    function test_allowlist_endEarly_creatorOnly() public needsCancun {
        address[] memory list = new address[](1);
        list[0] = ALICE;
        vm.startPrank(CREATOR);
        ArcV4LauncherAS.LaunchParams memory p =
            ArcV4LauncherAS.LaunchParams("AS", "AS", "ipfs://x", 0, 0, 5_000e6, 10_000, 0, 0, MKT, 0, 0, 0, true, 3600);
        (address token,) = launcher.launch(p, 0, 0, block.timestamp + 1 hours, list);
        vm.stopPrank();
        // non-creator cannot end it
        vm.prank(ALICE);
        vm.expectRevert(ArcV4LauncherAS.NotCreator.selector);
        launcher.endAllowlist(token);
        // creator ends it; BOB can now buy
        vm.prank(CREATOR);
        launcher.endAllowlist(token);
        uint256 got = _buy(BOB, token, 1_000e6);
        assertGt(got, 0, "allowlist ended early -> open");
    }

    // ══════════════════════ MIN / RECOMMENDED OPENING BUY ══════════════════════

    function test_minOpeningBuy_optIn_reverts_defaultOff() public needsCancun {
        address[] memory none = new address[](0);
        // opt-in floor of 1000 USDC, buy only 500 -> revert
        ArcV4LauncherAS.LaunchParams memory p =
            ArcV4LauncherAS.LaunchParams("AS", "AS", "ipfs://x", 0, 0, 5_000e6, 10_000, 0, 0, MKT, 0, 0, 1_000e6, false, 0);
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 500e6);
        vm.expectRevert(ArcV4LauncherAS.MinOpeningBuy.selector);
        launcher.launch(p, 500e6, 1, block.timestamp + 1 hours, none);
        // meeting the floor is fine
        usdc.approve(address(launcher), 1_000e6);
        (address token,) = launcher.launch(p, 1_000e6, 1, block.timestamp + 1 hours, none);
        vm.stopPrank();
        assertTrue(token != address(0));
        // default (floor 0) never reverts on a tiny / zero opening buy
        _launch(0, 0, 10_000, 0, 0, 0);
    }

    // ══════════════════════ CARRIED OVER FROM ArcV4LauncherDyn (unchanged behaviour) ══════════════════════

    function test_dyn_separateBuySellFees() public needsCancun {
        address token = _launch(600, 200, 5_000, 3_000, 2_000, 0);
        (uint256 pb, uint256 cb) = hook.buyFeeBps(token);
        (uint256 ps, uint256 cs) = hook.sellFeeBps(token);
        assertEq(pb, 100);
        assertEq(cb, 600);
        assertEq(ps, 100);
        assertEq(cs, 200);
    }

    function test_dyn_cap_enforcedAtLaunch() public needsCancun {
        address[] memory none = new address[](0);
        vm.startPrank(CREATOR);
        vm.expectRevert(ArcV4LauncherAS.BadFee.selector);
        launcher.launch(_p(901, 100, 5_000, 3_000, 2_000), 0, 0, block.timestamp + 1, none);
        vm.expectRevert(ArcV4LauncherAS.BadFee.selector);
        launcher.launch(_p(100, 901, 5_000, 3_000, 2_000), 0, 0, block.timestamp + 1, none);
        vm.stopPrank();
    }

    function test_dyn_platformFee_lowerOnly() public needsCancun {
        address token = _launch(200, 200, 5_000, 3_000, 2_000, 0);
        vm.expectRevert(abi.encodeWithSignature("NotLower()"));
        hook.lowerPlatformFees(token, 200, 100);
        vm.prank(CREATOR);
        vm.expectRevert(abi.encodeWithSignature("NotAdmin()"));
        hook.lowerPlatformFees(token, 50, 50);
        hook.lowerPlatformFees(token, 50, 25);
        (uint256 pb,) = hook.buyFeeBps(token);
        assertEq(pb, 50);
        (, uint256 cb) = hook.buyFeeBps(token);
        assertEq(cb, 200, "creator tax immutable");
    }

    function test_dyn_maxFeeSell_neverTraps() public needsCancun {
        launcher.setDefaultPlatformFee(400, 400);
        address token = _launch(600, 600, 5_000, 3_000, 2_000, 0);
        uint256 a = _buy(ALICE, token, 5_000e6);
        vm.warp(T0 + 400); // past the window so this is a pure base-fee test
        uint256 got = _sell(ALICE, token, a);
        assertGt(got, 0, "seller receives > 0 at the max sell fee");
    }

    function test_dyn_creationFee_futureOnly() public needsCancun {
        launcher.setCreationFeeUsdc(5e6);
        uint256 f1 = usdc.balanceOf(TREASURY);
        _launch(100, 100, 5_000, 3_000, 2_000, 0);
        assertEq(usdc.balanceOf(TREASURY) - f1, 5e6, "new launch pays the creation fee");
    }

    function test_dyn_split_usdcSide() public needsCancun {
        address token = _launch(200, 200, 5_000, 3_000, 2_000, 0);
        ArcSplitVault v = ArcSplitVault(launcher.vaultOf(token));
        vm.warp(T0 + 400);
        uint256 a = _buy(ALICE, token, 4_000e6);
        uint256 m0 = usdc.balanceOf(MKT);
        uint256 vBefore = usdc.balanceOf(address(v));
        _sell(ALICE, token, a / 4);
        uint256 cut = usdc.balanceOf(address(v)) - vBefore;
        assertGt(cut, 0);
        v.distribute();
        assertEq(usdc.balanceOf(MKT) - m0, (cut * 2_000) / 10_000, "marketing 20%");
    }

    function test_dyn_launchAndBundle_proRata() public needsCancun {
        address[] memory rcpt = new address[](3);
        rcpt[0] = ALICE; rcpt[1] = BOB; rcpt[2] = CAROL;
        uint256[] memory amts = new uint256[](3);
        amts[0] = 1_000e6; amts[1] = 2_000e6; amts[2] = 1_000e6;
        uint256[] memory mins = new uint256[](3);
        uint256 sum = 4_000e6;
        ArcV4LauncherAS.Allocation[] memory none = new ArcV4LauncherAS.Allocation[](0);
        ArcV4LauncherAS.AllocationPermit memory permit;
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), sum);
        (address token, uint256 totalOut) =
            launcher.launchAndBundle(_p(200, 200, 5_000, 3_000, 2_000), none, permit, rcpt, amts, mins, block.timestamp + 1 hours);
        vm.stopPrank();
        assertGt(totalOut, 0);
        assertEq(IERC20(token).balanceOf(address(launcher)), 0, "launcher holds nothing");
        assertApproxEqRel(IERC20(token).balanceOf(BOB), IERC20(token).balanceOf(ALICE) * 2, 1e12, "Bob ~ 2x Alice");
        assertEq(IERC20(token).balanceOf(TREASURY), SUPPLY / 100, "1% supply to platform");
        assertEq(venue.unlockTimeOf(token), T0 + 90 days, "LP locked 90 days");
        // the bundle seed is exempt (premium armed after); window now active for others
        assertEq(hook.currentOpeningPremiumBps(token), 3_000, "window armed after the bundle seed");
    }

    function test_dyn_platformRules_onePercent_lock_A1() public needsCancun {
        address token = _launch(200, 200, 5_000, 3_000, 2_000, 1_000e6);
        assertEq(IERC20(token).balanceOf(TREASURY), SUPPLY / 100, "1% of supply to the platform");
        assertEq(venue.unlockTimeOf(token), T0 + 90 days, "LP locked 90 days");
        MockERC20 x = new MockERC20("X", "X", 18, 0);
        (address c0, address c1) = address(x) < ARC_USDC ? (address(x), ARC_USDC) : (ARC_USDC, address(x));
        vm.expectRevert();
        pm.initialize(ArcPoolKey(c0, c1, 0, 60, HOOK), 1 << 96);
        vm.warp(T0 + 90 days);
        vm.prank(TREASURY);
        venue.unlockLiquidity(token);
    }

    // Owner policy: every buy pays the platform 1% of the tokens bought (on top of the creator tax), and the LP
    // stays locked 90 days with only the platform able to unlock it afterwards.
    function test_policy_buyPaysOnePercentOfTokens_lpLockedToPlatform() public needsCancun {
        address token = _launch(0, 0, 5_000, 3_000, 2_000, 0);
        vm.warp(T0 + 3 days + 1); // past any opening window: base fee only
        (uint128 platBefore,) = hook.accruedOf(token, token);
        uint256 got = _buy(ALICE, token, 1_000e6);
        (uint128 platAfter, uint128 cre) = hook.accruedOf(token, token);
        uint256 fee = uint256(platAfter - platBefore);
        assertEq(cre, 0, "no creator tax configured");
        assertApproxEqRel(fee * 100, got + fee, 1e15, "platform takes 1% of the gross tokens bought");

        vm.warp(T0 + 90 days - 1);
        vm.prank(TREASURY);
        vm.expectRevert();
        venue.unlockLiquidity(token);
        vm.warp(T0 + 90 days);
        vm.prank(ALICE);
        vm.expectRevert();
        venue.unlockLiquidity(token);
        vm.prank(TREASURY);
        venue.unlockLiquidity(token);
    }

    // ══════════════════════ TRANSPARENT COMMUNITY TAKEOVER (CTO) ══════════════════════
    // The creator-tax recipient IS the split vault's `creator`, so the CTO lives on ArcSplitVault.

    event CreatorReassigned(
        address indexed oldCreator, address indexed newCreator, address by, bool movedMarketing, string reason
    );
    event TakeoverArmed(address indexed successor, uint64 executeAfter, bool moveMarketing);

    function _vault(address token) internal view returns (ArcSplitVault) {
        return ArcSplitVault(launcher.vaultOf(token));
    }

    // Accrue a creator cut into the vault (undistributed), via a post-window sell tax.
    function _accrueCreatorCut(address token) internal {
        vm.warp(T0 + 400); // past the opening window: no premium noise
        uint256 got = _buy(BOB, token, 4_000e6);
        _sell(BOB, token, got / 2); // sell tax (creator) accrues to the vault in USDC
    }

    // 1. THE CORE PROOF: a voluntary handoff moves the split vault's creator recipient, so the creator's cut already
    //    sitting in the vault is paid to the NEW owner - not the old creator - and the move is on-chain via
    //    CreatorReassigned. Full creator split (holders 0 / creator 100% / marketing 0).
    function test_cto_voluntaryReassign_redirectsCreatorCut() public needsCancun {
        address token = _launch(0, 300, 0, 10_000, 0, 0);
        ArcSplitVault v = _vault(token);
        _accrueCreatorCut(token);

        uint256 vaultUsdc = usdc.balanceOf(address(v));
        assertGt(vaultUsdc, 0, "a creator cut is sitting in the vault");
        uint256 aliceBefore = usdc.balanceOf(ALICE);
        uint256 creatorBefore = usdc.balanceOf(CREATOR);

        vm.expectEmit(true, true, false, true, address(v));
        emit CreatorReassigned(CREATOR, ALICE, CREATOR, false, "handoff");
        vm.prank(CREATOR);
        v.reassignCreator(ALICE, false, "handoff");

        assertEq(v.creator(), ALICE, "vault creator recipient moved");
        assertEq(v.marketing(), MKT, "marketing untouched when moveMarketing=false");

        v.distribute();
        assertEq(usdc.balanceOf(ALICE) - aliceBefore, vaultUsdc, "the pending creator cut is paid to the NEW owner");
        assertEq(usdc.balanceOf(CREATOR), creatorBefore, "the old creator receives nothing further");
    }

    // 2. AUTH: only the current creator may reassign; non-creator / zero / self are rejected.
    function test_cto_voluntary_auth() public needsCancun {
        address token = _launch(0, 300, 0, 10_000, 0, 0);
        ArcSplitVault v = _vault(token);
        vm.prank(ALICE);
        vm.expectRevert(ArcSplitVault.Auth.selector);
        v.reassignCreator(ALICE, false, "x");
        vm.startPrank(CREATOR);
        vm.expectRevert(ArcSplitVault.Zero.selector);
        v.reassignCreator(address(0), false, "x");
        vm.expectRevert(ArcSplitVault.BadTakeover.selector);
        v.reassignCreator(CREATOR, false, "x"); // no-op to self
        vm.stopPrank();
    }

    // 3. moveMarketing=true moves the marketing recipient too.
    function test_cto_moveMarketing() public needsCancun {
        address token = _launch(0, 300, 5_000, 3_000, 2_000, 0);
        ArcSplitVault v = _vault(token);
        vm.prank(CREATOR);
        v.reassignCreator(ALICE, true, "full-handoff");
        assertEq(v.creator(), ALICE, "creator moved");
        assertEq(v.marketing(), ALICE, "marketing moved with it");
    }

    // 4. GOVERNANCE/ABANDONMENT PATH: the creator arms a delayed, disclosed handoff that ANYONE finalizes after the
    //    notice period - no platform/launcher power. Early execution and bad windows are rejected.
    function test_cto_armExecute_governancePath() public needsCancun {
        address token = _launch(0, 300, 0, 10_000, 0, 0);
        ArcSplitVault v = _vault(token);

        // bad delay bounds
        vm.startPrank(CREATOR);
        vm.expectRevert(ArcSplitVault.BadTakeover.selector);
        v.armTakeover(CAROL, 1 days, false); // < MIN_TAKEOVER_DELAY
        vm.expectRevert(ArcSplitVault.BadTakeover.selector);
        v.armTakeover(CAROL, 31 days, false); // > MAX_TAKEOVER_DELAY
        // arm it properly
        uint64 execAfter = uint64(block.timestamp) + 7 days;
        vm.expectEmit(true, false, false, true, address(v));
        emit TakeoverArmed(CAROL, execAfter, false);
        v.armTakeover(CAROL, 7 days, false);
        vm.stopPrank();

        // non-creator cannot arm
        vm.prank(ALICE);
        vm.expectRevert(ArcSplitVault.Auth.selector);
        v.armTakeover(ALICE, 7 days, false);

        // cannot finalize before the notice period
        vm.prank(BOB);
        vm.expectRevert(ArcSplitVault.TakeoverNotReady.selector);
        v.executeTakeover();

        // after the window ANYONE (BOB) finalizes -> CAROL becomes the creator, reason is disclosed
        vm.warp(execAfter + 1);
        vm.expectEmit(true, true, false, true, address(v));
        emit CreatorReassigned(CREATOR, CAROL, BOB, false, "community-takeover");
        vm.prank(BOB);
        v.executeTakeover();
        assertEq(v.creator(), CAROL, "governance handoff moved the recipient");

        // the armed record is consumed
        vm.prank(BOB);
        vm.expectRevert(ArcSplitVault.NoTakeover.selector);
        v.executeTakeover();
    }

    // 5. The creator can cancel a pending armed takeover; execution then reverts.
    function test_cto_cancel() public needsCancun {
        address token = _launch(0, 300, 0, 10_000, 0, 0);
        ArcSplitVault v = _vault(token);
        vm.prank(CREATOR);
        v.armTakeover(CAROL, 7 days, false);
        vm.prank(ALICE);
        vm.expectRevert(ArcSplitVault.Auth.selector);
        v.cancelTakeover();
        vm.prank(CREATOR);
        v.cancelTakeover();
        vm.warp(T0 + 8 days);
        vm.prank(BOB);
        vm.expectRevert(ArcSplitVault.NoTakeover.selector);
        v.executeTakeover();
    }

    // 6. INVARIANTS PRESERVED: a CTO never raises a fee and never touches the locked LP.
    function test_cto_preservesFeeCapsAndLpLock() public needsCancun {
        address token = _launch(300, 300, 5_000, 3_000, 2_000, 0);
        ArcSplitVault v = _vault(token);
        (uint256 pb0, uint256 cb0) = hook.buyFeeBps(token);
        (uint256 ps0, uint256 cs0) = hook.sellFeeBps(token);
        uint16 h0 = v.holdersBps();
        uint16 m0 = v.marketingBps();
        uint64 unlock0 = venue.unlockTimeOf(token);

        vm.prank(CREATOR);
        v.reassignCreator(ALICE, true, "handoff");

        (uint256 pb1, uint256 cb1) = hook.buyFeeBps(token);
        (uint256 ps1, uint256 cs1) = hook.sellFeeBps(token);
        assertEq(pb1, pb0, "platform buy fee unchanged");
        assertEq(cb1, cb0, "creator buy fee unchanged");
        assertEq(ps1, ps0, "platform sell fee unchanged");
        assertEq(cs1, cs0, "creator sell fee unchanged");
        assertEq(v.holdersBps(), h0, "holders split bps unchanged");
        assertEq(v.marketingBps(), m0, "marketing split bps unchanged");
        assertEq(venue.unlockTimeOf(token), unlock0, "LP lock untouched by a CTO");

        // LP still cannot be pulled early by anyone, including the new owner
        vm.prank(ALICE);
        vm.expectRevert();
        venue.unlockLiquidity(token);
    }

    // 7. A voluntary reassign clears any armed governance takeover (no stale finalize path).
    function test_cto_voluntaryClearsArmed() public needsCancun {
        address token = _launch(0, 300, 0, 10_000, 0, 0);
        ArcSplitVault v = _vault(token);
        vm.startPrank(CREATOR);
        v.armTakeover(CAROL, 7 days, false);
        v.reassignCreator(ALICE, false, "handoff"); // clears the armed takeover
        vm.stopPrank();
        vm.warp(T0 + 8 days);
        vm.prank(BOB);
        vm.expectRevert(ArcSplitVault.NoTakeover.selector);
        v.executeTakeover();
        assertEq(v.creator(), ALICE, "voluntary handoff stands");
    }
}
