// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWETH {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice Proves the tax works on Base's REAL Uniswap v3 (not our own factory).
/// Runs only when forking Base - normal `forge test` skips it (chainid guard).
///
///   forge test --match-contract BaseForkTax --fork-url https://mainnet.base.org -vv
contract BaseForkTaxTest is Test {
    uint256 constant DL = type(uint256).max;
    address constant BASE_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD; // Base's real Uniswap v3 factory
    address constant BASE_WETH = 0x4200000000000000000000000000000000000006;

    Launchpad pad;
    LaunchRouter router;
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    bool onBase;

    function setUp() public {
        onBase = block.chainid == 8453;
        if (!onBase) return;
        pad = new Launchpad(BASE_FACTORY, BASE_WETH, address(0xFEE), 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(BASE_FACTORY, BASE_WETH, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    function _wethTo(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWETH(BASE_WETH).deposit{value: amt}();
    }

    function test_6pct_tax_on_REAL_base_v3() public {
        if (!onBase) return;
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Utility6", "U6", "u", Launchpad.Mode.V3LP, Launchpad.Category.UTILITY, 600, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        _wethTo(alice, 2 ether);
        vm.startPrank(alice);
        IWETH(BASE_WETH).approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();

        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 tax = IERC20(token).balanceOf(creator);
        console2.log("REAL Base v3 - pool sent:", got);
        console2.log("REAL Base v3 - buyer got:", aliceBal);
        console2.log("REAL Base v3 - creator 6% tax:", tax);
        assertGt(aliceBal, 0, "6% tax buy SURVIVED on real Base Uniswap v3");
        assertEq(tax, (got * 600) / 10000, "creator got exactly 6% on real v3");
    }

    function test_20pct_launch_tax_on_REAL_base_v3() public {
        if (!onBase) return;
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("Snipe", "SNP", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 2000, 600, address(0), 0, 0, 0, address(0))
        );
        _wethTo(bob, 2 ether);
        vm.startPrank(bob);
        IWETH(BASE_WETH).approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, bob, DL);
        vm.stopPrank();

        uint256 tax = IERC20(token).balanceOf(creator);
        console2.log("REAL Base v3 - 20% launch tax buy, pool sent:", got);
        console2.log("REAL Base v3 - creator ~20% tax:", tax);
        assertGt(IERC20(token).balanceOf(bob), 0, "20% launch-tax buy SURVIVED on real Base v3");
        assertApproxEqRel(tax, (got * 2000) / 10000, 0.02e18, "~20% launch tax on real v3");

        // sell also survives on real v3
        vm.startPrank(bob);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 baseBack = router.sell(token, IERC20(token).balanceOf(bob), 0, bob, DL);
        vm.stopPrank();
        assertGt(baseBack, 0, "sell SURVIVED on real Base v3 with tax");
    }
}
