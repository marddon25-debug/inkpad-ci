// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "forge-std/Test.sol";
import {DeployV4} from "../script-v4/DeployV4.s.sol";

contract DeployV4GuardHarness is DeployV4 {
    function requiresAudit(uint256 id) external pure returns (bool) { return _isMainnet(id); }
    function checkRelease(uint256 chainId, uint256 expectChain, bool allowMainnet, bytes32 auditDigest) external pure {
        _checkReleaseInputs(chainId, expectChain, allowMainnet, auditDigest);
    }
    function checkedFee(uint256 fee) external pure returns (uint16) { return _checkedFee(fee); }
}

contract DeployV4GuardsTest is Test {
    DeployV4GuardHarness internal deployer;

    function setUp() public {
        deployer = new DeployV4GuardHarness();
    }

    function test_arcAndUnknownChainsRequireAudit() public view {
        assertTrue(deployer.requiresAudit(5042));
        assertTrue(deployer.requiresAudit(999999));
        assertTrue(deployer.requiresAudit(8453));
        assertFalse(deployer.requiresAudit(5042002));
        assertFalse(deployer.requiresAudit(84532));
        assertFalse(deployer.requiresAudit(31337));
    }

    function test_arcCannotBypassAuditThroughMissingMainnetClassification() public {
        vm.expectRevert(bytes("mainnet V4 blocked: set ALLOW_MAINNET_V4"));
        deployer.checkRelease(5042, 5042, false, bytes32(0));
        vm.expectRevert(bytes("mainnet V4 blocked: audit digest required"));
        deployer.checkRelease(5042, 5042, true, bytes32(0));
    }

    function test_arcCannotUseUnsupportedWrapperEvenWithReleaseInputs() public {
        vm.expectRevert(bytes("Arc requires a dedicated V4 hook release"));
        deployer.checkRelease(5042, 5042, true, bytes32(uint256(1)));
    }

    function test_wrongChainRejectedByReleaseCheck() public {
        vm.expectRevert(bytes("wrong chain"));
        deployer.checkRelease(5042, 84532, false, bytes32(0));
    }

    function test_feeCannotTruncateIntoAnAllowedRate() public {
        assertEq(deployer.checkedFee(200), 200);
        vm.expectRevert(bytes("platform fee exceeds 200 bps"));
        deployer.checkedFee(65546); // used to silently narrow to 10 bps
    }
}
