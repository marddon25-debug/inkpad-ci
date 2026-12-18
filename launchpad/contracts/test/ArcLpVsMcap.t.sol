// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// Walks a real launch up with real buys and prints, at each step, what is actually IN the
/// pool against the market cap that implies. Measured, not modelled: the shape of a
/// single-sided v3 launch is not obvious from the formulas and the whole point is to see
/// how much real liquidity backs a given headline cap.
contract ArcLpVsMcapTest is Test {
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    uint256 constant DL = type(uint256).max;
    uint256 constant SUPPLY = 1_000_000_000e18;

    Launchpad pad;
    LaunchRouter router;
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042;
        if (!onArc) return;
        pad = new Launchpad(ARC_V3_FACTORY, ARC_USDC, address(0xFEE), 10, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(impl).code);
    }

    function test_walkTheCurve() public {
        if (!onArc) return;
        vm.prank(creator);
        address token = pad.launch(Launchpad.LaunchParams(
            "Curve", "CRV", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
            0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
        ));
        address pool = pad.poolOf(token);

        MockERC20(ARC_USDC).mint(alice, 10_000_000e6);
        vm.startPrank(alice);
        IERC20(ARC_USDC).approve(address(router), type(uint256).max);

        uint256 spentTotal;
        uint256 heldTotal;
        console2.log("STEP,cumUsdcSpent6,poolUsdc6,poolTokens18,soldTokens18,mcap6");
        for (uint256 i = 0; i < 24; i++) {
            uint256 step = 250e6; // 250 USDC per step
            uint256 got = router.buy(token, step, 0, alice, DL);
            spentTotal += step;
            heldTotal += got;

            uint256 poolUsdc = IERC20(ARC_USDC).balanceOf(pool);
            uint256 poolTok = IERC20(token).balanceOf(pool);
            // price implied by THIS fill, scaled to the whole supply
            uint256 mcap6 = got == 0 ? 0 : (step * SUPPLY) / got;
            console2.log(
                string.concat(
                    "ROW,", vm.toString(spentTotal), ",", vm.toString(poolUsdc), ",",
                    vm.toString(poolTok), ",", vm.toString(heldTotal), ",", vm.toString(mcap6)
                )
            );
        }
        vm.stopPrank();
    }
}
