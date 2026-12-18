// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcV3Launcher} from "../src/arc/ArcV3Launcher.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {LaunchTokenDeployer} from "../src/lib/LaunchTokenDeployer.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";

interface IArcProductionOwner {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

/// @title DeployArcMainnet
/// @notice Fail-closed deployment rehearsal for Arc mainnet (chain 5042).
///
/// A keyless simulation is allowed with SIMULATE_SENDER. A broadcast additionally requires
/// an independently reviewed release, production owner policy and the exact acknowledgement.
/// A fresh public endpoint has been observed, but intermittent upstream failures remain.
/// The unreviewed V3 prototype is NOT approved for broadcast; an env ACK cannot approve it.
contract DeployArcMainnet is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant UNISWAP_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    uint24 internal constant FEE_TIER = 10_000;
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY ARC PRIVATE MAINNET 5042");
    // No independent Arc audit/release evidence exists for this prototype. Keep this
    // source gate closed until that reviewed release is implemented and reproducible.
    // This is deliberately not an environment variable or an operator attestation.
    bool internal constant ARC_RELEASE_APPROVED = false;

    error WrongChain();
    error StaleRpc();
    error CanonicalContractMissing();
    error BadUsdc();
    error TierUnavailable();
    error MissingSigner();
    error MissingPrivateKey();
    error ReleaseNotAcknowledged();
    error Underfunded();
    error FeeConfigOutOfRange();
    error BadPostcondition();
    error ExternalAuditAndReleaseRequired();
    error ProductionOwnerRequired();

    function run() external {
        if (block.chainid != 5042) revert WrongChain();
        _checkFreshHead();
        _checkCanonicalVenue();

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        _checkReleaseApproval(broadcasting);
        // A rehearsal must never read a stored private key, even if the caller's shell
        // happens to contain one. Only an approved broadcast can reach the signer read.
        uint256 privateKey = broadcasting ? vm.envOr("PRIVATE_KEY", uint256(0)) : 0;
        if (broadcasting && privateKey == 0) revert MissingPrivateKey();
        if (broadcasting) {
            string memory ack = vm.envOr("ARC_MAINNET_RELEASE_ACK", string(""));
            if (keccak256(bytes(ack)) != RELEASE_ACK) revert ReleaseNotAcknowledged();
        }

        address deployer = privateKey == 0 ? vm.envOr("SIMULATE_SENDER", address(0)) : vm.addr(privateKey);
        if (deployer == address(0)) revert MissingSigner();
        uint256 minimumBalance = vm.envOr("MIN_BALANCE_WEI", uint256(5 ether));
        if (deployer.balance < minimumBalance) revert Underfunded();

        address feeRecipient = vm.envOr("FEE_RECIPIENT", address(0));
        address platformOwner = vm.envOr("PLATFORM_OWNER", address(0));
        if (feeRecipient == address(0) || platformOwner == address(0)) revert CanonicalContractMissing();
        if (broadcasting) _checkProductionOwner(platformOwner);
        uint256 tradeFeeRaw = vm.envOr("TRADE_FEE_BPS", uint256(10));
        uint256 tokenFeeRaw = vm.envOr("TOKEN_FEE_BPS", uint256(10));
        uint256 creatorLpFeeRaw = vm.envOr("CREATOR_LP_FEE_BPS", uint256(5_000));
        // Check BEFORE narrowing. A value such as 65_546 must not truncate into 10 bps and
        // silently deploy a different fee policy from the operator's environment.
        if (tradeFeeRaw > 100 || tokenFeeRaw > 200 || creatorLpFeeRaw > 10_000) {
            revert FeeConfigOutOfRange();
        }
        // Each narrowing cast is safe because the contract-specific ceiling above is below
        // uint16.max (and is stricter than a generic uint16 range check).
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 tradeFeeBps = uint16(tradeFeeRaw);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 tokenFeeBps = uint16(tokenFeeRaw);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 creatorLpFeeBps = uint16(creatorLpFeeRaw);
        uint256 creationFeeUsdc = vm.envOr("CREATION_FEE_USDC", uint256(0));

        console2.log("Arc chain id             ", block.chainid);
        console2.log("fresh head timestamp     ", block.timestamp);
        console2.log("deployer                 ", deployer);
        console2.log("canonical Arc USDC       ", ARC_USDC);
        console2.log("canonical Uniswap v3     ", UNISWAP_V3_FACTORY);
        console2.log("launch fee tier          ", uint256(FEE_TIER));
        console2.log("fee recipient            ", feeRecipient);
        console2.log("final platform owner     ", platformOwner);
        console2.log("creation fee (6dp USDC)  ", creationFeeUsdc);

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);

        ArcV3Launcher launcher = new ArcV3Launcher(
            UNISWAP_V3_FACTORY, ARC_USDC, feeRecipient, tradeFeeBps, tokenFeeBps, creationFeeUsdc, creatorLpFeeBps
        );
        LaunchRouter router = new LaunchRouter(UNISWAP_V3_FACTORY, ARC_USDC, FEE_TIER, address(launcher));
        launcher.wireRouter(address(router));

        TimelockLocker lock = launcher.locker();
        if (platformOwner != deployer) {
            launcher.transferOwnership(platformOwner);
            lock.transferOwnership(platformOwner);
        }
        vm.stopBroadcast();

        if (
            address(launcher.factory()) != UNISWAP_V3_FACTORY || address(launcher.usdc()) != ARC_USDC
                || launcher.router() != address(router) || launcher.FEE_TIER() != FEE_TIER
                || launcher.feeRecipient() != feeRecipient || launcher.tradeFeeBps() != tradeFeeBps
                || launcher.tokenFeeBps() != tokenFeeBps || launcher.creationFeeUsdc() != creationFeeUsdc
                || address(router.launchpad()) != address(launcher) || address(router.base()) != ARC_USDC
                || address(router.factory()) != UNISWAP_V3_FACTORY || router.feeTier() != FEE_TIER
                || router.platformRecipient() != feeRecipient || router.platformFeeBps() != tradeFeeBps
                || address(lock.launchpad()) != address(launcher) || lock.MIN_LOCK() != 90 days
                || lock.PRINCIPAL_ROUTING_VERSION() != 2 || router.SELL_TAX_POLICY_VERSION() != 2
                || launcher.allocVault().launcher() != address(launcher)
                || launcher.allocSigner() != launcher.INITIAL_ALLOC_SIGNER()
                || launcher.allocCapBps() != launcher.DEFAULT_ALLOC_CAP_BPS()
        ) revert BadPostcondition();
        if (platformOwner == deployer) {
            if (launcher.owner() != deployer || lock.owner() != deployer) revert BadPostcondition();
        } else if (launcher.pendingOwner() != platformOwner || lock.pendingOwner() != platformOwner) {
            revert BadPostcondition();
        }

        console2.log("");
        console2.log("ArcV3Launcher            ", address(launcher));
        console2.log("LaunchRouter             ", address(router));
        console2.log("TimelockLocker           ", address(lock));
        console2.log("ArcAllocationVault       ", address(launcher.allocVault()));
        console2.log("allocSigner              ", launcher.allocSigner());
        console2.log("LaunchTokenDeployer lib  ", address(LaunchTokenDeployer));
        console2.log("Principal routing policy ", lock.PRINCIPAL_ROUTING_VERSION());
        console2.log("Sell tax policy          ", router.SELL_TAX_POLICY_VERSION());
        if (platformOwner != deployer) {
            console2.log("ACTION: PLATFORM_OWNER must call acceptOwnership() on BOTH:");
            console2.log(" launcher                 ", address(launcher));
            console2.log(" locker                   ", address(lock));
        }
        console2.log("RELEASE BLOCKED: external Arc audit and approved release still required");
        console2.log("Rehearsal is not broadcast approval, ARGUS parity, or an Arc V4 implementation");
    }

    function _checkReleaseApproval(bool broadcasting) internal pure {
        if (broadcasting && !ARC_RELEASE_APPROVED) revert ExternalAuditAndReleaseRequired();
    }

    /// Configuration check, not proof that an arbitrary contract is a genuine Safe.
    /// Source verification and the reviewed release remain separate prerequisites.
    function _checkProductionOwner(address candidate) internal view {
        if (candidate.code.length == 0) revert ProductionOwnerRequired();
        address[] memory owners;
        uint256 threshold;
        try IArcProductionOwner(candidate).getOwners() returns (address[] memory values) {
            owners = values;
        } catch {
            revert ProductionOwnerRequired();
        }
        try IArcProductionOwner(candidate).getThreshold() returns (uint256 value) {
            threshold = value;
        } catch {
            revert ProductionOwnerRequired();
        }
        if (owners.length < 2 || owners.length > 50 || threshold < 2 || threshold > owners.length) {
            revert ProductionOwnerRequired();
        }
        for (uint256 i; i < owners.length; ++i) {
            address signer = owners[i];
            if (
                signer == address(0) || signer == 0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72
                    || signer == 0xEf3F235a4651f5834E41C9293e47Eb8997eB2aE4
                    || signer == 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
                    || signer == 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
            ) revert ProductionOwnerRequired();
            for (uint256 j; j < i; ++j) {
                if (owners[j] == signer) revert ProductionOwnerRequired();
            }
        }
    }

    function _checkFreshHead() internal view {
        uint256 nowSeconds = vm.unixTime() / 1_000;
        // Allow small local clock skew, but never an old archival/stale head.
        if (block.timestamp > nowSeconds + 30 || nowSeconds > block.timestamp + 120) revert StaleRpc();
    }

    function _checkCanonicalVenue() internal view {
        if (ARC_USDC.code.length == 0 || UNISWAP_V3_FACTORY.code.length == 0) revert CanonicalContractMissing();
        if (IERC20Metadata(ARC_USDC).decimals() != 6) revert BadUsdc();
        if (keccak256(bytes(IERC20Metadata(ARC_USDC).symbol())) != keccak256("USDC")) revert BadUsdc();
        if (IUniswapV3Factory(UNISWAP_V3_FACTORY).feeAmountTickSpacing(FEE_TIER) <= 0) revert TierUnavailable();
    }
}
