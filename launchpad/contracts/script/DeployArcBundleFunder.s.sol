// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcBundleFunder} from "../src/arc/ArcBundleFunder.sol";

/// @title DeployArcBundleFunder - fail-closed deploy for ArcBundleFunder on Arc mainnet (5042). Same gate shape as
/// DeployArcBundleBuyRouter: a simulation only PRINTS what it would deploy; a real broadcast REFUSES unless the
/// operator passes the explicit mainnet acknowledgement env AND a signer.
///
/// env:
///   SIMULATE_SENDER       (rehearsal address; simulation only)
///   PRIVATE_KEY           (approved broadcast only) OR SIGNER_ADDRESS (unlocked signer)
///   ARC_BUNDLE_FUNDER_MAINNET_ACK  must equal "DEPLOY ARC BUNDLE FUNDER MAINNET 5042" to broadcast ("the --mainnet flag")
///   MIN_BALANCE_WEI       (default 1e18) underfunded guard
///
/// Run (simulate):  FOUNDRY_PROFILE=v4 SIMULATE_SENDER=0x.. forge script script/DeployArcBundleFunder.s.sol --rpc-url <arc>
/// Run (broadcast): add --broadcast, PRIVATE_KEY=0x.. and ARC_BUNDLE_FUNDER_MAINNET_ACK="DEPLOY ARC BUNDLE FUNDER MAINNET 5042"
contract DeployArcBundleFunder is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY ARC BUNDLE FUNDER MAINNET 5042");

    error WrongChain();
    error BadUsdc();
    error MissingSigner();
    error MissingPrivateKey();
    error ReleaseNotAcknowledged();
    error Underfunded();
    error BadPostcondition();

    function run() external {
        if (block.chainid != 5042) revert WrongChain();
        if (ARC_USDC.code.length == 0) revert BadUsdc();
        if (IERC20Metadata(ARC_USDC).decimals() != 6) revert BadUsdc();
        if (keccak256(bytes(IERC20Metadata(ARC_USDC).symbol())) != keccak256("USDC")) revert BadUsdc();

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);

        // THE MAINNET GATE: a real broadcast needs the explicit acknowledgement env ("the --mainnet flag").
        if (broadcasting) {
            if (keccak256(bytes(vm.envOr("ARC_BUNDLE_FUNDER_MAINNET_ACK", string("")))) != RELEASE_ACK) {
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

        console2.log("Arc chain id   ", block.chainid);
        console2.log("deployer       ", deployer);
        console2.log("USDC           ", ARC_USDC);
        console2.log("fee wallet     ", FEE_WALLET);

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);
        ArcBundleFunder funder = new ArcBundleFunder(ARC_USDC, FEE_WALLET);
        vm.stopBroadcast();

        if (
            address(funder.usdc()) != ARC_USDC || funder.feeWallet() != FEE_WALLET || funder.MAX_RECIPIENTS() != 100
                || funder.BUNDLE_FEE_BPS_PER_10() != 200
        ) revert BadPostcondition();

        console2.log("");
        console2.log("ArcBundleFunder", address(funder));
        console2.log(string.concat("MANIFEST bundleFunder=", vm.toString(address(funder))));
        if (!broadcasting) {
            console2.log("SIMULATION ONLY: a broadcast needs ARC_BUNDLE_FUNDER_MAINNET_ACK + a signer");
        }
    }
}
