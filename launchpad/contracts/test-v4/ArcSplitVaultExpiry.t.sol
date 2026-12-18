// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {ArcV4LauncherAS} from "../src/arc/v2/ArcV4LauncherAS.sol";
import {ArcSplitVaultExpiry} from "../src/arc/v2/ArcSplitVaultExpiry.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {IPMA, IVenueTA, IHookTA} from "./ArcV4LauncherAS.t.sol";

// The 90-day claim window on the AS launcher's vault (ArcSplitVaultExpiry), end to end on a real launch: the same
// fixture as ArcV4LauncherAS.t.sol with the expiry implementation cloned per launch.
//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcSplitVaultExpiryTest
contract ArcSplitVaultExpiryTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044));
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant MKT = address(0x3A3A);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);
    address internal constant TREASURY = address(0xFEE);
    uint256 internal constant T0 = 1_790_000_000;
    /// Trading opens at START (launch at T0 + the 400 s warp). Fixed, never `block.timestamp` in a local: under via_ir a
    /// local copy of block.timestamp is re-read after vm.warp.
    uint256 internal constant START = T0 + 400;

    IPMA internal pm;
    IERC20 internal usdc;
    ArcV4LauncherAS internal launcher;
    IVenueTA internal venue;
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
        launcher = new ArcV4LauncherAS(ARC_USDC, TREASURY, 100, 0, address(new ArcSplitVaultExpiry()));
        venue = IVenueTA(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), address(pm))));
        vm.etch(HOOK, deployCode("ArcDynFeeHookAS.sol:ArcDynFeeHookAS", abi.encode(address(pm), address(venue), TREASURY)).code);
        venue.setHook(HOOK);
        router = new PadFeeRouter(TREASURY, 30);
        venue.setFeeRouter(address(router));
        launcher.wireVenue(address(venue));
        address[5] memory w = [CREATOR, ALICE, BOB, CAROL, address(this)];
        for (uint256 i; i < w.length; ++i) {
            deal(ARC_USDC, w[i], 1_000_000e6, true);
        }
    }

    function _launch() internal returns (address token, ArcSplitVaultExpiry v) {
        address[] memory none = new address[](0);
        // 3% creator tax each side, 50% of it to holders, 50% creator, 0 marketing
        ArcV4LauncherAS.LaunchParams memory p =
            ArcV4LauncherAS.LaunchParams("EX", "EX", "ipfs://x", 300, 300, 5_000e6, 5_000, 5_000, 0, MKT, 0, 0, 0, false, 0);
        vm.prank(CREATOR);
        (token,) = launcher.launch(p, 0, 0, block.timestamp + 1 hours, none);
        v = ArcSplitVaultExpiry(launcher.vaultOf(token));
        vm.warp(START); // past the anti-snipe window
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

    /// Trading by CAROL generates creator tax; ALICE and BOB just hold.
    function _accrue(address token, ArcSplitVaultExpiry v) internal {
        uint256 c = _buy(CAROL, token, 20_000e6);
        _sell(CAROL, token, c / 2);
        v.distribute();
    }

    function _solvent(address token, ArcSplitVaultExpiry v) internal view {
        assertGe(usdc.balanceOf(address(v)), v.reserved(0) + v.owedTotal(0), "USDC solvency");
        assertGe(IERC20(token).balanceOf(address(v)), v.reserved(1) + v.owedTotal(1), "token solvency");
    }

    function test_expiry_clockStartsOnFirstHolding() public needsCancun {
        (address token, ArcSplitVaultExpiry v) = _launch();
        assertEq(v.clockOf(ALICE), 0);
        _buy(ALICE, token, 2_000e6);
        assertEq(v.clockOf(ALICE), block.timestamp, "clock = first eligible holding");
        assertEq(v.expiresAt(ALICE), block.timestamp + 90 days);
        assertEq(v.CLAIM_WINDOW(), 90 days);
    }

    function test_expiry_notBeforeWindow_thenSweepsToPlatformOnly() public needsCancun {
        (address token, ArcSplitVaultExpiry v) = _launch();
        _buy(ALICE, token, 2_000e6);
        _buy(BOB, token, 2_000e6);
        _accrue(token, v);
        (uint256 aq, uint256 at) = v.claimableOf(ALICE);
        (uint256 bq, uint256 bt) = v.claimableOf(BOB);
        assertGt(aq, 0, "alice accrued USDC");

        vm.warp(START + 90 days - 1);
        vm.expectRevert(ArcSplitVaultExpiry.NotExpired.selector);
        v.sweepExpired(ALICE);

        vm.warp(START + 90 days);
        uint256 tq0 = usdc.balanceOf(TREASURY);
        uint256 tt0 = IERC20(token).balanceOf(TREASURY);
        uint256 callerQ0 = usdc.balanceOf(BOB);
        vm.prank(BOB); // anyone may trigger it; the caller gets nothing
        (uint256 q, uint256 t) = v.sweepExpired(ALICE);
        assertEq(q, aq, "swept exactly alice's USDC");
        assertEq(t, at, "swept exactly alice's tokens");
        assertEq(usdc.balanceOf(TREASURY) - tq0, aq, "USDC to the platform wallet");
        assertEq(IERC20(token).balanceOf(TREASURY) - tt0, at, "tokens to the platform wallet");
        assertEq(usdc.balanceOf(BOB), callerQ0, "caller paid nothing");
        (uint256 aq2, uint256 at2) = v.claimableOf(ALICE);
        assertEq(aq2 + at2, 0, "alice has nothing left to claim");
        (uint256 bq2, uint256 bt2) = v.claimableOf(BOB);
        assertEq(bq2, bq, "bob untouched");
        assertEq(bt2, bt, "bob untouched");
        assertEq(v.clockOf(ALICE), block.timestamp, "clock restarted");
        _solvent(token, v);
        vm.expectRevert(ArcSplitVaultExpiry.NotExpired.selector);
        v.sweepExpired(ALICE); // not twice
    }

    function test_expiry_claimRestartsClock() public needsCancun {
        (address token, ArcSplitVaultExpiry v) = _launch();
        _buy(ALICE, token, 2_000e6);
        _accrue(token, v);
        vm.warp(START + 60 days);
        vm.prank(ALICE);
        v.claim();
        _accrue(token, v);
        vm.warp(START + 91 days); // 91 days since first holding, 31 since the claim
        vm.expectRevert(ArcSplitVaultExpiry.NotExpired.selector);
        v.sweepExpired(ALICE);
        vm.warp(START + 150 days); // 90 days after the claim
        (uint256 q,) = v.sweepExpired(ALICE);
        assertGt(q, 0);
        _solvent(token, v);
    }

    function test_expiry_claimForByAnyoneRestartsClockAndPaysHolder() public needsCancun {
        (address token, ArcSplitVaultExpiry v) = _launch();
        _buy(ALICE, token, 2_000e6);
        _accrue(token, v);
        (uint256 aq,) = v.claimableOf(ALICE);
        vm.warp(START + 89 days);
        uint256 a0 = usdc.balanceOf(ALICE);
        vm.prank(BOB);
        v.claimFor(ALICE);
        assertEq(usdc.balanceOf(ALICE) - a0, aq, "paid to the holder");
        vm.warp(START + 100 days);
        vm.expectRevert(ArcSplitVaultExpiry.NotExpired.selector);
        v.sweepExpired(ALICE);
    }

    function test_expiry_neverHolderAndExcludedCannotBeSwept() public needsCancun {
        (, ArcSplitVaultExpiry v) = _launch();
        vm.warp(START + 365 days);
        vm.expectRevert(ArcSplitVaultExpiry.NotExpired.selector);
        v.sweepExpired(address(0xBEEF));
        vm.expectRevert(ArcSplitVaultExpiry.NotExpired.selector);
        v.sweepExpired(CREATOR); // excluded: never had a clock
    }

    function test_expiry_sellingOutKeepsClock_nothingLostEarly() public needsCancun {
        (address token, ArcSplitVaultExpiry v) = _launch();
        uint256 got = _buy(ALICE, token, 2_000e6);
        _accrue(token, v);
        _sell(ALICE, token, got); // sells out: dividends earned so far stay claimable
        (uint256 aq,) = v.claimableOf(ALICE);
        assertGt(aq, 0);
        vm.warp(START + 30 days);
        _buy(ALICE, token, 1_000e6); // re-entering does not restart (or shorten) the clock
        assertEq(v.clockOf(ALICE), START);
        vm.prank(ALICE);
        v.claim();
        _solvent(token, v);
    }
}
