// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArcBundleBuyRouter} from "../src/arc/ArcBundleBuyRouter.sol";

//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcBundleBuyRouterTest
// Pure-mock harness (no PoolManager / no cancun gate), so every test actually RUNS (never all-skipped). The mock
// venue + fee router reproduce the live contracts' interface: feeRouter()/v4Buy pull the quote from the caller,
// buy to `to`, and refund unused input; the mock token exposes the LaunchToken max-wallet surface _disperse reads.

/// Minimal ERC20 with the LaunchToken max-wallet surface the router's _disperse reads, plus an optional transfer-time
/// reentrancy hook to prove the nonReentrant guard.
contract MockLaunchToken {
    string public name = "Mock";
    string public symbol = "MOCK";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    bool public maxWalletActive;
    uint128 public maxWalletTokens;
    mapping(address => bool) public limitExempt;

    address public reenterTarget;
    bytes public reenterData;

    function setMaxWallet(bool active, uint128 cap) external {
        maxWalletActive = active;
        maxWalletTokens = cap;
    }

    function setLimitExempt(address a, bool v) external {
        limitExempt[a] = v;
    }

    function armReentrancy(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
        totalSupply += amt;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        uint256 al = allowance[f][msg.sender];
        if (al != type(uint256).max) allowance[f][msg.sender] = al - a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) private {
        balanceOf[f] -= a;
        balanceOf[to] += a;
        // Optional reentrancy attempt during a disperse transfer: if the guarded re-entry reverts, require(ok)
        // bubbles it up and fails the whole bundle - which is exactly what the guard must guarantee.
        if (reenterTarget != address(0)) {
            (bool ok,) = reenterTarget.call(reenterData);
            require(ok, "reentry-blocked");
        }
    }
}

/// Minimal ERC20 USDC (6-dp) with real code so the router constructor's `code.length` check passes.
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

    /// EIP-2612 shape. The mock ignores the signature (unit tests drive the allowance effect, not ECDSA) and can be
    /// made to revert to exercise the router's front-run tolerance.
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

/// Mock PadFeeRouter: pulls `amountIn` quote from the caller, refunds `refundBps` of it (unused input), and mints
/// (amountIn - refund) * rate / 1e6 + dustOffset of `tok` to `to`. `rate` is tokens(18dp) per 1 USDC(6dp).
contract MockFeeRouter {
    MockUsdc public immutable usdc;
    uint256 public rate = 1e18; // 1 USDC -> 1.0 token (18dp) by default
    uint256 public refundBps; // portion of amountIn refunded as "unused input"
    uint256 public dustOffset; // added to out to force non-divisible pro-rata (dust)

    constructor(MockUsdc u) {
        usdc = u;
    }

    function setParams(uint256 rate_, uint256 refundBps_, uint256 dustOffset_) external {
        rate = rate_;
        refundBps = refundBps_;
        dustOffset = dustOffset_;
    }

    function v4Buy(address, address tok, uint256 amountIn, uint256 minOut, address to, uint256)
        external
        returns (uint256 out)
    {
        usdc.transferFrom(msg.sender, address(this), amountIn);
        uint256 refund = (amountIn * refundBps) / 10_000;
        if (refund != 0) usdc.transfer(msg.sender, refund);
        out = ((amountIn - refund) * rate) / 1e6 + dustOffset;
        require(out >= minOut, "minOut");
        MockLaunchToken(tok).mint(to, out);
    }
}

/// Mock venue: exposes feeRouter()/quote(); `buy` is the direct path used only when feeRouter == 0.
contract MockVenue {
    MockUsdc public immutable usdc;
    address public feeRouter;
    uint256 public rate = 1e18;

    constructor(MockUsdc u) {
        usdc = u;
    }

    function setFeeRouter(address r) external {
        feeRouter = r;
    }

    function quote() external view returns (address) {
        return address(usdc);
    }

    function quoteFor(address) external view returns (address) {
        return address(usdc);
    }

    function buy(address tok, uint256 amountIn, uint256 minOut, address to, uint256) external returns (uint256 out) {
        usdc.transferFrom(msg.sender, address(this), amountIn);
        out = (amountIn * rate) / 1e6;
        require(out >= minOut, "minOut");
        MockLaunchToken(tok).mint(to, out);
    }
}

contract ArcBundleBuyRouterTest is Test {
    address internal constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    address internal constant USER = address(0x5E12);
    address internal constant PUSER = address(0x9E13); // permit user: funded, but does NOT pre-approve the router
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);

    MockUsdc internal usdc;
    MockLaunchToken internal token;
    MockVenue internal venue;
    MockFeeRouter internal fr;
    ArcBundleBuyRouter internal router;

    function setUp() public {
        usdc = new MockUsdc();
        token = new MockLaunchToken();
        venue = new MockVenue(usdc);
        fr = new MockFeeRouter(usdc);
        venue.setFeeRouter(address(fr));
        router = new ArcBundleBuyRouter(address(usdc), FEE_WALLET);
        usdc.mint(USER, 10_000_000e6);
        vm.prank(USER);
        usdc.approve(address(router), type(uint256).max);
        usdc.mint(PUSER, 10_000_000e6); // PUSER grants allowance only via permit (no setUp approval)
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

    function _mins(uint256 n) internal pure returns (uint256[] memory m) {
        m = new uint256[](n); // all zero
    }

    // 1. PRO-RATA + DUST: shares are proportional, the last recipient absorbs the rounding dust, and the router nets
    //    ZERO token + ZERO USDC. dustOffset makes totalOut indivisible so dust actually exists.
    function test_proRata_dust_routerNetsZero() public {
        fr.setParams(1e18, 0, 7); // +7 wei dust on the output
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 2_000e6, 1_000e6);
        uint256 sum = 4_000e6;

        vm.prank(USER);
        uint256 totalOut = router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);

        // proportional: floor for the first n-1, the remainder to the last
        assertEq(token.balanceOf(ALICE), (totalOut * 1_000e6) / sum, "alice floor share");
        assertEq(token.balanceOf(BOB), (totalOut * 2_000e6) / sum, "bob floor share");
        uint256 last = totalOut - token.balanceOf(ALICE) - token.balanceOf(BOB);
        assertEq(token.balanceOf(CAROL), last, "carol absorbs the dust");
        assertEq(token.balanceOf(ALICE) + token.balanceOf(BOB) + token.balanceOf(CAROL), totalOut, "all tokens dispersed");
        // router keeps nothing
        assertEq(token.balanceOf(address(router)), 0, "router holds no token");
        assertEq(usdc.balanceOf(address(router)), 0, "router holds no usdc");
    }

    // 2. FEE to the wallet: the service fee is 2% per 10 recipients, and the user pays exactly sum + fee.
    function test_feeToWallet_oneApproval() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 fee = router.bundleFee(sum, 3);
        assertEq(fee, (sum * 200) / 10_000, "2% for n<=10");
        uint256 userBefore = usdc.balanceOf(USER);
        uint256 feeWalletBefore = usdc.balanceOf(FEE_WALLET);

        vm.prank(USER);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);

        assertEq(usdc.balanceOf(FEE_WALLET) - feeWalletBefore, fee, "fee wallet paid the service fee");
        assertEq(userBefore - usdc.balanceOf(USER), sum + fee, "user paid exactly sum + fee (one approval)");
    }

    // 2b. The fee tier steps every 10 recipients (ceil): 2% up to 10, 4% at 11, 10% at 50.
    function test_feeTiers_viaContract() public view {
        assertEq(router.bundleFee(1_000e6, 10), (1_000e6 * 200) / 10_000, "10 recipients -> 2%");
        assertEq(router.bundleFee(1_000e6, 11), (1_000e6 * 400) / 10_000, "11 recipients -> 4%");
        assertEq(router.bundleFee(1_000e6, 50), (1_000e6 * 1_000) / 10_000, "50 recipients -> 10%");
    }

    // 3. REFUND: unused input that v4Buy refunds to the router is forwarded to the user; router nets zero.
    function test_refundForwardedToUser() public {
        fr.setParams(1e18, 1_000, 0); // refund 10% of the buy as unused input
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 fee = router.bundleFee(sum, 3);
        uint256 userBefore = usdc.balanceOf(USER);

        vm.prank(USER);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);

        uint256 refund = (sum * 1_000) / 10_000; // 10% of sum
        assertEq(userBefore - usdc.balanceOf(USER), sum + fee - refund, "net spend = sum + fee - refund");
        assertEq(usdc.balanceOf(address(router)), 0, "router holds no usdc");
    }

    // 4. PER-RECIPIENT SLIPPAGE: one recipient's min-out above ITS share reverts, even though the GLOBAL min-out
    //    (sum) is satisfiable (so v4Buy passes and the revert is the per-recipient check in _disperse).
    function test_perRecipientSlippage_revert() public {
        // equal weights at rate 1e18: totalOut = 3000e18, each share = 1000e18. BOB demands 1 wei more than his share.
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256[] memory mins = _mins(3);
        mins[1] = 1_000e18 + 1; // just above BOB's pro-rata share; sum (1000e18+1) < totalOut (3000e18)
        vm.prank(USER);
        vm.expectRevert(ArcBundleBuyRouter.Slippage.selector);
        router.bundleBuy(address(venue), address(token), r, amt, mins, block.timestamp + 1, 0);
    }

    // 4b. GLOBAL SLIPPAGE: the summed min-out above totalOut reverts (the venue min-out fires first here).
    function test_globalSlippage_revert() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256[] memory mins = _mins(3);
        // sum of mins is huge -> v4Buy's minOut check ("minOut") reverts inside the mock fee router
        mins[0] = 100_000_000e18;
        vm.prank(USER);
        vm.expectRevert(bytes("minOut"));
        router.bundleBuy(address(venue), address(token), r, amt, mins, block.timestamp + 1, 0);
    }

    // 5. MAX-WALLET: a recipient pushed over an active cap reverts; exempt recipients are allowed.
    function test_maxWallet_revert_andExempt() public {
        // total out for sum 3000 at rate 1e18 = 3000e18; each ~1000e18. Cap at 500e18 -> every share exceeds it.
        token.setMaxWallet(true, 500e18);
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        vm.prank(USER);
        vm.expectRevert(ArcBundleBuyRouter.RecipientExceedsMaxWallet.selector);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);

        // exempt all three -> the cap no longer blocks them
        token.setLimitExempt(ALICE, true);
        token.setLimitExempt(BOB, true);
        token.setLimitExempt(CAROL, true);
        vm.prank(USER);
        uint256 out = router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);
        assertGt(out, 0, "exempt recipients bypass the cap");
    }

    // 6. ARRAY MISMATCH + bad recipients revert.
    function test_badBundle_reverts() public {
        address[] memory r = new address[](2);
        r[0] = ALICE;
        r[1] = BOB;
        uint256[] memory amt2 = new uint256[](2);
        amt2[0] = 1e6;
        amt2[1] = 1e6;
        uint256[] memory amt3 = new uint256[](3);

        vm.startPrank(USER);
        // length mismatch (mins has 3, recipients 2)
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), r, amt2, amt3, block.timestamp + 1, 0);
        // empty recipients
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), new address[](0), new uint256[](0), new uint256[](0), block.timestamp + 1, 0);
        // zero recipient
        r[0] = address(0);
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), r, amt2, _mins(2), block.timestamp + 1, 0);
        // zero amount
        r[0] = ALICE;
        amt2[0] = 0;
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), r, amt2, _mins(2), block.timestamp + 1, 0);
        // recipient == router
        r[0] = address(router);
        amt2[0] = 1e6;
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), r, amt2, _mins(2), block.timestamp + 1, 0);
        vm.stopPrank();
    }

    // 6b. More than MAX_RECIPIENTS reverts.
    function test_tooManyRecipients_reverts() public {
        uint256 n = 51;
        address[] memory r = new address[](n);
        uint256[] memory amt = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            r[i] = address(uint160(1000 + i));
            amt[i] = 1e6;
        }
        vm.prank(USER);
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(n), block.timestamp + 1, 0);
    }

    // 7. REENTRANCY: a token whose transfer re-enters bundleBuy is blocked by the nonReentrant guard, failing the tx.
    function test_reentrancy_blocked() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        bytes memory inner = abi.encodeCall(
            router.bundleBuy, (address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, uint256(0))
        );
        token.armReentrancy(address(router), inner);
        vm.prank(USER);
        vm.expectRevert(); // the guarded re-entry reverts; the token's require(ok) bubbles it up
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);
    }

    // 8. DIRECT VENUE PATH: when the venue has no fee router, the router buys through venue.buy and still nets zero.
    function test_directVenuePath_noFeeRouter() public {
        venue.setFeeRouter(address(0));
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 2_000e6, 1_000e6);
        vm.prank(USER);
        uint256 out = router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);
        assertGt(out, 0, "direct venue buy works");
        assertEq(token.balanceOf(address(router)), 0, "router holds no token");
        assertEq(usdc.balanceOf(address(router)), 0, "router holds no usdc");
        assertApproxEqAbs(token.balanceOf(BOB), token.balanceOf(ALICE) * 2, 1, "bob ~ 2x alice");
    }

    // 9. PERMIT HAPPY PATH: PUSER never pre-approved the router; the permit inside bundleBuyWithPermit grants the
    //    allowance and the bundle completes in ONE transaction.
    function test_permit_happyPath() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 2_000e6, 1_000e6);
        uint256 sum = 4_000e6;
        uint256 need = sum + router.bundleFee(sum, 3);
        assertEq(usdc.allowance(PUSER, address(router)), 0, "PUSER starts with no allowance");
        uint256 before = usdc.balanceOf(PUSER);

        vm.prank(PUSER);
        uint256 out = router.bundleBuyWithPermit(
            address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0, need, block.timestamp + 1, 0, 0, 0
        );
        assertGt(out, 0, "bundle completed via permit");
        assertEq(before - usdc.balanceOf(PUSER), need, "PUSER paid exactly sum + fee");
        assertEq(token.balanceOf(address(router)), 0, "router holds no token");
        assertEq(usdc.balanceOf(address(router)), 0, "router holds no usdc");
    }

    // 10. PERMIT VALUE TOO LOW: permitValue < sum + fee reverts before anything moves.
    function test_permit_valueTooLow_revert() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 need = sum + router.bundleFee(sum, 3);
        vm.prank(PUSER);
        vm.expectRevert(ArcBundleBuyRouter.PermitValueTooLow.selector);
        router.bundleBuyWithPermit(
            address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0, need - 1, block.timestamp + 1, 0, 0, 0
        );
    }

    // 11. PERMIT REVERTS BUT ALLOWANCE ALREADY SUFFICIENT (front-run / pre-approval): the bundle still proceeds.
    function test_permit_revertsButAllowanceSufficient() public {
        usdc.setPermitShouldRevert(true);
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 need = sum + router.bundleFee(sum, 3);
        // PUSER already holds a sufficient allowance (as if a front-run consumed the same permit, or a prior approve)
        vm.prank(PUSER);
        usdc.approve(address(router), need);

        vm.prank(PUSER);
        uint256 out = router.bundleBuyWithPermit(
            address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0, need, block.timestamp + 1, 0, 0, 0
        );
        assertGt(out, 0, "bundle proceeded despite the permit reverting, because allowance already covered it");
    }

    // 11b. PERMIT REVERTS AND ALLOWANCE INSUFFICIENT: the bundle reverts PermitFailed (no silent half-state).
    function test_permit_revertsAndAllowanceInsufficient_revert() public {
        usdc.setPermitShouldRevert(true);
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 need = sum + router.bundleFee(sum, 3);
        assertEq(usdc.allowance(PUSER, address(router)), 0, "no allowance");
        vm.prank(PUSER);
        vm.expectRevert(ArcBundleBuyRouter.PermitFailed.selector);
        router.bundleBuyWithPermit(
            address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0, need, block.timestamp + 1, 0, 0, 0
        );
    }

    // ══════════════════════ PER-RECIPIENT GAS STIPEND ══════════════════════

    // 12. STIPEND: each recipient receives EXACTLY gasPerRecipient USDC (gas token on Arc); the service fee is on
    //     sumUsdc ONLY (not the stipend); the user pays sum + fee + stipend*n; the router nets zero. g = 1e6 is the cap.
    function test_stipend_eachRecipientGetsUsdc_feeUnaffected() public {
        uint256 g = 1e6; // the cap: 1 USDC per wallet (boundary - must be allowed)
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 fee = router.bundleFee(sum, 3);
        uint256 userBefore = usdc.balanceOf(USER);
        uint256 feeWalletBefore = usdc.balanceOf(FEE_WALLET);

        vm.prank(USER);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, g);

        assertEq(usdc.balanceOf(ALICE), g, "alice got exactly the stipend");
        assertEq(usdc.balanceOf(BOB), g, "bob got exactly the stipend");
        assertEq(usdc.balanceOf(CAROL), g, "carol got exactly the stipend");
        assertEq(usdc.balanceOf(FEE_WALLET) - feeWalletBefore, fee, "fee is on sumUsdc ONLY, not the stipend");
        assertEq(userBefore - usdc.balanceOf(USER), sum + fee + g * 3, "user paid sum + fee + stipend*n");
        assertEq(usdc.balanceOf(address(router)), 0, "router nets zero usdc");
        assertEq(token.balanceOf(address(router)), 0, "router nets zero token");
    }

    // 12b. gasPerRecipient = 0 behaves exactly like before: no USDC to recipients.
    function test_stipend_zero_noUsdcToRecipients() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        vm.prank(USER);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 0);
        assertEq(usdc.balanceOf(ALICE), 0, "no stipend when gasPerRecipient = 0");
        assertEq(usdc.balanceOf(BOB), 0, "no stipend when gasPerRecipient = 0");
        assertEq(usdc.balanceOf(address(router)), 0, "router nets zero usdc");
    }

    // 13. STIPEND CAP: gasPerRecipient > 1e6 reverts.
    function test_stipend_overCap_reverts() public {
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        vm.prank(USER);
        vm.expectRevert(ArcBundleBuyRouter.BadBundle.selector);
        router.bundleBuy(address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, 1e6 + 1);
    }

    // 14. STIPEND via PERMIT: a permitValue that forgets the stipend (covers only sum + fee) reverts PermitValueTooLow;
    //     a permitValue that includes it succeeds and each recipient is funded.
    function test_stipend_permit_tooLowAndHappy() public {
        uint256 g = 400_000;
        (address[] memory r, uint256[] memory amt) = _three(1_000e6, 1_000e6, 1_000e6);
        uint256 sum = 3_000e6;
        uint256 needNoStipend = sum + router.bundleFee(sum, 3); // forgets the stipend
        vm.prank(PUSER);
        vm.expectRevert(ArcBundleBuyRouter.PermitValueTooLow.selector);
        router.bundleBuyWithPermit(
            address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, g, needNoStipend, block.timestamp + 1, 0, 0, 0
        );

        uint256 need = needNoStipend + g * 3; // includes the stipend
        vm.prank(PUSER);
        uint256 out = router.bundleBuyWithPermit(
            address(venue), address(token), r, amt, _mins(3), block.timestamp + 1, g, need, block.timestamp + 1, 0, 0, 0
        );
        assertGt(out, 0, "bundle + stipend via permit works");
        assertEq(usdc.balanceOf(ALICE), g, "recipient funded with the stipend");
        assertEq(usdc.balanceOf(address(router)), 0, "router nets zero usdc");
    }
}
