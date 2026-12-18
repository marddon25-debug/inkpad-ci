// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {DeployArcMainnet} from "../script/DeployArcMainnet.s.sol";

contract ArcDeployGuardHarness is DeployArcMainnet {
    function requireRelease(bool broadcasting) external pure {
        _checkReleaseApproval(broadcasting);
    }

    function requireOwner(address owner) external view {
        _checkProductionOwner(owner);
    }
}

/// Test fixture exposes a policy shape only; it does not claim to be a real Safe.
contract ArcOwnerPolicyFixture {
    address[] internal owners;
    uint256 internal threshold;

    constructor(address[] memory owners_, uint256 threshold_) {
        owners = owners_;
        threshold = threshold_;
    }

    function getOwners() external view returns (address[] memory) {
        return owners;
    }

    function getThreshold() external view returns (uint256) {
        return threshold;
    }
}

contract ArcCanonicalMetadataFixture {
    function symbol() external pure returns (string memory) {
        return "USDC";
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }
}

contract ArcCanonicalFactoryFixture {
    function feeAmountTickSpacing(uint24 fee) external pure returns (int24) {
        return fee == 10_000 ? int24(200) : int24(0);
    }
}

contract ArcDeploymentGuardsTest is Test {
    ArcDeployGuardHarness internal harness;

    function setUp() public {
        harness = new ArcDeployGuardHarness();
    }

    function _owners() internal pure returns (address[] memory owners) {
        owners = new address[](2);
        owners[0] = address(0xA11CE);
        owners[1] = address(0xB0B);
    }

    function test_keylessRehearsalDoesNotRequireReleaseApproval() public view {
        harness.requireRelease(false);
    }

    // Environment-sensitive scenarios live in DeploymentEnvironmentIsolation.t.sol.
    // vm.setEnv changes the whole Forge process, not this test's isolated EVM state.

    function test_productionOwnerNeedsMoreThanAnEoaOrArbitraryCode() public {
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(0xA11CE));
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(this));
    }

    function test_productionOwnerThresholdAndDistinctSigners() public {
        harness.requireOwner(address(new ArcOwnerPolicyFixture(_owners(), 2)));
        ArcOwnerPolicyFixture oneApproval = new ArcOwnerPolicyFixture(_owners(), 1);
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(oneApproval));
        ArcOwnerPolicyFixture excessiveThreshold = new ArcOwnerPolicyFixture(_owners(), 3);
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(excessiveThreshold));
        address[] memory duplicate = _owners();
        duplicate[1] = duplicate[0];
        ArcOwnerPolicyFixture duplicateOwner = new ArcOwnerPolicyFixture(duplicate, 2);
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(duplicateOwner));
    }

    function test_productionOwnerRejectsZeroAndKnownThrowawaySigner() public {
        address[] memory owners = _owners();
        owners[1] = address(0);
        ArcOwnerPolicyFixture zeroOwner = new ArcOwnerPolicyFixture(owners, 2);
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(zeroOwner));
        owners[1] = 0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72;
        ArcOwnerPolicyFixture throwaway = new ArcOwnerPolicyFixture(owners, 2);
        vm.expectRevert(DeployArcMainnet.ProductionOwnerRequired.selector);
        harness.requireOwner(address(throwaway));
    }
}
