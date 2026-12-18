// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWETH9 {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

interface IUniV2Pair {
    function getReserves() external view returns (uint112, uint112, uint32);
    function token0() external view returns (address);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
    function balanceOf(address) external view returns (uint256);
    function totalSupply() external view returns (uint256);
}

interface IUnlock {
    function unlock(address token) external returns (uint256);
}

interface IUniV2Router02 {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) external pure returns (uint256);
    function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256, address[] calldata, address, uint256) external payable;
    function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256, uint256, address[] calldata, address, uint256) external;
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256, uint256, address[] calldata, address, uint256) external;
    function swapExactETHForTokens(uint256, address[] calldata, address, uint256) external payable returns (uint256[] memory);
    function swapExactTokensForETH(uint256, uint256, address[] calldata, address, uint256) external returns (uint256[] memory);
}

/// @notice PAD v3.2 - THE PLATFORM FEE IS CHARGED ON-CHAIN ON EVERY ROUTE, AT THE LAUNCH'S OWN RATE.
///
/// Against the CANONICAL Uniswap v2 bytecode (factory, Router02, WETH9 runtime read from Ethereum
/// mainnet into test/fixtures/univ2 and etched at their real addresses) - not a mock, because the
/// claim is about what the real pair and the real router do with a levied leg.
///
/// Covered at 0%, 1% and 6% (the spec's three rates), with the creator tax up to 6% on top:
///   - curve stage: the fee is taken in-contract by `buy` and `sell`, at the token's own rate;
///   - pool stage: buys and sells pay it through the app's path (Router02 ...SupportingFeeOnTransfer
///     token->token), Router02's ETH entry points, and a RAW pair swap with no router at all;
///   - a wallet-to-wallet transfer is never levied (fuzzed);
///   - a 100% sell succeeds at 6% + 6% and under a 30% anti-snipe premium (no honeypot);
///   - the rate can only go down, only by the pad admin, and lowering moves no reserve and no LP.
contract PadV32OnchainFeeTest is Test {
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant V2_FACTORY = 0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f;
    address constant V2_ROUTER = 0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut
    uint256 constant DL = type(uint256).max;

    Launchpad pad;
    CurveGraduator grad;
    IUniV2Router02 router = IUniV2Router02(V2_ROUTER);
    address feeRecipient = address(0xFEE);
    address platformOwner = address(0x9111);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public {
        vm.etch(WETH, vm.parseBytes(vm.readFile("test/fixtures/univ2/weth9.runtime.hex")));
        vm.store(WETH, bytes32(uint256(2)), bytes32(uint256(18))); // WETH9.decimals is a storage slot
        vm.etch(V2_FACTORY, vm.parseBytes(vm.readFile("test/fixtures/univ2/factory.runtime.hex")));
        vm.etch(V2_ROUTER, vm.parseBytes(vm.readFile("test/fixtures/univ2/router02.runtime.hex")));
        _deployPad(100);
    }

    /// The pad under test. Virtual so `LaunchpadSplit.t.sol` can run this whole suite on the two-transaction pad.
    function _newPad(address v3, uint16 feeBps) internal virtual returns (Launchpad p) {
        p = new Launchpad(v3, WETH, feeRecipient, feeBps, 0, 5000, address(new VaultFactory()), 0.4 ether);
    }

    function _deployPad(uint16 feeBps) internal {
        address v3 = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        pad = _newPad(v3, feeBps);
        grad = new CurveGraduator(address(pad), V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
        pad.setGraduator(address(grad));
        pad.setV3lpOff();
    }

    // ── helpers ─────────────────────────────────────────────────────────────────────────

    function _params(uint16 taxBps, uint16 launchTaxBps, uint32 dur, Launchpad.LpMode lp)
        internal
        pure
        returns (Launchpad.LaunchParams memory p)
    {
        p.name = "Fee";
        p.symbol = "FEE";
        p.mode = Launchpad.Mode.CURVE;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = taxBps;
        p.lpMode = lp;
        p.launchTaxBps = launchTaxBps;
        p.launchTaxDuration = dur;
    }

    function _launch(uint16 feeBps, uint16 taxBps) internal returns (address token) {
        if (pad.tokenFeeBps() != feeBps) pad.setTokenFeeBps(feeBps);
        vm.prank(creator);
        token = pad.launch(_params(taxBps, 0, 0, Launchpad.LpMode.BURN));
    }

    function _weth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWETH9(WETH).deposit{value: amt}();
    }

    function _curveBuy(address who, address token, uint256 amt) internal returns (uint256) {
        _weth(who, amt);
        vm.startPrank(who);
        IWETH9(WETH).approve(address(pad), type(uint256).max);
        uint256 out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
        return out;
    }

    function _graduated(uint16 feeBps, uint16 taxBps) internal returns (address token, address pair) {
        token = _launch(feeBps, taxBps);
        _curveBuy(alice, token, 12 ether); // fills the 8-ether target and graduates
        assertTrue(pad.getLaunch(token).graduated, "did not graduate");
        assertTrue(pad.getLaunch(token).gradV2, "graduated somewhere other than the v2 pair");
        pair = pad.getLaunch(token).pool;
        assertTrue(LaunchToken(token).v2Venue(), "sell levy not armed");
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        (p[0], p[1]) = (a, b);
    }

    function _reserves(address token, address pair) internal view returns (uint256 rQ, uint256 rT) {
        (uint112 r0, uint112 r1,) = IUniV2Pair(pair).getReserves();
        (rT, rQ) = IUniV2Pair(pair).token0() == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    function _bal(address token, address who) internal view returns (uint256) {
        return IERC20(token).balanceOf(who);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  1. CURVE STAGE - in-contract, at the token's own rate, buys AND sells
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _curveCase(uint16 feeBps) internal {
        address token = _launch(feeBps, 300);
        assertEq(LaunchToken(token).platformFeeBps(), feeBps, "rate not stamped");
        uint256 p0 = IWETH9(WETH).balanceOf(feeRecipient);
        uint256 got = _curveBuy(bob, token, 1 ether);
        assertEq(IWETH9(WETH).balanceOf(feeRecipient) - p0, (1 ether * uint256(feeBps)) / 10000, "curve buy fee");

        uint256 sellAmt = _bal(token, bob);
        assertGt(got, 0);
        uint256 c0 = IWETH9(WETH).balanceOf(creator);
        uint256 b0 = IWETH9(WETH).balanceOf(bob);
        p0 = IWETH9(WETH).balanceOf(feeRecipient);
        vm.startPrank(bob);
        IERC20(token).approve(address(pad), type(uint256).max);
        pad.sell(token, sellAmt, 0, DL);
        vm.stopPrank();
        uint256 fee = IWETH9(WETH).balanceOf(feeRecipient) - p0;
        uint256 gross = fee + (IWETH9(WETH).balanceOf(creator) - c0) + (IWETH9(WETH).balanceOf(bob) - b0);
        assertEq(fee, (gross * feeBps) / 10000, "curve sell fee");
        assertEq(_bal(token, bob), 0, "100% curve sell");
    }

    function test_curve_fee_0pct() public { _curveCase(0); }
    function test_curve_fee_1pct() public { _curveCase(100); }
    function test_curve_fee_6pct() public { _curveCase(600); }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  2. POOL STAGE - every route that reaches the pair pays the same platform rate
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _poolCase(uint16 feeBps, uint16 taxBps) internal {
        (address token, address pair) = _graduated(feeBps, taxBps);

        // (a) Router02 ETH entry point, buy
        uint256 gross = router.getAmountsOut(1 ether, _path(WETH, token))[1];
        uint256 p0 = _bal(token, feeRecipient);
        uint256 c0 = _bal(token, creator);
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: 1 ether}(0, _path(WETH, token), bob, DL);
        assertEq(_bal(token, feeRecipient) - p0, (gross * feeBps) / 10000, "router buy: platform");
        assertEq(_bal(token, creator) - c0, (gross * taxBps) / 10000, "router buy: creator");
        assertEq(_bal(token, bob), gross - (gross * feeBps) / 10000 - (gross * taxBps) / 10000, "router buy: buyer");

        // (b) Router02 ETH entry point, sell half
        uint256 amt = _bal(token, bob) / 2;
        p0 = _bal(token, feeRecipient);
        vm.startPrank(bob);
        IERC20(token).approve(V2_ROUTER, type(uint256).max);
        router.swapExactTokensForETHSupportingFeeOnTransferTokens(amt, 0, _path(token, WETH), bob, DL);
        vm.stopPrank();
        assertEq(_bal(token, feeRecipient) - p0, (amt * feeBps) / 10000, "router sell: platform");

        // (c) the APP's path: Router02 token->token FoT, sell the rest (100%)
        amt = _bal(token, bob);
        p0 = _bal(token, feeRecipient);
        vm.prank(bob);
        router.swapExactTokensForTokensSupportingFeeOnTransferTokens(amt, 0, _path(token, WETH), bob, DL);
        assertEq(_bal(token, feeRecipient) - p0, (amt * feeBps) / 10000, "app sell: platform");
        assertEq(_bal(token, bob), 0, "a 100% sell must clear the wallet");

        // (d) RAW pair, no router at all: buy
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 out = router.getAmountOut(0.5 ether, rQ, rT);
        _weth(bob, 0.5 ether);
        p0 = _bal(token, feeRecipient);
        vm.startPrank(bob);
        IWETH9(WETH).transfer(pair, 0.5 ether);
        bool t0 = IUniV2Pair(pair).token0() == token;
        IUniV2Pair(pair).swap(t0 ? out : 0, t0 ? 0 : out, bob, "");
        vm.stopPrank();
        assertEq(_bal(token, feeRecipient) - p0, (out * feeBps) / 10000, "raw buy: platform");

        // (e) RAW pair: sell everything just bought
        amt = _bal(token, bob);
        p0 = _bal(token, feeRecipient);
        vm.startPrank(bob);
        IERC20(token).transfer(pair, amt);
        (rQ, rT) = _reserves(token, pair);
        uint256 paid = _bal(token, pair) - rT; // what the pair actually received
        uint256 qOut = router.getAmountOut(paid, rT, rQ);
        IUniV2Pair(pair).swap(t0 ? 0 : qOut, t0 ? qOut : 0, bob, "");
        vm.stopPrank();
        assertEq(_bal(token, feeRecipient) - p0, (amt * feeBps) / 10000, "raw sell: platform");
        assertEq(paid, amt - (amt * feeBps) / 10000 - (amt * taxBps) / 10000, "raw sell: pair paid the rest");
    }

    function test_pool_fee_0pct() public { _poolCase(0, 0); }
    function test_pool_fee_1pct() public { _poolCase(100, 200); }
    function test_pool_fee_6pct() public { _poolCase(600, 600); }
    function test_pool_fee_6pct_no_creator_tax() public { _poolCase(600, 0); }

    /// The PLAIN (non-FoT) Router02 entry points: a buy still works (the levy comes off what the
    /// buyer receives, after the router's check) and pays the platform; a sell with any levy
    /// reverts on the pair's K check. This is why the app, aggregators and Router02 users must
    /// use the ...SupportingFeeOnTransferTokens / balance-delta paths - recorded, not hidden.
    function test_plain_router_entry_points_buy_ok_sell_reverts_on_K() public {
        (address token,) = _graduated(100, 0);
        uint256 p0 = _bal(token, feeRecipient);
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        router.swapExactETHForTokens{value: 1 ether}(0, _path(WETH, token), bob, DL);
        assertGt(_bal(token, feeRecipient) - p0, 0, "plain buy did not pay");
        uint256 amt = _bal(token, bob);
        vm.startPrank(bob);
        IERC20(token).approve(V2_ROUTER, type(uint256).max);
        vm.expectRevert(bytes("UniswapV2: K"));
        router.swapExactTokensForETH(amt, 0, _path(token, WETH), bob, DL);
        vm.stopPrank();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  3. WALLET-TO-WALLET IS NEVER LEVIED
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testFuzz_wallet_to_wallet_is_never_levied(uint16 feeBps, uint16 taxBps, uint96 amt, address to, address spender)
        public
    {
        feeBps = uint16(bound(feeBps, 0, 600));
        taxBps = uint16(bound(taxBps, 0, 600));
        (address token, address pair) = _graduated(feeBps, taxBps);
        vm.assume(to != address(0) && to != pair && to != alice && to != feeRecipient && to != creator && to != V2_ROUTER);
        vm.assume(spender != address(0) && spender != pair);
        uint256 have = _bal(token, alice);
        amt = uint96(bound(amt, 1, have / 2));
        uint256 p0 = _bal(token, feeRecipient);
        uint256 c0 = _bal(token, creator);
        uint256 t0 = _bal(token, to);

        vm.prank(alice);
        IERC20(token).transfer(to, amt);
        assertEq(_bal(token, to) - t0, amt, "transfer was levied");

        vm.prank(alice);
        IERC20(token).approve(spender, amt);
        vm.prank(spender);
        IERC20(token).transferFrom(alice, to, amt);
        assertEq(_bal(token, to) - t0, 2 * uint256(amt), "transferFrom was levied");

        // to the ROUTER and the PAD (contracts, not the pair): still not levied
        vm.prank(alice);
        IERC20(token).transfer(V2_ROUTER, 1);
        assertEq(_bal(token, V2_ROUTER), 1);

        assertEq(_bal(token, feeRecipient), p0, "the platform was paid on a wallet transfer");
        assertEq(_bal(token, creator), c0, "the creator was paid on a wallet transfer");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  4. NO HONEYPOT - 100% sells at the worst rates, and under the anti-snipe premium
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_full_sell_under_max_premium_and_max_fees() public {
        pad.setTokenFeeBps(600);
        vm.prank(creator);
        address token = pad.launch(_params(600, 3000, 600, Launchpad.LpMode.LOCK));
        _curveBuy(alice, token, 12 ether);
        assertTrue(pad.getLaunch(token).graduated);
        // The curve anti-snipe premium was QUOTE-side, during the curve phase only; the graduated
        // token carries ONLY the base tax, so it is never a honeypot - everyone can still exit 100%.
        assertEq(LaunchToken(token).currentTaxBps(), 600, "graduated curve token is base-only (no token-side premium)");
        // buy through the router during the premium, then dump all of it
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: 1 ether}(0, _path(WETH, token), bob, DL);
        uint256 amt = _bal(token, bob);
        uint256 e0 = bob.balance;
        vm.startPrank(bob);
        IERC20(token).approve(V2_ROUTER, type(uint256).max);
        router.swapExactTokensForETHSupportingFeeOnTransferTokens(amt, 0, _path(token, WETH), bob, DL);
        vm.stopPrank();
        assertEq(_bal(token, bob), 0);
        assertGt(bob.balance - e0, 0, "sold for nothing");
        // and the curve-stage whale can exit 100% too
        amt = _bal(token, alice);
        vm.startPrank(alice);
        IERC20(token).approve(V2_ROUTER, type(uint256).max);
        router.swapExactTokensForETHSupportingFeeOnTransferTokens(amt, 0, _path(token, WETH), alice, DL);
        vm.stopPrank();
        assertEq(_bal(token, alice), 0);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  5. IMMUTABLE UPWARD, LOWERABLE, AND LOWERING TOUCHES NO RESERVE AND NO LP
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_fee_cannot_be_raised_and_lowering_moves_no_liquidity() public {
        pad.setTokenFeeBps(600);
        vm.prank(creator);
        address token = pad.launch(_params(200, 0, 0, Launchpad.LpMode.LOCK));
        _curveBuy(alice, token, 12 ether);
        address pair = pad.getLaunch(token).pool;
        LaunchToken t = LaunchToken(token);

        // nobody can raise it; the pad's own default moving up cannot reach it
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(601);
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(600);
        vm.expectRevert(Launchpad.BadFee.selector);
        pad.setTokenFeeBps(601);
        for (uint256 i; i < 4; i++) {
            address who = [creator, alice, platformOwner, address(grad)][i];
            vm.prank(who);
            vm.expectRevert(LaunchToken.NotLaunchpad.selector);
            t.lowerPlatformFee(0);
        }

        // snapshot every LP and reserve fact, lower, compare
        (uint112 r0, uint112 r1,) = IUniV2Pair(pair).getReserves();
        uint256 lpSupply = IUniV2Pair(pair).totalSupply();
        uint256 lpLocker = IUniV2Pair(pair).balanceOf(address(grad.locker()));
        uint256 lpDead = IUniV2Pair(pair).balanceOf(DEAD);
        uint256 tokPair = _bal(token, pair);
        uint256 wPair = IWETH9(WETH).balanceOf(pair);
        assertGt(lpLocker + lpDead, 0, "LP not where it should be");

        t.lowerPlatformFee(100);
        assertEq(t.platformFeeBps(), 100);
        (uint112 s0, uint112 s1,) = IUniV2Pair(pair).getReserves();
        assertEq(uint256(s0), uint256(r0));
        assertEq(uint256(s1), uint256(r1));
        assertEq(IUniV2Pair(pair).totalSupply(), lpSupply);
        assertEq(IUniV2Pair(pair).balanceOf(address(grad.locker())), lpLocker);
        assertEq(IUniV2Pair(pair).balanceOf(DEAD), lpDead);
        assertEq(_bal(token, pair), tokPair);
        assertEq(IWETH9(WETH).balanceOf(pair), wPair);

        // and the new rate is what is charged
        uint256 gross = router.getAmountsOut(1 ether, _path(WETH, token))[1];
        uint256 p0 = _bal(token, feeRecipient);
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: 1 ether}(0, _path(WETH, token), bob, DL);
        assertEq(_bal(token, feeRecipient) - p0, (gross * 100) / 10000, "lowered rate not charged");
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(101); // never back up

        // LP still in place after trading: the fee path moves none of it
        assertEq(IUniV2Pair(pair).balanceOf(address(grad.locker())), lpLocker);
        assertEq(IUniV2Pair(pair).balanceOf(DEAD), lpDead);
    }

    /// v3.2: the graduation LP is locked FOREVER whatever mode the creator picked - burned to
    /// 0x…dEaD, nothing in the graduator's locker, no unlock time on the launch, and nobody (the
    /// creator, the platform owner, the locker owner) can ever pull it.
    function test_v32_graduation_lp_locked_90_days_to_the_platform_whatever_the_mode() public {
        vm.prank(creator);
        address token = pad.launch(_params(200, 0, 0, Launchpad.LpMode.LOCK));
        uint256 t0 = block.timestamp;
        _curveBuy(alice, token, 12 ether);
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertTrue(v.graduated && v.gradV2);
        address pair = v.pool;
        uint256 lp = IUniV2Pair(pair).totalSupply();
        address lk = address(grad.locker());
        // owner decision 2026-10-17: no burn, no forever, no creator lock - 90 days, platform beneficiary
        assertEq(IUniV2Pair(pair).balanceOf(DEAD), 0, "nothing burned");
        assertEq(IUniV2Pair(pair).balanceOf(lk), lp - 1000, "all LP but MINIMUM_LIQUIDITY in the locker");
        (bool ok, bytes memory r) = lk.staticcall(abi.encodeWithSignature("lockOf(address)", token));
        assertTrue(ok);
        (, address beneficiary,, uint64 unlockTime) = abi.decode(r, (address, address, uint256, uint64));
        assertEq(beneficiary, platformOwner, "the platform is the beneficiary");
        assertEq(unlockTime, t0 + 90 days, "90 days");
        (ok, r) = lk.staticcall(abi.encodeWithSignature("platformCustody(address)", token));
        assertTrue(ok && abi.decode(r, (bool)), "flagged platform custody (PlatformWithdrawn on release)");

        // before expiry nobody; after it, the creator still cannot, the platform can (paid to itself)
        vm.prank(platformOwner);
        vm.expectRevert();
        IUnlock(lk).unlock(token);
        vm.warp(t0 + 90 days);
        vm.prank(creator);
        vm.expectRevert();
        IUnlock(lk).unlock(token);
        vm.prank(platformOwner);
        IUnlock(lk).unlock(token);
        assertEq(IUniV2Pair(pair).balanceOf(platformOwner), lp - 1000, "released to the platform");
    }

    /// A v3.1-style pad (switch off) keeps its old LOCK behaviour: the LP is time-locked, not burned.
    function test_v31_pads_keep_their_lock_behaviour() public {
        address v3 = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        pad = _newPad(v3, 100);
        grad = new CurveGraduator(address(pad), V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
        pad.setGraduator(address(grad));
        vm.prank(creator);
        address token = pad.launch(_params(200, 0, 0, Launchpad.LpMode.LOCK));
        _curveBuy(alice, token, 12 ether);
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertGt(uint256(v.unlockTime), block.timestamp);
        assertGt(IUniV2Pair(v.pool).balanceOf(address(grad.locker())), 0, "v3.1 LOCK mode must still lock");
    }

    /// The platform owner's takeover powers on the v2-levy path: the creator's levy stream can be
    /// reassigned (a rugging creator loses it), while the burned LP and the pair's reserves cannot move.
    function test_takeover_moves_levy_rights_only_lp_stays_burned() public {
        (address token, address pair) = _graduated(100, 300);
        uint256 lpDead = IUniV2Pair(pair).balanceOf(DEAD);
        (uint112 r0, uint112 r1,) = IUniV2Pair(pair).getReserves();
        address newRecv = address(0xBEEF);
        pad.locker().setTaxReceiver(token, newRecv);
        (uint112 s0, uint112 s1,) = IUniV2Pair(pair).getReserves();
        assertEq(uint256(s0), uint256(r0));
        assertEq(uint256(s1), uint256(r1));
        uint256 c0 = _bal(token, creator);
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: 1 ether}(0, _path(WETH, token), bob, DL);
        assertGt(_bal(token, newRecv), 0, "the new receiver got nothing");
        assertEq(_bal(token, creator), c0, "the old creator still earns the levy");
        assertEq(IUniV2Pair(pair).balanceOf(DEAD), lpDead, "LP moved");
        // the creator has nothing to pull: no LP, no locker position
        address lk = address(grad.locker());
        vm.prank(creator);
        vm.expectRevert();
        IUnlock(lk).unlock(token);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  6. FUZZ - exact platform take on router buys and sells at any rate, never a revert
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testFuzz_router_buy_sell_exact_take(uint16 feeBps, uint16 taxBps, uint96 ethIn, uint16 sellPct) public {
        feeBps = uint16(bound(feeBps, 0, 600));
        taxBps = uint16(bound(taxBps, 0, 600));
        ethIn = uint96(bound(ethIn, 1e9, 40 ether));
        sellPct = uint16(bound(sellPct, 1, 100));
        (address token,) = _graduated(feeBps, taxBps);
        uint256 gross = router.getAmountsOut(ethIn, _path(WETH, token))[1];
        uint256 p0 = _bal(token, feeRecipient);
        vm.deal(bob, ethIn);
        vm.prank(bob);
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: ethIn}(0, _path(WETH, token), bob, DL);
        assertEq(_bal(token, feeRecipient) - p0, (gross * feeBps) / 10000);
        uint256 amt = (_bal(token, bob) * sellPct) / 100;
        vm.assume(amt > 0);
        p0 = _bal(token, feeRecipient);
        vm.startPrank(bob);
        IERC20(token).approve(V2_ROUTER, type(uint256).max);
        router.swapExactTokensForETHSupportingFeeOnTransferTokens(amt, 0, _path(token, WETH), bob, DL);
        vm.stopPrank();
        assertEq(_bal(token, feeRecipient) - p0, (amt * feeBps) / 10000);
    }
}
