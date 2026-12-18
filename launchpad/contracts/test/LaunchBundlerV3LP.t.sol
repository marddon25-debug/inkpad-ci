// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Proves the V3LP-mode opening bundle on a REAL Monad Uniswap-v3 launch: one creator tx
/// buys the opening supply across N wallets through the pad's router.
/// forge test --fork-url https://rpc.monad.xyz --match-contract LaunchBundlerV3LP -vv
contract LaunchBundlerV3LPTest is Test {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    uint256 constant DL = type(uint256).max;
    bool on;

    function setUp() public {
        on = block.chainid == 143;
    }

    function test_v3lp_multi_wallet_bundle() public {
        if (!on) return;
        Launchpad pad = Launchpad(PAD);
        LaunchBundler bundler = new LaunchBundler(PAD);
        address feeRecipient = pad.feeRecipient();

        // creator launches a V3LP token paired against the base (WMON)
        address creator = address(0xC0FFEE);
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "V3 Bundle", "V3B", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );

        address[] memory recips = new address[](3);
        uint256[] memory amts = new uint256[](3);
        recips[0] = address(0xA1); amts[0] = 0.5 ether;
        recips[1] = address(0xA2); amts[1] = 0.3 ether;
        recips[2] = address(0xA3); amts[2] = 0.2 ether;
        uint256 total = 1.0 ether;
        uint16 feeBps = 100; // 1%
        uint256 fee = (total * feeBps) / 10000;

        uint256 feeBalBefore = IERC20(pad.base()).balanceOf(feeRecipient);
        vm.deal(creator, total + fee + 0.01 ether);
        vm.prank(creator);
        bundler.bundleBuyV3LP{value: total + fee}(token, recips, amts, feeBps, DL);

        for (uint256 i; i < 3; i++) {
            uint256 b = IERC20(token).balanceOf(recips[i]);
            assertGt(b, 0, "recipient bought via the pool");
            console2.log("recipient", i, b);
        }
        assertGe(IERC20(pad.base()).balanceOf(feeRecipient) - feeBalBefore, fee, "platform earned >= bundle fee");
        assertEq(IERC20(token).balanceOf(address(bundler)), 0, "bundler holds no token");
        assertEq(IERC20(pad.base()).balanceOf(address(bundler)), 0, "bundler holds no base");
    }
}
