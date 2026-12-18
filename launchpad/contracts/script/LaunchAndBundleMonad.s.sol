// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Live end-to-end: launch a CURVE token, then bundle its opening buy across 3 wallets
/// through the DEPLOYED LaunchBundler on Monad. Proves the deployed contract + real pad work.
contract LaunchAndBundleMonad is Script {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant BUNDLER = 0xb8885D217fF9785b2B03c940Cc795a9A24bBEd4B;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(PAD);
        LaunchBundler b = LaunchBundler(payable(BUNDLER));

        vm.startBroadcast(pk);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "Bundle Live", "BLIVE", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );

        address[] memory recips = new address[](3);
        uint256[] memory amts = new uint256[](3);
        recips[0] = 0x00000000000000000000000000000000000000B1; amts[0] = 0.20 ether;
        recips[1] = 0x00000000000000000000000000000000000000b2; amts[1] = 0.15 ether;
        recips[2] = 0x00000000000000000000000000000000000000b3; amts[2] = 0.10 ether;
        uint256 total = 0.45 ether;
        uint256 fee = (total * 100) / 10000; // 1%
        b.bundleBuyCurve{value: total + fee}(token, recips, amts, 100, type(uint256).max);
        vm.stopBroadcast();

        console2.log("TOKEN", token);
        for (uint256 i; i < 3; i++) console2.log("recipient bal", i, IERC20(token).balanceOf(recips[i]));
    }
}
