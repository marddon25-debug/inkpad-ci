// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {DeployV2} from "../script/DeployV2.s.sol";

contract DeployV2GuardHarness is DeployV2 {
    function checkChain(uint256 chainId, uint256 expectedChainId, bool broadcasting) external pure {
        _checkChain(chainId, expectedChainId, broadcasting);
    }

    function checkedFee(uint256 fee) external pure returns (uint16) {
        return _checkedFee(fee);
    }
}

/// @notice Local-only regression tests for the environment values consumed before V2
/// broadcasting. No private key, RPC, environment file, or external transaction is used.
contract DeployV2GuardsTest is Test {
    DeployV2GuardHarness internal deployer;

    function setUp() public {
        deployer = new DeployV2GuardHarness();
    }

    function test_broadcastRequiresAnExplicitExpectedChain() public {
        vm.expectRevert(bytes("EXPECT_CHAIN_ID required for broadcast"));
        deployer.checkChain(56, 0, true);
        vm.expectRevert(bytes("EXPECT_CHAIN_ID required for broadcast"));
        deployer.checkChain(31337, 0, true);
    }

    function test_broadcastRejectsTheWrongChain() public {
        vm.expectRevert(bytes("wrong chain"));
        deployer.checkChain(56, 8453, true);
    }

    function test_rehearsalStillRejectsTheWrongExplicitChain() public {
        vm.expectRevert(bytes("wrong chain"));
        deployer.checkChain(56, 8453, false);
    }

    function test_correctExpectedChainAllowsBothModes() public view {
        deployer.checkChain(56, 56, true);
        deployer.checkChain(56, 56, false);
    }

    function test_keylessRehearsalMayOmitExpectedChain() public view {
        deployer.checkChain(31337, 0, false);
        deployer.checkChain(56, 0, false);
    }

    function test_feeAcceptsZeroDefaultAndMaximum() public view {
        assertEq(deployer.checkedFee(0), 0);
        assertEq(deployer.checkedFee(10), 10);
        assertEq(deployer.checkedFee(200), 200);
    }

    function test_feeRejectsOverLimitAndTruncationValues() public {
        vm.expectRevert(bytes("platform fee exceeds 200 bps"));
        deployer.checkedFee(201);
        vm.expectRevert(bytes("platform fee exceeds 200 bps"));
        deployer.checkedFee(65_546); // Previously narrowed into 10 bps before validation.
        vm.expectRevert(bytes("platform fee exceeds 200 bps"));
        deployer.checkedFee(type(uint256).max);
    }
}
