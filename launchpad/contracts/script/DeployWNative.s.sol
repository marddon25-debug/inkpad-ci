// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {WNative} from "../src/WNative.sol";

/// @notice The wrapped native for a chain with none (2026-11-07 testnet wave). env: PRIVATE_KEY (or --sender),
/// WRAP_NAME ("Wrapped zkLTC"), WRAP_SYMBOL ("WzkLTC", alphanumeric, <= 16 chars: DeployMainnet's BASE_SYMBOL rule).
contract DeployWNative is Script {
    function run() external returns (address w) {
        string memory n = vm.envString("WRAP_NAME");
        string memory s = vm.envString("WRAP_SYMBOL");
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        w = address(new WNative(n, s));
        vm.stopBroadcast();
        require(keccak256(bytes(WNative(payable(w)).symbol())) == keccak256(bytes(s)), "symbol");
        require(WNative(payable(w)).decimals() == 18, "decimals");
        console2.log("WNative", w);
    }
}
