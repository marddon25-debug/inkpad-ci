// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {DeployMainnet} from "../script/DeployMainnet.s.sol";

contract DeploymentSafeMock {
    address[] private owners;
    uint256 private threshold;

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

contract DeployMainnetGuardHarness is DeployMainnet {
    bool public planProduced;

    function checkChain(uint256 actual, uint256 expected) external pure {
        _checkChain(actual, expected, false);
    }

    function checkChainAcked(uint256 actual, uint256 expected) external pure {
        _checkChain(actual, expected, true);
    }

    function checkBaseDecimals(uint8 dec) external pure returns (uint8) {
        return _checkBaseDecimals(dec, false);
    }

    function checkBaseDecimalsAcked(uint8 dec) external pure returns (uint8) {
        return _checkBaseDecimals(dec, true);
    }

    function checkedDecimals(uint256 value) external pure returns (uint8) {
        return _checkedDecimals(value);
    }

    function checkFeeTier(uint256 actual, uint256 expected) external pure {
        _checkFeeTier(actual, expected);
    }

    function checkFreshHead(uint256 timestamp, uint256 nowSeconds) external pure {
        _checkFreshHead(timestamp, nowSeconds);
    }

    function checkMultisig(address target) external view {
        _checkMultisig(target, false);
    }

    function checkMultisigAllowingEoa(address target) external view {
        _checkMultisig(target, true);
    }

    function checkLabel(string memory value) external pure {
        _checkLabel(value);
    }

    function planPath(string memory key) external pure returns (string memory) {
        return _planPath(key);
    }

    function results() external view returns (address, address, address, address, uint24, uint256, uint256) {
        return (
            address(pad),
            address(router),
            address(pad.locker()),
            pad.admin(),
            pad.FEE_TIER(),
            pad.locker().PRINCIPAL_ROUTING_VERSION(),
            router.SELL_TAX_POLICY_VERSION()
        );
    }

    // Tests must not create or overwrite any deployment/plan files.
    function _writeJson(string memory, string memory) internal override {
        planProduced = true;
    }
}

contract DeployMainnetGuardsTest is Test {
    DeployMainnetGuardHarness internal script;

    function setUp() public {
        script = new DeployMainnetGuardHarness();
    }

    function _safe(address first, address second, uint256 threshold) internal returns (address) {
        address[] memory owners = new address[](2);
        owners[0] = first;
        owners[1] = second;
        return address(new DeploymentSafeMock(owners, threshold));
    }

    function test_chainMustBeExplicitAndMatch() public {
        vm.expectRevert("EXPECT_CHAIN_ID is required");
        script.checkChain(56, 0);
        vm.expectRevert("chain id mismatch");
        script.checkChain(56, 8453);
        script.checkChain(56, 56);
    }

    /// Arc mainnet is DEPLOYABLE now that `Launchpad.BASE_IS_18` admits a 6-dp base, but only
    /// V3LP-only and only when the operator says so. Arc TESTNET stays refused outright: it has
    /// USDC but no Uniswap v3 factory, so there is no venue to launch into at any decimals.
    /// An 18-dp base always passes. A 6-dp base (Arc USDC) is allowed ONLY with the
    /// acknowledgement, because that pad has no curve and no presale and the operator has to
    /// know it. This is the gate that would otherwise abort the Arc deploy after the key had
    /// already been pasted into the prompt.
    function test_nonEighteenDecimalBaseNeedsTheV3LPOnlyAcknowledgement() public {
        assertEq(script.checkBaseDecimals(18), 18, "an 18-dp base never needs the ack");
        vm.expectRevert(
            "base is not 18dp: that pad is V3LP-only (no curve, no presale). Set ARC_V3LP_ONLY_ACK=1 to confirm."
        );
        script.checkBaseDecimals(6);
        assertEq(script.checkBaseDecimalsAcked(6), 6, "6-dp USDC is accepted once acknowledged");
        assertEq(script.checkBaseDecimalsAcked(18), 18, "the ack never weakens the 18-dp case");
    }

    /// The multisig requirement can be waived, but ONLY explicitly. Waiving it must not also
    /// waive the immutable fee recipient's own gate - those are different decisions with very
    /// different blast radii, and conflating them is how a hot key ends up owning revenue
    /// permanently.
    function test_platformOwnerMultisigCanBeWaivedOnlyExplicitly() public {
        vm.expectRevert("PLATFORM_MULTISIG must be a deployed Safe (or set ALLOW_EOA_PLATFORM_OWNER=true)");
        script.checkMultisig(address(0xBEEF));

        script.checkMultisigAllowingEoa(address(0xBEEF)); // allowed, loudly
        // The waiver does NOT extend to the zero address: "no multisig" is a decision,
        // "no owner at all" is a bricked deployment.
        vm.expectRevert("PLATFORM_MULTISIG is required");
        script.checkMultisigAllowingEoa(address(0));
    }

    function test_arcMainnetNeedsTheV3LPOnlyAcknowledgement() public {
        vm.expectRevert(
            "Arc is V3LP-only (6-dp USDC base: no curve, no presale). Set ARC_V3LP_ONLY_ACK=1 to confirm."
        );
        script.checkChain(5042, 5042);

        // With the acknowledgement it passes - the pad itself still refuses Mode.CURVE.
        script.checkChainAcked(5042, 5042);

        // Arc testnet is refused with OR without the acknowledgement.
        vm.expectRevert("Arc testnet has no Uniswap v3 factory - nothing to deploy into");
        script.checkChain(5042002, 5042002);
        vm.expectRevert("Arc testnet has no Uniswap v3 factory - nothing to deploy into");
        script.checkChainAcked(5042002, 5042002);
    }

    function test_declaredPrecisionIsCheckedBeforeNarrowing() public {
        assertEq(script.checkedDecimals(6), 6);
        assertEq(script.checkedDecimals(18), 18);
        assertEq(script.checkedDecimals(27), 27);
        uint256[4] memory bad = [uint256(0), 28, 262, type(uint256).max];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert("quote decimals must be explicit and between 1 and 27");
            script.checkedDecimals(bad[i]);
        }
    }

    function test_expectedVenueTierMustMatchFactorySelection() public {
        script.checkFeeTier(2500, 2500);
        script.checkFeeTier(3000, 3000);
        vm.expectRevert("selected V3 fee tier does not match EXPECT_FEE_TIER");
        script.checkFeeTier(2500, 3000);
        vm.expectRevert("EXPECT_FEE_TIER must be 2500 or 3000");
        script.checkFeeTier(3000, 0);
        vm.expectRevert("EXPECT_FEE_TIER must be 2500 or 3000");
        script.checkFeeTier(3000, 10000);
    }

    function test_staleAndFutureRpcHeadsAreRejected() public {
        script.checkFreshHead(1000, 1000);
        script.checkFreshHead(820, 1000);
        script.checkFreshHead(1030, 1000);
        vm.expectRevert("RPC head is stale or future-dated");
        script.checkFreshHead(819, 1000);
        vm.expectRevert("RPC head is stale or future-dated");
        script.checkFreshHead(1031, 1000);
    }

    function test_plansCannotOverwriteLiveRegistryOrEscapeDirectory() public {
        assertEq(script.planPath("bsc-mainnet"), "simulation-results/v3-replacement-bsc-mainnet-latest.json");
        string[5] memory bad = ["../deployments/bsc-mainnet", "", "bsc/mainnet", "bsc\"mainnet", "BSC"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert("invalid CHAIN_KEY");
            script.planPath(bad[i]);
        }
    }

    function test_planLabelsCannotInjectJson() public {
        script.checkLabel("WBNB");
        script.checkLabel("WETH9");
        vm.expectRevert("invalid BASE_SYMBOL");
        script.checkLabel("ETH\",\"writeEnabled\":true");
        vm.expectRevert("invalid BASE_SYMBOL");
        script.checkLabel("");
    }

    function test_multisigRequiresCodeAndTwoDistinctApprovals() public {
        vm.expectRevert("PLATFORM_MULTISIG must be a deployed Safe (or set ALLOW_EOA_PLATFORM_OWNER=true)");
        script.checkMultisig(address(0x123));
        address oneOfTwo = _safe(address(1), address(2), 1);
        vm.expectRevert("multisig requires at least two approvals");
        script.checkMultisig(oneOfTwo);
        address tooMany = _safe(address(1), address(2), 3);
        vm.expectRevert("multisig requires at least two approvals");
        script.checkMultisig(tooMany);
        script.checkMultisig(_safe(address(1), address(2), 2));
    }

    function test_multisigRejectsZeroAndDuplicateOwners() public {
        address duplicate = _safe(address(1), address(1), 2);
        vm.expectRevert("multisig has duplicate owners");
        script.checkMultisig(duplicate);
        address zeroOwner = _safe(address(0), address(2), 2);
        vm.expectRevert("multisig has a zero owner");
        script.checkMultisig(zeroOwner);
    }

    // Environment-sensitive scenarios live in DeploymentEnvironmentIsolation.t.sol.
    // Keeping separate methods here would race even within the same test contract.
}
