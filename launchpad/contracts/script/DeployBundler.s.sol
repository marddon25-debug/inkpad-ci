// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";

/// @notice Deploys the LaunchBundler for a chain's pad. PAD from env.
contract DeployBundler is Script {
    function run() external {
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        // Or a wallet forge was given on its command line (--browser, --ledger, --unlocked) signs.
        address signer = vm.envOr("SIGNER_ADDRESS", address(0));
        require(pk != 0 || signer != address(0), "set PRIVATE_KEY, or SIGNER_ADDRESS with --browser/--ledger/--unlocked");
        address pad = vm.envAddress("PAD");
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast(signer);
        LaunchBundler b = new LaunchBundler(pad);
        vm.stopBroadcast();
        console2.log("LaunchBundler", address(b));
        console2.log("  pad", address(b.pad()));
        console2.log("  base", address(b.base()));
        console2.log("  feeRecipient", b.feeRecipient());
    }
}
