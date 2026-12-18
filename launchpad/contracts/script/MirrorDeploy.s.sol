// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {MirrorHub} from "../src/mirror/MirrorHub.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";

/// Deploys the Arc side of the stock mirrors and wires it to the Solana vault program (one-shot).
/// env: PRIVATE_KEY, CCIP_ROUTER, SOLANA_SELECTOR, OWNER, GUARDIAN, USDC, QUOTE_SIGNER,
///      FEE_RECIPIENT, FEE_BPS, PRICE_REPORTER, SOL_PROGRAM, SOL_SENDER, SOL_STATE, SOL_VAULT (bytes32 hex)
/// Every mirror listed later still needs `setMintLimit` (hub) + `configure` (oracle) +
/// `setTokenLimit` (desk) before it can mint or trade: all fail closed.
contract MirrorDeploy is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address owner = vm.envOr("OWNER", deployer);
        vm.startBroadcast(pk);
        // The deployer owns the hub until it is wired, then hands it over.
        MirrorHub hub = new MirrorHub(vm.envAddress("CCIP_ROUTER"), uint64(vm.envUint("SOLANA_SELECTOR")), deployer, vm.envOr("GUARDIAN", owner));
        hub.wireVault(vm.envBytes32("SOL_PROGRAM"), vm.envBytes32("SOL_SENDER"), vm.envBytes32("SOL_STATE"), vm.envBytes32("SOL_VAULT"));
        if (owner != deployer) hub.transferOwnership(owner);
        address[] memory hubs = new address[](1);
        hubs[0] = address(hub);
        MirrorOracle oracle = new MirrorOracle(owner, vm.envOr("GUARDIAN", owner), vm.envAddress("PRICE_REPORTER"));
        MirrorDesk desk = new MirrorDesk(
            vm.envAddress("USDC"), hubs, owner, vm.envAddress("QUOTE_SIGNER"),
            vm.envAddress("FEE_RECIPIENT"), uint16(vm.envUint("FEE_BPS")), address(oracle)
        );
        vm.stopBroadcast();
        console2.log("MirrorHub", address(hub));
        console2.log("MirrorDesk", address(desk));
        console2.log("MirrorOracle", address(oracle));
    }
}
