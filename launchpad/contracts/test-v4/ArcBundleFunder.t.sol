// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ArcBundleFunder} from "../src/arc/ArcBundleFunder.sol";

//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcBundleFunderTest
// Pure-mock harness (no venue/token needed - the funder only moves USDC), so every test actually RUNS.

/// Minimal ERC20 USDC (6-dp) with a configurable EIP-2612 permit (ignores the signature; drives the allowance effect
/// and can be made to revert to exercise the funder's front-run tolerance).
contract MockUsdc {
    string public name = "USD Coin";
    string public symbol = "USDC";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) public nonces;
    bool public permitShouldRevert;

    function setPermitShouldRevert(bool b) external {
        permitShouldRevert = b;
    }

    function permit(address owner, address spender, uint256 value, uint256, uint8, bytes32, bytes32) external {
        if (permitShouldRevert) revert("permit-reverts");
        allowance[owner][spender] = value;
        nonces[owner] += 1;
    }

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        uint256 al = allowance[f][msg.sender];
        if (al != type(uint256).max) allowance[f][msg.sender] = al - a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
        return true;
    }
}

contract ArcBundleFunderTest is Test {
    address internal constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    address internal constant USER = address(0x5E12);
    address internal constant PUSER = address(0x9E13); // permit payer: funded, grants allowance only via permit
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);

    MockUsdc internal usdc;
    ArcBundleFunder internal funder;

    function setUp() public {
        usdc = new MockUsdc();
        funder = new ArcBundleFunder(address(usdc), FEE_WALLET);
        usdc.mint(USER, 100_000_000e6);
        vm.prank(USER);
        usdc.approve(address(funder), type(uint256).max);
        usdc.mint(PUSER, 100_000_000e6); // PUSER approves only via permit
    }

    function _three(uint256 a, uint256 b, uint256 c)
        internal
        pure
        returns (address[] memory r, uint256[] memory amt)
    {
        r = new address[](3);
        r[0] = ALICE;
        r[1] = BOB;
        r[2] = CAROL;
        amt = new uint256[](3);
        amt[0] = a;
        amt[1] = b;
        amt[2] = c;
    }

    function _nRecipients(uint256 n, uint256 each)
        internal
        pure
        returns (address[] memory r, uint256[] memory amt)
    {
        r = new address[](n);
        amt = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            r[i] = address(uint160(1000 + i));
            amt[i] = each;
        }
    }

    // 1. FEE MATH at the tier boundaries: 2% up to 10, 4% at 11, 10% at 100 (2% per started 10).
    function test_feeMath_tiers() public view {
        assertEq(funder.bundleFee(1_000e6, 1), (1_000e6 * 200) / 10_000, "n=1 -> 2%");
        assertEq(funder.bundleFee(1_000e6, 10), (1_000e6 * 200) / 10_000, "n=10 -> 2%");
        assertEq(funder.bundleFee(1_000e6, 11), (1_000e6 * 400) / 10_000, "n=11 -> 4%");
        assertEq(funder.bundleFee(1_000e6, 100), (1_000e6 * 2_000) / 10_000, "n=100 -> 20% (200*10 bps)");
    }

    // 2. HAPPY PATH: each wallet gets amounts[i] + gas; fee is on sum ONLY; payer pays sum+fee+gas*n; funder nets zero.
    function test_fund_eachWalletGetsAmountPlusGas_feeExcludesGas() public {
        uint256 g = 1e6; // the cap
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 2_000e6, 3_000e6);
        uint256 sum = 6_000e6;
        uint256 fee = funder.bundleFee(sum, 3);
        uint256 payerBefore = usdc.balanceOf(USER);
        uint256 feeWalletBefore = usdc.balanceOf(FEE_WALLET);

        vm.prank(USER);
        funder.fund(r, amt, g);

        assertEq(usdc.balanceOf(ALICE), 1_000e6 + g, "alice = amount + gas");
        assertEq(usdc.balanceOf(BOB), 2_000e6 + g, "bob = amount + gas");
        assertEq(usdc.balanceOf(CAROL), 3_000e6 + g, "carol = amount + gas");
        assertEq(usdc.balanceOf(FEE_WALLET) - feeWalletBefore, fee, "fee on sum ONLY (not gas)");
        assertEq(payerBefore - usdc.balanceOf(USER), sum + fee + g * 3, "payer paid sum + fee + gas*n");
        assertEq(usdc.balanceOf(address(funder)), 0, "funder holds 0 usdc at the end");
    }

    // 2b. gas = 0 funds exactly the amounts.
    function test_fund_zeroGas() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        vm.prank(USER);
        funder.fund(r, amt, 0);
        assertEq(usdc.balanceOf(ALICE), 1_000e6, "no gas headroom");
        assertEq(usdc.balanceOf(address(funder)), 0, "funder nets zero");
    }

    // 3. n = 100 works (the cap); n = 101 reverts.
    function test_maxRecipients_100_ok_101_revert() public {
        (address[] memory r100, uint256[] memory a100) = _nRecipients(100, 10e6);
        vm.prank(USER);
        funder.fund(r100, a100, 0);
        assertEq(usdc.balanceOf(address(1000)), 10e6, "first of 100 funded");
        assertEq(usdc.balanceOf(address(funder)), 0, "funder nets zero at n=100");

        (address[] memory r101, uint256[] memory a101) = _nRecipients(101, 10e6);
        vm.prank(USER);
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(r101, a101, 0);
    }

    // 4. gas > 1e6 reverts.
    function test_gasOverCap_reverts() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        vm.prank(USER);
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(r, amt, 1e6 + 1);
    }

    // 5. BAD INPUT: array mismatch, empty, zero recipient, self recipient, zero amount all revert.
    function test_badBundle_reverts() public {
        address[] memory r = new address[](2);
        r[0] = ALICE;
        r[1] = BOB;
        uint256[] memory a2 = new uint256[](2);
        a2[0] = 1e6;
        a2[1] = 1e6;
        uint256[] memory a3 = new uint256[](3);

        vm.startPrank(USER);
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(r, a3, 0); // length mismatch
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(new address[](0), new uint256[](0), 0); // empty
        r[0] = address(0);
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(r, a2, 0); // zero recipient
        r[0] = address(funder);
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(r, a2, 0); // self recipient
        r[0] = ALICE;
        a2[0] = 0;
        vm.expectRevert(ArcBundleFunder.BadBundle.selector);
        funder.fund(r, a2, 0); // zero amount
        vm.stopPrank();
    }

    // 6. PERMIT HAPPY: PUSER never pre-approved; the permit grants the allowance and funding completes in one tx.
    function test_permit_happyPath() public {
        uint256 g = 500_000;
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 need = sum + funder.bundleFee(sum, 3) + g * 3;
        assertEq(usdc.allowance(PUSER, address(funder)), 0, "PUSER starts with no allowance");
        uint256 before = usdc.balanceOf(PUSER);

        vm.prank(PUSER);
        funder.fundWithPermit(r, amt, g, need, block.timestamp + 1, 0, 0, 0);

        assertEq(usdc.balanceOf(ALICE), 1_000e6 + g, "funded via permit");
        assertEq(before - usdc.balanceOf(PUSER), need, "payer paid exactly need");
        assertEq(usdc.balanceOf(address(funder)), 0, "funder nets zero");
    }

    // 7. PERMIT VALUE TOO LOW (e.g. forgets the gas headroom) reverts before anything moves.
    function test_permit_tooLow_revert() public {
        uint256 g = 500_000;
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 needNoGas = sum + funder.bundleFee(sum, 3); // forgets gas*n
        vm.prank(PUSER);
        vm.expectRevert(ArcBundleFunder.PermitValueTooLow.selector);
        funder.fundWithPermit(r, amt, g, needNoGas, block.timestamp + 1, 0, 0, 0);
    }

    // 8. PERMIT REVERTS BUT ALLOWANCE ALREADY SUFFICIENT (front-run / pre-approval): funding still proceeds.
    function test_permit_revertsButAllowanceSufficient() public {
        usdc.setPermitShouldRevert(true);
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 need = sum + funder.bundleFee(sum, 3);
        vm.prank(PUSER);
        usdc.approve(address(funder), need); // allowance already there
        vm.prank(PUSER);
        funder.fundWithPermit(r, amt, 0, need, block.timestamp + 1, 0, 0, 0);
        assertEq(usdc.balanceOf(ALICE), 1_000e6, "funded despite permit revert (allowance sufficed)");
        assertEq(usdc.balanceOf(address(funder)), 0, "funder nets zero");
    }

    // 8b. PERMIT REVERTS AND ALLOWANCE INSUFFICIENT reverts PermitFailed.
    function test_permit_revertsAndInsufficient_revert() public {
        usdc.setPermitShouldRevert(true);
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 need = sum + funder.bundleFee(sum, 3);
        vm.prank(PUSER);
        vm.expectRevert(ArcBundleFunder.PermitFailed.selector);
        funder.fundWithPermit(r, amt, 0, need, block.timestamp + 1, 0, 0, 0);
    }
}
