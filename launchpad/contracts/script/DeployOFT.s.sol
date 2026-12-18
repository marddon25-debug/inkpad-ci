// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Script.sol";
import {LaunchOFT} from "../src/LaunchOFT.sol";

/// @notice Deploy an omnichain LaunchOFT and (optionally) wire a peer. The LayerZero V2
/// endpoint is the SAME address on every V2 chain. Deploy on each chain, then set peers
/// both ways so they trust each other's messages.
///
///   CHAIN_KEY=ethereum-sepolia OFT_NAME="Ignite Omni" OFT_SYMBOL=IGNI OFT_SUPPLY=1000000000 \
///   RPC_URL=<rpc> PRIVATE_KEY=$PK \
///   forge script script/DeployOFT.s.sol --rpc-url $RPC_URL --private-key $PK --broadcast
///   # then, once the peer exists on the other chain, wire it:
///   OFT=<thisChainOFT> PEER_EID=40245 PEER_ADDR=<otherChainOFT> forge script ... (setPeer path)
contract DeployOFT is Script {
    // LayerZero V2 EndpointV2. The address is identical across all TESTNETS
    // (0x6EDCE654…f10f) and a DIFFERENT identical address across all MAINNETS
    // (0x1a44…728c). Overridable via LZ_ENDPOINT for chains that differ.
    address constant LZ_ENDPOINT_TESTNET = 0x6EDCE65403992e310A62460808c4b910D972f10f;
    address constant LZ_ENDPOINT_MAINNET = 0x1a44076050125825900e736c501f859c50fE728c;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address owner = vm.addr(pk);
        string memory chainKey = vm.envString("CHAIN_KEY");
        // MAINNET=true switches to the mainnet endpoint; LZ_ENDPOINT overrides both.
        address LZ_ENDPOINT = vm.envOr(
            "LZ_ENDPOINT", vm.envOr("MAINNET", false) ? LZ_ENDPOINT_MAINNET : LZ_ENDPOINT_TESTNET
        );

        // If OFT is set, we only WIRE a peer onto an existing deployment (no new deploy).
        address existing = vm.envOr("OFT", address(0));
        uint256 peerEid = vm.envOr("PEER_EID", uint256(0));
        address peerAddr = vm.envOr("PEER_ADDR", address(0));

        vm.startBroadcast(pk);
        LaunchOFT oft;
        if (existing != address(0)) {
            oft = LaunchOFT(existing);
        } else {
            oft = new LaunchOFT(
                vm.envOr("OFT_NAME", string("Ignite Omni")),
                vm.envOr("OFT_SYMBOL", string("IGNI")),
                vm.envOr("OFT_SUPPLY", uint256(1_000_000_000)) * 1e18,
                LZ_ENDPOINT,
                owner
            );
            vm.writeFile(string.concat("deployments/oft-", chainKey, ".txt"), vm.toString(address(oft)));
        }
        if (peerEid != 0 && peerAddr != address(0)) {
            oft.setPeer(uint32(peerEid), bytes32(uint256(uint160(peerAddr))));
        }
        vm.stopBroadcast();

        console2.log("LaunchOFT", address(oft));
    }
}
