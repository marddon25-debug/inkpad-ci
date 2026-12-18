// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {CommunityTreasuryFactory} from "../src/arc/community/CommunityTreasuryFactory.sol";

/// @title DeployCommunityTreasuryFactory - fail-closed deploy for the opt-in CommunityTreasury factory on Arc mainnet
/// (5042). Same gate shape as DeployArcBundleFunder: a simulation only PRINTS what it would deploy; a real broadcast
/// REFUSES unless the operator passes the explicit mainnet acknowledgement env AND a signer. Audit first.
///
/// env:
///   SIMULATE_SENDER   (rehearsal address; simulation only)
///   PRIVATE_KEY       (approved broadcast only) OR SIGNER_ADDRESS (unlocked signer)
///   COMMUNITY_TREASURY_MAINNET_ACK  must equal "DEPLOY COMMUNITY TREASURY MAINNET 5042" to broadcast
///   CT_LAUNCHERS      optional comma-separated launcher list (default: the live AS, ASX and Dyn launchers)
///   MIN_BALANCE_WEI   (default 1e18) underfunded guard
///
/// Run (simulate):  FOUNDRY_PROFILE=v4 SIMULATE_SENDER=0x.. forge script script/DeployCommunityTreasuryFactory.s.sol --rpc-url <arc>
contract DeployCommunityTreasuryFactory is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant LAUNCHER_AS = 0x39A8F2ca509596e60C10bE200c98a87E4484A52e;
    address internal constant LAUNCHER_ASX = 0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40;
    address internal constant LAUNCHER_DYN = 0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34;
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY COMMUNITY TREASURY MAINNET 5042");

    error WrongChain();
    error BadUsdc();
    error BadLauncher();
    error MissingSigner();
    error MissingPrivateKey();
    error ReleaseNotAcknowledged();
    error Underfunded();
    error BadPostcondition();

    function run() external {
        if (block.chainid != 5042) revert WrongChain();
        if (IERC20Metadata(ARC_USDC).decimals() != 6) revert BadUsdc();

        address[] memory def = new address[](3);
        def[0] = LAUNCHER_AS;
        def[1] = LAUNCHER_ASX;
        def[2] = LAUNCHER_DYN;
        address[] memory launchers = vm.envOr("CT_LAUNCHERS", ",", def);
        for (uint256 i; i < launchers.length; ++i) {
            if (launchers[i].code.length == 0) revert BadLauncher();
            // must answer the reads a treasury makes at bind
            (bool ok,) = launchers[i].staticcall(abi.encodeWithSignature("venue()"));
            if (!ok) revert BadLauncher();
        }

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        if (broadcasting) {
            if (keccak256(bytes(vm.envOr("COMMUNITY_TREASURY_MAINNET_ACK", string("")))) != RELEASE_ACK) {
                revert ReleaseNotAcknowledged();
            }
        }
        uint256 privateKey = broadcasting ? vm.envOr("PRIVATE_KEY", uint256(0)) : 0;
        address unlockedSigner = broadcasting && privateKey == 0 ? vm.envOr("SIGNER_ADDRESS", address(0)) : address(0);
        if (broadcasting && privateKey == 0 && unlockedSigner == address(0)) revert MissingPrivateKey();
        address deployer = privateKey != 0
            ? vm.addr(privateKey)
            : unlockedSigner != address(0) ? unlockedSigner : vm.envOr("SIMULATE_SENDER", address(0));
        if (deployer == address(0)) revert MissingSigner();
        if (deployer.balance < vm.envOr("MIN_BALANCE_WEI", uint256(1 ether))) revert Underfunded();

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);
        CommunityTreasuryFactory f = new CommunityTreasuryFactory(ARC_USDC, launchers);
        vm.stopBroadcast();

        if (f.usdc() != ARC_USDC || f.implementation().code.length == 0) revert BadPostcondition();
        for (uint256 i; i < launchers.length; ++i) {
            if (!f.isLauncher(launchers[i])) revert BadPostcondition();
        }
        console2.log("CommunityTreasuryFactory", address(f));
        console2.log("implementation          ", f.implementation());
        console2.log(string.concat("MANIFEST communityTreasuryFactory=", vm.toString(address(f))));
        if (!broadcasting) console2.log("SIMULATION ONLY: a broadcast needs COMMUNITY_TREASURY_MAINNET_ACK + a signer");
    }
}
