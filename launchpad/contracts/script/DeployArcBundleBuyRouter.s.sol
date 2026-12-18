// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcBundleBuyRouter} from "../src/arc/ArcBundleBuyRouter.sol";

interface IVenueBR {
    function feeRouter() external view returns (address);
    function quote() external view returns (address);
}

/// @title DeployArcBundleBuyRouter - fail-closed deploy for ArcBundleBuyRouter on Arc mainnet (5042). Same gate shape
/// as DeployArcV4AS: a simulation only PRINTS what it would deploy; a real broadcast REFUSES unless the operator
/// passes the explicit mainnet acknowledgement env AND a signer. Nothing deploys without that.
///
/// env:
///   SIMULATE_SENDER        (rehearsal address; simulation only)
///   PRIVATE_KEY            (approved broadcast only) OR SIGNER_ADDRESS (unlocked signer)
///   ARC_BUNDLE_ROUTER_MAINNET_ACK  must equal "DEPLOY ARC BUNDLE ROUTER MAINNET 5042" to broadcast ("the --mainnet flag")
///   MIN_BALANCE_WEI        (default 1e18) underfunded guard
///
/// Run (simulate):  FOUNDRY_PROFILE=v4 SIMULATE_SENDER=0x.. forge script script/DeployArcBundleBuyRouter.s.sol --rpc-url <arc>
/// Run (broadcast): add --broadcast, PRIVATE_KEY=0x.. and ARC_BUNDLE_ROUTER_MAINNET_ACK="DEPLOY ARC BUNDLE ROUTER MAINNET 5042"
contract DeployArcBundleBuyRouter is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    /// The current live Arc pad venue + its PadFeeRouter (read-only sanity: the router is venue-agnostic, but a
    /// mainnet deploy should see the live venue wired to the expected fee router before it ships).
    address internal constant LIVE_VENUE = 0x5acC37E70b1eBbc567260470d3762960703323a5;
    address internal constant LIVE_FEE_ROUTER = 0x1846B10291c0FC833f804b720336bd712b5D9bea;
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY ARC BUNDLE ROUTER MAINNET 5042");

    error WrongChain();
    error BadUsdc();
    error MissingSigner();
    error MissingPrivateKey();
    error ReleaseNotAcknowledged();
    error Underfunded();
    error LiveVenueNotWired();
    error BadPostcondition();

    function run() external {
        if (block.chainid != 5042) revert WrongChain();
        if (ARC_USDC.code.length == 0) revert BadUsdc();
        if (IERC20Metadata(ARC_USDC).decimals() != 6) revert BadUsdc();
        if (keccak256(bytes(IERC20Metadata(ARC_USDC).symbol())) != keccak256("USDC")) revert BadUsdc();

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);

        // THE MAINNET GATE: a real broadcast needs the explicit acknowledgement env ("the --mainnet flag").
        if (broadcasting) {
            if (keccak256(bytes(vm.envOr("ARC_BUNDLE_ROUTER_MAINNET_ACK", string("")))) != RELEASE_ACK) {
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

        // Read-only sanity: the live venue is wired to the expected fee router and quote. Not a hard dependency of the
        // router (venue is a per-call argument), but a mainnet deploy should observe it before shipping.
        if (IVenueBR(LIVE_VENUE).feeRouter() != LIVE_FEE_ROUTER || IVenueBR(LIVE_VENUE).quote() != ARC_USDC) {
            revert LiveVenueNotWired();
        }

        console2.log("Arc chain id        ", block.chainid);
        console2.log("deployer            ", deployer);
        console2.log("USDC (quote)        ", ARC_USDC);
        console2.log("fee wallet          ", FEE_WALLET);
        console2.log("live venue          ", LIVE_VENUE);
        console2.log("live fee router     ", LIVE_FEE_ROUTER);

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);
        ArcBundleBuyRouter router = new ArcBundleBuyRouter(ARC_USDC, FEE_WALLET);
        vm.stopBroadcast();

        if (
            address(router.usdc()) != ARC_USDC || router.feeWallet() != FEE_WALLET
                || router.MAX_RECIPIENTS() != 50 || router.BUNDLE_FEE_BPS_PER_10() != 200
        ) revert BadPostcondition();

        console2.log("");
        console2.log("ArcBundleBuyRouter  ", address(router));
        console2.log(string.concat("MANIFEST bundleBuyRouter=", vm.toString(address(router))));
        if (!broadcasting) {
            console2.log("SIMULATION ONLY: a broadcast needs ARC_BUNDLE_ROUTER_MAINNET_ACK + a signer");
        }
    }
}
