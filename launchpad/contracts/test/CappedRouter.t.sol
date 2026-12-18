// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {CappedSwapRouter} from "../src/CappedSwapRouter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// THE 5% CAP, against real Arc Uniswap v3 code.
///
/// A slippage FLOOR protects the caller. It does not protect them from themselves: set a 40%
/// tolerance and you may walk the whole book. On the measured NVDAB/USDT pool the curve goes
/// 4.4% at $1.5M to 20% at $2M, because the pool runs dry - the hazard is the cliff, and a
/// floor cannot see it. This cap is computed from the pool's own pre-trade price, so it
/// tracks liquidity instead of going stale like a hardcoded notional would.
contract CappedRouterTest is Test {
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    uint256 constant DL = type(uint256).max;

    Launchpad pad;
    LaunchRouter router;
    CappedSwapRouter dex;
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address token;
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042;
        if (!onArc) return;
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(impl).code);
        pad = new Launchpad(ARC_V3_FACTORY, ARC_USDC, address(0xFEE), 10, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        dex = new CappedSwapRouter(ARC_V3_FACTORY, address(0xFEE2), 50);

        MockERC20(ARC_USDC).mint(creator, 1_000_000e6);
        vm.startPrank(creator);
        IERC20(ARC_USDC).approve(address(pad), type(uint256).max);
        // A deliberately deep open so there is room to find the cliff.
        (token,) = pad.launchAt(
            Launchpad.LaunchParams("Cap", "CAP", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)),
            1_000_000, 0, 0, 0, DL
        );
        vm.stopPrank();
        MockERC20(ARC_USDC).mint(alice, 100_000_000e6);
        vm.prank(alice);
        IERC20(ARC_USDC).approve(address(dex), type(uint256).max);
    }

    function _try(uint256 usdc) internal returns (bool ok, uint256 impact) {
        vm.prank(alice);
        try dex.swap(ARC_USDC, token, 3000, usdc, 1, alice, DL) returns (uint256, uint256 imp) {
            return (true, imp);
        } catch {
            return (false, 0);
        }
    }

    function test_theCapBindsAndTheCurveIsVisible() public {
        if (!onArc) return;
        console2.log("  usdc in      filled?   impact bps");
        uint256 lastOk;
        uint256[8] memory sizes = [uint256(100e6), 1_000e6, 5_000e6, 10_000e6, 25_000e6, 50_000e6, 100_000e6, 250_000e6];
        for (uint256 i; i < sizes.length; i++) {
            uint256 snap = vm.snapshotState();
            (bool ok, uint256 imp) = _try(sizes[i]);
            console2.log(sizes[i] / 1e6, ok ? 1 : 0, imp);
            if (ok) { if (sizes[i] > lastOk) lastOk = sizes[i]; assertLe(imp, 500, "a filled trade must be inside the cap"); }
            vm.revertToState(snap);
        }
        assertGt(lastOk, 0, "nothing filled at all - the fixture is wrong, not the cap");
        console2.log("  largest size that filled inside 5% (USDC):", lastOk / 1e6);
    }

    /// The point of the whole contract: an oversized trade is REFUSED, not filled badly,
    /// even when the caller sets a floor low enough to accept the damage.
    function test_oversizedTradeIsRefusedEvenWithAZeroRiskFloor() public {
        if (!onArc) return;
        vm.prank(alice);
        vm.expectRevert();
        dex.swap(ARC_USDC, token, 3000, 5_000_000e6, 1, alice, DL);
    }

    function test_capIsImmutableAndFivePercent() public {
        if (!onArc) return;
        assertEq(dex.MAX_IMPACT_BPS(), 500);
        assertEq(dex.feeBps(), 50);
    }

    function test_zeroFloorStillRefused() public {
        if (!onArc) return;
        vm.prank(alice);
        vm.expectRevert(CappedSwapRouter.NoFloor.selector);
        dex.swap(ARC_USDC, token, 3000, 1_000e6, 0, alice, DL);
    }
}
