// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {DeployArcMainnet} from "../script/DeployArcMainnet.s.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {WETH9} from "../src/WETH9.sol";
import {
    ArcDeployGuardHarness,
    ArcCanonicalMetadataFixture,
    ArcCanonicalFactoryFixture
} from "./ArcDeploymentGuards.t.sol";
import {DeployMainnetGuardHarness, DeploymentSafeMock} from "./DeployMainnetGuards.t.sol";

/// @notice The sole default-suite owner of deployment environment mutations.
/// Foundry 1.7.1 setEnv writes the host process; test methods run concurrently and
/// EVM snapshots do NOT restore environment values. Four formerly separate tests
/// therefore share ONE invocation here, while the rest of the suite stays parallel.
/// Do not split these scenarios into separately discovered test methods or add another
/// default-suite writer/reader of these keys. Add environment-sensitive scenarios here.
///
/// Every original script.run and assertion is retained. EVM snapshots separate chain,
/// account and deployment state only; each scenario supplies its own required env.
/// No environment/profile file is read, no key is used, and no JSON plan is written.
contract DeploymentEnvironmentIsolationTest is Test {
    function test_deploymentEnvironmentScenariosInOneInvocation() public {
        uint256 state = vm.snapshotState();
        emit log("scenario 1/4: acknowledgement cannot approve unaudited Arc broadcast");
        _arcAcknowledgementCannotApproveRelease();
        assertTrue(vm.revertToStateAndDelete(state));

        state = vm.snapshotState();
        emit log("scenario 2/4: Arc keyless run with invalid-key environment and current policies");
        _arcKeylessRunWithInvalidKeyEnvironment();
        assertTrue(vm.revertToStateAndDelete(state));

        state = vm.snapshotState();
        emit log("scenario 3/4: generic mainnet wrong chain precedes remaining configuration");
        _mainnetWrongChainRejectedBeforeOtherConfig();
        assertTrue(vm.revertToStateAndDelete(state));

        state = vm.snapshotState();
        emit log("scenario 4/4: generic keyless replacement has compatible contracts and policies");
        _mainnetKeylessReplacementWithInvalidKeyEnvironment();
        assertTrue(vm.revertToStateAndDelete(state));
    }

    function _arcAcknowledgementCannotApproveRelease() internal {
        ArcDeployGuardHarness harness = new ArcDeployGuardHarness();
        vm.setEnv("ARC_MAINNET_RELEASE_ACK", "DEPLOY ARC PRIVATE MAINNET 5042");
        vm.expectRevert(DeployArcMainnet.ExternalAuditAndReleaseRequired.selector);
        harness.requireRelease(true);
    }

    function _arcKeylessRunWithInvalidKeyEnvironment() internal {
        // Deployment-control unit test, not a native-USDC lifecycle proof.
        ArcDeployGuardHarness harness = new ArcDeployGuardHarness();
        vm.chainId(5042);
        vm.warp(vm.unixTime() / 1000);
        ArcCanonicalMetadataFixture quote = new ArcCanonicalMetadataFixture();
        ArcCanonicalFactoryFixture factory = new ArcCanonicalFactoryFixture();
        vm.etch(0x3600000000000000000000000000000000000000, address(quote).code);
        vm.etch(0xf0db7b58379503491d857dB50AC9ece64c653918, address(factory).code);
        address sender = address(0xA11CE);
        vm.deal(sender, 100 ether);
        // envOr(uint256) may default on malformed input in this Foundry version.
        // This canary alone is NOT proof of absent key reads; the production script's
        // explicit broadcasting-only branch is reviewed separately, unchanged here.
        vm.setEnv("PRIVATE_KEY", "not-a-private-key-and-must-not-be-read");
        vm.setEnv("SIMULATE_SENDER", vm.toString(sender));
        vm.setEnv("PLATFORM_OWNER", vm.toString(sender));
        vm.setEnv("FEE_RECIPIENT", vm.toString(address(0xFEE)));
        vm.setEnv("MIN_BALANCE_WEI", "0");
        vm.setEnv("TRADE_FEE_BPS", "10");
        vm.setEnv("TOKEN_FEE_BPS", "10");
        vm.setEnv("CREATOR_LP_FEE_BPS", "5000");
        vm.setEnv("CREATION_FEE_USDC", "0");
        harness.run(); // includes locker/router policy-version postconditions
    }

    function _mainnetWrongChainRejectedBeforeOtherConfig() internal {
        DeployMainnetGuardHarness script = new DeployMainnetGuardHarness();
        vm.chainId(56);
        vm.setEnv("EXPECT_CHAIN_ID", "8453");
        vm.setEnv("PRIVATE_KEY", "deliberately-not-a-private-key");
        vm.expectRevert("chain id mismatch");
        script.run();
    }

    function _mainnetKeylessReplacementWithInvalidKeyEnvironment() internal {
        DeployMainnetGuardHarness script = new DeployMainnetGuardHarness();
        vm.chainId(8453);
        vm.warp(vm.unixTime() / 1000);
        address factory = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        WETH9 weth = new WETH9();
        address[] memory owners = new address[](2);
        owners[0] = address(0x100);
        owners[1] = address(0x200);
        address owner = address(new DeploymentSafeMock(owners, 2));
        address sender = address(0xABCD);
        vm.deal(sender, 1 ether);
        vm.setEnv("EXPECT_CHAIN_ID", "8453");
        vm.setEnv("EXPECT_FEE_TIER", "3000");
        vm.setEnv("PRIVATE_KEY", "deliberately-not-a-private-key");
        vm.setEnv("SIMULATE_SENDER", vm.toString(sender));
        vm.setEnv("CHAIN_KEY", "unit-test-only");
        vm.setEnv("V3_FACTORY", vm.toString(factory));
        vm.setEnv("BASE_ASSET", vm.toString(address(weth)));
        vm.setEnv("BASE_SYMBOL", "WETH");
        vm.setEnv("FEE_RECIPIENT", vm.toString(owner));
        vm.setEnv("PLATFORM_MULTISIG", vm.toString(owner));
        vm.setEnv("PLATFORM_OWNER", vm.toString(owner));
        vm.setEnv("USDC", vm.toString(address(0)));
        vm.setEnv("USDT", vm.toString(address(0)));
        vm.setEnv("V2_FACTORY", vm.toString(address(0)));
        // A v3-venue plan (no v2 factory) is only legal as a v3.1-shape pad: PAD_V32 refuses it.
        vm.setEnv("PAD_V32", "false");
        vm.setEnv("MIN_BALANCE_WEI", "1");
        vm.setEnv("TRADE_FEE_BPS", "10");
        vm.setEnv("CREATION_FEE", "0");
        vm.setEnv("CREATOR_LP_FEE_BPS", "5000");
        // The custom-curve floor is required and bounded before anything is deployed: a zero
        // floor is refused by the script itself, with its own message, ahead of the broadcast.
        vm.setEnv("MIN_CURVE_VIRTUAL_BASE", "0");
        vm.expectRevert(bytes("MIN_CURVE_VIRTUAL_BASE below the Launchpad's 1 gwei floor"));
        script.run();
        vm.setEnv("MIN_CURVE_VIRTUAL_BASE", "400000000000000000"); // ~$1,000 of WETH
        script.run();
        (address pad, address router, address locker, address admin, uint24 tier, uint256 principal, uint256 policy) =
            script.results();
        assertGt(pad.code.length, 0);
        assertGt(router.code.length, 0);
        assertGt(locker.code.length, 0);
        assertEq(admin, sender);
        assertEq(tier, 3000);
        assertEq(principal, 2);
        assertEq(policy, 2);
        assertTrue(script.planProduced());
        assertEq(Launchpad(pad).MIN_CURVE_VIRTUAL_BASE(), 0.4 ether, "the pad took the env floor");
    }
}
