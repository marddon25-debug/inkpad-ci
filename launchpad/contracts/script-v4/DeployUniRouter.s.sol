// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {UniRouter, IPermit2Lite} from "../src/v4/router/UniRouter.sol";

/// UniRouter deploy, fail-closed. Listed testnets / local forks deploy freely. ANY other chain refuses unless
/// UNI_ROUTER_MAINNET_ACK == "DEPLOY UNIROUTER MAINNET <chainId>" - the owner's explicit OK, typed per chain.
///   POOL_MANAGER=0x.. PERMIT2=0x000000000022D473030F116dDEE9F6B43aC78BA3 FEE_BPS=30 \
///   FOUNDRY_PROFILE=v4 forge script script-v4/DeployUniRouter.s.sol --rpc-url $RPC [--broadcast]
contract DeployUniRouter is Script {
    address constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;

    function run() external returns (UniRouter r) {
        // Arc testnet, anvil, Base Sepolia, BSC testnet, Monad testnet, Robinhood testnet, Sepolia
        uint256[7] memory testnets = [uint256(5042002), 31337, 84532, 97, 10143, 46630, 11155111];
        bool test_;
        for (uint256 i; i < testnets.length; ++i) if (block.chainid == testnets[i]) test_ = true;
        if (!test_) {
            string memory want = string.concat("DEPLOY UNIROUTER MAINNET ", vm.toString(block.chainid));
            require(keccak256(bytes(vm.envOr("UNI_ROUTER_MAINNET_ACK", string("")))) == keccak256(bytes(want)), "mainnet deploy needs the owner's ack");
        }
        address pm = vm.envAddress("POOL_MANAGER");
        address p2 = vm.envOr("PERMIT2", 0x000000000022D473030F116dDEE9F6B43aC78BA3);
        uint16 bps = uint16(vm.envOr("FEE_BPS", uint256(30)));
        require(pm.code.length > 0 && p2.code.length > 0, "PoolManager / Permit2 not on this chain");
        vm.startBroadcast();
        r = new UniRouter(IPoolManager(pm), IPermit2Lite(p2), FEE_WALLET, bps, msg.sender, new address[](0));
        vm.stopBroadcast();
        console2.log("UniRouter", address(r));
    }
}
